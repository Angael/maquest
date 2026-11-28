import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { app, BrowserWindow, safeStorage, shell } from 'electron'
import {
  HttpRemote,
  Project,
  SyncError,
  linkProject,
  openConflicts,
  readSyncState,
  resolveConflict,
  syncProject,
  conflictVersions,
  conflictHunks,
  parseFrontmatter,
  keepChoices,
  unlinkProject,
  type CloudProject,
  type Keep,
  type SyncErrorCode,
  type SyncReport,
} from '@maquest/core'
import { logError } from './crash'

/** The sync service; `MAQUEST_SYNC_URL` points tests and local runs at another one. */
export const SYNC_SERVER = (process.env.MAQUEST_SYNC_URL || 'https://maquest-sync.widacki.me').replace(/\/+$/, '')

// ---------- account ----------

type StoredAccount = { server: string; email: string; token: string; encrypted: boolean }
export type Account = { email: string; server: string }

const accountFile = () => path.join(app.getPath('userData'), 'sync-account.json')

function readAccount(): (Account & { token: string }) | null {
  try {
    const a = JSON.parse(fs.readFileSync(accountFile(), 'utf8')) as StoredAccount
    if (a.server !== SYNC_SERVER) return null
    const token = a.encrypted ? safeStorage.decryptString(Buffer.from(a.token, 'base64')) : a.token
    return { email: a.email, server: a.server, token }
  } catch {
    return null
  }
}

function saveAccount(email: string, token: string) {
  const encrypted = safeStorage.isEncryptionAvailable()
  const stored: StoredAccount = { server: SYNC_SERVER, email, encrypted, token: encrypted ? safeStorage.encryptString(token).toString('base64') : token }
  fs.mkdirSync(path.dirname(accountFile()), { recursive: true })
  fs.writeFileSync(accountFile(), JSON.stringify(stored, null, 2), { mode: 0o600 })
}

export function account(): Account | null {
  const a = readAccount()
  return a && { email: a.email, server: a.server }
}

function remote() {
  const a = readAccount()
  if (!a) throw new SyncError('unauthorized', 'Sign in to sync projects between your computers.')
  return new HttpRemote(a.server, a.token)
}

function forgetAccount() {
  fs.rmSync(accountFile(), { force: true })
  broadcast('account:changed')
}

const b64url = (b: Buffer) => b.toString('base64url')
let cancelSignIn: (() => void) | null = null

const PAGE = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:15px system-ui;background:#161311;color:#e8e2dc;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1 style="font-size:20px">${title}</h1><p style="color:#a8a29e">${text}</p></div>`

const SIGN_IN_ERRORS: Record<string, string> = {
  not_allowed: 'This Google account isn’t allowed to use this sync service.',
  denied: 'Sign-in was cancelled.',
  failed: 'Google sign-in failed. Try again.',
}

/** Signs in through the system browser: the service redirects back to a one-shot loopback server here. */
export async function signIn(): Promise<Account> {
  cancelSignIn?.()
  const verifier = b64url(crypto.randomBytes(32))
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest())
  const state = b64url(crypto.randomBytes(16))
  const server = http.createServer()
  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Sign-in timed out. Try again.')), 5 * 60_000)
      cancelSignIn = () => reject(new Error('Sign-in cancelled'))
      server.on('request', (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
          res.writeHead(404).end()
          return
        }
        const error = url.searchParams.get('error')
        const got = url.searchParams.get('code')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(
          error || !got
            ? PAGE('Not signed in', SIGN_IN_ERRORS[error ?? ''] ?? 'Something went wrong.')
            : PAGE('Signed in to Maquest', 'You can close this tab and go back to Maquest.'),
        )
        clearTimeout(timer)
        if (error || !got) reject(new Error(SIGN_IN_ERRORS[error ?? ''] ?? 'Sign-in failed. Try again.'))
        else resolve(got)
      })
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as { port: number }).port
        const url = `${SYNC_SERVER}/auth/start?${new URLSearchParams({ port: String(port), state, challenge })}`
        if (process.env.MAQUEST_SYNC_SIGN_IN === 'fetch') void fetch(url).catch(reject)
        else void shell.openExternal(url).catch(reject)
      })
      server.on('error', reject)
    })
    let res: Response
    try {
      res = await fetch(`${SYNC_SERVER}/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, verifier, device: `${os.hostname()} (${process.platform})` }),
        signal: AbortSignal.timeout(30_000),
      })
    } catch {
      throw new Error('Could not reach the sync service. Check your connection and try again.')
    }
    if (!res.ok) throw new Error('Sign-in failed. Try again.')
    const { token, email } = (await res.json()) as { token: string; email: string }
    saveAccount(email, token)
    broadcast('account:changed')
    // Open projects linked to the cloud start syncing again.
    for (const root of runner.roots()) runner.schedule(root, 0)
    return { email, server: SYNC_SERVER }
  } finally {
    cancelSignIn = null
    server.close()
  }
}

export function stopSignIn() {
  cancelSignIn?.()
}

export async function signOut() {
  const a = readAccount()
  if (a)
    await fetch(`${a.server}/api/logout`, { method: 'POST', headers: { authorization: `Bearer ${a.token}` }, signal: AbortSignal.timeout(5000) }).catch(
      () => {},
    )
  forgetAccount()
  for (const root of runner.roots()) runner.publish(root)
}

// ---------- status ----------

export type SyncStatus = {
  root: string
  /** Linked to a cloud project. */
  linked: boolean
  signedIn: boolean
  syncing: boolean
  error?: { code: SyncErrorCode | 'unknown'; message: string; size?: number; limit?: number }
  conflicts: { path: string; kind: 'text' | 'binary'; choices: Keep[] }[]
  lastSyncAt?: string
}

function broadcast(channel: string, payload?: unknown) {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(channel, payload)
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`

function explain(error: unknown): NonNullable<SyncStatus['error']> {
  if (!(error instanceof SyncError)) return { code: 'unknown', message: error instanceof Error ? error.message : String(error) }
  if (error.code === 'too_big' && error.details.size && error.details.limit)
    return {
      code: 'too_big',
      message: `This project is too big to sync (${mb(error.details.size)} of ${mb(error.details.limit)} allowed). Make it smaller, for example by removing large media.`,
      size: error.details.size,
      limit: error.details.limit,
    }
  return { code: error.code, message: error.message }
}

/** Runs syncs: one at a time per project, debounced after changes, with the outcome published to the windows. */
class SyncRunner {
  private running = new Map<string, Promise<void>>()
  private again = new Set<string>()
  private timers = new Map<string, NodeJS.Timeout>()
  private errors = new Map<string, SyncStatus['error']>()
  private limit: number | undefined
  /** Called after a sync wrote files into a project. */
  onPulled: (root: string, report: SyncReport) => void = () => {}
  private watched = new Set<string>()

  roots() {
    return [...this.watched]
  }

  /** Projects whose changes should sync (the open one). */
  watch(root: string) {
    this.watched.add(root)
  }
  unwatch(root: string) {
    this.watched.delete(root)
    clearTimeout(this.timers.get(root))
    this.timers.delete(root)
  }

  status(root: string): SyncStatus {
    const state = readSyncState(root)
    return {
      root,
      linked: !!state,
      signedIn: !!account(),
      syncing: this.running.has(root),
      error: state ? this.errors.get(root) : undefined,
      conflicts: state ? openConflicts(root).map((c) => ({ path: c.path, kind: c.kind, choices: keepChoices(c.path) })) : [],
      lastSyncAt: state?.lastSyncAt,
    }
  }

  publish(root: string) {
    broadcast('sync:status', this.status(root))
  }

  schedule(root: string, delay = 3000) {
    if (!readSyncState(root) || !account()) return
    clearTimeout(this.timers.get(root))
    this.timers.set(
      root,
      setTimeout(() => {
        this.timers.delete(root)
        void this.run(root).catch(() => {})
      }, delay),
    )
  }

  /** Syncs now (after any sync already running). Rejects with the sync error, which is also published. */
  run(root: string): Promise<void> {
    const current = this.running.get(root)
    if (current) {
      this.again.add(root)
      return current
    }
    const job = (async () => {
      this.publish(root)
      try {
        const r = remote()
        this.limit ??= (await r.me()).maxProjectBytes
        const report = await syncProject(root, r, { maxBytes: this.limit })
        this.errors.delete(root)
        if (report.pulled.length) this.onPulled(root, report)
      } catch (error) {
        const e = explain(error)
        this.errors.set(root, e)
        if (e.code === 'unauthorized') forgetAccount()
        if (!['offline', 'unauthorized', 'too_big', 'not_found'].includes(e.code)) logError(`Syncing ${root}`, error)
        throw error
      } finally {
        this.running.delete(root)
        this.publish(root)
        if (this.again.delete(root)) this.schedule(root, 0)
      }
    })()
    this.running.set(root, job)
    return job
  }

  /** Clears a waiting sync and runs it now, giving up after `timeout` (closing must not hang on a slow network). */
  async flush(root: string, timeout = 5000) {
    const pending = this.timers.has(root)
    clearTimeout(this.timers.get(root))
    this.timers.delete(root)
    if (!readSyncState(root) || !account()) return
    const job = pending || !this.running.has(root) ? this.run(root) : this.running.get(root)!
    await Promise.race([job.catch(() => {}), new Promise((r) => setTimeout(r, timeout))])
  }

  forget(root: string) {
    this.errors.delete(root)
  }
}

export const runner = new SyncRunner()

// ---------- cloud projects ----------

export type CloudList = { signedIn: boolean; projects: CloudProject[]; error?: string }

export async function cloudProjects(): Promise<CloudList> {
  if (!account()) return { signedIn: false, projects: [] }
  try {
    return { signedIn: true, projects: await remote().list() }
  } catch (error) {
    const e = explain(error)
    if (e.code === 'unauthorized') forgetAccount()
    return { signedIn: e.code !== 'unauthorized', projects: [], error: e.message }
  }
}

/** Where downloaded projects go: Documents/Maquest/<name> (`MAQUEST_DOWNLOAD_DIR` for tests), numbered when taken. */
function downloadFolder(name: string) {
  const parent = process.env.MAQUEST_DOWNLOAD_DIR || path.join(app.getPath('documents'), 'Maquest')
  const base = name.replaceAll(/[/\\:*?"<>|]/g, '-').trim() || 'Project'
  for (let i = 1; ; i++) {
    const dir = path.join(parent, i === 1 ? base : `${base} (${i})`)
    if (!fs.existsSync(dir)) return dir
  }
}

/** Downloads a cloud project into a new folder; returns the folder. */
export async function download(id: string, name: string): Promise<string> {
  const root = downloadFolder(name)
  fs.mkdirSync(root, { recursive: true })
  try {
    linkProject(root, SYNC_SERVER, id)
    await runner.run(root)
    if (!Project.isProject(root)) throw new Error('The cloud copy has no maquest.json, so it isn’t a Maquest project')
    // Empty folders don't sync; a project expects its standard ones.
    Project.init(root, { name })
    return root
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true })
    throw error
  }
}

/** Starts syncing a project folder: creates its cloud copy and uploads everything. */
export async function upload(root: string) {
  const r = remote()
  const created = await r.create(new Project(root).config().name)
  linkProject(root, SYNC_SERVER, created.id)
  try {
    await runner.run(root)
  } catch (error) {
    // A first upload that can't finish leaves nothing behind in the cloud.
    unlinkProject(root)
    runner.forget(root)
    await r.remove(created.id).catch(() => {})
    runner.publish(root)
    throw error
  }
}

/** Deletes the cloud copy; the folder on this computer stays and stops syncing. */
export async function removeFromCloud(target: { root?: string; id?: string }) {
  const id = target.id ?? (target.root ? readSyncState(target.root)?.projectId : undefined)
  if (!id) throw new Error('This project isn’t in the cloud')
  await remote()
    .remove(id)
    .catch((error: unknown) => {
      if (!(error instanceof SyncError && error.code === 'not_found')) throw error
    })
  if (target.root) {
    unlinkProject(target.root)
    runner.forget(target.root)
    runner.publish(target.root)
  }
}

/** Stops syncing a folder whose cloud copy is gone; files stay. */
export function stopSyncing(root: string) {
  unlinkProject(root)
  runner.forget(root)
  runner.publish(root)
}

/** The cloud project a folder is linked to, if any. */
export const linkedId = (root: string) => readSyncState(root)?.projectId

// ---------- conflicts ----------

export type ConflictDetail = {
  path: string
  /** A node's title, or the file name. */
  title: string
  kind: 'text' | 'binary'
  choices: Keep[]
  /** The parts both computers changed (text files). */
  hunks: { mine: string; theirs: string }[]
}

export function conflictDetails(root: string): ConflictDetail[] {
  const dec = new TextDecoder()
  return openConflicts(root).map((c) => {
    const v = conflictVersions(root, c)
    const hunks =
      c.kind === 'text' ? conflictHunks(v.base ? dec.decode(v.base) : '', v.local ? dec.decode(v.local) : '', v.remote ? dec.decode(v.remote) : '') : []
    const name = c.path
      .split('/')
      .at(-1)!
      .replace(/\.(md|markdown)$/i, '')
    let title = name
    if (/\.(md|markdown)$/i.test(c.path) && v.local) {
      const t = parseFrontmatter(dec.decode(v.local)).data.title
      if (typeof t === 'string' && t.trim()) title = t
    }
    return { path: c.path, title, kind: c.kind, choices: keepChoices(c.path), hunks }
  })
}

export function resolve(root: string, rel: string, keep: Keep) {
  resolveConflict(root, rel, keep)
  runner.publish(root)
  runner.schedule(root, 0)
}
