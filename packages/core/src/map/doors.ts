import { nearestWall, type Pair, type Segment, type WallGeometry } from './geometry'
import { crosses } from './light'
import type { Point } from './schema'

/** Where a door goes. `width` is set when it fills a passage or a gap; on a plain wall the door keeps its own width. */
export type DoorSpot = Point & { rotation: number; width?: number }

/** The widest passage (cells) a door fills by itself. */
const WIDEST = 3.05
const RAD = Math.PI / 180
const tidy = (n: number) => Math.round(n * 1000) / 1000 + 0

/** Nearest wall from `p` in a direction. */
function cast(p: Point, angle: number, segments: readonly Segment[]): { d: number; wall: Segment } | null {
  const dx = Math.cos(angle * RAD)
  const dy = Math.sin(angle * RAD)
  let best: { d: number; wall: Segment } | null = null
  for (const wall of segments) {
    const [a, b] = wall
    const ex = b[0] - a[0]
    const ey = b[1] - a[1]
    const den = dx * ey - dy * ex
    if (Math.abs(den) < 1e-9) continue
    const ax = a[0] - p.x
    const ay = a[1] - p.y
    const d = (ax * ey - ay * ex) / den
    const u = (ax * dy - ay * dx) / den
    if (d >= 0 && u >= -1e-9 && u <= 1 + 1e-9 && (!best || d < best.d)) best = { d, wall }
  }
  return best
}

/** The narrowest way across the corridor at `p`, moved to its mouth when one is close. */
function acrossPassage(p: Point, segments: readonly Segment[], snap: boolean): (DoorSpot & { width: number }) | null {
  let best: { angle: number; a: number; b: number; walls: Segment[] } | null = null
  for (let angle = 0; angle < 180; angle += 15) {
    const ahead = cast(p, angle, segments)
    const behind = cast(p, angle + 180, segments)
    if (!ahead || !behind) continue
    const width = ahead.d + behind.d
    if (width < 0.4 || width > WIDEST || (best && width >= best.a + best.b - 1e-6)) continue
    best = { angle, a: ahead.d, b: behind.d, walls: [ahead.wall, behind.wall] }
  }
  if (!best) return null
  const dir = { x: Math.cos(best.angle * RAD), y: Math.sin(best.angle * RAD) }
  // Both walls must run along the passage; otherwise this is a corner, not a corridor.
  const lean = best.walls.map(([a, b]) => Math.abs((b[0] - a[0]) * dir.x + (b[1] - a[1]) * dir.y) / Math.hypot(b[0] - a[0], b[1] - a[1]))
  if (Math.max(...lean) > 0.5) return null
  const middle = (best.a - best.b) / 2
  let at = { x: p.x + dir.x * middle, y: p.y + dir.y * middle }
  if (snap && Math.max(...lean) < 0.02) {
    const along = { x: -dir.y, y: dir.x }
    const ends = best.walls.flat().map(([x, y]) => (x - at.x) * along.x + (y - at.y) * along.y)
    const mouth = ends.toSorted((x, y) => Math.abs(x) - Math.abs(y))[0]
    let move = Math.abs(mouth) <= 0.6 ? mouth : 0
    // Away from the mouth, sit on the half grid.
    if (!move && Math.abs(along.x) > 0.99) move = (Math.round(at.x * 2) / 2 - at.x) * Math.sign(along.x)
    if (!move && Math.abs(along.y) > 0.99) move = (Math.round(at.y * 2) / 2 - at.y) * Math.sign(along.y)
    at = { x: at.x + along.x * move, y: at.y + along.y * move }
  }
  return { ...at, rotation: best.angle, width: best.a + best.b }
}

/** A gap someone left between two wall ends, when `p` is in it. */
function acrossGap(p: Point, geo: WallGeometry): (DoorSpot & { width: number }) | null {
  const ends = geo.walls.flatMap((w) => w.chains.flatMap((c) => [c[0], c.at(-1)!]))
  let best: { a: Pair; b: Pair; off: number } | null = null
  for (let i = 0; i < ends.length; i++)
    for (let j = i + 1; j < ends.length; j++) {
      const [a, b] = [ends[i], ends[j]]
      const len = Math.hypot(b[0] - a[0], b[1] - a[1])
      if (len < 0.4 || len > WIDEST) continue
      const t = ((p.x - a[0]) * (b[0] - a[0]) + (p.y - a[1]) * (b[1] - a[1])) / (len * len)
      if (t < 0 || t > 1) continue
      const off = Math.hypot(p.x - a[0] - (b[0] - a[0]) * t, p.y - a[1] - (b[1] - a[1]) * t)
      const middle = { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 }
      if (off > 0.45 || (best && off >= best.off) || nearestWall(geo, middle, 0.1)) continue
      best = { a, b, off }
    }
  if (!best) return null
  const { a, b } = best
  return {
    x: (a[0] + b[0]) / 2,
    y: (a[1] + b[1]) / 2,
    rotation: Math.atan2(b[1] - a[1], b[0] - a[0]) / RAD,
    width: Math.hypot(b[0] - a[0], b[1] - a[1]),
  }
}

const inWall = (wall: number, spot: DoorSpot & { width: number }): DoorSpot => ({
  x: tidy(spot.x),
  y: tidy(spot.y),
  rotation: tidy(((spot.rotation % 180) + 180) % 180),
  width: tidy(Math.max(0.3, spot.width - wall)),
})

/**
 * The place for a door near `p`: across the corridor or gap it is in, filling it from wall to wall, else on the
 * nearest wall. Null away from any wall. `wall` is the map's wall width.
 */
export function doorSpot(geo: WallGeometry, p: Point, wall: number, snap = true): DoorSpot | null {
  const gap = acrossGap(p, geo)
  if (gap) return inWall(wall, gap)
  const segments: Segment[] = []
  for (const chain of [...geo.rooms, ...geo.walls.flatMap((w) => w.chains)]) for (let i = 0; i + 1 < chain.length; i++) segments.push([chain[i], chain[i + 1]])
  const near = nearestWall(geo, p, 1)
  const wallDistance = near ? Math.hypot(near.x - p.x, near.y - p.y) : Infinity
  // Just outside the mouth of a corridor counts as in it.
  if (wallDistance > 0.12)
    for (const [dx, dy] of [
      [0, 0],
      [0.35, 0],
      [-0.35, 0],
      [0, 0.35],
      [0, -0.35],
    ]) {
      const q = { x: p.x + dx, y: p.y + dy }
      if ((dx || dy) && segments.some((s) => crosses(p, q, s))) continue
      const passage = acrossPassage(q, segments, snap)
      if (passage && Math.hypot(passage.x - p.x, passage.y - p.y) < Math.max(1, passage.width / 2 + 0.2)) return inWall(wall, passage)
    }
  if (!near) return null
  let { x, y } = near
  // Center doors in a cell along straight walls.
  if (snap && Math.abs(Math.sin(near.rotation * RAD)) < 0.05) x = Math.floor(x) + 0.5
  if (snap && Math.abs(Math.cos(near.rotation * RAD)) < 0.05) y = Math.floor(y) + 0.5
  return { x: tidy(x), y: tidy(y), rotation: tidy(near.rotation) }
}

/** Moves one end of a door; the other stays where it is. Width and rotation follow. */
export function moveDoorEnd(d: Point & { rotation: number; width: number }, side: -1 | 1, to: Point): Point & { rotation: number; width: number } {
  const c = Math.cos(d.rotation * RAD)
  const s = Math.sin(d.rotation * RAD)
  const fixed = { x: d.x - (side * c * d.width) / 2, y: d.y - (side * s * d.width) / 2 }
  let dx = to.x - fixed.x
  let dy = to.y - fixed.y
  let width = Math.hypot(dx, dy)
  if (width < 0.25) {
    const k = width || 1
    ;[dx, dy] = width ? [(dx / k) * 0.25, (dy / k) * 0.25] : [side * c * 0.25, side * s * 0.25]
    width = 0.25
  }
  const rotation = Math.atan2(dy * side, dx * side) / RAD
  return { x: tidy(fixed.x + dx / 2), y: tidy(fixed.y + dy / 2), width: tidy(width), rotation: tidy(rotation) }
}
