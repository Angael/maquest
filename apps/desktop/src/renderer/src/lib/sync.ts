import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SyncStatus } from '../../../main/cloud'
import { api } from './api'
import { useCurrent } from './queries'

export type { SyncStatus }

/** Main-process errors arrive as "Error invoking remote method 'api': Error: …"; keep the message. */
export const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '')

/** The signed-in sync account, kept current across sign-in and sign-out. */
export function useAccount() {
  const qc = useQueryClient()
  useEffect(
    () =>
      window.maquest.onAccountChanged(() => {
        void qc.invalidateQueries({ queryKey: ['app', 'account'] })
        void qc.invalidateQueries({ queryKey: ['app', 'cloud'] })
      }),
    [qc],
  )
  return useQuery({ queryKey: ['app', 'account'], queryFn: () => api.account() })
}

/** Projects in the cloud (empty when signed out). */
export const useCloudProjects = (enabled: boolean) => useQuery({ queryKey: ['app', 'cloud'], queryFn: () => api.cloudProjects(), enabled, staleTime: 30_000 })

/** The open project's sync status, live. */
export function useSyncStatus() {
  const qc = useQueryClient()
  const { data: current } = useCurrent()
  const root = current?.root
  useEffect(
    () =>
      window.maquest.onSyncStatus((s) => {
        const status = s as SyncStatus
        qc.setQueryData(['app', 'sync', status.root], status)
      }),
    [qc],
  )
  return useQuery({ queryKey: ['app', 'sync', root], queryFn: () => api.syncStatus(), enabled: !!root }).data
}

/** Short words for a status, for the title bar button's tooltip and the popover heading. */
export function syncLabel(s: SyncStatus | undefined): string {
  if (!s?.linked) return 'Not synced'
  if (!s.signedIn) return 'Signed out of sync'
  if (s.syncing) return 'Syncing…'
  if (s.conflicts.length) return `${s.conflicts.length} file${s.conflicts.length === 1 ? '' : 's'} changed on both computers`
  if (s.error?.code === 'offline') return 'Offline: changes sync when you’re back online'
  if (s.error?.code === 'too_big') return 'Project too big to sync'
  if (s.error?.code === 'not_found') return 'Removed from the cloud'
  if (s.error) return 'Sync failed'
  return 'Synced'
}
