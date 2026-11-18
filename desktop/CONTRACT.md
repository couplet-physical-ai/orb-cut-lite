# Orb Cut Lite for Mac: contracts (work in progress, folded into CONTRACTS.md at the end)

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
  minute per client address (first `x-forwarded-for` hop, else the socket address) and 300 a minute
  for the whole server -> 429 `rate_limited` with `Retry-After`.
- `DELETE /api/keys/self`: a key caller revokes the key it is calling with (and its sockets close,
  4403) -> 204. Any other caller -> 400 `not_a_key`. Nothing broader: a key still cannot list-revoke
  or mint keys. Registered before `DELETE /api/keys/:id`.
- Migration `0009_desktop_codes.sql`: table `desktop_codes (id uuid pk default gen_random_uuid(),
  code_hash text unique not null, owner_email text not null references users(email)?, state text,
  challenge text, device text, port int, created_at timestamptz default now(), expires_at
  timestamptz not null, used_at timestamptz)` + index on (owner_email, created_at). Expired rows
  older than a day are deleted opportunistically when a code is created.

## Loopback server (desktop/src, Rust) — what the web app can call in desktop mode

All requests must: come to Host exactly `127.0.0.1:<port>`; carry the per-launch session cookie
(`ocl_desktop_<port>`, HttpOnly, SameSite=Strict, Path=/; set by the webview's first URL
`/desktop/launch?t=<one-time token>`); have no `Origin` or exactly `http://127.0.0.1:<port>`;
have no `Sec-Fetch-Site` or `same-origin`/`none`. Otherwise 403/421 `{detail, code}` JSON. Only
`/desktop/launch` (one-time token) and `/auth/callback` (state-guarded, opened by the system
browser) work without the cookie.

- `GET /desktop.json` -> `{desktop: true, platform: "macos", app_version, server, account:
  {email, name, key_name} | null}` (only answered on the loopback; on the web this path is a 404,
  so the SPA fetches it only when `location.hostname` is `127.0.0.1`).
- `POST /desktop/signout` (JSON `{}`) -> `{ok: true, revoked: boolean}`: revokes the key on the
  server (`DELETE /api/keys/self`, best effort), deletes the local key file and this account's media
  cache; then the SPA does `location.replace("/desktop/signin")`.
- `POST /desktop/open` `{url}` -> 204: opens an `https:` URL (or the configured server's origin)
  in the default browser. Anything else 400.
- `POST /desktop/downloads` `{url, name}` -> 201 `{id}`: the loopback downloads a same-origin
  `url` (a path under `/api/renders/` or `/api/media/`) from the server into `~/Downloads/<name>`
  (sanitised, made unique: `name (2).mp4`).
- `GET /desktop/downloads/:id` -> `{id, name, file_name, state: "running" | "done" | "failed",
  received, total | null, error | null}`.
- `POST /desktop/downloads/:id/reveal` -> 204 (Finder selects the file).
- `GET /desktop/signin` (sign-in page, served when no key is stored; every SPA route redirects
  there while signed out; `/api/*` answers 401 `{code: "signed_out"}`).

Media byte routes (`/api/media/:id/content`, `/proxy`, `/peaks.bin`, `/api/renders/:id/content`)
are cached on disk under `~/Library/Caches/com.exowatt.orbcutlite/` per server + account; the
first view passes through while the file fills in the background; later reads serve Range from
disk after a cheap access re-check (`HEAD` upstream at most once a minute per file). Answers carry
`x-ocl-cache: hit | miss`.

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
