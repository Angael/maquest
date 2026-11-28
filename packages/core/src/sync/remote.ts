import type { Manifest } from './files'

export type SyncErrorCode = 'conflict' | 'too_big' | 'not_found' | 'unauthorized' | 'offline' | 'missing_blobs' | 'server'

export class SyncError extends Error {
  constructor(
    readonly code: SyncErrorCode,
    message: string,
    readonly details: { rev?: number; size?: number; limit?: number; missing?: string[] } = {},
  ) {
    super(message)
  }
}

export type CloudProject = { id: string; name: string; rev: number; size: number; files: number; updatedAt: string }
export type RemoteManifest = { id: string; name: string; rev: number; size: number; updatedAt: string; files: Manifest }

/** The sync service, as the sync engine needs it. `HttpRemote` talks to the real one; tests use an in-memory one. */
export interface Remote {
  me(): Promise<{ email: string; maxProjectBytes: number }>
  list(): Promise<CloudProject[]>
  create(name: string): Promise<CloudProject>
  remove(id: string): Promise<void>
  manifest(id: string): Promise<RemoteManifest>
  missing(id: string, hashes: string[]): Promise<string[]>
  upload(id: string, hash: string, data: Uint8Array): Promise<void>
  download(id: string, hash: string): Promise<Uint8Array>
  /** Replaces the project's files if it is still at `rev`; throws SyncError 'conflict' otherwise. */
  commit(id: string, rev: number, files: Manifest, name?: string): Promise<{ rev: number; updatedAt: string }>
}

type ErrorBody = { error?: string; message?: string; rev?: number; size?: number; limit?: number; missing?: string[] }

/** The sync service over HTTPS. */
export class HttpRemote implements Remote {
  constructor(
    readonly server: string,
    private readonly token: string,
    private readonly timeoutMs = 60_000,
  ) {}

  private async request(method: string, route: string, opts: { json?: unknown; body?: Uint8Array; headers?: Record<string, string> } = {}) {
    let res: Response
    try {
      res = await fetch(new URL(route, this.server), {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(opts.json !== undefined && { 'content-type': 'application/json' }),
          ...(opts.body && { 'content-type': 'application/octet-stream' }),
          ...opts.headers,
        },
        body: opts.json !== undefined ? JSON.stringify(opts.json) : (opts.body as BodyInit | undefined),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new SyncError('offline', `Could not reach the sync service (${error instanceof Error ? error.message : String(error)})`)
    }
    if (res.ok) return res
    const body = (await res.json().catch(() => ({}))) as ErrorBody
    const message = body.message || `${res.status} ${res.statusText}`
    if (res.status === 401) throw new SyncError('unauthorized', 'Signed out of the sync service. Sign in again.')
    if (res.status === 404) throw new SyncError('not_found', 'This project is no longer in the cloud.')
    if (res.status === 412) throw new SyncError('conflict', message, { rev: body.rev })
    if (res.status === 413) throw new SyncError('too_big', message, { size: body.size, limit: body.limit })
    if (body.error === 'missing_blobs') throw new SyncError('missing_blobs', message, { missing: body.missing })
    throw new SyncError('server', `Sync service error: ${message}`)
  }

  async me() {
    return (await (await this.request('GET', '/api/me')).json()) as { email: string; maxProjectBytes: number }
  }
  async list() {
    return ((await (await this.request('GET', '/api/projects')).json()) as { projects: CloudProject[] }).projects
  }
  async create(name: string) {
    return (await (await this.request('POST', '/api/projects', { json: { name } })).json()) as CloudProject
  }
  async remove(id: string) {
    await this.request('DELETE', `/api/projects/${encodeURIComponent(id)}`)
  }
  async manifest(id: string) {
    const m = (await (await this.request('GET', `/api/projects/${encodeURIComponent(id)}`)).json()) as RemoteManifest
    return { ...m, files: m.files ?? {} }
  }
  async missing(id: string, hashes: string[]) {
    if (!hashes.length) return []
    return ((await (await this.request('POST', `/api/projects/${encodeURIComponent(id)}/missing`, { json: { hashes } })).json()) as { missing: string[] })
      .missing
  }
  async upload(id: string, hash: string, data: Uint8Array) {
    await this.request('PUT', `/api/projects/${encodeURIComponent(id)}/blobs/${hash}`, { body: data })
  }
  async download(id: string, hash: string) {
    return new Uint8Array(await (await this.request('GET', `/api/projects/${encodeURIComponent(id)}/blobs/${hash}`)).arrayBuffer())
  }
  async commit(id: string, rev: number, files: Manifest, name?: string) {
    const res = await this.request('PUT', `/api/projects/${encodeURIComponent(id)}/files`, {
      json: { files, ...(name && { name }) },
      headers: { 'if-match': `"${rev}"` },
    })
    return (await res.json()) as { rev: number; updatedAt: string }
  }
}
