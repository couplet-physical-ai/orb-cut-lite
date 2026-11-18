-- 0009_desktop_codes: the browser sign-in of Orb Cut Lite for Mac (server/routes/desktop.ts,
-- shared/protocol/desktop.ts). A signed-in person confirms the connection in the browser and gets a
-- one-time code bound to them, the app's state, its PKCE challenge and the Mac's name; the app
-- exchanges the code (with its verifier) for a personal key. Applied by server/migrate.ts inside
-- its one transaction (pooler-safe: plain DDL). Never edit after it ships: add 000N_*.sql.

-- One row per code (`POST /api/desktop/codes`). Only sha256(code) is stored; a code works once
-- (`used_at`) and only until `expires_at` (120 s). Rows whose expiry is a day old are deleted when
-- the next code is made. Like api_keys, owner_email is not a foreign key.
create table if not exists desktop_codes (
  id          uuid primary key default gen_random_uuid(),
  -- hex sha256 of the code
  code_hash   text not null unique,
  owner_email text not null,
  -- the app's per-attempt CSRF value (echoed in the redirect, checked again at the exchange)
  state       text not null,
  -- PKCE S256: base64url(sha256(verifier)), no padding
  challenge   text not null,
  -- the Mac's name; the key is named "Orb Cut Lite for Mac (<device>)"
  device      text not null,
  -- the app's loopback port the browser was sent back to
  port        integer not null check (port between 1024 and 65535),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

-- the per-person rate limit (codes made in the last 10 minutes)
create index if not exists desktop_codes_owner_created on desktop_codes (owner_email, created_at desc);
-- the cleanup of long-expired rows
create index if not exists desktop_codes_expires on desktop_codes (expires_at);
