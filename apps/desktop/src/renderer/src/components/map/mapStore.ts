import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Fill, MapDoc } from '@maquest/core/map'

export type MapTool =
  | 'select'
  | 'pan'
  | 'room'
  | 'solid'
  | 'wall'
  | 'note'
  | 'wipe'
  | 'brush'
  | 'door'
  | 'image'
  | 'label'
  | 'light'
  | 'token'
  | 'ruler'
  | 'eraser'
export type ShapeKind = 'rect' | 'ellipse' | 'polygon' | 'freehand'
export type RulerMode = 'line' | 'cells'
/** gm: everything visible, fog see-through. player: what the players see. */
export type MapViewMode = 'gm' | 'player'
/** Snap step in cells (0 = off). */
export type Snap = 0 | 0.5 | 1
/** What the token buttons place: player characters reveal the fog; enemies and NPCs only show where players see. */
export type TokenKind = 'player' | 'enemy' | 'npc'

/** Tools that place or draw things, each with its own snapping. */
export type SnapTool = 'room' | 'wall' | 'door' | 'light' | 'token' | 'area' | 'path' | 'label' | 'image'

/**
 * Structure snaps to the grid (rooms, walls, doors, tokens); paint and decoration go where the mouse is. Ctrl while
 * dragging flips it.
 */
export const SNAP_DEFAULTS: Record<SnapTool, Snap> = {
  room: 1,
  wall: 1,
  door: 1,
  token: 1,
  light: 0.5,
  area: 0,
  path: 0,
  label: 0,
  image: 0,
}

type MapUI = {
  tool: MapTool
  /** Shape used to carve space or build solid walls. */
  shape: ShapeKind
  cutter: boolean
  brushWidth: number
  /** Snap step per tool. */
  snaps: Record<SnapTool, Snap>
  /** Paint for new areas. */
  fill: Fill
  /** Brush / path stroke. */
  stroke: { color: string; width: number; texture?: string }
  ruler: RulerMode
  tokenKind: TokenKind
  /** What the light tool places: a lamp, or a zone with its own base level. */
  lightKind: 'source' | 'zone'
  viewMode: MapViewMode
  /** Media path the image tool places. */
  image: string | null
  /** Selected object/token ids in the open map. */
  selected: string[]
  /** Layer new objects go on (null = no layer, always shown). */
  activeLayer: string | null
  setTool: (tool: MapTool) => void
  set: (patch: Partial<Omit<MapUI, 'set' | 'setTool' | 'select' | 'setSnap'>>) => void
  setSnap: (tool: SnapTool, snap: Snap) => void
  select: (ids: string[]) => void
}

export const useMapUI = create<MapUI>()(
  persist(
    (set) => ({
      tool: 'select',
      shape: 'rect',
      cutter: false,
      brushWidth: 1.5,
      snaps: SNAP_DEFAULTS,
      fill: { texture: 'grass' },
      stroke: { color: '#4a3b2c', width: 0.09 },
      ruler: 'cells',
      tokenKind: 'player',
      lightKind: 'source',
      viewMode: 'gm',
      image: null,
      selected: [],
      activeLayer: null,
      // Back to the pointer keeps what was just placed selected, ready to adjust.
      setTool: (tool) => set(tool === 'select' ? { tool } : { tool, selected: [] }),
      set: (patch) => set(patch),
      setSnap: (tool, snap) => set((s) => ({ snaps: { ...s.snaps, [tool]: snap } })),
      select: (selected) => set({ selected }),
    }),
    {
      name: 'maquest-map-ui',
      version: 1,
      migrate: (state) => ({ ...(state as MapUI), tool: 'select', selected: [] }),
      // Older versions stored one `snap` for every tool; new tools get their default snap.
      merge: (persisted, current) => {
        const { snap: _old, panel: _panel, ...p } = (persisted ?? {}) as Partial<MapUI> & { snap?: unknown; panel?: unknown }
        return { ...current, ...p, snaps: { ...SNAP_DEFAULTS, ...p.snaps } }
      },
    },
  ),
)

/** The snap step a tool uses (0 for tools that never snap). */
export function snapOf(tool: string): Snap {
  if (tool === 'solid') return snapOf('room')
  if (tool === 'zone') return snapOf('light')
  const snaps = useMapUI.getState().snaps
  return tool in snaps ? snaps[tool as SnapTool] : 0
}

/** Moving things snaps like placing them: the finest snap of what is moving (a door and a paint area move freely). */
export function moveSnap(doc: MapDoc, ids: readonly string[]): Snap {
  let step: Snap = 1
  for (const id of ids) {
    const o = doc.objects.find((x) => x.id === id)
    const s = o ? snapOf(o.kind) : snapOf('token')
    if (s < step) step = s
  }
  return step
}
