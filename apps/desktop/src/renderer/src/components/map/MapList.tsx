import { Dialog } from '@base-ui/react/dialog'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { CircleCheck, Copy, Castle, Trees, X, FolderOpen, Map as MapIcon, MoreHorizontal, Pencil, Play, Plus, Settings2, Trash2 } from 'lucide-react'
import { emptyMap, mapDefaultsOf } from '@maquest/core/map'
import type { StoryNode } from '@maquest/core/schema'
import { api } from '../../lib/api'
import { queryClient, useConfig, useMap, useNodes } from '../../lib/queries'
import { useUI } from '../../lib/store'
import { Button, IconButton, Input, Menu, MenuItem, MenuSeparator, Popover, cn } from '../ui'
import { MapThumb } from './MapThumb'
import { MapSettingsForm } from './MapPanel'
import { useMapUI } from './mapStore'
import { contextMenu, leaveFocus } from '../ContextMenu'

const refresh = () => queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'app' })

const failed = (e: unknown) => toast.error(e instanceof Error ? e.message : String(e))

/** The Maps view: every map of the project, to create, open, rename, copy, delete or show to the players. */
export function MapList() {
  const { data: nodes } = useNodes()
  const maps = useMemo(() => nodes?.filter((n) => n.type === 'map') ?? [], [nodes])
  const create = () => useUI.setState({ newMapTitle: `Map ${maps.length + 1}` })
  return (
    <div className="absolute inset-0 overflow-y-auto" data-map-list>
      <div className="mx-auto max-w-6xl px-8 py-8">
        <header className="mb-6 flex items-center gap-3">
          <h1 className="font-serif text-2xl font-semibold text-fg">Maps</h1>
          {maps.length > 0 && <span className="tabular text-sm text-fg-subtle">{maps.length}</span>}
          <div className="flex-1" />
          <DefaultsPopover />
          <Button variant="primary" size="lg" onClick={() => void create()}>
            <Plus size={16} aria-hidden />
            New map
          </Button>
        </header>
        {maps.length === 0 ? (
          <div className="flex flex-col items-center gap-3 rounded-xl px-6 py-20 text-center shadow-[inset_0_0_0_1px_var(--color-line)]">
            <MapIcon size={28} aria-hidden className="text-fg-faint" />
            <p className="max-w-sm text-sm leading-6 text-fg-subtle">
              Battle maps, dungeons and towns with walls, doors, lights and fog of war. Agents can draw them too.
            </p>
            <Button variant="subtle" size="lg" onClick={() => void create()}>
              <Plus size={16} aria-hidden />
              Create the first map
            </Button>
          </div>
        ) : (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-4">
            {maps.map((n) => (
              <MapCard key={n.id} node={n} />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function MapCard({ node }: { node: StoryNode }) {
  const { data: doc } = useMap(node.id)
  const [renaming, setRenaming] = useState(false)
  const open = () => useUI.getState().openMap(node.id)
  const edit = () => {
    useMapUI.getState().set({ tool: 'select' })
    open()
  }
  const toggleReady = () => void api.editMap(node.id, [{ op: 'ready', ready: !doc?.ready }]).then(refresh, failed)
  const rename = async (title: string) => {
    setRenaming(false)
    if (!title || title === node.title) return
    await api.updateNode(node.id, { title }).catch(failed)
    await refresh()
  }
  const duplicate = async () => {
    try {
      await api.duplicateMap(node.id, `${node.title} copy`)
      await refresh()
    } catch (e) {
      failed(e)
    }
  }
  const remove = async () => {
    try {
      await api.deleteNodes([node.id], false)
      await refresh()
      toast(`Deleted ${node.title}`, { action: { label: 'Undo', onClick: () => void api.undo().then(refresh, failed) } })
    } catch (e) {
      failed(e)
    }
  }

  const play = () => {
    useUI.getState().setMode('player')
    open()
  }
  const items = () => (
    <>
      <MenuItem icon={MapIcon} onClick={() => edit()}>
        Edit
      </MenuItem>
      <MenuItem icon={Play} onClick={play}>
        Play
      </MenuItem>
      <MenuItem icon={CircleCheck} onClick={toggleReady}>
        {doc?.ready ? 'Not ready to play' : 'Ready to play'}
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        icon={Pencil}
        shortcut="F2"
        onClick={() => {
          leaveFocus()
          setRenaming(true)
        }}
      >
        Rename
      </MenuItem>
      <MenuItem icon={Copy} onClick={() => void duplicate()}>
        Duplicate
      </MenuItem>
      <MenuItem icon={FolderOpen} onClick={() => void api.reveal(node.path)}>
        Show file in folder
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={Trash2} onClick={() => void remove()} danger>
        Delete
      </MenuItem>
    </>
  )

  return (
    <li
      {...contextMenu(items, { label: `${node.title} actions` })}
      onKeyDown={(e) => {
        if (e.key === 'F2' && !renaming && !(e.target instanceof HTMLInputElement)) setRenaming(true)
      }}
      className="group relative flex flex-col overflow-hidden rounded-xl bg-surface shadow-[inset_0_0_0_1px_var(--color-line)] transition-shadow duration-100 hover:shadow-[inset_0_0_0_1px_var(--color-line-strong)]"
    >
      <button
        type="button"
        aria-label={`Open ${node.title}`}
        className="block outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
        onClick={() => edit()}

        onMouseDown={(e) => e.button === 1 && e.preventDefault()}
      >
        <div className="flex aspect-[3/2] items-center justify-center overflow-hidden bg-app">
          <MapThumb id={node.id} className="h-full w-full bg-transparent" />
        </div>
      </button>
      <div className="flex h-12 items-center gap-1 pr-1.5 pl-3">
        <div className="min-w-0 flex-1">
          {renaming ? (
            <Input
              autoFocus
              defaultValue={node.title}
              aria-label="Map name"
              className="h-7 font-serif"
              onFocus={(e) => e.currentTarget.select()}
              onBlur={(e) => void rename(e.currentTarget.value.trim())}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
                if (e.key === 'Escape') {
                  e.currentTarget.value = node.title
                  e.currentTarget.blur()
                }
              }}
            />
          ) : (
            <>
              <div className="truncate font-serif text-[15px] font-medium text-fg">{node.title}</div>
              {doc && (
                <div className="tabular truncate text-2xs text-fg-subtle">
                  {doc.grid.cols}×{doc.grid.rows} cells · {doc.tokens.length} tokens{doc.fog.enabled ? ' · fog' : ''}
                </div>
              )}
            </>
          )}
        </div>
        <IconButton
          icon={CircleCheck}
          label={doc?.ready ? 'Ready: listed in the players’ mode' : 'Mark as ready to play: lists it in the players’ mode'}
          aria-label={`${node.title} is ready to play`}
          active={!!doc?.ready}
          className={cn(doc?.ready ? 'text-success hover:text-success' : 'text-fg-faint')}
          onClick={toggleReady}
        />
        <IconButton icon={Play} label="Play: open as the players see it (fog covers what they have not seen)" onClick={play} />
        <Menu align="end" trigger={<IconButton icon={MoreHorizontal} label={`More actions for ${node.title}`} />}>
          {items()}
        </Menu>
      </div>
    </li>
  )
}

/** Project-wide defaults for new maps: set the units and diagonal rule of your system once and forget them. */
function DefaultsPopover() {
  const { data: config } = useConfig()
  const value = useMemo(() => emptyMap({}, config?.maps), [config])
  const save = (next: Pick<typeof value, 'grid' | 'style'>) =>
    void api.setMapDefaults(mapDefaultsOf({ ...value, ...next })).then(() => queryClient.invalidateQueries({ queryKey: ['config'] }), failed)
  return (
    <Popover
      side="bottom"
      align="end"
      trigger={
        <Button variant="ghost" size="lg">
          <Settings2 size={16} aria-hidden />
          Defaults for new maps
        </Button>
      }
    >
      <div className="w-80" data-map-defaults>
        <p className="border-b border-line px-3 py-2.5 text-xs leading-5 text-fg-subtle">
          New maps in this project start with these. Each map can still change them under Map settings.
        </p>
        <div className="max-h-[70vh] overflow-y-auto p-3">
          <MapSettingsForm value={value} onChange={save} />
        </div>
      </div>
    </Popover>
  )
}

const close = () => useUI.setState({ newMapTitle: null })
export function NewMapDialog() {
  const title = useUI((s) => s.newMapTitle)
  const [busy, setBusy] = useState(false)
  const create = async (environment: 'indoors' | 'outdoors') => {
    if (!title || busy) return
    setBusy(true)
    try {
      const node = await api.createMap(title, environment)
      await refresh()
      useMapUI.getState().set({ tool: environment === 'indoors' ? 'room' : 'solid', shape: 'rect', activeLayer: null, selected: [], cutter: false })
      close()
      useUI.getState().openMap(node.id)
    } catch (e) {
      failed(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog.Root
      open={!!title}
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[90] bg-app/70" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 z-[90] w-96 -translate-x-1/2 -translate-y-1/2 rounded-xl bg-panel p-4 shadow-[var(--shadow-popover)]">
          <div className="flex items-center justify-between mb-3">
            <Dialog.Title className="text-base font-semibold">New map</Dialog.Title>
            <Dialog.Close render={<IconButton icon={X} label="Cancel" />} />
          </div>
          {(
            [
              ['indoors', Castle, 'Indoors', 'Carve rooms and corridors out of rock.'],
              ['outdoors', Trees, 'Outdoors', 'Build walls on open ground.'],
            ] as const
          ).map(([mode, Icon, label, hint]) => (
            <Button key={mode} variant="ghost" className="w-full h-auto justify-start gap-4 py-3 text-left" disabled={busy} onClick={() => void create(mode)}>
              <Icon size={24} className="text-accent-text" />
              <span>
                {label}
                <span className="block text-xs font-normal text-fg-muted">{hint}</span>
              </span>
            </Button>
          ))}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
