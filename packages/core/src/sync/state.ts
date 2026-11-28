import fs from 'node:fs'
import path from 'node:path'
import { SYNC_DIR, hashOf, toAbs, writeFileAtomic, type StatCache } from './files'
import { combineMarkdown, conflictText, isTextPath } from './merge'

/** A file both computers changed in ways that don't merge; the local file is left as it was. */
export type SyncConflict = {
  path: string
  /** Hash of the last version both computers had, if any. */
  base?: string
  /** This computer's version when the conflict was found. */
  local: string
  /** The other computer's version (a copy waits in `.maquest/sync/remote/`). */
  remote: string
  /** Text files can be merged by hand or by an agent; binary files are only ever picked whole. */
  kind: 'text' | 'binary'
  at: string
}

export type SyncState = {
  server: string
  projectId: string
  /** Server revision the base matches. */
  rev: number
  /** Last synced hash of each path. */
  base: Record<string, string>
  stat: StatCache
  conflicts: SyncConflict[]
  /** Files the last sync that changed anything here wrote or removed, for agents to re-read. */
  lastPull?: { at: string; paths: string[] }
  lastSyncAt?: string
}

export type Keep = 'mine' | 'theirs' | 'both'
/** How a conflict was decided; the next sync takes `remote` as the path's base. */
export type Resolution = { remote: string; keep: Keep; at: string }

const dir = (root: string, ...parts: string[]) => path.join(root, ...SYNC_DIR.split('/'), ...parts)
const stateFile = (root: string) => dir(root, 'state.json')
const resolutionsFile = (root: string) => dir(root, 'resolutions.json')
export const baseCopy = (root: string, hash: string) => dir(root, 'base', hash)
export const remoteCopy = (root: string, hash: string) => dir(root, 'remote', hash)
export const syncStateFile = stateFile
export const syncResolutionsFile = resolutionsFile

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

/** The project's link to a cloud project, or null when it isn't synced. */
export function readSyncState(root: string): SyncState | null {
  const s = readJson<SyncState>(stateFile(root))
  if (!s || typeof s.projectId !== 'string' || typeof s.server !== 'string') return null
  return { ...s, base: s.base ?? {}, stat: s.stat ?? {}, conflicts: s.conflicts ?? [], rev: s.rev ?? 0 }
}

export function writeSyncState(root: string, state: SyncState) {
  writeFileAtomic(stateFile(root), JSON.stringify(state) + '\n')
}

/** Links a project folder to a cloud project; the first sync then uploads or downloads everything. */
export function linkProject(root: string, server: string, projectId: string) {
  fs.rmSync(dir(root), { recursive: true, force: true })
  writeSyncState(root, { server, projectId, rev: 0, base: {}, stat: {}, conflicts: [] })
}

/** Stops syncing a folder; its files stay as they are. */
export function unlinkProject(root: string) {
  fs.rmSync(dir(root), { recursive: true, force: true })
}

export function readResolutions(root: string): Record<string, Resolution> {
  return readJson<Record<string, Resolution>>(resolutionsFile(root)) ?? {}
}

/** Drops resolutions the sync applied, keeping any made meanwhile. */
export function clearResolutions(root: string, applied: Record<string, Resolution>) {
  const current = readResolutions(root)
  for (const [p, r] of Object.entries(applied)) if (current[p]?.remote === r.remote && current[p]?.at === r.at) delete current[p]
  if (Object.keys(current).length) writeFileAtomic(resolutionsFile(root), JSON.stringify(current, null, 2) + '\n')
  else fs.rmSync(resolutionsFile(root), { force: true })
}

/** Conflicts still waiting for a decision (decided ones disappear before the next sync runs). */
export function openConflicts(root: string): SyncConflict[] {
  const state = readSyncState(root)
  if (!state) return []
  const decided = readResolutions(root)
  return state.conflicts.filter((c) => decided[c.path]?.remote !== c.remote)
}

/** Copies a local file to `.maquest/sync/replaced/<day>/` before it is overwritten; pruned after 30 days. */
export function keepReplaced(root: string, rel: string) {
  const file = toAbs(root, rel)
  if (!fs.existsSync(file)) return
  const day = new Date().toISOString().slice(0, 10)
  const target = dir(root, 'replaced', day, ...rel.split('/'))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(file, target)
}

export function pruneReplaced(root: string, days = 30) {
  const replaced = dir(root, 'replaced')
  if (!fs.existsSync(replaced)) return
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
  for (const day of fs.readdirSync(replaced)) if (day < cutoff) fs.rmSync(path.join(replaced, day), { recursive: true, force: true })
}

const read = (file: string) => {
  try {
    return new Uint8Array(fs.readFileSync(file))
  } catch {
    return undefined
  }
}

/** The three versions of a conflicting file: last synced (if known), this computer's (current) and the other's. */
export function conflictVersions(root: string, c: SyncConflict) {
  return { base: c.base ? read(baseCopy(root, c.base)) : undefined, local: read(toAbs(root, c.path)), remote: read(remoteCopy(root, c.remote)) }
}

/** A conflicting text file with conflict markers where both computers changed it. */
export function conflictView(root: string, c: SyncConflict): string | null {
  if (c.kind !== 'text') return null
  const v = conflictVersions(root, c)
  const dec = new TextDecoder()
  return conflictText(v.base ? dec.decode(v.base) : '', v.local ? dec.decode(v.local) : '', v.remote ? dec.decode(v.remote) : '')
}

/** Which choices make sense for a file: JSON data can't sensibly hold both versions. */
export function keepChoices(rel: string): Keep[] {
  return /\.json$/i.test(rel) ? ['mine', 'theirs'] : ['mine', 'theirs', 'both']
}

/** Where "keep both" puts the other computer's copy of a non-markdown file. */
export function otherCopyPath(rel: string) {
  const ext = path.posix.extname(rel)
  return `${rel.slice(0, rel.length - ext.length)} (other computer)${ext}`
}

/**
 * Decides a conflict on this computer: keeps this computer's file, the other computer's, or both (markdown: the other
 * body appended; other files: a copy next to it). `content` writes a merged file first and keeps it. The next sync
 * uploads the result. Returns the paths written.
 */
export function resolveConflict(root: string, rel: string, keep: Keep, content?: string | Uint8Array): string[] {
  const c = openConflicts(root).find((x) => x.path === rel)
  if (!c) throw new Error(`No open sync conflict for ${rel}`)
  if (!keepChoices(rel).includes(keep)) throw new Error(`"${keep}" doesn't apply to ${rel}; choose ${keepChoices(rel).join(' or ')}`)
  const theirs = read(remoteCopy(root, c.remote))
  if (!theirs && keep !== 'mine' && content === undefined) throw new Error(`The other computer's copy of ${rel} is missing; sync again first`)
  const file = toAbs(root, rel)
  const written: string[] = []
  if (content !== undefined) {
    keepReplaced(root, rel)
    writeFileAtomic(file, content)
    written.push(rel)
    keep = 'mine'
  } else if (keep === 'theirs') {
    keepReplaced(root, rel)
    writeFileAtomic(file, theirs!)
    written.push(rel)
  } else if (keep === 'both') {
    if (/\.(md|markdown)$/i.test(rel) && isTextPath(rel)) {
      const dec = new TextDecoder()
      keepReplaced(root, rel)
      writeFileAtomic(file, combineMarkdown(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', dec.decode(theirs!)))
      written.push(rel)
    } else {
      const copy = otherCopyPath(rel)
      writeFileAtomic(toAbs(root, copy), theirs!)
      written.push(copy)
    }
  }
  const all = readResolutions(root)
  all[rel] = { remote: c.remote, keep, at: new Date().toISOString() }
  writeFileAtomic(resolutionsFile(root), JSON.stringify(all, null, 2) + '\n')
  return written
}

/** Whether the local file still is what a sync last saw (used before overwriting it). */
export const unchanged = (root: string, rel: string, hash: string | undefined) => hashOf(root, rel) === hash
