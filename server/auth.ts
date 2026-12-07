/**
 * Who is calling. Mirrors blog-studio's src/auth/exowatt-sso.ts (the platform reference):
 *
 * - Platform SSO: oauth2-proxy at the edge forwards `Authorization: Bearer <Google ID token>` and
 *   `X-Auth-Request-Email`. The token is verified with jose against Google's JWKS; the audience is
 *   EXOWATT_AUTH_AUDIENCE split on ',' (never the raw string); the email must be verified, match
 *   the edge header when present, and be in an allowed domain (EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS,
 *   default exowatt.com). A Bearer request is strict: a bad token never falls back to headers.
 * - Personal API keys: `Authorization: Bearer ocl_…` resolve through `setApiKeyResolver` (the
 *   agent-mcp module installs the real resolver; until then keys authenticate nobody).
 * - `EXOWATT_AUTH_TRUST_HEADERS_WITHOUT_JWT=true` (or `1`, `yes`): trust `X-Auth-Request-Email`
 *   alone (only behind an edge that strips client copies of it).
 * - Local dev (NODE_ENV exactly `development` or `test`; unset fails closed): `?as=<email>` or
 *   `x-dev-user: <email>` act as anyone (one machine simulates several people), else DEV_USER_EMAIL.
 * - A rejected Bearer is logged at most once a minute per reason, with the count since.
 *
 * The same resolution runs for HTTP requests and for WebSocket upgrades (/collab).
 */
import { createHash } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import type { Context, MiddlewareHandler } from "hono";
import { looksLikeApiKey } from "../shared/protocol/keys";
import { nameFromEmail } from "../shared/protocol/common";
import { config } from "./config";
import { dbConfigured, query } from "./db";
import { apiError } from "./http";
import { enrichCaller, nameSourceOf, pictureSourceOf, type NameSource, type PictureSource } from "./people";

export interface Caller {
  email: string;
  name: string;
  picture: string | null;
  /** how the request was authenticated */
  auth: "sso" | "key" | "dev";
  /** personal key id when `auth === "key"` */
  keyId?: string | null;
  /** that key's name ("phi on my laptop"): labels the person's agent in a cut's presence */
  keyName?: string | null;
  /**
   * where `name` came from: a verified token claim (never replaced), Bingo (server/people.ts), or
   * the email address (a placeholder). Inferred when absent (`nameSourceOf`).
   */
  nameSource?: NameSource;
  /** where `picture` came from (null / absent: no picture, or inferred) */
  pictureSource?: PictureSource | null;
}

/** an opaque, stable tag of a personal key (never the key id itself): its agent's `agent.key` in awareness and `agent_key` in the activity log */
export function keyTag(keyId: string): string {
  return createHash("sha256").update(`ocl-agent:${keyId}`).digest("hex").slice(0, 12);
}

/** the caller's key tag when it calls with a personal key (its agent's identity in a cut), else null */
export function agentKeyOf(caller: Pick<Caller, "auth" | "keyId">): string | null {
  return caller.auth === "key" && caller.keyId ? keyTag(caller.keyId) : null;
}

export type HeaderSource = Pick<Headers, "get">;

type GoogleClaims = JWTPayload & { email?: unknown; email_verified?: unknown; name?: unknown; picture?: unknown };

const GOOGLE_JWKS_URL = new URL("https://www.googleapis.com/oauth2/v3/certs");
let googleJwks: JWTVerifyGetKey = createRemoteJWKSet(GOOGLE_JWKS_URL);
let audienceWarned = false;

/** tests: replace the JWKS resolver (null restores Google's) */
export function setJwksForTests(resolver?: JWTVerifyGetKey | null): void {
  googleJwks = resolver ?? createRemoteJWKSet(GOOGLE_JWKS_URL);
}

/** "a, b,,a" -> ["a", "b"] */
export function parseAudiences(value?: string): string[] {
  if (!value) return [];
  return [
    ...new Set(
      value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

/** exactly one '@' and the domain is one of `domains` (case-insensitive) */
export function emailAllowed(email: string, domains: readonly string[] = config.auth.allowedDomains): boolean {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at <= 0 || e.indexOf("@") !== at) return false;
  const domain = e.slice(at + 1);
  return domains.some((d) => d.trim().toLowerCase() === domain);
}

const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** identity from verified claims, cross-checked with the edge's email header when present */
export function pickIdentity(claims: unknown, headerEmail?: string | null): Omit<Caller, "auth"> | null {
  if (!claims || typeof claims !== "object") return null;
  const c = claims as GoogleClaims;
  const email = optStr(c.email)?.toLowerCase();
  if (!email || c.email_verified === false) return null;
  if (headerEmail !== undefined && headerEmail !== null && optStr(headerEmail)?.toLowerCase() !== email) return null;
  const name = optStr(c.name);
  const picture = optStr(c.picture);
  return { email, name: name ?? nameFromEmail(email), picture: picture ?? null, nameSource: name ? "claim" : "email", pictureSource: picture ? "claim" : null };
}

function bearer(headers: HeaderSource): { present: boolean; token: string | null } {
  const h = headers.get("authorization")?.trim() ?? "";
  if (!/^Bearer(?:\s|$)/i.test(h)) return { present: false, token: null };
  const token = h.replace(/^Bearer\s*/i, "").trim();
  return { present: true, token: token || null };
}

async function verifyGoogleToken(token: string, headers: HeaderSource): Promise<Omit<Caller, "auth"> | null> {
  const audiences = config.auth.audiences;
  if (!audiences.length) {
    if (!audienceWarned) {
      audienceWarned = true;
      console.warn("[auth] EXOWATT_AUTH_AUDIENCE is unset; refusing Bearer authentication");
    }
    return null;
  }
  const { payload } = await jwtVerify<GoogleClaims>(token, googleJwks, {
    algorithms: ["RS256"],
    audience: audiences,
    issuer: ["https://accounts.google.com", "accounts.google.com"],
  });
  return pickIdentity(payload, headers.get("x-auth-request-email"));
}

// ---------------------------------------------------------------- personal keys (agent-mcp fills this)

export type ApiKeyResolver = (token: string) => Promise<Caller | null>;
let apiKeyResolver: ApiKeyResolver = async () => null;

/** install the `ocl_…` key resolver (server/routes/keys.ts or server/agent/** calls this at registration) */
export function setApiKeyResolver(fn: ApiKeyResolver): void {
  apiKeyResolver = fn;
}

// ---------------------------------------------------------------- resolution

/** `[auth] rejected:` lines: one per reason per `REJECT_LOG_MS`, with how many were folded into it */
const REJECT_LOG_MS = 60_000;
const rejectLog = new Map<string, { at: number; folded: number }>();

/** log a rejected credential, rate-limited per reason (exported for tests) */
export function logRejected(reason: string, now = Date.now(), log: (msg: string) => void = (m) => console.warn(m)): boolean {
  const key = reason.slice(0, 200);
  const seen = rejectLog.get(key);
  if (seen && now - seen.at < REJECT_LOG_MS) {
    seen.folded += 1;
    return false;
  }
  if (!seen && rejectLog.size >= 200) rejectLog.clear(); // many distinct reasons: start over rather than grow
  const more = seen?.folded ? ` (+${seen.folded} more in the last ${Math.round((now - seen.at) / 1000)} s)` : "";
  rejectLog.set(key, { at: now, folded: 0 });
  log(`[auth] rejected: ${key}${more}`);
  return true;
}

function devIdentity(email: string): Caller | null {
  const e = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(e)) return null;
  return { email: e, name: nameFromEmail(e), picture: null, auth: "dev", nameSource: "email", pictureSource: null };
}

/**
 * The caller of a request (HTTP or WebSocket upgrade), or null when unauthenticated, with Bingo's
 * name and photo where the credential carried none (server/people.ts; fails open, capped wait).
 * `url` carries the dev `?as=` override.
 */
export async function resolveCaller(headers: HeaderSource, url: URL | null): Promise<Caller | null> {
  const caller = await authenticate(headers, url);
  return caller ? enrichCaller(caller) : null;
}

async function authenticate(headers: HeaderSource, url: URL | null): Promise<Caller | null> {
  try {
    if (config.devAuth) {
      const as = url?.searchParams.get("as") || headers.get("x-dev-user");
      if (as) return devIdentity(as);
    }
    const b = bearer(headers);
    if (b.present && b.token && looksLikeApiKey(b.token)) return await apiKeyResolver(b.token);
    if (b.present) {
      const id = b.token ? await verifyGoogleToken(b.token, headers) : null;
      return id && emailAllowed(id.email) ? { ...id, auth: "sso" } : null;
    }
    if (config.auth.trustHeadersWithoutJwt) {
      const email = optStr(headers.get("x-auth-request-email"))?.toLowerCase();
      if (email && emailAllowed(email)) return { email, name: nameFromEmail(email), picture: null, auth: "sso", nameSource: "email", pictureSource: null };
      return null;
    }
    if (config.devAuth && config.auth.devUserEmail) return devIdentity(config.auth.devUserEmail);
    return null;
  } catch (err) {
    logRejected((err as Error).message || String(err));
    return null;
  }
}

// ---------------------------------------------------------------- users table

const TOUCH_EVERY_MS = 5 * 60 * 1000;
const touched = new Map<string, { at: number; sig: string }>();

/**
 * upsert the caller into `users` (profile + last_seen_at): at most every 5 min per person, or at
 * once when their name / picture changed (a Bingo answer arrived, a rename). A name or picture
 * from a verified claim always wins; Bingo's replaces anything but a claim (a legacy row's
 * non-email-derived name counts as one); an email-derived name never replaces a stored one.
 */
export async function touchUser(caller: Caller): Promise<void> {
  if (!dbConfigured()) return;
  const now = Date.now();
  const nameSource = nameSourceOf(caller);
  const pictureSource = caller.picture ? pictureSourceOf(caller) : null;
  const sig = `${caller.name}\n${caller.picture ?? ""}\n${nameSource}\n${pictureSource ?? ""}`;
  const last = touched.get(caller.email);
  if (last && last.sig === sig && now - last.at < TOUCH_EVERY_MS) return;
  touched.set(caller.email, { at: now, sig });
  try {
    await query(
      `insert into users (email, name, picture, name_source, picture_source, last_seen_at) values ($1, $2, $3, $4, $5, now())
       on conflict (email) do update set
         name = case when ${NAME_WINS} then excluded.name else users.name end,
         name_source = case when ${NAME_WINS} then excluded.name_source else users.name_source end,
         picture = case when ${PICTURE_WINS} then excluded.picture else users.picture end,
         picture_source = case when ${PICTURE_WINS} then excluded.picture_source else users.picture_source end,
         last_seen_at = now()`,
      [caller.email, caller.name, caller.picture, nameSource, pictureSource, nameFromEmail(caller.email)],
    );
  } catch (err) {
    touched.delete(caller.email);
    console.warn("[auth] could not record user:", (err as Error).message);
  }
}

/** the incoming name replaces the stored one: a claim, or Bingo over anything but a claim */
const NAME_WINS = `excluded.name <> '' and (excluded.name_source = 'claim' or (excluded.name_source = 'bingo'
  and not coalesce(users.name_source = 'claim', users.name <> '' and users.name <> $6)))`;
/** the incoming picture replaces the stored one: a claim's, or Bingo's over anything but a claim's */
const PICTURE_WINS = `excluded.picture is not null and (excluded.picture_source = 'claim' or (excluded.picture_source = 'bingo'
  and not coalesce(users.picture_source = 'claim', users.picture is not null)))`;

/** ensure a users row exists (no throttling): creators and members must resolve to a person */
export async function ensureUser(caller: Caller): Promise<void> {
  await query(`insert into users (email, name, picture, name_source, picture_source) values ($1, $2, $3, $4, $5) on conflict (email) do nothing`, [
    caller.email,
    caller.name,
    caller.picture,
    nameSourceOf(caller),
    caller.picture ? pictureSourceOf(caller) : null,
  ]);
}

// ---------------------------------------------------------------- Hono glue

export type AppEnv = { Variables: { caller: Caller | null } };

/**
 * In-process calls from the capability layer (server/capabilities/context.ts `rest()`): a one-use
 * random token in `x-ocl-internal-caller` -> the caller that layer already resolved. Entries live
 * only while that one call runs, in this process's memory; an unknown or missing token is ignored
 * (the request is resolved from its credentials as usual).
 */
const internalCallers = new Map<string, Caller>();
export const INTERNAL_CALLER_HEADER = "x-ocl-internal-caller";

/** register `token` for one in-process call; the returned function forgets it */
export function registerInternalCaller(token: string, caller: Caller): () => void {
  internalCallers.set(token, caller);
  return () => {
    internalCallers.delete(token);
  };
}

function internalCaller(headers: HeaderSource): Caller | null {
  const token = headers.get(INTERNAL_CALLER_HEADER);
  if (!token || token.length < 24 || token.length > 64) return null;
  return internalCallers.get(token) ?? null;
}

/** sets `c.var.caller` (null when unauthenticated); never rejects by itself */
export const authMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const inner = internalCaller(c.req.raw.headers);
  if (inner) {
    c.set("caller", inner);
    await next();
    return;
  }
  const caller = await resolveCaller(c.req.raw.headers, new URL(c.req.url));
  c.set("caller", caller);
  if (caller) void touchUser(caller);
  await next();
};

/** the caller, or a 401 */
export function requireCaller(c: Context<AppEnv>): Caller {
  const caller = c.get("caller");
  if (!caller) throw apiError(401, "Sign in to use Orb Cut Lite.", { code: "unauthenticated" });
  return caller;
}
