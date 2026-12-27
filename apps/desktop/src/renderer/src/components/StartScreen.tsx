import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Dialog } from '@base-ui/react/dialog'
import { useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  Cloud,
  CloudCheck,
  CloudDownload,
  CloudOff,
  CloudUpload,
  Copy,
  FolderInput,
  FolderOpen,
  FolderSearch,
  LoaderCircle,
  LogIn,
  LogOut,
  MoreHorizontal,
  Play,
  Trash2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { PROJECT_KINDS, type ProjectKind } from '@maquest/core/schema'
import type { CloudProject } from '@maquest/core'
import type { RecentEntry } from '../../../main/handlers'
import { api } from '../lib/api'
import { useRecent } from '../lib/queries'
import { useUI } from '../lib/store'
import { errorText, useAccount, useCloudProjects } from '../lib/sync'
import { ago } from '../lib/time'
import { Button, IconButton, Input, Menu, MenuItem, MenuLabel, MenuSeparator, Select, Tooltip, cn } from './ui'
import { Logo, TitleBar } from './TitleBar'
import { useOpenFolderShortcut } from '../lib/project'
import { contextMenu } from './ContextMenu'
import { copyText } from './menus/NodeMenu'
import { ErrorReport } from './CrashScreen'
import { copyAgentPrompt, reportError } from '../lib/errors'
import type { CrashReport } from '../../../shared/crashReport'

const KIND_LABEL: Record<ProjectKind, string> = { novel: 'Novel', screenplay: 'Screenplay', rpg: 'RPG campaign', mixed: 'Mixed' }

/** Shortens a long path in the middle, keeping its start and the folder name readable. */
function middle(path: string, max = 56) {
  if (path.length <= max) return path
  const tail = Math.ceil(max * 0.6)
  return `${path.slice(0, max - tail - 1)}…${path.slice(-tail)}`
}

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`)

/** Arrow keys move between project rows, across both lists. */
function rowKeys(e: React.KeyboardEvent<HTMLButtonElement>) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  e.preventDefault()
  const rows = [...document.querySelectorAll<HTMLButtonElement>('[data-project-row]')]
  const i = rows.indexOf(e.currentTarget)
  rows[e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1)]?.focus()
}

type Confirm = { title: string; text: string; action: string; run: () => Promise<unknown> }

export function StartScreen() {
  const qc = useQueryClient()
  const { data: recent } = useRecent()
  const { data: account } = useAccount()
  const { data: cloud, isFetching: cloudLoading } = useCloudProjects(!!account)
  const [name, setName] = useState('')
  const [kind, setKind] = useState<ProjectKind>('mixed')
  const [error, setError] = useState<string | null>(null)
  /** Set when opening a project failed, so the error offers a prompt for the agent. */
  const [errorReport, setErrorReport] = useState<CrashReport | null>(null)
  /** The project given on the command line that failed to open; Maquest started without it. */
  const [startupProblem, setStartupProblem] = useState<CrashReport | null>(null)
  /** What is running: 'app' for global actions, or the root / cloud id of the row being worked on. */
  const [busy, setBusy] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const playing = useUI((s) => s.mode === 'player')
  const nameInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    void api.takeStartupProblem().then(setStartupProblem)
    // The other computer may have uploaded something since this list was fetched.
    void qc.invalidateQueries({ queryKey: ['app', 'cloud'] })
  }, [qc])

  const run = async (action: () => Promise<unknown>, opts: { where?: string; who?: string; explain?: (message: string) => string } = {}) => {
    setError(null)
    setErrorReport(null)
    setBusy(opts.who ?? 'app')
    try {
      if (await action()) await qc.invalidateQueries()
      else await qc.invalidateQueries({ queryKey: ['app'] })
    } catch (err) {
      const message = errorText(err)
      setError(opts.explain ? opts.explain(message) : message)
      if (opts.where) void reportError(opts.where, err).then(setErrorReport)
      await qc.invalidateQueries({ queryKey: ['app'] })
    } finally {
      setBusy(null)
    }
  }
  const openRecent = (r: RecentEntry) =>
    r.missing ? run(() => api.locateProject(r.root), { who: r.root }) : run(() => api.open(r.root), { where: 'Opening a project', who: r.root })
  /** Opens a project straight in the players' mode. */
  const play = (r: RecentEntry) =>
    run(
      async () => {
        const opened = await api.open(r.root)
        useUI.getState().setMode('player')
        return opened
      },
      { where: 'Opening a project', who: r.root },
    )
  const download = (p: CloudProject) => run(() => api.downloadProject(p.id, p.name), { who: p.id, explain: (m) => `Couldn’t download “${p.name}”: ${m}` })

  useOpenFolderShortcut(() => !busy && void run(() => api.pickFolder(), { where: 'Opening a project folder' }))

  const create = () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setError('Give the project a name first.')
      nameInput.current?.focus()
      return
    }
    void run(() => api.pickFolder({ name: trimmed, kind }))
  }

  const local = recent ?? []
  const here = new Set(local.flatMap((r) => (r.cloudId && !r.missing ? [r.cloudId] : [])))
  const cloudOnly = (cloud?.projects ?? []).filter((p) => !here.has(p.id))

  const removeFromCloud = (label: string, target: { root?: string; id?: string }) =>
    setConfirm({
      title: `Remove “${label}” from the cloud?`,
      text: target.root
        ? 'The cloud copy is deleted and this project stops syncing. The folder on this computer stays as it is. Copies on your other computers stay too, but stop syncing.'
        : 'The cloud copy is deleted. Copies already on your computers stay, but stop syncing.',
      action: 'Remove from cloud',
      run: () => api.removeFromCloud(target),
    })

  /** Actions on a project on this computer, from its "…" menu or a right click (which also offers Open). */
  const recentItems = (r: RecentEntry, withOpen = false) => (
    <>
      {withOpen && (
        <>
          <MenuItem icon={r.missing ? FolderSearch : FolderOpen} disabled={!!busy} onClick={() => void openRecent(r)}>
            {r.missing ? 'Locate…' : 'Open'}
          </MenuItem>
          {!r.missing && (
            <MenuItem icon={Play} disabled={!!busy} onClick={() => void play(r)}>
              Play
            </MenuItem>
          )}
          <MenuSeparator />
        </>
      )}
      {r.missing ? (
        !withOpen && (
          <MenuItem icon={FolderSearch} disabled={!!busy} onClick={() => void openRecent(r)}>
            Locate…
          </MenuItem>
        )
      ) : (
        <MenuItem icon={FolderSearch} onClick={() => void api.showFolder(r.root).catch(() => toast.error('The folder is no longer there'))}>
          Show in file manager
        </MenuItem>
      )}
      <MenuItem icon={Copy} onClick={() => copyText(r.root, 'Path copied')}>
        Copy path
      </MenuItem>
      {account && !r.missing && (
        <>
          <MenuSeparator />
          {r.cloudId ? (
            <MenuItem icon={CloudOff} danger disabled={!!busy} onClick={() => removeFromCloud(r.config.name, { root: r.root })}>
              Remove from cloud…
            </MenuItem>
          ) : (
            <MenuItem
              icon={CloudUpload}
              disabled={!!busy || !!r.error}
              onClick={() => void run(() => api.uploadProject(r.root), { who: r.root, explain: (m) => `Couldn’t upload “${r.config.name}”: ${m}` })}
            >
              Upload to cloud
            </MenuItem>
          )}
        </>
      )}
      <MenuSeparator />
      <MenuItem icon={X} disabled={!!busy} onClick={() => void run(() => api.removeRecent(r.root))}>
        Remove from list
      </MenuItem>
      {!r.missing && (
        <MenuItem
          icon={Trash2}
          danger
          disabled={!!busy}
          onClick={() => void run(() => api.trash(r.root), { explain: (m) => `${m}. You can remove the entry from the list without deleting its folder.` })}
        >
          Move folder to trash
        </MenuItem>
      )}
    </>
  )

  const cloudItems = (p: CloudProject, withOpen = false) => (
    <>
      {withOpen && (
        <>
          <MenuItem icon={CloudDownload} disabled={!!busy} onClick={() => void download(p)}>
            Download and open
          </MenuItem>
          <MenuSeparator />
        </>
      )}
      <MenuItem icon={CloudOff} danger disabled={!!busy} onClick={() => removeFromCloud(p.name, { id: p.id })}>
        Remove from cloud…
      </MenuItem>
    </>
  )

  if (playing) return <PlayStart projects={local.filter((r) => !r.missing && !r.error)} busy={busy} error={error} onPlay={(r) => void play(r)} />

  return (
    <div className="flex h-full flex-col">
      <TitleBar>
        <div className="flex-1" />
        <AccountControl />
      </TitleBar>
      <main className="flex min-h-0 flex-1 justify-center overflow-y-auto bg-app bg-[radial-gradient(80%_60%_at_50%_0%,var(--color-panel),transparent)] px-6">
        <div className="my-auto w-full max-w-[520px] py-14">
          <header className="mb-8 flex flex-col items-center text-center">
            <Logo className="mb-4 size-10" />
            <h1 className="font-serif text-2xl font-semibold text-fg" translate="no">
              Maquest
            </h1>
            <p className="mt-1.5 text-sm text-pretty text-fg-subtle">Stories and worlds in plain markdown, written with your agent.</p>
          </header>

          {startupProblem && (
            <div className="relative mb-4">
              <ErrorReport report={startupProblem} title="Couldn’t open the project">
                <p className="mt-2 text-sm text-pretty text-fg-subtle">Maquest started without it. Your files were not changed.</p>
              </ErrorReport>
              <div className="absolute top-2 right-2">
                <IconButton icon={X} size="sm" label="Dismiss" onClick={() => setStartupProblem(null)} />
              </div>
            </div>
          )}

          <form
            className="rounded-xl bg-panel p-4 shadow-[inset_0_0_0_1px_var(--color-line)]"
            onSubmit={(e) => {
              e.preventDefault()
              create()
            }}
          >
            <label htmlFor="new-project-name" className="mb-2 block text-xs font-medium text-fg-subtle">
              New project
            </label>
            <div className="flex gap-2">
              <Input
                id="new-project-name"
                ref={nameInput}
                autoComplete="off"
                spellCheck={false}
                placeholder="Project name…"
                className="h-8 min-w-0 flex-1 focus-visible:outline-none!"
                value={name}
                aria-invalid={error === 'Give the project a name first.' || undefined}
                onChange={(e) => {
                  setName(e.target.value)
                  if (error) setError(null)
                }}
              />
              <Select aria-label="Project kind" className="w-36 shrink-0 [&>select]:h-8" value={kind} onChange={(e) => setKind(e.target.value as ProjectKind)}>
                {PROJECT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </Select>
              <Button type="submit" variant="primary" size="lg" disabled={!!busy}>
                Create…
              </Button>
            </div>
            <p className="mt-2 text-xs text-fg-faint">You’ll choose where the project folder goes.</p>
          </form>

          <div className="mt-3 flex justify-center gap-2">
            <Button size="md" disabled={!!busy} onClick={() => void run(() => api.pickFolder(), { where: 'Opening a project folder' })}>
              <FolderOpen size={14} aria-hidden />
              Open folder…
            </Button>
            <Button size="md" disabled={!!busy} onClick={() => void run(() => api.importProject(), { where: 'Importing a project archive' })}>
              <FolderInput size={14} aria-hidden />
              Import project…
            </Button>
          </div>

          <div aria-live="polite" className="min-h-0">
            {error && (
              <div role="alert" className="mt-4 rounded-md bg-danger-soft px-3 py-2 text-sm wrap-anywhere text-danger">
                {error}
                {errorReport && (
                  <Button variant="subtle" size="sm" className="mt-2 flex" onClick={() => void copyAgentPrompt(errorReport)}>
                    <Copy size={12} aria-hidden />
                    Copy prompt for your agent
                  </Button>
                )}
              </div>
            )}
          </div>

          {local.length > 0 && (
            <ProjectSection id="recent" title="On this computer">
              {local.map((r) => (
                <ProjectRow
                  key={r.root}
                  label={`${r.config.name} actions`}
                  title={r.config.name}
                  subtitle={<span className="font-mono">{middle(r.root)}</span>}
                  tooltip={r.root}
                  busy={busy === r.root}
                  disabled={!!busy}
                  onOpen={() => void openRecent(r)}
                  items={(withOpen) => recentItems(r, withOpen)}
                  onPlay={r.missing || r.error ? undefined : () => void play(r)}
                  aside={
                    r.missing ? (
                      <span className="flex shrink-0 items-center gap-1 text-xs text-danger" title={`${r.error}. Click to locate it.`}>
                        <AlertTriangle size={12} aria-hidden />
                        {r.error === 'Folder not found' ? 'Folder not found' : 'Not a project anymore'}
                      </span>
                    ) : r.error ? (
                      <span className="flex shrink-0 items-center gap-1 text-xs text-danger" title={r.error}>
                        <AlertTriangle size={12} aria-hidden />
                        Can’t read settings
                      </span>
                    ) : (
                      <span className="flex shrink-0 items-center gap-2 text-xs text-fg-subtle">
                        {r.cloudId && (
                          <Tooltip content="Syncs with the cloud">
                            <CloudCheck size={13} aria-label="Syncs with the cloud" />
                          </Tooltip>
                        )}
                        {KIND_LABEL[r.config.kind] ?? r.config.kind}
                      </span>
                    )
                  }
                />
              ))}
            </ProjectSection>
          )}

          {account ? (
            (cloudOnly.length > 0 || cloud?.error || (cloudLoading && !cloud)) && (
              <ProjectSection id="cloud" title="In the cloud">
                {cloud?.error && <li className="px-2 py-2 text-xs text-danger">{cloud.error}</li>}
                {!cloud && cloudLoading && <li className="px-2 py-2 text-xs text-fg-subtle">Loading…</li>}
                {cloudOnly.map((p) => (
                  <ProjectRow
                    key={p.id}
                    label={`${p.name} actions`}
                    title={p.name}
                    subtitle={`${p.files} file${p.files === 1 ? '' : 's'} · ${size(p.size)}${p.updatedAt ? ` · updated ${ago(p.updatedAt) ?? ''}` : ''}`}
                    tooltip="Download to this computer and open"
                    busy={busy === p.id}
                    busyText="Downloading…"
                    disabled={!!busy}
                    onOpen={() => void download(p)}
                    items={(withOpen) => cloudItems(p, withOpen)}
                    aside={
                      <span className="flex shrink-0 items-center gap-1 text-xs text-fg-subtle">
                        <CloudDownload size={13} aria-hidden />
                        Download
                      </span>
                    }
                  />
                ))}
              </ProjectSection>
            )
          ) : (
            <SignInCard />
          )}
        </div>
      </main>
      <ConfirmDialog
        confirm={confirm}
        onClose={() => setConfirm(null)}
        onConfirm={(c) => void run(c.run, { explain: (m) => `Couldn’t remove it from the cloud: ${m}` })}
      />
    </div>
  )
}

/** The start screen in the players' mode: pick a game, nothing else. */
function PlayStart({
  projects,
  busy,
  error,
  onPlay,
}: {
  projects: RecentEntry[]
  busy: string | null
  error: string | null
  onPlay: (r: RecentEntry) => void
}) {
  return (
    <div className="flex h-full flex-col">
      <TitleBar>
        <div className="flex-1" />
      </TitleBar>
      <main className="flex min-h-0 flex-1 justify-center overflow-y-auto bg-app bg-[radial-gradient(80%_60%_at_50%_0%,var(--color-panel),transparent)] px-6">
        <div className="my-auto w-full max-w-[520px] py-14">
          <h1 className="mb-6 text-center font-serif text-2xl font-semibold text-fg">What are we playing?</h1>
          {error && (
            <div role="alert" className="mb-4 rounded-md bg-danger-soft px-3 py-2 text-sm wrap-anywhere text-danger">
              {error}
            </div>
          )}
          {projects.length === 0 && (
            <p className="text-center text-sm text-pretty text-fg-subtle">No projects on this computer yet. Switch to GM to make one.</p>
          )}
          <ul className="space-y-1">
            {projects.map((r) => (
              <li key={r.root}>
                <button
                  type="button"
                  data-project-row
                  disabled={!!busy}
                  onClick={() => onPlay(r)}
                  onKeyDown={rowKeys}
                  className="flex h-12 w-full items-center gap-3 rounded-lg px-4 text-left text-base text-fg outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent/70"
                >
                  {busy === r.root ? (
                    <LoaderCircle size={16} className="shrink-0 animate-spin text-fg-subtle" aria-hidden />
                  ) : (
                    <Play size={16} className="shrink-0 text-accent-text" aria-hidden />
                  )}
                  <span className="truncate">{r.config.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </main>
    </div>
  )
}

function ProjectSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="mt-10" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`} className="mb-1.5 px-2 text-xs font-medium text-fg-subtle">
        {title}
      </h2>
      <ul className="space-y-px">{children}</ul>
    </section>
  )
}

function ProjectRow(props: {
  label: string
  title: string
  subtitle: ReactNode
  tooltip: string
  aside: ReactNode
  busy: boolean
  busyText?: string
  disabled: boolean
  onOpen: () => void
  items: (withOpen: boolean) => ReactNode
  onPlay?: () => void
}) {
  return (
    <li
      {...contextMenu(() => props.items(true), { label: props.label })}
      className="group relative flex items-center rounded-lg focus-within:bg-hover hover:bg-hover"
    >
      <button
        type="button"
        data-project-row
        disabled={props.disabled}
        title={props.tooltip}
        aria-busy={props.busy || undefined}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-2 text-left outline-none focus-visible:shadow-[inset_0_0_0_1px_var(--color-accent)] focus-visible:outline-none!"
        onClick={props.onOpen}
        onKeyDown={rowKeys}
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm text-fg">{props.title}</span>
          <span className="truncate text-2xs text-fg-faint">{props.subtitle}</span>
        </span>
        <span className={cn('flex shrink-0 items-center', props.onPlay ? 'pr-15' : 'pr-8')}>
          {props.busy ? (
            <span className="flex items-center gap-1 text-xs text-fg-subtle">
              <LoaderCircle size={13} className="animate-spin" aria-hidden />
              {props.busyText ?? 'Opening…'}
            </span>
          ) : (
            props.aside
          )}
        </span>
      </button>
      {props.onPlay && (
        <div className="absolute right-8.5">
          <IconButton
            icon={Play}
            size="sm"
            label="Play: open as the players see it"
            aria-label={`Play ${props.title}`}
            disabled={props.disabled}
            onClick={props.onPlay}
          />
        </div>
      )}
      <div className="absolute right-1.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 has-[[data-popup-open]]:opacity-100">
        <Menu align="end" trigger={<IconButton icon={MoreHorizontal} size="sm" label={`More actions for ${props.title}`} disabled={props.disabled} />}>
          {props.items(false)}
        </Menu>
      </div>
    </li>
  )
}

/** Signing in through the browser can take a while; it can be cancelled. */
function useSignIn() {
  const qc = useQueryClient()
  const [waiting, setWaiting] = useState(false)
  const signIn = async () => {
    setWaiting(true)
    try {
      await api.signIn()
      await qc.invalidateQueries({ queryKey: ['app'] })
    } catch (error) {
      const message = errorText(error)
      if (message !== 'Sign-in cancelled') toast.error('Not signed in', { description: message })
    } finally {
      setWaiting(false)
    }
  }
  return { waiting, signIn, cancel: () => void api.cancelSignIn() }
}

function SignInCard() {
  const { waiting, signIn, cancel } = useSignIn()
  return (
    <section className="mt-10 flex items-center gap-3 rounded-xl px-4 py-3 shadow-[inset_0_0_0_1px_var(--color-line)]" aria-label="Cloud sync">
      <Cloud size={16} className="shrink-0 text-fg-subtle" aria-hidden />
      <p className="min-w-0 flex-1 text-sm text-pretty text-fg-subtle">Sign in to sync your projects between computers.</p>
      {waiting ? (
        <Button size="md" onClick={cancel}>
          <LoaderCircle size={14} className="animate-spin" aria-hidden />
          Waiting for browser… Cancel
        </Button>
      ) : (
        <Button size="md" variant="subtle" onClick={() => void signIn()}>
          <LogIn size={14} aria-hidden />
          Sign in with Google
        </Button>
      )}
    </section>
  )
}

function AccountControl() {
  const qc = useQueryClient()
  const { data: account } = useAccount()
  const { waiting, signIn, cancel } = useSignIn()
  if (!account)
    return waiting ? (
      <Button size="sm" onClick={cancel}>
        <LoaderCircle size={12} className="animate-spin" aria-hidden />
        Waiting for browser… Cancel
      </Button>
    ) : (
      <Button size="sm" onClick={() => void signIn()}>
        <LogIn size={12} aria-hidden />
        Sign in to sync
      </Button>
    )
  return (
    <Menu
      align="end"
      trigger={
        <Button size="sm" className={cn('max-w-64 data-[popup-open]:bg-active')} aria-label={`Signed in as ${account.email}`}>
          <CloudCheck size={12} aria-hidden />
          <span className="truncate">{account.email}</span>
        </Button>
      }
    >
      <MenuLabel>Syncing as {account.email}</MenuLabel>
      <MenuItem
        icon={LogOut}
        onClick={() =>
          void api
            .signOut()
            .then(() => qc.invalidateQueries({ queryKey: ['app'] }))
            .catch(() => {})
        }
      >
        Sign out
      </MenuItem>
    </Menu>
  )
}

function ConfirmDialog({ confirm, onClose, onConfirm }: { confirm: Confirm | null; onClose: () => void; onConfirm: (c: Confirm) => void }) {
  return (
    <Dialog.Root open={!!confirm} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[90] bg-black/40" />
        <Dialog.Popup className="popup-motion fixed top-[24vh] left-1/2 z-[90] w-[420px] max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-xl bg-panel p-5 shadow-[var(--shadow-popover)] outline-none">
          <Dialog.Title className="text-base font-semibold text-pretty text-fg wrap-anywhere">{confirm?.title}</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-pretty text-fg-subtle">{confirm?.text}</Dialog.Description>
          <div className="mt-5 flex justify-end gap-2">
            <Dialog.Close render={<Button>Cancel</Button>} />
            <Button
              variant="danger"
              onClick={() => {
                if (confirm) onConfirm(confirm)
                onClose()
              }}
            >
              {confirm?.action}
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
