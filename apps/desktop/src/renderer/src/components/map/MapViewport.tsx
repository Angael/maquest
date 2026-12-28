import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  drawStructure,
  extendMap,
  insideRings,
  paintTerrain,
  regrid,
  shapeD,
  type Stamp,
  cellCenter,
  cellOf,
  explore,
  formatDistance,
  isShaped,
  lineMeasure,
  localBox,
  doorSpot,
  moveDoorEnd,
  enclosedSpace,
  nearestWall,
  regionShape,
  visibleObjects,
  wallGeometry,
  type DoorSpot,
  pathCells,
  renderMap,
  simplify,
  sight as computeSight,
  toLocal,
  toWorld,
  traceCell,
  texturePattern,
  textureId,
  transformOf,
  worldBox,
  pointsD,
  type MapDoc,
  type MapObject,
  type Pair,
  type PathPoint,
  type Point,
  type Token,
} from '@maquest/core/map'
import { toast } from 'sonner'
import { api, mediaUrl } from '../../lib/api'
import { toReact } from './svgReact'
import { ThingMenu, isThing } from './ThingMenu'
import { useUI } from '../../lib/store'
import { moveSnap, snapOf, useMapUI } from './mapStore'
import {
  ownsKey,
  addObject,
  addToken,
  duplicateIds,
  moveIds,
  patchObject,
  removeIds,
  reorder,
  snapPoint,
  snapTo,
  snapToken,
  withExplored,
  withLight,
} from './edit'
import { ArrowDown, ArrowUp, BoxSelect, BringToFront, CopyPlus, DoorOpen, Layers, Lightbulb, LightbulbOff, Maximize, SendToBack, Trash2 } from 'lucide-react'
import { openContextMenu } from '../ContextMenu'
import { useRightDragPan } from '../../lib/rightDragPan'
import { Button, floating, cn, MenuItem, MenuLabel, MenuSeparator, MenuSub } from '../ui'

type View = { x: number; y: number; s: number }

type Gesture =
  | { type: 'pan'; start: Point; view: View }
  | { type: 'move'; ids: string[]; start: Point; base: MapDoc; moved: boolean }
  | { type: 'rotate'; id: string; base: MapDoc }
  | { type: 'resize'; id: string; handle: number; base: MapDoc }
  | { type: 'vertex'; id: string; index: number; base: MapDoc }
  | { type: 'stencil'; start: Point; base: Stamp; rotate: boolean; handle?: number }
  | { type: 'edge'; field: Edge; start: Point }
  | { type: 'shape'; start: Point; zone?: boolean }
  | { type: 'freehand'; points: Point[] }
  | { type: 'pen'; from: Point }
  | { type: 'ruler' }
  | { type: 'marquee'; start: Point; add: boolean }
  | { type: 'erase'; ids: Set<string>; base: MapDoc; broad: boolean }
  | { type: 'radius'; id: string; field: RadiusField; base: MapDoc }
  | { type: 'doorEnd'; id: string; side: -1 | 1; base: MapDoc }

/** What a ring handle on the map changes. */
type RadiusField = 'size' | 'radius'
/** The handles around the map: each side, and the grid density. */
type Edge = 'left' | 'top' | 'cols' | 'rows' | 'density'

type Mods = { shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }
type Move = Mods & { clientX: number; clientY: number; buttons: number }
const MODIFIERS = new Set(['Shift', 'Alt', 'Control', 'Meta'])

type Pen = { kind: 'room' | 'solid' | 'wall'; points: PathPoint[] }
type Ruler = { mode: 'line' | 'cells'; start: Point; end: Point; cells: Pair[] }

const ACCENT = 'var(--color-accent)'

export function MapViewport({ doc, commit, mapId }: { doc: MapDoc; commit: (next: MapDoc) => void; mapId: string }) {
  const host = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<View | null>(null)
  const [preview, setPreview] = useState<MapDoc | null>(null)
  const [pen, setPen] = useState<Pen | null>(null)
  const [cursor, setCursor] = useState<Point | null>(null)
  const [ruler, setRuler] = useState<Ruler | null>(null)
  const [marquee, setMarquee] = useState<{ a: Point; b: Point } | null>(null)
  const [drawing, setDrawing] = useState<{ a: Point; b: Point } | null>(null)
  const [stroke, setStroke] = useState<Point[] | null>(null)
  const [spacePan, setSpacePan] = useState(false)
  const [eraseHover, setEraseHover] = useState<string | null>(null)
  const gesture = useRef<Gesture | null>(null)
  /** The last drag position: pressing or releasing a modifier key applies it without moving the mouse. */
  const lastMove = useRef<{ clientX: number; clientY: number; buttons: number } | null>(null)
  const moveRef = useRef<(e: Move) => void>(() => {})
  /** The latest `cancel`, for the key handler. */
  const cancelRef = useRef<() => boolean>(() => false)
  const ui = useMapUI(
    useShallow((s) => ({
      tool: s.tool,
      shape: s.shape,
      brushWidth: s.brushWidth,
      cutter: s.cutter,
      tokenKind: s.tokenKind,
      fill: s.fill,
      stroke: s.stroke,
      ruler: s.ruler,
      image: s.image,
      lightKind: s.lightKind,
      selected: s.selected,
      activeLayer: s.activeLayer,
    })),
  )
  const mode = useUI((s) => s.mode)
  const playing = mode === 'player'
  const select = useMapUI((s) => s.select)
  const shown = preview ?? doc
  const [adjusting, setAdjusting] = useState<Edge | null>(null)
  /** Players: the pointer is over a door or lamp they can use. */
  const [usable, setUsable] = useState(false)
  const [stamp, setStamp] = useState<Stamp | null>(null)
  const [anchor, setAnchor] = useState<Point | null>(null)
  const [shift, setShift] = useState(false)
  const terrain = ui.tool === 'brush' || ui.tool === 'wipe'
  const draw = useCallback(
    (shape: Stamp) => {
      const state = useMapUI.getState()
      if (state.cutter && !stamp) {
        setStamp(shape)
        return
      }
      commit(drawStructure(doc, shape, state.tool === 'solid', state.activeLayer))
      setStamp(null)
      select([])
    },
    [doc, commit, select, stamp],
  )

  const scene = useMemo(
    () =>
      renderMap(shown, {
        mode: playing ? 'play' : 'edit',
        imageHref: mediaUrl,
        fog: mode,
        lighting: mode,
        draft: !!preview,
        idPrefix: `ed-${mapId}-`,
        // The GM sees (and can grab) things left outside the map; the players never do.
        clip: playing,
      }),
    [shown, preview, mode, playing, mapId],
  )
  const content = useMemo(() => scene.svg.children.map((c, i) => toReact(c, i)), [scene])

  // Fit the map into the viewport on open and when its size changes.
  const fit = useCallback(() => {
    const r = host.current?.getBoundingClientRect()
    if (!r?.width) return
    // Keep clear of the floating toolbars: the top bar, and the tool rail with its options on the left.
    const top = 100
    const left = r.width > 900 ? 330 : 110
    const w = r.width - left - 80
    const h = r.height - top - 100
    const s = Math.max(0.1, Math.min(w / doc.grid.cols, h / doc.grid.rows))
    setView({ s, x: left + (w - doc.grid.cols * s) / 2, y: top + (h - doc.grid.rows * s) / 2 })
  }, [doc.grid.cols, doc.grid.rows])
  useEffect(() => {
    fit()
  }, [fit])
  useEffect(() => {
    const listener = () => fit()
    window.addEventListener('maquest:map-fit', listener)
    return () => window.removeEventListener('maquest:map-fit', listener)
  }, [fit])

  const initial = view ?? { x: 0, y: 0, s: 30 }
  // While a handle is dragged the drawing holds still: density scales the cells, the left and top edges move away from it.
  const v = {
    s: adjusting === 'density' ? (initial.s * doc.grid.cols) / shown.grid.cols : initial.s,
    x: adjusting === 'left' ? initial.x - (shown.grid.cols - doc.grid.cols) * initial.s : initial.x,
    y: adjusting === 'top' ? initial.y - (shown.grid.rows - doc.grid.rows) * initial.s : initial.y,
  }
  const px = (n: number) => n / v.s
  const toMap = (e: { clientX: number; clientY: number }): Point => {
    const r = host.current!.getBoundingClientRect()
    return { x: (e.clientX - r.left - v.x) / v.s, y: (e.clientY - r.top - v.y) / v.s }
  }
  /** The snap step of what a gesture drags. */
  const gestureStep = (g: Gesture, e: { ctrlKey: boolean; metaKey: boolean }) => {
    if (g.type === 'move') return flip(moveSnap(g.base, g.ids), e)
    if (g.type === 'radius') return step(g.base.tokens.some((t) => t.id === g.id) ? 'token' : 'light', e)
    if (g.type === 'doorEnd') return step('door', e)
    if (g.type === 'resize' || g.type === 'vertex') return step(g.base.objects.find((o) => o.id === g.id)?.kind ?? '', e)
    return step(tool, e)
  }

  // Like Figma: scroll and two-finger swipe pan; pinch (ctrl+wheel) and Ctrl+scroll zoom around the cursor.
  useEffect(() => {
    const el = host.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1
      const dx = e.deltaX * unit
      const dy = e.deltaY * unit
      if (!(e.ctrlKey || e.metaKey)) {
        setView((cur) => {
          const c = cur ?? { x: 0, y: 0, s: 30 }
          return { ...c, x: c.x - dx, y: c.y - dy }
        })
        return
      }
      const r = el.getBoundingClientRect()
      setView((cur) => {
        const c = cur ?? { x: 0, y: 0, s: 30 }
        // Pinch sends small deltas; a mouse wheel notch with Ctrl sends ~100.
        const factor = Math.exp(-dy * (Math.abs(dy) < 50 ? 0.01 : 0.0015))
        const s = Math.min(400, Math.max(2, c.s * factor))
        const mx = e.clientX - r.left
        const my = e.clientY - r.top
        return { s, x: mx - ((mx - c.x) / c.s) * s, y: my - ((my - c.y) / c.s) * s }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const finishPen = useCallback(
    (closed: boolean) => {
      if (!pen) return
      const pts = pen.points
      const needsClosed = pen.kind !== 'wall'
      const close = closed || needsClosed
      if (pts.length < (close ? 3 : 2)) {
        setPen(null)
        return
      }
      const o = pts[0]
      const shape = { type: 'path' as const, closed: close, points: pts.map((p) => ({ ...p, x: p.x - o.x, y: p.y - o.y })) }
      const st = useMapUI.getState()
      const base = { x: o.x, y: o.y, shape }
      if (needsClosed) draw(centerStamp(base))
      else {
        const r = addObject(doc, { kind: 'wall', ...base }, st.activeLayer)
        commit(r.doc)
        select([r.id])
      }
      setPen(null)
    },
    [pen, doc, commit, select, draw],
  )

  // Keys that belong to the viewport's in-progress drawing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (ownsKey(e)) return
      if (e.key === ' ' && !e.repeat) setSpacePan(true)
      if (e.key === 'Shift') setShift(true)
      if (MODIFIERS.has(e.key) && gesture.current && lastMove.current) {
        // Alt alone would open the window menu.
        e.preventDefault()
        if (!e.repeat) moveRef.current({ ...lastMove.current, shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey })
      }
      const undo = (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z'
      if (undo && (pen || stamp || gesture.current)) {
        // Undo inside a drawing takes back its last step, not the map's.
        e.preventDefault()
        e.stopImmediatePropagation()
        if (pen && pen.points.length > 1) setPen({ ...pen, points: pen.points.slice(0, -1) })
        else cancelRef.current()
        return
      }
      if (stamp && e.key.startsWith('Arrow')) {
        e.preventDefault()
        e.stopImmediatePropagation()
        const amount = e.shiftKey ? 0.1 : 1
        setStamp({
          ...stamp,
          x: stamp.x + (e.key === 'ArrowRight' ? amount : e.key === 'ArrowLeft' ? -amount : 0),
          y: stamp.y + (e.key === 'ArrowDown' ? amount : e.key === 'ArrowUp' ? -amount : 0),
        })
      } else if (stamp && e.key === 'Enter') {
        e.preventDefault()
        draw(stamp)
      } else if (pen && e.key === 'Enter') {
        e.preventDefault()
        finishPen(false)
      } else if (e.key === 'Escape' && (stamp || pen || ruler || gesture.current)) {
        e.preventDefault()
        e.stopImmediatePropagation()
        cancelRef.current()
      } else if (pen && e.key === 'Backspace') {
        e.preventDefault()
        e.stopImmediatePropagation()
        setPen((p) => (p && p.points.length > 1 ? { ...p, points: p.points.slice(0, -1) } : null))
      }
    }
    const onUp = (e: KeyboardEvent) => {
      if (e.key === ' ') setSpacePan(false)
      if (e.key === 'Shift') setShift(false)
      if (MODIFIERS.has(e.key) && gesture.current && lastMove.current) {
        e.preventDefault()
        moveRef.current({ ...lastMove.current, shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey })
      }
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keyup', onUp)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keyup', onUp)
    }
  }, [pen, ruler, finishPen, stamp, draw])

  // A different tool drops what the old one was drawing.
  useEffect(
    () =>
      useMapUI.subscribe((state, prev) => {
        if (state.tool === prev.tool && state.cutter === prev.cutter && state.shape === prev.shape) return
        cancelRef.current()
        setAnchor(null)
        setPen(null)
        setDrawing(null)
        if (state.tool !== 'ruler') setRuler(null)
      }),
    [],
  )

  const tool = spacePan ? 'pan' : ui.tool
  const selectedObject = ui.selected.length === 1 ? shown.objects.find((o) => o.id === ui.selected[0]) : undefined
  const selectedToken = ui.selected.length === 1 ? shown.tokens.find((t) => t.id === ui.selected[0]) : undefined

  // Right drag pans; a right click that cancels a drawing or drag doesn't.
  useRightDragPan(
    host,
    (dx, dy) => setView((cur) => (cur ? { ...cur, x: cur.x + dx, y: cur.y + dy } : cur)),
    () => !(gesture.current || pen || ruler || drawing || stroke),
  )

  /** Drops whatever is being drawn or dragged (right click, Esc): nothing is saved. */
  const cancel = () => {
    const had = !!(gesture.current || pen || ruler || stamp)
    setStamp(null)
    setAdjusting(null)
    gesture.current = null
    lastMove.current = null
    setPen(null)
    setPreview(null)
    setDrawing(null)
    setStroke(null)
    setMarquee(null)
    setRuler(null)
    return had
  }

  useEffect(() => {
    cancelRef.current = cancel
    moveRef.current = applyMove
  })
  /** Whether the last right press cancelled something, so its contextmenu event opens no menu. */
  const cancelled = useRef(false)
  const openMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (cancelled.current || playing) {
      cancelled.current = false
      return e.preventDefault()
    }
    // Right-clicking something outside the selection selects it first, like in a drawing app.
    const target = e.target instanceof Element ? e.target : null
    const hit = target?.closest('[data-token]')?.getAttribute('data-token') ?? target?.closest('[data-id]')?.getAttribute('data-id')
    const ids = hit && !ui.selected.includes(hit) ? [hit] : hit || ui.selected.length ? ui.selected : []
    if (hit && !ui.selected.includes(hit)) select(ids)
    openContextMenu(e, () => <MapMenu doc={doc} commit={commit} ids={ids} />, { label: 'Map actions', target: null, restore: host.current, force: true })
  }

  /** The door or lamp under the pointer that players can use: not a secret, and somewhere they see or have been. */
  const usableAt = (target: Element | null) => {
    const id = target?.closest('[data-id]')?.getAttribute('data-id')
    const o = id ? doc.objects.find((x) => x.id === id) : undefined
    if (!isThing(o) || (o.kind === 'door' && o.variant === 'secret' && !o.open && !o.broken)) return null
    if (!doc.fog.enabled) return o
    const known = [...(scene.sight?.visible ?? []), ...doc.fog.explored]
    // A door lies on the edge of what is seen, so look a little to both of its sides.
    const rad = ((o.rotation + 90) * Math.PI) / 180
    const near = [0, 0.4, -0.4].some((d) => known.some((poly) => insideRings(poly, o.x + Math.cos(rad) * d, o.y + Math.sin(rad) * d)))
    return near ? o : null
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // A right click cancels the line, shape or drag in progress; otherwise it opens the menu.
    if (e.button === 2) {
      cancelled.current = !!(drawing || stroke) || cancel()
      return
    }
    if (gesture.current) return
    host.current?.focus()
    const p = toMap(e)
    const target = e.target instanceof Element ? e.target : null
    e.currentTarget.setPointerCapture(e.pointerId)
    if (e.button === 1 || tool === 'pan') {
      gesture.current = { type: 'pan', start: { x: e.clientX, y: e.clientY }, view: v }
      return
    }
    if (stamp) {
      const grip = target?.closest('[data-stamp-resize]')?.getAttribute('data-stamp-resize')
      gesture.current = {
        type: 'stencil',
        start: p,
        base: stamp,
        rotate: !!target?.closest('[data-stamp-rotate]'),
        ...(grip ? { handle: Number(grip) } : {}),
      }
      return
    }
    const handle = target?.closest('[data-handle]')?.getAttribute('data-handle')
    const handleOwner = selectedObject ?? selectedToken
    if (handle && handleOwner) {
      const [kind, n] = handle.split('-')
      if (kind === 'radius') gesture.current = { type: 'radius', id: handleOwner.id, field: n as RadiusField, base: doc }
      else if (kind === 'door') gesture.current = { type: 'doorEnd', id: handleOwner.id, side: n === 'a' ? -1 : 1, base: doc }
      else if (!selectedObject) return
      else if (kind === 'rotate') gesture.current = { type: 'rotate', id: selectedObject.id, base: doc }
      else if (kind === 'resize') gesture.current = { type: 'resize', id: selectedObject.id, handle: Number(n), base: doc }
      else gesture.current = { type: 'vertex', id: selectedObject.id, index: Number(n), base: doc }
      return
    }
    const s = step(tool, e)
    switch (tool) {
      case 'select': {
        if (playing && !target?.closest('[data-token]')) {
          const thing = usableAt(target)
          select(thing ? [thing.id] : [])
          return
        }
        const id = target?.closest('[data-token]')?.getAttribute('data-token') ?? target?.closest('[data-id]')?.getAttribute('data-id')
        if (id) {
          const already = ui.selected.includes(id)
          const ids = e.shiftKey ? (already ? ui.selected.filter((x) => x !== id) : [...ui.selected, id]) : already ? ui.selected : [id]
          select(ids)
          if (ids.includes(id)) gesture.current = { type: 'move', ids, start: p, base: doc, moved: false }
        } else if (!e.shiftKey && ui.selected.some((sid) => insideBox(doc, sid, p))) {
          // Grab a selection by its box too (thin lines, things outside the map, a group of several).
          gesture.current = { type: 'move', ids: ui.selected, start: p, base: doc, moved: false }
        } else {
          if (!e.shiftKey) select([])
          gesture.current = { type: 'marquee', start: p, add: e.shiftKey }
        }
        return
      }
      case 'room':
      case 'solid':
        if (ui.shape === 'polygon') return penDown(tool, snapPoint(p, s))
        if (ui.shape === 'freehand') {
          gesture.current = { type: 'freehand', points: [p] }
          setStroke([p])
          return
        }
        gesture.current = { type: 'shape', start: snapPoint(p, s) }
        setDrawing({ a: snapPoint(p, s), b: snapPoint(p, s) })
        return
      case 'wall':
        return penDown(tool, snapPoint(p, s))
      case 'note':
      case 'wipe':
      case 'brush': {
        const points = e.shiftKey && anchor && terrain ? [anchor, p] : [p]
        gesture.current = { type: 'freehand', points }
        setStroke(points)
        return
      }
      case 'door': {
        // Pressing a door that is already there grabs it instead of stacking another on top.
        const there = target?.closest('[data-kind="door"]')?.getAttribute('data-id')
        if (there) {
          select([there])
          gesture.current = { type: 'move', ids: [there], start: p, base: doc, moved: false }
          return
        }
        const at = placeDoor(doc, p, s)
        const r = addObject(doc, { kind: 'door', ...at }, ui.activeLayer)
        commit(r.doc)
        select([r.id])
        return
      }
      case 'image': {
        if (!ui.image) return
        const src = ui.image
        const at = snapPoint(p, s)
        const img = new Image()
        img.addEventListener('load', () => {
          const w = Math.min(doc.grid.cols, Math.max(1, img.naturalWidth / doc.grid.size))
          const h = (w * img.naturalHeight) / Math.max(1, img.naturalWidth)
          const r = addObject(doc, { kind: 'image', src, ...at, w, h }, ui.activeLayer)
          commit(r.doc)
          select([r.id])
        })
        img.src = mediaUrl(src)
        return
      }
      case 'label': {
        const r = addObject(doc, { kind: 'label', ...snapPoint(p, s), text: 'Label' }, ui.activeLayer)
        commit(r.doc)
        select([r.id])
        requestAnimationFrame(() => document.querySelector<HTMLInputElement>('[data-map-field="text"]')?.select())
        return
      }
      case 'light': {
        const there = target?.closest('[data-kind="light"], [data-kind="zone"]')?.getAttribute('data-id')
        if (there) {
          select([there])
          gesture.current = { type: 'move', ids: [there], start: p, base: doc, moved: false }
          return
        }
        if (ui.lightKind === 'zone') {
          gesture.current = { type: 'shape', start: p, zone: true }
          return
        }
        const r = addObject(doc, { kind: 'light', ...offWall(doc, snapPoint(p, s), p) }, ui.activeLayer)
        commit(withLight(r.doc))
        select([r.id])
        return
      }
      case 'token': {
        const r = addToken(doc, p, ui.activeLayer, ui.tokenKind, !s)
        commit(withExplored(r.doc))
        select([r.id])
        return
      }
      case 'ruler':
        gesture.current = { type: 'ruler' }
        setRuler({ mode: ui.ruler, start: p, end: p, cells: [cellOf(p)] })
        return
      case 'eraser': {
        const hit = hitAt(e.clientX, e.clientY, true)
        const g: Gesture = { type: 'erase', ids: new Set(), base: doc, broad: !!hit && isBroad(doc, hit) }
        gesture.current = g
        if (hit) {
          g.ids.add(hit)
          setPreview(removeIds(doc, [...g.ids]))
          setEraseHover(null)
        }
        return
      }
    }
  }

  /** A light zone: the drawn rectangle, or after a plain click the whole room under it. */
  function addZone(box: { a: Point; b: Point } | null, at: Point) {
    let zone: Point & { shape: Stamp['shape'] }
    if (box) {
      const { w, h, center } = boxOf(box)
      if (w < 0.1 || h < 0.1) return
      zone = { ...center, shape: { type: 'rect', w, h } }
    } else {
      const space = regionShape(enclosedSpace(doc, at), { x: 0, y: 0 })
      if (!space) {
        toast('Click inside a room, or drag a rectangle')
        return
      }
      zone = centerStamp({ x: 0, y: 0, shape: space })
    }
    const r = addObject(
      doc,
      { kind: 'zone', x: zone.x, y: zone.y, shape: zone.shape, level: doc.light.enabled && doc.light.ambient < 50 ? 60 : 25 },
      ui.activeLayer,
    )
    commit(withLight(r.doc))
    select([r.id])
  }

  /** The topmost object or token under a screen point (pointer capture hides it from event targets). */
  function hitAt(x: number, y: number, broad: boolean): string | null {
    for (const el of document.elementsFromPoint(x, y)) {
      if (!host.current?.contains(el)) continue
      if (el.closest('[data-handle]')) continue
      const id = el.closest('[data-token]')?.getAttribute('data-token') ?? el.closest('[data-id]')?.getAttribute('data-id')
      if (!id) continue
      if (!broad && isBroad(doc, id)) continue
      return id
    }
    return null
  }

  function penDown(kind: Pen['kind'], p: Point) {
    const first = pen?.points[0]
    if (pen && first && pen.points.length >= 3 && Math.hypot(first.x - p.x, first.y - p.y) < Math.max(0.25, px(10))) {
      finishPen(true)
      return
    }
    const last = pen?.points.at(-1)
    // The second press of a double-click lands on the point just placed.
    if (!last || last.x !== p.x || last.y !== p.y) setPen({ kind, points: pen && pen.kind === kind ? [...pen.points, p] : [p] })
    gesture.current = { type: 'pen', from: p }
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (gesture.current) lastMove.current = { clientX: e.clientX, clientY: e.clientY, buttons: e.buttons }
    applyMove(e)
  }

  const applyMove = (e: Move) => {
    // A right press while dragging (no pointerdown fires for a second button) cancels the drag.
    if (e.buttons & 2 && gesture.current && gesture.current.type !== 'pan') {
      cancel()
      return
    }
    const p = toMap(e)
    setCursor(p)
    setShift(e.shiftKey)
    const g = gesture.current
    if (!g) {
      if (tool === 'eraser') setEraseHover(hitAt(e.clientX, e.clientY, true))
      if (playing) setUsable(tool === 'select' && !!usableAt(document.elementFromPoint(e.clientX, e.clientY)))
      return
    }
    const s = gestureStep(g, e)
    switch (g.type) {
      case 'erase': {
        const hit = hitAt(e.clientX, e.clientY, g.broad)
        if (hit && !g.ids.has(hit)) {
          g.ids.add(hit)
          setPreview(removeIds(g.base, [...g.ids]))
        }
        return
      }
      case 'radius': {
        const o = g.base.objects.find((x) => x.id === g.id)
        const t = g.base.tokens.find((x) => x.id === g.id)
        const c = o ?? t
        if (!c) return
        const dist = Math.hypot(p.x - c.x, p.y - c.y)
        if (g.field === 'size') {
          // The handle sits on the token's corner: half the footprint along the diagonal.
          const raw = (dist / Math.SQRT2) * 2
          const size = Math.max(0.25, s ? Math.max(0.5, Math.round(raw * 2) / 2) : Math.round(raw * 100) / 100)
          setPreview(patchObject(g.base, g.id, { size }))
          return
        }
        const v = Math.max(0.5, s ? Math.round(dist / Math.max(0.5, s)) * Math.max(0.5, s) : Math.round(dist * 100) / 100)
        setPreview(patchObject(g.base, g.id, { [g.field]: v }))
        return
      }
      case 'doorEnd': {
        const o = g.base.objects.find((x) => x.id === g.id)
        if (o?.kind !== 'door') return
        setPreview(patchObject(g.base, g.id, moveDoorEnd(o, g.side, doorEndSpot(g.base, o, p, s))))
        return
      }
      case 'pan':
        setView({ ...g.view, x: g.view.x + e.clientX - g.start.x, y: g.view.y + e.clientY - g.start.y })
        return
      case 'move': {
        let dx = snapTo(p.x - g.start.x, s)
        let dy = snapTo(p.y - g.start.y, s)
        // Shift keeps the move on one axis.
        if (e.shiftKey && Math.abs(p.x - g.start.x) < Math.abs(p.y - g.start.y)) dx = 0
        else if (e.shiftKey) dy = 0
        const only = g.ids.length === 1 ? g.base.objects.find((x) => x.id === g.ids[0]) : undefined
        if (only && !only.locked && (only.kind === 'door' || only.kind === 'light')) {
          // A few pixels of slack, so a click never nudges it.
          if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) < px(4)) return
          g.moved = true
          const at = { x: only.x + p.x - g.start.x, y: only.y + p.y - g.start.y }
          setPreview(patchObject(g.base, only.id, only.kind === 'door' ? placeDoor(g.base, at, s, only) : offWall(g.base, snapPoint(at, s), at)))
          return
        }
        if (!dx && !dy && !g.moved) return
        g.moved = true
        let next = moveIds(g.base, g.ids, dx, dy, !!s)
        // Dragging a player token reveals what it sees along the way.
        if (next.fog.enabled && g.ids.some((id) => next.tokens.find((t) => t.id === id)?.player)) {
          const explored = explore((preview ?? g.base).fog.explored, computeSight(next).visible)
          next = { ...next, fog: { ...next.fog, explored } }
        }
        setPreview(next)
        return
      }
      case 'rotate': {
        const o = g.base.objects.find((x) => x.id === g.id)!
        let deg = (Math.atan2(p.y - o.y, p.x - o.x) * 180) / Math.PI + 90
        deg = snapTo(deg, e.shiftKey ? 15 : 1)
        deg = ((deg % 360) + 360) % 360
        setPreview(replace(g.base, { ...o, rotation: deg }))
        return
      }
      case 'resize': {
        const o = g.base.objects.find((x) => x.id === g.id)!
        const to = resizeBox(o, localBox(o), g.handle, snapPoint(p, s && !o.rotation ? s : 0), e)
        setPreview(replace(g.base, resized(o, to.w, to.h, to.center)))
        return
      }
      case 'vertex': {
        const o = g.base.objects.find((x) => x.id === g.id)!
        if (!isShaped(o) || o.shape.type !== 'path') return
        const local = toLocal(o, snapPoint(p, s && !o.rotation ? s : 0))
        const points = o.shape.points.map((pt, i) => (i === g.index ? { ...pt, ...local } : pt))
        setPreview(replace(g.base, { ...o, shape: { ...o.shape, points } }))
        return
      }
      case 'edge': {
        const { field, start } = g
        const vertical = field === 'rows' || field === 'top'
        const pixels = (vertical ? e.clientY - start.y : e.clientX - start.x) * (field === 'left' || field === 'top' ? -1 : 1)
        setPreview(moveEdge(doc, field, Math.round(pixels / (field === 'density' ? 8 : initial.s))))
        return
      }
      case 'stencil': {
        const { base, start } = g
        if (g.handle !== undefined) {
          const o = stampObject(base)
          const to = resizeBox(o, localBox(o), g.handle, snapPoint(p, s && !base.rotation ? s : 0), e)
          const next = resized(o, to.w, to.h, to.center)
          if (isShaped(next)) setStamp({ x: next.x, y: next.y, rotation: next.rotation, shape: next.shape })
        } else if (g.rotate) {
          const angle = ((Math.atan2(p.y - base.y, p.x - base.x) - Math.atan2(start.y - base.y, start.x - base.x)) * 180) / Math.PI
          setStamp({ ...base, rotation: snapTo(base.rotation + angle, e.shiftKey ? 15 : 1) })
        } else setStamp({ ...base, x: base.x + snapTo(p.x - start.x, s), y: base.y + snapTo(p.y - start.y, s) })
        return
      }
      case 'shape':
        // A zone is a click until the pointer really moves.
        if (g.zone && !drawing && Math.hypot(p.x - g.start.x, p.y - g.start.y) < px(6)) return
        setDrawing(drawBox(g.zone ? snapPoint(g.start, s) : g.start, snapPoint(p, s), e))
        return
      case 'freehand':
        g.points.push(p)
        setStroke([...g.points])
        return
      case 'pen':
        return
      case 'ruler':
        setRuler((r) => (r ? { ...r, end: p, cells: traceCell(r.cells, cellOf(p), e.shiftKey) } : r))
        return
      case 'marquee':
        setMarquee({ a: g.start, b: p })
        return
    }
  }

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current
    setAdjusting(null)
    gesture.current = null
    lastMove.current = null
    if (!g) return
    const st = useMapUI.getState()
    switch (g.type) {
      case 'move':
        if (g.moved && preview) commit(withExplored(preview))
        break
      case 'erase':
        if (g.ids.size) {
          commit(removeIds(g.base, [...g.ids]))
          select(st.selected.filter((id) => !g.ids.has(id)))
        }
        break
      case 'radius': {
        if (!preview) break
        let next = preview
        // A resized token re-snaps so its footprint covers whole cells.
        const t = g.field === 'size' ? next.tokens.find((x) => x.id === g.id) : undefined
        if (t && step('token', e)) next = patchObject(next, t.id, snapToken(t, t.size))
        commit(next.tokens.some((x) => x.id === g.id && x.player) ? withExplored(next) : next)
        break
      }
      case 'edge':
      case 'rotate':
      case 'resize':
      case 'vertex':
      case 'doorEnd':
        if (preview) commit(preview)
        break
      case 'pen': {
        // Dragging draws one stretch of wall: from where the button went down to where it came up.
        const end = snapPoint(toMap(e), step(tool, e))
        if (pen && Math.hypot(end.x - g.from.x, end.y - g.from.y) >= Math.max(0.25, px(12))) penDown(pen.kind, end)
        gesture.current = null
        break
      }
      case 'shape': {
        setDrawing(null)
        if (g.zone) {
          addZone(drawing, g.start)
          break
        }
        if (!drawing) break
        const box = boxOf(drawing)
        if (box.w < 0.1 || box.h < 0.1) break
        const { w, h } = box
        const shape = st.shape === 'ellipse' ? { type: 'ellipse' as const, rx: w / 2, ry: h / 2 } : { type: 'rect' as const, w, h }
        draw({ ...box.center, shape, rotation: 0 })
        break
      }
      case 'freehand': {
        setStroke(null)
        const pts = simplify(g.points, Math.max(0.025, px(1)))
        if (terrain) {
          commit(paintTerrain(doc, pts, ui.brushWidth, ui.tool === 'wipe' ? null : ui.fill, ui.activeLayer))
          setAnchor(pts.at(-1) ?? null)
          break
        }
        const o = pts[0]
        const points = pts.map((q) => ({ x: q.x - o.x, y: q.y - o.y }))
        if (ui.tool === 'note') {
          if (points.length === 1) points.push({ x: 0.001, y: 0 })
          commit(
            addObject(
              doc,
              { kind: 'path', x: o.x, y: o.y, shape: { type: 'path', points, closed: false }, stroke: { width: st.stroke.width, color: st.stroke.color } },
              st.activeLayer,
            ).doc,
          )
        } else if (points.length >= 3) draw(centerStamp({ x: o.x, y: o.y, shape: { type: 'path', points, closed: true } }))
        break
      }
      case 'marquee': {
        const m = marquee
        setMarquee(null)
        if (!m) break
        const x0 = Math.min(m.a.x, m.b.x)
        const x1 = Math.max(m.a.x, m.b.x)
        const y0 = Math.min(m.a.y, m.b.y)
        const y1 = Math.max(m.a.y, m.b.y)
        const hits = [
          ...doc.objects.filter((o) => {
            if (o.kind === 'room') return false
            const b = worldBox(o)
            return b.x >= x0 && b.y >= y0 && b.x + b.w <= x1 && b.y + b.h <= y1
          }),
          ...doc.tokens.filter((t) => t.x >= x0 && t.x <= x1 && t.y >= y0 && t.y <= y1),
        ].map((o) => o.id)
        select(g.add ? [...new Set([...st.selected, ...hits])] : hits)
        break
      }
    }
    setPreview(null)
  }

  // Dropping image files imports them into media/ and places them.
  const onDrop = async (e: DragEvent) => {
    if (playing) return
    const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/'))
    if (!files.length) return
    e.preventDefault()
    const p = toMap(e)
    let next = doc
    const ids: string[] = []
    for (const [i, file] of files.entries()) {
      const src = await api.importMedia(window.maquest.pathForFile(file))
      const bitmap = await createImageBitmap(file).catch(() => null)
      const w = Math.min(doc.grid.cols, Math.max(1, (bitmap?.width ?? doc.grid.size * 4) / doc.grid.size))
      const h = bitmap ? (w * bitmap.height) / bitmap.width : w
      const r = addObject(next, { kind: 'image', src, x: p.x + i, y: p.y + i, w, h }, useMapUI.getState().activeLayer)
      next = r.doc
      ids.push(r.id)
    }
    commit(next)
    select(ids)
  }

  const right = v.x + shown.grid.cols * v.s,
    bottom = v.y + shown.grid.rows * v.s
  const rotateY = stamp ? localBox(stampObject(stamp)).y - px(26) : 0
  const cursorStyle =
    tool === 'pan'
      ? 'grab'
      : tool === 'select'
        ? playing && usable
          ? 'pointer'
          : 'default'
        : tool === 'eraser'
          ? eraseHover
            ? 'pointer'
            : 'cell'
          : 'crosshair'
  /** What the terrain brush paints with, so a stroke already looks like the ground it leaves. */
  const paint = doc.ink && !ui.fill.texture ? { texture: 'sand' } : ui.fill
  const paintPattern = tool === 'brush' && stroke ? texturePattern(paint, mediaUrl, 'brush-', doc.ink) : null

  return (
    <div
      ref={host}
      tabIndex={-1}
      data-map-viewport
      className="absolute inset-0 overflow-hidden bg-app outline-none select-none"
      style={{ cursor: cursorStyle, touchAction: 'none' }}
      onPointerDown={onPointerDown}
      onMouseDown={(e) => {
        // Right click while drawing or dragging with the left button held: pointerdown only fires for the first button.
        if (e.button === 2 && (gesture.current || pen || ruler || drawing || stroke)) {
          cancel()
          cancelled.current = true
        }
      }}
      onPointerMove={onPointerMove}
      onPointerCancel={cancel}
      onPointerUp={onPointerUp}
      onPointerLeave={() => {
        setCursor(null)
        setEraseHover(null)
      }}
      onDoubleClick={(e) => {
        if (pen) return finishPen(false)
        // Double-clicking a door opens or closes it.
        const target = tool === 'select' && e.target instanceof Element ? e.target : null
        const id = target?.closest('[data-kind="door"]')?.getAttribute('data-id')
        const d = playing ? usableAt(target) : id ? doc.objects.find((o) => o.id === id) : undefined
        if (d?.kind === 'door') commit(withExplored(patchObject(doc, d.id, { open: !d.open })))
      }}
      onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
      onDrop={(e) => void onDrop(e)}
      onContextMenu={openMenu}
    >
      {view && (
        <svg className="absolute inset-0 h-full w-full" role="img" aria-label="Map">
          <g transform={`translate(${v.x} ${v.y}) scale(${v.s})`}>
            {/* Map frame shadow so the map edge reads against the app background. */}
            <rect width={shown.grid.cols} height={shown.grid.rows} fill="none" stroke="black" strokeOpacity={0.5} strokeWidth={px(1)} />
            {content}
            {!playing && <Outside cols={shown.grid.cols} rows={shown.grid.rows} />}
            {paintPattern && <defs>{toReact(paintPattern)}</defs>}
            <Overlays
              doc={shown}
              px={px}
              // Things players use have their buttons around them; only tokens are marked.
              selected={playing ? ui.selected.filter((id) => doc.tokens.some((t) => t.id === id)) : ui.selected}
              selectedObject={playing ? undefined : selectedObject}
              selectedToken={!playing && tool !== 'eraser' ? selectedToken : undefined}
              eraseHover={tool === 'eraser' ? eraseHover : null}
              pen={pen}
              cursor={cursor}
              drawing={drawing && { ...drawing, ellipse: ui.shape === 'ellipse', subtract: ui.tool === 'solid', zone: ui.tool === 'light' }}
              stroke={
                stroke && {
                  points: stroke,
                  brush: terrain || ui.tool === 'note',
                  width: terrain ? ui.brushWidth : ui.stroke.width,
                  ...(tool === 'brush' ? { paint: paintPattern ? `url(#${textureId(paint, 'brush-')})` : (paint.color ?? '#6b8f4e') } : {}),
                }
              }
              marquee={marquee}
              ruler={ruler}
              doorGhost={
                tool === 'door' && cursor && !gesture.current && !doc.objects.some((o) => o.kind === 'door' && insideBox(doc, o.id, cursor))
                  ? placeDoor(doc, cursor, snapOf('door'))
                  : null
              }
            />
            {drawing && (
              <g transform={`translate(${drawing.b.x} ${drawing.b.y}) scale(${px(1)})`} pointerEvents="none">
                <rect x={10} y={-32} width={90} height={24} rx={6} fill="var(--color-panel)" />
                <text x={55} y={-16} fill="var(--color-fg)" className="text-xs tabular" textAnchor="middle">
                  {Number(Math.abs(drawing.a.x - drawing.b.x).toFixed(1))} × {Number(Math.abs(drawing.a.y - drawing.b.y).toFixed(1))}
                </text>
              </g>
            )}
            {stamp && (
              <g transform={transformOf(stamp)} data-stencil="">
                <path
                  d={shapeD(stamp.shape)}
                  stroke={ACCENT}
                  strokeWidth={px(2)}
                  strokeDasharray={px(6) + ' ' + px(4)}
                  fill={ACCENT}
                  fillOpacity={0.15}
                  style={{ cursor: 'move' }}
                />
                <path d={`M0 ${rotateY}v${px(26)}`} stroke={ACCENT} strokeWidth={px(2)} />
                {gripPoints(localBox(stampObject(stamp))).map(([x, y], i) => (
                  <Grip key={i} data-stamp-resize={i} x={x} y={y} index={i} px={px} />
                ))}
                <circle data-stamp-rotate="" cy={rotateY} r={px(9)} fill="var(--color-panel)" stroke={ACCENT} strokeWidth={px(2)} style={{ cursor: 'grab' }} />
              </g>
            )}
            {terrain && cursor && (
              <g pointerEvents="none">
                <circle cx={cursor.x} cy={cursor.y} r={ui.brushWidth / 2} fill="none" stroke="var(--color-panel)" strokeWidth={px(2)} />
                <circle cx={cursor.x} cy={cursor.y} r={ui.brushWidth / 2} fill="none" stroke={ACCENT} strokeWidth={px(1)} />
                {shift && anchor && !stroke && (
                  <g
                    data-brush-guide=""
                    transform={`translate(${anchor.x} ${anchor.y}) rotate(${(Math.atan2(cursor.y - anchor.y, cursor.x - anchor.x) * 180) / Math.PI})`}
                  >
                    <path
                      d={`M0 0H${Math.hypot(cursor.x - anchor.x, cursor.y - anchor.y)}`}
                      stroke={ACCENT}
                      strokeWidth={ui.brushWidth}
                      strokeOpacity={0.3}
                      strokeLinecap="round"
                    />
                    <path
                      d={`M0 0H${Math.hypot(cursor.x - anchor.x, cursor.y - anchor.y)}l${px(-9)} ${px(-6)}m0 ${px(12)}l${px(9)} ${px(-6)}`}
                      fill="none"
                      stroke={ACCENT}
                      strokeWidth={px(2)}
                    />
                  </g>
                )}
              </g>
            )}
          </g>
        </svg>
      )}
      {view &&
        !playing &&
        !stamp &&
        (
          [
            ['left', 'Extend to the left', v.x - 6, (v.y + bottom) / 2, `↔ ${shown.grid.cols}`],
            ['top', 'Extend upwards', (v.x + right) / 2 - 25, v.y - 34, `↕ ${shown.grid.rows}`],
            ['cols', 'Map width', right + 6, (v.y + bottom) / 2, `↔ ${shown.grid.cols}`],
            ['rows', 'Map height', (v.x + right) / 2 - 25, bottom + 6, `↕ ${shown.grid.rows}`],
            ['density', 'Grid density', Math.max(v.x, right - 104), bottom + (right - v.x < 270 ? 38 : 6), `Grid · ${shown.grid.cols} × ${shown.grid.rows}`],
          ] as const
        ).map(([field, label, left, top, text]) => (
          <button
            type="button"
            key={field}
            aria-label={label}
            title={label + ' · Drag or use arrow keys'}
            className={cn(
              floating,
              'absolute h-7 px-2 tabular text-xs text-fg-muted hover:text-accent-text focus-visible:outline-accent',
              field === 'rows' || field === 'top' ? 'cursor-ns-resize' : 'cursor-ew-resize',
              field === 'left' && '-translate-x-full',
            )}
            style={{ left, top }}
            onPointerDown={(e) => {
              e.stopPropagation()
              if (e.button !== 0) return
              host.current?.setPointerCapture(e.pointerId)
              setAdjusting(field)
              gesture.current = { type: 'edge', field, start: { x: e.clientX, y: e.clientY } }
            }}
            onKeyDown={(e) => {
              if (!e.key.startsWith('Arrow')) return
              e.preventDefault()
              e.stopPropagation()
              const grow = field === 'left' ? 'ArrowLeft' : field === 'density' || field === 'cols' ? 'ArrowRight' : 'ArrowUp'
              commit(moveEdge(doc, field, e.key === 'ArrowUp' || e.key === grow ? 1 : -1))
            }}
          >
            {text}
          </button>
        ))}
      {view && isThing(selectedObject) && !preview && !stamp && tool !== 'eraser' && (
        <ThingMenu
          key={selectedObject.id}
          thing={selectedObject}
          playing={playing}
          at={{ x: v.x + selectedObject.x * v.s, y: v.y + selectedObject.y * v.s }}
          scale={v.s}
          onEnter={() => setCursor(null)}
          onChange={(patch) => commit(withExplored(patchObject(doc, selectedObject.id, patch)))}
        />
      )}
      {stamp && (
        <div className={cn(floating, 'absolute bottom-16 left-1/2 -translate-x-1/2 flex items-center gap-2 p-1.5')} onPointerDown={(e) => e.stopPropagation()}>
          <span className="px-2 text-xs tabular text-fg-muted">Drag to move · {stamp.rotation}°</span>
          <Button onClick={cancel}>Cancel</Button>
          <Button variant="primary" onClick={() => draw(stamp)}>
            Apply
          </Button>
        </div>
      )}
    </div>
  )
}

const flip = (base: number, e: { ctrlKey: boolean; metaKey: boolean }) => (e.ctrlKey || e.metaKey ? (base ? 0 : 1) : base)
/** A tool's snap step; Ctrl flips snapping off (or on, for tools that place freely). */
const step = (t: string, e: { ctrlKey: boolean; metaKey: boolean }) => flip(snapOf(t), e)

function centerStamp(input: Point & { shape: Extract<Stamp['shape'], { type: 'path' }> }): Stamp {
  const box = localBox({ ...input, id: '', kind: 'room', op: 'add', rotation: 0, layers: [] })
  const x = box.x + box.w / 2,
    y = box.y + box.h / 2
  return { x: input.x + x, y: input.y + y, rotation: 0, shape: { ...input.shape, points: input.shape.points.map((p) => ({ ...p, x: p.x - x, y: p.y - y })) } }
}

const stampObject = (stamp: Stamp): MapObject => ({ ...stamp, kind: 'room', op: 'add', id: '', layers: [] })

/** The rectangle a drag draws: Shift keeps it square, Alt grows it from the center. */
function drawBox(start: Point, to: Point, e: Mods): { a: Point; b: Point } {
  let dx = to.x - start.x
  let dy = to.y - start.y
  if (e.shiftKey) {
    const length = Math.max(Math.abs(dx), Math.abs(dy))
    dx = (Math.sign(dx) || 1) * length
    dy = (Math.sign(dy) || 1) * length
  }
  return { a: e.altKey ? { x: start.x - dx, y: start.y - dy } : start, b: { x: start.x + dx, y: start.y + dy } }
}

const boxOf = ({ a, b }: { a: Point; b: Point }) => ({
  w: Math.abs(b.x - a.x),
  h: Math.abs(b.y - a.y),
  center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
})

/** Resize handles around a box, clockwise: corners 0–3 from the top left, then sides 4–7 from the top. */
const gripPoints = (b: { x: number; y: number; w: number; h: number }): [number, number][] => [
  [b.x, b.y],
  [b.x + b.w, b.y],
  [b.x + b.w, b.y + b.h],
  [b.x, b.y + b.h],
  [b.x + b.w / 2, b.y],
  [b.x + b.w, b.y + b.h / 2],
  [b.x + b.w / 2, b.y + b.h],
  [b.x, b.y + b.h / 2],
]

/**
 * New size of a box whose handle is dragged to `p`, as in graphics apps: the opposite side stays put, Shift keeps the
 * proportions and Alt resizes around the center.
 */
function resizeBox(o: { x: number; y: number; rotation?: number }, b: { x: number; y: number; w: number; h: number }, handle: number, p: Point, e: Mods) {
  const [gx, gy] = gripPoints(b)[handle]
  const mid = { x: b.x + b.w / 2, y: b.y + b.h / 2 }
  // Which way the handle points: -1, 0 or 1 per axis.
  const sx = Math.sign(Math.round((gx - mid.x) * 1e6))
  const sy = Math.sign(Math.round((gy - mid.y) * 1e6))
  const local = toLocal(o, p)
  const from = { x: e.altKey ? mid.x : gx - sx * b.w, y: e.altKey ? mid.y : gy - sy * b.h }
  const grow = e.altKey ? 2 : 1
  let w = sx ? Math.max(0.1, (local.x - from.x) * sx * grow) : b.w
  let h = sy ? Math.max(0.1, (local.y - from.y) * sy * grow) : b.h
  if (e.shiftKey) {
    const k = sx && sy ? Math.max(w / b.w, h / b.h) : sx ? w / b.w : h / b.h
    w = b.w * k
    h = b.h * k
  }
  const at = e.altKey ? mid : { x: sx ? from.x + (sx * w) / 2 : mid.x, y: sy ? from.y + (sy * h) / 2 : mid.y }
  return { w, h, center: toWorld(o, at) }
}

/** The map with one of its edges moved out by `n` cells (or denser by `n` columns). */
function moveEdge(doc: MapDoc, edge: Edge, n: number): MapDoc {
  if (edge === 'density') return regrid(doc, Math.max(1, Math.min(500, doc.grid.cols + n)))
  return extendMap(doc, { [({ cols: 'right', rows: 'bottom', left: 'left', top: 'top' } as const)[edge]]: n })
}

type DoorObject = Extract<MapObject, { kind: 'door' }>

/** Walls as they are without one of the doors, so moving it can put it back where it was. */
const wallsWithout = (doc: MapDoc, id?: string) =>
  wallGeometry(
    doc,
    visibleObjects(doc).filter((o) => o.id !== id),
  )

/** Where a door lands near `p`: on a wall, across a passage, or (away from walls) where the pointer is. */
function placeDoor(doc: MapDoc, p: Point, s: number, door?: DoorObject): DoorSpot {
  // Without snapping a door that is moved goes exactly where it is dragged.
  const spot = door && !s ? null : doorSpot(wallsWithout(doc, door?.id), p, doc.style.wall.width, !!s)
  if (!spot) return { ...snapPoint(p, s ? 0.5 : 0), rotation: door?.rotation ?? 0 }
  // A door has no front in the snap, so keep the way it was facing.
  const turned = door ? Math.abs(((spot.rotation - door.rotation + 540) % 360) - 180) > 90 : false
  return { ...spot, rotation: turned ? (spot.rotation + 180) % 360 : spot.rotation }
}

/** Where the dragged end of a door goes: the face of a wall it reaches, else the half grid. */
function doorEndSpot(doc: MapDoc, door: DoorObject, p: Point, s: number): Point {
  if (!s) return p
  const near = nearestWall(wallsWithout(doc, door.id), p, 0.35)
  if (!near) return snapPoint(p, 0.5)
  const angle = Math.atan2(p.y - door.y, p.x - door.x)
  const lean = Math.abs(Math.sin(angle - (near.rotation * Math.PI) / 180))
  // Along its own wall a door grows in half cells; across, it stops at the face of the wall it meets.
  if (lean < 0.35) {
    const q = snapPoint(near, 0.5)
    return Math.hypot(q.x - near.x, q.y - near.y) < 0.3 ? q : near
  }
  const back = doc.style.wall.width / 2 / lean
  return { x: near.x - Math.cos(angle) * back, y: near.y - Math.sin(angle) * back }
}

/** A lamp on a wall line would shine into the rock; put it on the pointer's side. */
function offWall(doc: MapDoc, at: Point, pointer: Point): Point {
  const near = nearestWall(wallsWithout(doc), at, 0.3)
  if (!near) return at
  const rad = (near.rotation * Math.PI) / 180
  const normal = { x: -Math.sin(rad), y: Math.cos(rad) }
  const side = (pointer.x - near.x) * normal.x + (pointer.y - near.y) * normal.y < 0 ? -1 : 1
  return { x: Math.round((near.x + normal.x * side * 0.35) * 100) / 100, y: Math.round((near.y + normal.y * side * 0.35) * 100) / 100 }
}

/** Painted terrain covers the map; the eraser only takes it when the stroke starts on it. */
function isBroad(d: MapDoc, id: string) {
  return d.objects.find((o) => o.id === id)?.kind === 'area'
}

/** Whether a point lies in an object's (rotated) box or a token's footprint. */
function insideBox(d: MapDoc, id: string, p: Point) {
  const o = d.objects.find((x) => x.id === id)
  if (o) {
    const b = localBox(o)
    const l = toLocal(o, p)
    const pad = 0.15
    return l.x >= b.x - pad && l.x <= b.x + b.w + pad && l.y >= b.y - pad && l.y <= b.y + b.h + pad
  }
  const t = d.tokens.find((x) => x.id === id)
  return !!t && Math.abs(p.x - t.x) <= t.size / 2 && Math.abs(p.y - t.y) <= t.size / 2
}

/** Dims everything outside the map's rectangle: the GM sees what lies there, players never do. */
function Outside({ cols, rows }: { cols: number; rows: number }) {
  const far = 1e5
  return (
    <path
      d={`M${-far} ${-far}H${far}V${far}H${-far}Z M0 0V${rows}H${cols}V0Z`}
      fill="var(--color-app)"
      fillOpacity={0.72}
      fillRule="evenodd"
      pointerEvents="none"
    />
  )
}

function replace(doc: MapDoc, o: MapObject): MapDoc {
  return { ...doc, objects: doc.objects.map((x) => (x.id === o.id ? o : x)) }
}

/** The object with a new local size, centered on `center`. */
function resized(o: MapObject, w: number, h: number, center: Point): MapObject {
  const at = { x: center.x, y: center.y }
  if (o.kind === 'image') return { ...o, ...at, w, h }
  // Labels keep their anchor; the box height is the text size.
  if (o.kind === 'label') return { ...o, size: Math.max(0.1, Math.round(h * 100) / 100) }
  if (!isShaped(o)) return o
  const s = o.shape
  if (s.type === 'rect') return { ...o, ...at, shape: { ...s, w, h } } as MapObject
  if (s.type === 'ellipse') return { ...o, ...at, shape: { ...s, rx: w / 2, ry: h / 2 } } as MapObject
  // Paths scale their points about the box.
  const b = localBox(o)
  const sx = w / b.w
  const sy = h / b.h
  const scale = (p: PathPoint): PathPoint => ({
    x: (p.x - b.x - b.w / 2) * sx,
    y: (p.y - b.y - b.h / 2) * sy,
    ...(p.in ? { in: { x: p.in.x * sx, y: p.in.y * sy } } : {}),
    ...(p.out ? { out: { x: p.out.x * sx, y: p.out.y * sy } } : {}),
  })
  return { ...o, ...at, shape: { ...s, points: s.points.map(scale), holes: s.holes?.map((r) => r.map(scale)) } } as MapObject
}

type OverlayProps = {
  doc: MapDoc
  px: (n: number) => number
  selected: string[]
  selectedObject?: MapObject
  selectedToken?: Token
  eraseHover: string | null
  pen: Pen | null
  cursor: Point | null
  drawing: { a: Point; b: Point; ellipse: boolean; subtract: boolean; zone: boolean } | null
  stroke: { points: Point[]; brush: boolean; width: number; paint?: string } | null
  marquee: { a: Point; b: Point } | null
  ruler: Ruler | null
  doorGhost: DoorSpot | null
}

function Overlays({ doc, px, selected, selectedObject, selectedToken, eraseHover, pen, cursor, drawing, stroke, marquee, ruler, doorGhost }: OverlayProps) {
  const thin = { vectorEffect: 'non-scaling-stroke' as const, strokeWidth: 1.5 }
  const boxes = selected.flatMap((id) => {
    const o = doc.objects.find((x) => x.id === id)
    // Space has no box of its own: the outline of a drawing is not a thing to grab.
    if (o?.kind === 'room') return []
    if (o) {
      const b = localBox(o)
      const pad = px(3)
      return [
        <rect
          key={id}
          transform={transformOf(o)}
          x={b.x - pad}
          y={b.y - pad}
          width={b.w + pad * 2}
          height={b.h + pad * 2}
          fill="none"
          stroke={ACCENT}
          strokeDasharray="4 3"
          {...thin}
          pointerEvents="none"
        />,
      ]
    }
    const t = doc.tokens.find((x) => x.id === id)
    return t ? [<circle key={id} cx={t.x} cy={t.y} r={t.size * 0.42 + px(4)} fill="none" stroke={ACCENT} {...thin} pointerEvents="none" />] : []
  })
  const handle = px(5)
  let handles: ReactNode = null
  const o = selectedObject
  if (o && !o.locked && o.kind !== 'room') {
    const b = localBox(o)
    const rotY = b.y - px(22)
    const resizable = o.kind === 'image' || o.kind === 'label' || (isShaped(o) && o.kind !== 'wall') || (isShaped(o) && o.shape.type !== 'path')
    const path = isShaped(o) && o.shape.type === 'path' ? o.shape : null
    handles = (
      <g transform={transformOf(o)}>
        {o.kind !== 'light' && o.kind !== 'door' && (
          <>
            <line x1={0} y1={b.y} x2={0} y2={rotY} stroke={ACCENT} {...thin} pointerEvents="none" />
            <circle data-handle="rotate" cx={0} cy={rotY} r={handle} fill="white" stroke={ACCENT} {...thin} style={{ cursor: 'grab' }} />
          </>
        )}
        {resizable &&
          (!path || o.kind === 'zone') &&
          gripPoints(b)
            .slice(0, o.kind === 'label' ? 4 : 8)
            .map(([x, y], i) => <Grip key={i} data-handle={`resize-${i}`} x={x} y={y} index={i} px={px} />)}
        {path &&
          o.kind !== 'zone' &&
          path.points.map((p, i) => (
            <g key={i}>
              <rect
                data-handle={`pt-${i}`}
                x={p.x - handle}
                y={p.y - handle}
                width={handle * 2}
                height={handle * 2}
                fill="white"
                stroke={ACCENT}
                {...thin}
                style={{ cursor: 'move' }}
              />
            </g>
          ))}
        {o.kind === 'door' &&
          ([-1, 1] as const).map((side) => (
            <circle
              key={side}
              data-handle={`door-${side < 0 ? 'a' : 'b'}`}
              cx={(side * o.width) / 2}
              cy={0}
              r={handle}
              fill="white"
              stroke={ACCENT}
              {...thin}
              style={{ cursor: 'move' }}
            />
          ))}
      </g>
    )
    if (o.kind === 'light')
      handles = (
        <g>
          <RadiusHandle at={o} r={o.radius} angle={-45} field="radius" label={`Reach ${formatDistance(o.radius, doc.grid)}`} color="#ffd27a" dashed px={px} />
        </g>
      )
  }
  const t = selectedToken
  if (t) {
    const half = t.size / 2
    handles = (
      <g>
        <rect x={t.x - half} y={t.y - half} width={t.size} height={t.size} fill="none" stroke={ACCENT} strokeDasharray="4 3" {...thin} pointerEvents="none" />
        <rect
          data-handle="radius-size"
          x={t.x + half - handle}
          y={t.y + half - handle}
          width={handle * 2}
          height={handle * 2}
          fill="white"
          stroke={ACCENT}
          {...thin}
          style={{ cursor: 'nwse-resize' }}
        >
          <title>{`Size: ${t.size} cells`}</title>
        </rect>
      </g>
    )
  }
  let eraseMark: ReactNode = null
  if (eraseHover) {
    const eo = doc.objects.find((x) => x.id === eraseHover)
    const et = doc.tokens.find((x) => x.id === eraseHover)
    const red = { fill: '#dc2626', fillOpacity: 0.12, stroke: '#dc2626', ...thin, pointerEvents: 'none' as const }
    if (eo) {
      const b = localBox(eo)
      eraseMark = <rect transform={transformOf(eo)} x={b.x - px(3)} y={b.y - px(3)} width={b.w + px(6)} height={b.h + px(6)} {...red} />
    } else if (et) eraseMark = <circle cx={et.x} cy={et.y} r={et.size * 0.42 + px(4)} {...red} />
  }

  let penPreview: ReactNode = null
  if (pen) {
    const pts = cursor ? [...pen.points, { x: cursor.x, y: cursor.y }] : pen.points
    penPreview = (
      <g pointerEvents="none">
        <path d={pointsD(pts, false)} fill="none" stroke={ACCENT} {...thin} />
        {pen.points.map((p, i) => (
          <rect key={i} x={p.x - px(3)} y={p.y - px(3)} width={px(6)} height={px(6)} fill={i ? 'white' : ACCENT} stroke={ACCENT} {...thin} />
        ))}
      </g>
    )
  }

  return (
    <g>
      {boxes}
      {eraseMark}
      {handles}
      {penPreview}
      {drawing &&
        (() => {
          const x = Math.min(drawing.a.x, drawing.b.x)
          const y = Math.min(drawing.a.y, drawing.b.y)
          const w = Math.abs(drawing.b.x - drawing.a.x)
          const h = Math.abs(drawing.b.y - drawing.a.y)
          const color = drawing.subtract ? 'var(--color-danger)' : ACCENT
          return drawing.ellipse && !drawing.zone ? (
            <ellipse
              cx={x + w / 2}
              cy={y + h / 2}
              rx={w / 2}
              ry={h / 2}
              fill={color}
              fillOpacity={0.15}
              stroke={color}
              strokeDasharray="5 3"
              {...thin}
              pointerEvents="none"
            />
          ) : (
            <rect x={x} y={y} width={w} height={h} fill={color} fillOpacity={0.15} stroke={color} strokeDasharray="5 3" {...thin} pointerEvents="none" />
          )
        })()}
      {stroke && (
        <polyline
          points={stroke.points.map((p) => `${p.x},${p.y}`).join(' ')}
          fill="none"
          stroke={stroke.paint ?? ACCENT}
          strokeOpacity={stroke.brush && !stroke.paint ? 0.6 : 1}
          strokeWidth={stroke.brush ? stroke.width : px(1.5)}
          strokeLinecap="round"
          strokeLinejoin="round"
          pointerEvents="none"
        />
      )}
      {marquee && (
        <rect
          x={Math.min(marquee.a.x, marquee.b.x)}
          y={Math.min(marquee.a.y, marquee.b.y)}
          width={Math.abs(marquee.b.x - marquee.a.x)}
          height={Math.abs(marquee.b.y - marquee.a.y)}
          fill={ACCENT}
          fillOpacity={0.08}
          stroke={ACCENT}
          {...thin}
          pointerEvents="none"
        />
      )}
      {doorGhost && (
        <g transform={transformOf(doorGhost)} pointerEvents="none" opacity={0.7}>
          <rect x={-(doorGhost.width ?? 1) / 2} y={-0.12} width={doorGhost.width ?? 1} height={0.24} fill="#8a5a2b" stroke={ACCENT} {...thin} />
        </g>
      )}
      {ruler && <RulerOverlay ruler={ruler} doc={doc} px={px} />}
    </g>
  )
}

const GRIP_CURSORS = ['nwse-resize', 'nesw-resize', 'nwse-resize', 'nesw-resize', 'ns-resize', 'ew-resize', 'ns-resize', 'ew-resize']

/** A square resize handle (see `gripPoints`). */
function Grip({ x, y, index, px, ...data }: { x: number; y: number; index: number; px: (n: number) => number; [data: `data-${string}`]: string | number }) {
  const r = px(index < 4 ? 5 : 4)
  return (
    <rect
      {...data}
      x={x - r}
      y={y - r}
      width={r * 2}
      height={r * 2}
      fill="white"
      stroke={ACCENT}
      vectorEffect="non-scaling-stroke"
      strokeWidth={1.5}
      style={{ cursor: GRIP_CURSORS[index] }}
    />
  )
}

/** A ring around a point with a handle on it; dragging the handle sets the ring's radius (see the `radius` gesture). */
function RadiusHandle({
  at,
  r,
  angle,
  field,
  label,
  color,
  dashed,
  ring = true,
  px,
}: {
  at: Point
  r: number
  angle: number
  field: string
  label: string
  color: string
  dashed?: boolean
  ring?: boolean
  px: (n: number) => number
}) {
  const a = (angle * Math.PI) / 180
  const hx = at.x + Math.cos(a) * r
  const hy = at.y + Math.sin(a) * r
  const thin = { vectorEffect: 'non-scaling-stroke' as const, strokeWidth: 1.5 }
  return (
    <g>
      {ring && r > 0 && (
        <circle cx={at.x} cy={at.y} r={r} fill="none" stroke={color} strokeDasharray={dashed ? '6 4' : undefined} {...thin} pointerEvents="none" />
      )}
      {!ring && <line x1={at.x} y1={at.y} x2={hx} y2={hy} stroke={color} strokeDasharray="3 3" {...thin} pointerEvents="none" />}
      <circle data-handle={`radius-${field}`} cx={hx} cy={hy} r={px(6)} fill={color} stroke="white" {...thin} style={{ cursor: 'grab' }}>
        <title>{label}</title>
      </circle>
      <text
        x={hx + px(10)}
        y={hy}
        dominantBaseline="central"
        fontSize={px(11)}
        fill="white"
        stroke="#1c1917"
        strokeWidth={px(3)}
        paintOrder="stroke"
        fontFamily="Inter, sans-serif"
        pointerEvents="none"
      >
        {label}
      </text>
    </g>
  )
}

function RulerOverlay({ ruler, doc, px }: { ruler: Ruler; doc: MapDoc; px: (n: number) => number }) {
  const grid = doc.grid
  if (ruler.mode === 'line') {
    const m = lineMeasure(ruler.start, ruler.end, grid.diagonal)
    const a = cellCenter(cellOf(ruler.start))
    const b = cellCenter(cellOf(ruler.end))
    const label = `${formatDistance(m.cells, grid)} · ${(m.length * grid.unit.amount).toFixed(1)} ${grid.unit.name}`
    return (
      <g pointerEvents="none">
        <line x1={ruler.start.x} y1={ruler.start.y} x2={ruler.end.x} y2={ruler.end.y} stroke={ACCENT} strokeWidth={px(2.5)} strokeLinecap="round" />
        <circle cx={a.x} cy={a.y} r={px(4)} fill={ACCENT} />
        <circle cx={b.x} cy={b.y} r={px(4)} fill={ACCENT} />
        <Tag at={ruler.end} text={label} px={px} />
      </g>
    )
  }
  const cells = ruler.cells
  const total = pathCells(cells, grid.diagonal)
  const centers = cells.map(cellCenter)
  return (
    <g pointerEvents="none">
      {cells.map(([c, r], i) => (
        <rect key={i} x={c} y={r} width={1} height={1} fill={ACCENT} fillOpacity={0.18} />
      ))}
      <polyline
        points={centers.map((p) => `${p.x},${p.y}`).join(' ')}
        fill="none"
        stroke={ACCENT}
        strokeWidth={px(2.5)}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {centers.map((p, i) => (
        <circle key={i} cx={p.x} cy={p.y} r={px(i === 0 || i === centers.length - 1 ? 4 : 2)} fill={ACCENT} />
      ))}
      <Tag at={centers.at(-1)!} text={`${formatDistance(total, grid)} · ${Math.round(total * 10) / 10} cells`} px={px} />
    </g>
  )
}

function Tag({ at, text, px }: { at: Point; text: string; px: (n: number) => number }) {
  const fs = px(12)
  const w = text.length * fs * 0.58 + px(12)
  const h = px(20)
  return (
    <g transform={`translate(${at.x + px(12)} ${at.y - px(26)})`}>
      <rect width={w} height={h} rx={px(5)} fill="#1c1917" fillOpacity={0.92} />
      <text x={px(6)} y={h / 2} dominantBaseline="central" fontSize={fs} fill="white" fontFamily="Inter, sans-serif" className="tabular">
        {text}
      </text>
    </g>
  )
}

/** Right-click menu of the map editor: the selection's actions, or the map's when nothing is selected. */
function MapMenu({ doc, commit, ids }: { doc: MapDoc; commit: (next: MapDoc) => void; ids: string[] }) {
  const select = useMapUI.getState().select
  const door = ids.length === 1 ? doc.objects.find((o) => o.id === ids[0] && o.kind === 'door') : undefined
  const lamp = ids.length === 1 ? doc.objects.find((o) => o.id === ids[0] && o.kind === 'light') : undefined
  const all = [...doc.objects.map((o) => o.id), ...doc.tokens.map((t) => t.id)]
  return (
    <>
      {ids.length > 0 && (
        <>
          {ids.length > 1 && <MenuLabel>{ids.length} selected</MenuLabel>}
          {door?.kind === 'door' && (
            <MenuItem icon={DoorOpen} shortcut="O" onClick={() => commit(withExplored(patchObject(doc, door.id, { open: !door.open })))}>
              {door.open ? 'Close door' : 'Open door'}
            </MenuItem>
          )}
          {lamp?.kind === 'light' && (
            <MenuItem
              icon={lamp.off ? Lightbulb : LightbulbOff}
              shortcut="O"
              onClick={() => commit(withExplored(patchObject(doc, lamp.id, { off: lamp.off ? undefined : true })))}
            >
              {lamp.off ? 'Light up' : 'Put out'}
            </MenuItem>
          )}
          <MenuItem
            icon={CopyPlus}
            shortcut="Ctrl+D"
            onClick={() => {
              const r = duplicateIds(doc, ids)
              commit(r.doc)
              select(r.ids)
            }}
          >
            Duplicate
          </MenuItem>
          <MenuSub label="Order" icon={Layers}>
            <MenuItem icon={BringToFront} shortcut="Shift+]" onClick={() => commit(reorder(doc, ids, 'front'))}>
              Bring to front
            </MenuItem>
            <MenuItem icon={ArrowUp} shortcut="]" onClick={() => commit(reorder(doc, ids, 'forward'))}>
              Bring forward
            </MenuItem>
            <MenuItem icon={ArrowDown} shortcut="[" onClick={() => commit(reorder(doc, ids, 'backward'))}>
              Send backward
            </MenuItem>
            <MenuItem icon={SendToBack} shortcut="Shift+[" onClick={() => commit(reorder(doc, ids, 'back'))}>
              Send to back
            </MenuItem>
          </MenuSub>
          <MenuSeparator />
        </>
      )}
      <MenuItem icon={BoxSelect} shortcut="Ctrl+A" disabled={!all.length} onClick={() => select(all)}>
        Select all
      </MenuItem>
      <MenuItem icon={Maximize} onClick={() => window.dispatchEvent(new Event('maquest:map-fit'))}>
        Fit map to screen
      </MenuItem>
      {ids.length > 0 && (
        <>
          <MenuSeparator />
          <MenuItem
            icon={Trash2}
            danger
            shortcut="Del"
            onClick={() => {
              commit(removeIds(doc, ids))
              select([])
            }}
          >
            Delete
          </MenuItem>
        </>
      )}
    </>
  )
}
