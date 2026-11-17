# Orb Cut Lite

A collaborative, agent-driven web video editor at Exowatt: the Orb Studio edit bay in the
browser, on one live timeline that many people (and an agent) edit at the same time, frame by
frame. `https://orb-cut-lite.apps.exowatt.com` (Exowatt SSO).

- **Edit bay**: media bin, viewer, frame-accurate multi-track timeline, story lanes (scenes,
  chapters, markers), inspector, command palette, J/K/L, one-frame nudges, undo. Vendored from
  Orb Studio (`web/cut/`, see `web/cut/VENDORED.md`).
- **Live**: every cut is a Yjs document served by Hocuspocus at `/collab`; edits land at
  everyone's within a fraction of a second, with who did what, and their playheads.
- **Agent, media, export, MCP**: wave 2 (see `CONTRACTS.md`).

## Quick start (local)

Needs Node >= 22.12 and native PostgreSQL (never Docker).

```bash
npm install
createdb -h 127.0.0.1 -p 5433 ocl_dev
export DATABASE_URL=postgresql://$USER@127.0.0.1:5433/ocl_dev
npm run dev            # server on :8000 (tsx watch) + Vite on :5173 (proxies /api, /collab, /mcp)
open "http://127.0.0.1:5173/?as=alice@exowatt.com"
```

Locally (`NODE_ENV != production`) `?as=<email>` / `x-dev-user` act as anyone, so two tabs can
be two people. Without S3 settings, media is stored under `STORAGE_DIR` (default `./storage`).

Production-like run: `npm run build && PORT=8000 npm start` (migrations run on start).

## Scripts

| Script | What |
| --- | --- |
| `npm run dev` | server (tsx watch) + Vite dev server |
| `npm run build` | `vite build` (web/ -> dist/web) + esbuild bundle (server -> dist/server) |
| `npm start` | `node dist/server/index.js` |
| `npm run migrate` | `node dist/server/migrate.js` (`migrate:dev` runs the TS directly) |
| `npm run typecheck` | `tsc --noEmit` (server, shared, tests) + `svelte-check` (web) |
| `npm run lint` | ESLint (typescript-eslint + eslint-plugin-svelte) |
| `npm test` | vitest (DB tests skip without `DATABASE_URL`) |
| `npm run test:renderer` | the Python renderer's unittests |

## Layout

```
shared/model/      orb-cut/1 timeline model (vendored, pure TS)
shared/ydoc.ts     CutDoc <-> Y.Doc (deterministic read, minimal writes, repair)
shared/protocol/   the HTTP + live API contract (types for server and web)
server/            Hono + Hocuspocus on one port; routes/, collab.ts, auth.ts, storage.ts …
migrations/        plain SQL, applied in order
web/               Svelte 5 SPA; web/cut/ = the vendored bay; web/lib/session.svelte.ts = live session
renderer/          vendored Python renderer (ffmpeg)
tests/             vitest: model/, shared/, server/, web/
```

CI/CD runs on Roadrunner (`.woodpecker/`); there are no GitHub Actions.
