import { useQueries } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { api } from '../../lib/api'
import { useNodes } from '../../lib/queries'
import { useUI } from '../../lib/store'

/** What the players may choose from: names of the maps the GM marked as ready, without a peek at what is on them. */
export function PlayList() {
  const { data: nodes } = useNodes()
  const maps = nodes?.filter((n) => n.type === 'map') ?? []
  const docs = useQueries({ queries: maps.map((n) => ({ queryKey: ['map', n.id], queryFn: () => api.readMap(n.id) })) })
  const loading = !nodes || docs.some((d) => d.isPending)
  const ready = maps.filter((_, i) => docs[i]?.data?.ready)
  if (loading && !ready.length) return null
  return (
    <div className="absolute inset-0 overflow-y-auto" data-play-list>
      <div className="mx-auto flex min-h-full max-w-lg flex-col justify-center px-6 py-12">
        <h1 className="mb-6 text-center font-serif text-2xl font-semibold text-fg">Where to?</h1>
        {ready.length === 0 ? (
          <p className="text-center text-sm leading-6 text-pretty text-fg-subtle">
            No map is ready to play yet. In GM mode, press Ready on a map to list it here.
          </p>
        ) : (
          <ul className="space-y-1">
            {ready.map((n) => (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => useUI.getState().openMap(n.id)}
                  className="group flex h-14 w-full items-center gap-3 rounded-lg px-4 text-left font-serif text-lg text-fg outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent/70"
                >
                  <span className="min-w-0 flex-1 truncate">{n.title}</span>
                  <ChevronRight size={16} aria-hidden className="shrink-0 text-fg-faint group-hover:text-accent-text" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
