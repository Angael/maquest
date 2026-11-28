import fs from 'node:fs'
import path from 'node:path'
import { unzipSync, zipSync, type Zippable } from 'fflate'
import { CONFIG_FILE, GUIDELINES_DIR, GUIDELINE_USAGE_FILE, Project } from './project'

/**
 * Project archives: a whole project folder as one .zip, to back up, send or move to another machine.
 * Entries sit under a single top folder named after the project folder. Git history, dependencies and
 * machine-specific agent config are left out: opening the imported project writes fresh agent config.
 */

/** Paths (relative, `/`-separated) that never go into an archive. */
const EXCLUDED = [/^\.git(\/|$)/, /(^|\/)node_modules(\/|$)/, /^\.mcp\.json$/, /^\.cursor(\/|$)/, /^\.codex(\/|$)/, /\.tmp$/, /(^|\/)\.DS_Store$/]
const excluded = (rel: string) => rel === `${GUIDELINES_DIR}/${GUIDELINE_USAGE_FILE}` || EXCLUDED.some((re) => re.test(rel))

/** Already-compressed media isn't worth deflating again. */
const STORED = /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov|m4v|ogv|mp3|ogg|m4a|zip|gz|pdf)$/i

/** Files of a project as archive-relative paths, sorted. */
function projectFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name)
      const rel = path.relative(root, abs).split(path.sep).join('/')
      if (excluded(rel)) continue
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile()) out.push(rel)
    }
  }
  walk(root)
  return out.toSorted()
}

/** Zips a project folder; returns the archive bytes and how many files went in. */
export function exportProjectArchive(root: string): { data: Uint8Array; files: number } {
  root = path.resolve(root)
  if (!Project.isProject(root)) throw new Error(`Not a Maquest project: ${root}`)
  const top = path.basename(root)
  const files = projectFiles(root)
  const entries: Zippable = {}
  for (const rel of files) entries[`${top}/${rel}`] = [new Uint8Array(fs.readFileSync(path.join(root, ...rel.split('/')))), { level: STORED.test(rel) ? 0 : 6 }]
  return { data: zipSync(entries), files: files.length }
}

const isEmptyDir = (dir: string) => !fs.existsSync(dir) || fs.readdirSync(dir).length === 0

/** Writes a project archive to `file`. */
export function writeProjectArchive(root: string, file: string) {
  const { data, files } = exportProjectArchive(root)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
  return { file, files }
}

/** Reads a project archive: the project's folder name and its files keyed by safe relative path. */
export function readProjectArchive(data: Uint8Array): { name: string; files: Map<string, Uint8Array> } {
  let raw: Record<string, Uint8Array>
  try {
    raw = unzipSync(data)
  } catch {
    throw new Error('Not a zip archive')
  }
  const entries = Object.entries(raw)
    .map(([name, bytes]) => [name.replaceAll('\\', '/'), bytes] as const)
    // Directory entries and macOS resource forks carry no project content.
    .filter(([name]) => !name.endsWith('/') && !name.startsWith('__MACOSX/'))
  // The project root is the shallowest folder holding maquest.json: the archive top folder, or the archive root itself.
  const configs = entries.map(([name]) => name).filter((name) => name === CONFIG_FILE || name.endsWith(`/${CONFIG_FILE}`))
  const config = configs.toSorted((a, b) => a.split('/').length - b.split('/').length)[0]
  if (config === undefined) throw new Error(`The archive has no ${CONFIG_FILE}, so it isn't a Maquest project`)
  const prefix = config.slice(0, -CONFIG_FILE.length)
  const files = new Map<string, Uint8Array>()
  for (const [name, bytes] of entries) {
    if (!name.startsWith(prefix)) continue
    const rel = path.posix.normalize(name.slice(prefix.length))
    // Zip-slip: nothing may land outside the project folder.
    if (rel.startsWith('../') || rel === '..' || path.posix.isAbsolute(rel) || /^[a-z]:/i.test(rel)) throw new Error(`Unsafe path in archive: ${name}`)
    if (excluded(rel)) continue
    files.set(rel, bytes)
  }
  const name = prefix ? path.posix.basename(prefix.slice(0, -1)) : ''
  return { name, files }
}

/**
 * Extracts a project archive into `parent/<project folder>` (or into `parent` itself when it's empty and
 * `intoParent` is set). Refuses to touch an existing non-empty folder. Returns the new project root.
 */
export function importProjectArchive(data: Uint8Array, parent: string, opts: { fallbackName?: string; intoParent?: boolean } = {}): string {
  const { name, files } = readProjectArchive(data)
  parent = path.resolve(parent)
  const folder = (name || opts.fallbackName || 'project').replaceAll(/[/\\:]/g, '-')
  const root = opts.intoParent && isEmptyDir(parent) ? parent : path.join(parent, folder)
  if (!isEmptyDir(root)) throw new Error(`A folder named “${path.basename(root)}” already exists in ${path.dirname(root)}`)
  for (const [rel, bytes] of files) {
    const abs = path.join(root, ...rel.split('/'))
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, bytes)
  }
  if (!Project.isProject(root)) throw new Error(`The archive has no ${CONFIG_FILE}, so it isn't a Maquest project`)
  return root
}
