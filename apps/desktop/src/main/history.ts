import fs from 'node:fs'
import path from 'node:path'
import { GRAPH_FILE, MAP_EXT, Graph, MaquestError, parseFrontmatter, type Board, type Edge, type Position, type Project } from '@maquest/core'

type Snapshot = { files: Map<string, string>; graph: Graph }
type Change<T> = { key: string; before: T | undefined; after: T | undefined }
/** Board settings; `legacy` marks a node list that was never written (every node). */
type BoardMeta = Omit<Board, 'layout' | 'nodes'> & { legacy?: true }
/** Layout and membership keys are `board\0node`, so unrelated cards placed or removed elsewhere merge cleanly. */
type Entry = { files: Change<string>[]; edges: Change<Edge>[]; boards: Change<BoardMeta>[]; layout: Change<Position>[]; members: Change<true>[] }
const boardMap = (g: Graph) =>
  new Map(g.boards.map(({ layout: _, nodes, ...meta }): [string, BoardMeta] => [meta.id, nodes ? meta : { ...meta, legacy: true }]))
const layoutMap = (g: Graph) =>
  new Map<string, Position>(g.boards.flatMap((b) => Object.entries(b.layout).map(([id, at]): [string, Position] => [`${b.id}\0${id}`, at])))
const memberMap = (g: Graph) => new Map<string, true>(g.boards.flatMap((b) => (b.nodes ?? []).map((id): [string, true] => [`${b.id}\0${id}`, true])))
const layoutNode = (key: string) => key.slice(key.indexOf('\0') + 1)
const LIMIT = 100

function snapshot(project: Project): Snapshot {
  const files = new Map<string, string>()
  for (const dir of new Set(project.types().map((t) => t.dir))) {
    const absolute = path.join(project.root, dir)
    if (!fs.existsSync(absolute)) continue
    for (const name of fs.readdirSync(absolute)) {
      if (name.endsWith('.md') || name.endsWith(MAP_EXT)) files.set(path.join(dir, name), fs.readFileSync(path.join(absolute, name), 'utf8'))
    }
  }
  // A malformed graph must never be silently replaced by history restoration.
  const parsed = Graph.safeParse(JSON.parse(fs.readFileSync(path.join(project.root, GRAPH_FILE), 'utf8')))
  if (!parsed.success) throw new MaquestError('Cannot record history: invalid graph.json')
  return { files, graph: parsed.data }
}

function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function changes<T>(before: Map<string, T>, after: Map<string, T>): Change<T>[] {
  const result: Change<T>[] = []
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (!equal(before.get(key), after.get(key))) result.push({ key, before: before.get(key), after: after.get(key) })
  }
  return result
}

function writeAtomic(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temporary, content)
  fs.renameSync(temporary, file)
}

/** Bounded desktop-only deltas; MCP edits remain external and are conflict checked. */
export class ProjectHistory {
  private past: Entry[] = []
  private future: Entry[] = []

  status() {
    return { canUndo: this.past.length > 0, canRedo: this.future.length > 0 }
  }

  record<T>(project: Project, operation: () => T): T {
    // Synchronous operations run to completion before another desktop IPC mutation.
    const before = snapshot(project)
    try {
      return operation()
    } finally {
      // Capture partial domain mutations even if a batch fails midway, so they remain undoable.
      const after = snapshot(project)
      const entry: Entry = {
        files: changes(before.files, after.files),
        edges: changes(new Map(before.graph.edges.map((e) => [e.id, e])), new Map(after.graph.edges.map((e) => [e.id, e]))),
        boards: changes(boardMap(before.graph), boardMap(after.graph)),
        layout: changes(layoutMap(before.graph), layoutMap(after.graph)),
        members: changes(memberMap(before.graph), memberMap(after.graph)),
      }
      if (entry.files.length || entry.edges.length || entry.boards.length || entry.layout.length || entry.members.length) {
        this.past.push(entry)
        if (this.past.length > LIMIT) this.past.shift()
        this.future = []
      }
    }
  }

  /** Takes back the last edit, or with `file` the last one that changed that file (never the one that created it). */
  undo(project: Project, file?: string) {
    return this.restore(project, false, file)
  }

  redo(project: Project, file?: string) {
    return this.restore(project, true, file)
  }

  private restore(project: Project, forward: boolean, file?: string) {
    // Synchronous preflight and restoration keep desktop history mutations serialized.
    const from = forward ? this.future : this.past
    const to = forward ? this.past : this.future
    const at = file ? from.findLastIndex((e) => e.files.some((d) => d.key === file && d.before !== undefined && d.after !== undefined)) : from.length - 1
    const entry = from[at]
    if (!entry) return this.status()
    const current = snapshot(project)
    const files = new Map(current.files)
    const edges = new Map(current.graph.edges.map((e) => [e.id, e]))
    const boards = boardMap(current.graph)
    const layout = layoutMap(current.graph)
    const members = memberMap(current.graph)
    const apply = <T>(map: Map<string, T>, deltas: Change<T>[]) => {
      for (const delta of deltas) {
        const expected = forward ? delta.before : delta.after
        const desired = forward ? delta.after : delta.before
        if (!equal(map.get(delta.key), expected)) {
          throw new MaquestError(`Cannot ${forward ? 'redo' : 'undo'}: ${delta.key} was changed outside this history. No files were changed.`)
        }
        if (desired === undefined) map.delete(delta.key)
        else map.set(delta.key, desired)
      }
    }
    apply(files, entry.files)
    apply(edges, entry.edges)
    apply(boards, entry.boards)
    apply(layout, entry.layout)
    apply(members, entry.members)

    // Check relationships against the merged result, including new external links/children.
    // Map documents (maps/x.map.json) travel with their node file; only .md files are nodes.
    const nodeFiles = [...files].filter(([file]) => file.endsWith('.md'))
    const ids = new Set(nodeFiles.map(([file]) => path.basename(file, '.md')))
    // Only a file this step brings back can clash; duplicates that were already in the project are not its business.
    const returning = entry.files.filter((d) => d.key.endsWith('.md') && files.has(d.key) && !current.files.has(d.key)).map((d) => path.basename(d.key, '.md'))
    if (returning.some((id) => nodeFiles.filter(([name]) => path.basename(name, '.md') === id).length > 1))
      throw new MaquestError('Cannot restore history: a node id is already used in another folder. No files were changed.')
    const removedIds = new Set(
      [...current.files.keys()]
        .filter((file) => file.endsWith('.md'))
        .map((file) => path.basename(file, '.md'))
        .filter((id) => !ids.has(id)),
    )
    const changedFiles = new Set(entry.files.map((delta) => delta.key))
    for (const [file, content] of nodeFiles) {
      const parent = parseFrontmatter(content).data.parent
      if (typeof parent === 'string' && !ids.has(parent) && (removedIds.has(parent) || changedFiles.has(file))) {
        throw new MaquestError(`Cannot restore history: ${file} refers to missing parent ${parent}. No files were changed.`)
      }
    }
    const changedEdges = new Set(entry.edges.map((delta) => delta.key))
    for (const edge of edges.values()) {
      if ((!ids.has(edge.source) || !ids.has(edge.target)) && (changedEdges.has(edge.id) || removedIds.has(edge.source) || removedIds.has(edge.target))) {
        throw new MaquestError(`Cannot restore history: edge ${edge.id} refers to a missing node. No files were changed.`)
      }
    }
    for (const delta of entry.layout) {
      if (layout.has(delta.key) && !ids.has(layoutNode(delta.key)))
        throw new MaquestError(`Cannot restore history: layout node ${delta.key} no longer exists. No files were changed.`)
    }
    const laidOut = new Set([...layout.keys()].map(layoutNode))
    for (const id of removedIds) {
      if (laidOut.has(id)) throw new MaquestError(`Cannot restore history: externally added layout still refers to ${id}. No files were changed.`)
    }
    const graphChanged = entry.edges.length > 0 || entry.boards.length > 0 || entry.layout.length > 0 || entry.members.length > 0
    // Recheck raw bytes immediately before writing, catching non-cooperating disk editors.
    for (const delta of entry.files) {
      const file = path.join(project.root, delta.key)
      const actual = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined
      if (actual !== current.files.get(delta.key)) throw new MaquestError(`Cannot restore history: ${delta.key} changed concurrently. No files were changed.`)
    }
    const graphFile = path.join(project.root, GRAPH_FILE)
    if (graphChanged && !equal(Graph.parse(JSON.parse(fs.readFileSync(graphFile, 'utf8'))), current.graph)) {
      throw new MaquestError('Cannot restore history: graph.json changed concurrently. No files were changed.')
    }
    try {
      for (const delta of entry.files) {
        const content = files.get(delta.key)
        const file = path.join(project.root, delta.key)
        if (content === undefined) fs.rmSync(file, { force: true })
        else writeAtomic(file, content)
      }
      if (graphChanged) {
        const restored = [...boards.values()].map(({ legacy, ...meta }) => {
          const ids = [...members.keys()].filter((key) => key.startsWith(`${meta.id}\0`)).map(layoutNode)
          // Keep the current card order and append restored cards.
          const order = current.graph.boards.find((b) => b.id === meta.id)?.nodes ?? []
          const nodes = legacy && !ids.length ? undefined : [...order.filter((id) => ids.includes(id)), ...ids.filter((id) => !order.includes(id))]
          return {
            ...meta,
            nodes,
            layout: Object.fromEntries([...layout].filter(([key]) => key.startsWith(`${meta.id}\0`)).map(([key, at]) => [layoutNode(key), at])),
          }
        })
        writeAtomic(graphFile, JSON.stringify({ edges: [...edges.values()], boards: restored }, null, 2) + '\n')
      }
    } catch (error) {
      // Keep a failed filesystem write from leaving a half-restored history entry.
      for (const delta of entry.files) {
        const content = current.files.get(delta.key)
        const file = path.join(project.root, delta.key)
        if (content === undefined) fs.rmSync(file, { force: true })
        else writeAtomic(file, content)
      }
      if (graphChanged) writeAtomic(graphFile, JSON.stringify(current.graph, null, 2) + '\n')
      throw error
    }
    from.splice(at, 1)
    to.push(entry)
    return this.status()
  }
}
