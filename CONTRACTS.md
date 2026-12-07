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
| agent and MCP | `server/routes/{agent,keys,desktop}.ts`, `server/agent/**`, `server/mcp.ts`, `server/capabilities/**`, `server/transfer.ts`, `server/media/{import,ssrf}.ts`, `server/render/storyboard.ts`, `shared/protocol/{agent,keys,desktop}.ts`, `shared/capabilities/**` (the registry; `cli.ts` / `status-cli.ts` are the CLI's) | `0004_agent.sql`: `agent_runs`, `api_keys`; `0006_agent_surface.sql`: `edit_batches`, `idempotency_keys`, `app_secrets`; `0009_desktop_codes.sql`: `desktop_codes` |
| web | `web/**` (shell, routes, `web/editor/**`, `web/lib/**`, the vendored bay `web/cut/**`) | none |
| Mac app | `desktop/**` (Tauri 2 shell + the authenticating loopback server, Rust; contract `desktop/CONTRACT.md`), `scripts/release-mac.sh`, `packaging/render-cask.sh` | none |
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
registerDesktopRoutes(app); // server/routes/desktop.ts (Orb Cut Lite for Mac's sign-in)
registerMcp(app);          // server/mcp.ts (/mcp)
registerTransferRoutes(app); // server/transfer.ts (/transfer/*: signed URLs, no session auth)
```

Then `/api/*` without a route answers 404 `{code: "no_route"}` and every other GET/HEAD serves the
SPA (`server/static.ts`). Each module exports `registerXRoutes(app: Hono<AppEnv>)` and an
`X_STUBS` list for endpoints that would answer 501 through `registerStubs`; every list is empty
today: all endpoints are implemented. `tests/server/api-collab.test.ts` checks every `ENDPOINTS`
entry is routed.

Middleware, in order, on `/api/*`, `/mcp` and `/mcp/*`:

1. `sameOriginOnly` (`server/http.ts`): a POST/PUT/PATCH/DELETE whose `Sec-Fetch-Site` is present
   and not `same-origin`/`none`, or whose `Origin` is not the request's Host / X-Forwarded-Host, an
   `EXOWATT_APP_HOSTNAMES` name, `APP_BASE_URL`'s host (or, with dev identities, a loopback origin
   for a loopback host: Vite) is 403 `{code: "cross_site"}`. Only those two headers count (Node's
   fetch, i.e. the `ocl` CLI, sends `Sec-Fetch-Mode: cors` and neither of them: allowed). The
   `/collab` (and `/api/collab`) upgrade applies the same `crossSiteReason` (403 before auth).
2. A 9 MB body cap (`MAX_BODY_BYTES`, hono `bodyLimit`, counted while streaming): 413
   `{code: "too_large"}`. `PUT /api/media/:mid/content` (the raw upload) is exempt.
3. `authMiddleware` sets `c.var.caller` (`Caller | null`).

JSON bodies: `readJson` (and the cuts module's bounded reader) refuse anything but
`content-type: application/json` (or `+json`) with 415 `{code: "unsupported_media_type"}`; a
new route that reads JSON must go through `readJson` (or call `requireJsonBody(c)` first).
Public: `/api/health`, `/api/openapi.json`, `/preview`, `GET /install.sh`, `/pwa/*`, `/transfer/*`
(the token in the path is the credential: see "The agent surface" below) and `POST
/api/desktop/exchange` (the one-time code in the body is the credential; app-manifest
`allow_paths_unauthenticated`). Errors:
`throw apiError(status, detail, extra)`; any other exception becomes 500 `{detail, code:
"internal"}`.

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
| keys | `keys.ts` | `GET/POST /api/keys`, `DELETE /api/keys/self` (registered before `/:id`), `DELETE /api/keys/:id` |
| Mac app sign-in | `desktop.ts` | `POST /api/desktop/codes`, `POST /api/desktop/exchange` (no session) |
| live doc | `collab.ts`, `awareness.ts` | WebSocket `/collab` and the same socket at `/api/collab` (`COLLAB_API_PATH`), document `cut:<uuid>`; `LogEntry`, `ChatMessage`, `JobState`, `CutInfo`, `AwarenessState`, `COLLAB_LIMITS`, `COLLAB_CLOSE` |

Status codes in use: 400, 401, 403 (role too low, or `cross_site`), 404, 409, 413 (`too_large`),
415 (`unsupported_media_type`, or a media type that is not video/audio/image), 416, 422, 429
(`too_many_runs`: agent; `busy` + `Retry-After: 5`: uploads; `too_many_codes` / `rate_limited` +
`Retry-After`: the Mac app's sign-in), 500, 503, 507
(`insufficient_storage`: an upload would leave less than `MEDIA_MIN_FREE_BYTES` free). A cut the
caller cannot see is 404, never 403.

Notable semantics:

- `GET /doc` snapshots the live doc first when it moved on, so `{doc, version}` is exact.
  `PUT /doc` takes `base_version` for optimistic concurrency (409 `{code: "conflict", version,
  doc}`), repairs or 422s invalid docs, and writes a `manual` version. JSON bodies of `POST
  /api/cuts` and `PUT /doc` are capped at `COLLAB_LIMITS.maxUpdateBytes` (413).
- `GET /api/cuts` (`CutSummary[]`): besides `member_count`, `members` (the owner, then members by
  name, at most `CARD_MEMBERS` 4) and `live` (`livePeopleCount`: distinct people connected now).
- Members: owner may change anything, including `role: "owner"` (transfer; the old owner becomes
  an editor); editors add new people only; every change applies live (`refreshCutAccess`).
  Removing yourself is 403 when general access would give you more than your row (a `viewer`
  row on an `edit` cut). `DELETE /api/cuts/:id` archives and closes every connection
  (`COLLAB_CLOSE.archived`).
- People: `GET /api/people` with an empty `q` suggests the caller's collaborators first (by
  shared cuts, then last seen), then other recent users, never the caller; Bingo only for a real
  query. One hit per email: a `users` hit Bingo's search also found takes Bingo's name, picture,
  title and department; Bingo pictures outside the photo hosts are dropped.
- Names and photos (`server/people.ts`): with `BINGO_API_KEY`, `resolveCaller` fills a caller's
  name / picture from Bingo (`GET {BINGO_URL}/api/v1/people/by-email/{email}`, exact email match,
  allowed domains only) unless it came from a verified token claim, so `/api/me`, awareness
  (`sanitizeClientAwareness`), log entries, versions, agent runs and MCP edits carry it;
  `touchUser` stores it (`users.name_source` / `picture_source`: `claim` > `bingo` > `email`; a
  legacy NULL-source non-email-derived name counts as a claim). Read paths (`membersOf`, cut
  cards, people search) apply `enrichPeople`: Bingo's name over an email-derived one, Bingo's
  picture when none; they never write. In-memory cache per email: found 6 h (stale served while
  one refresh runs), not found 30 min; a request waits at most 1.5 s for an uncached person; errors
  back off 30 s (401/403: 5 min) and fail open. No key = no calls. The SPA's only CSP is
  `img-src 'self' data: blob:` + the photo hosts (`imgSrcPolicy`, `BINGO_PHOTO_HOSTS`).
- Media: `POST` checks type (415), size against `MAX_UPLOAD_BYTES` 8 GiB (413) and free disk
  (507, counting the declared bytes of uploads in flight); the `PUT` streams to storage while
  hashing, at most `MEDIA_UPLOAD_SLOTS` (4) at once per server (one more: 429 `busy`, `Retry-After:
  5`, body unread); same sha256 in the cut = the upload is dropped and the existing media is
  answered. `DELETE` is 409 `in_use` while live clips use it unless `?force=1`. Audio over
  `MEDIA_PEAKS_MAX_SECONDS` (6 h) gets no peaks (`/peaks` 404 `no_peaks`).
- Renders: snapshot the live doc at queue time; 409 `media_not_ready`, 422 `media_missing` /
  `empty_range`. `/frame` failures are 500 `{code: "render_failed"}` "Frame N could not be
  drawn." (the renderer's message goes to the log only).
- Downloads (`storage.ts` `contentDisposition`): `filename="<ASCII fallback>"` plus
  `filename*=UTF-8''<the real name>`; header values stay Latin-1.
- Agent: `POST /runs` for viewers gives a read-only run (`can_edit: false`); 429
  `too_many_runs` when the asker has `RUNS_PER_PERSON` (3) runs queued or running on the server
  (app and MCP alike, `startRun`). `cancel`: the asker or an editor. `revert` (editor): undoes the
  run's writes that nobody changed since, as one change logged "reverted the agent's edit"; a
  clip or scene the run only shifted (ripple) is shifted back from its current values, so a later
  human trim rides along; 409 `run_active`, `no_edits`, `already_reverted`. The `edit` and `render`
  tools re-check the asker's current role before acting.
- Keys: create/revoke need an SSO (or dev) caller (403 `key_cannot_manage_keys`); 25 active per
  person (409 `too_many_keys`; `mintKey` is the one place keys are made). Revoking closes the
  key's live `/collab` / `/api/collab` connections (`closeKeyConnections`, 4403). `DELETE
  /api/keys/self`: a key caller revokes the key it calls with (the Mac app's sign-out; sockets
  close, 4403) -> 204; any other caller 400 `not_a_key`. A key still never mints or revokes others.
- Orb Cut Lite for Mac sign-in (`server/routes/desktop.ts`, `shared/protocol/desktop.ts`,
  `desktop/CONTRACT.md`): `POST /api/desktop/codes` (SSO or dev; a key 403
  `key_cannot_manage_keys`) takes `{state, challenge (PKCE S256), port (1024-65535), device (1-64
  printable characters, trimmed)}` and answers `{code, redirect_url, expires_at}`: a one-time code
  (32 random bytes base64url, stored as sha256 hex, bound to the person, state, challenge, device;
  120 s), and the redirect ALWAYS `http://127.0.0.1:<port>/auth/callback?code&state`. 10 codes per
  person per 10 minutes (429 `too_many_codes`, counted in the DB under a per-person
  `pg_advisory_xact_lock`); rows a day past expiry are deleted when a code is made. `POST
  /api/desktop/exchange` (no session) `{code, state, verifier}`: burns the code with one
  conditional UPDATE, then checks state and the verifier in constant time; every failure (also an
  owner outside the allowed domains) is the same 400 `invalid_code`. Success revokes the person's
  active keys named `desktopKeyName(device)` (one key per Mac; sockets close after commit) and
  mints `Orb Cut Lite for Mac (<device>)` in one transaction (409 `too_many_keys`) -> 201
  `{secret, key, email, name}`, `cache-control: no-store`; logs the email and key prefix only.
  In-memory limit: 20 a minute per client address (first `X-Forwarded-For` hop, else
  `X-Real-IP`, else the socket), 300 a minute per server (429 `rate_limited`, `Retry-After`;
  `setExchangeLimitsForTests`).
- Renderer titles: lower thirds get the default box; centre/top titles only with `style.bg`
  (else a soft shadow), like the editor's preview.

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
presenceOf(cutId)                              // awareness states of a loaded doc; nobody has it open: the server participants alone
setServerPresence(cutId, key, state | null)    // a server participant (agent run, someone's agent through MCP / the CLI): avatar, playhead, selection; renewed every 15 s; clocks from one process counter seeded from the wall clock (a participant that leaves and comes back moves forward)
serverClientId(key)                            // its stable awareness clientID (>= SERVER_CLIENT_ID_MIN)
snapshotCut(cutId, { kind, summary, by })      // a version when the timeline differs from the latest; serialized per cut
writeCutDocVersion(cutId, nextDoc, origin, { kind, summary, by, ifVersion? }) // writeCutDoc + its manual/restore version, one step under the cut's version lock
flushSnapshot(cutId) / hasPendingSnapshot(cutId) // take the pending automatic version now
refreshCutAccess(cutId, emails?)               // re-check roles of open connections and apply them live
closeCutConnections(cutId, why = COLLAB_CLOSE.archived)
closeKeyConnections(keyId)                     // a revoked ocl_ key: close every connection it opened (4403)
connectionsOf(cutId)                           // {email, role, readOnly}[] (tests, diagnostics)
livePeopleCount(cutId)                         // distinct people connected now (CutSummary.live)
collabTuning / setCollabTuning(patch)          // knobs (env defaults; tests lower them)
isCollabUpgrade(req) / handleCollabUpgrade(req, socket, head) / closeCollab({ final? })
SYSTEM_ORIGIN, logEntryFor(origin, summary), type ServerOrigin = { by, name, kind, on_behalf_of?, run_id? }
AWARENESS_LIMITS, SERVER_OWNED_CLOSE, SERVER_OWNED_LOCKOUT, SERVER_OWNED_LIMIT, KEY_REVOKED_CLOSE
```

- `withCutDoc`'s callback is synchronous (a Y transaction); do async work before or after. It
  throws 404 `{code: "not_found"}` for a cut that does not exist (no `cuts` row and no stored
  state). It does not check archiving or roles: the caller checks access first.
- Agents write with `origin = { by: AGENT_PERSON.email, name: AGENT_PERSON.name, kind: "agent",
  on_behalf_of: asker, run_id }`; MCP and CLI writes (`cut_edit`, `cut_doc_put`, `cut_undo`,
  `version_restore`, `media_delete` force) are the person's (`kind: "human"`, summary suffixed
  " (via MCP)" / " (via CLI)"). `writeCutDoc` also returns `before` (the live doc it replaced, read
  in the same transaction) so the capability layer records the exact ops of the write.
- Live access: each incoming message re-checks the role (cached `accessTtlMs`); a demoted
  connection turns read-only (the server re-sends `authenticated` with scope `readonly`); a person
  without access gets `permission-denied` and the socket closes.
- Upgrade: a browser from another site (`crossSiteReason`: `Origin`, `Sec-Fetch-Site`) is 403
  before auth; an unauthenticated one 401; a revoked key 401. `isCollabUpgrade` takes `/collab`
  and `/api/collab` (and their sub-paths) alike: the platform edge passes a personal key's
  `Authorization: Bearer` past SSO only under `/api`, so the Mac app (and scripts) use
  `/api/collab`; the web app keeps `/collab` (`Cut.collab.path`).
- Limits: `COLLAB_LIMITS.maxUpdateBytes` (8 MB) per message closes with 1009; growth past
  `maxDocBytes` (32 MB) closes with 4413. Close codes are `COLLAB_CLOSE`: `revoked` 4403,
  `archived` 4404, `updateTooBig` 1009, `docTooBig` 4413, `restarting` 1012. A client should not
  reconnect after the first four (`collabCloseKind(code)`). 4403 is also a revoked personal key
  (`KEY_REVOKED_CLOSE`) and the server-owned lockout below.
- Server-owned parts: `chat`, `jobs`, `info` are written by the server only. A client
  transaction touching them is undone at once (a `Y.UndoManager` scoped to those three that
  captures only client-connection transactions; the undo runs in one `SYSTEM_ORIGIN` transaction
  on the next microtask) and that connection is closed with `SERVER_OWNED_CLOSE` (1008, not a
  `COLLAB_CLOSE` kind, so the web reconnects and converges: a browser re-sending server updates
  that a crash lost looks exactly the same). More than `SERVER_OWNED_LIMIT.strikes` (3) in
  `windowMs` (10 min) by one person on one cut: `SERVER_OWNED_LOCKOUT` (4403) and
  `onAuthenticate` refuses them on that cut until the window ends; one log line per offender.
- Activity log: entries a client connection adds are rewritten to its user (`by`, `name`,
  `kind: "human"`, `on_behalf_of` / `run_id` / `agent_key` removed), non-`Y.Map` elements it adds are deleted,
  key changes to existing entries are restored, and the log is trimmed to `LOG_CAP`. Readers
  (`readLog`, `lastLog`, `readChat`, `readJobs`) normalize anyway: strings coerced, entries
  without an id (or a valid role/kind/state) dropped, duplicate ids keep the first.
- Awareness: a browser speaks only for itself (`user` is rewritten to its signed-in identity,
  `run_id` and `agent` dropped); clientIDs at or above `SERVER_CLIENT_ID_MIN` are server-only; at most
  `AWARENESS_LIMITS.clientsPerConnection` (4) clientIDs per connection and
  `AWARENESS_LIMITS.stateBytes` (4096) bytes of JSON per state (larger states are dropped).
- Persistence: `ydocs`, debounced (`COLLAB_STORE_DEBOUNCE_MS`, at most
  `COLLAB_STORE_MAX_DEBOUNCE_MS`) and at once when the last connection leaves; a store with a
  timeline change refreshes `cuts.updated_at`, `duration_frames`, `fps`.
- Versions: `auto` `snapshotMs` (60 s) after the first unversioned change and when the last editor
  disconnects; `manual`, `restore` (a snapshot is taken just before), `import`; newest
  `keepVersions` (500) kept. A `manual` / `restore` write and its version are one step under the
  cut's version lock (`writeCutDocVersion`): an automatic snapshot that comes due meanwhile waits
  and finds nothing new, so the change is never recorded as `auto`.
- Shutdown (`server/index.ts`): `abortAllRuns()` + `idleAgent()` (running agent runs stop and
  close their chat message; queued runs stay for the next boot), then `closeCollab({final:
  true})`: persist every document, take pending versions, close sockets with 1012, and stay
  closed while `server.close()` drains (upgrades 503; `withCutDoc` / `collab()` throw 503
  `unavailable`). A plain `closeCollab()` (tests) lets the next `collab()` start afresh. The
  process logs unhandled rejections (`[server] unhandled rejection (kept running)`) instead of
  dying.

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
`AGENT_LIMITS` in `shared/protocol/agent.ts`; `RUNS_PER_PERSON` (3 queued/running per asker,
429 `too_many_runs`) in `runner.ts`.

**Media and render (`server/media/`, `server/render/`)**: one media job and one render at a time
per server, persistent in their tables; rows carry `store` (a server claims only rows of its own
storage) and `owner` + heartbeat. Restart recovery: media 3 attempts, renders 2, then failed;
scratch under `WORK_DIR/tmp` of dead pids is swept. `publishJob(cutId, update, force)` mirrors
progress into `jobs`. `localObject(key)` gives a local file for ffmpeg: the filesystem path, or an
S3 copy in the capped `mediaCache()` (`MEDIA_CACHE_BYTES`, default 4 GiB, LRU, pinned while in
use; a lowered cap is applied at start); filmstrip thumbs use `thumbCache()` (`THUMB_CACHE_BYTES`,
default 256 MiB). Layout of `WORK_DIR` (`server/workdir.ts`: `workPaths()`, `ensureWorkDirs()` at
start): `tmp/`, `cache/media/`, `cache/thumbs/`. Timeline frames
(`render/frame.ts`): 2 at once, 5 s timeout, in-memory LRU; a failure is 500 `render_failed`
with a generic detail (the renderer's output is logged as `[frame] …`). The renderer is spawned
through `render/cli.ts` (`python -m cutrender`, `OCL_PYTHON`/`PYTHON`, `ORB_FFMPEG`; options as
`--opt=value` so names starting with `-` are safe).

- Uploads: `MEDIA_UPLOAD_SLOTS` (4) `PUT`s stream at once; one more is 429 `busy` with
  `Retry-After: 5` (body unread); the free-disk check counts the declared bytes in flight.
- Step timeouts: `clamp(seconds × MEDIA_TIMEOUT_FACTOR (4) × share, floor, MEDIA_TIMEOUT_MAX_MS
  (12 h))`; probe 2 min (length unknown), poster 1/10 (floor 2 min), peaks 1/4 (2 min), proxy 1
  (5 min), render 2 × the range (10 min); `MEDIA_TIMEOUT_MIN_MS` replaces every floor. Timeline
  frames 5 s, filmstrip thumbs 20 s. Over the limit the process group is killed and the job fails
  with a readable error ("Reading this file took too long (over 2 min); it was stopped.", "The
  render took too long (over …) and was stopped."); the queue moves on.
- Peaks stream to their file; audio over `MEDIA_PEAKS_MAX_SECONDS` (6 h) gets none.
- Children (`media/child.ts`): their own process group (killed when they exit, and with the
  server); `TMPDIR` is the job's scratch dir (`WORK_DIR/tmp/<pid>-<job>-*`) or
  `WORK_DIR/pytmp/<pid>` (wiped on first use; dead pids' swept at worker start); environment is
  an allowlist: `PATH, HOME, LANG, LC_ALL, LC_CTYPE, TZ, TMPDIR, PYTHONPATH, ORB_FFMPEG,
  ORB_FFPROBE, ORB_RENDER_MEMORY_MB, ORB_TITLE_FONT_DIR, FONTCONFIG_FILE, FONTCONFIG_PATH, LD_LIBRARY_PATH`
  (+ `PYTHONUNBUFFERED=1` for the renderer). Cancel: SIGTERM to the renderer, SIGKILL of the
  group 10 s later.
- Media and render error messages carry no stderr tails (logged as `[renderer] …`); a scratch
  dir that cannot be made (ENOSPC/EACCES) fails the job with "The server's work disk is full or
  not writable right now…".

**`server/auth.ts`**: `resolveCaller(headers, url)`, `requireCaller(c)` (401), `type Caller`
(`email, name, picture, auth: "sso" | "key" | "dev", keyId?, nameSource?, pictureSource?`), `type AppEnv`,
`setApiKeyResolver(fn)` (installed by `registerKeyRoutes`), `ensureUser`, `touchUser`,
`parseAudiences`, `emailAllowed`, `logRejected(reason)` (`[auth] rejected:` at most once a
minute per reason, with the folded count). Dev identities (`?as=`, `x-dev-user`,
`DEV_USER_EMAIL`) only when `config.devAuth`: `NODE_ENV` exactly `development` or `test`.

**`server/access.ts`**: `cutAccess(cutId, email)`, `requireCutRole(cutId, email, min)` (404 if
invisible, 403 if too low), `roleFor`, `atLeast(role, min)`, `resolveRole`, `type CutRow`.

**`server/db.ts`**: `query`, `maybeOne`, `one`, `tx(fn)`, `iso(date)`, `getPool()`, `dbHealthy()`,
`dbConfigured()`, `closeDb()`, `poolOptions(url)` / `connectOptions(url)`. The platform's
`DATABASE_URL` is a **transaction-mode PgBouncer** shared with other apps: no server startup
parameters (`statement_timeout`, `options=-c ...`, `search_path`: the pooler refuses the
connection) and never session state (session `SET`/`RESET`/`DISCARD`, session advisory locks,
LISTEN/NOTIFY, named prepared statements, temp tables, WITH HOLD cursors): it stays on the pooled
server connection and the next tenant inherits it. Statements that must share a backend go in
`tx()` (a transaction keeps its server connection); a server setting goes there as `SET LOCAL`.
The pool gives up connecting after `DB_CONNECT_TIMEOUT_MS` (10 s) and on any query after
`DB_QUERY_TIMEOUT_MS` (30 s, node-pg `query_timeout`, client-side: the connection is dropped);
inside `tx()` Postgres cancels a statement after `DB_TX_STATEMENT_TIMEOUT_MS` (25 s, `SET
LOCAL`). Nothing the app does takes that long. `tests/server/pooler-safety.test.ts` guards these
rules, and CI runs the suite through a transaction-mode PgBouncer.

**`server/http.ts`**: `apiError(status, detail, extra)`, `readJson(c, zodSchema?)` (415 unless
JSON, 400), `requireJsonBody(c)` / `isJsonContentType(v)`, `uuidParam(c, name, what)` (404 for
non-UUIDs), `isUuid`, and the same-origin rule: `originAllowed(origin, host | hosts)`,
`crossSiteReason(get)` (null = allowed), `sameOriginOnly` (the middleware).

**`server/storage.ts`**: `storage()` -> `Storage` (S3/MinIO when `S3_*` is set, else
`STORAGE_DIR`): `putStream`, `putFile`, `getStream`, `toFile`, `getRange`, `head`, `exists`,
`delete`, `localPath?` (fs only). `serveObject(key, req, {contentType, downloadName,
cacheControl})` answers 200/206/404/416 with streaming bodies. Keys are relative slash paths,
e.g. `media/<cutId>/<mid>/original`, `renders/<cutId>/<rid>.mp4`. Stream everything (2 GB RAM).

**`server/config.ts`**: `config` (port, databaseUrl, s3, storageDir, auth, llm, python,
rendererDir, webDir, migrationsDir, workDir, collab), `ROOT`, `storageKind()`.

## The agent surface (`shared/capabilities/**`, `server/capabilities/**`, `server/mcp.ts`)

Design: `~/exowatt/reports/2026-11-17-orb-cut-lite/agent-surface/CONTRACT.md`. Everything a person
can do in the app is ONE registry entry in `shared/capabilities/<group>.ts` (`capability({name,
input, output, annotations, role, errors, cli, examples})`, 43 of them, `CAPABILITIES` in
`index.ts`); the MCP tools, the `ocl` commands and `docs/reference/*` are generated from it.
`tests/capabilities/parity.test.ts` maps every editor action, REST route and op to it, so a new
editor command / route / op without a capability fails the suite. `REGISTRY_VERSION` bumps when a
tool or field is added, renamed or removed (`whoami` reports it; the CLI warns when it is older).

- **One call** = `server/capabilities/dispatch.ts` `callCapability(name, args, ctx)`: v0.1 names
  and args rewritten (`LEGACY_TOOL_NAMES`, `LEGACY_ARGS`) -> strict input (`invalid_input` with
  paths, valid values and the nearest field names) -> refs resolved (`server/capabilities/resolve.ts`
  for cut / media / render / run: id, unique prefix, URL, exact name; a thing you cannot open is
  `not_found`, never `forbidden`) -> role (`forbidden` with `{role, need}`; `sso` tools refuse
  personal keys) -> idempotency -> the handler (`server/capabilities/handlers/<group>.ts`) -> one
  JSON audit line per write (`{audit: "capability", tool, via, caller, auth, cut, outcome,
  audit_id, batch_id?}`; never the arguments, a token or a transfer URL). Failures are
  `CapabilityError(code, message, {hint, details, retry_after})` (`shared/capabilities/errors.ts`;
  `apiError` bodies map through `REST_CODE_MAP`); anything else is `internal` with a request id.
- **REST in-process**: handlers that a REST route already implements call it as the same caller
  (`ctx.rest(method, path, body)`: identical roles, limits and validation). The caller travels in a
  one-use random `x-ocl-internal-caller` token that `authMiddleware` maps back (memory only, for
  the duration of that call); a request from outside can never present one.
- **Doc refs and times** (`shared/capabilities/{resolve,time}.ts`, pure): clips by id, name, title
  text, media name, `V1@2s`, `V1#3`, `@selection`; tracks `V1` / `#2`; scenes / chapters / markers
  `#n`, `@<time>`; times `90`, `"45f"`, `"3s"`, `"0:02"` (M:SS = 2 s), `"0:02;15"`, timecode;
  positions `"end - 2s"`, `"clip:Intro:end"`, `"marker:Beat + 12f"`, `"playhead"`. `"playhead"` and
  `@selection` are the CALLER's own open editor (`presenceOf`: their newest human awareness
  state); none -> `not_in_cut`. The in-app agent uses the same grammar and ops.
- **Writes**: `cut_edit` = `commitOps` (atomic batch on the live doc, `sync_lock` = the editor's
  Sync lock); `cut_doc_put` / `version_restore` = `writeCutDocVersion`; each records one
  `edit_batches` row (the model ops it wrote) and answers its `batch_id`. `cut_undo` reverts one
  batch with `revertWrites` (field level: what someone changed since stays; `kept` lists it) as a
  new batch (`undoes`), so undoing an undo redoes. `batch: "last"` = the caller's newest batch that
  is not undone and not a plain undo (undo depth even: an edit or a redo), `"redo"` = their newest
  not-undone undo since their last edit (`server/capabilities/batches.ts` `findBatch`). Every write
  answer (and dry run, undo, restore, version `since`) carries `changes` from
  `shared/model/changes.ts` `changeReport(before, after, media)`: each touched clip / track /
  scene / chapter / marker with id, action and before -> after. Activity summaries end " (via MCP)" / " (via
  CLI)" (`x-ocl-client: ocl/<v>` = CLI). `dry_run` (every editing write) builds and validates
  exactly as for real and writes, logs and records nothing.
- **People's agents in the cut** (`server/capabilities/presence.ts`): a personal-key call
  (`auth: "key"`; not browsers, dev identities or `cut_delete`) on a cut, once its cut resolved,
  shows the key's agent there (`setServerPresence(cut, "key:<keyId>")`): one participant per key,
  `user` = the key's owner (email, picture), `kind: "agent"`, `name` "Felipe's agent", a colour
  from `EXTERNAL_AGENT_COLORS` fixed for its visit (the key's own when no other agent is in the
  cut, else the free one farthest in hue from theirs; chosen again when it comes back; never
  orange, never a person's or the cut agent's), `agent: {owner, client: the key's name, via,
  key: sha256 tag}`, labelled `participantLabel` "Felipe's agent · phi on my laptop" ("· via MCP" /
  "· via CLI" without a key name). `frame` = the first frame its last edit changed (`changes`; an
  out-point trim from the cut point), the frame it looked at (`cut_frame`, the first
  `cut_storyboard` cell), else where it was (first: its owner's playhead, else 0); `selection` =
  the clips its last real edit touched; `tool` = a short verb (editing, looking, exporting, …,
  "planning" for a dry run) and `agent.via` / `client` from its newest running call, else its last
  finished one (an idempotent replay moves nothing). It stays while calls run or keep coming and
  leaves `agentPresenceTuning.lingerMs` (25 s) after the last one ends, at once on key revoke
  (`closeKeyConnections`, every revocation path) or when its owner can no longer open the cut
  (`refreshCutAccess`); a call in flight never brings it back. The in-app agent's prompt names it
  "Felipe's agent (via MCP)", never with the key's (user-chosen) name. Its
  writes' activity entries carry `agent_key` (the same tag; `ServerOrigin.agent_key`), which the
  editor matches to the participant for "Felipe's agent trimmed …". Presence never fails a call. `cut_presence` / `cut_get` `people[]` carry
  `via`, `client`, `doing`, `this_key` (the calling key's agent); the web shows it in the top bar
  (owner's face + agent badge) and as a peer playhead tagged "FA agent".
- **Idempotency** (`server/capabilities/idempotency.ts`, table `idempotency_keys`): scope = caller
  + tool + cut; `running` -> `done` with the stored result (a retry gets it, same `audit_id`);
  same key, other arguments -> `idempotency_mismatch`; still running -> `busy` (retry_after 2);
  a failure frees the key; rows live 24 h. Dry runs never consume a key.
- **Bytes** (`server/transfer.ts`): `media_upload` / `media_download` / `render_download` mint
  HMAC-SHA256-signed, single-object, expiring URLs (`/transfer/upload/<token>` PUT, 60 min, at
  most the declared size, the declared content type, works once; `/transfer/download/<token>/<name>`
  GET/HEAD with Range, 15 min). Every use re-checks the subject's CURRENT role on the cut (editor
  for PUT, viewer for GET) and that a key it was minted with is not revoked: a URL never grants more
  than its minter has now. The secret is the `app_secrets` row `transfer` (32 random bytes,
  created on first use) or `OCL_TRANSFER_SECRET`. Logs show `tokenTag(token)` only.
- **URL import** (`server/media/{import,ssrf}.ts`): https on 443 only, no credentials; every
  resolved address must be public (loopback, private, ULA, link-local, CGNAT, multicast, reserved,
  metadata, and their IPv4-mapped / NAT64 / 6to4 forms refused); the socket connects to the vetted
  address only (DNS pinning, SNI and certificate checks for the host); redirects (≤ 5) re-checked;
  ≤ 2 GiB, 10 min, 30 s idle; video/audio/image only; runs in the background as an upload slot.
  `OCL_IMPORT_ALLOW_PRIVATE=1` lifts the address check in development/test only.
- **Images**: `cut_frame`, `cut_storyboard` (`server/render/storyboard.ts`: frames through the
  frame renderer, label strips drawn BELOW each cell by `cutrender labels`, ffmpeg `tile`;
  `cells[].layers` from `resolveFrame`; placeholders for frames that fail), `media_frame`,
  `media_get poster`: MCP image content (≤ 4 MB) + metadata.
- **Clip transform** (`shared/model/transform.ts`): `clip.transform = {x, y, scale}` (centre as a
  fraction of the frame, scale of the fitted layer; absent = full frame, pixel-identical to before).
  The preview (`resolve.ts` `Draw.transform` -> engine CSS) and the export (`render.py` overlay,
  `titles.py` `layout`) place it identically; the title block's size comes from generated Inter
  Display metrics (`scripts/title-metrics.py` -> `shared/model/title-metrics.ts`,
  `renderer/cutrender/metrics.py`). Ops take `position` / `margin` / `scale` sugar (`presetTransform`).
- **Loudness**: `media.audio_levels` `{lufs, peak_db, mean_db}` (probe `cutrender levels`, stored
  by migration 0007); ops take `target_lufs` / `gain_db` (`shared/model/loudness.ts`); renders
  report their mix's levels.

**`server/mcp.ts`**: stateless Streamable HTTP at `/mcp` (POST only; GET/DELETE 405), a low-level
SDK `Server` per request with `tools/list` (the 43 registry tools: strict input schema, an output
schema that also admits the error envelope, annotations; at most `TOOLS_LIST_BUDGET` = 56 KiB, so
cut_edit's ops are a generated one-line-per-op catalogue, `shared/capabilities/catalogue.ts`, and
the ref/time grammar is stated once in its description) and `tools/call` (`callCapability`; the
result's message + text + images as content, the data as `structuredContent`; failures `isError`
with `{error: {code, message, hint?, status, details?, retry_after?}}`). `MCP_INSTRUCTIONS` at
initialize; every answer carries `x-ocl-registry-version` (the CLI's "newer tools" notice). `EXOWATT_APP_HOSTNAMES` guards the Host header.

## Migrations

Plain SQL in `migrations/NNNN_name.sql`, applied once each, in name order, by `server/migrate.ts`:
one run is ONE transaction on its own connection (`SET LOCAL statement_timeout = 0`,
`pg_advisory_xact_lock`, then every file `schema_migrations` does not list, recorded); concurrent
runners wait on the lock, and a failing file rolls the whole run back. So a file must run inside
a transaction: no BEGIN/COMMIT, `CREATE INDEX CONCURRENTLY`, `VACUUM`, `ALTER TYPE ... ADD VALUE`
(use text + a check constraint) or session `SET`. Run on server start
(`MIGRATE_ON_START`, default on), as the platform pre-start hook (`node dist/server/migrate.js`),
and in DB tests. Shipped: `0001_init`, `0002_versions`, `0003_media`, `0004_agent`,
`0005_user_profile_source`, `0006_agent_surface`, `0007_media_levels_uploads`, `0008_share_events`,
`0009_desktop_codes`.

## Tests and local runs

- `npm test` (vitest). DB tests use `describe.skipIf(!process.env.DATABASE_URL)`; use a native
  Postgres database of your own: `createdb -h 127.0.0.1 -p 5433 ocl_<name>` and
  `DATABASE_URL=postgresql://felipearce@127.0.0.1:5433/ocl_<name>`. Never Docker.
- `npm run test:pooled`: the same suite through a transaction-mode PgBouncer it starts in front of
  `DATABASE_URL` (`scripts/with-pgbouncer.mjs`, `brew install pgbouncer`), as CI runs it: the
  platform's database is such a pooler (no startup parameters, no session state).
- `npm run test:renderer` (Python >= 3.11: `PYTHON=$(uv python find 3.11)`).
- A live server in a test: `createApp()` + `serve({fetch: app.fetch, port: 0})` + the `/collab`
  upgrade; `tests/server/collab-helpers.ts` has `startServer`, `openClient`, `waitFor`.
- Run the app: `npm run build && NODE_ENV=development PORT=87xx STORAGE_DIR=/tmp/ocl-<you>/storage DATABASE_URL=… npm start`,
  open `http://127.0.0.1:87xx/?as=alice@exowatt.com` (dev identities: `?as=` / `x-dev-user`,
  only when `NODE_ENV` is `development` or `test`; vitest sets `test`). Scripted writes against a
  local server: send `content-type: application/json` and no foreign `Origin`. Browser QA only
  through the headless second Copper.
- In the page: `window.ocl.session` (YjsCutSession) and `window.__orbCutBay` (the bay controller,
  e.g. `__orbCutBay.dropOnTimeline({mediaId: null, generator: {kind: "title", text: "Hi"}}, "t_o1", 30, false)`).

## Environment

Read by the server (defaults in brackets):

| Variable | Use |
| --- | --- |
| `NODE_ENV` [unset] | `development` / `test`: dev identities on; `production`: production defaults (`WORK_DIR`); unset or anything else: dev identities off |
| `PORT` [8000], `HOST` [`0.0.0.0`] | listen address |
| `APP_BASE_URL`, `APP_VERSION` | public URL; version in `/api/health` |
| `DATABASE_URL` | Postgres |
| `MIGRATE_ON_START` [`1`] | `0` skips migrations at start |
| `S3_ENDPOINT_URL`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`, `S3_REGION` [`us-east-1`] | object storage; all four of endpoint, bucket and keys, else filesystem |
| `STORAGE_DIR` [`storage`] | filesystem storage |
| `WORK_DIR` [production `/var/tmp/orb-cut-lite`, else `$TMPDIR/orb-cut-lite`] | job scratch and caches (`server/workdir.ts`) |
| `EXOWATT_AUTH_AUDIENCE` | Google ID token audiences, comma-separated |
| `EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS` [`exowatt.com`] | allowed email domains |
| `EXOWATT_AUTH_TRUST_HEADERS_WITHOUT_JWT` | `true` / `1` / `yes` (any case): trust `X-Auth-Request-Email` alone |
| `EXOWATT_APP_HOSTNAMES` | allowed Host headers for `/mcp`; also accepted page origins for the same-origin rule (with `APP_BASE_URL`'s host) |
| `DEV_USER_EMAIL` | default dev identity (`NODE_ENV` development/test only) |
| `OCL_TRANSFER_SECRET` | signs transfer URLs instead of the database's `app_secrets` row (≥ 32 characters; tests, `ocl serve`) |
| `OCL_IMPORT_ALLOW_PRIVATE` | `1`: URL imports may fetch private addresses (development/test only; production ignores it) |
| `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` | LLM gateway for the agent |
| `LLM_GATEWAY_URL`, `LLM_API_KEY` | fallback gateway settings |
| `BINGO_API_KEY`, `BINGO_URL` [`https://bingo.apps.exowatt.com`] | people directory: `/api/people`, names and photos (`server/people.ts`) |
| `BINGO_PHOTO_HOSTS` | extra photo hosts for directory pictures and the `img-src` CSP |
| `OCL_PYTHON`, else `PYTHON` [`python3`] | the renderer's python |
| `ORB_FFMPEG` | ffmpeg (ffprobe beside it), for the server and the renderer |
| `ORB_RENDER_MEMORY_MB` [900; macOS: an eighth of the RAM if more] | what one render's processes may use together (renderer/README.md, Memory) |
| `RENDERER_DIR` [`renderer`], `WEB_DIR` [`dist/web`], `MIGRATIONS_DIR` [`migrations`] | paths |
| `MEDIA_CACHE_BYTES` [4 GiB], `THUMB_CACHE_BYTES` [256 MiB] | local caches under `WORK_DIR/cache` |
| `MEDIA_MIN_FREE_BYTES` [1 GiB] | free disk reserve for uploads (507; uploads in flight count) |
| `MEDIA_UPLOAD_SLOTS` [4] | uploads streamed at once (429 `busy` beyond) |
| `MEDIA_TIMEOUT_FACTOR` [4], `MEDIA_TIMEOUT_MIN_MS` [per step], `MEDIA_TIMEOUT_MAX_MS` [12 h] | media/render step time limits |
| `MEDIA_PEAKS_MAX_SECONDS` [21600] | no waveform for longer audio |
| `COLLAB_STORE_DEBOUNCE_MS` [2000], `COLLAB_STORE_MAX_DEBOUNCE_MS` [10000] | persistence debounce |
| `COLLAB_TIMEOUT_MS` [30000] | socket timeout |
| `COLLAB_MAX_UPDATE_BYTES` [8 MiB], `COLLAB_MAX_DOC_BYTES` [32 MiB] | live size limits |
| `COLLAB_SNAPSHOT_MS` [60000], `COLLAB_KEEP_VERSIONS` [500] | automatic versions |
| `COLLAB_ACCESS_TTL_MS` [1000], `COLLAB_VALIDATE_DELAY_MS` [150], `COLLAB_LEADER_GRACE_MS` [2000], `COLLAB_SWEEP_MS` [60000] | live access cache, validation, repair grace, idle sweep |

The platform injects `DATABASE_URL`, `S3_*`, `ANTHROPIC_*` / `LLM_*` and `EXOWATT_AUTH_*`; the
manifest sets `NODE_ENV`, `PORT`, `APP_BASE_URL`, `OCL_PYTHON`, `WORK_DIR` and declares the optional
secret `BINGO_API_KEY`. `/collab` is a WebSocket on the
app port (`websockets: true`) carrying the same SSO headers (`/api/collab` is the same socket for
Bearer keys, which the edge passes only under `/api`); `/mcp` is the MCP surface;
`/api/desktop/exchange` is in `allow_paths_unauthenticated`.
