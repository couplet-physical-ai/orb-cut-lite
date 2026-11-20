# Orb Cut Lite — notes for agents

Read `CONTRACTS.md` first (ownership, the API/Y.Doc contracts, server helpers), then
`web/cut/VENDORED.md` before touching the vendored bay.

## Hard rules

- No Docker, ever. PostgreSQL is native only (local: `127.0.0.1:5433`, role `felipearce`,
  one database per worker/branch: `createdb -h 127.0.0.1 -p 5433 ocl_<name>`).
- The platform's `DATABASE_URL` is a shared TRANSACTION-MODE PgBouncer. Never session-level SET
  through it: session GUCs stay on the pooled server connection and the next app inherits them.
  Use `BEGIN` + `SET LOCAL ...` inside an explicit transaction (`tx()`), or nothing. No startup
  parameters on the pool, no session advisory locks (use `pg_advisory_xact_lock` in a
  transaction), no LISTEN/NOTIFY, named prepared statements or temp tables. Never `DISCARD ALL`,
  never restart shared DB infra. `tests/server/pooler-safety.test.ts` enforces this.
- CI/CD is Roadrunner (`.woodpecker/`). Never add GitHub Actions workflows.
- No end-to-end/Playwright suites. Browser checks go through the headless second Copper
  instance only (`SEARCH_PROBE=headless SEARCH_MCP_PORT=4193 copper open|shot|eval|tabs`).
- No orange accent borders, bars or stripes in any UI (orange is the logo's).
- Stream media; never buffer whole files (the container has 2 GB of RAM).

## Conventions

- TypeScript strict, ESM, `moduleResolution: bundler` (extensionless relative imports).
- `shared/` is imported by both server and web: no DOM, no Node APIs there.
- Timeline writes go through `shared/ydoc.ts` (`commitCutDoc` / `applyCutDocToY`) on the client
  and `withCutDoc` / `writeCutDoc` (`server/collab.ts`) on the server; never touch `ydocs` rows.
- Edits are built with the model (`shared/model/edits.ts`: `moveClips`, `trimClip`, `addClips`,
  `setClips`, …) and validated with `validateDoc`; frames are integers at `doc.fps`.
- Errors are `{detail, code?}` JSON via `apiError()`; unimplemented contract endpoints stay 501.
- New tables: your own `migrations/NNNN_*.sql`; never edit another file.

## Commands

```bash
npm run typecheck && npm run lint && npm test && npm run build
DATABASE_URL=postgresql://felipearce@127.0.0.1:5433/ocl_<name> npm test   # include DB tests
```

CLI and releases: `cli/**` is the `ocl` command line (`npm run ocl -- --help`, tests in
`tests/cli`, its own `cli/tsconfig.json`; see `cli/README.md`). `scripts/release.sh` builds the
release tarball (`packaging/`, `packaging/README.md`) and `.woodpecker/release.yaml` publishes a
pushed `vX.Y.Z` tag (GitHub release, release feed, Homebrew formula in Exowatt-PhysicalAI/homebrew-orb).

Dev identities: `?as=alice@exowatt.com` in the page URL (or `x-dev-user` header) only when
`NODE_ENV` is `development` or `test` (unset = off). Scripted writes need `content-type:
application/json` and no foreign `Origin` (403 `cross_site`). In the editor page, `window.ocl.session` is the live session and
`window.__orbCutBay` the bay controller.
