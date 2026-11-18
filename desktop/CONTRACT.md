# Orb Cut Lite for Mac: contracts

The `desktop/**` area (see CONTRACTS.md, Areas). User docs: `docs/desktop.md`.

The Mac app is a Tauri 2 shell (`desktop/`, Rust) whose webview loads the UNCHANGED web app from an
authenticating loopback server inside the app (`http://127.0.0.1:<random port>/`). The loopback
server serves the bundled `dist/web` and reverse-proxies `/api/*`, `/collab`, `/mcp`, `/transfer/*`
to the configured server (default `https://orb-cut-lite.apps.exowatt.com`), adding
`Authorization: Bearer ocl_…` (a personal key minted for this Mac through the browser sign-in).

## Edge finding (2026-11-18, live probe)

The platform edge (Caddy `@api_bearer`, `auth.api_auth: both`) passes `Authorization: Bearer` past
SSO only for `/api/*` (and `/mcp`). A WebSocket upgrade to `/collab` with a Bearer key is 302'd to
SSO; the same upgrade to `/api/collab` reaches the app. So the server ALSO serves the collab socket
at `/api/collab` (identical handler: same `crossSiteReason` check, same `resolveCaller`, SSO or
key). The web app keeps using `/collab`; the Mac app's loopback maps the webview's `/collab` upgrade
to upstream `/api/collab` (falling back to `/collab` for a server without it, e.g. a local one).

## Server API additions (shared/protocol/desktop.ts, ENDPOINTS, ApiEndpoints)

- `WS /api/collab`: alias of `WS /collab` (same document names, auth, limits, close codes).
- `POST /api/desktop/codes` (SSO or dev caller; a key caller -> 403 `key_cannot_manage_keys`).
  Body `{state, challenge, port, device}`:
  - `state`: 16-128 chars of `[A-Za-z0-9_-]` (the app's CSRF value, echoed back);
  - `challenge`: PKCE S256, base64url(sha256(verifier)) without padding, exactly 43 chars;
  - `port`: integer 1024-65535 (the app's loopback port);
  - `device`: 1-64 printable characters (the Mac's name; trimmed, control chars refused).
  -> 201 `{code, redirect_url, expires_at}`, `redirect_url` =
  `http://127.0.0.1:<port>/auth/callback?code=<code>&state=<state>` (always 127.0.0.1, never a
  caller-chosen host). The code: 32 random bytes, base64url (43 chars); stored as sha256 hex only;
  bound to the caller's email, state, challenge, device; single use; expires 120 s after creation.
  At most 10 codes per person per 10 minutes (429 `too_many_codes`, `Retry-After`).
- `POST /api/desktop/exchange` (NO session: listed in app-manifest `allow_paths_unauthenticated`;
  the code is the credential). Body `{code, state, verifier}` (`verifier`: 43-128 chars of
  `[A-Za-z0-9._~-]`). Burns the code atomically (`update … set used_at = now() where code_hash = $1
  and used_at is null and expires_at > now() returning *`), then checks state and
  `base64url(sha256(verifier)) == challenge` (constant time). Any failure: 400 `invalid_code`
  "This sign-in code is not valid any more. Start signing in again from Orb Cut Lite for Mac." (one
  answer for unknown / used / expired / wrong state / wrong verifier). Success: revokes the owner's
  active keys with the same name (one key per Mac; their live sockets close), then mints a personal
  key named `Orb Cut Lite for Mac (<device>)` (same rules as `POST /api/keys`: 25 active max ->
  409 `too_many_keys`; owner must still be in an allowed domain) -> 201
  `{secret, key: ApiKey, email, name}` with `cache-control: no-store`. Rate limit: 20 attempts a
  minute per client address (first `x-forwarded-for` hop, else `x-real-ip`, else the socket address;
  in memory) and 300 a minute
  for the whole server -> 429 `rate_limited` with `Retry-After`.
- `DELETE /api/keys/self`: a key caller revokes the key it is calling with (and its sockets close,
  4403) -> 204. Any other caller -> 400 `not_a_key`. Nothing broader: a key still cannot list-revoke
  or mint keys. Registered before `DELETE /api/keys/:id`.
- Migration `0009_desktop_codes.sql`: table `desktop_codes` (id, `code_hash` unique (sha256 hex),
  `owner_email` (not a foreign key, like `api_keys`), `state`, `challenge`, `device`, `port`
  (1024-65535), `created_at`, `expires_at`, `used_at`), indexes on (owner_email, created_at desc)
  and expires_at. Rows a day past expiry are deleted when the next code is made. The per-person
  limit is counted under `pg_advisory_xact_lock` in a transaction (pooler-safe).

## Loopback server (desktop/src/server, Rust): what it answers

Code: `server/mod.rs` (the guard, routing, `/desktop.json`, `/desktop/open`), `proxy.rs`,
`cache.rs`, `signin.rs`, `downloads.rs`, `pages.rs`, `static_files.rs`; tests in `tests.rs` (a fake
upstream) and each module's own.

The guard, for every request: Host must be exactly `127.0.0.1:<port>` (else 421 `bad_host`);
`/desktop/launch` and `/auth/callback` are the only paths without the session cookie
(`ocl_desktop_<port>`, 256 random bits, HttpOnly, SameSite=Strict, Path=/; the webview gets it from
its first URL `/desktop/launch?t=<one-time 256-bit token>`; a used or wrong token is 403); then an
`Origin` other than `http://127.0.0.1:<port>`, or a `Sec-Fetch-Site` other than
`same-origin`/`none`, is 403 `cross_site`; then no (or a wrong) cookie is 403 `no_session`.
Cookie and token compare in constant time. Answers carry `x-content-type-options: nosniff`,
`x-frame-options: DENY`, `referrer-policy: same-origin`.

- `GET /desktop.json` -> `DesktopInfo` (`{desktop: true, platform: "macos", app_version, server,
  account: {email, name, key_name} | null}`; never the key). On the web this path is a 404, so the
  SPA asks only when `location.hostname` is `127.0.0.1`.
- `GET /desktop/signin`: the sign-in page (every page route redirects here while signed out;
  proxied paths answer 401 `signed_out`). `POST /desktop/signin/start` (a fresh `state` and PKCE
  verifier; opens `<server>/desktop/connect?state&port&challenge&device` in the default browser) ->
  `{connect_url}`; `POST /desktop/signin/cancel`; `GET /desktop/signin/status` ->
  `{state: "signed_out" | "waiting" | "signed_in" | "error", error, server}`.
- `GET /auth/callback?code&state` (or `?error=cancelled&state`), opened by the system browser: the
  state must match the sign-in in progress (constant time, single use, 10 minutes); the code is
  exchanged at `POST <server>/api/desktop/exchange` with the verifier; the key goes to
  `credentials.json` (0600 in a 0700 folder); the page says "Signed in as <name>" (never the key).
- `POST /desktop/signout` (JSON `{}`) -> `{ok: true, revoked: boolean}`: `DELETE /api/keys/self`
  (best effort), deletes credentials.json and the account's media cache; the SPA then loads
  `/desktop/signin`. The app menu's Sign Out does the same. A key the server stops accepting (401 on
  `/api/*`, confirmed by `GET /api/me`) signs the app out by itself.
- `POST /desktop/open {url}` -> 204: `https:` anywhere, or `http:` on the configured server's origin,
  opens in the default browser; anything else 400.
- `POST /desktop/downloads {url, name}` -> 201 `{id}`: only same-origin paths under `/api/renders/`
  or `/api/media/`; streamed with the key into `~/Downloads/<name>` (sanitised, never overwrites:
  `name (2).mp4`). `GET /desktop/downloads/:id` -> `DesktopDownload`;
  `POST /desktop/downloads/:id/reveal` -> 204 (Finder selects the file; 409 until done).
- Proxied with the key: `/api/*`, `/collab` (WebSocket, tunnelled to upstream `/api/collab`, falling
  back to `/collab` on 404/502/503 or an SSO redirect), `/mcp`, `/transfer/*`. Request headers lose
  Host, Origin, Referer, Cookie, Authorization, `x-dev-user`, `x-auth-request-*`, `x-forwarded-*`,
  `x-real-ip`, `forwarded`, `sec-fetch-*`, `x-ocl-internal-caller` and hop-by-hop headers, and gain
  `Authorization: Bearer ocl_…`. Answers lose `set-cookie`, HSTS, `alt-svc`, `x-frame-options`; a
  redirect to the platform's SSO becomes 401 JSON; redirects to the server's own pages become
  relative. TLS: rustls with the bundled Mozilla roots (the macOS keychain is never read).
- Everything else is the bundled web app (`Contents/Resources/web`) with the server's history
  fallback; `/pwa/register.js` is empty (no service worker in the app).

Media cache (`cache.rs`): `GET /api/media/:id/{content,proxy,peaks.bin}` and
`GET /api/renders/:id/content` (uuid ids, no query string; the server marks all four immutable),
under `~/Library/Caches/com.exowatt.orbcutlite/media/` as `<sha256(server, email, path)>.bin` +
`.json` (headers) + `.part` while filling. A miss passes through (`x-ocl-cache: miss`) and starts a
background fill of the whole file (two at a time); a complete file serves Range from disk
(`x-ocl-cache: hit`) after an access re-check upstream (`Range: bytes=0-0`, at most once a minute
per file; 401/403/404 or another size/ETag evicts it; unreachable: served if checked in the last 10
minutes). LRU by last use (file mtime across launches), cap 5 GiB (`cache_max_gb`), files over half
the cap are not cached; sign out deletes the account's files.

Settings (`settings.rs`): `~/Library/Application Support/com.exowatt.orbcutlite/settings.json`
`{server?, cache_max_gb?}`; `OCL_DESKTOP_SERVER` overrides the server in any build. Debug builds only
(compiled out of release builds, `#[cfg(debug_assertions)]`): `OCL_DESKTOP_KEY_FILE` (a file with
an `ocl_` key, in memory, never revoked), `OCL_DESKTOP_DEV_USER` (`x-dev-user` for a local dev
server), `OCL_DESKTOP_WEB_DIR`, `OCL_DESKTOP_DOWNLOADS_DIR`, and `OCL_DESKTOP_DEBUG_DIR`, the test
harness (`server/debug.rs`): a one-time launch URL for a second test browser, `eval.js` run in the
main window, `POST /desktop/debug/report` -> `reports.jsonl`, and `opened-urls` instead of opening
the browser.

## Web additions

- Route `/desktop/connect?state=&port=&challenge=&device=` (SSO page in the browser): "Connect Orb
  Cut Lite for Mac on <device> as <name>?" -> Connect = `POST /api/desktop/codes` then
  `location.assign(redirect_url)`; Cancel = `location.assign("http://127.0.0.1:<port>/auth/callback?error=cancelled&state=<state>")`.
- `web/lib/desktop.svelte.ts`: desktop detection + the calls above.
- Desktop mode: Sign out in the header; Keys page explains keys are managed in the browser (button
  opens `<server>/settings/keys` via `/desktop/open`); export/watch Download buttons go through
  `/desktop/downloads` with progress and "Reveal in Finder".
- Web mode: a quiet "Get the Mac app" link (Keys page) to
  `https://orb-cut-lite.docs.exowatt.com/desktop/`.
