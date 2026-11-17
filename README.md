# Orb Cut Lite

A collaborative web video editor at Exowatt: several people and an AI agent edit the same cut
live, frame by frame. It is the Orb Studio Cut edit bay (media bin, viewer, frame-accurate
multi-track timeline, story lanes, inspector) on a shared Yjs timeline served by Hocuspocus, with
no simulation behind it.

- App: <https://orb-cut-lite.apps.exowatt.com> (Exowatt SSO)
- Docs: <https://orb-cut-lite.docs.exowatt.com> (built from `docs/`)
- MCP: `https://orb-cut-lite.apps.exowatt.com/mcp` (personal `ocl_` keys at `/settings/keys`)

## Architecture

One Node process on one port serves everything: a Hono app for `/api/*`, `/mcp` and the Svelte
SPA, and a Hocuspocus WebSocket server at `/collab`. Each cut is one Y.Doc (`cut:<uuid>`) holding
the `orb-cut/1` timeline field by field plus the activity log, the agent chat, live job status and
the cut's name; browsers edit it through the vendored bay's edit model, the server writes to it
through `withCutDoc`, and it is persisted to Postgres (`ydocs`) with versions in `cut_versions`.
Media and renders live in S3 (MinIO on the platform) or on disk locally; ffmpeg and the vendored
Python renderer make proxies, posters, peaks, frames and MP4 exports, one job at a time. The
agent is a server-side participant that talks to Claude through the Exowatt LLM gateway and edits
with the same model functions as the bay. `CONTRACTS.md` has the details.

| Path | What |
| --- | --- |
| `shared/model/` | the `orb-cut/1` timeline model: types, validate, edits, ops, merge (vendored from orb, pure TS) |
| `shared/ydoc.ts` | CutDoc <-> Y.Doc: deterministic read, minimal per-field writes, repair, log, chat, jobs |
| `shared/protocol/` | the API and live-document contract, shared by server and web |
| `server/index.ts`, `app.ts` | the process, the Hono app, the `/collab` upgrade, graceful shutdown |
| `server/collab.ts` | Hocuspocus: auth, live access changes, limits, validation and repair, persistence, versions, server presence |
| `server/routes/` | cuts, media, renders, agent, keys |
| `server/media/`, `server/render/` | upload, processing queue, caches, thumbs, peaks; render queue, frames, the renderer CLI |
| `server/agent/` | the agent: run queue and loop, tools, edit operations, revert |
| `server/mcp.ts` | the MCP server (`cut_list` … `cut_ask_agent`) |
| `server/auth.ts`, `access.ts` | SSO, personal keys, dev identities; cut roles |
| `server/storage.ts`, `db.ts`, `migrate.ts`, `config.ts`, `workdir.ts`, `services.ts` | S3 or filesystem storage, Postgres, migrations, env, `WORK_DIR` layout, cross-module services |
| `migrations/` | plain SQL, applied in order |
| `web/` | Svelte 5 SPA: routes (Home, Editor, Watch, Keys), `editor/` (bar, Agent, Versions, Share, Export), `lib/session.svelte.ts` (the live session) |
| `web/cut/` | the vendored Orb Studio edit bay and preview |
| `renderer/` | the vendored Python renderer and its CLI (`python -m cutrender`) |
| `tests/` | vitest: `model/`, `shared/`, `server/`, `web/` |
| `docs/`, `mkdocs.yml` | the docs site (exowatt-mkdocs) |

## Local development

Needs Node >= 22.12, native PostgreSQL, ffmpeg, and Python >= 3.11 for the renderer (Pillow
optional, for titles). Never Docker, for anything.

```bash
npm install
createdb -h 127.0.0.1 -p 5433 ocl_dev
export DATABASE_URL=postgresql://$USER@127.0.0.1:5433/ocl_dev
export PYTHON=$(uv python find 3.11)   # if python3 is older than 3.11 (the server reads OCL_PYTHON, else PYTHON)
npm run dev        # server on :8000 (tsx watch) + Vite on :5173, proxying /api, /collab, /mcp, /preview
open "http://127.0.0.1:5173/?as=alice@exowatt.com"
```

With `NODE_ENV=development` (`npm run dev` and `ocl serve` set it; vitest runs with `test`)
`?as=<email>` in the page URL, or an `x-dev-user` header, acts as anyone, so two tabs can be two
people (`?as=bob@exowatt.com`). `DEV_USER_EMAIL` sets the default identity. With `NODE_ENV` unset
or anything else the dev identities are off. Browser writes must come from the app's own origin
(the Vite dev server's loopback origin is accepted in development), JSON bodies need
`content-type: application/json`; see the Operations page's security rules. Without `S3_*` variables, files go under `STORAGE_DIR` (default
`./storage`); job scratch and caches under `WORK_DIR` (default `$TMPDIR/orb-cut-lite` outside
production). Without `ANTHROPIC_BASE_URL` /
`ANTHROPIC_API_KEY` (or `LLM_GATEWAY_URL` / `LLM_API_KEY`) the agent fails with a gateway error.
Every variable is listed in `CONTRACTS.md` and the docs' Operations page.

In the editor page, `window.ocl.session` is the live session and `window.__orbCutBay` the bay
controller. Browser checks go through the headless second Copper instance only
(`SEARCH_PROBE=headless SEARCH_MCP_PORT=4193 copper open|shot|eval|tabs`); there are no
Playwright suites.

Production-like run: `npm run build && PORT=8000 npm start` (migrations run on start; add
`NODE_ENV=development` to keep the dev identities).

## Scripts and tests

| Script | What |
| --- | --- |
| `npm run dev` | server (tsx watch) + Vite dev server |
| `npm run build` | `vite build` (web -> `dist/web`) + esbuild bundle (server -> `dist/server`) |
| `npm start` | `node dist/server/index.js` |
| `npm run migrate` | `node dist/server/migrate.js` (`migrate:dev` runs the TypeScript directly) |
| `npm run typecheck` | `tsc --noEmit` + `svelte-check` |
| `npm run lint` | ESLint |
| `npm test` | vitest |
| `npm run test:pooled` | vitest through a throwaway transaction-mode PgBouncer in front of `DATABASE_URL` (`scripts/with-pgbouncer.mjs`; `brew install pgbouncer`), like the platform's database; CI runs this |
| `npm run test:renderer` | the renderer's unittests (`scripts/test-renderer.sh`: `$PYTHON`, else python3.14 … 3.11 on `PATH`; skips locally, fails in CI when none is >= 3.11) |

```bash
npm run typecheck && npm run lint && npm test && npm run build
DATABASE_URL=postgresql://$USER@127.0.0.1:5433/ocl_test npm test   # include the DB tests
PYTHON=$(uv python find 3.11) npm run test:renderer
```

DB tests skip without `DATABASE_URL`; use a database of your own per branch or worker
(`createdb -h 127.0.0.1 -p 5433 ocl_<name>`). Media and render tests need ffmpeg.

## CI/CD

This repo builds and deploys on **Roadrunner** (Exowatt's Woodpecker + Dagger CI, `.woodpecker/`).
Check builds with `gh rr status`, `gh rr watch`, `gh rr logs`, `gh rr rerun` (install:
`gh extension install Exowatt-Labs/gh-roadrunner && gh alias set rr roadrunner --clobber`) —
`gh run` only sees GitHub Actions. Console: https://cicd.apps.exowatt.com.

There are no GitHub Actions workflows in this repo; do not add any.

- `.woodpecker/ci.yaml`: lint, typecheck, test, test:renderer and build (Node 22, ffmpeg,
  python3-pil, a Postgres test database) on every pull request and push to `main`.
- `.woodpecker/security.yaml`: gitleaks and an osv-scanner dependency audit.
- `.woodpecker/deploy.yaml`: a push to `main` that passes CI deploys the app
  (`app-manifest.yml`, provisioning API) and, when `docs/` or `mkdocs.yml` changed, publishes
  <https://orb-cut-lite.docs.exowatt.com>.
- `.woodpecker/setup.yaml`: a manual pipeline on `main` with the variable `APP_SETUP=1` re-runs
  the platform setup (for manifest changes a push deploy does not apply, such as `auth:`).

## Vendored code

Copied from `Exowatt-ExoDyne/orb` at `e9a73570b4c3`:

- `shared/model/`, `web/cut/` (the bay, preview, platform shim) and their ported tests:
  `web/cut/VENDORED.md` lists the file map and every local change.
- `renderer/cutrender/` (`render.py`, `doc.py`, `titles.py`, `probe.py` plus new `frame.py`,
  `proxy.py`, `__main__.py`): `renderer/VENDORED.md`, with upstream sha256s.

To re-sync: extract the new upstream (`cd ~/exowatt/orb && git archive <sha> app/src app/tests
orb/cut | tar -x -C /tmp/orbsrc`), copy the files over, re-apply the local changes listed in the
two VENDORED.md files, update the pinned sha there, and run the full test suite including
`npm run test:renderer`.
