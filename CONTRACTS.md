# Orb Cut Lite: architecture and contracts

How the modules fit together and the contracts they meet through: the HTTP API
(`shared/protocol`), the live Y.Doc (`shared/ydoc.ts`), the edit model (`shared/model`), and the
server helpers below. Read this before changing a module; read `web/cut/VENDORED.md` before
touching the vendored bay. User-facing docs: `docs/` (<https://orb-cut-lite.docs.exowatt.com>).
Original plan: `~/exowatt/reports/2026-11-17-orb-cut-lite/PLAN.md` (Feads epic `exd-6ww`).

## Areas

Each area owns its files and talks to the others only through the contracts in this file.

| Area | Files | Tables |
| --- | --- | --- |
| core | `server/{index,app,auth,config,db,http,access,storage,static,migrate,openapi,services,workdir}.ts`, `server/routes/stubs.ts`, `shared/protocol/{index,common}.ts`, `scripts/**` | `0001_init.sql`: `users`, `cuts`, `cut_members`, `ydocs` |
| collab | `server/collab.ts`, `server/routes/cuts.ts`, `shared/ydoc.ts`, `shared/protocol/{cuts,collab,awareness}.ts` | `0002_versions.sql`: `cut_versions` |
| media and render | `server/routes/{media,renders}.ts`, `server/media/**`, `server/render/**`, `shared/protocol/{media,renders}.ts` | `0003_media.sql`: `media`, `renders` |
| agent and MCP | `server/routes/{agent,keys}.ts`, `server/agent/**`, `server/mcp.ts`, `shared/protocol/{agent,keys}.ts` | `0004_agent.sql`: `agent_runs`, `api_keys` |
| web | `web/**` (shell, routes, `web/editor/**`, `web/lib/**`, the vendored bay `web/cut/**`) | none |
| renderer | `renderer/**` (vendored Python, `renderer/VENDORED.md`) | none |
| model | `shared/model/**` (vendored, pure TS; change only to re-sync from orb) | none |
| platform | `app-manifest.yml`, `.woodpecker/**`, `mkdocs.yml`, `docs-requirements.txt`, `docs/**` | none |

Protocol changes are additive: new optional fields, new types, new endpoints (add them to
`ApiEndpoints` and `ENDPOINTS` in `shared/protocol/index.ts`). Never rename or remove a field
another module reads. New tables get a new `migrations/NNNN_*.sql`; never edit a shipped one.

## How a module registers routes

`server/app.ts` mounts every module once, in this order:

```ts
registerCutRoutes(app);    // server/routes/cuts.ts
registerMediaRoutes(app);  // server/routes/media.ts (also installs the media services and starts the media worker)
registerRenderRoutes(app); // server/routes/renders.ts (render worker)
registerAgentRoutes(app);  // server/routes/agent.ts (recovers agent runs once per process)
registerKeyRoutes(app);    // server/routes/keys.ts (installs the ocl_ key resolver)
registerMcp(app);          // server/mcp.ts (/mcp)
```

Then `/api/*` without a route answers 404 `{code: "no_route"}` and every other GET/HEAD serves the
SPA (`server/static.ts`). Each module exports `registerXRoutes(app: Hono<AppEnv>)` and an
`X_STUBS` list for endpoints that would answer 501 through `registerStubs`; every list is empty
today: all endpoints are implemented. `tests/server/api-collab.test.ts` checks every `ENDPOINTS`
entry is routed.

Middleware: `authMiddleware` on `/api/*` and `/mcp*` sets `c.var.caller` (`Caller | null`).
Public: `/api/health`, `/api/openapi.json`, `/preview`. Errors: `throw apiError(status, detail,
extra)`; any other exception becomes 500 `{detail, code: "internal"}`.

```ts
export function registerMediaRoutes(app: Hono<AppEnv>): void {
  app.get("/api/cuts/:id/media", async (c) => {
    const caller = requireCaller(c);                                                             // 401
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");     // 404 / 403
    return c.json(/* Media[] */ []);
  });
}
```

## The API contract (`shared/protocol`)

`shared/protocol/index.ts` re-exports one file per area and pairs every route with its types in
`ApiEndpoints` (`"METHOD /path/:param" -> {req, res, query}`); `ENDPOINTS` lists them all and
`server/openapi.ts` turns them into `GET /api/openapi.json`. Conventions (`common.ts`): JSON
unless binary, ISO timestamps, integer frames, errors `{detail, code?, errors?}`.

| Area | File | Endpoints (all implemented) |
| --- | --- | --- |
| health, me | `index.ts`, `cuts.ts` | `GET /api/health` (public; 503 when the DB is down), `GET /api/me` |
| cuts | `cuts.ts` | `GET/POST /api/cuts`, `GET/PATCH/DELETE /api/cuts/:id`, `GET/PUT /api/cuts/:id/members`, `DELETE /api/cuts/:id/members/:email`, `GET/PUT /api/cuts/:id/doc`, `GET /api/cuts/:id/versions`, `GET /api/cuts/:id/versions/:n`, `POST /api/cuts/:id/versions/:n/restore`, `GET /api/people?q=` |
| media | `media.ts` | `GET/POST /api/cuts/:id/media`, `PUT /api/media/:mid/content` (raw stream), `GET/DELETE /api/media/:mid`, `GET /api/media/:mid/{content,proxy}` (Range), `/poster` (jpeg), `/thumb?t=&h=` (jpeg), `/peaks` (json) + `/peaks.bin` (float32 LE low/high pairs) |
| renders | `renders.ts` | `POST/GET /api/cuts/:id/renders`, `GET /api/renders/:rid`, `POST /api/renders/:rid/cancel`, `GET /api/renders/:rid/content` (Range, `?download=1`), `GET /api/cuts/:id/frame?f=&w=` (jpeg) |
| agent | `agent.ts` | `POST/GET /api/cuts/:id/agent/runs`, `POST /api/agent/runs/:rid/cancel`, `POST /api/agent/runs/:rid/revert` |
| keys | `keys.ts` | `GET/POST /api/keys`, `DELETE /api/keys/:id` |
| live doc | `collab.ts`, `awareness.ts` | WebSocket `/collab`, document `cut:<uuid>`; `LogEntry`, `ChatMessage`, `JobState`, `CutInfo`, `AwarenessState`, `COLLAB_LIMITS`, `COLLAB_CLOSE` |

Status codes in use: 400, 401, 403, 404, 409, 413, 415 (unsupported media type), 416, 422, 500,
503, 507 (`insufficient_storage`: an upload would leave less than `MEDIA_MIN_FREE_BYTES` free).
A cut the caller cannot see is 404, never 403.

Notable semantics:

- `GET /doc` snapshots the live doc first when it moved on, so `{doc, version}` is exact.
  `PUT /doc` takes `base_version` for optimistic concurrency (409 `{code: "conflict", version,
  doc}`), repairs or 422s invalid docs, and writes a `manual` version. JSON bodies of `POST
  /api/cuts` and `PUT /doc` are capped at `COLLAB_LIMITS.maxUpdateBytes` (413).
- Members: owner may change anything, including `role: "owner"` (transfer; the old owner becomes
  an editor); editors add new people only; every change applies live (`refreshCutAccess`).
  `DELETE /api/cuts/:id` archives and closes every connection (`COLLAB_CLOSE.archived`).
- Media: `POST` checks type (415), size against `MAX_UPLOAD_BYTES` 8 GiB (413) and free disk
  (507); the `PUT` streams to storage while hashing; same sha256 in the cut = the upload is
  dropped and the existing media is answered. `DELETE` is 409 `in_use` while live clips use it
  unless `?force=1`.
- Renders: snapshot the live doc at queue time; 409 `media_not_ready`, 422 `media_missing` /
  `empty_range`.
- Agent: `POST /runs` for viewers gives a read-only run (`can_edit: false`). `cancel`: the asker
  or an editor. `revert` (editor): undoes the run's writes that nobody changed since, as one
  change logged "reverted the agent's edit"; 409 `run_active`, `no_edits`, `already_reverted`.
- Keys: create/revoke need an SSO (or dev) caller (403 `key_cannot_manage_keys`); 25 active per
  person (409 `too_many_keys`).

Media/render URLs: build them with `mediaUrls` / `renderUrls`. The web adds `?as=` in dev for
URLs the browser loads itself (`<video>`, `<img>`); `authMiddleware` reads it.

## The live Y.Doc (`shared/ydoc.ts`)

One Y.Doc per cut; layout in `shared/protocol/collab.ts`. Never write the Y types by hand:

| Function | Use |
| --- | --- |
| `ydocToCutDoc(ydoc)` | deterministic orb-cut/1 JSON (not normalized; `normalizeDoc` fills defaults) |
| `applyCutDocToY(ydoc, next, origin)` | minimal per-field diff in one transaction; returns `ApplyStats` |
| `commitCutDoc(ydoc, next, {origin, log, repair})` | the writer's path: repair if invalid + diff + log entry, one transaction |
| `initYDoc(ydoc, doc, {info})` / `isYDocInitialized` | seed an empty doc (no-op when initialized) |
| `repairCutDoc(doc)` | deterministic repair after field-level merges (`{doc, repaired, ok, errors}`) |
| `isRepairLeader(myClientId, clientIds)` | lowest awareness clientID writes repairs back |
| `appendLog` / `readLog` / `lastLog` / `logSince` / `summarizeLog` | activity (`LogEntry`, capped at `LOG_CAP` 500); version summaries |
| `appendChat` / `updateChat` / `readChat` | agent thread (`ChatMessage`, `CHAT_CAP` 1000) |
| `setJob` / `deleteJob` / `readJobs` | live job status (`JobState`) |
| `setInfo` / `readInfo` | name/description mirror |
| `touchesTimeline(tr, ydoc)` / `touchesLog(tr, ydoc)` | classify a transaction |
| `stableJson`, `sameJson`, `canonicalCutDoc` | comparison helpers |

Merge semantics: field-level last-writer-wins per entity (moving one clip writes one field);
`trackOrder` reads deduped; readers repair invalid merges; exactly one client (lowest clientID,
an editor) writes the repair back, and the server writes it itself when no client leader exists
or the leader has not repaired within `leaderGraceMs`. Server writers always repair before
writing.

## Server helpers

**`server/collab.ts`** (live doc; broadcast + persisted):

```ts
withCutDoc(cutId, origin: ServerOrigin, (ydoc) => T, { persist?: "now" | "debounced" }): Promise<T>
writeCutDoc(cutId, nextDoc, origin, summary)   // repair + minimal diff + log entry
readCutDoc(cutId): Promise<CutDoc>             // memory if loaded, else stored state (emptyDoc if none)
readCutYDoc(cutId): Promise<Y.Doc>             // detached snapshot (log, chat, jobs, info); destroy() it
setJob(cutId, job) / removeJob(cutId, id)      // `jobs` (running/queued persist debounced)
appendChat(cutId, msg) / updateChat(cutId, id, patch, { persist })
setCutInfo(cutId, { name, description })       // live rename
seedCutState(cutId, doc, info)                 // create-time state
presenceOf(cutId)                              // awareness states of a loaded doc
setServerPresence(cutId, key, state | null)    // a server participant (agent run): avatar, playhead, selection; renewed every 15 s
serverClientId(key)                            // its stable awareness clientID (>= SERVER_CLIENT_ID_MIN)
snapshotCut(cutId, { kind, summary, by })      // a version when the timeline differs from the latest; serialized per cut
flushSnapshot(cutId) / hasPendingSnapshot(cutId) // take the pending automatic version now
refreshCutAccess(cutId, emails?)               // re-check roles of open connections and apply them live
closeCutConnections(cutId, why = COLLAB_CLOSE.archived)
connectionsOf(cutId)                           // {email, role, readOnly}[] (tests, diagnostics)
livePeopleCount(cutId)                         // distinct people connected now (CutSummary.live)
collabTuning / setCollabTuning(patch)          // knobs (env defaults; tests lower them)
isCollabUpgrade(req) / handleCollabUpgrade(req, socket, head) / closeCollab()
SYSTEM_ORIGIN, logEntryFor(origin, summary), type ServerOrigin = { by, name, kind, on_behalf_of?, run_id? }
```

- `withCutDoc`'s callback is synchronous (a Y transaction); do async work before or after. It
  throws 404 `{code: "not_found"}` for a cut that does not exist (no `cuts` row and no stored
  state). It does not check archiving or roles: the caller checks access first.
- Agents write with `origin = { by: AGENT_PERSON.email, name: AGENT_PERSON.name, kind: "agent",
  on_behalf_of: asker, run_id }`; MCP `cut_edit` writes as the person (`kind: "human"`, summary
  suffixed " (via MCP)").
- Live access: each incoming message re-checks the role (cached `accessTtlMs`); a demoted
  connection turns read-only (the server re-sends `authenticated` with scope `readonly`); a person
  without access gets `permission-denied` and the socket closes.
- Limits: `COLLAB_LIMITS.maxUpdateBytes` (8 MB) per message closes with 1009; growth past
  `maxDocBytes` (32 MB) closes with 4413. Close codes are `COLLAB_CLOSE`: `revoked` 4403,
  `archived` 4404, `updateTooBig` 1009, `docTooBig` 4413, `restarting` 1012. A client should not
  reconnect after the first four (`collabCloseKind(code)`).
- Awareness: a browser speaks only for itself (`user` is rewritten to its signed-in identity,
  `run_id` dropped); clientIDs at or above `SERVER_CLIENT_ID_MIN` are server-only.
- Persistence: `ydocs`, debounced (`COLLAB_STORE_DEBOUNCE_MS`, at most
  `COLLAB_STORE_MAX_DEBOUNCE_MS`) and at once when the last connection leaves; a store with a
  timeline change refreshes `cuts.updated_at`, `duration_frames`, `fps`.
- Versions: `auto` `snapshotMs` (60 s) after the first unversioned change and when the last editor
  disconnects; `manual`, `restore` (a snapshot is taken just before), `import`; newest
  `keepVersions` (500) kept.
- Shutdown (`server/index.ts`): `abortAllRuns()` + `idleAgent()` (running agent runs stop and
  close their chat message; queued runs stay for the next boot), then `closeCollab()`: persist
  every document, take pending versions, close sockets with 1012.

**`server/services.ts`**: cross-module calls without imports between modules. The media/render
area installs the provider in `registerMediaRoutes` / `registerRenderRoutes`
(`installMediaServices`, a test fake installed first wins); before that every call throws 503
`{code: "unavailable"}`. Callers check the role first.

```ts
services.listCutMedia(cutId): Promise<Media[]>
services.renderFrameJpeg(cutId, frame, { width?, doc? }): Promise<Buffer>   // composited timeline frame
services.mediaFrameJpeg(mediaId, seconds, { width? }): Promise<Buffer>      // one source frame
services.startRender(cutId, byEmail, req): Promise<Render>
services.getRender(renderId): Promise<Render | null>
services.available(): boolean
setMediaServices(impl) / setMediaServicesForTests(impl | null)
```

**Agent (`server/agent/`)**: `runner.ts` (`startRun`, `kick` — one run per cut —,
`recoverAgentRuns`, `cancelRun`, `revertRun`, `waitForRun`, `agentTuning`), `ops.ts` (the edit
operations: `OP_SCHEMAS`, `EditOpsSchema`, pure `applyBatch` on the model's edit builders),
`edit.ts` (`commitOps`: builds the batch on the live doc inside the writing transaction, so it is
never stale; `mediaContext`), `revert.ts` (`revertWrites`: three-way undo that keeps later edits),
`llm.ts` (gateway client; `setAgentLlmForTests`), `prompt.ts`, `timeline.ts`. Limits:
`AGENT_LIMITS` in `shared/protocol/agent.ts`.

**Media and render (`server/media/`, `server/render/`)**: one media job and one render at a time
per server, persistent in their tables; rows carry `store` (a server claims only rows of its own
storage) and `owner` + heartbeat. Restart recovery: media 3 attempts, renders 2, then failed;
scratch under `WORK_DIR/tmp` of dead pids is swept. `publishJob(cutId, update, force)` mirrors
progress into `jobs`. `localObject(key)` gives a local file for ffmpeg: the filesystem path, or an
S3 copy in the capped `mediaCache()` (`MEDIA_CACHE_BYTES`, default 4 GiB, LRU, pinned while in
use; a lowered cap is applied at start); filmstrip thumbs use `thumbCache()` (`THUMB_CACHE_BYTES`,
default 256 MiB). Layout of `WORK_DIR` (`server/workdir.ts`: `workPaths()`, `ensureWorkDirs()` at
start): `tmp/`, `cache/media/`, `cache/thumbs/`. Timeline frames
(`render/frame.ts`): 2 at once, 5 s timeout, in-memory LRU. The renderer is spawned through
`render/cli.ts` (`python -m cutrender`, `OCL_PYTHON`/`PYTHON`, `ORB_FFMPEG`).

**`server/auth.ts`**: `resolveCaller(headers, url)`, `requireCaller(c)` (401), `type Caller`
(`email, name, picture, auth: "sso" | "key" | "dev", keyId?`), `type AppEnv`,
`setApiKeyResolver(fn)` (installed by `registerKeyRoutes`), `ensureUser`, `touchUser`,
`parseAudiences`, `emailAllowed`.

**`server/access.ts`**: `cutAccess(cutId, email)`, `requireCutRole(cutId, email, min)` (404 if
invisible, 403 if too low), `roleFor`, `atLeast(role, min)`, `resolveRole`, `type CutRow`.

**`server/db.ts`**: `query`, `maybeOne`, `one`, `tx(fn)`, `iso(date)`, `getPool()`, `dbHealthy()`,
`dbConfigured()`, `closeDb()`.

**`server/http.ts`**: `apiError(status, detail, extra)`, `readJson(c, zodSchema?)` (400),
`uuidParam(c, name, what)` (404 for non-UUIDs), `isUuid`.

**`server/storage.ts`**: `storage()` -> `Storage` (S3/MinIO when `S3_*` is set, else
`STORAGE_DIR`): `putStream`, `putFile`, `getStream`, `toFile`, `getRange`, `head`, `exists`,
`delete`, `localPath?` (fs only). `serveObject(key, req, {contentType, downloadName,
cacheControl})` answers 200/206/404/416 with streaming bodies. Keys are relative slash paths,
e.g. `media/<cutId>/<mid>/original`, `renders/<cutId>/<rid>.mp4`. Stream everything (2 GB RAM).

**`server/config.ts`**: `config` (port, databaseUrl, s3, storageDir, auth, llm, python,
rendererDir, webDir, migrationsDir, workDir, collab), `ROOT`, `storageKind()`.

**`server/mcp.ts`**: stateless Streamable HTTP at `/mcp` (POST only), one server per request,
tools `cut_list`, `cut_get`, `cut_media`, `cut_frame`, `cut_edit`, `cut_render`,
`cut_render_status`, `cut_ask_agent`; every tool checks the caller's role; writes are audited as
one JSON log line; `EXOWATT_APP_HOSTNAMES` guards the Host header.

## Migrations

Plain SQL in `migrations/NNNN_name.sql`, applied once each, in name order, each in its own
transaction, by `server/migrate.ts` (advisory-locked; `schema_migrations`). Run on server start
(`MIGRATE_ON_START`, default on), as the platform pre-start hook (`node dist/server/migrate.js`),
and in DB tests. Shipped: `0001_init`, `0002_versions`, `0003_media`, `0004_agent`.

## Tests and local runs

- `npm test` (vitest). DB tests use `describe.skipIf(!process.env.DATABASE_URL)`; use a native
  Postgres database of your own: `createdb -h 127.0.0.1 -p 5433 ocl_<name>` and
  `DATABASE_URL=postgresql://felipearce@127.0.0.1:5433/ocl_<name>`. Never Docker.
- `npm run test:renderer` (Python >= 3.11: `PYTHON=$(uv python find 3.11)`).
- A live server in a test: `createApp()` + `serve({fetch: app.fetch, port: 0})` + the `/collab`
  upgrade; `tests/server/collab-helpers.ts` has `startServer`, `openClient`, `waitFor`.
- Run the app: `npm run build && PORT=87xx STORAGE_DIR=/tmp/ocl-<you>/storage DATABASE_URL=… npm start`,
  open `http://127.0.0.1:87xx/?as=alice@exowatt.com` (dev identities: `?as=` / `x-dev-user`,
  only when `NODE_ENV != production`). Browser QA only through the headless second Copper.
- In the page: `window.ocl.session` (YjsCutSession) and `window.__orbCutBay` (the bay controller,
  e.g. `__orbCutBay.dropOnTimeline({mediaId: null, generator: {kind: "title", text: "Hi"}}, "t_o1", 30, false)`).

## Environment

Read by the server (defaults in brackets):

| Variable | Use |
| --- | --- |
| `NODE_ENV` [`development`] | `production` disables dev identities |
| `PORT` [8000], `HOST` [`0.0.0.0`] | listen address |
| `APP_BASE_URL`, `APP_VERSION` | public URL; version in `/api/health` |
| `DATABASE_URL` | Postgres |
| `MIGRATE_ON_START` [`1`] | `0` skips migrations at start |
| `S3_ENDPOINT_URL`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `S3_REGION` [`us-east-1`] | object storage; all four of endpoint, bucket and keys, else filesystem |
| `STORAGE_DIR` [`storage`] | filesystem storage |
| `WORK_DIR` [production `/var/tmp/orb-cut-lite`, else `$TMPDIR/orb-cut-lite`] | job scratch and caches (`server/workdir.ts`) |
| `EXOWATT_AUTH_AUDIENCE` | Google ID token audiences, comma-separated |
| `EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS` [`exowatt.com`] | allowed email domains |
| `EXOWATT_AUTH_TRUST_HEADERS_WITHOUT_JWT` | `true`: trust `X-Auth-Request-Email` alone |
| `EXOWATT_APP_HOSTNAMES` | allowed Host headers for `/mcp` |
| `DEV_USER_EMAIL` | default dev identity (non-production) |
| `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` | LLM gateway for the agent |
| `LLM_GATEWAY_URL`, `LLM_API_KEY` | fallback gateway settings |
| `BINGO_API_KEY`, `BINGO_URL` [`https://bingo.apps.exowatt.com`] | people directory for `/api/people` |
| `OCL_PYTHON`, else `PYTHON` [`python3`] | the renderer's python |
| `ORB_FFMPEG` | ffmpeg (ffprobe beside it), for the server and the renderer |
| `RENDERER_DIR` [`renderer`], `WEB_DIR` [`dist/web`], `MIGRATIONS_DIR` [`migrations`] | paths |
| `MEDIA_CACHE_BYTES` [4 GiB], `THUMB_CACHE_BYTES` [256 MiB] | local caches under `WORK_DIR/cache` |
| `MEDIA_MIN_FREE_BYTES` [1 GiB] | free disk reserve for uploads (507) |
| `COLLAB_STORE_DEBOUNCE_MS` [2000], `COLLAB_STORE_MAX_DEBOUNCE_MS` [10000] | persistence debounce |
| `COLLAB_TIMEOUT_MS` [30000] | socket timeout |
| `COLLAB_MAX_UPDATE_BYTES` [8 MiB], `COLLAB_MAX_DOC_BYTES` [32 MiB] | live size limits |
| `COLLAB_SNAPSHOT_MS` [60000], `COLLAB_KEEP_VERSIONS` [500] | automatic versions |
| `COLLAB_ACCESS_TTL_MS` [1000], `COLLAB_VALIDATE_DELAY_MS` [150], `COLLAB_LEADER_GRACE_MS` [2000], `COLLAB_SWEEP_MS` [60000] | live access cache, validation, repair grace, idle sweep |

The platform injects `DATABASE_URL`, `S3_*`, `ANTHROPIC_*` / `LLM_*` and `EXOWATT_AUTH_*`; the
manifest sets `NODE_ENV`, `PORT`, `APP_BASE_URL`, `OCL_PYTHON`, `WORK_DIR` and declares the optional
secret `BINGO_API_KEY`. `/collab` is a WebSocket on the
app port (`websockets: true`) carrying the same SSO headers; `/mcp` is the MCP surface.
