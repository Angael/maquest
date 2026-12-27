import { circle, difference, intersection, objectRegion, regionShape, union, type Multi, type Pair } from './geometry'
import { freeMapId, type Fill, type MapDoc, type MapObject, type PathPoint, type Point, type Shape } from './schema'

export type Stamp = Point & { shape: Shape; rotation: number }
type Surface = Extract<MapObject, { kind: 'room' | 'area' }>

function editable(o: Surface, layer: string | null) {
  return !o.locked && o.op !== 'subtract' && (layer ? o.layers.length === 1 && o.layers[0] === layer : !o.layers.length)
}

/** Keep the original id and metadata on the first piece. Disconnected islands can be moved independently. */
function pieces(doc: MapDoc, source: Surface, region: Multi, taken: Set<string>): Surface[] {
  return region.flatMap((polygon, i) => {
    const ring = polygon[0]
    const bounds = ring.reduce(
      (b, [x, y]) => ({ left: Math.min(b.left, x), right: Math.max(b.right, x), top: Math.min(b.top, y), bottom: Math.max(b.bottom, y) }),
      { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity },
    )
    const center = { x: Math.round((bounds.left + bounds.right) * 500) / 1000, y: Math.round((bounds.top + bounds.bottom) * 500) / 1000 }
    const shape = regionShape([polygon], center)
    if (!shape) return []
    const id = i === 0 ? source.id : freeMapId(doc, source.kind, taken)
    taken.add(id)
    return [{ ...source, ...center, rotation: 0, id, shape }]
  })
}

/** Only rewrite intersected geometry on the drawing layer. Never leave an invisible cutter behind. */
function carve(doc: MapDoc, kind: Surface['kind'], region: Multi, layer: string | null) {
  const taken = new Set<string>()
  const objects = doc.objects.flatMap((o): MapObject[] => {
    if (o.kind !== kind || !editable(o, layer)) return [o]
    const original = objectRegion(o)
    if (!intersection(original, region).length) return [o]
    return pieces(doc, o, difference(original, region), taken)
  })
  return { ...doc, objects }
}

/** Inside a dungeon we store the excavated space. Outside we store the solid footprints. */
export function drawStructure(doc: MapDoc, stamp: Stamp, solid: boolean, layer: string | null = null): MapDoc {
  const room: Surface = { ...stamp, id: freeMapId(doc, 'room'), kind: 'room', op: 'add', layers: layer ? [layer] : [] }
  const region = objectRegion(room)
  if (!region.length) return doc
  if (solid !== (doc.environment === 'outdoors')) return carve(doc, 'room', region, layer)
  // Preserve named, separately lit and legacy rooms. Their outlines still join in the renderer.
  // Moving a room past an old subtract operation would fill unrelated holes back in.
  const lastCut = doc.objects.findLastIndex((o) => o.kind === 'room' && o.op === 'subtract')
  const merged: Multi[] = []
  const objects = doc.objects.filter((o, index) => {
    if (index < lastCut || o.kind !== 'room' || !editable(o, layer) || o.name || o.light || o.op !== 'add') return true
    const existing = objectRegion(o)
    if (!intersection(existing, region).length) return true
    merged.push(existing)
    room.id = o.id
    return false
  })
  return { ...doc, objects: [...objects, ...(merged.length ? pieces(doc, room, union(region, ...merged), new Set()) : [room])] }
}

/** A continuous round brush, even when pointer samples are far apart. */
export function brushRegion(points: Point[], width: number): Multi {
  const r = width / 2
  const parts = points.map((p) => circle(p, r, 24))
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i]
    const angle = Math.atan2(b.y - a.y, b.x - a.x)
    const edge = (p: Point, k: number): Pair => [p.x + k * r * Math.sin(angle), p.y - k * r * Math.cos(angle)]
    parts.push([[[edge(a, 1), edge(b, 1), edge(b, -1), edge(a, -1), edge(a, 1)]]])
  }
  return parts.length ? union(parts[0], ...parts.slice(1)) : []
}

export function paintTerrain(doc: MapDoc, points: Point[], width: number, fill: Fill | null, layer: string | null = null): MapDoc {
  const region = brushRegion(points, width)
  if (!fill) return carve(doc, 'area', region, layer)
  const shape = regionShape(region, points[0])
  if (!shape) return doc
  return {
    ...doc,
    objects: [...doc.objects, { kind: 'area', id: freeMapId(doc, 'area'), layers: layer ? [layer] : [], ...points[0], rotation: 0, shape, fill, op: 'add' }],
  }
}

/** Re-grid in cell coordinates without shifting the artwork relative to the page. */
export function regrid(doc: MapDoc, cols: number): MapDoc {
  const k = cols / doc.grid.cols
  const rows = Math.round(doc.grid.rows * k)
  if (rows < 1 || rows > 500 || cols < 1 || cols > 500 || k === 1) return doc
  const size = (n?: number) => (n === undefined ? undefined : n * k)
  const point = (p: Point) => ({ x: p.x * k, y: p.y * k })
  const vertex = (p: PathPoint) => ({ ...point(p), in: p.in && point(p.in), out: p.out && point(p.out) })
  const scale = (s: Shape): Shape => {
    switch (s.type) {
      case 'rect':
        return { ...s, w: s.w * k, h: s.h * k, radius: size(s.radius) }
      case 'ellipse':
        return { ...s, rx: s.rx * k, ry: s.ry * k }
      case 'path':
        return { ...s, points: s.points.map(vertex), holes: s.holes?.map((r) => r.map(vertex)) }
    }
  }
  const objects = doc.objects.map((o): MapObject => {
    const p = point(o)
    switch (o.kind) {
      case 'label':
        return { ...o, ...p, size: o.size * k }
      case 'image':
        return { ...o, ...p, w: o.w * k, h: o.h * k }
      case 'light':
        return { ...o, ...p, bright: o.bright * k, dim: o.dim * k }
      case 'door':
        return { ...o, ...p, width: o.width * k }
      case 'wall':
        return { ...o, ...p, shape: scale(o.shape), width: size(o.width) }
      case 'path':
        return { ...o, ...p, shape: scale(o.shape), stroke: o.stroke && { ...o.stroke, width: o.stroke.width * k, dash: o.stroke.dash?.map((n) => n * k) } }
      default:
        return { ...o, ...p, shape: scale(o.shape) }
    }
  })
  return {
    ...doc,
    objects,
    grid: { ...doc.grid, cols, rows },
    style: { ...doc.style, wall: { ...doc.style.wall, width: doc.style.wall.width * k } },
    tokens: doc.tokens.map((t) => ({ ...t, ...point(t), size: t.size * k, vision: size(t.vision), darkvision: size(t.darkvision) })),
    fog: { ...doc.fog, explored: doc.fog.explored.map((poly) => poly.map((r) => r.map(([x, y]) => [x * k, y * k]))) },
  }
}
