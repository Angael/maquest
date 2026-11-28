import { toast } from 'sonner'
import { api } from './api'
import { flushPending } from './pending'

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/** Saves the open project as a .zip (unsaved typing first), and says where it went. */
export async function exportProject() {
  try {
    await flushPending()
    const file = await api.exportProject()
    if (file) toast.success('Project exported', { description: file, action: { label: 'Show', onClick: () => void api.showPath(file) } })
  } catch (error) {
    toast.error('Couldn’t export the project', { description: message(error) })
  }
}

/** Imports a project .zip and opens it in place of the open project; `leave` comes from useLeaveProject(). */
export async function importProject(leave: (open: () => Promise<unknown>) => Promise<void>) {
  try {
    await leave(() => api.importProject())
  } catch (error) {
    toast.error('Couldn’t import the project', { description: message(error) })
  }
}
