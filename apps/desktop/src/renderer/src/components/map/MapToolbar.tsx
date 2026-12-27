import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  Circle,
  CloudFog,
  DoorOpen,
  Hand,
  Image as ImageIcon,
  Lasso,
  LampCeiling,
  Lightbulb,
  MousePointer2,
  Stamp,
  Pencil,
  Pickaxe,
  BrushCleaning,
  Paintbrush,
  Pentagon,
  PersonStanding,
  RotateCcw,
  Ruler,
  Skull,
  Spline,
  Square,
  Sun,
  SunDim,
  Type,
  UserRound,
  BrickWall,
  Eraser,
  Eye,
  EyeOff,
  createLucideIcon,
  type LucideIcon,
} from 'lucide-react'
import { TEXTURES, texturePattern, textureId, isBuiltinTexture, type MapDoc } from '@maquest/core/map'
import { useQuery } from '@tanstack/react-query'
import { api, mediaUrl, isVideo } from '../../lib/api'
import { Button, IconButton, Segmented, Select, Popover, Tooltip, cn, floating } from '../ui'
import { useMapUI, type MapTool, type Snap, type SnapTool, type TokenKind } from './mapStore'
import { toReact } from './svgReact'
import { TOKEN_PRESETS, ownsKey, patchObject } from './edit'
import { LevelSlider } from './fields'

/** A thick wall run with its corner points: lines of wall, as opposed to the bricks of a solid block. */
const WallLine = createLucideIcon('WallLine', [
  ['path', { d: 'M4.5 19V8.5h9L19.5 16', strokeWidth: 3.2, key: 'run' }],
  ['circle', { cx: 4.5, cy: 19, r: 1.6, fill: 'currentColor', key: 'a' }],
  ['circle', { cx: 19.5, cy: 16, r: 1.6, fill: 'currentColor', key: 'b' }],
])

type ToolButton = { id: MapTool; label: string; icon: LucideIcon; key: string }

/** The tool groups of the left rail, top to bottom. `gm` groups only show while editing as the GM. */
export const TOOL_GROUPS: { id: string; label: string; gm?: boolean; tools: ToolButton[] }[] = [
  {
    id: 'cursor',
    label: 'Pointer',
    tools: [
      { id: 'select', label: 'Select and move', icon: MousePointer2, key: 'V' },
      { id: 'pan', label: 'Pan (or hold Space)', icon: Hand, key: 'H' },
      { id: 'eraser', label: 'Delete things', icon: Eraser, key: 'E' },
      { id: 'note', label: 'Sketch a note', icon: Pencil, key: 'P' },
    ],
  },
  {
    id: 'build',
    label: 'Build',
    gm: true,
    tools: [
      { id: 'room', label: 'Carve space', icon: Pickaxe, key: 'R' },
      { id: 'solid', label: 'Build solid walls', icon: BrickWall, key: 'W' },
      { id: 'wall', label: 'Wall line', icon: WallLine, key: 'F' },
      { id: 'door', label: 'Door', icon: DoorOpen, key: 'D' },
      { id: 'light', label: 'Light', icon: Lightbulb, key: 'L' },
    ],
  },
  {
    id: 'paint',
    label: 'Paint',
    gm: true,
    tools: [
      { id: 'brush', label: 'Paint terrain', icon: Paintbrush, key: 'B' },
      { id: 'wipe', label: 'Erase terrain', icon: BrushCleaning, key: 'A' },
      { id: 'image', label: 'Image', icon: ImageIcon, key: 'I' },
      { id: 'label', label: 'Label', icon: Type, key: 'T' },
    ],
  },
  { id: 'measure', label: 'Measure', tools: [{ id: 'ruler', label: 'Ruler', icon: Ruler, key: 'M' }] },
]

export const TOOLS = TOOL_GROUPS.flatMap((g) => g.tools)

/** Tools players may use while the map is shown to them. */
const PLAY_TOOLS = new Set<MapTool>(['select', 'pan', 'ruler', 'token'])

export const TOKEN_BUTTONS: { kind: TokenKind; label: string; icon: LucideIcon; key: string }[] = [
  { kind: 'player', label: 'Player character: reveals the fog', icon: UserRound, key: 'K' },
  { kind: 'enemy', label: 'Enemy', icon: Skull, key: 'X' },
  { kind: 'npc', label: 'NPC', icon: PersonStanding, key: 'N' },
]

/** Single-letter tool shortcuts while the map view has focus (not while typing). */
export function useToolKeys(active: boolean) {
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return
      if (ownsKey(e)) return
      const key = e.key.toLowerCase()
      const { viewMode, setTool, set } = useMapUI.getState()
      const tool = TOOLS.find((t) => t.key.toLowerCase() === key)
      const token = TOKEN_BUTTONS.find((t) => t.key.toLowerCase() === key)
      if (tool && (viewMode === 'gm' || PLAY_TOOLS.has(tool.id))) {
        e.preventDefault()
        setTool(tool.id)
      } else if (token) {
        e.preventDefault()
        set({ tool: 'token', tokenKind: token.kind })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active])
}

/** The left rail: tool groups as separate floating strips; the active tool's options open beside its button. */
export function ToolRail({ ink }: { ink: boolean }) {
  const tool = useMapUI((s) => s.tool)
  const viewMode = useMapUI((s) => s.viewMode)
  const setTool = useMapUI((s) => s.setTool)
  const rail = useRef<HTMLDivElement>(null)
  const groups = TOOL_GROUPS.filter((g) => viewMode === 'gm' || !g.gm)
  return (
    <div ref={rail} className="relative flex w-fit flex-col gap-2" data-map-rail>
      {groups.map((g) => {
        const tools = g.tools.filter((t) => viewMode === 'gm' || PLAY_TOOLS.has(t.id))
        return (
          <div
            key={g.id}
            role="toolbar"
            aria-label={g.label}
            aria-orientation="vertical"
            className={cn(floating, 'pointer-events-auto grid w-fit grid-cols-2 gap-1 p-1')}
          >
            {tools.map((t) => (
              <IconButton
                key={t.id}
                data-tool={t.id}
                className={cn('size-9 [&_svg]:size-5', tool === t.id && 'bg-accent-soft text-accent-text')}
                icon={t.icon}
                label={t.label}
                shortcut={t.key}
                // The options open on the right; a tooltip there would cover them.
                tooltipSide="top"
                active={tool === t.id}
                onClick={() => setTool(t.id)}
              />
            ))}
          </div>
        )
      })}
      <Flyout key={`${tool}-${viewMode}`} tool={tool} ink={ink} rail={rail} />
    </div>
  )
}

/** Options of a tool: a small vertical panel level with its button, moved up when it would run off the bottom. */
function Flyout({ tool, ink, rail }: { tool: MapTool; ink: boolean; rail: { current: HTMLDivElement | null } }) {
  const panel = useRef<HTMLDivElement>(null)
  const body = toolOptions(tool, ink)
  useLayoutEffect(() => {
    const el = panel.current
    const button = rail.current?.querySelector(`[data-tool="${tool}"]`)
    if (!el || !button || !rail.current) return
    const place = () => {
      const from = rail.current!.getBoundingClientRect().top
      // Keep clear of the docks along the bottom.
      const lowest = window.innerHeight - 64 - el.offsetHeight - from
      el.style.top = `${Math.max(0, Math.min(button.getBoundingClientRect().top - from - 4, lowest))}px`
    }
    place()
    const watch = new ResizeObserver(place)
    watch.observe(el)
    window.addEventListener('resize', place)
    return () => {
      watch.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [tool, rail])
  if (!body) return null
  const button = TOOLS.find((t) => t.id === tool)
  return (
    <div
      ref={panel}
      data-map-tool-options
      role="group"
      aria-label="Tool options"
      className={cn(floating, 'pointer-events-auto absolute left-full z-10 ml-2 flex w-52 flex-col gap-3 p-3')}
    >
      {button && <h2 className="text-sm font-medium text-fg">{button.label}</h2>}
      {body}
    </div>
  )
}

const Hint = ({ children }: { children: ReactNode }) => <p className="text-xs leading-5 text-pretty text-fg-subtle">{children}</p>

const SHAPES = [
  { value: 'rect' as const, label: 'Rectangle', icon: Square },
  { value: 'ellipse' as const, label: 'Ellipse', icon: Circle },
  { value: 'polygon' as const, label: 'Polygon', icon: Pentagon },
  { value: 'freehand' as const, label: 'Freehand', icon: Lasso },
]

function OptionRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-xs font-medium text-fg-subtle">{label}</span>
      <div className="flex min-w-0 items-center gap-2">{children}</div>
    </div>
  )
}

/** One choice per line, icon and name: a vertical radio list. */
function ChoiceList<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T
  options: readonly { value: T; label: string; icon: LucideIcon }[]
  onChange: (v: T) => void
}) {
  return (
    <div role="group" aria-label={label} className="-mx-1 flex flex-col gap-0.5">
      {options.map(({ value: option, label: name, icon: Icon }) => {
        const on = option === value
        return (
          <button
            key={option}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(option)}
            className={cn(
              'flex h-8 items-center gap-2.5 rounded-md px-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent/70',
              on ? 'bg-accent-soft text-accent-text' : 'text-fg-muted hover:bg-hover hover:text-fg',
            )}
          >
            <Icon size={16} aria-hidden />
            {name}
          </button>
        )
      })}
    </div>
  )
}

function SnapRow({ tool }: { tool: SnapTool }) {
  const snap = useMapUI((s) => s.snaps[tool])
  const setSnap = useMapUI((s) => s.setSnap)
  return (
    <OptionRow label="Snap">
      <Segmented<Snap>
        label="Snap to grid (Ctrl while dragging flips it)"
        className="flex-1"
        value={snap}
        onChange={(v) => setSnap(tool, v)}
        options={[
          { value: 1, label: 'Cells', showLabel: true },
          { value: 0.5, label: '½', showLabel: true },
          { value: 0, label: 'Free', showLabel: true },
        ]}
      />
    </OptionRow>
  )
}

function toolOptions(tool: MapTool, ink: boolean): ReactNode {
  switch (tool) {
    case 'solid':
    case 'room':
      return <RoomOptions />
    case 'note':
      return <StrokeOptions />
    case 'brush':
    case 'wipe':
      return <TerrainOptions ink={ink} erase={tool === 'wipe'} />
    case 'wall':
      return (
        <>
          <Hint>Click from corner to corner. Enter or a double-click ends the line, clicking the first point closes it.</Hint>
          <SnapRow tool="wall" />
        </>
      )
    case 'door':
      return (
        <>
          <Hint>Click a wall, or inside a corridor or gap to fill it from side to side.</Hint>
          <SnapRow tool="door" />
        </>
      )
    case 'light':
      return <LightOptions />
    case 'label':
      return <SnapRow tool="label" />
    case 'image':
      return (
        <>
          <ImagePicker />
          <SnapRow tool="image" />
        </>
      )
    case 'eraser':
      return <Hint>Click or drag over doors, lines, lights and tokens. Start on painted terrain to delete that too.</Hint>
    case 'ruler':
      return <RulerOptions />
    default:
      return null
  }
}

function LightOptions() {
  const kind = useMapUI((s) => s.lightKind)
  const set = useMapUI((s) => s.set)
  return (
    <>
      <ChoiceList
        label="Light kind"
        value={kind}
        onChange={(lightKind) => set({ lightKind })}
        options={[
          { value: 'source', label: 'Light source', icon: Lightbulb },
          { value: 'zone', label: 'Light zone', icon: LampCeiling },
        ]}
      />
      <Hint>
        {kind === 'source' ? 'Click to place a lamp or torch. Its light bounces around corners.' : 'Click a room to set its light level, or drag a rectangle.'}
      </Hint>
      <SnapRow tool="light" />
    </>
  )
}

function RoomOptions() {
  const shape = useMapUI((s) => s.shape)
  const cutter = useMapUI((s) => s.cutter)
  const set = useMapUI((s) => s.set)
  return (
    <>
      <ChoiceList label="Shape" value={shape} onChange={(v) => set({ shape: v })} options={SHAPES} />
      <SnapRow tool="room" />
      <div className="flex flex-col gap-1.5">
        <Button size="md" variant={cutter ? 'primary' : 'subtle'} aria-pressed={cutter} onClick={() => set({ cutter: !cutter })}>
          <Stamp size={16} aria-hidden />
          Stencil
        </Button>
        <Hint>{cutter ? 'Draw, then move, resize and turn it before applying.' : 'Shift keeps it square, Alt draws from the center.'}</Hint>
      </div>
    </>
  )
}

function TextureSample({ texture, ink }: { texture: string; ink: boolean }) {
  const prefix = useId()
  if (!isBuiltinTexture(texture)) return <img loading="lazy" src={mediaUrl(texture)} alt="" className="size-full object-cover" />
  const pattern = texturePattern({ texture }, mediaUrl, prefix, ink)
  return (
    <svg aria-hidden className="size-full" viewBox="0 0 3 2" preserveAspectRatio="xMidYMid slice">
      <defs>{pattern && toReact(pattern)}</defs>
      <rect width={3} height={2} fill={`url(#${textureId({ texture }, prefix)})`} />
    </svg>
  )
}

function TerrainPicker({ ink }: { ink: boolean }) {
  const texture = useMapUI((s) => s.fill.texture)
  const [open, setOpen] = useState(false)
  const { data: media = [] } = useQuery({ queryKey: ['media'], queryFn: () => api.listMedia() })
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="start"
      trigger={
        <Button variant="subtle" aria-label="Paint texture" className="max-w-36">
          {texture && (
            <span className="h-5 w-8 shrink-0 overflow-hidden rounded">
              <TextureSample texture={texture} ink={ink} />
            </span>
          )}
          <span className="truncate capitalize">{texture?.replace(/^media\//, '') ?? 'Plain color'}</span>
        </Button>
      }
    >
      <div className="grid w-80 max-h-80 grid-cols-4 overflow-y-auto p-2 gap-1">
        {[...TEXTURES, ...media.filter((m) => !isVideo(m))].map((t) => (
          <button
            type="button"
            key={t}
            aria-pressed={t === texture}
            title={t}
            onClick={() => {
              useMapUI.getState().set({ fill: { texture: t } })
              setOpen(false)
            }}
            className={cn('min-w-0 p-1 rounded-md hover:bg-hover focus-visible:outline-accent', t === texture && 'bg-accent-soft text-accent-text')}
          >
            <span className="block h-10 overflow-hidden rounded">
              <TextureSample texture={t} ink={ink} />
            </span>
            <span className="block mt-1 text-xs truncate capitalize">{t.replace(/^media\//, '')}</span>
          </button>
        ))}
      </div>
    </Popover>
  )
}

function TerrainOptions({ erase, ink }: { erase: boolean; ink: boolean }) {
  const { fill, brushWidth, set } = useMapUI(useShallow((s) => ({ fill: s.fill, brushWidth: s.brushWidth, set: s.set })))
  return (
    <>
      {!erase && (
        <OptionRow label="Terrain">
          <ColorInput label="Paint color" value={fill.color ?? '#6b8f4e'} onChange={(color) => set({ fill: { color } })} />
          <TerrainPicker ink={ink} />
        </OptionRow>
      )}
      <OptionRow label="Size">
        <input
          type="range"
          min={0.2}
          max={6}
          step={0.1}
          value={brushWidth}
          aria-label="Brush size"
          className="min-w-0 flex-1 accent-accent"
          onChange={(e) => set({ brushWidth: Number(e.target.value) })}
        />
        <span className="tabular text-xs">{brushWidth.toFixed(1)}</span>
      </OptionRow>
      <Hint>Shift-click paints a straight line from the last spot.</Hint>
    </>
  )
}

function StrokeOptions() {
  const stroke = useMapUI((s) => s.stroke)
  const set = useMapUI((s) => s.set)
  return (
    <>
      <OptionRow label="Stroke">
        <ColorInput label="Stroke color" value={stroke.color} onChange={(color) => set({ stroke: { ...stroke, color } })} />
      </OptionRow>
      <OptionRow label="Width">
        <input
          type="range"
          min={0.05}
          max={4}
          step={0.05}
          value={stroke.width}
          onChange={(e) => set({ stroke: { ...stroke, width: Number(e.target.value) } })}
          className="min-w-0 flex-1 accent-accent"
          aria-label="Stroke width"
        />
        <span className="tabular w-8 text-xs text-fg-muted">{stroke.width.toFixed(2)}</span>
      </OptionRow>
    </>
  )
}

function RulerOptions() {
  const ruler = useMapUI((s) => s.ruler)
  const set = useMapUI((s) => s.set)
  return (
    <ChoiceList
      label="Ruler"
      value={ruler}
      onChange={(v) => set({ ruler: v })}
      options={[
        { value: 'cells', label: 'Cells walked', icon: Spline },
        { value: 'line', label: 'Straight line', icon: Ruler },
      ]}
    />
  )
}

export function ColorInput({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <input
      type="color"
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-6 w-7 shrink-0 cursor-pointer rounded border-0 bg-transparent p-0 [&::-webkit-color-swatch]:rounded-[4px] [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0.5"
    />
  )
}

/** Texture choice: none, a built-in texture, or a project image (tiles). */
export function TextureSelect({
  value,
  onChange,
  label,
  className,
  none = 'Plain color',
}: {
  value?: string
  onChange: (v: string | undefined) => void
  label: string
  className?: string
  /** Name of the no-texture choice. */
  none?: string
}) {
  const { data: media = [] } = useQuery({ queryKey: ['media'], queryFn: () => api.listMedia() })
  const images = media.filter((m) => !isVideo(m))
  return (
    <Select aria-label={label} value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)} className={cn('w-28', className)}>
      <option value="">{none}</option>
      <optgroup label="Textures">
        {TEXTURES.map((t) => (
          <option key={t} value={t}>
            {t[0].toUpperCase() + t.slice(1)}
          </option>
        ))}
      </optgroup>
      {images.length > 0 && (
        <optgroup label="Project images">
          {images.map((m) => (
            <option key={m} value={m}>
              {m.replace(/^media\//, '')}
            </option>
          ))}
        </optgroup>
      )}
    </Select>
  )
}

function ImagePicker() {
  const image = useMapUI((s) => s.image)
  const set = useMapUI((s) => s.set)
  const { data: media = [] } = useQuery({ queryKey: ['media'], queryFn: () => api.listMedia() })
  const images = media.filter((m) => !isVideo(m))
  return (
    <div className="flex flex-col gap-1.5">
      <Popover
        side="right"
        align="start"
        trigger={
          <button
            type="button"
            className="flex h-7 items-center gap-2 rounded-md px-2 text-xs text-fg-muted shadow-[inset_0_0_0_1px_var(--color-line)] hover:bg-hover"
          >
            {image ? <img src={mediaUrl(image)} alt="" className="size-5 rounded object-cover" /> : <ImageIcon size={14} aria-hidden />}
            {image ? image.replace(/^media\//, '') : 'Choose an image…'}
          </button>
        }
      >
        <div className="grid max-h-80 w-72 grid-cols-3 gap-1 overflow-y-auto p-2">
          {images.length === 0 && <div className="col-span-3 p-2 text-xs text-fg-subtle">No images yet. Drop image files onto the map to import them.</div>}
          {images.map((m) => (
            <button
              key={m}
              type="button"
              title={m}
              onClick={() => set({ image: m })}
              className={cn(
                'aspect-square overflow-hidden rounded-md bg-surface outline-none focus-visible:ring-2 focus-visible:ring-accent',
                image === m && 'ring-2 ring-accent',
              )}
            >
              <img src={mediaUrl(m)} alt={m} className="size-full object-cover" loading="lazy" />
            </button>
          ))}
        </div>
      </Popover>
      <span className="text-xs text-fg-subtle">Click the map to place it, or drop files on it.</span>
    </div>
  )
}

// ---------- floating docks: tokens, light ----------

type DockProps = { doc: MapDoc; commit: (d: MapDoc) => void }

/** Bottom dock: place player characters, enemies and NPCs, and pick tokens on the map. */
export function TokenDock({ doc, commit }: DockProps) {
  const s = useMapUI(useShallow((x) => ({ tool: x.tool, kind: x.tokenKind, selected: x.selected, viewMode: x.viewMode })))
  const set = useMapUI((x) => x.set)
  const select = useMapUI((x) => x.select)
  // While the players watch, only their own tokens are listed.
  const tokens = doc.tokens.filter((t) => s.viewMode === 'gm' || t.player).toSorted((a, b) => Number(b.player) - Number(a.player))
  return (
    <div
      className={cn(floating, 'flex h-10 max-w-[min(56rem,calc(100vw-2rem))] min-w-0 items-center gap-1 px-1')}
      data-map-tokens
      role="toolbar"
      aria-label="Tokens"
    >
      {TOKEN_BUTTONS.map((b) => (
        <IconButton
          key={b.kind}
          icon={b.icon}
          label={`Place: ${b.label}`}
          shortcut={b.key}
          tooltipSide="top"
          active={s.tool === 'token' && s.kind === b.kind}
          onClick={() => set({ tool: 'token', tokenKind: b.kind })}
          className="relative"
        >
          <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full" style={{ background: TOKEN_PRESETS[b.kind].color }} />
        </IconButton>
      ))}
      {tokens.length > 0 && <div className="mx-1 h-5 w-px shrink-0 bg-line" />}
      <div className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
        {tokens.map((t) => {
          const on = s.selected.includes(t.id)
          return (
            <div
              key={t.id}
              className={cn(
                'group flex h-7 shrink-0 items-center rounded-full pr-0.5 pl-1 text-xs text-fg-muted shadow-[inset_0_0_0_1px_var(--color-line)] hover:bg-hover',
                on && 'bg-accent-soft text-fg shadow-[inset_0_0_0_1px_var(--color-accent)] hover:bg-accent-soft',
              )}
            >
              <button
                type="button"
                data-token-chip={t.id}
                onClick={(e) => select(e.shiftKey ? [...new Set([...s.selected, t.id])] : [t.id])}
                className="flex h-full max-w-36 items-center gap-1.5 rounded-full pr-1.5 outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
              >
                <span aria-hidden className="size-4 shrink-0 rounded-full shadow-[inset_0_0_0_1px_oklch(0_0_0/0.3)]" style={{ background: t.color }} />
                <span className={cn('truncate', t.hidden && 'text-fg-faint line-through')}>{t.name}</span>
              </button>
              {s.viewMode === 'gm' && (
                <Tooltip content={t.hidden ? `Show ${t.name} to players` : `Hide ${t.name} from players`} side="top">
                  <button
                    type="button"
                    aria-label={t.hidden ? `Show ${t.name} to players` : `Hide ${t.name} from players`}
                    onClick={() => commit(patchObject(doc, t.id, { hidden: t.hidden ? undefined : true }))}
                    className={cn(
                      'flex size-6 items-center justify-center rounded-full text-fg-subtle opacity-0 outline-none group-focus-within:opacity-100 group-hover:opacity-100 hover:text-fg focus-visible:ring-2 focus-visible:ring-accent/70',
                      t.hidden && 'opacity-100',
                    )}
                  >
                    {t.hidden ? <EyeOff size={12} aria-hidden /> : <Eye size={12} aria-hidden />}
                  </button>
                </Tooltip>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** The simulated light (on or off, how bright the scene is by itself) and the fog of war, floating over the map. */
export function SceneDock({ doc, commit, preview }: DockProps & { preview: (d: MapDoc) => void }) {
  const { fog, light } = doc
  const viewMode = useMapUI((s) => s.viewMode)
  const setFog = (p: Partial<MapDoc['fog']>) => commit({ ...doc, fog: { ...fog, ...p } })
  const withAmbient = (ambient: number): MapDoc => ({ ...doc, light: { ...light, ambient } })
  return (
    <div className={cn(floating, 'flex h-10 items-center gap-1 px-1')} role="toolbar" aria-label="Light and fog" data-map-scene>
      <IconButton
        icon={light.enabled ? Sun : SunDim}
        label={light.enabled ? 'Simulated light on' : 'Simulated light off: the whole map is evenly lit'}
        tooltipSide="top"
        active={light.enabled}
        onClick={() => commit({ ...doc, light: { ...light, enabled: !light.enabled } })}
      />
      {light.enabled && (
        <Tooltip content="Light where no lamp or zone reaches: 0% is pitch dark, 100% is daylight" side="top">
          <span className="flex">
            <LevelSlider
              label="Ambient light"
              className="w-40 pr-2"
              value={light.ambient}
              onPreview={(v) => preview(withAmbient(v))}
              onChange={(v) => commit(withAmbient(v))}
            />
          </span>
        </Tooltip>
      )}
      {viewMode === 'gm' && (
        <>
          <IconButton
            icon={CloudFog}
            label={fog.enabled ? 'Fog of war on: players reveal what their tokens see' : 'Fog of war off'}
            tooltipSide="top"
            active={fog.enabled}
            onClick={() => setFog({ enabled: !fog.enabled })}
          />
          {fog.enabled && fog.explored.length > 0 && (
            <IconButton
              icon={RotateCcw}
              label="Reset explored: players forget what they have seen"
              tooltipSide="top"
              onClick={() => setFog({ explored: [] })}
            />
          )}
        </>
      )}
    </div>
  )
}
