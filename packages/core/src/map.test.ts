import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Project } from './project'
import {
  type MapDoc,
  applyMapOps,
  doorSpot,
  drawStructure,
  extendMap,
  MapDoc as MapSchema,
  lightField,
  moveDoorEnd,
  paintTerrain,
  regrid,
  renderMap,
  areaRegions,
  emptyMap,
  explore,
  lineMeasure,
  mapSummary,
  mapSvg,
  objectArea,
  pathCells,
  roomRegion,
  sight,
  traceCell,
  wallGeometry,
  formatDistance,
  sightSegments,
  intersection,
  rectRegion,
  visibility,
  type MapOp,
  type Pair,
} from './map'

const tmp = () => Project.init(fs.mkdtempSync(path.join(os.tmpdir(), 'maquest-map-')), { name: 'Maps' })

const area = (m: ReturnType<typeof roomRegion>) =>
  m.reduce(
    (sum, poly) =>
      sum +
      poly.reduce((s, ring, i) => {
        let a = 0
        for (let k = 0; k + 1 < ring.length; k++) a += ring[k][0] * ring[k + 1][1] - ring[k + 1][0] * ring[k][1]
        return s + (i ? -1 : 1) * Math.abs(a / 2)
      }, 0),
    0,
  )

const hero = (x: number, y: number): MapOp => ({ op: 'token', id: 'hero', set: { name: 'Hero', x, y, player: true } })

const sightOf = (tokens: object[]) => MapSchema.parse({ tokens }).sight

const stroke = (x0: number, x1: number, y = 5) => [
  { x: x0, y },
  { x: x1, y },
]

const kinds = (d: MapDoc) => d.objects.map((o) => (o.kind === 'area' ? o.fill.texture : o.kind))

const edit = (doc: MapDoc, ops: MapOp[]) => applyMapOps(doc, ops).doc

test('rooms merge and cut in order', () => {
  const doc = edit(emptyMap(), [
    { op: 'add', object: { kind: 'room', x: 5, y: 5, shape: { type: 'rect', w: 4, h: 4 } } },
    { op: 'add', object: { kind: 'room', x: 8, y: 5, shape: { type: 'rect', w: 4, h: 2 } } },
    { op: 'add', object: { kind: 'room', op: 'subtract', x: 5, y: 5, shape: { type: 'rect', w: 2, h: 2 } } },
  ])
  // 16 + 8 - overlap(1×2 = 2) - hole 4
  assert.ok(Math.abs(area(roomRegion(doc)) - 18) < 1e-6)
})

test('a subtract circle on a hidden layer does not cut until its layer shows; groups swap', () => {
  let doc = edit(emptyMap(), [
    { op: 'layer', name: 'Before', group: 'battle' },
    { op: 'layer', name: 'After', group: 'battle', visible: false },
    { op: 'add', object: { kind: 'room', x: 5, y: 5, shape: { type: 'rect', w: 4, h: 4 } } },
    { op: 'add', object: { kind: 'room', op: 'subtract', x: 7, y: 5, layers: ['layer2'], shape: { type: 'ellipse', rx: 1, ry: 1 } } },
  ])
  assert.ok(Math.abs(area(roomRegion(doc)) - 16) < 1e-6)
  doc = edit(doc, [{ op: 'show', layer: 'layer2' }])
  assert.equal(doc.layers.find((l) => l.id === 'layer1')!.visible, false)
  assert.ok(area(roomRegion(doc)) < 15)
})

test('doors cut the walls and block sight only while closed', () => {
  const doc = edit(emptyMap(), [
    { op: 'add', object: { kind: 'room', x: 5, y: 5, shape: { type: 'rect', w: 4, h: 4 } } },
    { op: 'add', object: { kind: 'door', id: 'd', x: 7, y: 5, rotation: 90 } },
  ])
  const geo = wallGeometry(doc)
  // The ring is split by the door gap into one open chain.
  assert.equal(geo.rooms.length, 1)
  const closed = sightSegments(geo).length
  const open = sightSegments(wallGeometry(edit(doc, [{ op: 'update', id: 'd', set: { open: true } }]))).length
  // The door line plus the four sides of the gap it cut.
  assert.equal(closed, open + 5)
})

test('fog: a player inside a closed room sees only the room; explored grows', () => {
  const doc = edit(emptyMap(), [
    { op: 'add', object: { kind: 'room', x: 5, y: 5, shape: { type: 'rect', w: 4, h: 4 } } },
    { op: 'token', set: { name: 'Hero', x: 5.5, y: 5.5, player: true } },
    { op: 'fog', enabled: true },
  ])
  const s = sight(doc)
  const seen = area(s.visible)
  assert.ok(seen > 15 && seen < 16.5, `saw ${seen}`)
  const explored = explore([], s.visible)
  assert.ok(Math.abs(area(explored) - seen) < 0.1)
})

test('fog: in the dark a player sees only lit areas and what is close', () => {
  const doc = edit(emptyMap(), [
    { op: 'token', set: { name: 'Hero', x: 5.5, y: 5.5, player: true } },
    { op: 'sight', dark: 2 },
    { op: 'add', object: { kind: 'light', x: 15.5, y: 5.5, radius: 3 } },
    { op: 'light', enabled: true, ambient: 0 },
    { op: 'fog', enabled: true },
  ])
  const seen = area(sight(doc).visible)
  // The circle around the hero, plus the light and a little of its glow.
  assert.ok(seen > Math.PI * (4 + 6) && seen < Math.PI * (4 + 25), `saw ${seen}`)
  // Without the simulation everything is evenly lit.
  assert.ok(area(sight(edit(doc, [{ op: 'light', enabled: false }])).visible) > 500)
})

test('a separate room keeps its own walls inside another room', () => {
  const outer = { op: 'add', object: { kind: 'room', x: 10, y: 10, shape: { type: 'rect', w: 10, h: 10 } } } as const
  const merged = edit(emptyMap(), [outer, { op: 'add', object: { kind: 'room', x: 10, y: 10, shape: { type: 'rect', w: 4, h: 4 } } }])
  const nested = edit(emptyMap(), [outer, { op: 'add', object: { kind: 'room', x: 10, y: 10, shape: { type: 'rect', w: 4, h: 4 }, op: 'separate' } }])
  assert.equal(wallGeometry(merged).rooms.length, 1)
  assert.equal(wallGeometry(nested).rooms.length, 2)
  // Same floor either way; a player inside the inner room sees only it.
  assert.ok(Math.abs(area(roomRegion(nested)) - 100) < 1e-6)
  const seen = area(
    sight(
      edit(nested, [
        { op: 'token', set: { name: 'Hero', x: 10.5, y: 10.5, player: true } },
        { op: 'fog', enabled: true },
      ]),
    ).visible,
  )
  assert.ok(seen > 14 && seen < 16.5, `saw ${seen}`)
})

const levelAt = (doc: MapDoc, x: number, y: number) => {
  const f = lightField(doc)
  return f.level[Math.floor((y / doc.grid.rows) * f.h) * f.w + Math.floor((x / doc.grid.cols) * f.w)]
}

test('light zones set the level of a room, and it only leaks through open or see-through doors', () => {
  const doc = edit(emptyMap(), [
    { op: 'add', object: { kind: 'room', x: 5, y: 5, shape: { type: 'rect', w: 4, h: 4 } } },
    { op: 'add', object: { kind: 'zone', x: 5, y: 5, shape: { type: 'rect', w: 4, h: 4 }, level: 80 } },
    { op: 'add', object: { kind: 'door', id: 'd', x: 5, y: 3 } },
    { op: 'light', enabled: true, ambient: 0 },
    { op: 'fog', enabled: true },
    { op: 'token', set: { name: 'Hero', x: 5.5, y: 0.5, player: true } },
  ])
  assert.ok(Math.abs(levelAt(doc, 5, 5) - 0.8) < 0.01)
  assert.ok(levelAt(doc, 5, 2.5) < 0.001, 'a closed door keeps the light in')
  assert.ok(area(intersection(sight(doc).visible, rectRegion(3, 3, 4, 4))) < 0.01)
  for (const set of [{ open: true }, { transparent: true }, { broken: true }, { variant: 'window' }]) {
    const lit = edit(doc, [{ op: 'update', id: 'd', set }])
    assert.ok(levelAt(lit, 5, 2.5) > 0.05, JSON.stringify(set))
    // From the dark street a player sees into the lit tavern.
    assert.ok(area(intersection(sight(lit).visible, rectRegion(3, 3, 4, 4))) > 0.5, JSON.stringify(set))
  }
})

test('light fades with distance and creeps around a corner it does not shine on, never through walls', () => {
  const doc = drawStructure(
    drawStructure(
      edit(emptyMap(), [
        { op: 'light', enabled: true, ambient: 0 },
        { op: 'add', object: { kind: 'light', x: 5.5, y: 5.5, radius: 9 } },
        { op: 'add', object: { kind: 'room', x: 5.5, y: 5.5, shape: { type: 'rect', w: 5, h: 5 } } },
      ]),
      { x: 10, y: 5.5, rotation: 0, shape: { type: 'rect', w: 4, h: 1 } },
      false,
    ),
    { x: 11.5, y: 8, rotation: 0, shape: { type: 'rect', w: 1, h: 5 } },
    false,
  )
  assert.ok(levelAt(doc, 6, 5.5) > levelAt(doc, 7.5, 5.5))
  assert.ok(levelAt(doc, 7.5, 5.5) > levelAt(doc, 10, 5.5))
  // Around the corner: dimmer and dimmer, but not black.
  assert.ok(levelAt(doc, 11.5, 7) > 0.02)
  assert.ok(levelAt(doc, 11.5, 7) > levelAt(doc, 11.5, 9.5))
  assert.ok(levelAt(doc, 9.5, 8) < 0.001)
  assert.match(mapSvg(doc, { lighting: 'player' }), /data:image\/png;base64/)
  assert.doesNotMatch(mapSvg(doc), /data:image/)
})

test('older maps with light levels and lit rooms open as percent levels and zones', () => {
  const p = tmp()
  const n = p.createNode({ type: 'map', title: 'Old' })
  const file = path.join(p.root, 'maps', `${n.id}.map.json`)
  fs.writeFileSync(
    file,
    JSON.stringify({
      objects: [
        { id: 'room1', kind: 'room', x: 5, y: 5, shape: { type: 'rect', w: 4, h: 4 }, op: 'add', light: 'dim' },
        { id: 'light1', kind: 'light', x: 5, y: 5, bright: 4, dim: 8 },
      ],
      fog: { enabled: true, ambient: 'dark' },
    }),
  )
  const doc = p.readMap(n.id)
  assert.deepEqual(doc.light, { enabled: true, ambient: 0 })
  assert.deepEqual(
    doc.objects.map((o) => [o.id, o.kind, 'level' in o && o.level, 'radius' in o && o.radius]),
    [
      ['room1', 'room', false, false],
      ['light1', 'light', 100, 8],
      ['room1-light', 'zone', 40, false],
    ],
  )
  // Reading what was written changes nothing more.
  p.writeMap(n.id, doc)
  assert.deepEqual(p.readMap(n.id), doc)
})

const line = (id: string, x: number, y: number, dx: number, dy: number) => ({
  op: 'add' as const,
  object: {
    kind: 'wall',
    id,
    x,
    y,
    shape: {
      type: 'path',
      points: [
        { x: 0, y: 0 },
        { x: dx, y: dy },
      ],
    },
  },
})

test('doors fill corridors and gaps, sit at the mouth, and leave no slit for sight', () => {
  const base = edit(emptyMap(), [{ op: 'add', object: { kind: 'room', x: 5, y: 5, shape: { type: 'rect', w: 6, h: 6 } } }])
  const doc = drawStructure(base, { x: 11, y: 5, rotation: 0, shape: { type: 'rect', w: 6, h: 2 } }, false)
  const spot = (x: number, y: number) => doorSpot(wallGeometry(doc), { x, y }, 0.25)
  // The corridor starts at x = 8 and is two cells wide.
  assert.deepEqual(spot(8.4, 5.3), { x: 8, y: 5, rotation: 90, width: 1.75 })
  assert.deepEqual(spot(7.8, 4.9), { x: 8, y: 5, rotation: 90, width: 1.75 })
  assert.deepEqual(spot(11.1, 5.2), { x: 11, y: 5, rotation: 90, width: 1.75 })
  // On the wall of the room it is a plain door.
  assert.deepEqual(spot(4.3, 2.1), { x: 4.5, y: 2, rotation: 0 })
  assert.equal(spot(20, 15), null)
  const shut = edit(doc, [
    { op: 'add', object: { kind: 'door', ...spot(8.4, 5.3) } },
    { op: 'token', set: { name: 'A', x: 5, y: 5, player: true } },
  ])
  assert.equal(area(intersection(sight(shut).visible, rectRegion(8.1, 3, 10, 5))), 0)
  const open = edit(shut, [{ op: 'update', id: 'door1', set: { open: true } }])
  // An open door leaf throws no shadow: the player sees the corridor as if there was no door.
  assert.ok(Math.abs(area(sight(open).visible) - area(sight(edit(open, [{ op: 'remove', ids: ['door1'] }])).visible)) < 1e-6)

  // A gap left between two free walls, at any angle.
  const walls = edit(emptyMap(), [line('a', 2, 2, 3, 3), line('b', 6, 6, 3, 3)])
  const gap = doorSpot(wallGeometry(walls), { x: 5.4, y: 5.6 }, 0.25)!
  assert.deepEqual([gap.x, gap.y, gap.rotation], [5.5, 5.5, 45])
  assert.ok(Math.abs(gap.width! - (Math.SQRT2 - 0.25)) < 0.01)
})

test('dragging one end of a door keeps the other end in place', () => {
  const next = moveDoorEnd({ x: 5, y: 5, rotation: 0, width: 2 }, 1, { x: 4, y: 8 })
  assert.deepEqual(next, { x: 4, y: 6.5, rotation: 90, width: 3 })
  const other = moveDoorEnd({ x: 5, y: 5, rotation: 0, width: 2 }, -1, { x: 3, y: 5 })
  assert.deepEqual(other, { x: 4.5, y: 5, rotation: 0, width: 3 })
})

const rect = (x: number, y: number, w: number, h: number) => ({ x, y, rotation: 0, shape: { type: 'rect' as const, w, h } })

test('drawn spaces that touch or overlap become one shape, older cuts included', () => {
  let doc = drawStructure(emptyMap(), rect(3, 3, 4, 4), false)
  doc = drawStructure(doc, rect(12, 3, 4, 4), false)
  assert.equal(doc.objects.length, 2)
  // The corridor only shares edges with both rooms.
  doc = drawStructure(doc, rect(7.5, 3, 5, 1), false)
  assert.equal(doc.objects.length, 1)
  assert.equal(area(roomRegion(doc)), 37)
  const cut = edit(doc, [{ op: 'add', object: { kind: 'room', op: 'subtract', ...rect(3, 3, 1, 1) } }])
  const next = drawStructure(cut, rect(20, 10, 2, 2), false)
  assert.ok(next.objects.every((o) => o.kind === 'room' && o.op === 'add'))
  assert.equal(area(roomRegion(next)), 40)
})

test('a solid closed wall is hatched like the rock around rooms', () => {
  const doc = edit(emptyMap(), [{ op: 'add', object: { kind: 'wall', solid: true, x: 5, y: 5, shape: { type: 'rect', w: 2, h: 2 } } }])
  assert.match(mapSvg(doc), /url\(#hatching\)/)
  assert.doesNotMatch(mapSvg(doc), /tex-/)
})

test('ruler: line and traced cells with diagonal rules', () => {
  assert.deepEqual(lineMeasure({ x: 0.5, y: 0.5 }, { x: 3.5, y: 2.5 }, 'equal').cells, 3)
  assert.deepEqual(lineMeasure({ x: 0.5, y: 0.5 }, { x: 3.5, y: 2.5 }, 'alternate').cells, 4)
  let trace: Pair[] = []
  for (const c of [
    [0, 0],
    [3, 3],
    [3, 5],
  ] as Pair[])
    trace = traceCell(trace, c)
  assert.equal(trace.length, 6)
  assert.equal(pathCells(trace, 'equal'), 5)
  assert.equal(pathCells(trace, 'alternate'), 6)
  // Stepping back onto the previous cell undoes the step.
  assert.equal(traceCell(trace, [3, 4]).length, 5)
  assert.equal(formatDistance(5, { unit: { amount: 5, name: 'ft' } }), '25 ft')
  // A diagonal drag that clips the cells beside it still measures the diagonal, unless corners are kept.
  const stairs: Pair[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [1, 2],
    [2, 2],
    [3, 2],
    [3, 3],
  ]
  const walk = (corners: boolean) => stairs.reduce<Pair[]>((path, c) => traceCell(path, c, corners), [])
  assert.deepEqual(walk(false), [
    [0, 0],
    [1, 1],
    [2, 2],
    [3, 3],
  ])
  assert.deepEqual(walk(true), stairs)
  // Turning back from a diagonal onto a clipped cell shortens the path instead of adding to it.
  assert.deepEqual(traceCell(walk(false), [3, 2]), [
    [0, 0],
    [1, 1],
    [2, 2],
    [3, 2],
  ])
})

test('bake and join make single path objects', () => {
  const doc = edit(emptyMap(), [
    { op: 'add', object: { kind: 'area', id: 'a', x: 5, y: 5, shape: { type: 'rect', w: 4, h: 4 } } },
    { op: 'add', object: { kind: 'area', id: 'b', x: 5, y: 5, shape: { type: 'ellipse', rx: 1, ry: 1 } } },
    { op: 'bake', ids: ['a', 'b'], mode: 'subtract' },
    {
      op: 'add',
      object: {
        kind: 'wall',
        id: 'w1',
        x: 0,
        y: 0,
        shape: {
          type: 'path',
          points: [
            { x: 0, y: 0 },
            { x: 2, y: 0 },
          ],
        },
      },
    },
    {
      op: 'add',
      object: {
        kind: 'wall',
        id: 'w2',
        x: 0,
        y: 0,
        shape: {
          type: 'path',
          points: [
            { x: 4, y: 2 },
            { x: 2, y: 0 },
          ],
        },
      },
    },
    { op: 'join', ids: ['w1', 'w2'] },
  ])
  const a = doc.objects.find((o) => o.id === 'a')!
  assert.ok(a.kind === 'area' && a.shape.type === 'path' && a.shape.holes?.length === 1)
  assert.ok(Math.abs(objectArea(a) - (16 - Math.PI)) < 0.05)
  const w = doc.objects.find((o) => o.id === 'w1')!
  assert.ok(w.kind === 'wall' && w.shape.type === 'path' && w.shape.points.length === 3)
  assert.equal(
    doc.objects.some((o) => o.id === 'w2'),
    false,
  )
})

test('a failing op leaves the map unchanged and names the op', () => {
  const doc = emptyMap()
  assert.throws(
    () =>
      applyMapOps(doc, [
        { op: 'add', object: { kind: 'room', x: 1, y: 1, shape: { type: 'rect', w: 1, h: 1 } } },
        { op: 'update', id: 'nope', set: {} },
      ]),
    /#2 \(update\): No object nope/,
  )
  assert.equal(doc.objects.length, 0)
})

test('map nodes store their document next to the node and export to svg', () => {
  const p = tmp()
  const n = p.createNode({ type: 'map', title: 'Old Mill' })
  assert.ok(fs.existsSync(path.join(p.root, 'maps', `${n.id}.map.json`)))
  p.editMap(n.id, [
    { op: 'style', set: { floor: { texture: 'wood' } } },
    { op: 'add', object: { kind: 'room', x: 5, y: 5, shape: { type: 'rect', w: 4, h: 4 } } },
    { op: 'add', object: { kind: 'label', x: 5, y: 5, text: 'Mill & <Co>' } },
  ])
  assert.equal(p.readMap(n.id).objects.length, 2)
  const svg = mapSvg(p.readMap(n.id))
  assert.match(svg, /^<\?xml/)
  assert.match(svg, /<pattern id="tex-wood/)
  assert.match(svg, /Mill &amp; &lt;Co&gt;/)
  assert.match(mapSummary(p.readMap(n.id), true), /room1 room rect 4×4 at \(5, 5\)/)
  p.renameNode(n.id, 'mill')
  assert.equal(p.readMap('mill').objects.length, 2)
  p.deleteNode('mill')
  assert.equal(fs.existsSync(path.join(p.root, 'maps', 'mill.map.json')), false)
})

test('a closed door at an angle to its wall seals the gap it cuts', () => {
  const doc = edit(emptyMap(), [
    {
      op: 'add',
      object: {
        kind: 'wall',
        x: -1,
        y: 5,
        shape: {
          type: 'path',
          points: [
            { x: 0, y: 0 },
            { x: 40, y: 0 },
          ],
        },
      },
    },
    { op: 'add', object: { kind: 'door', x: 5, y: 5, rotation: 14, width: 1 } },
    { op: 'token', set: { name: 'A', x: 3.5, y: 2.5, player: true } },
  ])
  const below = intersection(sight(doc).visible, rectRegion(0, 5.3, 30, 15))
  assert.equal(area(below), 0)
  // Opening it lets sight through again.
  const open = edit(doc, [{ op: 'update', id: 'door1', set: { open: true } }])
  assert.ok(area(intersection(sight(open).visible, rectRegion(0, 5.3, 30, 15))) > 1)
})

test('vision never comes back empty at odd positions next to walls and doors', () => {
  const doc = edit(emptyMap({ cols: 12, rows: 12 }), [
    { op: 'add', object: { kind: 'room', x: 6, y: 6, shape: { type: 'rect', w: 6, h: 6 } } },
    { op: 'add', object: { kind: 'room', x: 9, y: 6, shape: { type: 'ellipse', rx: 2, ry: 3 } } },
    { op: 'add', object: { kind: 'door', x: 6, y: 3, rotation: 0, width: 1, open: true } },
    {
      op: 'add',
      object: {
        kind: 'wall',
        x: 2,
        y: 2,
        shape: {
          type: 'path',
          points: [
            { x: 0, y: 0 },
            { x: 1.37, y: 3.11 },
            { x: 0.2, y: 6 },
          ],
        },
      },
    },
  ])
  for (let x = 0.13; x < 12; x += 0.29)
    for (let y = 0.11; y < 12; y += 0.31) {
      const v = visibility({ x, y }, sightSegments(wallGeometry(doc)), 4)
      assert.ok(area(v) > 0.05, `nothing visible from ${x}, ${y}`)
    }
})

test('new maps start from the project map defaults', () => {
  const project = tmp()
  project.updateConfig({
    maps: { grid: { diagonal: 'alternate', unit: { amount: 100, name: 'm' } }, style: { wall: { texture: 'stone' } }, fog: { enabled: true } },
  })
  const node = project.createNode({ type: 'map', title: 'Keep' })
  const doc = project.readMap(node.id)
  assert.equal(doc.grid.diagonal, 'alternate')
  assert.deepEqual(doc.grid.unit, { amount: 100, name: 'm' })
  assert.equal(doc.grid.cols, 30)
  assert.equal(doc.style.wall.texture, 'stone')
  assert.equal(doc.style.wall.width, 0.25)
  assert.equal(doc.fog.enabled, true)
  assert.match(mapSvg(doc), /<svg/)
})

test('a rotated stencil splits the surface and leaves no operation behind in either environment', () => {
  const stamp = { x: 5, y: 5, shape: { type: 'rect' as const, w: 6, h: 6 }, rotation: 0 }
  for (const environment of ['indoors', 'outdoors'] as const) {
    const outside = environment === 'outdoors'
    const doc = drawStructure({ ...emptyMap(), environment }, stamp, outside)
    const cut = drawStructure(doc, { ...stamp, rotation: 45, shape: { type: 'rect', w: 12, h: 2 } }, !outside)
    assert.equal(cut.objects.length, 2)
    assert.equal(new Set(cut.objects.map((o) => o.id)).size, 2)
    assert.ok(cut.objects.every((o) => o.kind === 'room' && o.op === 'add'))
    assert.equal(area(intersection(roomRegion(cut), rectRegion(4.5, 4.5, 1, 1))), 0)
    assert.equal(area(roomRegion(doc)), 36)
    assert.match(mapSvg(cut), /hatching/)
    assert.ok(Math.abs(area(roomRegion(drawStructure(cut, stamp, outside))) - 36) < 1e-6)
  }
})

test('brush erases only the drawing layer and print patterns survive a disk round trip', () => {
  const p = tmp()
  const n = p.createNode({ type: 'map', title: 'Lake' })
  const doc = edit(emptyMap(), [{ op: 'layer', name: 'Flood' }])
  const line = [
    { x: 2, y: 5 },
    { x: 8, y: 5 },
  ]
  const painted = paintTerrain(paintTerrain(doc, line, 2, { texture: 'water' }), line, 2, { texture: 'water' }, 'layer1')
  const cut = paintTerrain(painted, [{ x: 5, y: 5 }], 3, null, 'layer1')
  const regions = areaRegions(cut)
  assert.equal(regions.length, 3)
  assert.ok(area(regions[0].region) > 15)
  p.writeMap(n.id, { ...cut, ink: true, environment: 'outdoors' })
  const read = p.readMap(n.id)
  assert.equal(read.environment, 'outdoors')
  assert.equal(read.ink, true)
  const svg = mapSvg(read)
  assert.match(svg, /tex-water/)
  assert.match(svg, /fill="#ffffff"/)
  assert.doesNotMatch(svg, /#4a7fa8|#d8cfb8/)
  assert.match(mapSvg({ ...read, ink: false }), /#4a7fa8/)
  assert.deepEqual(read.objects, cut.objects)
})

test('grid density scales shapes, fog, and sight in the same coordinate system', () => {
  const doc = edit(emptyMap(), [
    { op: 'add', object: { kind: 'room', name: 'Hidden', x: 3, y: 3, shape: { type: 'ellipse', rx: 1, ry: 2 } } },
    { op: 'token', set: { name: 'Scout', x: 1, y: 2 } },
    { op: 'sight', range: 3, dark: 1 },
  ])
  doc.fog.explored = rectRegion(1, 1, 2, 2)
  const next = regrid(doc, 60)
  assert.equal(next.grid.rows, 40)
  assert.deepEqual(next.sight, { range: 6, dark: 2 })
  assert.equal(area(next.fog.explored), 16)
  assert.deepEqual(next.objects[0], { ...doc.objects[0], x: 6, y: 6, shape: { type: 'ellipse', rx: 2, ry: 4 } })
  assert.doesNotMatch(mapSvg(next, { mode: 'edit' }), /Hidden/)
})

test('extending an older room preserves prior cuts outside the stroke', () => {
  const doc = edit(emptyMap(), [
    { op: 'add', object: { kind: 'room', x: 5, y: 5, shape: { type: 'rect', w: 8, h: 8 } } },
    { op: 'add', object: { kind: 'room', op: 'subtract', x: 5, y: 5, shape: { type: 'rect', w: 2, h: 2 } } },
  ])
  const next = drawStructure(doc, { x: 9, y: 5, rotation: 0, shape: { type: 'rect', w: 2, h: 2 } }, false)
  assert.equal(area(roomRegion(next)), 62)
})

test('nothing is seen from inside rock, solid walls or buildings', () => {
  const room: MapOp = { op: 'add', object: { kind: 'room', x: 10, y: 10, shape: { type: 'rect', w: 6, h: 6 } } }
  const outdoors = { ...emptyMap(), environment: 'outdoors' as const }
  const indoors = { ...emptyMap(), environment: 'indoors' as const }
  assert.deepEqual(sight(edit(outdoors, [room, hero(10.5, 10.5)])).visible, [])
  assert.ok(area(sight(edit(outdoors, [room, hero(3.5, 3.5)])).visible) > 200)
  assert.deepEqual(sight(edit(indoors, [room, hero(3.5, 3.5)])).visible, [])
  assert.equal(Math.round(area(sight(edit(indoors, [room, hero(10.5, 10.5)])).visible)), 36)
  // An empty indoor map has nothing carved yet, and a pillar is solid in the middle of a room.
  assert.ok(area(sight(edit(indoors, [hero(3.5, 3.5)])).visible) > 200)
  const pillar: MapOp = { op: 'add', object: { kind: 'wall', solid: true, x: 10.5, y: 10.5, shape: { type: 'rect', w: 2, h: 2 } } }
  assert.deepEqual(sight(edit(indoors, [room, pillar, hero(10.5, 10.5)])).visible, [])
})

test('sight is one rule for the map; token vision and darkvision of older files become it', () => {
  const t = { id: 'a', name: 'A', x: 1, y: 1, player: true }
  assert.deepEqual(sightOf([{ ...t, vision: 6, darkvision: 12 }]), { range: 6, dark: 12 })
  assert.deepEqual(
    sightOf([
      { ...t, vision: 6 },
      { ...t, id: 'b', darkvision: 4 },
    ]),
    { dark: 4 },
  )
  assert.deepEqual(sightOf([t]), { dark: 2 })
  const open = edit(emptyMap(), [
    { op: 'token', set: { x: 15, y: 10, player: true } },
    { op: 'sight', range: 4 },
  ])
  assert.ok(Math.abs(area(sight(open).visible) - Math.PI * 16) < 0.5)
  assert.equal(edit(open, [{ op: 'sight', range: null }]).sight.range, undefined)
})

test('fog is on for new maps, and older project defaults do not turn it off', () => {
  assert.equal(emptyMap().fog.enabled, true)
  assert.equal(emptyMap({}, { fog: { enabled: false } }).fog.enabled, false)
  const old = emptyMap({}, { fog: { enabled: false, ambient: 'dim' } })
  assert.equal(old.fog.enabled, true)
  assert.deepEqual(old.light, { enabled: true, ambient: 40 })
})

test('a map grows and shrinks on every side with the drawing in place', () => {
  const doc = edit(emptyMap(), [
    { op: 'add', object: { kind: 'label', x: 3, y: 4, text: 'Gate' } },
    { op: 'token', set: { name: 'Hero', x: 5.5, y: 5.5 } },
  ])
  doc.fog.explored = rectRegion(1, 1, 2, 2)
  const next = extendMap(doc, { left: 4, top: 2, right: 1 })
  assert.deepEqual([next.grid.cols, next.grid.rows], [35, 22])
  assert.deepEqual([next.objects[0].x, next.objects[0].y, next.tokens[0].x, next.tokens[0].y], [7, 6, 9.5, 7.5])
  assert.deepEqual(next.fog.explored, rectRegion(5, 3, 2, 2))
  assert.deepEqual(extendMap(next, { left: -4, top: -2, right: -1 }), doc)
  assert.deepEqual(edit(doc, [{ op: 'grid', set: {}, extend: { left: 4, top: 2, right: 1 } }]), next)
  // At the largest size nothing slides.
  const full = extendMap({ ...doc, grid: { ...doc.grid, cols: 500 } }, { left: 5 })
  assert.equal(full.objects[0].x, 3)
})

test('strokes of one terrain are one shape, other terrain gives way, and patterns hang on the map', () => {
  const grass = { texture: 'grass' }
  let doc = paintTerrain(emptyMap(), stroke(2, 6), 2, grass)
  doc = paintTerrain(doc, stroke(5, 10), 2, grass)
  assert.deepEqual(kinds(doc), ['grass'])
  doc = paintTerrain(doc, stroke(6, 6), 2, { texture: 'water' })
  assert.deepEqual(kinds(doc).toSorted(), ['grass', 'grass', 'water'])
  const regions = areaRegions(doc)
  for (const a of regions) for (const b of regions) if (a !== b) assert.ok(area(intersection(a.region, b.region)) < 0.01)
  // Painting the gap over joins it again.
  doc = paintTerrain(doc, stroke(4, 8), 2.2, grass)
  assert.deepEqual(kinds(doc), ['grass'])
  assert.equal(new Set(doc.objects.map((o) => o.id)).size, doc.objects.length)
  assert.doesNotMatch(mapSvg(doc).match(/<path data-id="area1"[^>]*>/)![0], /transform/)
})

test('a lamp that is out sheds no light', () => {
  const doc = edit(emptyMap(), [
    { op: 'add', object: { kind: 'light', id: 'torch', x: 15.5, y: 10.5 } },
    { op: 'light', enabled: true, ambient: 0 },
  ])
  assert.ok(lightField(doc).level.some((v) => v > 0.5))
  const out = edit(doc, [{ op: 'update', id: 'torch', set: { off: true } }])
  assert.ok(lightField(out).level.every((v) => v === 0))
  // Players find it on their map all the same, to light it again.
  assert.match(mapSvg(out, { mode: 'play' }), /data-id="torch"/)
})

test('a draft render with fog and light never computes the full light field; sight does unless told otherwise', () => {
  const doc = edit(emptyMap(), [
    hero(5.5, 5.5),
    { op: 'add', object: { kind: 'light', x: 13.3, y: 8.7, radius: 5 } },
    { op: 'light', enabled: true, ambient: 0 },
  ])
  // A draft request hands back the full field once that is known, so its size tells whether anything computed the full one.
  const known = () => lightField(doc, undefined, undefined, true).w
  renderMap(doc, { fog: 'gm', lighting: 'gm', draft: true })
  const coarse = known()
  sight(doc)
  const full = known()
  assert.ok(coarse < full, `${coarse} samples across in a draft, ${full} in full`)
  assert.equal(full, lightField(doc).w)
})
