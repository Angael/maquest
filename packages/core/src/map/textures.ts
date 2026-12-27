import { h, num, type SvgEl } from './svg'
import { TEXTURES, type BuiltinTexture, type Fill } from './schema'

/** Base color of each built-in texture when the fill has none. */
export const TEXTURE_COLORS: Record<BuiltinTexture, string> = {
  grass: '#6b8f4e',
  dirt: '#8a6a48',
  sand: '#d9c48f',
  stone: '#8f8b84',
  cobble: '#7f7b74',
  wood: '#9b6b3f',
  tiles: '#cbc4b5',
  water: '#4a7fa8',
  lava: '#b8401c',
  snow: '#eef2f5',
  brick: '#9a4f3a',
  rock: '#6f6a62',
  shingles: '#6b4a3a',
  thatch: '#b89a5a',
}

export const isBuiltinTexture = (t: string): t is BuiltinTexture => (TEXTURES as readonly string[]).includes(t)

/** Default tile size (cells) of each texture. */
const TILE: Record<BuiltinTexture, number> = {
  grass: 2,
  dirt: 2,
  sand: 2,
  stone: 2,
  cobble: 1,
  wood: 2,
  tiles: 1,
  water: 3,
  lava: 3,
  snow: 2,
  brick: 1,
  rock: 3,
  shingles: 1,
  thatch: 2,
}

/** Small deterministic pseudo random sequence so textures look the same every render. */
function rand(seed: number) {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

/** Paint as color + opacity attributes (portable to any SVG viewer). */
type Paint = [string, number]
const dark: Paint = ['#000000', 0.16]
const light: Paint = ['#ffffff', 0.16]
const fillOf = ([c, o]: Paint) => ({ fill: c, 'fill-opacity': o })
const strokeOf = ([c, o]: Paint) => ({ stroke: c, 'stroke-opacity': o })

type Mark = (x: number, y: number) => SvgEl
const AROUND = [0, -1, 1]

/** A mark and its copies in the neighboring tiles, wherever it reaches over an edge, so the tile repeats without a seam. */
function wrap(x: number, y: number, reach: number, mark: Mark): SvgEl[] {
  const near = (v: number) => v > -reach && v < 1 + reach
  return AROUND.flatMap((dx) => AROUND.flatMap((dy) => (near(x + dx) && near(y + dy) ? [mark(x + dx, y + dy)] : [])))
}

/** Marks of a texture inside a unit tile [0, 1]². Every edge must continue on the opposite one. */
function marks(t: BuiltinTexture): SvgEl[] {
  const r = rand(t.length * 7919)
  const dots = (n: number, size: number, paint: Paint) =>
    Array.from({ length: n }, () => {
      const [x, y, radius] = [r(), r(), size * (0.5 + r())]
      return wrap(x, y, radius, (cx, cy) => h('circle', { cx: num(cx), cy: num(cy), r: num(radius), ...fillOf(paint) }))
    }).flat()
  switch (t) {
    case 'grass':
      return Array.from({ length: 34 }, (_, i) => {
        const [x, y] = [r(), r()]
        const blade = `l${num((r() - 0.5) * 0.05)} -${num(0.035 + r() * 0.03)}`
        return wrap(x, y, 0.08, (px, py) =>
          h('path', { d: `M${num(px)} ${num(py)}${blade}`, ...strokeOf(i % 3 ? dark : light), 'stroke-width': 0.012, 'stroke-linecap': 'round' }),
        )
      }).flat()
    case 'dirt':
      return [...dots(26, 0.012, dark), ...dots(12, 0.01, light)]
    case 'sand':
      return [...dots(40, 0.006, dark), ...dots(20, 0.006, light)]
    case 'snow':
      return [...dots(24, 0.008, ['#788ca0', 0.18])]
    case 'stone': {
      const d = 'M0 0H.55V.4H0Z M.55 0H1V.55H.55Z M0 .4H.3V1H0Z M.3 .4H.55V.75H.3Z M.55 .55H1V1H.55Z M.3 .75H.55V1H.3Z'
      return [h('path', { d, fill: 'none', ...strokeOf(dark), 'stroke-width': 0.02 }), ...dots(10, 0.01, light)]
    }
    case 'cobble':
      return [
        [0.25, 0.25],
        [0.75, 0.25],
        [0.5, 0.75],
        [0, 0.75],
        [1, 0.75],
      ].map(([cx, cy]) => h('ellipse', { cx, cy, rx: 0.21, ry: 0.19, ...fillOf(light), ...strokeOf(dark), 'stroke-width': 0.025 }))
    case 'wood':
      return [
        h('path', { d: 'M0 0H1M0 .25H1M0 .5H1M0 .75H1M0 1H1M.3 0V.25M.8 .25V.5M.15 .5V.75M.6 .75V1', ...strokeOf(dark), 'stroke-width': 0.015, fill: 'none' }),
        ...Array.from({ length: 8 }, (_, i) => {
          const [x, length] = [r(), 0.1 + r() * 0.2]
          return wrap(x, i * 0.125 + 0.06, length, (px, py) =>
            h('path', { d: `M${num(px)} ${num(py)}h${num(length)}`, ...strokeOf(light), 'stroke-width': 0.008 }),
          )
        }).flat(),
      ]
    case 'tiles':
      return [h('path', { d: 'M0 0H1V1H0Z M.5 0V1 M0 .5H1', fill: 'none', ...strokeOf(dark), 'stroke-width': 0.025 })]
    case 'water':
      return [0.2, 0.45, 0.7, 0.95].flatMap((y, i) =>
        wrap(i % 2 ? -0.1 : 0.05, y, 0.42, (px, py) =>
          h('path', {
            d: `M${num(px)} ${num(py)}q.1 -.06 .2 0t.2 0`,
            fill: 'none',
            ...strokeOf(['#ffffff', 0.25]),
            'stroke-width': 0.015,
            'stroke-linecap': 'round',
          }),
        ),
      )
    case 'lava':
      return [...dots(10, 0.05, ['#ffbe3c', 0.35]), ...dots(14, 0.02, ['#280a00', 0.3])]
    case 'brick':
      return [
        h('path', {
          d: 'M0 0H1M0 .25H1M0 .5H1M0 .75H1M0 1H1M.5 0V.25M0 .25V.5M1 .25V.5M.5 .5V.75M0 .75V1M1 .75V1',
          fill: 'none',
          ...strokeOf(['#e8dccb', 0.45]),
          'stroke-width': 0.03,
        }),
        ...dots(8, 0.02, dark),
      ]
    case 'rock':
      return [
        // One path, so the cracks of neighboring copies never darken each other; it runs on past both sides.
        h('path', {
          d: 'M-.1 .15L0 .2L.3 .1L.55 .3L.9 .15L1 .2L1.3 .1M-.05 .5L.1 .55L.4 .45L.6 .62L.95 .5L1.1 .55M-.2 .8L0 .85L.25 .78L.5 .9L.8 .8L1 .85L1.25 .78M.3 .1L.4 .45M.6 .62L.5 .9M.9 .15L.95 .5M.25 .78L.3 1.1M.25 -.22L.3 .1M.8 .8L.9 1.15M.8 -.2L.9 .15',
          fill: 'none',
          ...strokeOf(['#000000', 0.28]),
          'stroke-width': 0.02,
          'stroke-linejoin': 'round',
        }),
        ...dots(14, 0.012, light),
      ]
    case 'shingles':
      return [0, 0.25, 0.5, 0.75].map((y, i) =>
        h('path', {
          d: Array.from({ length: 5 }, (_, k) => `M${num(k * 0.25 + (i % 2) * 0.125 - 0.125)} ${num(y)}q.125 .3 .25 0`).join(''),
          fill: 'none',
          ...strokeOf(dark),
          'stroke-width': 0.02,
        }),
      )
    case 'thatch':
      return Array.from({ length: 40 }, (_, i) => {
        const [x, y] = [r(), r()]
        const straw = `l${num((r() - 0.5) * 0.04)} ${num(0.12 + r() * 0.08)}`
        return wrap(x, y, 0.22, (px, py) => h('path', { d: `M${num(px)} ${num(py)}${straw}`, ...strokeOf(i % 2 ? dark : light), 'stroke-width': 0.012 }))
      }).flat()
  }
}

/** Pattern id for a fill's texture, or undefined when it has none. */
export function textureId(fill: Fill, prefix = ''): string | undefined {
  if (!fill.texture) return undefined
  const key = `${fill.texture}-${fill.color ?? ''}-${fill.scale ?? ''}`
  return `${prefix}tex-${key.replaceAll(/[^a-z0-9-]/gi, '_')}`
}

/** `<pattern>` for a textured fill (built-in or a media image). */
export function texturePattern(fill: Fill, imageHref: (src: string) => string, prefix = '', ink = false): SvgEl | null {
  const id = textureId(fill, prefix)
  if (!id || !fill.texture) return null
  const builtin = isBuiltinTexture(fill.texture) ? fill.texture : null
  const size = fill.scale ?? (builtin ? TILE[builtin] : 4)
  const base = ink && builtin ? '#ffffff' : (fill.color ?? (builtin ? TEXTURE_COLORS[builtin] : undefined))
  const content = builtin
    ? h(
        'g',
        { transform: `scale(${num(size)})` },
        base ? h('rect', { width: 1, height: 1, fill: base }) : null,
        ...marks(builtin).map((mark) => {
          if (ink) {
            const a = mark.attrs
            if (a.fill && a.fill !== 'none') a.fill = '#000000'
            if (a.stroke) a.stroke = '#000000'
            delete a['stroke-opacity']
            delete a['fill-opacity']
          }
          return mark
        }),
      )
    : h(
        'g',
        {},
        base ? h('rect', { width: num(size), height: num(size), fill: base }) : null,
        h('image', { href: imageHref(fill.texture), width: num(size), height: num(size), preserveAspectRatio: 'xMidYMid slice' }),
      )
  return h('pattern', { id, patternUnits: 'userSpaceOnUse', width: num(size), height: num(size) }, content)
}

/** Small bundles of uneven pen strokes at alternating angles, wrapped across tile seams. */
export function hatchPattern(id: string, color: string) {
  const random = rand(413)
  const paths: string[] = []
  const tile = 3
  for (let row = 0; row < 7; row++)
    for (let col = 0; col < 7; col++) {
      const x = ((col + random() * 0.32) * tile) / 7,
        y = ((row + random() * 0.32) * tile) / 7
      const angle = ((row + col) % 2 ? 1 : -1) * (0.46 + random() * 0.7)
      const dx = Math.cos(angle),
        dy = Math.sin(angle)
      for (let j = -2; j <= 2; j++) {
        const off = j * 0.085
        const length = 0.22 + random() * 0.09
        for (const ox of [0, x < 0.5 ? tile : -tile])
          for (const oy of [0, y < 0.5 ? tile : -tile]) {
            const a = x + ox - dy * off,
              b = y + oy + dx * off
            if (a < -0.34 || b < -0.34 || a > tile + 0.34 || b > tile + 0.34) continue
            paths.push(`M${num(a - dx * length)} ${num(b - dy * length)}l${num(dx * 2 * length)} ${num(dy * 2 * length + random() * 0.03)}`)
          }
      }
    }
  return h(
    'pattern',
    { id, patternUnits: 'userSpaceOnUse', width: tile, height: tile },
    h('path', { d: paths.join(''), fill: 'none', stroke: color, 'stroke-width': 0.036, 'stroke-linecap': 'round' }),
  )
}
