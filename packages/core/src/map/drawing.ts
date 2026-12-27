import { circle, difference, intersection, objectRegion, regionShape, union, type Multi, type Pair } from './geometry'
import { freeMapId, type Fill, type MapDoc, type MapObject, type PathPoint, type Point, type Shape } from './schema'

/** Replaced by the painted region's own shape. */
const PLACEHOLDER: Shape = { type: 'rect', w: 1, h: 1 }

export type Stamp = Point & { shape: Shape; rotation: number }
type Surface = Extract<MapObject, { kind: 'room' | 'area' }>

const onLayer = (o: MapObject, layer: string | null) => (layer ? o.layers.length === 1 && o.layers[0] === layer : !o.layers.length)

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

/** Moves everything on the map, what players explored included. */
function shifted(doc: MapDoc, dx: number, dy: number): MapDoc {
  const move = <T extends Point>(o: T): T => ({ ...o, x: o.x + dx, y: o.y + dy })
  return {
    ...doc,
    objects: doc.objects.map(move),
    tokens: doc.tokens.map(move),
    fog: { ...doc.fog, explored: doc.fog.explored.map((poly) => poly.map((ring) => ring.map(([x, y]): Pair => [x + dx, y + dy]))) },
  }
}

export type Edges = { left?: number; top?: number; right?: number; bottom?: number }

/** A side of the map with cells added before and after; at the limit the leading edge gives way, so it never slides without growing. */
function resize(size: number, before: number, after: number) {
  const next = Math.max(1, Math.min(500, size + before + after))
  return { size: next, before: before ? next - size - after : 0 }
}

/** Adds cells along the edges of the map (negative takes them away); the drawing keeps its place next to the others. */
export function extendMap(doc: MapDoc, { left = 0, top = 0, right = 0, bottom = 0 }: Edges): MapDoc {
  const x = resize(doc.grid.cols, left, right)
  const y = resize(doc.grid.rows, top, bottom)
  const next = x.before || y.before ? shifted(doc, x.before, y.before) : doc
  return { ...next, grid: { ...doc.grid, cols: x.size, rows: y.size } }
}

/** Only rewrite intersected geometry on the drawing layer. Never leave an invisible cutter behind. */
function carve(doc: MapDoc, kind: Surface['kind'], region: Multi, layer: string | null, ids = doc, only: (o: Surface) => boolean = () => true) {
  const taken = new Set<string>()
  const objects = doc.objects.flatMap((o): MapObject[] => {
    if (o.kind !== kind || o.locked || o.op === 'subtract' || !onLayer(o, layer) || !only(o)) return [o]
    const original = objectRegion(o)
    if (!intersection(original, region).length) return [o]
    return pieces(ids, o, difference(original, region), taken)
  })
  return { ...doc, objects }
}

type Room = Extract<MapObject, { kind: 'room' }>

/** Shapes that overlap or share an edge become one piece when merged. */
const joins = (a: Multi, b: Multi) => intersection(a, b).length > 0 || union(a, b).length < a.length + b.length

/**
 * Draws space or walls. Inside a dungeon we store the excavated space, outside the solid footprints. Everything the new
 * shape overlaps or touches flows into one shape, so no trace of single rooms or cuts is left behind.
 */
export function drawStructure(input: MapDoc, stamp: Stamp, solid: boolean, layer: string | null = null): MapDoc {
  const room: Room = { ...stamp, id: freeMapId(input, 'room'), kind: 'room', op: 'add', layers: layer ? [layer] : [] }
  let region = objectRegion(room)
  if (!region.length) return input
  const doc = applyCuts(input, layer)
  if (solid !== (doc.environment === 'outdoors')) return carve(doc, 'room', region, layer)
  // Cuts that stay (locked, or on other layers) still apply in order: a room moved past one would fill its hole again.
  const lastCut = doc.objects.findLastIndex((o) => o.kind === 'room' && o.op === 'subtract')
  const rest = new Map(
    doc.objects.flatMap((o, i) => (i > lastCut && o.kind === 'room' && !o.locked && o.op === 'add' && onLayer(o, layer) ? [[o, objectRegion(o)]] : [])),
  )
  const merged: Room[] = []
  for (let grew = true; grew;) {
    grew = false
    for (const [o, shape] of rest)
      if (joins(region, shape)) {
        region = union(region, shape)
        rest.delete(o)
        merged.push(o)
        grew = true
      }
  }
  if (!merged.length) return { ...doc, objects: [...doc.objects, room] }
  // The oldest piece keeps its id and place.
  const first = doc.objects.find((o): o is Room => merged.includes(o as Room))!
  const gone = new Set<MapObject>(merged)
  const joined = pieces(doc, first, region, new Set())
  return { ...doc, objects: doc.objects.flatMap((o) => (o === first ? joined : gone.has(o) ? [] : [o])) }
}

/** Older maps and agents cut holes with separate `subtract` rooms; drawing over them turns the cuts into plain outlines. */
function applyCuts(doc: MapDoc, layer: string | null): MapDoc {
  const cut = doc.objects.find((o): o is Room => o.kind === 'room' && o.op === 'subtract' && !o.locked && onLayer(o, layer))
  if (!cut) return doc
  const at = doc.objects.indexOf(cut)
  const region = objectRegion(cut)
  const below = carve({ ...doc, objects: doc.objects.slice(0, at) }, 'room', region, layer, doc)
  // It also cut rooms of other layers or locked ones; those keep the operation.
  const others = below.objects.some((o) => o.kind === 'room' && o.op !== 'subtract' && intersection(objectRegion(o), region).length)
  if (others) return doc
  return applyCuts({ ...doc, objects: [...below.objects, ...doc.objects.slice(at + 1)] }, layer)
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

type Area = Extract<MapObject, { kind: 'area' }>
const sameFill = (a: Fill, b: Fill) => (['color', 'texture', 'scale', 'opacity'] as const).every((k) => (a[k] ?? undefined) === (b[k] ?? undefined))

/**
 * Paints one continuous surface: strokes of the same terrain flow into one shape, and other terrain under the brush is
 * replaced. Without a fill the brush takes paint away. Shapes shrink and grow, their pattern stays put on the map.
 */
export function paintTerrain(doc: MapDoc, points: Point[], width: number, fill: Fill | null, layer: string | null = null): MapDoc {
  let region = brushRegion(points, width)
  if (!fill) return carve(doc, 'area', region, layer)
  if (!region.length) return doc
  const mine = (o: MapObject): o is Area => o.kind === 'area' && !o.locked && o.op === 'add' && onLayer(o, layer) && sameFill(o.fill, fill)
  // See-through paint lies over what is there; solid paint takes its place.
  const below = (fill.opacity ?? 1) < 1 ? doc : carve(doc, 'area', region, layer, doc, (o) => !mine(o))
  const merged: Area[] = []
  for (const o of below.objects) {
    if (!mine(o)) continue
    const shape = objectRegion(o)
    if (!joins(region, shape)) continue
    region = union(region, shape)
    merged.push(o)
  }
  const area: Area = {
    kind: 'area',
    id: freeMapId(below, 'area'),
    layers: layer ? [layer] : [],
    ...points[0],
    rotation: 0,
    shape: PLACEHOLDER,
    fill,
    op: 'add',
  }
  const painted = pieces(below, merged[0] ?? area, region, new Set())
  // Freshly painted ground goes on top of the terrain that stays (locked, or on other layers).
  return { ...below, objects: [...below.objects.filter((o) => !merged.includes(o as Area)), ...painted] }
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
        return { ...o, ...p, radius: o.radius * k }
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
    tokens: doc.tokens.map((t) => ({ ...t, ...point(t), size: t.size * k })),
    sight: { range: size(doc.sight.range), dark: doc.sight.dark * k },
    fog: { ...doc.fog, explored: doc.fog.explored.map((poly) => poly.map((r) => r.map(([x, y]) => [x * k, y * k]))) },
  }
}
