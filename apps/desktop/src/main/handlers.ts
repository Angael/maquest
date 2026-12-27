import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, nativeImage, session, shell } from 'electron'
import { setSpellcheck } from './contextMenu'
import chokidar, { type FSWatcher } from 'chokidar'
import {
  Project,
  importProjectArchive,
  writeAgentFiles,
  writeProjectArchive,
  entityOf,
  freeRefKey,
  onBoard,
  type CreateNodeInput,
  type EdgeType,
  type EdgeHandle,
  type GuidelineScope,
  type NodeFilter,
  type ProjectConfig,
  type ProjectKind,
  type UpdateNodeInput,
  type BoardPatch,
  type GroupInput,
  type GroupPatch,
  type LayoutExtras,
  type Position,
  type QuickFix,
} from '@maquest/core'
import { mapSvg, type MapDefaults, type MapDoc, type MapOp, type RenderOptions } from '@maquest/core/map'
import { ProjectHistory } from './history'
import * as cloud from './cloud'
import type { Keep } from '@maquest/core'
import { logError, report } from './crash'
import type { CrashReport } from '../shared/crashReport'

/** A map's drawing as the history knows it: relative to the project. */
const mapFile = (project: Project, id: string) => path.relative(project.root, project.mapPath(id))

let current: Project | null = null
let watcher: FSWatcher | null = null
let history = new ProjectHistory()

const recentFile = () => path.join(app.getPath('userData'), 'recent.json')

/** Every project folder opened here, most recent first. Folders that are gone stay listed so the start screen can say so. */
function readRecent(): string[] {
  try {
    const list = JSON.parse(fs.readFileSync(recentFile(), 'utf8')) as unknown
    return Array.isArray(list) ? [...new Set(list.filter((p): p is string => typeof p === 'string'))] : []
  } catch {
    return []
  }
}

function writeRecent(list: string[]) {
  fs.mkdirSync(path.dirname(recentFile()), { recursive: true })
  fs.writeFileSync(recentFile(), JSON.stringify(list, null, 2))
}

function pushRecent(root: string) {
  writeRecent([root, ...readRecent().filter((p) => p !== root)].slice(0, 30))
}

/** How agents launch the bundled MCP server: Electron's binary running as plain Node. */
export function mcpLaunch() {
  const script = app.isPackaged ? path.join(process.resourcesPath, 'mcp', 'index.js') : path.resolve(app.getAppPath(), '../../packages/mcp/dist/index.js')
  return { command: process.execPath, args: [script], env: { ELECTRON_RUN_AS_NODE: '1' } }
}

function broadcast(channel: string, payload?: unknown) {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(channel, payload)
}

/** Sync bookkeeping is not project content; only decisions about conflicts (from MCP) matter to the app. */
const SYNC_INTERNAL = /[/\\]\.maquest[/\\]sync[/\\](?!resolutions\.json$)/
const RESOLUTIONS = /[/\\]\.maquest[/\\]sync[/\\]resolutions\.json$/

function watch(root: string) {
  void watcher?.close()
  let timer: NodeJS.Timeout | undefined
  watcher = chokidar.watch(root, {
    ignoreInitial: true,
    ignored: (p) => /(^|[/\\])(node_modules|\.git)([/\\]|$)|\.tmp$/.test(p) || SYNC_INTERNAL.test(p),
  })
  watcher.on('all', (_event, file) => {
    if (RESOLUTIONS.test(file)) {
      // An agent decided a conflict: show it and upload the result.
      cloud.runner.publish(root)
      cloud.runner.schedule(root, 500)
      return
    }
    clearTimeout(timer)
    timer = setTimeout(() => broadcast('project:changed'), 80)
    cloud.runner.schedule(root)
  })
}

cloud.runner.onPulled = (root) => {
  // Undo entries captured before the pull would revert the other computer's changes.
  if (current?.root === root) history = new ProjectHistory()
  broadcast('project:changed')
}

/** Leaving a project uploads what changed in it first (waiting a few seconds at most). */
async function leave() {
  const root = current?.root
  if (!root) return
  cloud.runner.unwatch(root)
  await cloud.runner.flush(root)
}

/** Runs a step that opening a project doesn't depend on; a failure is logged instead of blocking the project. */
function optional(where: string, step: () => void) {
  try {
    step()
  } catch (error) {
    logError(where, error)
  }
}

function openProject(root: string) {
  // Read everything that can reject the project before switching to it, so a broken project leaves the open one alone.
  const project = new Project(root)
  const config = project.config()
  if (current && current.root !== project.root) void leave()
  current = project
  history = new ProjectHistory()
  optional('Writing agent files', () => writeAgentFiles(project.root, mcpLaunch()))
  optional('Updating the recent projects list', () => pushRecent(project.root))
  optional('Watching the project folder', () => watch(project.root))
  // Get what changed on the other computer right away.
  cloud.runner.watch(project.root)
  cloud.runner.schedule(project.root, 0)
  return { root: project.root, config }
}

/** A project that failed to open on launch; the start screen shows it with a report for the agent. */
let startupProblem: CrashReport | null = null

/** Opens the project given on the command line without letting a broken project stop the app from starting. */
export function openOnLaunch(root: string) {
  try {
    openProject(root)
  } catch (error) {
    logError(`Opening ${root} on launch`, error)
    startupProblem = report('Opening a project on launch', error, root)
  }
}

export type RecentEntry = {
  root: string
  config: ProjectConfig
  /** Why the project can't be opened as it is (its settings can't be read). */
  error?: string
  /** The folder is gone (moved, renamed or deleted). */
  missing?: boolean
  /** The cloud project this folder syncs with. */
  cloudId?: string
}

/** One recent entry; a project whose folder is gone or whose config can't be read still lists so it can be found, inspected or removed. */
function recentEntry(root: string): RecentEntry {
  const fallback = { name: path.basename(root), kind: 'mixed' } as ProjectConfig
  if (!fs.existsSync(root)) return { root, config: fallback, missing: true, error: 'Folder not found' }
  if (!Project.isProject(root)) return { root, config: fallback, missing: true, error: 'No Maquest project in this folder anymore' }
  const cloudId = cloud.linkedId(root)
  try {
    return { root, config: new Project(root).config(), cloudId }
  } catch (error) {
    logError(`Reading the recent project ${root}`, error)
    return { root, config: fallback, cloudId, error: error instanceof Error ? error.message : String(error) }
  }
}

function p(): Project {
  if (!current) throw new Error('No project open')
  return current
}

export const handlers = {
  // ---- app ----
  recent: () => readRecent().map(recentEntry),
  /** Shown once by the start screen, then cleared. */
  takeStartupProblem: () => {
    const problem = startupProblem
    startupProblem = null
    return problem
  },
  /** Errors caught in the renderer go to the same log as the main process's; returns the details for a crash report. */
  reportError: (where: string, message: string, stack?: string) => {
    const error = Object.assign(new Error(message), { stack: stack ?? message })
    logError(where, error)
    return report(where, error, current?.root)
  },
  current: () => (current ? { root: current.root, config: current.config() } : null),
  open: (root: string) => {
    if (!fs.existsSync(root)) throw new Error(`The folder is no longer there: ${root}. Locate it or remove it from the list.`)
    return openProject(root)
  },
  close: async () => {
    await leave()
    void watcher?.close()
    current = null
    history = new ProjectHistory()
  },
  /** Removes only the recent entry; project files are left untouched. */
  removeRecent: (root: string) => writeRecent(readRecent().filter((p) => p !== root)),
  /** Points a missing recent entry at the folder it moved to (chosen in a folder picker), then opens it. */
  locateProject: async (old: string) => {
    const r = await dialog.showOpenDialog({ title: `Locate “${path.basename(old)}”`, properties: ['openDirectory'] })
    const dir = r.filePaths[0]
    if (r.canceled || !dir) return null
    if (!Project.isProject(dir)) throw new Error(`That folder isn’t a Maquest project (no maquest.json): ${dir}`)
    writeRecent(readRecent().map((p) => (p === old ? dir : p)))
    return openProject(dir)
  },

  // ---- cloud sync ----
  account: () => cloud.account(),
  signIn: () => cloud.signIn(),
  cancelSignIn: () => cloud.stopSignIn(),
  signOut: () => cloud.signOut(),
  cloudProjects: () => cloud.cloudProjects(),
  /** Downloads a cloud project to Documents/Maquest and opens it. */
  downloadProject: async (id: string, name: string) => openProject(await cloud.download(id, name)),
  /** Starts syncing a project folder (the open one when no root is given). */
  uploadProject: (root?: string) => cloud.upload(root ?? p().root),
  /** Deletes a project's cloud copy; folders on this computer stay. */
  removeFromCloud: (target: { root?: string; id?: string }) => cloud.removeFromCloud(target),
  stopSyncing: (root?: string) => cloud.stopSyncing(root ?? p().root),
  syncStatus: () => cloud.runner.status(p().root),
  /** Syncs the open project now; rejects with what went wrong. */
  syncNow: () => cloud.runner.run(p().root),
  conflicts: () => cloud.conflictDetails(p().root),
  resolveConflict: (rel: string, keep: Keep) => cloud.resolve(p().root, rel, keep),
  /** Moves a project folder to the OS trash (recoverable) and drops it from the recent list. */
  trash: async (root: string) => {
    if (!Project.isProject(root)) throw new Error(`Not a Maquest project: ${root}`)
    if (current?.root === path.resolve(root)) await handlers.close()
    await shell.trashItem(root)
    writeRecent(readRecent().filter((p) => p !== root))
  },
  /** Folder picker; initializes the folder as a project if needed. */
  pickFolder: async (create?: { name: string; kind: ProjectKind }) => {
    const r = await dialog.showOpenDialog({
      title: create ? 'Choose a folder for the new project' : 'Open Maquest project',
      properties: ['openDirectory', 'createDirectory'],
    })
    const dir = r.filePaths[0]
    if (r.canceled || !dir) return null
    if (create || !Project.isProject(dir)) {
      // An empty folder (or one already named after the project) becomes the project itself; otherwise make a subfolder.
      const folder = create?.name.replaceAll(/[/\\:]/g, '-')
      const useDir = !create || fs.readdirSync(dir).length === 0 || path.basename(dir) === folder
      const root = useDir ? dir : path.join(dir, folder!)
      if (create && !useDir && Project.isProject(root)) throw new Error(`A project already exists at ${root}`)
      Project.init(root, { name: create?.name ?? path.basename(dir), kind: create?.kind, mcp: mcpLaunch() })
      return openProject(root)
    }
    return openProject(dir)
  },
  /** Saves the open project as a .zip (without git history or machine-specific agent config). Resolves to the file, or null if cancelled. */
  exportProject: async () => {
    const project = p()
    const r = await dialog.showSaveDialog({
      title: `Export “${project.config().name}”`,
      defaultPath: path.join(app.getPath('documents'), `${path.basename(project.root)}.zip`),
      filters: [{ name: 'Zip archive', extensions: ['zip'] }],
    })
    if (r.canceled || !r.filePath) return null
    const file = path.extname(r.filePath) ? r.filePath : `${r.filePath}.zip`
    return writeProjectArchive(project.root, file).file
  },
  /** Picks an exported project .zip and a folder to unpack it into (an empty folder becomes the project itself), then opens it. Resolves to the opened project, or null if cancelled. */
  importProject: async () => {
    const archive = await dialog.showOpenDialog({
      title: 'Import a Maquest project archive',
      properties: ['openFile'],
      filters: [{ name: 'Zip archive', extensions: ['zip'] }],
    })
    const file = archive.filePaths[0]
    if (archive.canceled || !file) return null
    const target = await dialog.showOpenDialog({
      title: 'Choose where to put the imported project',
      defaultPath: app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory'],
    })
    const parent = target.filePaths[0]
    if (target.canceled || !parent) return null
    const root = importProjectArchive(new Uint8Array(fs.readFileSync(file)), parent, {
      fallbackName: path.basename(file, path.extname(file)),
      intoParent: true,
    })
    return openProject(root)
  },
  reveal: (rel?: string) => {
    if (rel) shell.showItemInFolder(p().resolve(rel))
    else void shell.openPath(p().root)
  },
  /** Shows an absolute path (e.g. an exported file) in the OS file manager. */
  showPath: (abs: string) => shell.showItemInFolder(abs),
  /** Opens a project file (e.g. a node's markdown) in the OS default app. Resolves to an error message, or '' on success. */
  openFile: (rel: string) => shell.openPath(p().resolve(rel)),
  /** Opens a recent project's folder in the file manager (no project needs to be open). */
  showFolder: (root: string) => {
    if (!Project.isProject(root)) throw new Error(`Not a Maquest project: ${root}`)
    void shell.openPath(root)
  },
  /** Puts a project media image on the clipboard as an image. */
  copyMedia: async (rel: string) => {
    const image = nativeImage.createFromPath(p().resolve(rel))
    if (image.isEmpty()) throw new Error(`Not an image: ${rel}`)
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })])
  },
  /** "Check spelling while typing" (shared with the native text menu's checkbox; saved in userData/settings.json). */
  spellcheck: () => session.defaultSession.isSpellCheckerEnabled(),
  setSpellcheck: (on: boolean) => setSpellcheck(session.defaultSession, on),
  mcpLaunch: () => mcpLaunch(),

  // ---- project ----
  config: () => p().config(),
  updateConfig: (patch: Partial<ProjectConfig>) => p().updateConfig(patch),
  liveNotes: () => p().liveNotes(),
  setLiveNotes: (text: string) => p().setLiveNotes(text),
  types: () => p().types(),
  setTypes: (patch: Parameters<Project['setTypes']>[0]) => p().setTypes(patch),
  listNodes: (filter?: NodeFilter) => p().listNodes(filter),
  getNode: (id: string) => p().getNode(id),
  createNode: (input: CreateNodeInput, position?: Position, board?: string, group?: string) =>
    history.record(p(), () => {
      const node = p().createNode(input)
      // A new node lands only on the board it was created from.
      if (position) p().setLayout({ [node.id]: position }, board, group ? { assign: { [node.id]: group } } : {})
      else p().updateBoard(p().board(board).id, { addNodes: [node.id] })
      return node
    }),
  /** Duplicates nodes (and edges among them) at an offset; one undo step. `ids` may be card keys. Returns the new ids. */
  duplicateNodes: (ids: string[], offset: Position, board?: string) =>
    history.record(p(), () => {
      const project = p()
      // The first selected card of each node decides where its copy lands.
      const cards = new Map<string, string>()
      for (const key of ids) if (!cards.has(entityOf(key))) cards.set(entityOf(key), key)
      const sources = [...cards.keys()].map((id) => project.getNode(id)).filter((n): n is NonNullable<typeof n> => !!n)
      const layout = project.board(board).layout
      const copies = new Map<string, string>()
      // Parents before children so copied children attach to copied parents.
      const depth = (n: (typeof sources)[number]): number =>
        n.parent && sources.some((s) => s.id === n.parent) ? 1 + depth(sources.find((s) => s.id === n.parent)!) : 0
      for (const n of sources.toSorted((a, b) => depth(a) - depth(b))) {
        const parent = n.parent && (copies.get(n.parent) ?? (project.getNode(n.parent) ? n.parent : undefined))
        const copy = project.createNode({
          type: n.type,
          title: n.title,
          body: n.body,
          parent: parent || undefined,
          status: n.status,
          summary: n.summary,
          tags: n.tags,
          pinned: n.pinned,
          media: n.media,
          src: n.src,
          fields: n.fields,
          clock: n.clock,
          template: false,
        })
        copies.set(n.id, copy.id)
        if (n.type === 'map') project.writeMap(copy.id, project.readMap(n.id))
        const at = layout[cards.get(n.id)!]
        const group = project.board(board).groups.find((g) => g.nodes.includes(cards.get(n.id)!))
        if (at) project.setLayout({ [copy.id]: { x: at.x + offset.x, y: at.y + offset.y } }, board, group ? { assign: { [copy.id]: group.id } } : {})
        else project.updateBoard(project.board(board).id, { addNodes: [copy.id] })
      }
      for (const e of project.graph().edges) {
        const source = copies.get(e.source)
        const target = copies.get(e.target)
        if (source && target) project.addEdge({ source, target, type: e.type, label: e.label, sourceHandle: e.sourceHandle, targetHandle: e.targetHandle })
      }
      return [...copies.values()]
    }),
  /**
   * Adds one more card per key (a reference to the same node) to a board, at an offset from where the key sits on
   * `from`. Never copies nodes. One undo step; returns the new card keys.
   */
  placeNodes: (keys: string[], offset: Position, board?: string, from?: string) =>
    history.record(p(), () => {
      const project = p()
      const target = project.board(board)
      const source = from ? project.board(from) : target
      const positions: Record<string, Position> = {}
      const unplaced: string[] = []
      for (const key of keys) {
        const id = entityOf(key)
        if (!project.getNode(id)) continue
        const at = source.layout[key]
        if (!at) {
          if (!onBoard(target, id)) unplaced.push(id)
          continue
        }
        positions[freeRefKey(target, id, new Set(Object.keys(positions)))] = { x: at.x + offset.x, y: at.y + offset.y }
      }
      if (Object.keys(positions).length) project.setLayout(positions, target.id)
      if (unplaced.length) project.updateBoard(target.id, { addNodes: unplaced })
      return [...Object.keys(positions), ...unplaced]
    }),
  updateNode: (id: string, patch: UpdateNodeInput) => history.record(p(), () => p().updateNode(id, patch)),
  deleteNodes: (ids: string[], recursive?: boolean) =>
    history.record(p(), () => ids.flatMap((id) => (p().getNode(id) ? p().deleteNode(id, { recursive }) : []))),
  reorder: (ids: string[]) => history.record(p(), () => p().reorder(ids)),
  outline: () => p().outline(),
  graph: () => p().graph(),
  addEdge: (e: { source: string; target: string; type?: EdgeType; label?: string; sourceHandle?: EdgeHandle; targetHandle?: EdgeHandle }) =>
    history.record(p(), () => p().addEdge(e)),
  updateEdge: (
    id: string,
    patch: { type?: EdgeType; label?: string; source?: string; target?: string; sourceHandle?: EdgeHandle; targetHandle?: EdgeHandle },
  ) => history.record(p(), () => p().updateEdge(id, patch)),
  removeEdge: (id: string) => history.record(p(), () => p().removeEdge(id)),
  setLayout: (pos: Record<string, Position>, board?: string, extras?: LayoutExtras) => history.record(p(), () => p().setLayout(pos, board, extras)),
  createGroup: (board: string, input: GroupInput) => history.record(p(), () => p().createGroup(board, input)),
  updateGroup: (board: string, id: string, patch: GroupPatch) => history.record(p(), () => p().updateGroup(board, id, patch)),
  deleteGroup: (board: string, id: string) => history.record(p(), () => p().deleteGroup(board, id)),
  createBoard: (input: { title: string; nodes?: string[]; phases?: string[] }) => history.record(p(), () => p().createBoard(input)),
  updateBoard: (id: string, patch: BoardPatch & { phase?: string }) => history.record(p(), () => p().updateBoard(id, patch)),
  reorderBoards: (ids: string[]) => history.record(p(), () => p().reorderBoards(ids)),
  deleteBoard: (id: string) => history.record(p(), () => p().deleteBoard(id)),
  history: () => {
    p()
    return history.status()
  },
  /** `map`: only edits of that map's drawing, whatever else was changed since. */
  undo: (map?: string) => {
    const status = history.undo(p(), map && mapFile(p(), map))
    broadcast('project:changed')
    return status
  },
  redo: (map?: string) => {
    const status = history.redo(p(), map && mapFile(p(), map))
    broadcast('project:changed')
    return status
  },
  guidelines: () => p().guidelines({ includeDisabled: true }),
  defaultGuideline: (id: string) => p().defaultGuideline(id),
  setGuideline: (id: string, patch: { title?: string; body?: string; scope?: GuidelineScope; disabled?: boolean }) => p().setGuideline(id, patch),
  resetGuideline: (id: string) => p().resetGuideline(id),
  /** Maquest checks over the whole project (the Problems menu). */
  checks: () => p().check(),
  /** Applies a quick fix from an issue as one undo step. */
  applyFix: async (fix: QuickFix) => {
    if (fix.kind !== 'arrange') return history.record(p(), () => void p().applyFix(fix))
    const plan = await p().planArrange(fix.board)
    history.record(p(), () => p().setLayout(plan.positions, plan.board, { groups: plan.groups }))
  },
  /** Changes check rule settings (null resets a rule). */
  setChecks: (patch: Record<string, unknown>) => p().setChecks(patch),
  // ---- maps ----
  readMap: (id: string) => p().readMap(id),
  /** Saves a whole map document from the editor; one undo step. */
  saveMap: (id: string, doc: MapDoc) => history.record(p(), () => p().writeMap(id, doc)),
  editMap: (id: string, ops: MapOp[]) => history.record(p(), () => p().editMap(id, ops).doc),
  /** A new map node (project map defaults applied); it is not placed on any board. */
  createMap: (title: string, environment: 'indoors' | 'outdoors') =>
    history.record(p(), () => {
      const project = p()
      const node = project.createNode({ type: 'map', title })
      const doc = project.readMap(node.id)
      project.writeMap(node.id, { ...doc, environment })
      return node
    }),
  /** Copies a map node and its document under a new title; what players explored is kept. */
  duplicateMap: (id: string, title: string) =>
    history.record(p(), () => {
      const project = p()
      const n = project.requireNode(id)
      const copy = project.createNode({ type: 'map', title, body: n.body, summary: n.summary, tags: n.tags, template: false })
      project.writeMap(copy.id, project.readMap(id))
      return copy
    }),
  /** Defaults for new maps in this project (maquest.json → maps). */
  setMapDefaults: (maps: MapDefaults | undefined) => p().updateConfig({ maps }),
  /** Asks where to save and writes the map as a standalone SVG (images embedded). Returns the path or null. */
  exportMapSvg: async (id: string, opts: Pick<RenderOptions, 'grid' | 'tokens' | 'fog' | 'lighting'> = {}) => {
    const project = p()
    const node = project.requireNode(id)
    const r = await dialog.showSaveDialog({
      title: 'Export map as SVG',
      defaultPath: path.join(app.getPath('documents'), `${node.id}.svg`),
      filters: [{ name: 'SVG image', extensions: ['svg'] }],
    })
    if (r.canceled || !r.filePath) return null
    const svg = mapSvg(project.readMap(id), { ...opts, imageHref: (src) => embedMedia(project, src) })
    fs.writeFileSync(r.filePath, svg)
    return r.filePath
  },
  /**
   * Asks where to save, then writes a story, chapter or scene with its chapters and scenes as one markdown document.
   * Images point at the project's media files, so the document renders anywhere on this machine. Returns the path or null.
   */
  exportManuscript: async (id: string) => {
    const project = p()
    const node = project.requireNode(id)
    const r = await dialog.showSaveDialog({
      title: `Export “${node.title}” as Markdown`,
      defaultPath: path.join(app.getPath('documents'), `${node.id}.md`),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    })
    if (r.canceled || !r.filePath) return null
    fs.writeFileSync(r.filePath, project.manuscript(id, { media: (src) => pathToFileURL(project.resolve(src)).href }))
    return r.filePath
  },
  importMedia: (absPath: string) => p().importMedia(absPath),
  writeMedia: (name: string, data: Uint8Array) => p().writeMedia(name, data),
  listMedia: () => p().listMedia(),
}

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml' }

/** A media file as a data URI, so exported SVGs work anywhere. */
function embedMedia(project: Project, src: string) {
  try {
    const ext = path.extname(src).slice(1).toLowerCase()
    return `data:${MIME[ext] ?? 'application/octet-stream'};base64,${fs.readFileSync(project.resolve(src)).toString('base64')}`
  } catch {
    return src
  }
}

export type Handlers = typeof handlers

export function mediaPath(rel: string) {
  return p().resolve(rel)
}

/** Before the window closes: upload what changed in the open project (waiting a few seconds at most). */
export const syncBeforeClose = () => leave()
