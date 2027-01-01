import { contours } from 'd3-contour'
import {
  circle,
  difference,
  insideRings,
  insideRock,
  intersection,
  objectRegion,
  objectRings,
  rectRegion,
  roomRegion,
  sightSegments,
  union,
  visibility,
  visibleObjects,
  wallGeometry,
  type Multi,
  type Pair,
  type Segment,
} from './geometry'
import { pngDataUri } from './png'
import { layerVisible, type MapDoc, type MapObject, type Point, type Token } from './schema'

/*
 * Simulated light. The map is sampled on a fine grid. Each source lights what it can see, with soft shadows and a
 * smooth falloff. Then that light, and the difference between the ambient level and light zones, spreads from sample to
 * sample wherever no wall lies between them (a screened diffusion). That is what bounces light around the corner into
 * a corridor, and lets daylight fade into a dark cellar through its open door.
 */

type LightObject = Extract<MapObject, { kind: 'light' }>

export type LightField = {
  /** Samples across and down. */
  w: number
  h: number
  /** Light level per sample, 0..1. */
  level: Float32Array
  /** Direct light color per sample (r, g, b, weighted by strength 0..1). */
  tint: Float32Array
}

/** Samples per cell on small maps, and the most samples a big map gets. */
const DENSITY = 6
const MAX_SAMPLES = 60_000
/** While something is dragged a coarser picture keeps up with the pointer; the full one follows on release. */
const DRAFT_SAMPLES = 9_000
/** How far (cells) light creeps past what a source sees. */
const SPREAD = 2.4
/** Share of direct light that surfaces give back. */
const BOUNCE = 0.65
const RAYS = 1024
/** Players make things out from this level up. */
export const SEEN_LEVEL = 0.07
/** Lamps are small discs, not points: the offsets sampled for soft shadows. */
const LAMP: Point[] = [
  { x: 0, y: 0 },
  ...[0.12, 0.24].flatMap((r, ring) =>
    Array.from({ length: 6 }, (_, i) => ({ x: Math.cos(((i + ring / 2) * Math.PI) / 3) * r, y: Math.sin(((i + ring / 2) * Math.PI) / 3) * r })),
  ),
]

/** Distance to the nearest wall in every direction around a point. */
function shadowMap(o: Point, segments: readonly Segment[], radius: number): Float32Array {
  const hit = new Float32Array(RAYS).fill(Infinity)
  const step = (Math.PI * 2) / RAYS
  for (const [a, b] of segments) {
    const ax = a[0] - o.x
    const ay = a[1] - o.y
    const bx = b[0] - o.x
    const by = b[1] - o.y
    if (Math.min(ax, bx) > radius || Math.max(ax, bx) < -radius || Math.min(ay, by) > radius || Math.max(ay, by) < -radius) continue
    const from = Math.atan2(ay, ax)
    let turn = Math.atan2(by, bx) - from
    if (turn > Math.PI) turn -= Math.PI * 2
    if (turn < -Math.PI) turn += Math.PI * 2
    const start = turn < 0 ? from + turn : from
    const ex = bx - ax
    const ey = by - ay
    // One ray past both ends, so walls that meet at a corner leave no gap.
    const first = Math.floor(start / step)
    const last = Math.ceil((start + Math.abs(turn)) / step)
    for (let i = first; i <= last; i++) {
      const dx = Math.cos(i * step)
      const dy = Math.sin(i * step)
      const den = dx * ey - dy * ex
      if (Math.abs(den) < 1e-9) continue
      const d = (ax * ey - ay * ex) / den
      const k = ((i % RAYS) + RAYS) % RAYS
      if (d >= 0 && d < hit[k]) hit[k] = d
    }
  }
  return hit
}

const side = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) => (px - ox) * (qy - oy) - (py - oy) * (qx - ox)

/** Whether a wall lies between two points. */
export const crosses = (p: Point, q: Point, [a, b]: Segment) =>
  side(p.x, p.y, q.x, q.y, a[0], a[1]) * side(p.x, p.y, q.x, q.y, b[0], b[1]) < 0 &&
  side(a[0], a[1], b[0], b[1], p.x, p.y) * side(a[0], a[1], b[0], b[1], q.x, q.y) < 0

const rgb = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number]

/** Computes the light of a map. Cached by what it depends on, so moving tokens or relabeling costs nothing. */
export function lightField(doc: MapDoc, objects = visibleObjects(doc), geo = wallGeometry(doc, objects), draft = false): LightField {
  const lights = objects.filter((o): o is LightObject => o.kind === 'light' && !o.off && o.radius > 0 && o.level > 0)
  const zones = objects.filter((o): o is Extract<MapObject, { kind: 'zone' }> => o.kind === 'zone')
  const walls = sightSegments(geo)
  const { cols, rows } = doc.grid
  const inputs = JSON.stringify([
    cols,
    rows,
    doc.light.ambient,
    lights.map((l) => [l.x, l.y, l.radius, l.level, l.color]),
    zones.map((z) => [z.x, z.y, z.rotation, z.shape, z.level]),
    walls,
  ])
  const key = (draft ? 'draft' : '') + inputs
  const known = cache.get(inputs) ?? cache.get(key)
  if (known) return known
  const density = Math.min(DENSITY, Math.sqrt((draft ? DRAFT_SAMPLES : MAX_SAMPLES) / (cols * rows)))
  const w = Math.max(2, Math.round(cols * density))
  const h = Math.max(2, Math.round(rows * density))
  const sx = w / cols
  const sy = h / rows
  const n = w * h
  // Walls usually run along the samples' own grid; a hair's offset keeps every one of them on one side of a sample.
  const segments = walls.map(([a, b]): Segment => [
    [a[0] + 1.3e-4, a[1] + 0.7e-4],
    [b[0] + 1.3e-4, b[1] + 0.7e-4],
  ])

  // ---- direct light ----
  const direct = new Float32Array(n)
  const tint = new Float32Array(n * 3)
  for (const l of lights) {
    const color = rgb(l.color)
    const near = segments.filter(([a, b]) => Math.min(a[0], b[0]) < l.x + 0.3 && Math.max(a[0], b[0]) > l.x - 0.3)
    const samples = LAMP.map((s) => ({ x: l.x + s.x, y: l.y + s.y })).filter((p, i) => !i || !near.some((s) => crosses(l, p, s)))
    const maps = samples.map((p) => shadowMap(p, segments, l.radius + 0.3))
    const x0 = Math.max(0, Math.floor((l.x - l.radius) * sx))
    const x1 = Math.min(w - 1, Math.ceil((l.x + l.radius) * sx))
    const y0 = Math.max(0, Math.floor((l.y - l.radius) * sy))
    const y1 = Math.min(h - 1, Math.ceil((l.y + l.radius) * sy))
    for (let j = y0; j <= y1; j++)
      for (let i = x0; i <= x1; i++) {
        const x = (i + 0.5) / sx
        const y = (j + 0.5) / sy
        const far = Math.hypot(x - l.x, y - l.y) / l.radius
        if (far >= 1) continue
        let seen = 0
        for (let s = 0; s < samples.length; s++) {
          const dx = x - samples[s].x
          const dy = y - samples[s].y
          const ray = Math.round((Math.atan2(dy, dx) / (Math.PI * 2)) * RAYS)
          if (Math.hypot(dx, dy) <= maps[s][((ray % RAYS) + RAYS) % RAYS]) seen++
        }
        if (!seen) continue
        const light = ((seen / samples.length) * (1 - far * far) ** 2 * l.level) / 100
        const at = j * w + i
        direct[at] += light
        for (let c = 0; c < 3; c++) tint[at * 3 + c] += color[c] * light
      }
  }

  // ---- ambient and zones ----
  const base = new Float32Array(n).fill(doc.light.ambient / 100)
  for (const z of zones) {
    const rings = objectRings(z)
    const xs = rings.flat().map((p) => p[0] * sx)
    const ys = rings.flat().map((p) => p[1] * sy)
    for (let j = Math.max(0, Math.floor(Math.min(...ys))); j <= Math.min(h - 1, Math.ceil(Math.max(...ys))); j++)
      for (let i = Math.max(0, Math.floor(Math.min(...xs))); i <= Math.min(w - 1, Math.ceil(Math.max(...xs))); i++)
        if (insideRings(rings, (i + 0.5) / sx, (j + 0.5) / sy)) base[j * w + i] = z.level / 100
  }

  // ---- spread around corners ----
  const barriers = lights.length || zones.length ? wallLinks(segments, w, h, sx, sy) : null
  const reach = SPREAD * Math.sqrt(sx * sy)
  const level = barriers && zones.length ? spread(base, barriers, w, h, reach) : base
  if (barriers && lights.length) {
    for (let pass = 0; pass < 3; pass++) soften(direct, barriers, w, h)
    const bounced = spread(
      direct.map((d) => BOUNCE * Math.min(1.2, d)),
      barriers,
      w,
      h,
      reach,
    )
    // Lamps add to what is there and level off toward full brightness, so their falloff stays visible up close.
    for (let i = 0; i < n; i++) level[i] += (1 - level[i]) * (1 - Math.exp(-2 * (direct[i] + bounced[i])))
  }
  const field = { w, h, level, tint }
  cache.set(key, field)
  if (cache.size > 12) cache.delete(cache.keys().next().value!)
  return field
}

const cache = new Map<string, LightField>()

/** Which neighboring samples a wall separates: right[i] is open between sample i and i + 1, down[i] between i and i + w. */
function wallLinks(segments: readonly Segment[], w: number, h: number, sx: number, sy: number) {
  const right = new Uint8Array(w * h).fill(1)
  const down = new Uint8Array(w * h).fill(1)
  for (let i = 0; i < w; i++) down[(h - 1) * w + i] = 0
  for (let j = 0; j < h; j++) right[j * w + w - 1] = 0
  for (const [a, b] of segments) {
    const [ax, ay, bx, by] = [a[0] * sx - 0.5, a[1] * sy - 0.5, b[0] * sx - 0.5, b[1] * sy - 0.5]
    for (let j = Math.max(0, Math.ceil(Math.min(ay, by))); j < Math.min(h, Math.ceil(Math.max(ay, by))); j++) {
      const i = Math.floor(ax + ((j - ay) / (by - ay)) * (bx - ax))
      if (i >= 0 && i < w) right[j * w + i] = 0
    }
    for (let i = Math.max(0, Math.ceil(Math.min(ax, bx))); i < Math.min(w, Math.ceil(Math.max(ax, bx))); i++) {
      const j = Math.floor(ay + ((i - ax) / (bx - ax)) * (by - ay))
      if (j >= 0 && j < h) down[j * w + i] = 0
    }
  }
  return { right, down }
}

/** Averages each sample with its open neighbors, so shadow edges are gradients and never sample-sized steps. */
function soften(values: Float32Array, { right, down }: ReturnType<typeof wallLinks>, w: number, h: number) {
  const from = values.slice()
  for (let at = 0; at < w * h; at++) {
    const near = [right[at] ? at + 1 : -1, down[at] ? at + w : -1, at % w && right[at - 1] ? at - 1 : -1, at >= w && down[at - w] ? at - w : -1]
    let sum = from[at] * 2
    let weight = 2
    for (const k of near)
      if (k >= 0) {
        sum += from[k]
        weight++
      }
    values[at] = sum / weight
  }
}

/** Solves ∇²u = (u - target) / reach² with walls as barriers, by successive over-relaxation. `reach` is in samples. */
function spread(target: Float32Array, { right, down }: ReturnType<typeof wallLinks>, w: number, h: number, reach: number) {
  const u = target.slice()
  const pull = 1 / reach ** 2
  // The best relaxation for this decay length; about three lengths' worth of sweeps settles below a visible step.
  const jacobi = 4 / (4 + pull)
  const omega = 2 / (1 + Math.sqrt(1 - jacobi * jacobi))
  const sweeps = Math.ceil(3 * reach) + 8
  for (let pass = 0; pass < sweeps; pass++)
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) {
        const at = j * w + i
        let sum = pull * target[at]
        let weight = pull
        if (right[at]) {
          sum += u[at + 1]
          weight++
        }
        if (down[at]) {
          sum += u[at + w]
          weight++
        }
        if (i && right[at - 1]) {
          sum += u[at - 1]
          weight++
        }
        if (j && down[at - w]) {
          sum += u[at - w]
          weight++
        }
        u[at] += omega * (sum / weight - u[at])
      }
  for (let i = 0; i < u.length; i++) u[i] = Math.min(1, Math.max(0, u[i]))
  return u
}

const images = new WeakMap<LightField, Map<number, string>>()

/** The light as a picture to lay over the map: night blue where it is dark (`darkness` 0..1 at worst), a warm cast near lamps. */
export function lightImage(field: LightField, darkness: number): string {
  let known = images.get(field)
  if (!known) images.set(field, (known = new Map()))
  const cached = known.get(darkness)
  if (cached) return cached
  const { w, h, level, tint } = field
  const out = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i++) {
    const shade = darkness * (1 - level[i]) ** 1.35
    const [r, g, b] = [tint[i * 3], tint[i * 3 + 1], tint[i * 3 + 2]]
    const most = Math.max(r, g, b)
    const glow = 0.2 * Math.min(1, most)
    // The glow lies over the shade; merge both into one straight-alpha pixel.
    const alpha = glow + shade * (1 - glow)
    if (alpha <= 0) continue
    const mix = (light: number, dark: number) => Math.round((255 * (most ? (light / most) * glow : 0) + dark * shade * (1 - glow)) / alpha)
    out[i * 4] = mix(r, 7)
    out[i * 4 + 1] = mix(g, 9)
    out[i * 4 + 2] = mix(b, 18)
    out[i * 4 + 3] = Math.round(alpha * 255)
  }
  const uri = pngDataUri(out, w, h)
  known.set(darkness, uri)
  return uri
}

const litRegions = new WeakMap<LightField, Multi | null>()

/** Where there is enough light to see, or null when that is everywhere. */
function litRegion(doc: MapDoc, field: LightField): Multi | null {
  const known = litRegions.get(field)
  if (known !== undefined) return known
  let lit: Multi | null = null
  if (field.level.some((v) => v < SEEN_LEVEL)) {
    const { w, h } = field
    const shape = contours()
      .size([w, h])
      .contour(field.level as unknown as number[], SEEN_LEVEL)
    lit = shape.coordinates.map((poly) =>
      poly.map((ring) => ring.map(([x, y]): Pair => [Math.round((x / w) * doc.grid.cols * 100) / 100, Math.round((y / h) * doc.grid.rows * 100) / 100])),
    )
  }
  litRegions.set(field, lit)
  return lit
}

export type Sight = {
  /** What player tokens see right now. */
  visible: Multi
  /** Where it is bright enough to see; null when nothing is too dark. */
  lit: Multi | null
}

/** What the players see. `draft` takes the coarse light of a drag; anything saved, like explored fog, needs the full one. */
export function sight(doc: MapDoc, objects = visibleObjects(doc), geo = wallGeometry(doc, objects), draft = false): Sight {
  const segments = sightSegments(geo)
  const far = Math.hypot(doc.grid.cols, doc.grid.rows) + 2
  const lit = doc.light.enabled ? litRegion(doc, lightField(doc, objects, geo, draft)) : null
  let visible: Multi = []
  for (const t of doc.tokens) {
    if (!t.player || t.hidden || !layerVisible(doc, t.layers)) continue
    if (insideRock(doc, t, objects)) continue
    visible = union(visible, tokenSight(doc, t, segments, far, lit))
  }
  return { visible, lit }
}

/** What one token sees: lit places in range, and what is close enough to make out in the dark. */
function tokenSight(doc: MapDoc, t: Token, segments: readonly Segment[], far: number, lit: Multi | null): Multi {
  const { range = far, dark } = doc.sight
  const los = visibility(t, segments, Math.max(range, lit ? dark : 0))
  const inRange = doc.sight.range === undefined ? los : intersection(los, circle(t, range))
  if (!lit) return inRange
  const darkSeen = dark ? intersection(los, circle(t, dark)) : []
  // Players always see their own square.
  return union(intersection(inRange, lit), darkSeen, circle(t, Math.max(0.5, t.size / 2), 24))
}

/** The enclosed space around a point, bounded by room walls and doors: what a click with the light zone tool fills. */
export function enclosedSpace(doc: MapDoc, p: Point): Multi {
  const objects = visibleObjects(doc)
  const geo = wallGeometry(doc, objects)
  const floor = roomRegion(doc, objects)
  const open = doc.environment === 'outdoors' ? difference(rectRegion(0, 0, doc.grid.cols, doc.grid.rows), floor) : floor
  const doors = geo.doors.map((d) =>
    objectRegion({ ...DOORWAY, x: d.x, y: d.y, rotation: d.rotation, shape: { type: 'rect', w: d.width + geo.width + 0.02, h: 0.02 } }),
  )
  const space = difference(open, ...doors)
  return space.filter((poly) => insideRings(poly, p.x, p.y))
}

const DOORWAY = { id: '', kind: 'room' as const, op: 'add' as const, layers: [] }
