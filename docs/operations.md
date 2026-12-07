# Operations

For the app's owners. Developer setup is in the repo's `README.md`; module contracts in
`CONTRACTS.md`.

## Deployment

- Internal app `orb-cut-lite` on the Exowatt platform (`app-manifest.yml`): Node runtime, one
  LXC container (`deploy_mode: lxc`; Debian trixie, 2 CPUs, 4 GB RAM (raised from 2 GB in Dec 2026), a 16 GB disk shared with the
  app; the app runs as a systemd service with `MemoryMax` about 3.7 GiB and no swap), port 8000,
  health check `/api/health`. Public without SSO: `/api/health`, `/preview`, `/api/openapi.json`.
- Services: **PostgreSQL** (cuts, members, live documents, versions, media and render rows, agent
  runs, keys) and **MinIO** (S3: media originals, proxies, posters, peaks, renders).
- System packages: `ffmpeg`, `python3`, `python3-pil`, `fonts-dejavu-core` (the renderer; Debian
  trixie's ffmpeg 7.1.5: libavformat 61.7, libavcodec 61.19, x264 core 164; Python 3.13). On
  ffmpeg 7.x the renderer reads a segment's videos with `movie` sources inside the filter graph,
  because 7.x's `-i` inputs let a many-layer section buffer up to 1.9 GB (an export of cut b4fdb6c2
  got the service OOM-killed); the pictures are the same bit for bit (`renderer/README.md`,
  Memory). ffmpeg 5.1, 6.x, 8.1 and 9 keep `-i` inputs. Titles
  in exports are drawn in Inter, the editor preview's font, from the repo's `renderer/fonts`
  (Inter Display 4.1 SemiBold + Medium, OFL), so they need no system font; DejaVu is only the
  fallback if those files are missing. `ORB_TITLE_FONT_DIR` points the renderer at another
  directory holding `InterDisplay-SemiBold.ttf` / `InterDisplay-Medium.ttf`.
- Surfaces: HTTP (SSO, `api_auth: both`: SSO or a personal `ocl_` key) and MCP at `/mcp`
  (internal). WebSockets are on (`/collab`).
- LLM: `claude-sonnet-5-5` and `claude-opus-5-5` through the gateway, 60 requests a minute.
- CI/CD: Roadrunner (`.woodpecker/`). A push to `main` that passes CI deploys the app; a change
  under `docs/` or `mkdocs.yml` also publishes <https://orb-cut-lite.docs.exowatt.com>. A manual
  pipeline with `APP_SETUP=1` re-runs the platform setup. There are no GitHub Actions workflows.
- Migrations (`migrations/*.sql`) run in the pre-start hook (`node dist/server/migrate.js`) and
  again on server start: one transaction per run under `pg_advisory_xact_lock`, so they are
  idempotent, concurrent runs wait for each other, and a failing file changes nothing.
- The platform's `DATABASE_URL` is a **transaction-mode PgBouncer** shared with other apps, not
  Postgres itself. The app sends no server startup parameters (the pooler refuses
  `statement_timeout` & co. with "unsupported startup parameter") and never leaves session state
  (session `SET`, session advisory locks, LISTEN, prepared statements, temp tables) on a pooled
  connection, where the next app would inherit it: settings are `SET LOCAL` inside a transaction.
  Never "fix" a database error here with a session `SET`, `DISCARD ALL` or a restart of the
  shared database.

## Environment

Set by the manifest or injected by the platform:

| Variable | Use |
| --- | --- |
| `NODE_ENV` | `production`. The dev identities (`?as=`, `x-dev-user`, `DEV_USER_EMAIL`, the Vite dev origin) exist only when it is exactly `development` or `test`; unset or anything else turns them off (the server logs a warning when it is neither production nor development) |
| `PORT`, `HOST` | listen address (8000, `0.0.0.0`) |
| `APP_BASE_URL` | `https://orb-cut-lite.apps.exowatt.com` |
| `DATABASE_URL` | PostgreSQL |
| `S3_ENDPOINT_URL`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `S3_REGION` | object storage (region default `us-east-1`); without them the server stores files under `STORAGE_DIR` |
| `EXOWATT_AUTH_AUDIENCE` | accepted Google ID token audiences (comma-separated) |
| `EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS` | who can sign in (default `exowatt.com`) |
| `EXOWATT_AUTH_TRUST_HEADERS_WITHOUT_JWT` | `true`, `1` or `yes`: trust `X-Auth-Request-Email` alone (only behind an edge that strips it) |
| `EXOWATT_APP_HOSTNAMES` | when set, `/mcp` refuses other `Host` headers; these names (and `APP_BASE_URL`'s host) are also the page origins the same-origin rule accepts besides the request's own `Host` |
| `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` | the LLM gateway for the agent (`LLM_GATEWAY_URL`, `LLM_API_KEY` as a fallback) |
| `OCL_PYTHON` | the renderer's python (`python3`; else `PYTHON`, else `python3`) |
| `WORK_DIR` | `/var/tmp/orb-cut-lite` |

Optional knobs (defaults in brackets):

| Variable | Use |
| --- | --- |
| `STORAGE_DIR` [`storage`] | filesystem storage when S3 is not configured |
| `WORK_DIR` [production `/var/tmp/orb-cut-lite`, else `$TMPDIR/orb-cut-lite`] | scratch for media and render jobs (`tmp/`) and the local caches (`cache/media`, `cache/thumbs`, `cache/renders`); created at start, which fails if it is not writable; keep it on a real disk, never `/tmp` |
| `MEDIA_CACHE_BYTES` [4 GiB] | local cache of media originals pulled from S3 for processing and renders (LRU; files in use are never evicted) |
| `THUMB_CACHE_BYTES` [256 MiB] | local cache of filmstrip thumbs |
| `RENDER_CACHE_BYTES` [2 GiB; `0` turns it off] | incremental export: every cut's encoded picture chunks (`cache/renders/<cutId>/`), so a re-export renders only the chunks a change touched (`renderer/README.md`, Incremental export). LRU by last use across cuts, pruned when the render worker starts and after every render; a lost chunk is simply rendered again. A 1080p60 final holds about 27 MB a minute of picture. Disk: an export's chunks are its picture, which the final MP4 is joined from, so a render needs about twice its file size free on top of this cap (a 4K master is about 0.3 GB a minute) |
| `MEDIA_MIN_FREE_BYTES` [1 GiB] | free disk an upload must leave, else 507 (uploads in flight count with their declared size) |
| `MEDIA_UPLOAD_SLOTS` [4] | uploads streamed at once; one more is 429 `busy` with `Retry-After: 5` |
| `MEDIA_TIMEOUT_FACTOR` [4], `MEDIA_TIMEOUT_MIN_MS` [per step], `MEDIA_TIMEOUT_MAX_MS` [12 h] | step time limits (see Limits) |
| `MEDIA_PEAKS_MAX_SECONDS` [6 h] | longer audio gets no waveform (the media is still ready) |
| `ORB_FFMPEG` | the ffmpeg to use (ffprobe beside it); else `ffmpeg` on `PATH` |
| `ORB_RENDER_MEMORY_MB` [900; prod sets 2600 in app-manifest.yml] | the memory one render's processes (the renderer, its x264 encoder, its compositing ffmpegs) may use together. 900 MB leaves the Node server room in the service's 1.8 GiB (`MemoryMax`, no swap): a render that outgrew it got the whole service OOM-killed. The renderer fits each render in it (x264 threads and look-ahead, decoder threads, how many compositing ffmpegs run ahead; see `renderer/README.md`, Memory). A 4K render can't fit 900 MB: it goes over it, at 1 x264 thread, up to what the service's cgroup has left less 250 MB, or is refused. Raise it only with the service's limit (after a RAM increase through #apps-help: about 2600 on a 4 GB container lets a 4K60 master keep its threads and full look-ahead). On macOS (`ocl serve`) the default is an eighth of the RAM when that is more |
| `BINGO_API_KEY` (manifest secret, optional), `BINGO_URL` [`https://bingo.apps.exowatt.com`] | the people directory: the Share search, and people's names and photos (the platform's SSO token carries only the email). Each person is looked up by exact email (`/api/v1/people/by-email/…`, nothing else is sent), cached in memory 6 h (not found: 30 min), at most 1.5 s of waiting per uncached person. Fails open: without a key, or while Bingo is down or slow, names fall back to the email ("Farce") and the Share search lists only people who have used the app; one `[people] Bingo profile lookup failed (…)` warning per 5 min, never the key |
| `BINGO_PHOTO_HOSTS` (optional) | extra photo hosts (comma-separated, `*.example.com` for subdomains) for directory photos and the page's `img-src` CSP; built in: `lightspeed-photos.share.exowatt.com`, `avatars.slack-edge.com`, `secure.gravatar.com`, `*.googleusercontent.com`. A photo on any other host is dropped (initials instead) |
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
| Upload | 8 GB per file; refused (507) when it would leave less than `MEDIA_MIN_FREE_BYTES` free; at most `MEDIA_UPLOAD_SLOTS` (4) streaming at once (429 `busy`) |
| Media processing | one job at a time per server (probe, poster, peaks first; proxies after) |
| Renders | one at a time per server; others queue; at most `ORB_RENDER_MEMORY_MB` (900 MB) of memory for the render's processes. A 4K picture can't fit 900 MB (x264 alone holds 0.6-1.1 GiB at 3840x2160): it runs with 1 x264 thread and the longest look-ahead that fits what the service has left (its cgroup's `memory.high`/`memory.max`, less what it holds, less 250 MB), with a warning; when even preview's look-ahead does not fit, it is refused with a readable error instead of the service being OOM-killed (`renderer/README.md`, Memory) |
| Timeline frames (`/frame`, agent looks) | 2 drawn at once, 5 s each, small in-memory cache |
| Media steps | `clamp(media seconds × MEDIA_TIMEOUT_FACTOR × share, floor, MEDIA_TIMEOUT_MAX_MS)`: probe 2 min; poster share 1/10, floor 2 min; peaks 1/4, 2 min; edit proxy 1, 5 min; render 2 × the range × its pixel rate over 1080p30 when more × the preset's cost (master 2.5), 10 min (1 h of 1080p30 media: poster 24 min, peaks 1 h, proxy 4 h, render 8 h; 31.5 s of 4K60: final 34 min, master 84 min); filmstrip thumbs 20 s. A step over its limit is killed and the job fails with a readable error; the queue moves on |
| Agent | one run per cut at a time; at most 3 queued or running per person (429 `too_many_runs`); 40 tool steps, 10 min, 600k tokens per run |
| Live updates | 8 MB per update, 32 MB per cut document |
| Awareness (presence) | 4 client ids per connection, 4096 bytes per state |
| Request bodies (`/api`, `/mcp`; not the raw upload) | 9 MB (413 `too_large`); JSON bodies of `POST /api/cuts` and `PUT /doc` 8 MB |
| Database | 10 s to connect, 30 s per query (client-side; inside a transaction Postgres cancels a statement at 25 s); migrations: none |
| Activity log / chat kept in a cut | 500 entries / 1000 messages |
| Versions kept | 500 per cut |
| Personal keys | 25 active per person |

## Security rules

- **Same origin only for browsers**: every state-changing request under `/api` and `/mcp`, and
  every `/collab` upgrade, is refused (403 `cross_site`) when it comes from a browser page on
  another site: an `Origin` that is not the request's `Host` / `X-Forwarded-Host`, a name in
  `EXOWATT_APP_HOSTNAMES` or `APP_BASE_URL`'s host, or a `Sec-Fetch-Site` of `same-site` /
  `cross-site`. The `*.apps.exowatt.com` SSO cookie is shared by every internal app, so this is
  what stops a sibling app from acting as the person. Requests with neither header (the `ocl` CLI,
  MCP clients, curl with a key or a Google bearer) pass. In development (`NODE_ENV=development`)
  a loopback page origin on another port (Vite) is accepted for a loopback host.
- **JSON bodies** must be `content-type: application/json` (415), so a cross-site form or
  `text/plain` body never reaches a handler.
- **Server-owned live-doc parts**: only the server writes a cut's `chat`, `jobs` and `info`. A
  client change to them is undone and its socket closed (1008); after 3 in 10 minutes the person is
  shut out of that cut for the rest of the window (4403). Activity-log entries a client adds are
  rewritten to its own identity. One line per offender is logged (`[collab] … (server-owned):
  undone, socket closed`).
- **Revoking a personal key** closes every live `/collab` socket it opened (4403).
- **Leaving a cut** is refused when it would give the person more access through general access.

## Child processes

- ffmpeg and the renderer write temp files under `WORK_DIR`, never the system temp dir: a job's
  own scratch directory (`WORK_DIR/tmp/<pid>-<job>-*`, removed when the job ends) or
  `WORK_DIR/pytmp/<pid>` (wiped when the server starts using it; those of dead processes are swept
  when the workers start). Size the disk for it like `WORK_DIR/tmp`.
- Children see only `PATH, HOME, LANG, LC_ALL, LC_CTYPE, TZ, TMPDIR, PYTHONPATH, ORB_FFMPEG,
  ORB_FFPROBE, ORB_RENDER_MEMORY_MB, ORB_TITLE_FONT_DIR, FONTCONFIG_FILE, FONTCONFIG_PATH, LD_LIBRARY_PATH` (plus
  `PYTHONUNBUFFERED=1` for the renderer): no API keys, S3 or database credentials.
- Every child leads its own process group; when it ends (done, cancelled, timed out, killed) what
  is left of the group is killed, and so are the groups still running when the server exits.
  Cancel is SIGTERM to the renderer first (it removes its partial files), SIGKILL of the group
  10 s later.
- A media job that cannot make its scratch directory (full or unwritable `WORK_DIR`) fails "The
  server's work disk is full or not writable right now…" instead of stalling the queue.

## Restarts

On SIGTERM the server stops agent runs in progress (each closes its chat message as stopped by
the server; queued runs wait for the next start), writes every pending live document to the
database, takes the pending automatic versions, then closes the sockets with code 1012 (clients
reconnect by themselves). It exits within 10 s. From then on the live layer stays closed while the
last HTTP requests finish: a late live write answers 503 instead of landing in a document nobody
would save. An unhandled promise rejection anywhere is logged (`[server] unhandled rejection (kept
running)`) and never takes the process down.

After a start:

- Media jobs whose worker died are queued again, up to 3 attempts, then failed.
- A render that was running is queued again once ("Queued again · … (the server restarted)"); a
  second interruption fails it ("The server restarted during this render; start it again.").
- Agent runs that were not stopped cleanly (a crash) are failed ("The server restarted while the
  agent was working; its edits so far stay"); queued runs start.
- Scratch directories of dead processes under `WORK_DIR/tmp` are removed; the caches are trimmed
  to their caps (the render chunk cache when the render worker starts).

Live documents are kept in the `ydocs` table, so no edit that reached the server is lost.

## Logs

The server logs to stdout/stderr; read them where the platform keeps app logs. Lines start with
the module: `[server]`, `[collab]`, `[api]`, `[auth]`, `[cuts]`, `[media]`, `[render]`,
`[renderer]`, `[jobs]`, `[agent]`, `[mcp]`, `[migrate]`, `[db]`. MCP writes one JSON line per
write call: `{"audit": "mcp", "tool", "caller", "auth", "cut", "outcome", "audit_id", "at"}`
(never the arguments). `[auth] rejected: <reason>` (a bad Bearer token) is written at most once
a minute per reason, with how many were folded into it (`(+12 more in the last 60 s)`). The
renderer's stderr of a failed timeline frame is logged as `[frame] …`; a failed render or media
step logs its tail as `[renderer] …` while users only see the readable message.

Quick check: open <https://orb-cut-lite.apps.exowatt.com/api/health> in a signed-in browser (the
app itself needs no auth for it; the platform's SSO edge may still ask you to sign in):

```json
{"ok": true, "service": "orb-cut-lite", "version": "…", "uptime_s": 123, "db": "ok", "storage": "s3"}
```

`/api/health` answers 503 when the database is down. `storage` should be `s3` in production; `fs`
means the S3 variables are missing and files are going to the container's disk.
