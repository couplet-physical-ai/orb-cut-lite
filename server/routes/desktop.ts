/**
 * Orb Cut Lite for Mac: the browser sign-in that gives one Mac a personal key (contract:
 * shared/protocol/desktop.ts; desktop/CONTRACT.md "Server API additions"). PKCE-style: the key
 * never appears in a URL, and the code in the redirect is useless without the app's verifier.
 *
 * - `POST /api/desktop/codes` (an SSO or dev caller; a key caller 403 `key_cannot_manage_keys`):
 *   the person confirmed "Connect Orb Cut Lite for Mac" in the browser. Makes a one-time code
 *   (32 random bytes, base64url; only its sha256 is stored) bound to them, the app's `state`, its
 *   PKCE `challenge`, the Mac's name and the loopback port; valid `DESKTOP_CODE_TTL_S` (120 s).
 *   Answers the redirect back to the app, ALWAYS `http://127.0.0.1:<port>/auth/callback?code&state`
 *   (never a host the caller chose). At most `DESKTOP_CODES_PER_WINDOW` (10) codes per person per
 *   10 minutes (429 `too_many_codes`, Retry-After), counted in the database under a per-person
 *   transaction lock. Rows a day past their expiry are deleted when a code is made.
 * - `POST /api/desktop/exchange` (no session: app-manifest `allow_paths_unauthenticated`; the code
 *   is the credential): burns the code with one conditional UPDATE (unused and unexpired), then
 *   checks `state` and base64url(sha256(verifier)) == challenge in constant time. Every failure is
 *   the same 400 `invalid_code` (malformed, unknown, used, expired, wrong state or verifier, owner
 *   no longer in an allowed domain), so an answer tells nothing about the code. On success, in one
 *   transaction under the same per-person lock: revoke the person's active keys named like this
 *   Mac's (one key per Mac; their live sockets close after the commit, 4403), then `mintKey` (same
 *   rules as `POST /api/keys`: 409 `too_many_keys`) -> 201 `{secret, key, email, name}`, no-store.
 *   Rate limit in memory (per process): 20 attempts a minute per client address (first
 *   X-Forwarded-For hop, else X-Real-IP, else the socket's address) and 300 a minute for the whole
 *   server -> 429 `rate_limited` with Retry-After (`setExchangeLimitsForTests`). One log line per sign-in: the email and
 *   the key's prefix (never the code, the verifier or the secret).
 * - `DELETE /api/keys/self` (the app's sign-out) lives in server/routes/keys.ts.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { nameFromEmail } from "../../shared/protocol/common";
import {
  DESKTOP_CHALLENGE_RE,
  DESKTOP_CODE_RE,
  DESKTOP_CODE_TTL_S,
  DESKTOP_CODES_PER_WINDOW,
  DESKTOP_CODES_WINDOW_S,
  DESKTOP_DEVICE_BAD_CHARS,
  DESKTOP_DEVICE_MAX,
  DESKTOP_PORT_MAX,
  DESKTOP_PORT_MIN,
  DESKTOP_STATE_RE,
  DESKTOP_VERIFIER_RE,
  desktopKeyName,
  type CreateDesktopCodeResponse,
  type DesktopExchangeResponse,
} from "../../shared/protocol/desktop";
import { emailAllowed, ensureUser, logRejected, requireCaller, type AppEnv } from "../auth";
import { closeKeyConnections } from "../collab";
import { iso, maybeOne, one, query, tx } from "../db";
import { apiError, readJson } from "../http";
import { enrichPeople } from "../people";
import { mintKey } from "./keys";

/** endpoints of this module that are still 501 (none) */
export const DESKTOP_STUBS = [] as const;

/**
 * first key of the two-key `pg_advisory_xact_lock(space, hashtext(email))`: serializes one
 * person's code counting and Mac key swaps (a transaction lock: pooler-safe)
 */
const LOCK_SPACE = 0x0c1d35c;
const LOCK_SQL = `select pg_advisory_xact_lock(${LOCK_SPACE}, hashtext($1))`;

const INVALID_CODE = "This sign-in code is not valid any more. Start signing in again from Orb Cut Lite for Mac.";

function invalidCode(): Error {
  return apiError(400, INVALID_CODE, { code: "invalid_code" });
}

/** a 429 with Retry-After (seconds, at least 1) */
function tooMany(detail: string, code: string, retryAfterS: number): Error {
  const err = apiError(429, detail, { code });
  err.res?.headers.set("retry-after", String(Math.max(1, Math.ceil(retryAfterS))));
  return err;
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8");

/** equal strings, compared in constant time (hashed first, so lengths leak nothing either) */
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a).digest(), sha256(b).digest());
}

/** PKCE S256: base64url(sha256(verifier)), no padding */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** "45 s", "3 min" */
function waitText(s: number): string {
  return s < 90 ? `${Math.max(1, Math.ceil(s))} s` : `${Math.ceil(s / 60)} min`;
}

// ---------------------------------------------------------------- exchange rate limit (memory)

export interface ExchangeLimits {
  /** attempts per client address per window */
  perAddress: number;
  /** attempts per window for the whole server */
  global: number;
  windowMs: number;
  now: () => number;
}

const DEFAULT_LIMITS: ExchangeLimits = { perAddress: 20, global: 300, windowMs: 60_000, now: () => Date.now() };
let exchangeLimits: ExchangeLimits = { ...DEFAULT_LIMITS };

interface Bucket {
  start: number;
  n: number;
}
const byAddress = new Map<string, Bucket>();
let everyone: Bucket = { start: 0, n: 0 };

/** tests: other limits and/or a clock (null restores the defaults); forgets every count */
export function setExchangeLimitsForTests(patch: Partial<ExchangeLimits> | null): void {
  exchangeLimits = { ...DEFAULT_LIMITS, ...(patch ?? {}) };
  byAddress.clear();
  everyone = { start: 0, n: 0 };
}

/**
 * Count one exchange attempt from `address` (fixed windows of `windowMs`). Returns 0 when it may go
 * ahead, else the seconds until the next attempt would be allowed (refused attempts are not counted).
 */
export function takeExchangeAttempt(address: string): number {
  const { perAddress, global, windowMs, now: clock } = exchangeLimits;
  const now = clock();
  const current = (w: Bucket | undefined): Bucket => (w && now - w.start < windowMs ? w : { start: now, n: 0 });
  const wait = (w: Bucket) => Math.max(1, Math.ceil((w.start + windowMs - now) / 1000));
  const mine = current(byAddress.get(address));
  const all = current(everyone);
  if (mine.n >= perAddress) return wait(mine);
  if (all.n >= global) return wait(all);
  mine.n++;
  all.n++;
  everyone = all;
  if (!byAddress.has(address) && byAddress.size >= 4 * global) for (const [k, w] of byAddress) if (now - w.start >= windowMs) byAddress.delete(k);
  byAddress.set(address, mine);
  return 0;
}

/** the client's address: the first X-Forwarded-For hop (the edge's view), else X-Real-IP, else the socket's */
export function clientAddress(c: Context): string {
  const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded.slice(0, 100).toLowerCase();
  const real = c.req.header("x-real-ip")?.trim();
  if (real) return real.slice(0, 100).toLowerCase();
  // @hono/node-server passes the IncomingMessage as `env.incoming` (absent under app.request())
  const incoming = (c.env as unknown as { incoming?: IncomingMessage } | undefined)?.incoming;
  return incoming?.socket?.remoteAddress ?? "unknown";
}

// ---------------------------------------------------------------- routes

const deviceName = z
  .string()
  .trim()
  .min(1, "name the Mac (1 to 64 characters)")
  .max(DESKTOP_DEVICE_MAX, `use at most ${DESKTOP_DEVICE_MAX} characters`)
  .refine((s) => !DESKTOP_DEVICE_BAD_CHARS.test(s), "control characters are not allowed");

const CreateCode = z.strictObject({
  state: z.string().regex(DESKTOP_STATE_RE, "use 16 to 128 characters of A-Z, a-z, 0-9, _ and -"),
  challenge: z.string().regex(DESKTOP_CHALLENGE_RE, "must be base64url(sha256(verifier)) without padding (43 characters)"),
  port: z.number().int().min(DESKTOP_PORT_MIN).max(DESKTOP_PORT_MAX),
  device: deviceName,
});

const Exchange = z.strictObject({
  code: z.string().max(256),
  state: z.string().max(256),
  verifier: z.string().max(256),
});

interface CodeRow {
  id: string;
  code_hash: string;
  owner_email: string;
  state: string;
  challenge: string;
  device: string;
  port: number;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
}

export function registerDesktopRoutes(app: Hono<AppEnv>): void {
  app.post("/api/desktop/codes", async (c) => {
    const caller = requireCaller(c);
    if (caller.auth === "key")
      throw apiError(403, "A personal key can't connect Orb Cut Lite for Mac; sign in to Orb Cut Lite in the browser to connect it.", { code: "key_cannot_manage_keys" });
    const body = await readJson(c, CreateCode);
    const owner = caller.email.toLowerCase();
    // the exchange answers the person's stored name
    await ensureUser(caller);
    const code = randomBytes(32).toString("base64url");
    const row = await tx(async (client) => {
      await client.query(LOCK_SQL, [owner]);
      const recent = await one<{ n: number; wait_s: number | null }>(
        `select count(*)::int as n, extract(epoch from min(created_at) + make_interval(secs => $2) - now())::float8 as wait_s
           from desktop_codes where owner_email = $1 and created_at > now() - make_interval(secs => $2)`,
        [owner, DESKTOP_CODES_WINDOW_S],
        client,
      );
      if (recent.n >= DESKTOP_CODES_PER_WINDOW) {
        const wait = recent.wait_s ?? DESKTOP_CODES_WINDOW_S;
        throw tooMany(`You started connecting Orb Cut Lite for Mac ${DESKTOP_CODES_PER_WINDOW} times in the last ${DESKTOP_CODES_WINDOW_S / 60} minutes; try again in ${waitText(wait)}.`, "too_many_codes", wait);
      }
      return one<{ expires_at: Date }>(
        `insert into desktop_codes (code_hash, owner_email, state, challenge, device, port, expires_at)
         values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7)) returning expires_at`,
        [sha256(code).digest("hex"), owner, body.state, body.challenge, body.device, body.port, DESKTOP_CODE_TTL_S],
        client,
      );
    });
    // opportunistic cleanup: codes are dead 120 s after they are made; keep a day for diagnosis
    void query("delete from desktop_codes where expires_at < now() - interval '1 day'").catch((err: Error) => console.warn("[desktop] cleanup failed:", err.message));
    // always the loopback: a code must never travel to a host the request chose
    const redirect = new URL(`http://127.0.0.1:${body.port}/auth/callback`);
    redirect.searchParams.set("code", code);
    redirect.searchParams.set("state", body.state);
    const out: CreateDesktopCodeResponse = { code, redirect_url: redirect.toString(), expires_at: iso(row.expires_at)! };
    c.header("cache-control", "no-store");
    return c.json(out, 201);
  });

  app.post("/api/desktop/exchange", async (c) => {
    const wait = takeExchangeAttempt(clientAddress(c));
    if (wait) throw tooMany(`Too many sign-in attempts right now; try again in ${waitText(wait)}.`, "rate_limited", wait);
    const body = await readJson(c, Exchange);
    if (!DESKTOP_CODE_RE.test(body.code) || !DESKTOP_STATE_RE.test(body.state) || !DESKTOP_VERIFIER_RE.test(body.verifier)) throw invalidCode();
    // burn first: whatever follows, this code never works again
    const row = await maybeOne<CodeRow>("update desktop_codes set used_at = now() where code_hash = $1 and used_at is null and expires_at > now() returning *", [sha256(body.code).digest("hex")]);
    if (!row) throw invalidCode();
    const stateOk = sameSecret(body.state, row.state);
    const verifierOk = sameSecret(pkceChallenge(body.verifier), row.challenge);
    if (!stateOk || !verifierOk) throw invalidCode();
    const owner = row.owner_email.toLowerCase();
    if (!emailAllowed(owner)) {
      logRejected("desktop sign-in: the code's owner is outside the allowed domains");
      throw invalidCode();
    }
    const keyName = desktopKeyName(row.device);
    const { made, replaced } = await tx(async (client) => {
      await client.query(LOCK_SQL, [owner]);
      // one key per Mac: a new sign-in on it replaces the old key
      const old = await query<{ id: string }>("update api_keys set revoked_at = now() where owner_email = $1 and name = $2 and revoked_at is null returning id", [owner, keyName], client);
      return { made: await mintKey(owner, keyName, client), replaced: old.map((r) => r.id) };
    });
    for (const id of replaced) closeKeyConnections(id);
    const user = await maybeOne<{ name: string | null; picture: string | null }>("select name, picture from users where email = $1", [owner]);
    const [person] = await enrichPeople([{ email: owner, name: user?.name || nameFromEmail(owner), picture: user?.picture ?? null }]);
    console.log(`[desktop] ${owner} connected Orb Cut Lite for Mac: key ${made.key.prefix}…${replaced.length ? ` (replaced ${replaced.length})` : ""}`);
    const out: DesktopExchangeResponse = { secret: made.secret, key: made.key, email: owner, name: person.name };
    c.header("cache-control", "no-store");
    return c.json(out, 201);
  });
}
