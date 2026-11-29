import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Project } from './project'
import {
  SyncError,
  conflictHunks,
  linkProject,
  mergeFile,
  mergeJson,
  mergeText,
  openConflicts,
  readSyncState,
  resolveConflict,
  sha256,
  syncProject,
  type CloudProject,
  type Manifest,
  type Remote,
} from './sync'

/** The sync service in memory, with the same rules (revisions, blob checks, size limit). */
class MemoryRemote implements Remote {
  blobs = new Map<string, Uint8Array>()
  projects = new Map<string, { name: string; rev: number; files: Manifest; updatedAt: string }>()
  constructor(readonly limit = Infinity) {}
  me() {
    return Promise.resolve({ email: 'a@example.com', maxProjectBytes: this.limit })
  }
  list(): Promise<CloudProject[]> {
    return Promise.resolve(
      [...this.projects].map(([id, p]) => ({ id, name: p.name, rev: p.rev, size: 0, files: Object.keys(p.files).length, updatedAt: p.updatedAt })),
    )
  }
  async create(name: string) {
    const id = `p${this.projects.size + 1}`
    this.projects.set(id, { name, rev: 0, files: {}, updatedAt: '' })
    return (await this.list()).find((p) => p.id === id)!
  }
  remove(id: string) {
    this.projects.delete(id)
    return Promise.resolve()
  }
  private get(id: string) {
    const p = this.projects.get(id)
    if (!p) throw new SyncError('not_found', 'gone')
    return p
  }
  manifest(id: string) {
    try {
      const p = this.get(id)
      return Promise.resolve({ id, name: p.name, rev: p.rev, size: 0, updatedAt: p.updatedAt, files: structuredClone(p.files) })
    } catch (error) {
      return Promise.reject(error as Error)
    }
  }
  missing(_id: string, hashes: string[]) {
    return Promise.resolve(hashes.filter((h) => !this.blobs.has(h)))
  }
  upload(_id: string, hash: string, data: Uint8Array) {
    assert.equal(sha256(data), hash)
    this.blobs.set(hash, data)
    return Promise.resolve()
  }
  download(_id: string, hash: string) {
    return Promise.resolve(this.blobs.get(hash)!)
  }
  async commit(id: string, rev: number, files: Manifest, name?: string) {
    const p = (await this.manifest(id)) && this.get(id)
    if (p.rev !== rev) throw new SyncError('conflict', 'moved', { rev: p.rev })
    for (const f of Object.values(files)) assert.ok(this.blobs.has(f.hash), 'blob uploaded before commit')
    const size = Object.values(files).reduce((s, f) => s + f.size, 0)
    if (size > this.limit) throw new SyncError('too_big', 'too big', { size, limit: this.limit })
    Object.assign(p, { rev: p.rev + 1, files, name: name ?? p.name, updatedAt: new Date().toISOString() })
    return { rev: p.rev, updatedAt: p.updatedAt }
  }
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'maquest-sync-'))
const write = (root: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), text)
}
const enc2 = (s: string) => new TextEncoder().encode(s)
const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v))
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

/** Two computers with the same cloud project: A uploaded it, B downloaded it. */
async function pair() {
  const remote = new MemoryRemote()
  const a = Project.init(path.join(tmp(), 'a'), { name: 'Saga' }).root
  write(a, 'notes/plot.md', '---\ntitle: Plot\n---\n\nOne\nTwo\nThree\nFour\nFive\n')
  const { id } = await remote.create('Saga')
  linkProject(a, 'mem', id)
  await syncProject(a, remote)
  const b = path.join(tmp(), 'b')
  fs.mkdirSync(b)
  linkProject(b, 'mem', id)
  await syncProject(b, remote)
  return { remote, a, b, id }
}

test('uploads a project and downloads it on another computer', async () => {
  const { a, b } = await pair()
  assert.equal(read(b, 'notes/plot.md'), read(a, 'notes/plot.md'))
  assert.equal(read(b, 'maquest.json'), read(a, 'maquest.json'))
  assert.equal(readSyncState(b)!.rev, 1)
})

test('changes on one computer reach the other, deletions too', async () => {
  const { remote, a, b } = await pair()
  write(a, 'notes/new.md', 'hello')
  fs.rmSync(path.join(a, 'notes/plot.md'))
  const pushed = await syncProject(a, remote)
  assert.deepEqual(pushed.pushed, ['notes/new.md'])
  const pulled = await syncProject(b, remote)
  assert.deepEqual(pulled.pulled.toSorted(), ['notes/new.md', 'notes/plot.md'])
  assert.equal(read(b, 'notes/new.md'), 'hello')
  assert.ok(!fs.existsSync(path.join(b, 'notes/plot.md')))
  assert.equal(readSyncState(b)!.lastPull!.paths.length, 2)
})

test('edits to different parts of a file on both computers merge', async () => {
  const { remote, a, b } = await pair()
  write(a, 'notes/plot.md', '---\ntitle: Plot\n---\n\nOne!\nTwo\nThree\nFour\nFive\n')
  write(b, 'notes/plot.md', '---\ntitle: Plot\nstatus: draft\n---\n\nOne\nTwo\nThree\nFour\nFive!\n')
  await syncProject(a, remote)
  const r = await syncProject(b, remote)
  assert.deepEqual(r.merged, ['notes/plot.md'])
  assert.deepEqual(r.conflicts, [])
  const merged = read(b, 'notes/plot.md')
  assert.match(merged, /status: draft/)
  assert.match(merged, /One!\nTwo\nThree\nFour\nFive!/)
  await syncProject(a, remote)
  assert.equal(read(a, 'notes/plot.md'), merged)
})

test('overlapping edits become a conflict that keeps the local file and lets everything else sync', async () => {
  const { remote, a, b } = await pair()
  write(a, 'notes/plot.md', '---\ntitle: Plot\n---\n\nOne\nTwo (A)\nThree\nFour\nFive\n')
  write(a, 'notes/other.md', 'from A')
  await syncProject(a, remote)
  write(b, 'notes/plot.md', '---\ntitle: Plot\n---\n\nOne\nTwo (B)\nThree\nFour\nFive\n')
  write(b, 'notes/mine.md', 'from B')
  const r = await syncProject(b, remote)
  assert.equal(r.conflicts.length, 1)
  assert.equal(r.conflicts[0].path, 'notes/plot.md')
  assert.match(read(b, 'notes/plot.md'), /Two \(B\)/)
  assert.equal(read(b, 'notes/other.md'), 'from A')
  await syncProject(a, remote)
  assert.equal(read(a, 'notes/mine.md'), 'from B')
  // A keeps its version until B decides.
  assert.match(read(a, 'notes/plot.md'), /Two \(A\)/)
  // A second sync still reports it.
  assert.equal((await syncProject(b, remote)).conflicts.length, 1)
  assert.equal(openConflicts(b).length, 1)
})

test('resolving a conflict: mine, theirs and both', async () => {
  for (const keep of ['mine', 'theirs', 'both'] as const) {
    const { remote, a, b } = await pair()
    write(a, 'notes/plot.md', 'A version\n')
    await syncProject(a, remote)
    write(b, 'notes/plot.md', 'B version\n')
    await syncProject(b, remote)
    resolveConflict(b, 'notes/plot.md', keep)
    assert.equal(openConflicts(b).length, 0)
    const r = await syncProject(b, remote)
    assert.deepEqual(r.conflicts, [])
    await syncProject(a, remote)
    const expected = keep === 'mine' ? 'B version\n' : keep === 'theirs' ? 'A version\n' : read(b, 'notes/plot.md')
    assert.equal(read(b, 'notes/plot.md'), expected)
    assert.equal(read(a, 'notes/plot.md'), expected)
    if (keep === 'both') assert.match(expected, /B version[\s\S]*From the other computer[\s\S]*A version/)
    if (keep === 'theirs') assert.ok(fs.readdirSync(path.join(b, '.maquest/sync/replaced')).length)
  }
})

test('an agent-merged file resolves the conflict with its content', async () => {
  const { remote, a, b } = await pair()
  write(a, 'notes/plot.md', 'A\n')
  await syncProject(a, remote)
  write(b, 'notes/plot.md', 'B\n')
  await syncProject(b, remote)
  resolveConflict(b, 'notes/plot.md', 'mine', 'A and B\n')
  await syncProject(b, remote)
  await syncProject(a, remote)
  assert.equal(read(a, 'notes/plot.md'), 'A and B\n')
})

test('binary files changed on both computers conflict; keep both writes a copy', async () => {
  const { remote, a, b } = await pair()
  write(a, 'media/map.png', 'png-a')
  await syncProject(a, remote)
  await syncProject(b, remote)
  write(a, 'media/map.png', 'png-a2')
  await syncProject(a, remote)
  write(b, 'media/map.png', 'png-b')
  const r = await syncProject(b, remote)
  assert.equal(r.conflicts[0]?.kind, 'binary')
  resolveConflict(b, 'media/map.png', 'both')
  await syncProject(b, remote)
  await syncProject(a, remote)
  assert.equal(read(a, 'media/map.png'), 'png-b')
  assert.equal(read(a, 'media/map (other computer).png'), 'png-a2')
})

test('an edit beats a deletion on the other computer', async () => {
  const { remote, a, b } = await pair()
  fs.rmSync(path.join(a, 'notes/plot.md'))
  await syncProject(a, remote)
  write(b, 'notes/plot.md', 'kept\n')
  await syncProject(b, remote)
  await syncProject(a, remote)
  assert.equal(read(a, 'notes/plot.md'), 'kept\n')
})

test('a commit that loses the race starts over', async () => {
  const { remote, a, b } = await pair()
  write(a, 'notes/x.md', 'x')
  write(b, 'notes/y.md', 'y')
  // A commits between B's manifest read and B's commit.
  const original = remote.manifest.bind(remote)
  let once = true
  remote.manifest = async (id) => {
    const m = await original(id)
    if (once) {
      once = false
      const plain = Object.assign(Object.create(MemoryRemote.prototype) as MemoryRemote, remote, { manifest: original })
      await syncProject(a, plain)
    }
    return m
  }
  const r = await syncProject(b, remote)
  assert.equal(r.rev, 3, 'A committed rev 2, B retried on top of it')
  await syncProject(a, remote)
  assert.equal(read(a, 'notes/y.md'), 'y')
  assert.equal(read(b, 'notes/x.md'), 'x')
})

test('a project over the limit fails to sync without changing anything', async () => {
  const remote = new MemoryRemote(1000)
  const root = Project.init(path.join(tmp(), 'big'), { name: 'Big' }).root
  write(root, 'media/huge.bin', 'x'.repeat(2000))
  const { id } = await remote.create('Big')
  linkProject(root, 'mem', id)
  await assert.rejects(syncProject(root, remote, { maxBytes: 1000 }), (e: unknown) => e instanceof SyncError && e.code === 'too_big')
  assert.equal(remote.projects.get(id)!.rev, 0)
})

test('git folders and sync bookkeeping are never synced', async () => {
  const { remote, a, id } = await pair()
  write(a, '.git/HEAD', 'ref')
  write(a, '.mcp.json', '{}')
  await syncProject(a, remote)
  const files = Object.keys(remote.projects.get(id)!.files)
  assert.ok(!files.some((f) => f.startsWith('.git/') || f.startsWith('.maquest/') || f === '.mcp.json'))
})

test('graph.json merges by id; layout conflicts keep this computer’s positions', () => {
  const base = { edges: [{ id: 'e1', source: 'a', target: 'b' }], boards: [{ id: 'main', layout: { a: { x: 0, y: 0 } }, nodes: ['a'] }] }
  const ours = { edges: [...base.edges, { id: 'e2', source: 'a', target: 'c' }], boards: [{ id: 'main', layout: { a: { x: 10, y: 0 } }, nodes: ['a', 'c'] }] }
  const theirs = {
    edges: [{ id: 'e1', source: 'a', target: 'b', label: 'knows' }],
    boards: [{ id: 'main', layout: { a: { x: 99, y: 5 } }, nodes: ['a', 'd'] }],
  }
  const merged = JSON.parse(new TextDecoder().decode(mergeFile('graph.json', enc(base), enc(ours), enc(theirs))!))
  assert.deepEqual(merged.edges, [
    { id: 'e1', source: 'a', target: 'b', label: 'knows' },
    { id: 'e2', source: 'a', target: 'c' },
  ])
  assert.deepEqual(merged.boards[0].layout.a, { x: 10, y: 5 })
  assert.deepEqual(merged.boards[0].nodes, ['a', 'c', 'd'])
})

test('JSON and text merges report real conflicts', () => {
  assert.deepEqual(mergeJson({ a: 1 }, { a: 2 }, { a: 3 }), { ok: false })
  assert.deepEqual(mergeJson({ a: 1 }, { a: 2, b: 1 }, { a: 1, c: 1 }), { ok: true, value: { a: 2, b: 1, c: 1 } })
  // Deleted on one side, unchanged on the other: stays deleted.
  assert.deepEqual(mergeJson({ l: [{ id: 'x' }, { id: 'y' }] }, { l: [{ id: 'x' }] }, { l: [{ id: 'x' }, { id: 'y' }] }), {
    ok: true,
    value: { l: [{ id: 'x' }] },
  })
  assert.equal(mergeText('a\nb\nc', 'A\nb\nc', 'a\nb\nC'), 'A\nb\nC')
  assert.equal(mergeText('a\nb\nc', 'X\nb\nc', 'Y\nb\nc'), null)
})

const doc = (stamp: string, body: string) => `---\ntitle: Hall\nupdated: ${stamp}\n---\n\n${body}`

test('save stamps never cause conflicts: the later one stands and conflict views leave them out', () => {
  const base = doc('2026-01-01T00:00:00.000Z', 'One\nTwo\nThree\nFour\n')
  const ours = doc('2026-01-02T00:00:00.000Z', 'One!\nTwo\nThree\nFour\n')
  const theirs = doc('2026-01-03T00:00:00.000Z', 'One\nTwo\nThree\nFour!\n')
  const merged = new TextDecoder().decode(mergeFile('locations/hall.md', enc2(base), enc2(ours), enc2(theirs))!)
  assert.match(merged, /updated: 2026-01-03T00:00:00\.000Z/)
  assert.match(merged, /One!\nTwo\nThree\nFour!/)
  const clash = doc('2026-01-03T00:00:00.000Z', 'Uno\nTwo\nThree\nFour\n')
  assert.deepEqual(conflictHunks(base, ours, clash), [{ mine: 'One!', theirs: 'Uno' }])
})
