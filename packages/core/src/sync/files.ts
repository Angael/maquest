import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GUIDELINES_DIR, GUIDELINE_USAGE_FILE } from '../project'

/** Machine-local sync bookkeeping inside a project folder; never synced, archived or treated as project content. */
export const SYNC_DIR = '.maquest/sync'

/** Paths (relative, `/`-separated) that belong to this machine only: never synced or archived. */
const LOCAL = [
  /^\.git(\/|$)/,
  /(^|\/)node_modules(\/|$)/,
  /^\.maquest\/sync(\/|$)/,
  /^\.mcp\.json$/,
  /^\.cursor(\/|$)/,
  /^\.codex(\/|$)/,
  /\.tmp$/,
  /(^|\/)\.DS_Store$/,
  /(^|\/)Thumbs\.db$/,
]
export const isMachineLocal = (rel: string) => rel === `${GUIDELINES_DIR}/${GUIDELINE_USAGE_FILE}` || LOCAL.some((re) => re.test(rel))

export const sha256 = (data: Uint8Array) => crypto.createHash('sha256').update(data).digest('hex')

export type FileEntry = { hash: string; size: number }
export type Manifest = Record<string, FileEntry>
/** size, mtimeMs and hash of each file at the last scan, so unchanged files aren't hashed again. */
export type StatCache = Record<string, [number, number, string]>

export const toRel = (root: string, abs: string) => path.relative(root, abs).split(path.sep).join('/')
export const toAbs = (root: string, rel: string) => path.join(root, ...rel.split('/'))

/** Every synced file of a project with its hash; `stat` is read and updated in place. */
export function scanProject(root: string, stat: StatCache = {}): Manifest {
  const out: Manifest = {}
  const seen = new Set<string>()
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name)
      const rel = toRel(root, abs)
      if (isMachineLocal(rel)) continue
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile()) {
        const s = fs.statSync(abs)
        const cached = stat[rel]
        const hash = cached && cached[0] === s.size && cached[1] === s.mtimeMs ? cached[2] : sha256(fs.readFileSync(abs))
        stat[rel] = [s.size, s.mtimeMs, hash]
        out[rel] = { hash, size: s.size }
        seen.add(rel)
      }
    }
  }
  walk(root)
  for (const rel of Object.keys(stat)) if (!seen.has(rel)) delete stat[rel]
  return out
}

/** The file's current hash, or undefined when it doesn't exist. */
export function hashOf(root: string, rel: string): string | undefined {
  try {
    return sha256(fs.readFileSync(toAbs(root, rel)))
  } catch {
    return undefined
  }
}

export function writeFileAtomic(file: string, data: Uint8Array | string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}
