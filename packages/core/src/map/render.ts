import {
  areaRegions,
  insideRings,
  isSolid,
  objectRegion,
  objectRings,
  roomRegion,
  visibleObjects,
  wallGeometry,
  worldBox,
  type Multi,
  type Pair,
  type WallGeometry,
} from './geometry'
import { lightField, lightImage, sight as computeSight, type Sight } from './light'
import { layerVisible, type Fill, type MapDoc, type MapObject, type PathPoint, type Point, type Shape, type Token } from './schema'
import { h, num, svgString, type SvgEl } from './svg'
import { hatchPattern, texturePattern, textureId, TEXTURE_COLORS, isBuiltinTexture } from './textures'

export type Overlay = 'none' | 'gm' | 'player'

export type RenderOptions = {
  /** Resolves a media path (media/x.png) to an href (URL or data URI). Default: the path itself. */
  imageHref?: (src: string) => string
  /** edit adds hit shapes, subtract outlines and light markers; play shows lamps to use, under the fog; export is the clean picture. */
  mode?: 'edit' | 'play' | 'export'
  /** Grid lines (default: the map's grid.show). */
  grid?: boolean
  tokens?: boolean
  /** Fog of war: none, gm (see-through) or player (opaque). Only when the map's fog is enabled. */
  fog?: Overlay
  /** Simulated light: none, gm (see-through darkness) or player. Only when the map's light is on. */
  lighting?: Overlay
  /** Compute the light coarsely, to keep up with a drag. */
  draft?: boolean
  /** Precomputed sight (otherwise computed when the fog needs it). */
  sight?: Sight
  /** Unique prefix for ids (patterns, clips) when several maps share a page. */
  idPrefix?: string
  /** Clip everything to the map's rectangle (default true; the editor shows what lies outside). */
  clip?: boolean
  /** Pixel size of the root svg; default grid.size per cell. */
  width?: number | string
  height?: number | string
}

/** Path data of a shape in local coordinates, curves kept exact. */
export function shapeD(s: Shape): string {
  if (s.type === 'rect') {
    const x = s.w / 2
    const y = s.h / 2
    const r = Math.min(s.radius ?? 0, x, y)
    if (r <= 0) return `M${num(-x)} ${num(-y)}H${num(x)}V${num(y)}H${num(-x)}Z`
    const a = (tx: number, ty: number) => `A${num(r)} ${num(r)} 0 0 1 ${num(tx)} ${num(ty)}`
    return `M${num(-x + r)} ${num(-y)}H${num(x - r)}${a(x, -y + r)}V${num(y - r)}${a(x - r, y)}H${num(-x + r)}${a(-x, y - r)}V${num(-y + r)}${a(-x + r, -y)}Z`
  }
  if (s.type === 'ellipse') return `M${num(-s.rx)} 0A${num(s.rx)} ${num(s.ry)} 0 1 0 ${num(s.rx)} 0A${num(s.rx)} ${num(s.ry)} 0 1 0 ${num(-s.rx)} 0Z`
  return [pointsD(s.points, s.closed), ...(s.holes ?? []).map((ring) => pointsD(ring, true))].join('')
}

export function pointsD(points: readonly PathPoint[], closed: boolean): string {
  if (!points.length) return ''
  let d = `M${num(points[0].x)} ${num(points[0].y)}`
  const n = closed ? points.length : points.length - 1
  for (let i = 0; i < n; i++) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    if (a.out || b.in)
      d += `C${num(a.x + (a.out?.x ?? 0))} ${num(a.y + (a.out?.y ?? 0))} ${num(b.x + (b.in?.x ?? 0))} ${num(b.y + (b.in?.y ?? 0))} ${num(b.x)} ${num(b.y)}`
    else if (!(closed && i === points.length - 1)) d += `L${num(b.x)} ${num(b.y)}`
  }
  return closed ? `${d}Z` : d
}

export const multiD = (m: Multi): string =>
  m
    .flat()
    .map((ring) => `M${ring.map(([x, y]) => `${num(x)} ${num(y)}`).join('L')}Z`)
    .join('')

export const chainD = (chains: readonly Pair[][]): string => chains.map((c) => `M${c.map(([x, y]) => `${num(x)} ${num(y)}`).join('L')}`).join('')

export const transformOf = (o: { x: number; y: number; rotation?: number }) =>
  `translate(${num(o.x)} ${num(o.y)})${o.rotation ? ` rotate(${num(o.rotation)})` : ''}`

/** Where a tag fits best in a zone: its center, unless that lies outside or another spot is clearly roomier (L shapes). */
function roomiest(o: Extract<MapObject, { kind: 'zone' }>): Point {
  const rings = objectRings(o)
  const box = worldBox(o)
  const room = (p: Point) => (insideRings(rings, p.x, p.y) ? edgeDistance(rings, p) : -1)
  let best = { x: box.x + box.w / 2, y: box.y + box.h / 2 }
  let most = room(best)
  const steps = 16
  for (let i = 1; i < steps; i++)
    for (let j = 1; j < steps; j++) {
      const p = { x: box.x + (box.w * i) / steps, y: box.y + (box.h * j) / steps }
      const space = room(p)
      if (space > most * 1.15 + 0.01) [best, most] = [p, space]
    }
  return best
}

function edgeDistance(rings: readonly Pair[][], p: Point) {
  let best = Infinity
  for (const ring of rings)
    ring.forEach(([ax, ay], i) => {
      const [bx, by] = ring[(i + 1) % ring.length]
      const len = (bx - ax) ** 2 + (by - ay) ** 2
      const t = len ? Math.max(0, Math.min(1, ((p.x - ax) * (bx - ax) + (p.y - ay) * (by - ay)) / len)) : 0
      best = Math.min(best, Math.hypot(p.x - ax - (bx - ax) * t, p.y - ay - (by - ay) * t))
    })
  return best
}

/** Paint attribute for a fill (pattern reference or color). */
function paint(fill: Fill | undefined, prefix: string): { fill: string; 'fill-opacity'?: number } {
  if (!fill) return { fill: 'none' }
  const tex = textureId(fill, prefix)
  const fallback = fill.texture && isBuiltinTexture(fill.texture) ? TEXTURE_COLORS[fill.texture] : '#888888'
  return { fill: tex ? `url(#${tex})` : (fill.color ?? fallback), ...(fill.opacity !== undefined ? { 'fill-opacity': fill.opacity } : {}) }
}

const DOOR_COLOR = '#8a5a2b'
const GLASS_COLOR = '#cfe3ee'

/** One door leaf from its hinge at (0, 0) along +x: wood, glass, or what is left after someone broke it. */
function leaf(w: number, t: number, o: { transparent?: boolean; broken?: boolean }, line: string): SvgEl[] {
  const look = { fill: o.transparent ? GLASS_COLOR : DOOR_COLOR, stroke: line, 'stroke-width': 0.035, 'stroke-linejoin': 'round' }
  const y = t / 2
  if (o.broken) {
    // A splintered stump on the hinge, and a piece lying next to it.
    const stump = `M0 ${num(-y)}H${num(w * 0.34)}L${num(w * 0.24)} ${num(-y * 0.3)}L${num(w * 0.4)} ${num(y * 0.2)}L${num(w * 0.28)} ${num(y)}H0Z`
    const piece = `M0 ${num(-y)}L${num(w * 0.1)} 0L${num(-w * 0.03)} ${num(y)}H${num(w * 0.3)}L${num(w * 0.24)} 0L${num(w * 0.36)} ${num(-y)}Z`
    return [h('path', { d: stump, ...look }), h('path', { d: piece, transform: `translate(${num(w * 0.56)} ${num(t * 1.1)}) rotate(24)`, ...look })]
  }
  const bars = o.transparent
    ? Array.from(
        { length: Math.max(1, Math.round(w / 0.3) - 1) },
        (_, i, all = Math.max(2, Math.round(w / 0.3))) => `M${num((w * (i + 1)) / all)} ${num(-y)}V${num(y)}`,
      )
    : []
  return [
    h('rect', { x: 0, y: num(-y), width: num(w), height: num(t), ...look }),
    bars.length ? h('path', { d: bars.join(''), stroke: line, 'stroke-width': 0.03 }) : null,
  ].filter((e) => e !== null)
}

function door(o: Extract<MapObject, { kind: 'door' }>, wall: { color: string; width: number }, edit: boolean): SvgEl {
  const w = o.width
  const t = Math.max(0.12, wall.width * 0.7)
  const base = { 'data-id': o.id, 'data-kind': 'door', transform: transformOf(o) }
  if (o.variant === 'secret' && !edit && !o.open && !o.broken)
    return h('path', { ...base, d: `M${num(-w / 2)} 0H${num(w / 2)}`, stroke: wall.color, 'stroke-width': wall.width, 'stroke-linecap': 'round' })
  if (o.variant === 'window')
    return h(
      'g',
      base,
      h('rect', {
        x: num(-w / 2),
        y: num(-t / 2),
        width: num(w),
        height: num(t),
        fill: o.broken ? 'transparent' : GLASS_COLOR,
        stroke: wall.color,
        'stroke-width': 0.04,
      }),
      // Broken: shards left in the frame.
      o.broken
        ? h('path', {
            d: [-1, 1]
              .map(
                (s) =>
                  `M${num((s * w) / 2)} ${num(-t / 2)}L${num(s * w * 0.3)} ${num(-t * 0.1)}L${num(s * w * 0.38)} ${num(t * 0.1)}L${num(s * w * 0.24)} ${num(t * 0.35)}L${num((s * w) / 2)} ${num(t / 2)}Z`,
              )
              .join(''),
            fill: GLASS_COLOR,
            stroke: wall.color,
            'stroke-width': 0.03,
          })
        : h('path', { d: `M${num(-w / 2)} 0H${num(w / 2)}`, stroke: wall.color, 'stroke-width': 0.03 }),
    )
  const leaves = o.variant === 'double' ? [-1, 1] : [-1]
  const leafW = o.variant === 'double' ? w / 2 : w
  // Thicker than the door itself, so its doorway is easy to hit whether it stands open or closed.
  const grab = Math.max(t, 0.5)
  const parts: SvgEl[] = [h('rect', { x: num(-w / 2), y: num(-grab / 2), width: num(w), height: num(grab), fill: 'transparent' })]
  for (const side of leaves) {
    // Hinge at the leaf's outer end; an open leaf swings 80° away from the wall.
    const hinge = side * (w / 2)
    const angle = o.open ? side * -80 : 0
    parts.push(h('g', { transform: `translate(${num(hinge)} 0) rotate(${angle})${side < 0 ? '' : ' scale(-1 1)'}` }, ...leaf(leafW, t, o, wall.color)))
  }
  if (edit && o.variant === 'secret') parts.push(h('text', { x: 0, y: num(-t), 'font-size': 0.35, 'text-anchor': 'middle', fill: '#c2410c' }, 'S'))
  return h('g', base, ...parts)
}

/** A lamp as a thing to grab or switch: glowing, or gray once it is out. */
const lamp = (o: Extract<MapObject, { kind: 'light' }>): SvgEl =>
  h(
    'g',
    { 'data-id': o.id, 'data-kind': 'light', transform: transformOf(o) },
    h('circle', { r: 0.28, fill: o.off ? '#57534e' : o.color, 'fill-opacity': 0.9, stroke: '#3b2a10', 'stroke-width': 0.04 }),
    h('circle', { r: 0.12, fill: o.off ? '#292524' : '#ffffff' }),
  )

function token(t: Token, prefix: string, href: (src: string) => string): SvgEl {
  const r = t.size * 0.42
  const initials = t.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')
  const clip = `${prefix}tok-${t.id}`
  return h(
    'g',
    { 'data-token': t.id, transform: `translate(${num(t.x)} ${num(t.y)})` },
    h('title', {}, t.name),
    h('circle', { r: num(r + 0.04), fill: '#000000', 'fill-opacity': 0.35, cy: 0.04 }),
    h('circle', { r: num(r), fill: t.color, stroke: '#ffffff', 'stroke-width': num(Math.max(0.04, r * 0.1)) }),
    t.image
      ? h(
          'g',
          {},
          h('clipPath', { id: clip }, h('circle', { r: num(r * 0.9) })),
          h('image', {
            href: href(t.image),
            x: num(-r),
            y: num(-r),
            width: num(r * 2),
            height: num(r * 2),
            'clip-path': `url(#${clip})`,
            preserveAspectRatio: 'xMidYMid slice',
          }),
        )
      : h(
          'text',
          {
            'text-anchor': 'middle',
            'dominant-baseline': 'central',
            'font-size': num(r * 0.8),
            'font-family': 'Inter, system-ui, sans-serif',
            'font-weight': 600,
            fill: '#ffffff',
          },
          initials,
        ),
  )
}

/** A wall line: its color at full width, with the material texture inside so the wall still reads as an edge. */
function wallStroke(d: string, color: string, width: number, texture: string | undefined, prefix: string, attrs: Record<string, string>): SvgEl[] {
  const line = { d, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' } as const
  const base = h('path', { ...attrs, ...line, stroke: color, 'stroke-width': num(width), ...(attrs['data-id'] ? {} : { 'pointer-events': 'none' }) })
  if (!texture) return [base]
  const tex = textureId({ texture }, prefix)
  return [base, h('path', { ...line, stroke: `url(#${tex})`, 'stroke-width': num(width * 0.7), 'pointer-events': 'none' })]
}

/** How far (cells) players glimpse past the edge of what they see: enough to make out the wall and its material. */
export const FOG_GLIMPSE = 0.6
/** How far players glimpse into a solid structure they see the side of (a roof, a cliff), fading out. */
export const SOLID_GLIMPSE = 1.6

type Solid = { d: string; transform: string }

/**
 * The fog of war: opaque where nobody has looked, dimmed where players have been, clear where they see now. The edges
 * are soft and reach a little past what is seen, so a wall bounding the view shows its material and the start of
 * what lies behind (a roof, a cliff), fading out before it gives the rest away.
 */
function fogOverlay(cols: number, rows: number, explored: Multi, visible: Multi, player: boolean, prefix: string, solids: Solid[]): SvgEl {
  const id = `${prefix}fog`
  const g = FOG_GLIMPSE
  const pad = SOLID_GLIMPSE * 3
  const reveal = (m: Multi, shade: string) =>
    m.length ? h('path', { d: multiD(m), fill: shade, stroke: shade, 'stroke-width': num(g * 1.4), 'stroke-linejoin': 'round', 'fill-rule': 'nonzero' }) : null
  // Into solids the glimpse reaches further and fades in two steps (then the blur smooths it).
  const into = (m: Multi, near: string, far: string) =>
    solids.length && m.length
      ? h(
          'g',
          { 'clip-path': `url(#${id}-solids)` },
          h('path', { d: multiD(m), fill: 'none', stroke: far, 'stroke-width': num(SOLID_GLIMPSE * 2), 'stroke-linejoin': 'round' }),
          h('path', { d: multiD(m), fill: 'none', stroke: near, 'stroke-width': num(SOLID_GLIMPSE), 'stroke-linejoin': 'round' }),
        )
      : null
  const exploredShade = player ? '#999999' : '#a6a6a6'
  return h(
    'g',
    { 'data-fog': 'hidden', 'pointer-events': 'none' },
    h(
      'defs',
      {},
      h(
        'filter',
        { id: `${id}-soft`, filterUnits: 'userSpaceOnUse', x: -pad, y: -pad, width: cols + pad * 2, height: rows + pad * 2 },
        h('feGaussianBlur', { stdDeviation: num(g * 0.35) }),
      ),
      solids.length ? h('clipPath', { id: `${id}-solids` }, ...solids.map((x) => h('path', { d: x.d, transform: x.transform, 'fill-rule': 'evenodd' }))) : null,
      h(
        'mask',
        { id: `${id}-mask`, maskUnits: 'userSpaceOnUse', x: -pad, y: -pad, width: cols + pad * 2, height: rows + pad * 2 },
        h(
          'g',
          { filter: `url(#${id}-soft)` },
          h('rect', { x: -pad, y: -pad, width: cols + pad * 2, height: rows + pad * 2, fill: '#ffffff' }),
          // Explored: remembered, so only partly fogged.
          reveal(explored, exploredShade),
          into(explored, exploredShade, '#d0d0d0'),
          reveal(visible, '#000000'),
          into(visible, '#000000', '#6a6a6a'),
        ),
      ),
    ),
    h('rect', { width: cols, height: rows, fill: '#0c0b0a', 'fill-opacity': player ? 1 : 0.4, mask: `url(#${id}-mask)` }),
  )
}

export type Scene = { svg: SvgEl; geometry: WallGeometry; sight?: Sight }

/** Renders a map to an SVG element tree (shared by the editor, canvas thumbnails and SVG export). */
export function renderMap(doc: MapDoc, opts: RenderOptions = {}): Scene {
  const outdoor = doc.environment === 'outdoors'
  if (doc.ink)
    doc = {
      ...doc,
      grid: { ...doc.grid, color: '#000000' },
      objects: doc.objects.map((o) => (o.kind === 'area' && !o.fill.texture ? { ...o, fill: { texture: 'sand' } } : o)),
      style: {
        background: { ...doc.style.background, color: '#ffffff' },
        floor: { ...doc.style.floor, color: '#ffffff' },
        wall: { ...doc.style.wall, color: '#000000' },
      },
    }
  const mode = opts.mode ?? 'export'
  const edit = mode === 'edit'
  const href = opts.imageHref ?? ((s: string) => s)
  const prefix = opts.idPrefix ?? ''
  const { cols, rows } = doc.grid
  const objects = visibleObjects(doc)
  const floor = roomRegion(doc, objects)
  const geometry = wallGeometry(doc, objects, floor)
  // Before anyone stands on the map there is nothing to fog for the GM.
  const watched = opts.fog !== 'gm' || doc.tokens.some((t) => t.player)
  const fogOn = doc.fog.enabled && (opts.fog ?? 'none') !== 'none' && watched
  const lightOn = (opts.lighting ?? 'none') !== 'none' && doc.light.enabled
  const sight = opts.sight ?? (fogOn ? computeSight(doc, objects, geometry, opts.draft) : undefined)

  // Patterns for every textured fill in use.
  const fills: Fill[] = [doc.style.background, doc.style.floor]
  if (doc.style.wall.texture) fills.push({ texture: doc.style.wall.texture })
  for (const o of objects) {
    if ((o.kind === 'area' || o.kind === 'path' || o.kind === 'wall') && o.fill) fills.push(o.fill)
    if (o.kind === 'path' && o.stroke?.texture) fills.push({ texture: o.stroke.texture })
    if (o.kind === 'wall' && o.texture) fills.push({ texture: o.texture })
  }
  const patterns = new Map<string, SvgEl>()
  for (const f of fills) {
    const id = textureId(f, prefix)
    if (id && !patterns.has(id)) {
      const p = texturePattern(f, href, prefix, doc.ink)
      if (p) patterns.set(id, p)
    }
  }

  const terrain: SvgEl[] = []
  const areas = areaRegions(doc, objects)
  for (const o of objects) {
    if (o.kind !== 'area') continue
    if (o.op === 'subtract') {
      if (edit)
        terrain.push(
          h('path', {
            'data-id': o.id,
            'data-kind': 'area',
            d: shapeD(o.shape),
            transform: transformOf(o),
            fill: 'transparent',
            stroke: '#c2410c',
            'stroke-width': 0.04,
            'stroke-dasharray': '0.15 0.1',
          }),
        )
      continue
    }
    const a = areas.find((x) => x.object === o)!
    const attrs = { 'data-id': o.id, 'data-kind': 'area', ...paint(o.fill, prefix) }
    terrain.push(
      // Patterns hang on the map, not on the shape, so neighboring and moved patches line up.
      a.cut || o.fill.texture
        ? h('path', { ...attrs, d: multiD(a.region), 'fill-rule': 'evenodd' })
        : h('path', { ...attrs, d: shapeD(o.shape), transform: transformOf(o), 'fill-rule': 'evenodd' }),
    )
  }

  const rooms: SvgEl[] = []
  const hatch = prefix + 'hatching'
  const floorD = multiD(floor)
  const ground: SvgEl[] = []
  if (floor.length) {
    patterns.set(hatch, hatchPattern(hatch, doc.style.wall.color))
    if (outdoor) {
      rooms.push(h('path', { d: floorD, 'fill-rule': 'evenodd', fill: doc.ink ? '#ffffff' : (doc.style.background.color ?? '#ffffff') }))
      rooms.push(h('path', { d: floorD, 'fill-rule': 'evenodd', fill: `url(#${hatch})` }))
    } else {
      ground.push(h('path', { d: floorD, 'fill-rule': 'evenodd', ...paint(doc.style.floor, prefix) }))
      // Keep ink on the rock side of each wall, including the full width of enclosed pillars.
      const exterior = prefix + 'exterior'
      patterns.set(exterior, h('clipPath', { id: exterior }, h('path', { d: `M-1 -1H${cols + 1}V${rows + 1}H-1Z${floorD}`, 'clip-rule': 'evenodd' })))
      const holes = floor.flatMap((poly) => poly.slice(1))
      const outside = floor.map((poly) => poly[0])
      rooms.push(
        h(
          'g',
          { 'clip-path': `url(#${exterior})`, 'pointer-events': 'none' },
          h('path', {
            d: chainD(outside),
            fill: 'none',
            stroke: `url(#${hatch})`,
            'stroke-width': 1.68,
            'stroke-linejoin': 'round',
            'stroke-linecap': 'round',
          }),
          holes.length ? h('path', { d: chainD(holes), fill: `url(#${hatch})` }) : null,
        ),
      )
    }
  }
  const decor: SvgEl[] = []
  for (const o of objects) {
    if (o.kind === 'path') {
      const s = o.stroke
      decor.push(
        h('path', {
          'data-id': o.id,
          'data-kind': 'path',
          d: shapeD(o.shape),
          transform: transformOf(o),
          'fill-rule': 'evenodd',
          ...(o.fill && (o.shape.type !== 'path' || o.shape.closed) ? paint(o.fill, prefix) : { fill: 'none' }),
          ...(s
            ? {
                stroke: s.texture ? `url(#${textureId({ texture: s.texture }, prefix)})` : s.color,
                'stroke-width': s.width,
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round',
                'stroke-dasharray': s.dash?.join(' '),
                'stroke-opacity': s.opacity,
              }
            : {}),
        }),
      )
    } else if (o.kind === 'image')
      decor.push(
        h('image', {
          'data-id': o.id,
          'data-kind': 'image',
          href: href(o.src),
          x: num(-o.w / 2),
          y: num(-o.h / 2),
          width: num(o.w),
          height: num(o.h),
          transform: transformOf(o),
          opacity: o.opacity,
          preserveAspectRatio: 'none',
        }),
      )
  }

  const gridOn = opts.grid ?? doc.grid.show
  if (gridOn && !outdoor) {
    patterns.set(prefix + 'floorClip', h('clipPath', { id: prefix + 'floorClip' }, h('path', { d: floorD, 'clip-rule': 'evenodd' })))
    patterns.set(
      prefix + 'dots',
      h(
        'pattern',
        { id: prefix + 'dots', width: 1, height: 1, x: -0.5, y: -0.5, patternUnits: 'userSpaceOnUse' },
        h('circle', { cx: 0.5, cy: 0.5, r: 0.045, fill: doc.grid.color }),
      ),
    )
    rooms.unshift(
      h('rect', {
        width: cols,
        height: rows,
        fill: `url(#${prefix}dots)`,
        opacity: doc.grid.opacity,
        'pointer-events': 'none',
        'clip-path': floor.length ? `url(#${prefix}exterior)` : undefined,
      }),
    )
  }
  const grid = gridOn
    ? h('path', {
        d: [...Array.from({ length: cols + 1 }, (_, i) => `M${i} 0V${rows}`), ...Array.from({ length: rows + 1 }, (_, j) => `M0 ${j}H${cols}`)].join(''),
        'clip-path': outdoor ? undefined : `url(#${prefix}floorClip)`,
        stroke: doc.grid.color,
        'stroke-opacity': doc.grid.opacity,
        'stroke-width': 1,
        'vector-effect': 'non-scaling-stroke',
        fill: 'none',
        'pointer-events': 'none',
      })
    : null

  const wall = doc.style.wall
  const walls: SvgEl[] = []
  // Solid structures sit under every wall line: pillars and rock hatched like all walls, roofs with their own fill.
  for (const o of objects) {
    if (!isSolid(o)) continue
    const body = { 'data-id': o.id, 'data-kind': 'wall', d: shapeD(o.shape), transform: transformOf(o), 'fill-rule': 'evenodd' }
    if (o.fill) {
      walls.push(h('path', { ...body, ...paint(o.fill, prefix) }))
      continue
    }
    patterns.set(hatch, hatchPattern(hatch, wall.color))
    walls.push(
      h('path', { ...body, fill: doc.style.background.color ?? '#ffffff' }),
      // Drawn in map space, so the strokes line up with the hatching around it.
      h('path', { d: multiD(objectRegion(o)), 'fill-rule': 'evenodd', fill: `url(#${hatch})`, 'pointer-events': 'none' }),
    )
  }
  if (geometry.rooms.length) walls.push(...wallStroke(chainD(geometry.rooms), wall.color, wall.width, wall.texture, prefix, {}))
  for (const w of geometry.walls)
    walls.push(
      ...wallStroke(chainD(w.chains), w.object.color ?? wall.color, w.object.width ?? wall.width, w.object.texture ?? wall.texture, prefix, {
        'data-id': w.object.id,
        'data-kind': 'wall',
      }),
    )
  // An invisible wide stroke so thin walls are easy to click while editing.
  if (edit)
    for (const w of geometry.walls)
      walls.push(h('path', { 'data-id': w.object.id, 'data-kind': 'wall', d: chainD(w.chains), fill: 'none', stroke: 'transparent', 'stroke-width': 0.4 }))
  for (const d of geometry.doors) walls.push(door(d, wall, edit))

  const labels = objects
    .filter((o): o is Extract<MapObject, { kind: 'label' }> => o.kind === 'label')
    .map((o) =>
      h(
        'text',
        {
          'data-id': o.id,
          'data-kind': 'label',
          transform: transformOf(o),
          'font-size': num(o.size),
          'font-family': 'Literata, Georgia, serif',
          'text-anchor': 'middle',
          fill: o.color,
          stroke: '#ffffff',
          'stroke-opacity': 0.55,
          'stroke-width': num(o.size * 0.12),
          'paint-order': 'stroke',
          'stroke-linejoin': 'round',
        },
        o.text,
      ),
    )

  const lamps = mode === 'play' ? objects.flatMap((o) => (o.kind === 'light' ? [lamp(o)] : [])) : []

  // Handles for the light in the editor: a lamp per source, a percent tag in the middle of each zone.
  const lights = edit
    ? objects.flatMap((o) => {
        const base = { 'data-id': o.id, 'data-kind': o.kind, transform: transformOf(o) }
        if (o.kind === 'light') return [lamp(o)]
        if (o.kind !== 'zone') return []
        const tag = roomiest(o)
        return [
          h('path', {
            d: shapeD(o.shape),
            transform: base.transform,
            fill: 'none',
            stroke: '#ffd27a',
            'stroke-width': 1,
            'stroke-dasharray': '2 5',
            'vector-effect': 'non-scaling-stroke',
            'pointer-events': 'none',
          }),
          h(
            'g',
            { ...base, transform: `translate(${num(tag.x)} ${num(tag.y)})` },
            h('rect', { x: -0.65, y: -0.3, width: 1.3, height: 0.6, rx: 0.3, fill: '#1c1917', 'fill-opacity': 0.88, stroke: '#ffd27a', 'stroke-width': 0.03 }),
            h('text', { y: 0.13, 'text-anchor': 'middle', 'font-size': 0.36, 'font-family': 'Inter, sans-serif', fill: '#ffffff' }, `${Math.round(o.level)}%`),
          ),
        ]
      })
    : []

  const overlays: SvgEl[] = []
  if (lightOn)
    overlays.push(
      h('image', {
        'data-light': '1',
        href: lightImage(lightField(doc, objects, geometry, opts.draft), opts.lighting === 'gm' ? 0.68 : 0.88),
        width: cols,
        height: rows,
        preserveAspectRatio: 'none',
        'pointer-events': 'none',
      }),
    )
  overlays.push(...lamps)
  if (fogOn && sight) {
    const explored = doc.fog.explored as Multi
    const player = opts.fog === 'player'
    const solids = objects.filter(isSolid).map((o) => ({ d: shapeD(o.shape), transform: transformOf(o) }))
    overlays.push(fogOverlay(cols, rows, explored, sight.visible, player, prefix, solids))
  }

  // Players only see other tokens inside what their characters see; the GM sees all.
  const playerFog = fogOn && opts.fog === 'player' && !!sight
  const tokens =
    (opts.tokens ?? true)
      ? doc.tokens
          .filter((t) => layerVisible(doc, t.layers) && (edit || !t.hidden))
          .map((t) => (playerFog && !t.player ? h('g', { 'clip-path': `url(#${prefix}sight)` }, token(t, prefix, href)) : token(t, prefix, href)))
      : []

  const clip = `${prefix}map-clip`
  const svg = h(
    'svg',
    {
      xmlns: 'http://www.w3.org/2000/svg',
      viewBox: `0 0 ${cols} ${rows}`,
      width: opts.width ?? cols * doc.grid.size,
      height: opts.height ?? rows * doc.grid.size,
    },
    h(
      'defs',
      {},
      ...patterns.values(),
      h('clipPath', { id: clip }, h('rect', { width: cols, height: rows })),
      playerFog && sight ? h('clipPath', { id: `${prefix}sight` }, h('path', { d: multiD(sight.visible) })) : null,
    ),
    h(
      'g',
      opts.clip === false ? {} : { 'clip-path': `url(#${clip})` },
      h('rect', { width: cols, height: rows, ...paint(doc.style.background, prefix), 'data-background': '1' }),
      ...ground,
      h('g', { 'data-band': 'terrain' }, ...terrain),
      h('g', { 'data-band': 'rooms' }, ...rooms),
      h('g', { 'data-band': 'decor' }, ...decor),
      grid,
      h('g', { 'data-band': 'walls' }, ...walls),
      h('g', { 'data-band': 'labels' }, ...labels),
      ...overlays,
      h('g', { 'data-band': 'lights' }, ...lights),
      h('g', { 'data-band': 'tokens' }, ...tokens),
    ),
  )
  return { svg, geometry, sight }
}

/** The map as a standalone SVG document. */
export function mapSvg(doc: MapDoc, opts: RenderOptions = {}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${svgString(renderMap(doc, opts).svg)}\n`
}
