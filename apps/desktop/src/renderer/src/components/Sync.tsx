import { useEffect, useRef, useState } from 'react'
import { Dialog } from '@base-ui/react/dialog'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Cloud, CloudAlert, CloudCheck, CloudOff, CloudUpload, LoaderCircle, LogIn, RefreshCw, X } from 'lucide-react'
import { toast } from 'sonner'
import { create } from 'zustand'
import type { ConflictDetail } from '../../../main/cloud'
import { api } from '../lib/api'
import { errorText, syncLabel, useAccount, useSyncStatus, type SyncStatus } from '../lib/sync'
import { ago, absolute } from '../lib/time'
import { flushPending } from '../lib/pending'
import { Button, IconButton, Popover, cn } from './ui'

const useConflictDialog = create<{ open: boolean; setOpen: (open: boolean) => void }>((set) => ({ open: false, setOpen: (open) => set({ open }) }))
export const openConflicts = () => useConflictDialog.getState().setOpen(true)

/** Syncs the open project now, saving unsaved typing first; failures show on the cloud button and as a toast. */
export async function syncNow() {
  await flushPending()
  try {
    await api.syncNow()
  } catch (error) {
    toast.error('Couldn’t sync', { id: 'sync-error', description: errorText(error) })
  }
}

function statusIcon(s: SyncStatus | undefined) {
  if (!s?.linked || !s.signedIn) return CloudOff
  if (s.syncing) return LoaderCircle
  if (s.conflicts.length || (s.error && s.error.code !== 'offline')) return CloudAlert
  if (s.error) return CloudOff
  return CloudCheck
}

/** The title bar's cloud button: sync status at a glance, details and actions on click. */
export function SyncButton() {
  const status = useSyncStatus()
  const Icon = statusIcon(status)
  const label = syncLabel(status)
  const alert = !!status?.conflicts.length || (status?.error && status.error.code !== 'offline')
  return (
    <Popover
      className="w-[320px]"
      trigger={
        <IconButton
          icon={Icon}
          label={label}
          aria-busy={status?.syncing}
          data-sync-status={!status?.linked ? 'off' : status.syncing ? 'syncing' : status.conflicts.length ? 'conflicts' : status.error ? 'error' : 'synced'}
          className={cn(status?.syncing && '[&_svg]:animate-spin', alert && 'text-warning', !status?.linked && 'text-fg-faint')}
        />
      }
    >
      <SyncPanel status={status} />
    </Popover>
  )
}

function SyncPanel({ status }: { status: SyncStatus | undefined }) {
  const qc = useQueryClient()
  const { data: account } = useAccount()
  const [busy, setBusy] = useState(false)
  const act = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
      await qc.invalidateQueries({ queryKey: ['app'] })
    } catch (error) {
      toast.error(what, { description: errorText(error) })
    } finally {
      setBusy(false)
    }
  }
  if (!status) return null
  const body = (() => {
    if (!account)
      return (
        <>
          <p className="text-pretty">Sign in to keep this project in sync between your computers.</p>
          <Button variant="primary" disabled={busy} onClick={() => void act('Couldn’t sign in', () => api.signIn())}>
            <LogIn size={14} aria-hidden />
            Sign in with Google
          </Button>
        </>
      )
    if (!status.linked)
      return (
        <>
          <p className="text-pretty">
            This project is only on this computer. Upload it to open it on your other computers too; changes then sync on their own.
          </p>
          <Button variant="primary" disabled={busy} onClick={() => void act('Couldn’t upload the project', () => api.uploadProject())}>
            {busy ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <CloudUpload size={14} aria-hidden />}
            {busy ? 'Uploading…' : 'Upload to cloud'}
          </Button>
        </>
      )
    if (status.error?.code === 'not_found')
      return (
        <>
          <p className="text-pretty">This project was removed from the cloud. Your files here are fine.</p>
          <div className="flex gap-2">
            <Button
              variant="primary"
              disabled={busy}
              onClick={() =>
                void act('Couldn’t upload the project', async () => {
                  await api.stopSyncing()
                  await api.uploadProject()
                })
              }
            >
              Upload again
            </Button>
            <Button disabled={busy} onClick={() => void act('Couldn’t stop syncing', () => api.stopSyncing())}>
              Stop syncing
            </Button>
          </div>
        </>
      )
    return (
      <>
        {status.error && <p className={cn('text-pretty', status.error.code === 'offline' ? 'text-fg-muted' : 'text-danger')}>{status.error.message}</p>}
        {status.conflicts.length > 0 && (
          <>
            <p className="text-pretty">
              {status.conflicts.length === 1 ? 'One file was' : `${status.conflicts.length} files were`} changed on both computers. Everything else is in sync.
            </p>
            <Button variant="primary" onClick={openConflicts}>
              Review changes…
            </Button>
          </>
        )}
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-fg-subtle" title={status.lastSyncAt ? absolute.format(new Date(status.lastSyncAt)) : undefined}>
            {status.syncing ? 'Syncing…' : status.lastSyncAt ? `Last synced ${ago(status.lastSyncAt) ?? ''}` : 'Not synced yet'}
          </span>
          <Button size="sm" disabled={status.syncing} onClick={() => void syncNow()}>
            <RefreshCw size={12} aria-hidden />
            Sync now
          </Button>
        </div>
      </>
    )
  })()
  return (
    <div className="flex flex-col gap-3 p-3 text-sm text-fg-muted">
      <div className="flex items-center gap-2">
        <Cloud size={14} className="text-fg-subtle" aria-hidden />
        <span className="font-medium text-fg">{syncLabel(status)}</span>
      </div>
      {body}
      {account && <p className="truncate text-2xs text-fg-faint">Signed in as {account.email}</p>}
    </div>
  )
}

const CHOICE_LABEL = { mine: 'Keep this computer’s', theirs: 'Keep the other computer’s', both: 'Keep both' } as const
const CHOICE_HINT = {
  mine: 'The other computer gets this version.',
  theirs: 'This computer gets the other version (yours is kept in .maquest/sync/replaced).',
  both: 'Markdown: the other version is added below yours. Other files: saved as a copy next to it.',
} as const

/** One side of a changed part, trimmed so a huge change doesn't take over the dialog. */
function Side({ title, text }: { title: string; text: string }) {
  const shown = text.length > 1200 ? `${text.slice(0, 1200)}…` : text
  return (
    <div className="min-w-0 flex-1 rounded-md bg-surface p-2">
      <div className="mb-1 text-2xs font-medium text-fg-subtle">{title}</div>
      <pre className="max-h-40 overflow-y-auto font-mono text-2xs whitespace-pre-wrap text-fg-muted wrap-anywhere">{shown || '(empty)'}</pre>
    </div>
  )
}

function ConflictRow({ c, onDone }: { c: ConflictDetail; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const decide = async (keep: (typeof c.choices)[number]) => {
    setBusy(true)
    try {
      await api.resolveConflict(c.path, keep)
      onDone()
    } catch (error) {
      toast.error('Couldn’t keep that version', { description: errorText(error) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <li className="border-b border-line px-5 py-4 last:border-b-0">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="truncate font-serif text-base text-fg">{c.title}</span>
        <span className="truncate font-mono text-2xs text-fg-faint">{c.path}</span>
      </div>
      {c.kind === 'binary' ? (
        <p className="mt-1 text-xs text-fg-subtle">Both computers have a different version of this file.</p>
      ) : (
        <div className="mt-2 flex flex-col gap-2">
          {c.hunks.slice(0, 3).map((h, i) => (
            <div key={i} className="flex gap-2">
              <Side title="This computer" text={h.mine} />
              <Side title="Other computer" text={h.theirs} />
            </div>
          ))}
          {c.hunks.length > 3 && <p className="text-xs text-fg-subtle">+{c.hunks.length - 3} more changed parts</p>}
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {c.choices.map((keep) => (
          <Button
            key={keep}
            size="sm"
            variant={keep === 'mine' ? 'subtle' : 'outline'}
            disabled={busy}
            title={CHOICE_HINT[keep]}
            onClick={() => void decide(keep)}
          >
            {CHOICE_LABEL[keep]}
          </Button>
        ))}
      </div>
    </li>
  )
}

/** Files changed on both computers, one decision each. "Decide later" leaves everything as it is. */
export function ConflictDialog() {
  const open = useConflictDialog((s) => s.open)
  const setOpen = useConflictDialog((s) => s.setOpen)
  const status = useSyncStatus()
  const count = status?.conflicts.length ?? 0
  const { data: conflicts, refetch } = useQuery({
    queryKey: ['app', 'conflicts', status?.root, count],
    queryFn: () => api.conflicts(),
    enabled: open && !!status,
  })
  // Close once everything is decided (here or by the agent).
  useEffect(() => {
    if (open && status && !count) setOpen(false)
  }, [open, status, count, setOpen])
  return (
    <Dialog.Root open={open} onOpenChange={(o) => setOpen(o)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[90] bg-black/40" />
        <Dialog.Popup className="popup-motion fixed top-[10vh] left-1/2 z-[90] flex max-h-[80vh] w-[720px] max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col overflow-hidden rounded-xl bg-panel shadow-[var(--shadow-popover)] outline-none">
          <div className="flex shrink-0 items-start gap-2 border-b border-line py-3 pr-2 pl-5">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-base font-semibold text-fg">Changed on both computers</Dialog.Title>
              <Dialog.Description className="mt-0.5 text-xs text-pretty text-fg-subtle">
                These files were edited here and on your other computer, in the same places. Pick which version to keep, or ask your agent to combine them
                (“resolve the sync conflicts”).
              </Dialog.Description>
            </div>
            <Dialog.Close render={<IconButton icon={X} label="Close" shortcut="Esc" size="sm" />} />
          </div>
          <ul className="min-h-0 overflow-y-auto">
            {conflicts?.map((c) => (
              <ConflictRow key={c.path} c={c} onDone={() => void refetch()} />
            ))}
          </ul>
          <div className="flex shrink-0 justify-end border-t border-line px-5 py-3">
            <Dialog.Close render={<Button>Decide later</Button>} />
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

/** Tells the user about sync events worth interrupting for: new conflicts and errors they need to act on. */
export function SyncNotices() {
  const status = useSyncStatus()
  const seen = useRef<{ conflicts: string; error: string } | null>(null)
  useEffect(() => {
    if (!status || status.syncing) return
    const conflicts = status.conflicts.map((c) => c.path).join('|')
    const error = status.error && status.error.code !== 'offline' ? `${status.error.code}:${status.error.message}` : ''
    const before = seen.current
    seen.current = { conflicts, error }
    if (conflicts && conflicts !== before?.conflicts)
      toast.warning(
        status.conflicts.length === 1 ? 'A file was changed on both computers' : `${status.conflicts.length} files were changed on both computers`,
        {
          id: 'sync-conflicts',
          description: 'Everything else synced. Pick which version to keep.',
          duration: 15_000,
          action: { label: 'Review', onClick: openConflicts },
        },
      )
    if (error && error !== before?.error) toast.error(syncLabel(status), { id: 'sync-error', description: status.error!.message, duration: 12_000 })
  }, [status])
  useEffect(
    () => () => {
      toast.dismiss('sync-conflicts')
      toast.dismiss('sync-error')
    },
    [],
  )
  return null
}
