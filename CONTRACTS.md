# Orb Cut Lite: contracts for wave 2

The foundation (wave 1) fixed the shapes every later module builds on: the HTTP API
(`shared/protocol`), the live Y.Doc (`shared/ydoc.ts`), the edit model (`shared/model`), and the
server helpers below. Wave-2 workers own disjoint files and meet only through these contracts.
Plan and epic: `~/exowatt/reports/2026-11-17-orb-cut-lite/PLAN.md` (Feads `exd-6ww`).

## Ownership (wave 2)

| Worker | Owns (create/edit only these) | Migration |
| --- | --- | --- |
| **collab** (exd-b3y) | `server/routes/cuts.ts`, `server/collab.ts` (hardening), `shared/ydoc.ts`, `shared/protocol/{cuts,collab,awareness}.ts` (additive), `tests/server/collab-*`, `tests/shared/*` | `migrations/0002_*.sql` (`cut_versions`) |
| **media-render** (exd-g15) | `server/routes/{media,renders}.ts`, `server/media/**`, `server/render/**`, `shared/protocol/{media,renders}.ts` (additive), `tests/server/media-*`, `tests/server/render-*` | `migrations/0003_*.sql` (`media`, `renders`) |
| **agent-mcp** (exd-wqq) | `server/routes/{agent,keys}.ts`, `server/agent/**`, `server/mcp.ts`, `shared/protocol/{agent,keys}.ts` (additive), `tests/server/agent-*`, `tests/server/mcp-*`, `tests/server/keys-*` | `migrations/0004_*.sql` (`agent_runs`, `api_keys`) |
| **web** (exd-3c2) | `web/**` (shell, routes, `web/lib/session.svelte.ts`, the vendored bay under `web/cut/**` with `web/cut/VENDORED.md` kept current), `tests/web/**` | none |
| renderer (wave 1) | `renderer/**` | none |
| platform (wave 1) | `app-manifest.yml`, `.woodpecker/**`, `mkdocs.yml`, `docs-requirements.txt`, `docs/**` | none |

Frozen after the foundation (change only through the orchestrator): `package.json` /
`package-lock.json` (every dependency the waves need is installed: yjs, y-protocols,
@hocuspocus/{server,provider,extension-database} 4.x, ws, hono, @hono/node-server, jose, pg,
@aws-sdk/client-s3, @aws-sdk/lib-storage, @anthropic-ai/sdk, @modelcontextprotocol/sdk, zod),
`tsconfig*.json`, `vite.config.ts`, `vitest.config.ts`, `eslint.config.js`, `svelte.config.js`,
`scripts/**`, `server/{index,app,auth,config,db,http,access,storage,static,migrate,openapi}.ts`,
`server/routes/stubs.ts`, `shared/model/**` (vendored), `shared/protocol/{index,common}.ts`,
`migrations/0001_init.sql`.

"Additive" protocol changes = new optional fields, new types, new endpoints in your own area
(add them to `ApiEndpoints` + `ENDPOINTS` in `shared/protocol/index.ts`: tell the orchestrator,
it is a shared file). Never rename or remove a field another module reads.

## How a module registers routes

`server/app.ts` mounts every module once, in this order, and never needs editing again:

```ts
registerCutRoutes(app);    // server/routes/cuts.ts
registerMediaRoutes(app);  // server/routes/media.ts
registerRenderRoutes(app); // server/routes/renders.ts
registerAgentRoutes(app);  // server/routes/agent.ts
registerKeyRoutes(app);    // server/routes/keys.ts
registerMcp(app);          // server/mcp.ts (/mcp, /mcp/*)
```

Each module exports `registerXRoutes(app: Hono<AppEnv>)`. Inside it, register real handlers
first, then `registerStubs(app, X_STUBS)` for what is still 501. When you implement an endpoint,
delete it from your module's `X_STUBS` list (a real handler registered before the stub wins
anyway: Hono runs the first match). `tests/server/api-collab.test.ts` checks that every
`ENDPOINTS` entry is routed (real or 501), never `no_route`.

Middleware already applied: `authMiddleware` on `/api/*` and `/mcp*` sets `c.var.caller`
(`Caller | null`); `/api/health` and `/preview` are public. Errors: `throw apiError(status,
detail, extra)`; unknown exceptions become 500 `{detail, code: "internal"}`.

```ts
import type { Hono } from "hono";
import { requireCaller, type AppEnv } from "../auth";
import { requireCutRole } from "../access";
import { apiError, readJson, uuidParam } from "../http";

export function registerMediaRoutes(app: Hono<AppEnv>): void {
  app.get("/api/cuts/:id/media", async (c) => {
    const caller = requireCaller(c);                                   // 401
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer"); // 404 / 403
    return c.json(/* Media[] */ []);
  });
  registerStubs(app, MEDIA_STUBS);
}
```

## The API contract (`shared/protocol`)

`shared/protocol/index.ts` re-exports one file per area and pairs every route with its types in
`ApiEndpoints` (`"METHOD /path/:param" -> {req, res, query}`); `ENDPOINTS` lists them all.
Conventions (`common.ts`): JSON unless binary, ISO timestamps, integer frames, errors
`{detail, code?, errors?}` with 400/401/403/404/409/413/416/422/501/503.

| Area | File | Endpoints |
| --- | --- | --- |
| health, me | `index.ts`, `cuts.ts` | `GET /api/health` (public), `GET /api/me` |
| cuts | `cuts.ts` | `GET/POST /api/cuts`, `GET/PATCH/DELETE /api/cuts/:id`, `GET/PUT /api/cuts/:id/members`, `DELETE /api/cuts/:id/members/:email`, `GET/PUT /api/cuts/:id/doc`, `GET /api/cuts/:id/versions`, `GET /api/cuts/:id/versions/:n`, `POST /api/cuts/:id/versions/:n/restore`, `GET /api/people?q=` |
| media | `media.ts` | `GET/POST /api/cuts/:id/media`, `PUT /api/media/:mid/content` (raw stream), `GET/DELETE /api/media/:mid`, `GET /api/media/:mid/{content,proxy}` (Range), `/poster` (jpeg), `/thumb?t=&h=` (jpeg), `/peaks` (json) + `/peaks.bin` (float32 LE low/high pairs) |
| renders | `renders.ts` | `POST/GET /api/cuts/:id/renders`, `GET /api/renders/:rid`, `POST /api/renders/:rid/cancel`, `GET /api/renders/:rid/content` (Range, `?download=1`), `GET /api/cuts/:id/frame?f=&w=` (jpeg) |
| agent | `agent.ts` | `POST/GET /api/cuts/:id/agent/runs`, `POST /api/agent/runs/:rid/cancel` |
| keys | `keys.ts` | `GET/POST /api/keys`, `DELETE /api/keys/:id` |
| live doc | `collab.ts`, `awareness.ts` | WebSocket `/collab`, document `cut:<uuid>`; `LogEntry`, `ChatMessage`, `JobState`, `CutInfo`, `AwarenessState` |

`GET /api/openapi.json` (public; the manifest's `api.openapi_path`) is generated from
`ENDPOINTS` by `server/openapi.ts`, so a new endpoint added to the contract shows up there.

Implemented by the foundation (real): health, me, `GET /api/cuts`, `POST /api/cuts`,
`GET /api/cuts/:id`, `GET /api/cuts/:id/doc` (version is 0 until collab adds `cut_versions`).
Everything else answers 501 `{detail, code: "not_implemented"}`.

Media/render URLs: build them with `mediaUrls` / `renderUrls` (same-origin paths). The web adds
`?as=` in dev for URLs the browser loads itself (`<video>`, `<img>`), so media/render handlers
must accept the same auth as every other route (they do: `authMiddleware` reads `?as=`).

## The live Y.Doc (`shared/ydoc.ts`)

One Y.Doc per cut; layout in `shared/protocol/collab.ts`. Never write the Y types by hand:

| Function | Use |
| --- | --- |
| `ydocToCutDoc(ydoc)` | deterministic orb-cut/1 JSON (not normalized; `normalizeDoc` fills defaults) |
| `applyCutDocToY(ydoc, next, origin)` | minimal per-field diff in one transaction; returns `ApplyStats` |
| `commitCutDoc(ydoc, next, {origin, log, repair})` | the writer's path: repair if invalid + diff + log entry, one transaction |
| `initYDoc(ydoc, doc, {info})` | seed an empty doc (no-op when initialized) |
| `repairCutDoc(doc)` | deterministic repair after field-level merges (`{doc, repaired, ok, errors}`) |
| `isRepairLeader(myClientId, clientIds)` | lowest awareness clientID writes repairs back |
| `appendLog` / `readLog` / `lastLog` | activity (`LogEntry`, capped at `LOG_CAP`) |
| `appendChat` / `updateChat` / `readChat` | agent thread (`ChatMessage`) |
| `setJob` / `deleteJob` / `readJobs` | live job status (`JobState`) |
| `setInfo` / `readInfo` | name/description mirror |
| `touchesTimeline(tr, ydoc)` / `touchesLog(tr, ydoc)` | classify a transaction |

Merge semantics: field-level last-writer-wins per entity (moving one clip writes one field);
`trackOrder` reads deduped; readers repair invalid merges; exactly one client (lowest
clientID) writes the repair back; server writers always repair before writing.

## Server helpers

**`server/collab.ts`** (live doc; broadcast + persisted):

```ts
withCutDoc(cutId, origin: ServerOrigin, (ydoc) => T, { persist?: "now" | "debounced" }): Promise<T>
writeCutDoc(cutId, nextDoc, origin, summary)   // repair + minimal diff + log entry
readCutDoc(cutId): Promise<CutDoc>             // memory if loaded, else stored state
readCutYDoc(cutId): Promise<Y.Doc>             // detached snapshot (log, chat, jobs, info)
setJob(cutId, job: JobState) / removeJob(cutId, id)
appendChat(cutId, msg) / updateChat(cutId, id, patch, { persist })
setCutInfo(cutId, { name, description })       // live rename
seedCutState(cutId, doc, info)                 // create-time state
presenceOf(cutId)                              // awareness states of a loaded doc
SYSTEM_ORIGIN, logEntryFor(origin, summary), type ServerOrigin = { by, name, kind, on_behalf_of?, run_id? }
```

`withCutDoc`'s callback is synchronous (a Y transaction); do async work before/after. Agents
write with `origin = { by: AGENT_PERSON.email, name: AGENT_PERSON.name, kind: "agent",
on_behalf_of: asker, run_id }` and check the asker's role first.

**`server/auth.ts`**: `resolveCaller(headers, url)`, `requireCaller(c)` (401), `type Caller`
(`email, name, picture, auth: "sso" | "key" | "dev", keyId?`), `type AppEnv`,
`setApiKeyResolver(fn)` (agent-mcp installs the `ocl_` resolver inside `registerKeyRoutes`),
`ensureUser(caller)`, `touchUser(caller)`, `parseAudiences`, `emailAllowed`.

**`server/access.ts`**: `cutAccess(cutId, email)`, `requireCutRole(cutId, email, min)` (404 if
invisible, 403 if too low), `roleFor`, `atLeast(role, min)`, `resolveRole`, `type CutRow`.

**`server/db.ts`**: `query`, `maybeOne`, `one`, `tx(fn)`, `iso(date)`, `getPool()`, `dbHealthy()`.

**`server/http.ts`**: `apiError(status, detail, extra)`, `readJson(c, zodSchema?)` (400),
`uuidParam(c, name, what)` (404 for non-UUIDs), `isUuid`, `stub(what)`.

**`server/storage.ts`**: `storage()` -> `Storage` (S3/MinIO when `S3_*` is set, else
`STORAGE_DIR`): `putStream(key, body, {contentType, contentLength})`, `putFile`, `getStream`,
`toFile` (for ffmpeg), `getRange`, `head`, `exists`, `delete`, `localPath?` (fs only).
`serveObject(key, req, {contentType, downloadName, cacheControl})` answers 200/206/404/416 with
streaming bodies. Keys are relative slash paths, e.g. `media/<cutId>/<mid>/original`,
`renders/<cutId>/<rid>.mp4`. Stream everything (2 GB RAM container).

**`server/config.ts`**: `config` (port, databaseUrl, s3, storageDir, auth, llm
`{gatewayUrl, apiKey, anthropicBaseUrl, anthropicApiKey}`, python, rendererDir, webDir,
migrationsDir, workDir, collab), `ROOT`, `storageKind()`.

## Migrations

Plain SQL in `migrations/NNNN_name.sql`, applied once each, in name order, each in its own
transaction, by `server/migrate.ts` (advisory-locked; `schema_migrations`). Runs on server start
(MIGRATE_ON_START, default on), as the platform pre-start hook (`node dist/server/migrate.js`),
and in DB tests. Use your own number only; never edit a shipped file. `0001_init.sql` has
`users`, `cuts` (incl. cached `duration_frames`, `fps`), `cut_members`, `ydocs`.

## Tests and local runs

- `npm test` (vitest). DB tests use `describe.skipIf(!process.env.DATABASE_URL)`; each worker uses
  its own native Postgres database: `createdb -h 127.0.0.1 -p 5433 ocl_<worker>` and
  `DATABASE_URL=postgresql://felipearce@127.0.0.1:5433/ocl_<worker>`. Never Docker.
- A live server in a test: `createApp()` + `serve({fetch: app.fetch, port: 0})` + the `/collab`
  upgrade (`isCollabUpgrade` / `handleCollabUpgrade`); see `tests/server/api-collab.test.ts`.
- Run the app: `npm run build && PORT=87xx STORAGE_DIR=/tmp/ocl-<you>/storage DATABASE_URL=… npm start`,
  open `http://127.0.0.1:87xx/?as=alice@exowatt.com` (dev identities: `?as=` / `x-dev-user`,
  only when `NODE_ENV != production`). Browser QA only through the headless second Copper.
- In the page: `window.ocl.session` (YjsCutSession) and `window.__orbCutBay` (the bay controller,
  e.g. `__orbCutBay.dropOnTimeline({mediaId: null, generator: {kind: "title", text: "Hi"}}, "t_o1", 30, false)`).

## Platform notes (for the platform worker)

`/api/health`, `/api/openapi.json` and `/preview` must be reachable without SSO
(`allow_paths_unauthenticated`); the renderer's python comes from `OCL_PYTHON` (else `PYTHON`);
`/collab` is a WebSocket on the app port (`websockets: true`) and carries the same SSO headers;
`/mcp` is the MCP surface. Env read by the server: `PORT`, `HOST`, `NODE_ENV`, `APP_BASE_URL`,
`DATABASE_URL`, `S3_ENDPOINT_URL`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET`,
`S3_REGION`, `STORAGE_DIR`, `EXOWATT_AUTH_AUDIENCE`, `EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS`,
`EXOWATT_AUTH_TRUST_HEADERS_WITHOUT_JWT`, `DEV_USER_EMAIL`, `LLM_GATEWAY_URL`, `LLM_API_KEY`,
`ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `OCL_PYTHON` / `PYTHON`, `RENDERER_DIR`, `WEB_DIR`,
`MIGRATIONS_DIR`, `WORK_DIR`, `MIGRATE_ON_START`, `COLLAB_STORE_DEBOUNCE_MS`,
`COLLAB_STORE_MAX_DEBOUNCE_MS`, `COLLAB_TIMEOUT_MS`.
