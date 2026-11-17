# Operations

For the app's owners. Developer setup is in the repo's `README.md`; module contracts in
`CONTRACTS.md`.

## Deployment

- Internal app `orb-cut-lite` on the Exowatt platform (`app-manifest.yml`): Node runtime, one
  LXC container (`deploy_mode: lxc`; 2 GB RAM, a 16 GB disk shared with the app), port 8000,
  health check `/api/health`. Public without SSO: `/api/health`, `/preview`, `/api/openapi.json`.
- Services: **PostgreSQL** (cuts, members, live documents, versions, media and render rows, agent
  runs, keys) and **MinIO** (S3: media originals, proxies, posters, peaks, renders).
- System packages: `ffmpeg`, `python3`, `python3-pil`, `fonts-dejavu-core` (the renderer).
- Surfaces: HTTP (SSO, `api_auth: both`: SSO or a personal `ocl_` key) and MCP at `/mcp`
  (internal). WebSockets are on (`/collab`).
- LLM: `claude-sonnet-5-5` and `claude-opus-5-5` through the gateway, 60 requests a minute.
- CI/CD: Roadrunner (`.woodpecker/`). A push to `main` that passes CI deploys the app; a change
  under `docs/` or `mkdocs.yml` also publishes <https://orb-cut-lite.docs.exowatt.com>. A manual
  pipeline with `APP_SETUP=1` re-runs the platform setup. There are no GitHub Actions workflows.
- Migrations (`migrations/*.sql`) run in the pre-start hook (`node dist/server/migrate.js`) and
  again on server start (idempotent, advisory-locked).

## Environment

Set by the manifest or injected by the platform:

| Variable | Use |
| --- | --- |
| `NODE_ENV` | `production` turns off the dev identities (`?as=`, `x-dev-user`, `DEV_USER_EMAIL`) |
| `PORT`, `HOST` | listen address (8000, `0.0.0.0`) |
| `APP_BASE_URL` | `https://orb-cut-lite.apps.exowatt.com` |
| `DATABASE_URL` | PostgreSQL |
| `S3_ENDPOINT_URL`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `S3_REGION` | object storage (region default `us-east-1`); without them the server stores files under `STORAGE_DIR` |
| `EXOWATT_AUTH_AUDIENCE` | accepted Google ID token audiences (comma-separated) |
| `EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS` | who can sign in (default `exowatt.com`) |
| `EXOWATT_AUTH_TRUST_HEADERS_WITHOUT_JWT` | `true`: trust `X-Auth-Request-Email` alone (only behind an edge that strips it) |
| `EXOWATT_APP_HOSTNAMES` | when set, `/mcp` refuses other `Host` headers |
| `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` | the LLM gateway for the agent (`LLM_GATEWAY_URL`, `LLM_API_KEY` as a fallback) |
| `OCL_PYTHON` | the renderer's python (`python3`; else `PYTHON`, else `python3`) |
| `WORK_DIR` | `/var/tmp/orb-cut-lite` |

Optional knobs (defaults in brackets):

| Variable | Use |
| --- | --- |
| `STORAGE_DIR` [`storage`] | filesystem storage when S3 is not configured |
| `WORK_DIR` [production `/var/tmp/orb-cut-lite`, else `$TMPDIR/orb-cut-lite`] | scratch for media and render jobs (`tmp/`) and the local caches (`cache/media`, `cache/thumbs`); created at start, which fails if it is not writable; keep it on a real disk, never `/tmp` |
| `MEDIA_CACHE_BYTES` [4 GiB] | local cache of media originals pulled from S3 for processing and renders (LRU; files in use are never evicted) |
| `THUMB_CACHE_BYTES` [256 MiB] | local cache of filmstrip thumbs |
| `MEDIA_MIN_FREE_BYTES` [1 GiB] | free disk an upload must leave, else 507 |
| `ORB_FFMPEG` | the ffmpeg to use (ffprobe beside it); else `ffmpeg` on `PATH` |
| `BINGO_API_KEY` (manifest secret, optional), `BINGO_URL` [`https://bingo.apps.exowatt.com`] | people directory for the Share search; without a key it lists only people who have used the app |
| `COLLAB_STORE_DEBOUNCE_MS` [2000], `COLLAB_STORE_MAX_DEBOUNCE_MS` [10000] | how soon a live change is written to the database |
| `COLLAB_TIMEOUT_MS` [30000] | close a socket after this long without a message or pong |
| `COLLAB_MAX_UPDATE_BYTES` [8 MiB], `COLLAB_MAX_DOC_BYTES` [32 MiB] | size limits of one live update and one cut's document |
| `COLLAB_SNAPSHOT_MS` [60000], `COLLAB_KEEP_VERSIONS` [500] | automatic version delay; versions kept per cut |
| `COLLAB_ACCESS_TTL_MS` [1000] | how often a connection's role is re-read |
| `COLLAB_VALIDATE_DELAY_MS` [150], `COLLAB_LEADER_GRACE_MS` [2000], `COLLAB_SWEEP_MS` [60000] | timeline validation after a change, the wait before the server writes a repair itself, idle-document sweep |
| `MIGRATE_ON_START` [`1`] | `0` skips migrations at start |
| `APP_VERSION` | the version `/api/health` reports |
| `RENDERER_DIR`, `WEB_DIR`, `MIGRATIONS_DIR` | paths (defaults inside the repo / build) |

## Limits

| What | Limit |
| --- | --- |
| Upload | 8 GB per file; refused (507) when it would leave less than `MEDIA_MIN_FREE_BYTES` free |
| Media processing | one job at a time per server (probe, poster, peaks first; proxies after) |
| Renders | one at a time per server; others queue |
| Timeline frames (`/frame`, agent looks) | 2 drawn at once, 5 s each, small in-memory cache |
| Agent | one run per cut at a time; 40 tool steps, 10 min, 600k tokens per run |
| Live updates | 8 MB per update, 32 MB per cut document |
| JSON bodies (`POST /api/cuts`, `PUT /doc`) | 8 MB |
| Activity log / chat kept in a cut | 500 entries / 1000 messages |
| Versions kept | 500 per cut |
| Personal keys | 25 active per person |

## Restarts

On SIGTERM the server stops agent runs in progress (each closes its chat message as stopped by
the server; queued runs wait for the next start), writes every pending live document to the
database, takes the pending automatic versions, then closes the sockets with code 1012 (clients
reconnect by themselves). It exits within 10 s.

After a start:

- Media jobs whose worker died are queued again, up to 3 attempts, then failed.
- A render that was running is queued again once ("Queued again · … (the server restarted)"); a
  second interruption fails it ("The server restarted during this render; start it again.").
- Agent runs that were not stopped cleanly (a crash) are failed ("The server restarted while the
  agent was working; its edits so far stay"); queued runs start.
- Scratch directories of dead processes under `WORK_DIR/tmp` are removed; the caches are trimmed
  to their caps.

Live documents are kept in the `ydocs` table, so no edit that reached the server is lost.

## Logs

The server logs to stdout/stderr; read them where the platform keeps app logs. Lines start with
the module: `[server]`, `[collab]`, `[api]`, `[auth]`, `[cuts]`, `[media]`, `[render]`,
`[renderer]`, `[jobs]`, `[agent]`, `[mcp]`, `[migrate]`, `[db]`. MCP writes one JSON line per
write call: `{"audit": "mcp", "tool", "caller", "auth", "cut", "outcome", "audit_id", "at"}`
(never the arguments).

Quick check: open <https://orb-cut-lite.apps.exowatt.com/api/health> in a signed-in browser (the
app itself needs no auth for it; the platform's SSO edge may still ask you to sign in):

```json
{"ok": true, "service": "orb-cut-lite", "version": "…", "uptime_s": 123, "db": "ok", "storage": "s3"}
```

`/api/health` answers 503 when the database is down. `storage` should be `s3` in production; `fs`
means the S3 variables are missing and files are going to the container's disk.
