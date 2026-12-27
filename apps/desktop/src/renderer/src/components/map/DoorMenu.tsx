import { DoorClosed, DoorOpen, EyeOff, Glasses, Grid2x2, RefreshCw, createLucideIcon, type LucideIcon } from 'lucide-react'
import type { MapObject, Point } from '@maquest/core/map'
import { IconButton, cn, floating } from '../ui'

const OneLeaf = createLucideIcon('OneLeaf', [
  ['rect', { x: 6, y: 3, width: 12, height: 18, rx: 1, key: 'leaf' }],
  ['path', { d: 'M14 12h.01', key: 'knob' }],
])
const TwoLeaves = createLucideIcon('TwoLeaves', [
  ['rect', { x: 2, y: 3, width: 20, height: 18, rx: 1, key: 'leaves' }],
  ['path', { d: 'M12 3v18M8.5 12h.01M15.5 12h.01', key: 'split' }],
])
const Cracked = createLucideIcon('Cracked', [
  ['rect', { x: 5, y: 3, width: 14, height: 18, rx: 1, key: 'leaf' }],
  ['path', { d: 'm13 3-3 6 4 4-3 8', key: 'crack' }],
])

type Door = Extract<MapObject, { kind: 'door' }>
type Choice = { label: string; icon: LucideIcon; on?: boolean; shortcut?: string; patch: Partial<Door> }

/** Pixels between the centers of neighboring buttons, and from the door to them. */
const GAP = 38
const REACH = 54

/** Buttons around the selected door: what it does on one side, what kind it is on the other. */
export function DoorMenu({
  door,
  at,
  scale,
  onChange,
  onEnter,
}: {
  door: Door
  at: Point
  scale: number
  onChange: (patch: Partial<Door>) => void
  onEnter: () => void
}) {
  const state: Choice[] = [
    { label: door.open ? 'Close' : 'Open', icon: door.open ? DoorOpen : DoorClosed, on: door.open, shortcut: 'O', patch: { open: !door.open } },
    { label: 'See-through: glass or bars', icon: Glasses, on: !!door.transparent, patch: { transparent: door.transparent ? undefined : true } },
    { label: 'Broken', icon: Cracked, on: !!door.broken, patch: { broken: door.broken ? undefined : true } },
    { label: 'Turn to the other side', icon: RefreshCw, patch: { rotation: (door.rotation + 180) % 360 } },
  ]
  const kinds: Choice[] = [
    { label: 'Single door', icon: OneLeaf, on: door.variant === 'door', patch: { variant: 'door' } },
    { label: 'Double door', icon: TwoLeaves, on: door.variant === 'double', patch: { variant: 'double' } },
    { label: 'Window', icon: Grid2x2, on: door.variant === 'window', patch: { variant: 'window' } },
    { label: 'Secret door: players see a wall', icon: EyeOff, on: door.variant === 'secret', patch: { variant: 'secret' } },
  ]
  // The ring clears an open leaf; the arcs sit off the two ends, which stay free to drag.
  const leaf = door.variant === 'double' ? door.width / 2 : door.width
  const reach = Math.max(REACH, (door.open && !door.broken && door.variant !== 'window' ? leaf * scale : 0) + 26)
  // The state side always faces up (or left), however the door was turned.
  const turn = ((((door.rotation % 180) + 180) % 180) * Math.PI) / 180
  const place = (i: number, count: number, side: -1 | 1) => {
    const angle = turn + (side * Math.PI) / 2 + (side * -1 * (i - (count - 1) / 2) * GAP) / reach
    return { left: at.x + Math.cos(angle) * reach, top: at.y + Math.sin(angle) * reach }
  }
  const button = (c: Choice, spot: { left: number; top: number }) => (
    <div key={c.label} className={cn(floating, 'pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 rounded-full')} style={spot}>
      <IconButton
        icon={c.icon}
        label={c.label}
        shortcut={c.shortcut}
        active={c.on}
        tooltipSide="top"
        size="lg"
        className={cn('rounded-full [&>span]:right-1.5 [&>span]:bottom-0.5', c.on && 'bg-accent-soft text-accent-text')}
        onClick={() => onChange(c.patch)}
      />
    </div>
  )
  return (
    <div
      role="toolbar"
      aria-label="Door"
      data-door-menu
      className="pointer-events-none absolute inset-0"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      onPointerEnter={onEnter}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {state.map((c, i) => button(c, place(i, state.length, -1)))}
      {kinds.map((c, i) => button(c, place(i, kinds.length, 1)))}
    </div>
  )
}
