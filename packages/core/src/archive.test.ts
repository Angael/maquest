import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { zipSync, strToU8 } from 'fflate'
import { exportProjectArchive, importProjectArchive, readProjectArchive } from './archive'
import { Project, writeAgentFiles } from './project'

const tmpDir = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), `maquest-archive-${prefix}-`))

test('a project round-trips through an archive without git or machine-specific agent config', () => {
  const root = path.join(tmpDir('src'), 'My Saga')
  const p = Project.init(root, { name: 'My Saga', kind: 'novel' })
  const node = p.createNode({ type: 'note', title: 'Hero', body: 'Brave.' })
  writeAgentFiles(root, { command: '/usr/bin/node', args: ['mcp.js'] })
  fs.mkdirSync(path.join(root, 'media'), { recursive: true })
  fs.writeFileSync(path.join(root, 'media', 'map.png'), new Uint8Array([1, 2, 3]))
  fs.mkdirSync(path.join(root, '.git'))
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')

  const { data, files } = exportProjectArchive(root)
  assert.ok(files > 0)
  const read = readProjectArchive(data)
  assert.equal(read.name, 'My Saga')
  assert.ok(!read.files.has('.git/HEAD'))
  assert.ok(!read.files.has('.mcp.json'))
  assert.ok(!read.files.has('.codex/config.toml'))
  assert.ok(read.files.has('AGENTS.md'))

  const imported = importProjectArchive(data, tmpDir('dest'))
  assert.equal(path.basename(imported), 'My Saga')
  const copy = new Project(imported)
  assert.equal(copy.config().name, 'My Saga')
  assert.equal(copy.getNode(node.id)?.body.trim(), 'Brave.')
  assert.deepEqual([...fs.readFileSync(path.join(imported, 'media', 'map.png'))], [1, 2, 3])
  assert.throws(() => importProjectArchive(data, path.dirname(imported)), /already exists/)
})

test('an archive zipped without a top folder imports into an empty chosen folder', () => {
  const data = zipSync({ 'maquest.json': strToU8(JSON.stringify({ name: 'Flat', kind: 'mixed' })), 'notes/a.md': strToU8('---\ntitle: A\n---\n') })
  const dest = tmpDir('flat')
  assert.equal(importProjectArchive(data, dest, { intoParent: true }), dest)
  assert.ok(fs.existsSync(path.join(dest, 'notes', 'a.md')))
})

test('archives that are not projects or escape the folder are refused', () => {
  assert.throws(() => readProjectArchive(zipSync({ 'readme.txt': strToU8('hi') })), /isn't a Maquest project/)
  assert.throws(() => readProjectArchive(strToU8('not a zip')), /Not a zip/)
  assert.throws(() => readProjectArchive(zipSync({ 'p/maquest.json': strToU8('{}'), 'p/../../evil.txt': strToU8('x') })), /Unsafe path/)
})
