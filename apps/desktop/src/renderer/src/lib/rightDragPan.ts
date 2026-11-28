import { useEffect, useRef, type RefObject } from 'react'

/** How far the pointer must travel with the right button held before the press counts as a drag. */
const DRAG_THRESHOLD = 4
const EDITABLE = 'input, textarea, select, [contenteditable="true"]'

/**
 * Right drag pans; a right click in place still opens the context menu.
 *
 * Linux fires `contextmenu` on press, Windows and macOS on release. To support both, a contextmenu
 * that arrives while the right button is down is held back and replayed on release if the pointer
 * did not move. One that arrives right after a drag is swallowed.
 */
export function useRightDragPan(ref: RefObject<HTMLElement | null>, onPan: (dx: number, dy: number) => void, enabled: () => boolean = () => true) {
  const panRef = useRef(onPan)
  const enabledRef = useRef(enabled)
  useEffect(() => {
    panRef.current = onPan
    enabledRef.current = enabled
  })

  useEffect(() => {
    const el = ref.current
    if (!el) return
    let press: { id: number; x: number; y: number; moved: boolean; held: MouseEvent | null } | null = null
    let draggedAt = 0
    let replaying = false

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 2 || !enabledRef.current() || (e.target as Element).closest(EDITABLE)) return
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, held: null }
    }
    const onPointerMove = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.id) return
      if (!(e.buttons & 2)) return end(e, true)
      if (!press.moved) {
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD) return
        press.moved = true
        el.classList.add('canvas-panning')
      }
      panRef.current(e.clientX - press.x, e.clientY - press.y)
      press.x = e.clientX
      press.y = e.clientY
    }
    const end = (e: PointerEvent, lost = false) => {
      if (!press || e.pointerId !== press.id) return
      if (!lost && e.type === 'pointerup' && e.button !== 2 && e.buttons & 2) return
      const { moved, held } = press
      press = null
      el.classList.remove('canvas-panning')
      if (moved) draggedAt = performance.now()
      else if (held && !lost) {
        replaying = true
        held.target?.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: held.clientX,
            clientY: held.clientY,
            screenX: held.screenX,
            screenY: held.screenY,
            button: 2,
            buttons: 0,
            ctrlKey: held.ctrlKey,
            shiftKey: held.shiftKey,
            altKey: held.altKey,
            metaKey: held.metaKey,
          }),
        )
        replaying = false
      }
    }
    const onPointerUp = (e: PointerEvent) => end(e)
    const onPointerCancel = (e: PointerEvent) => end(e, true)
    const onContextMenu = (e: MouseEvent) => {
      if (replaying) return
      if (press && !press.held) {
        // Pressed, not released yet (Linux): hold it until we know whether this is a drag.
        press.held = e
      } else if (!press && performance.now() - draggedAt < 500) {
        draggedAt = 0
      } else return
      e.preventDefault()
      e.stopPropagation()
    }

    el.addEventListener('pointerdown', onPointerDown, true)
    el.addEventListener('contextmenu', onContextMenu, true)
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    return () => {
      el.removeEventListener('pointerdown', onPointerDown, true)
      el.removeEventListener('contextmenu', onContextMenu, true)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
    }
  }, [ref])
}
