# Maquest sync server

A small Go service that stores Maquest projects in the cloud so they can be synced between machines. One static
binary, SQLite (`modernc.org/sqlite`, no CGO) for metadata, and content-addressed blobs on disk. Sign-in is Google
OAuth restricted to an email allowlist; the app gets a long-lived bearer token through a browser + loopback flow.

Design and client behaviour live in [`docs/features/sync.md`](../../docs/features/sync.md).

## Environment

| Variable               | Default     | Notes                                                                                    |
| ---------------------- | ----------- | ---------------------------------------------------------------------------------------- |
| `PUBLIC_URL`           |             | e.g. `https://maquest-sync.widacki.me`; the OAuth redirect is `PUBLIC_URL/auth/callback` |
| `GOOGLE_CLIENT_ID`     |             | OAuth client (Web application)                                                           |
| `GOOGLE_CLIENT_SECRET` |             |                                                                                          |
| `ALLOWED_EMAILS`       |             | comma-separated, case-insensitive; required with Google sign-in                          |
| `DATA_DIR`             | `./data`    | `/data` in the Docker image; holds `maquest.db` and `projects/<id>/blobs/`               |
| `PORT`                 | `8080`      |                                                                                          |
| `MAX_PROJECT_BYTES`    | `209715200` | per-project size limit (200 MiB)                                                         |
| `DEV_EMAIL`            |             | local development and tests only: skips Google and signs everyone in as this email       |

The server refuses to start without either the three Google variables or `DEV_EMAIL`.

## Local development

```sh
DEV_EMAIL=me@example.com go run .
go test ./...
```

## Deploying on Dokploy

1. Create an Application from this repository.
2. Build type **Dockerfile**, Dockerfile path `services/sync/Dockerfile`, build context `services/sync`.
3. Environment: `PUBLIC_URL=https://maquest-sync.widacki.me`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
   `ALLOWED_EMAILS=a@example.com,b@example.com`.
4. Mounts: add a volume mounted at `/data` (the image runs as uid 65532 and `/data` is pre-owned by it).
5. Domains: `maquest-sync.widacki.me`, container port `8080`, HTTPS on (Let's Encrypt).
6. Deploy and check `https://maquest-sync.widacki.me/healthz` returns `ok`.

## Google Cloud Console

1. Create (or pick) a project at <https://console.cloud.google.com/>.
2. **APIs & Services → OAuth consent screen**: user type External, app name "Maquest", scopes `openid` and `email`.
   Leaving it in **Testing** mode is fine; add the allowed emails as test users.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**, application type **Web application**.
   Authorized redirect URI: `https://maquest-sync.widacki.me/auth/callback`.
4. Copy the client ID and secret into the Dokploy environment.

## API summary

All `/api/*` routes need `Authorization: Bearer <token>`; errors are JSON `{error, message}`.

- Sign-in: `GET /auth/start?port&state&challenge` → Google → `http://127.0.0.1:<port>/callback?state&code`
  (or `&error=not_allowed|denied|failed`), then `POST /auth/token {code, verifier, device}` → `{token, email}`.
- `GET /api/me`, `POST /api/logout`
- `GET|POST /api/projects`, `GET|DELETE /api/projects/{id}`
- `POST /api/projects/{id}/missing`, `PUT|GET /api/projects/{id}/blobs/{sha256}`
- `PUT /api/projects/{id}/files` with `If-Match: "<rev>"` (compare-and-swap commit of the whole manifest)
- `GET /healthz`

See [`docs/features/sync.md`](../../docs/features/sync.md) for the full table.
