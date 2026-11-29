import fs from 'node:fs'
import { scanProject, sha256, toAbs, writeFileAtomic, type FileEntry, type Manifest } from './files'
import { isTextPath, mergeFile } from './merge'
import { SyncError, type Remote } from './remote'
import {
  baseCopy,
  clearResolutions,
  keepReplaced,
  pruneReplaced,
  readResolutions,
  readSyncState,
  remoteCopy,
  unchanged,
  writeSyncState,
  type SyncConflict,
} from './state'

export type SyncReport = {
  rev: number
  /** Files this sync wrote or removed here (pulled or merged). */
  pulled: string[]
  /** Files this computer sent to the cloud. */
  pushed: string[]
  /** Files both computers changed that merged on their own. */
  merged: string[]
  conflicts: SyncConflict[]
  /** Bytes of the project as synced. */
  size: number
}

export type SyncOptions = { maxBytes?: number; attempts?: number }

const same = (a: FileEntry | undefined, b: FileEntry | string | undefined) => (typeof b === 'string' ? a?.hash === b : a?.hash === b?.hash)
const sizeOf = (m: Manifest) => Object.values(m).reduce((s, f) => s + f.size, 0)
const readFile = (file: string) => {
  try {
    return new Uint8Array(fs.readFileSync(file))
  } catch {
    return undefined
  }
}

class Retry extends Error {}

/** The project's name from maquest.json, so the cloud lists it by name. */
function projectName(root: string): string | undefined {
  try {
    const name = (JSON.parse(fs.readFileSync(toAbs(root, 'maquest.json'), 'utf8')) as { name?: unknown }).name
    return typeof name === 'string' && name.trim() ? name : undefined
  } catch {
    return undefined
  }
}

/**
 * Syncs a linked project folder with its cloud copy: pulls what changed there, pushes what changed here, merges files
 * both computers changed, and records the rest as conflicts (the local file stays; everything else still syncs).
 */
export async function syncProject(root: string, remote: Remote, opts: SyncOptions = {}): Promise<SyncReport> {
  const attempts = opts.attempts ?? 3
  for (let i = 1; ; i++) {
    try {
      return await attempt(root, remote, opts.maxBytes ?? Infinity)
    } catch (error) {
      const again = error instanceof Retry || (error instanceof SyncError && error.code === 'conflict')
      if (!again || i >= attempts) throw error instanceof Retry ? new SyncError('server', 'Files kept changing during sync; try again') : error
    }
  }
}

async function attempt(root: string, remote: Remote, maxBytes: number): Promise<SyncReport> {
  const state = readSyncState(root)
  if (!state) throw new Error('This project is not linked to the cloud')
  const id = state.projectId
  const resolutions = readResolutions(root)
  for (const [p, r] of Object.entries(resolutions)) state.base[p] = r.remote

  const local = scanProject(root, state.stat)
  const cloud = await remote.manifest(id)
  const theirs = cloud.files

  const result: Manifest = {}
  const pulls: { path: string; entry: FileEntry }[] = []
  const deletes: string[] = []
  const both: string[] = []
  const conflictPaths = new Set<string>()

  for (const p of new Set([...Object.keys(local), ...Object.keys(state.base), ...Object.keys(theirs)])) {
    const [L, B, R] = [local[p], state.base[p], theirs[p]]
    if (same(L, R)) {
      if (L) result[p] = L
    } else if (L?.hash === B) {
      // Changed only on the other computer.
      if (R) {
        pulls.push({ path: p, entry: R })
        result[p] = R
      } else deletes.push(p)
    } else if (R?.hash === B) {
      // Changed only here.
      if (L) result[p] = L
    } else if (!L) {
      // Deleted here, edited there: the edit wins.
      pulls.push({ path: p, entry: R! })
      result[p] = R!
    } else if (!R) {
      // Edited here, deleted there: the edit wins.
      result[p] = L
    } else both.push(p)
  }

  // Everything to fetch: pulled files and the other side of files both computers changed.
  const fetched = new Map<string, Uint8Array>()
  const fetch = async (entry: FileEntry) => {
    if (fetched.has(entry.hash)) return fetched.get(entry.hash)!
    const cached = readFile(remoteCopy(root, entry.hash)) ?? readFile(baseCopy(root, entry.hash))
    const data = cached && sha256(cached) === entry.hash ? cached : await remote.download(id, entry.hash)
    if (sha256(data) !== entry.hash) throw new SyncError('server', 'A file downloaded from the sync service was damaged')
    fetched.set(entry.hash, data)
    return data
  }

  const merges = new Map<string, { data: Uint8Array; entry: FileEntry }>()
  const conflicts: SyncConflict[] = []
  for (const p of both) {
    const [L, R, B] = [local[p]!, theirs[p]!, state.base[p]]
    const ours = readFile(toAbs(root, p))
    if (!ours || sha256(ours) !== L.hash) throw new Retry()
    const other = await fetch(R)
    const base = B ? readFile(baseCopy(root, B)) : undefined
    const merged = mergeFile(p, base && sha256(base) === B ? base : undefined, ours, other)
    if (merged) {
      const entry = { hash: sha256(merged), size: merged.length }
      merges.set(p, { data: merged, entry })
      result[p] = entry
    } else {
      conflicts.push({ path: p, base: B, local: L.hash, remote: R.hash, kind: isTextPath(p) ? 'text' : 'binary', at: new Date().toISOString() })
      conflictPaths.add(p)
      // The cloud keeps the other computer's version until this one is decided.
      result[p] = R
    }
  }

  const size = sizeOf(result)
  if (size > maxBytes) throw new SyncError('too_big', 'The project is too big to sync', { size, limit: maxBytes })
  for (const { entry } of pulls) await fetch(entry)

  // Apply to the folder. A file that changed since the scan is left alone and syncs next time.
  const skipped = new Set<string>()
  const pulled: string[] = []
  for (const { path: p, entry } of pulls) {
    if (!unchanged(root, p, local[p]?.hash)) {
      skipped.add(p)
      continue
    }
    if (local[p]) keepReplaced(root, p)
    writeFileAtomic(toAbs(root, p), fetched.get(entry.hash)!)
    state.base[p] = entry.hash
    pulled.push(p)
  }
  for (const p of deletes) {
    if (!unchanged(root, p, local[p]?.hash)) {
      skipped.add(p)
      continue
    }
    keepReplaced(root, p)
    fs.rmSync(toAbs(root, p), { force: true })
    delete state.base[p]
    pulled.push(p)
  }
  const merged: string[] = []
  for (const [p, m] of merges) {
    if (!unchanged(root, p, local[p]?.hash)) {
      skipped.add(p)
      result[p] = theirs[p]!
      continue
    }
    keepReplaced(root, p)
    writeFileAtomic(toAbs(root, p), m.data)
    merged.push(p)
    pulled.push(p)
  }
  for (const c of conflicts) {
    const copy = remoteCopy(root, c.remote)
    if (!fs.existsSync(copy)) writeFileAtomic(copy, fetched.get(c.remote)!)
  }
  // Pulled files are this computer's base already, in case the commit below loses a race and the sync starts over.
  writeSyncState(root, state)

  // Upload what the cloud doesn't have, then swap the file list in if nobody else committed meanwhile.
  const known = new Set(Object.values(theirs).map((f) => f.hash))
  const sources = new Map<string, string | Uint8Array>()
  for (const [p, f] of Object.entries(result)) if (!known.has(f.hash) && !sources.has(f.hash)) sources.set(f.hash, merges.get(p)?.data ?? p)
  const pushed = Object.entries(result)
    .filter(([p, f]) => !same(theirs[p], f))
    .map(([p]) => p)
  for (const hash of await remote.missing(id, [...sources.keys()])) {
    const source = sources.get(hash)!
    const data = typeof source === 'string' ? readFile(toAbs(root, source)) : source
    if (!data || sha256(data) !== hash) throw new Retry()
    await remote.upload(id, hash, data)
  }
  const name = projectName(root)
  const changed = pushed.length > 0 || Object.keys(theirs).some((p) => !result[p]) || (name && name !== cloud.name)
  const rev = changed ? (await remote.commit(id, cloud.rev, result, name)).rev : cloud.rev

  // The new base: what the cloud now holds, except files still undecided or skipped above.
  for (const [p, f] of Object.entries(result)) if (!conflictPaths.has(p) && !skipped.has(p)) state.base[p] = f.hash
  for (const p of Object.keys(state.base)) if (!result[p] && !conflictPaths.has(p) && !skipped.has(p)) delete state.base[p]
  // Keep last-synced copies of text files for future merges.
  for (const [p, f] of Object.entries(result)) {
    if (!isTextPath(p) || state.base[p] !== f.hash || fs.existsSync(baseCopy(root, f.hash))) continue
    const data = merges.get(p)?.data ?? fetched.get(f.hash) ?? readFile(toAbs(root, p))
    if (data && sha256(data) === f.hash) writeFileAtomic(baseCopy(root, f.hash), data)
  }
  prune(baseCopy(root, ''), new Set(Object.values(state.base)))
  prune(remoteCopy(root, ''), new Set(conflicts.map((c) => c.remote)))
  pruneReplaced(root)

  const now = new Date().toISOString()
  state.rev = rev
  state.conflicts = conflicts
  state.lastSyncAt = now
  if (pulled.length) state.lastPull = { at: now, paths: pulled }
  writeSyncState(root, state)
  clearResolutions(root, resolutions)
  return { rev, pulled, pushed, merged, conflicts, size }
}

function prune(dir: string, keep: Set<string>) {
  if (!fs.existsSync(dir)) return
  for (const f of fs.readdirSync(dir)) if (!keep.has(f)) fs.rmSync(`${dir}/${f}`, { force: true })
}
