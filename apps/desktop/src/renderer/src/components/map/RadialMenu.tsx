import type { LucideIcon } from 'lucide-react'
import type { Point } from '@maquest/core/map'
import { Shortcut, Tooltip, cn, floating } from '../ui'

export type RadialItem = { label: string; icon: LucideIcon; hint?: string; on?: boolean; shortcut?: string; onClick: () => void }

/** Pixels between the centers of neighboring buttons. */
const PITCH = 42

/**
 * Labelled buttons on two arcs around a thing on the map, icons toward it. Their places depend only on `reach`, so
 * nothing moves away from under the pointer when a click changes the thing.
 */
export function RadialMenu({
  label,
  at,
  reach,
  left = [],
  right = [],
  onEnter,
}: {
  label: string
  at: Point
  reach: number
  left?: RadialItem[]
  right?: RadialItem[]
  onEnter?: () => void
}) {
  const column = (items: RadialItem[], side: -1 | 1) =>
    items.map((item, i) => {
      const dy = (i - (items.length - 1) / 2) * PITCH
      const radius = Math.max(reach, 82)
      const dx = Math.max(reach * 0.72, Math.sqrt(Math.max(0, radius ** 2 - dy ** 2)))
      const Icon = item.icon
      const button = (
        <button
          type="button"
          aria-label={item.label}
          aria-pressed={item.on}
          onClick={item.onClick}
          className={cn(
            'flex h-9 w-full items-center gap-2 rounded-full px-3 text-sm font-medium outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-accent/70',
            side < 0 && 'flex-row-reverse',
            item.on ? 'bg-accent-soft text-accent-text' : 'text-fg-muted hover:bg-hover hover:text-fg',
          )}
        >
          <Icon size={20} aria-hidden className="shrink-0" />
          <span className="whitespace-nowrap">{item.label}</span>
          {item.shortcut && <Shortcut keys={item.shortcut} className={side < 0 ? 'mr-auto' : 'ml-auto'} />}
        </button>
      )
      return (
        <div
          key={i}
          className={cn(floating, 'pointer-events-auto absolute w-34 -translate-y-1/2 rounded-full', side < 0 && '-translate-x-full')}
          style={{ left: at.x + side * dx, top: at.y + dy }}
        >
          {item.hint ? (
            <Tooltip content={item.hint} side={side < 0 ? 'left' : 'right'}>
              {button}
            </Tooltip>
          ) : (
            button
          )}
        </div>
      )
    })
  return (
    <div
      role="toolbar"
      aria-label={label}
      data-radial-menu
      className="radial-motion pointer-events-none absolute inset-0 z-20"
      style={{ transformOrigin: `${at.x}px ${at.y}px` }}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      onPointerEnter={onEnter}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {column(left, -1)}
      {column(right, 1)}
    </div>
  )
}
