# Cloud sync — live feature note

Living document for syncing projects between the author's computers through a small self-hosted service. Keep
**Status** and **Log** current. Branch for the first iteration: `feat/cloud-sync`.

## Requirements (from the author)

- [x] Small Go service in a small Docker image, hosted on Dokploy at `maquest-sync.widacki.me` (Dokploy builds the
      image from `services/sync/Dockerfile`; no GitHub Actions for it).
- [x] Google sign-in; only emails in an allowlist (two people for now). Every project is private to its owner, with no
      sharing or collaboration.
- [x] Data on a volume (SQLite + content-addressed files).
- [x] Only the current state is kept. No commits, history or rollback. A revision number (ETag) detects that both
      computers changed the project.
- [x] Projects up to 200 MB. Bigger projects fail to sync with a clear error in the app.
- [x] Sync runs on project open, debounced after changes, and on close.
- [x] Conflicts are resolved on the user's machine: in the app (keep mine / keep theirs / keep both) or through MCP,
      where the agent merges, reports what it did, and asks only about true ambiguities.
- [x] Git integration is removed from the app entirely (no pull/push, no git instructions for agents, no `.gitignore`
      writing). Existing `.git` folders are left alone and never synced.
- [x] The start screen remembers projects (on this computer and in the cloud), shows errors for missing ones, and
      always asks which project to open (no auto-reopen of the last project).

## Design

### Service (`services/sync`, Go)

- Single binary, `CGO_ENABLED=0`, SQLite through `modernc.org/sqlite`, Google OAuth through `golang.org/x/oauth2`.
  Distroless static image, data in `/data` (`maquest.db` + `projects/<id>/blobs/<hh>/<sha256>`).
- Env: `PUBLIC_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ALLOWED_EMAILS` (comma-separated),
  `DATA_DIR` (`/data`), `PORT` (`8080`), `MAX_PROJECT_BYTES` (`209715200`). `DEV_EMAIL` (tests and local
  development only) skips Google and signs everyone in as that email. The server refuses to start with neither Google
  config nor `DEV_EMAIL`.

#### Sign-in (browser + loopback, PKCE-style)

1. The app listens on `127.0.0.1:<port>`, makes a random `verifier` and `state`, and opens
   `GET /auth/start?port=&state=&challenge=base64url(sha256(verifier))` in the system browser.
2. The server redirects to Google (`openid email`, redirect `PUBLIC_URL/auth/callback`). On the callback it reads the
   verified email from Google's userinfo endpoint and checks the allowlist. It then redirects to
   `http://127.0.0.1:<port>/callback?state=&code=<one-time code>`, or `?state=&error=not_allowed|denied|failed`.
3. The app posts `POST /auth/token {code, verifier, device}` and receives `{token, email}`. Tokens are random,
   stored hashed, and don't expire. `POST /api/logout` revokes the token in use.

#### API (all `/api/*` need `Authorization: Bearer <token>`; errors are `{error, message}`)

| Request                                              | Result                                                                                                                                                                                                                 |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/me`                                        | `{email, maxProjectBytes}`                                                                                                                                                                                             |
| `GET /api/projects`                                  | `{projects: [{id, name, rev, size, files, updatedAt}]}` (owner's only)                                                                                                                                                 |
| `POST /api/projects {name}`                          | the new project, `rev: 0`, no files                                                                                                                                                                                    |
| `DELETE /api/projects/{id}`                          | `204`, removes the project and its blobs                                                                                                                                                                               |
| `GET /api/projects/{id}`                             | `{id, name, rev, size, updatedAt, files: {path: {hash, size}}}`, `ETag: "<rev>"`                                                                                                                                       |
| `POST /api/projects/{id}/missing {hashes}`           | `{missing: [...]}`: which blobs the server doesn't have                                                                                                                                                                |
| `PUT /api/projects/{id}/blobs/{sha256}`              | raw bytes. Hash verified, idempotent, `413 too_big` past the limit                                                                                                                                                     |
| `GET /api/projects/{id}/blobs/{sha256}`              | raw bytes                                                                                                                                                                                                              |
| `PUT /api/projects/{id}/files` + `If-Match: "<rev>"` | body `{name?, files}`. `412 conflict {rev}` when the revision moved, `413 too_big {size, limit}`, `400 missing_blobs {missing}`, else `{rev, updatedAt}`. Unreferenced blobs older than an hour are deleted afterwards |
| `GET /healthz`                                       | `ok`                                                                                                                                                                                                                   |

Paths are relative, `/`-separated, without `..`, empty segments, backslashes or a leading `/`. Unknown projects and
other owners' projects return `404 not_found`.

### Client (`packages/core/src/sync/`, used by the app and the MCP server)

- Machine-local state in `.maquest/sync/` (never synced, archived or watched for live refresh):
  - `state.json`: `{server, projectId, rev, base: {path: hash}, stat: {path: [size, mtimeMs, hash]}, conflicts, lastPull, lastSyncAt}`
  - `base/<hash>`: last-synced copies of text files (`.md`, `.json`, `.txt`, …), needed for 3-way merges.
  - `remote/<hash>`: the other computer's version of conflicting files.
  - `resolutions.json`: decisions from the app or MCP that the next sync applies.
  - `replaced/<date>/<path>`: local files a sync or a "keep theirs" overwrote. Pruned after 30 days.
- Never synced: `.git/`, `node_modules/`, `.maquest/sync/`, `.mcp.json`, `.cursor/`, `.codex/`, `*.tmp`, `.DS_Store`,
  `guidelines/usage.json`.
- One sync: scan local files (hash, cached by size+mtime), fetch the remote manifest, then for each path compare
  local `L`, base `B` and remote `R`:
  - `L == R`: nothing to do. `L == B`: take remote (write or delete). `R == B`: keep local.
  - Deleted on one side, edited on the other: the edit wins.
  - Changed on both sides: merge. JSON merges key by key, and arrays of objects with `id` merge by id
    (`graph.json`, `maquest.json`, maps). Markdown merges frontmatter like JSON and the body as a line-based 3-way
    merge (`node-diff3`). Binary files and merges that overlap become **conflicts**.
- Conflicting paths keep their local file and their old base. Everything else is still pulled and pushed, so a
  conflict never blocks the rest of the project. The commit sends the remote version for conflicting paths.
- A commit is `PUT files` with `If-Match` on the revision it started from. On `412`, the client starts over (at most 3 times).
- Resolving a conflict sets the path's base to the remote hash it was decided against, then writes:
  - `mine`: the file stays and is pushed.
  - `theirs`: the remote copy is written; the local file goes to `replaced/` first.
  - `both`: the local file stays, and the remote copy is written next to it as `<name> (other computer).<ext>`.
  - merged by the agent: the agent writes the merged content, then resolves with `mine`.
- "Decide later" just closes the dialog. Conflicts stay listed and come back on the next sync.

### App

- Account (sign-in, email, sign-out) on the start screen. The token is encrypted with Electron `safeStorage` in
  `userData/sync-account.json`. The server URL defaults to `https://maquest-sync.widacki.me`; `MAQUEST_SYNC_URL`
  overrides it (tests, local runs).
- The start screen lists every project it knows: recents on this computer, with a cloud status for linked ones,
  plus cloud projects not on this computer yet. Clicking a cloud project downloads it to `Documents/Maquest/<name>`
  and opens it. Missing folders show "Folder not found" with Locate… and Remove. Local projects have "Upload to
  cloud", and linked ones "Remove from cloud" (with a confirmation).
- In a project, the title bar's cloud button shows sync status (synced, syncing, offline, error, too big, conflicts)
  with Sync now, and opens the conflicts dialog. A file change triggers a sync after 3 s of quiet. Closing the
  project or the window syncs first, waiting at most 5 s.
- Pulled files refresh open views through the normal file watcher. Undo history is reset after a pull.

### MCP

- `sync` tool: `status` (default; link, last sync, conflicts), `conflict {path}` (the merge with conflict markers,
  or a binary note), and `resolve {path, keep: mine|theirs|both, content?}`. `content` writes the merged file
  first, then resolves as `mine`. The network sync itself is the app's job: the app notices resolutions and syncs.
- Tool results start with a notice when the conflict set changes, and when a pull changed files since the agent
  last looked ("re-read before editing").

## Status

First iteration implemented on `feat/cloud-sync`: service, core engine, MCP tool, desktop app, start screen.

To go live (the author's steps, outside the repo):

1. Google Cloud Console: create an OAuth client of type **Web application** with redirect URI
   `https://maquest-sync.widacki.me/auth/callback`. Use the consent screen in Testing mode, with both emails as test
   users.
2. Dokploy: an application built from this repo with Dockerfile `services/sync/Dockerfile` and context
   `services/sync`; a volume on `/data`; domain `maquest-sync.widacki.me` → port 8080 with HTTPS; env
   `PUBLIC_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ALLOWED_EMAILS`.

Ideas for later: show sync progress for large uploads; a pull while a project is open in another window.

## Log

- 2026-11-29: Design agreed with the author.
- 2026-11-29: First iteration landed. Go service (24 MB image) with tests; core engine with JSON-by-id, frontmatter
  and diff3 merges, later `updated` stamp wins; MCP `sync` tool and notices; desktop sign-in, upload/download, cloud
  status button, conflict dialog; start screen lists projects on this computer and in the cloud and no longer
  auto-opens. Git integration removed. e2e covers two computers with a conflict against the real service.
