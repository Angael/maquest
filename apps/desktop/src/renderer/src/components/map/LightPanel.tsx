import type { CSSProperties, ReactNode } from 'react'
import { Popover as BasePopover } from '@base-ui/react/popover'
import { ChevronDown, CloudFog, Eye, Lightbulb, Moon, MoonStar, RotateCcw, Sun, SunDim, Sunset, type LucideIcon } from 'lucide-react'
import { formatDistance, type MapDoc } from '@maquest/core/map'
import { Button, IconButton, Switch, cn, floating, popupSurface } from '../ui'
import { useDraft } from './fields'

type Props = { doc: MapDoc; commit: (d: MapDoc) => void; preview: (d: MapDoc) => void }

const TIMES: { upTo: number; name: string; icon: LucideIcon }[] = [
  { upTo: 4, name: 'Pitch dark', icon: Moon },
  { upTo: 24, name: 'Night', icon: MoonStar },
  { upTo: 54, name: 'Dusk', icon: Sunset },
  { upTo: 84, name: 'Overcast', icon: SunDim },
  { upTo: 100, name: 'Daylight', icon: Sun },
]
const timeOf = (level: number) => TIMES.find((t) => level <= t.upTo)!

/** Everything about light and what players can see, behind one button that unfolds into a panel. */
export function LightPanel({ doc, commit, preview }: Props) {
  const { light, fog } = doc
  const now = timeOf(light.enabled ? light.ambient : 100)
  const Icon = now.icon
  return (
    <BasePopover.Root>
      <BasePopover.Trigger
        className={cn(
          floating,
          'flex h-10 items-center gap-2 px-3 text-sm font-medium text-fg outline-none transition-colors duration-100 hover:bg-raised focus-visible:ring-2 focus-visible:ring-accent/70',
        )}
        aria-label="Light and sight"
      >
        <Icon size={18} aria-hidden className="text-accent-text" />
        Light
        <span className="font-normal text-fg-subtle">{light.enabled ? now.name : 'Off'}</span>
      </BasePopover.Trigger>
      <BasePopover.Portal>
        {/* The panel's bottom edge lies on the button's, so the button seems to grow into it. */}
        <BasePopover.Positioner side="top" align="start" sideOffset={({ anchor }) => -anchor.height} collisionPadding={8} className="z-[60]">
          <BasePopover.Popup className={cn(popupSurface, 'unfold-motion w-84 rounded-xl p-0')} data-map-light>
            <header className="flex h-11 items-center gap-2 pr-2 pl-4">
              <BasePopover.Title className="flex-1 text-sm font-medium text-fg">Light and sight</BasePopover.Title>
              <BasePopover.Close render={<IconButton icon={ChevronDown} label="Close" size="sm" />} />
            </header>
            <div className="space-y-4 px-4 pb-4">
              <Sky
                level={light.ambient}
                on={light.enabled}
                onPreview={(ambient) => preview({ ...doc, light: { enabled: true, ambient } })}
                onChange={(ambient) => commit({ ...doc, light: { enabled: true, ambient } })}
              />
              <Setting
                icon={Lightbulb}
                title="Simulate light"
                text={light.enabled ? 'Lamps shine, walls cast shadows' : 'The whole map is evenly lit'}
                control={<Switch label="Simulate light" checked={light.enabled} onChange={(enabled) => commit({ ...doc, light: { ...light, enabled } })} />}
              />
              <Setting
                icon={CloudFog}
                title="Fog of war"
                text={fog.enabled ? 'Players see what their characters have seen' : 'Players see the whole map'}
                control={<Switch label="Fog of war" checked={fog.enabled} onChange={(enabled) => commit({ ...doc, fog: { ...fog, enabled } })} />}
              >
                {fog.enabled && fog.explored.length > 0 && (
                  <Button size="sm" variant="subtle" onClick={() => commit({ ...doc, fog: { ...fog, explored: [] } })}>
                    <RotateCcw size={12} aria-hidden />
                    Cover the map again
                  </Button>
                )}
              </Setting>
              <Setting icon={Eye} title="How far characters see">
                <Reach
                  label="In light"
                  cells={doc.sight.range}
                  max={MAX_RANGE}
                  doc={doc}
                  onPreview={(range) => preview({ ...doc, sight: { ...doc.sight, range } })}
                  onChange={(range) => commit({ ...doc, sight: { ...doc.sight, range } })}
                />
                <Reach
                  label="In the dark"
                  cells={doc.sight.dark}
                  max={MAX_DARK}
                  doc={doc}
                  onPreview={(dark) => preview({ ...doc, sight: { ...doc.sight, dark: dark ?? 0 } })}
                  onChange={(dark) => commit({ ...doc, sight: { ...doc.sight, dark: dark ?? 0 } })}
                />
              </Setting>
            </div>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  )
}

/** Cells on the sliders. Past the end of the light one there is no limit. */
const MAX_RANGE = 40
const MAX_DARK = 24

const fade = (level: number, from: number, to: number) => Math.min(1, Math.max(0, (level - from) / (to - from)))

/** The ambient level as a sky to drag the sun across: dark on the left, broad day on the right. */
function Sky({ level, on, onPreview, onChange }: { level: number; on: boolean; onPreview: (v: number) => void; onChange: (v: number) => void }) {
  const { shown, input } = useDraft(level, onChange, onPreview)
  const time = timeOf(shown)
  const k = shown / 100
  return (
    <div
      className={cn(
        'sky relative h-24 overflow-hidden rounded-lg shadow-[inset_0_0_0_1px_var(--color-line)] transition-opacity duration-150 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent',
        !on && 'opacity-45',
      )}
    >
      <div className="sky-stars absolute inset-0" style={{ opacity: 1 - fade(shown, 10, 45) }} />
      <div className="sky-dusk absolute inset-0" style={{ opacity: fade(shown, 8, 40) }} />
      <div className="sky-day absolute inset-0" style={{ opacity: fade(shown, 42, 88) }} />
      <div
        className="sky-orb pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full"
        // Rises from the left edge to its highest point at full day.
        style={{ left: `calc(20px + (100% - 40px) * ${k})`, top: `${72 - 44 * Math.sin((k * Math.PI) / 2)}%`, '--sun': fade(shown, 15, 55) } as CSSProperties}
      />
      <div className="pointer-events-none absolute inset-x-3 bottom-2 flex items-baseline justify-between text-sm font-medium text-white [text-shadow:0_1px_3px_rgb(0_0_0/0.65)]">
        {time.name}
        <span className="tabular">{Math.round(shown)}%</span>
      </div>
      <input
        type="range"
        min={0}
        max={100}
        step={5}
        value={shown}
        aria-label="Ambient light"
        aria-valuetext={`${time.name}, ${Math.round(shown)}%`}
        className="absolute inset-x-2 inset-y-0 h-full cursor-ew-resize opacity-0"
        {...input}
      />
    </div>
  )
}

function Setting({
  icon: Icon,
  title,
  text,
  control,
  children,
}: {
  icon: LucideIcon
  title: string
  text?: string
  control?: ReactNode
  children?: ReactNode
}) {
  return (
    <section className="flex gap-3">
      <Icon size={18} aria-hidden className="mt-0.5 shrink-0 text-fg-subtle" />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-medium text-fg">{title}</h3>
            {text && <p className="text-xs text-pretty text-fg-subtle">{text}</p>}
          </div>
          {control}
        </div>
        {children}
      </div>
    </section>
  )
}

/** A distance slider in cells, read in the map's unit. `undefined` cells = no limit, one step past `max`. */
function Reach({
  label,
  cells,
  max,
  doc,
  onPreview,
  onChange,
}: {
  label: string
  cells: number | undefined
  max: number
  doc: MapDoc
  onPreview: (cells: number | undefined) => void
  onChange: (cells: number | undefined) => void
}) {
  const endless = max === MAX_RANGE
  const min = endless ? 1 : 0
  const cellsOf = (v: number) => (endless && v > max ? undefined : v)
  const { shown, input } = useDraft(
    cells ?? max + 1,
    (v) => onChange(cellsOf(v)),
    (v) => onPreview(cellsOf(v)),
  )
  const now = cellsOf(shown)
  const text = now === undefined ? 'No limit' : now === 0 ? 'Nothing' : `${formatDistance(now, doc.grid)} · ${Math.round(now * 10) / 10} cells`
  return (
    <label className="block space-y-1">
      <span className="flex justify-between gap-2 text-xs text-fg-muted">
        {label}
        <span className="tabular text-fg">{text}</span>
      </span>
      <input
        type="range"
        min={min}
        max={endless ? max + 1 : max}
        step={1}
        value={shown}
        aria-label={label}
        aria-valuetext={text}
        className="block w-full accent-accent"
        {...input}
      />
    </label>
  )
}
