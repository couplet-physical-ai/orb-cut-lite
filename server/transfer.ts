/**
 * Signed transfer URLs (CONTRACT §6.1): an agent or `curl` moves bytes with no Authorization
 * header. A URL names ONE object and ONE method, expires within minutes, and never grants more
 * than its minter has: it is re-authorized on every request against the subject's CURRENT role.
 *
 * - Secret: 32 random bytes in `app_secrets` row `transfer` (migrations/0006), made on first use
 *   (`insert … on conflict (name) do nothing`), cached for a minute so a rotation (a new row with a
 *   new `kid`) reaches every process quickly; outstanding URLs then die. `OCL_TRANSFER_SECRET`
 *   (env, at least 32 characters) overrides it (kid 0).
 * - Token: `base64url(payload) "." base64url(HMAC-SHA256(secret, "ocl-transfer-v1." +
 *   base64url(payload)))`; payload `{v:1, k, m, o, id, part?, c, sub, ak?, exp, n?, ct?}` (at most
 *   512 bytes); compared with `timingSafeEqual`; the signature must be canonical base64url.
 * - Mint (`mintTransfer`, called by the capability handlers as the caller): the same checks as a
 *   use, so a URL can only be made for what the subject may do right now (editor for PUT, viewer
 *   for GET, the key not revoked, the object there and in the right state); TTL at most 3600 s
 *   (PUT) / 900 s (GET).
 * - Use (every request): signature, then expiry (403 `bad_signature` / `expired`); method and
 *   object kind match the path; the subject's current role on the cut (`cutAccess`: 404 when they
 *   cannot see it any more, 403 when their role is too low); `ak` (the key that minted it) not
 *   revoked; the object still there: PUT only while the media is `uploading` (one upload per URL),
 *   GET any number of times until `exp` (Range resumes).
 * - `PUT /transfer/upload/<token>`: content-type must equal `ct`, content-length is required and at
 *   most `n` (413); then the regular upload path (`receiveUpload`: slots / 429 busy, disk / 507,
 *   sha256 dedupe, processing). Answers `{media}`.
 * - `GET|HEAD /transfer/download/<token>/<name>`: `serveObject` (Range 206/416),
 *   `content-disposition: attachment` with the real name (`<name>` in the path is cosmetic),
 *   `cache-control: private, no-store`, `referrer-policy: no-referrer`, `content-security-policy:
 *   sandbox`.
 *
 * Mounted by server/app.ts outside /api (no session auth, no 9 MB body cap) and before the SPA
 * fallback; app-manifest.yml lets `/transfer/*` past the platform's edge. Logs name a token by
 * `tokenTag` only, never the token.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { MEDIA_LIMITS } from "../shared/capabilities/media";
import type { TransferOut } from "../shared/capabilities/outputs";
import type { Media } from "../shared/protocol/media";
import type { Role } from "../shared/protocol/cuts";
import type { z } from "zod";
import { atLeast, cutAccess } from "./access";
import { emailAllowed, type AppEnv } from "./auth";
import { config } from "./config";
import { dbConfigured, maybeOne, query } from "./db";
import { apiError, isUuid } from "./http";
import type { MediaRow } from "./media/rows";
import { receiveUpload } from "./media/upload";
import type { RenderRow } from "./render/rows";
import { serveObject } from "./storage";

export interface TransferClaims {
  /** the one method the URL allows */
  m: "PUT" | "GET";
  /** what it reaches */
  o: "media" | "render";
  /** the media or render id */
  id: string;
  /** media only: which file (default original; PUT is always the original) */
  part?: "original" | "proxy" | "poster";
  /** the cut the object belongs to */
  c: string;
  /** the person it acts as (the minter) */
  sub: string;
  /** the personal key the minter called with (the URL dies when it is revoked) */
  ak?: string | null;
  /** PUT: the most bytes the body may have (the declared size) */
  n?: number;
  /** PUT: the content-type the request must send */
  ct?: string;
}

export type VerifiedTransfer = TransferClaims & { v: 1; k: number; exp: number };

/** default (and longest) lifetimes in seconds */
export const TRANSFER_TTL: { readonly upload: number; readonly download: number } = { upload: MEDIA_LIMITS.uploadUrlSeconds, download: MEDIA_LIMITS.downloadUrlSeconds };

const DOMAIN = "ocl-transfer-v1.";
const MAX_PAYLOAD_BYTES = 512;
/** base64url of 512 bytes */
const MAX_PAYLOAD_B64 = Math.ceil((MAX_PAYLOAD_BYTES * 4) / 3);
const SIG_B64 = 43;
const B64URL = /^[A-Za-z0-9_-]+$/;
const SECRET_CACHE_MS = 60_000;
const MAX_CT = 200;

// ---------------------------------------------------------------- the secret

interface Secret {
  secret: Buffer;
  kid: number;
}

let testSecret: Secret | null = null;
let cached: (Secret & { at: number }) | null = null;
let loading: Promise<Secret> | null = null;
let shortEnvWarned = false;

/** tests: sign with `secret` (kid 1); null goes back to the env / database secret */
export function setTransferSecretForTests(secret: Buffer | null): void {
  testSecret = secret ? { secret: Buffer.from(secret), kid: 1 } : null;
  cached = null;
}

async function loadSecret(): Promise<Secret> {
  if (!dbConfigured()) throw apiError(503, "Signed transfer URLs need the database (or OCL_TRANSFER_SECRET) and neither is set up.", { code: "unavailable" });
  // first use anywhere: make one; every process then reads the same row
  await query("insert into app_secrets (name, kid, secret) values ('transfer', 1, $1) on conflict (name) do nothing", [randomBytes(32)]);
  const row = await maybeOne<{ kid: number; secret: Buffer }>("select kid, secret from app_secrets where name = 'transfer'");
  if (!row || !Buffer.isBuffer(row.secret) || row.secret.length < 32) throw apiError(503, "The transfer secret is missing or too short.", { code: "unavailable" });
  return { secret: row.secret, kid: Number(row.kid) };
}

async function currentSecret(): Promise<Secret> {
  if (testSecret) return testSecret;
  const env = process.env.OCL_TRANSFER_SECRET ?? "";
  if (env.length >= 32) return { secret: Buffer.from(env, "utf8"), kid: 0 };
  if (env && !shortEnvWarned) {
    shortEnvWarned = true;
    console.warn("[transfer] OCL_TRANSFER_SECRET is shorter than 32 characters: ignored (using the database secret)");
  }
  if (cached && Date.now() - cached.at < SECRET_CACHE_MS) return cached;
  loading ??= loadSecret()
    .then((s) => {
      cached = { ...s, at: Date.now() };
      return s;
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

// ---------------------------------------------------------------- tokens

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const sign = (secret: Buffer, payloadB64: string) => createHmac("sha256", secret).update(DOMAIN + payloadB64).digest();

/** a token as it may appear in a log: the first 12 hex digits of its sha256 */
export function tokenTag(token: string): string {
  return createHash("sha256").update(String(token)).digest("hex").slice(0, 12);
}

const badSignature = () => apiError(403, "This transfer URL is not valid (altered, or for another object or method). Ask for a new one and use it exactly as given.", { code: "bad_signature" });

/** the claims of a well-formed payload, or null */
function parseClaims(json: unknown): VerifiedTransfer | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const p = json as Record<string, unknown>;
  if (p.v !== 1 || !Number.isInteger(p.k) || !Number.isInteger(p.exp)) return null;
  if (p.m !== "PUT" && p.m !== "GET") return null;
  if (p.o !== "media" && p.o !== "render") return null;
  if (typeof p.id !== "string" || !isUuid(p.id) || typeof p.c !== "string" || !isUuid(p.c)) return null;
  if (typeof p.sub !== "string" || !p.sub.includes("@") || p.sub.length > 320) return null;
  if (p.part !== undefined && p.part !== "original" && p.part !== "proxy" && p.part !== "poster") return null;
  if (p.ak !== undefined && p.ak !== null && (typeof p.ak !== "string" || !isUuid(p.ak))) return null;
  if (p.n !== undefined && (!Number.isSafeInteger(p.n) || (p.n as number) < 0)) return null;
  if (p.ct !== undefined && (typeof p.ct !== "string" || p.ct.length > MAX_CT)) return null;
  return {
    v: 1,
    k: p.k as number,
    exp: p.exp as number,
    m: p.m,
    o: p.o,
    id: p.id.toLowerCase(),
    c: p.c.toLowerCase(),
    sub: p.sub,
    ...(p.part !== undefined ? { part: p.part as TransferClaims["part"] } : {}),
    ...(p.ak ? { ak: (p.ak as string).toLowerCase() } : {}),
    ...(p.n !== undefined ? { n: p.n as number } : {}),
    ...(p.ct !== undefined ? { ct: p.ct as string } : {}),
  };
}

/**
 * The claims of a token, or an apiError 403: `bad_signature` (malformed, altered, signed with
 * another key) checked first, then `expired` (`now`, ms, defaults to the clock). Only the
 * signature and the expiry: the use checks (role, key, object) are the routes' (`authorizeTransfer`).
 */
export async function verifyTransfer(token: string, now: number = Date.now()): Promise<VerifiedTransfer> {
  if (typeof token !== "string" || token.length > MAX_PAYLOAD_B64 + 1 + SIG_B64) throw badSignature();
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) throw badSignature();
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  if (payloadB64.length > MAX_PAYLOAD_B64 || sigB64.length !== SIG_B64 || !B64URL.test(payloadB64) || !B64URL.test(sigB64)) throw badSignature();
  const sig = Buffer.from(sigB64, "base64url");
  // canonical encodings only: one token string per signature
  if (sig.length !== 32 || sig.toString("base64url") !== sigB64) throw badSignature();
  const { secret, kid } = await currentSecret();
  if (!timingSafeEqual(sig, sign(secret, payloadB64))) throw badSignature();
  let claims: VerifiedTransfer | null;
  try {
    claims = parseClaims(JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")));
  } catch {
    claims = null;
  }
  // signed by us but not a payload we make, or by a rotated-out key
  if (!claims || claims.k !== kid) throw badSignature();
  if (claims.exp * 1000 <= now) throw apiError(403, "This transfer URL has expired. Ask for a new one (media_upload, media_download, render_download).", { code: "expired" });
  return claims;
}

// ---------------------------------------------------------------- authorization (mint and use)

export interface AuthorizedTransfer {
  claims: TransferClaims;
  role: Role;
  cutName: string;
  media?: MediaRow;
  render?: RenderRow;
}

/**
 * May `claims.sub` do `claims.m` on the object right now? The same checks when a URL is minted
 * and on every request with it. Throws apiError: 403 `forbidden` (outside the allowed domains,
 * key revoked, role too low), 404 `not_found` (the cut is not visible to them, the object is not
 * in that cut), 409 `already_uploaded` (PUT: no longer uploading), 409 `not_uploaded` / 404
 * `not_ready` (GET: nothing to serve yet).
 */
export async function authorizeTransfer(claims: TransferClaims): Promise<AuthorizedTransfer> {
  const sub = claims.sub.toLowerCase();
  if (!emailAllowed(sub)) throw apiError(403, "This transfer URL's owner may not use Orb Cut Lite.", { code: "forbidden" });
  if (claims.ak) {
    const key = await maybeOne<{ id: string }>("select id from api_keys where id = $1 and owner_email = $2 and revoked_at is null", [claims.ak, sub]);
    if (!key) throw apiError(403, "The key this transfer URL was made with has been revoked.", { code: "forbidden" });
  }
  const access = await cutAccess(claims.c, sub);
  if (!access) throw apiError(404, "No such cut.", { code: "not_found" });
  const need: Role = claims.m === "PUT" ? "editor" : "viewer";
  if (!atLeast(access.role, need)) throw apiError(403, `Only ${need === "editor" ? "an editor" : "a viewer"} of this cut can do that.`, { code: "forbidden", role: access.role });
  const base = { claims, role: access.role, cutName: access.cut.name };
  if (claims.o === "media") {
    const media = await maybeOne<MediaRow>("select * from media where id = $1 and cut_id = $2", [claims.id, claims.c]);
    if (!media) throw apiError(404, "No such media.", { code: "not_found" });
    if (claims.m === "PUT") {
      if ((claims.part ?? "original") !== "original") throw badSignature();
      if (media.status !== "uploading") throw apiError(409, "This media is already uploaded (an upload URL works once).", { code: "already_uploaded" });
    } else {
      const part = claims.part ?? "original";
      if (part === "original" && (media.status === "uploading" || !media.original_key)) throw apiError(409, "This media is not uploaded yet.", { code: "not_uploaded" });
      if (part === "proxy" && (media.proxy_status !== "ready" || !media.proxy_key)) throw apiError(404, "This media has no edit proxy (yet).", { code: "not_found" });
      if (part === "poster" && !media.poster_key) throw apiError(404, "This media has no poster (yet).", { code: "not_found" });
    }
    return { ...base, media };
  }
  if (claims.m === "PUT" || claims.part !== undefined) throw badSignature();
  const render = await maybeOne<RenderRow>(
    `select id, cut_id, status, storage_key, size, created_by, created_at from renders where id = $1 and cut_id = $2`,
    [claims.id, claims.c],
  );
  if (!render) throw apiError(404, "No such render.", { code: "not_found" });
  if (render.status !== "ready" || !render.storage_key) throw apiError(404, "This render is not ready.", { code: "not_ready", status: render.status });
  return { ...base, render };
}

// ---------------------------------------------------------------- minting

/** "a b.mp4" -> a safe last path segment; the URL's `<name>` is cosmetic (curl -O) */
function pathName(filename: string): string {
  const clean = String(filename ?? "")
    .replace(/[\u0000-\u001f\u007f/\\]+/g, " ")
    .trim()
    .slice(0, 200);
  return encodeURIComponent(clean || "download");
}

/** a word for a POSIX shell */
function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** where URLs point: APP_BASE_URL, else the request's origin */
function baseUrl(origin: string): string {
  const base = (config.baseUrl || origin || "").trim().replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw apiError(500, "The server does not know its own address (set APP_BASE_URL).", { code: "internal" });
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw apiError(500, "The server does not know its own address (set APP_BASE_URL).", { code: "internal" });
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

/**
 * Sign `claims` (adding v, k, exp) and build the TransferOut. Re-checks everything a use checks
 * (`authorizeTransfer`), so a URL never grants more than its subject has right now. PUT: `n`
 * defaults to the declared size and may not exceed it; `ct` defaults to the media's type.
 * `ttlSeconds` is clamped to 1 s .. TRANSFER_TTL (upload 3600, download 900). `origin`: the
 * request origin, used when APP_BASE_URL is unset; `filename`: the URL's last segment (GET) and
 * the file named in the curl command.
 */
export async function mintTransfer(claims: TransferClaims, ttlSeconds: number, origin: string, filename: string): Promise<z.infer<typeof TransferOut>> {
  if (claims.m !== "PUT" && claims.m !== "GET") throw apiError(400, "m must be PUT or GET.", { code: "bad_request" });
  if (claims.o !== "media" && claims.o !== "render") throw apiError(400, "o must be media or render.", { code: "bad_request" });
  if (claims.o === "render" && (claims.m === "PUT" || claims.part !== undefined)) throw apiError(400, "A render can only be downloaded, whole.", { code: "bad_request" });
  if (claims.m === "PUT" && (claims.part ?? "original") !== "original") throw apiError(400, "Only a media's original can be uploaded.", { code: "bad_request" });
  if (!isUuid(claims.id) || !isUuid(claims.c)) throw apiError(404, "No such item.", { code: "not_found" });
  if (claims.ak !== undefined && claims.ak !== null && !isUuid(claims.ak)) throw apiError(400, "ak must be a key id.", { code: "bad_request" });
  if (typeof claims.sub !== "string" || !claims.sub.includes("@")) throw apiError(400, "sub must be an email address.", { code: "bad_request" });
  const auth = await authorizeTransfer({ ...claims, id: claims.id.toLowerCase(), c: claims.c.toLowerCase(), ak: claims.ak ? claims.ak.toLowerCase() : null });
  const { secret, kid } = await currentSecret();

  const put = claims.m === "PUT";
  const maxTtl = put ? TRANSFER_TTL.upload : TRANSFER_TTL.download;
  const ttl = Math.max(1, Math.min(maxTtl, Math.floor(Number.isFinite(ttlSeconds) ? ttlSeconds : maxTtl)));
  const exp = Math.floor(Date.now() / 1000) + ttl;

  let n: number | undefined;
  let ct: string | undefined;
  if (put) {
    const size = Number(auth.media!.size);
    if (claims.n !== undefined && (!Number.isSafeInteger(claims.n) || claims.n < 1 || claims.n > size)) {
      throw apiError(400, `n must be between 1 and the declared size (${size}).`, { code: "bad_request" });
    }
    n = claims.n ?? size;
    ct = (claims.ct ?? auth.media!.mime).trim();
    if (!ct || ct.length > MAX_CT || !/^[\x21-\x7e][\x20-\x7e]*$/.test(ct)) throw apiError(400, "ct must be a content type.", { code: "bad_request" });
  }

  const payload = {
    v: 1 as const,
    k: kid,
    m: claims.m,
    o: claims.o,
    id: claims.id.toLowerCase(),
    ...(claims.o === "media" && claims.part && !put ? { part: claims.part } : {}),
    c: claims.c.toLowerCase(),
    sub: claims.sub.toLowerCase(),
    ...(claims.ak ? { ak: claims.ak.toLowerCase() } : {}),
    exp,
    ...(put ? { n, ct } : {}),
  };
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json) > MAX_PAYLOAD_BYTES) throw apiError(400, "That transfer is too long to sign (the email or content type is too long).", { code: "bad_request" });
  const payloadB64 = b64u(json);
  const token = `${payloadB64}.${b64u(sign(secret, payloadB64))}`;

  const base = baseUrl(origin);
  const file = String(filename ?? "").trim() || "file";
  const url = put ? `${base}/transfer/upload/${token}` : `${base}/transfer/download/${token}/${pathName(file)}`;
  const headers: Record<string, string> = put ? { "content-type": ct! } : {};
  const curl = put
    ? `curl -fT ${shellQuote(file)} -H ${shellQuote(`content-type: ${ct}`)} ${shellQuote(url)}`
    : `curl -fo ${shellQuote(file)} ${shellQuote(url)}`;
  return { url, method: claims.m, headers, expires_at: new Date(exp * 1000).toISOString(), max_bytes: put ? n! : null, curl };
}

// ---------------------------------------------------------------- routes

const NO_STORE = "private, no-store";

/** "Launch film: v2" -> "Launch film v2.mp4" (as GET /api/renders/:rid/content?download=1 names it) */
function renderFileName(cutName: string | null): string {
  const base = (cutName ?? "")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${base || "Orb Cut"}.mp4`;
}

/** the stored object a GET reaches: key, type and the name it downloads as */
function servedObject(a: AuthorizedTransfer): { key: string; contentType: string; name: string } {
  if (a.render) return { key: a.render.storage_key!, contentType: "video/mp4", name: renderFileName(a.cutName) };
  const m = a.media!;
  const part = a.claims.part ?? "original";
  const stem = m.name.replace(/\.[^.]{1,8}$/, "") || m.name;
  if (part === "proxy") return { key: m.proxy_key!, contentType: "video/mp4", name: `${stem}.proxy.mp4` };
  if (part === "poster") return { key: m.poster_key!, contentType: "image/jpeg", name: `${stem}.jpg` };
  return { key: m.original_key!, contentType: m.mime, name: m.name };
}

/** media ids with a transfer PUT streaming now: a second concurrent PUT of the same URL is refused */
const receiving = new Set<string>();

const mediaType = (v: string | null | undefined) => (v ?? "").split(";")[0].trim().toLowerCase();

async function handleUpload(c: Context<AppEnv>): Promise<Response> {
  const token = c.req.param("token") ?? "";
  const claims = await verifyTransfer(token);
  if (claims.m !== "PUT" || claims.o !== "media") throw badSignature();
  const { media } = await authorizeTransfer(claims);
  const row = media!;
  const n = claims.n ?? Number(row.size);
  const ct = claims.ct ?? row.mime;
  if (mediaType(c.req.header("content-type")) !== mediaType(ct)) {
    throw apiError(415, `Send the header content-type: ${ct} (as this URL was made for).`, { code: "unsupported_media_type", expected: ct });
  }
  const lenHeader = c.req.header("content-length");
  if (lenHeader === undefined || !/^\d{1,16}$/.test(lenHeader.trim())) {
    throw apiError(411, "Send the file with a content-length header (curl -T does).", { code: "length_required" });
  }
  const len = Number(lenHeader.trim());
  if (len > n) throw apiError(413, `The body is ${len} bytes; this URL takes at most ${n}.`, { code: "too_large", max: n });
  if (receiving.has(row.id)) throw apiError(409, "This upload URL is being used right now.", { code: "already_uploaded" });
  receiving.add(row.id);
  try {
    const out: Media = await receiveUpload(row, c.req.raw);
    console.info(`[transfer] PUT media ${row.id} (${len} bytes) as ${claims.sub}${claims.ak ? ` key ${claims.ak}` : ""} token ${tokenTag(token)}`);
    return c.json({ media: out });
  } finally {
    receiving.delete(row.id);
  }
}

async function handleDownload(c: Context<AppEnv>): Promise<Response> {
  const token = c.req.param("token") ?? "";
  const claims = await verifyTransfer(token);
  if (claims.m !== "GET") throw badSignature();
  const auth = await authorizeTransfer(claims);
  const obj = servedObject(auth);
  const res = await serveObject(obj.key, c.req.raw, { contentType: obj.contentType, downloadName: obj.name, cacheControl: NO_STORE });
  if (res.status === 200 || res.status === 206 || res.status === 416) res.headers.set("content-security-policy", "sandbox");
  return res;
}

/**
 * An unexpected error becomes a 500 apiError logged with the token's tag: the app's onError would
 * log the request path, and here the path is the credential.
 */
function tokenSafe(handler: (c: Context<AppEnv>) => Promise<Response>): (c: Context<AppEnv>) => Promise<Response> {
  return async (c) => {
    try {
      return await handler(c);
    } catch (err) {
      if (err instanceof HTTPException) throw err;
      console.error(`[transfer] ${c.req.method} token ${tokenTag(c.req.param("token") ?? "")}:`, err);
      throw apiError(500, "Something went wrong on the server.", { code: "internal" });
    }
  };
}

/** PUT /transfer/upload/:token, GET|HEAD /transfer/download/:token/:name; anything else under /transfer is 404 */
export function registerTransferRoutes(app: Hono<AppEnv>): void {
  // every answer under /transfer (errors too): never cached, never a Referer carrying the token
  app.use("/transfer/*", async (c, next) => {
    await next();
    c.res.headers.set("cache-control", NO_STORE);
    c.res.headers.set("referrer-policy", "no-referrer");
  });
  app.put("/transfer/upload/:token", tokenSafe(handleUpload));
  app.get("/transfer/download/:token/:name", tokenSafe(handleDownload));
  // (the path is not echoed: it may hold a token)
  app.all("/transfer/*", (c) => c.json({ detail: "No such transfer endpoint. Use the URL exactly as given.", code: "no_route" }, 404));
}
