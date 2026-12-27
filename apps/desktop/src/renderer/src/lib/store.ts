import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { EdgeType, NodeType } from '@maquest/core/schema'
import { entityOf } from '@maquest/core/schema'
import type { LayoutMode } from '@maquest/core/layout'

/** `maps` lists the project's maps; `map` is the editor of the active map (`map`). */
export type View = 'canvas' | 'backlog' | 'guidelines' | 'types' | 'maps' | 'map'
export type Selection = { kind: 'node'; id: string } | { kind: 'edge'; id: string } | null

/** gm: the whole app. player: only maps that are ready to play, as the players see them. */
export type Mode = 'gm' | 'player'

type UI = {
  /** Chosen in the title bar, also before a project is open. Not persisted. */
  mode: Mode
  /** The view to go back to when the GM leaves the players' mode. */
  viewBeforePlay: View | null
  setMode: (mode: Mode) => void
  view: View
  selection: Selection
  /** Selected nodes; on the canvas these are card keys (see entityOf). */
  selectedNodeIds: string[]
  hiddenEdges: (EdgeType | 'contains')[]
  hiddenNodes: NodeType[]
  storyScope: string | null
  connectType: EdgeType | 'auto'
  /** Current canvas (board id). */
  board: string
  /** Guideline open in the Guidelines view. */
  guideline: string | null
  /** Type the Types view shows. */
  typeFocus: string
  map: string | null
  openMap: (id: string) => void
  newMapTitle: string | null
  /** 'focus' shows edge names only for hovered / selected / focused lines. */
  edgeLabels: 'focus' | 'always'
  /** Draw involves/located-at/member-of/owns as lines instead of chips on the card. */
  referenceLines: boolean
  /** Algorithm the auto-layout button runs. */
  layoutMode: LayoutMode
  /** Node the canvas should center on once it is rendered. */
  pendingFocus: string | null
  /** A sheet tab to open once the node's inspector shows it (e.g. from the Problems menu). Not persisted. */
  sheetRequest: { id: string; tab?: string; edit: boolean } | null
  requestSheet: (r: { id: string; tab?: string; edit: boolean } | null) => void
  /** Selection each view had when it was left, restored on return. */
  viewSelections: Partial<Record<View, { selection: Selection; selectedNodeIds: string[] }>>
  /** Nodes pinned as inspector tabs. */
  tabs: string[]
  openTab: (id: string) => void
  closeTab: (id: string) => void
  /** Replace the pinned tabs (tab context menu); if the viewed tab was closed, `focus` becomes the viewed node. */
  setTabs: (tabs: string[], focus?: string) => void
  /** Canvas minimap shown (bottom right). */
  minimap: boolean
  setMinimap: (open: boolean) => void
  /** Live notes panel open. */
  liveNotesOpen: boolean
  liveNotesSize: { width: number; height: number }
  setLiveNotesSize: (size: { width: number; height: number }) => void
  setLiveNotesOpen: (open: boolean) => void
  /** Project sidebar shown (Ctrl+B) and its width in px. */
  sidebarOpen: boolean
  sidebarWidth: number
  setSidebarOpen: (open: boolean) => void
  setSidebarWidth: (width: number) => void
  /** Command palette (Ctrl+K) open. Not persisted. */
  paletteOpen: boolean
  /** Text the palette opens with (e.g. "Search project for …" in the text menu). Not persisted. */
  paletteQuery: string
  setPaletteOpen: (open: boolean, query?: string) => void
  /** Keyboard shortcuts reference (Ctrl+/) open. Not persisted. */
  shortcutsOpen: boolean
  setShortcutsOpen: (open: boolean) => void
  /** Collapsed sidebar sections (`section:<type>`) and outline rows (node ids). */
  collapsed: string[]
  setCollapsed: (key: string, collapsed: boolean) => void
  /** Shows a node on the canvas: switches to `board` (when given), selects and centers it. */
  focusNode: (id: string, board?: string) => void
  setView: (v: View) => void
  select: (s: Selection) => void
  selectNodes: (ids: string[]) => void
  toggleEdge: (t: EdgeType | 'contains') => void
  toggleNode: (t: NodeType) => void
  setStoryScope: (id: string | null) => void
  setConnectType: (t: EdgeType | 'auto') => void
  setBoard: (id: string) => void
  setGuideline: (id: string | null) => void
  /** Opens the Types view on a type. */
  openType: (id: string) => void
  setTypeFocus: (id: string) => void
  setLayoutMode: (mode: LayoutMode) => void
}

/** All that the players' mode shows. */
const PLAY_VIEWS = new Set<View>(['maps', 'map'])

const toggle = <T>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v])

/** A lone tab for the viewed node is just the normal view, so drop it and hide the strip. */
const solo = (tabs: string[], viewed: string | null | undefined) => (tabs.length === 1 && tabs[0] === viewed ? [] : tabs)

export const useUI = create<UI>()(
  persist(
    (set, get) => ({
      mode: 'gm',
      viewBeforePlay: null,
      setMode: (mode) => {
        const { mode: before, view, viewBeforePlay } = get()
        if (mode === before) return
        if (mode === 'player') {
          // An open map stays open; everything else gives way to the list of maps.
          if (view !== 'map') get().setView('maps')
          set({ mode, viewBeforePlay: view, paletteOpen: false, shortcutsOpen: false })
        } else {
          set({ mode, viewBeforePlay: null })
          if (view !== 'map' && viewBeforePlay) get().setView(viewBeforePlay)
        }
      },
      view: 'canvas',
      selection: null,
      selectedNodeIds: [],
      hiddenEdges: [],
      hiddenNodes: [],
      storyScope: null,
      connectType: 'auto',
      board: 'main',
      guideline: null,
      typeFocus: 'character',
      map: null,
      newMapTitle: null,
      openMap: (map) =>
        set((s) => ({
          map,
          view: 'map',
          ...(s.view === 'map' ? {} : { viewSelections: { ...s.viewSelections, [s.view]: { selection: s.selection, selectedNodeIds: s.selectedNodeIds } } }),
          selection: null,
          selectedNodeIds: [],
        })),
      edgeLabels: 'focus',
      referenceLines: false,
      layoutMode: 'smart',
      pendingFocus: null,
      sheetRequest: null,
      requestSheet: (sheetRequest) => set({ sheetRequest }),
      viewSelections: {},
      liveNotesOpen: false,
      liveNotesSize: { width: 380, height: 260 },
      sidebarOpen: true,
      sidebarWidth: 248,
      paletteOpen: false,
      paletteQuery: '',
      shortcutsOpen: false,
      setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
      collapsed: [],
      setCollapsed: (key, collapsed) =>
        set((s) => (s.collapsed.includes(key) === collapsed ? {} : { collapsed: collapsed ? [...s.collapsed, key] : s.collapsed.filter((k) => k !== key) })),
      minimap: false,
      setMinimap: (minimap) => set({ minimap }),
      tabs: [],
      openTab: (id) =>
        set((s) => {
          // The node being viewed becomes a tab too, so opening another one never loses it.
          const current = s.selection?.kind === 'node' ? [s.selection.id] : []
          const tabs = [...new Set([...s.tabs, ...current, id])]
          return { tabs, selection: { kind: 'node', id }, selectedNodeIds: [id] }
        }),
      closeTab: (id) =>
        set((s) => {
          const i = s.tabs.indexOf(id)
          const tabs = s.tabs.filter((t) => t !== id)
          if (s.selection?.kind !== 'node' || s.selection.id !== id) return { tabs: solo(tabs, s.selection?.kind === 'node' ? s.selection.id : null) }
          const next = tabs[Math.min(i, tabs.length - 1)]
          return { tabs: solo(tabs, next), selection: next ? { kind: 'node', id: next } : null, selectedNodeIds: next ? [next] : [] }
        }),
      setTabs: (tabs, focus) =>
        set((s) => {
          const viewed = s.selection?.kind === 'node' ? s.selection.id : null
          if (!viewed || !focus || !s.tabs.includes(viewed) || tabs.includes(viewed)) return { tabs: solo(tabs, viewed) }
          return { tabs: solo(tabs, focus), selection: { kind: 'node', id: focus }, selectedNodeIds: [focus] }
        }),
      setLiveNotesOpen: (liveNotesOpen) => set({ liveNotesOpen }),
      setLiveNotesSize: (liveNotesSize) => set({ liveNotesSize }),
      setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
      setSidebarWidth: (sidebarWidth) => set({ sidebarWidth }),
      setPaletteOpen: (paletteOpen, query = '') => set({ paletteOpen, paletteQuery: query }),
      setView: (view) =>
        set((s) =>
          s.view === view || (s.mode === 'player' && !PLAY_VIEWS.has(view))
            ? {}
            : {
                view,
                viewSelections: { ...s.viewSelections, [s.view]: { selection: s.selection, selectedNodeIds: s.selectedNodeIds } },
                ...(s.viewSelections[view] ?? { selection: null, selectedNodeIds: [] }),
              },
        ),
      focusNode: (id, board) =>
        set((s) =>
          s.mode === 'player'
            ? {}
            : {
                ...(s.view === 'canvas'
                  ? {}
                  : {
                      view: 'canvas' as const,
                      viewSelections: { ...s.viewSelections, [s.view]: { selection: s.selection, selectedNodeIds: s.selectedNodeIds } },
                    }),
                ...(board ? { board } : {}),
                selection: { kind: 'node' as const, id },
                selectedNodeIds: [id],
                pendingFocus: id,
              },
        ),
      select: (selection) => set({ selection, selectedNodeIds: selection?.kind === 'node' ? [selection.id] : [] }),
      selectNodes: (selectedNodeIds) =>
        set((s) => {
          // Canvas selections hold card keys; the primary selection is always the node itself.
          const entities = selectedNodeIds.map(entityOf)
          const primary = s.selection?.kind === 'node' && entities.includes(s.selection.id) ? s.selection.id : entities[0]
          return {
            selectedNodeIds,
            selection: primary ? { kind: 'node', id: primary } : s.selection?.kind === 'edge' ? s.selection : null,
          }
        }),
      toggleEdge: (t) => set((s) => ({ hiddenEdges: toggle(s.hiddenEdges, t) })),
      toggleNode: (t) => set((s) => ({ hiddenNodes: toggle(s.hiddenNodes, t) })),
      setStoryScope: (storyScope) => set({ storyScope }),
      setConnectType: (connectType) => set({ connectType }),
      setBoard: (board) => set({ board, selection: null, selectedNodeIds: [] }),
      setGuideline: (guideline) => set({ guideline }),
      setTypeFocus: (typeFocus) => set({ typeFocus }),
      openType: (typeFocus) => {
        set({ typeFocus })
        useUI.getState().setView('types')
      },
      setLayoutMode: (layoutMode) => set({ layoutMode }),
    }),
    {
      name: 'maquest-ui',
      version: 2,
      migrate: (state) => {
        const saved = state as Partial<UI>
        return {
          hiddenEdges: saved.hiddenEdges ?? [],
          hiddenNodes: saved.hiddenNodes ?? [],
          connectType: 'auto' as const,
          edgeLabels: 'focus' as const,
          referenceLines: false,
          layoutMode: 'smart' as const,
          liveNotesOpen: saved.liveNotesOpen ?? false,
          liveNotesSize: saved.liveNotesSize ?? { width: 380, height: 260 },
          sidebarOpen: saved.sidebarOpen ?? true,
          sidebarWidth: saved.sidebarWidth ?? 248,
          minimap: saved.minimap ?? false,
          collapsed: saved.collapsed ?? [],
        }
      },
      partialize: ({
        hiddenEdges,
        hiddenNodes,
        connectType,
        edgeLabels,
        referenceLines,
        layoutMode,
        liveNotesOpen,
        liveNotesSize,
        sidebarOpen,
        sidebarWidth,
        minimap,
        collapsed,
      }) => ({
        collapsed,
        liveNotesOpen,
        liveNotesSize,
        sidebarOpen,
        sidebarWidth,
        minimap,
        hiddenEdges,
        hiddenNodes,
        connectType,
        edgeLabels,
        referenceLines,
        layoutMode,
      }),
    },
  ),
)
