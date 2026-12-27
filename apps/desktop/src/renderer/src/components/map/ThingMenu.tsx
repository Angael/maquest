import {
  DoorClosed,
  DoorOpen,
  EyeOff,
  FlameKindling,
  Glasses,
  Grid2x2,
  Hammer,
  Lamp,
  Lightbulb,
  LightbulbOff,
  RefreshCw,
  Sparkles,
  Wrench,
  createLucideIcon,
} from 'lucide-react'
import type { MapObject, Point } from '@maquest/core/map'
import { RadialMenu, type RadialItem } from './RadialMenu'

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

const Candle = createLucideIcon('Candle', [
  ['path', { d: 'M12 2c1.8 2 2.6 3.2 2.6 4.5a2.6 2.6 0 0 1-5.2 0C9.4 5.2 10.2 4 12 2Z', key: 'flame' }],
  ['path', { d: 'M12 9v3', key: 'wick' }],
  ['rect', { x: 8, y: 12, width: 8, height: 10, rx: 1, key: 'wax' }],
])

type Door = Extract<MapObject, { kind: 'door' }>
type Light = Extract<MapObject, { kind: 'light' }>
/** Things on the map with switches around them. */
export type Thing = Door | Light
export const isThing = (o: MapObject | undefined): o is Thing => o?.kind === 'door' || o?.kind === 'light'

const LAMPS = [
  { label: 'Candle', icon: Candle, hint: 'A small, dim circle', set: { radius: 3, level: 60, color: '#ffb85c' } },
  { label: 'Torch', icon: FlameKindling, hint: 'What a new light starts as', set: { radius: 8, level: 100, color: '#ffd27a' } },
  { label: 'Lantern', icon: Lamp, hint: 'Reaches the furthest', set: { radius: 12, level: 100, color: '#ffe2a8' } },
  { label: 'Magic', icon: Sparkles, hint: 'Cold blue light', set: { radius: 8, level: 100, color: '#9ecbff' } },
]

/** The switches around a door or a lamp. Players get only what their characters could do to it. */
export function ThingMenu({
  thing,
  at,
  scale,
  playing,
  onChange,
  onEnter,
}: {
  thing: Thing
  at: Point
  scale: number
  playing: boolean
  onChange: (patch: Partial<Door> | Partial<Light>) => void
  onEnter: () => void
}) {
  if (thing.kind === 'light') {
    const lit: RadialItem = {
      label: thing.off ? 'Light up' : 'Put out',
      icon: thing.off ? Lightbulb : LightbulbOff,
      shortcut: 'O',
      onClick: () => onChange({ off: thing.off ? undefined : true }),
    }
    const kinds = LAMPS.map(({ label, icon, hint, set }): RadialItem => ({
      label,
      icon,
      hint,
      on: thing.radius === set.radius && thing.level === set.level && thing.color === set.color,
      onClick: () => onChange(set),
    }))
    return <RadialMenu label="Light" at={at} reach={48} left={playing ? [] : [lit]} right={playing ? [lit] : kinds} onEnter={onEnter} />
  }
  // Room for the widest swing, open or not, so opening the door moves nothing.
  const reach = Math.max(64, Math.min(140, thing.width * scale) + 24, (thing.width * scale) / 2 + 24)
  const swing: RadialItem = {
    label: thing.open ? 'Close' : 'Open',
    icon: thing.open ? DoorClosed : DoorOpen,
    shortcut: 'O',
    onClick: () => onChange({ open: !thing.open }),
  }
  if (playing) {
    const force: RadialItem = {
      label: thing.broken ? 'Repair' : 'Break',
      icon: thing.broken ? Wrench : Hammer,
      onClick: () => onChange({ broken: thing.broken ? undefined : true }),
    }
    return <RadialMenu label="Door" at={at} reach={reach} left={thing.variant === 'window' || thing.broken ? [] : [swing]} right={[force]} onEnter={onEnter} />
  }
  const variant = (label: string, value: Door['variant'], icon: RadialItem['icon'], hint?: string): RadialItem => ({
    label,
    icon,
    hint,
    on: thing.variant === value,
    onClick: () => onChange({ variant: value }),
  })
  return (
    <RadialMenu
      label="Door"
      at={at}
      reach={reach}
      onEnter={onEnter}
      left={[
        swing,
        {
          label: 'See-through',
          icon: Glasses,
          hint: 'Glass or bars: sight and light pass while it is closed',
          on: !!thing.transparent,
          onClick: () => onChange({ transparent: thing.transparent ? undefined : true }),
        },
        { label: 'Broken', icon: Cracked, on: !!thing.broken, onClick: () => onChange({ broken: thing.broken ? undefined : true }) },
        { label: 'Flip', icon: RefreshCw, hint: 'Open to the other side', onClick: () => onChange({ rotation: (thing.rotation + 180) % 360 }) },
      ]}
      right={[
        variant('Single', 'door', OneLeaf),
        variant('Double', 'double', TwoLeaves),
        variant('Window', 'window', Grid2x2),
        variant('Secret', 'secret', EyeOff, 'Players see a wall until it opens'),
      ]}
    />
  )
}
