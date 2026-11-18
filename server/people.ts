/**
 * Who people are: display names and photos from Bingo, Exowatt's people directory.
 *
 * The platform SSO forwards only an email and a Google ID token without `name` / `picture`, so on
 * its own the app can only show "Farce" for farce@exowatt.com. When the server has a Bingo key
 * (`BINGO_API_KEY`, `BINGO_URL` default https://bingo.apps.exowatt.com) a person is looked up by
 * exact email (`GET {BINGO_URL}/api/v1/people/by-email/{email}`, Bearer key) and Bingo's display
 * name and photo URL fill in what the token did not carry:
 *
 * - `enrichCaller` (server/auth.ts `resolveCaller`, so every HTTP request, /collab socket and MCP
 *   call): a name that is missing, email-derived or Bingo's own (so renames propagate) becomes
 *   Bingo's; a name from a verified token claim is never replaced. The same for the picture.
 *   `touchUser` then stores it on the `users` row (`name_source` / `picture_source`).
 * - `enrichPeople` (members lists, cut cards, people search): people shown from `users` rows (or
 *   never signed in) get Bingo's name when theirs is email-derived and Bingo's photo when they
 *   have none. Read paths never write.
 *
 * Fail open: no key means no calls; a lookup waits at most `profileTuning.waitMs` (the fetch keeps
 * going in the background and fills the cache for the next request); errors back off and leave
 * names as they were. Results are cached in memory per email: found 6 h (served stale while one
 * refresh runs, so renames show within a request of the TTL), not found 30 min. Only the email
 * goes to Bingo (only for the allowed email domains); the key is never logged.
 */
import { nameFromEmail, type Person } from "../shared/protocol/common";
import { config } from "./config";

// ---------------------------------------------------------------- Bingo connection

export const DEFAULT_BINGO_URL = "https://bingo.apps.exowatt.com";

/** the server's Bingo key ("" when unset: no Bingo calls at all) */
export function bingoKey(): string {
  return (process.env.BINGO_API_KEY ?? "").trim();
}

/** BINGO_URL without trailing slashes */
export function bingoBase(): string {
  return ((process.env.BINGO_URL ?? "").trim() || DEFAULT_BINGO_URL).replace(/\/+$/, "");
}

export function bingoHeaders(key: string): Record<string, string> {
  return { authorization: `Bearer ${key}`, accept: "application/json", "user-agent": "orb-cut-lite" };
}

// ---------------------------------------------------------------- photo hosts (and the CSP)

/**
 * Hosts people's photos come from: Bingo's photo hosts (Lightspeed's public photo service, Slack
 * and Gravatar avatars, Google profile photos; measured on the live directory 2026-11-17) plus
 * Google's (verified ID-token `picture` claims). `BINGO_PHOTO_HOSTS` (comma-separated hosts,
 * `*.example.com` for subdomains) adds more without a release.
 */
export const DEFAULT_PHOTO_HOSTS = ["lightspeed-photos.share.exowatt.com", "avatars.slack-edge.com", "secure.gravatar.com", "*.googleusercontent.com"] as const;

const HOST_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export function photoHosts(): string[] {
  const extra = (process.env.BINGO_PHOTO_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => HOST_RE.test(h));
  return [...new Set([...DEFAULT_PHOTO_HOSTS, ...extra])];
}

function hostAllowed(host: string, hosts: readonly string[]): boolean {
  const h = host.toLowerCase();
  return hosts.some((p) => (p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

/** a directory photo URL the browser may load (https, an allowed host, no credentials), else null */
export function photoUrl(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s.length > 2048) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
    return hostAllowed(u.hostname, photoHosts()) ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * The SPA's Content-Security-Policy: only `img-src` (nothing else is restricted), so avatars load
 * from the photo hosts and the app's own images (thumbnails, posters, blob:/data: previews) keep
 * working, but no other origin can be loaded as an image.
 */
export function imgSrcPolicy(): string {
  return `img-src 'self' data: blob: ${photoHosts()
    .map((h) => `https://${h}`)
    .join(" ")}`;
}

// ---------------------------------------------------------------- lookup + cache

export interface BingoProfile {
  name: string | null;
  picture: string | null;
}

/** knobs (tests shorten them) */
export const profileTuning = {
  /** how long a request waits for a lookup that is not cached yet */
  waitMs: 1500,
  /** the lookup itself (it keeps filling the cache after the request stopped waiting) */
  fetchTimeoutMs: 5000,
  /** found: re-checked after this (stale value served meanwhile) */
  foundMs: 6 * 60 * 60 * 1000,
  /** not in Bingo */
  missingMs: 30 * 60 * 1000,
  /** Bingo failing (5xx, timeout, network): skip it for this long */
  backoffMs: 30_000,
  /** Bingo refusing the key (401/403): skip it for this long */
  authBackoffMs: 5 * 60 * 1000,
  cacheMax: 5000,
  /** lookups in flight at once */
  concurrency: 6,
};

type Entry = { value: BingoProfile | null; at: number };
const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<void>>();
let downUntil = 0;
let warnedAt = 0;
let active = 0;
/** bumped by resetProfileCache: lookups started before it never write into the new cache */
let generation = 0;
const queue: (() => void)[] = [];

/** forget every cached profile, in-flight lookup and back-off (tests) */
export function resetProfileCache(): void {
  cache.clear();
  inflight.clear();
  downUntil = 0;
  warnedAt = 0;
  generation++;
}

const norm = (email: string) => email.trim().toLowerCase();
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);

/** an email Bingo may be asked about: one '@', an allowed domain (never arbitrary input) */
function askable(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at <= 0 || email.indexOf("@") !== at || email.length > 254 || /\s/.test(email)) return false;
  return config.auth.allowedDomains.includes(email.slice(at + 1));
}

const isFresh = (e: Entry, now = Date.now()) => now - e.at < (e.value ? profileTuning.foundMs : profileTuning.missingMs);

function store(email: string, value: BingoProfile | null): void {
  cache.delete(email);
  cache.set(email, { value, at: Date.now() });
  while (cache.size > profileTuning.cacheMax) cache.delete(cache.keys().next().value!);
}

/** a person Bingo already told us about elsewhere (its people search): saves a lookup */
export function primeProfile(email: string, profile: BingoProfile): void {
  const e = norm(email);
  if (!askable(e) || (!profile.name && !profile.picture)) return;
  store(e, { name: profile.name, picture: profile.picture });
}

class BingoFailure extends Error {
  constructor(
    message: string,
    readonly backoffMs: number,
  ) {
    super(message);
  }
}

async function lookup(email: string, key: string): Promise<BingoProfile | null> {
  const url = `${bingoBase()}/api/v1/people/by-email/${encodeURIComponent(email)}`;
  const r = await fetch(url, { headers: bingoHeaders(key), redirect: "error", signal: AbortSignal.timeout(profileTuning.fetchTimeoutMs) });
  if (r.status === 404) {
    await r.body?.cancel().catch(() => {});
    return null;
  }
  if (r.status === 401 || r.status === 403) {
    await r.body?.cancel().catch(() => {});
    throw new BingoFailure(`Bingo refused the key (HTTP ${r.status}); check BINGO_API_KEY`, profileTuning.authBackoffMs);
  }
  if (!r.ok) {
    await r.body?.cancel().catch(() => {});
    throw new BingoFailure(`Bingo answered HTTP ${r.status}`, profileTuning.backoffMs);
  }
  const body = (await r.json()) as Record<string, unknown> | null;
  // exact email only: anything else (another person, a list, junk) counts as not found
  if (!body || typeof body !== "object" || typeof body.email !== "string" || norm(body.email) !== email) return null;
  const profile = { name: str(body.name), picture: photoUrl(body.picture) };
  return profile.name || profile.picture ? profile : null;
}

async function slot(): Promise<void> {
  if (active < profileTuning.concurrency) {
    active++;
    return;
  }
  await new Promise<void>((resolve) => queue.push(resolve));
}

function unslot(): void {
  const next = queue.shift();
  if (next) next();
  else active--;
}

/** start (or join) the lookup of `email`; resolves when the cache has its answer or Bingo failed */
function refresh(email: string): Promise<void> {
  const running = inflight.get(email);
  if (running) return running;
  const key = bingoKey();
  if (!key || Date.now() < downUntil) return Promise.resolve();
  const p: Promise<void> = lookupInto(email, key).finally(() => {
    if (inflight.get(email) === p) inflight.delete(email);
  });
  inflight.set(email, p);
  return p;
}

async function lookupInto(email: string, key: string): Promise<void> {
  const gen = generation;
  await slot();
  try {
    if (Date.now() < downUntil) return;
    const value = await lookup(email, key);
    if (gen === generation) store(email, value);
  } catch (err) {
    if (gen !== generation) return;
    const backoff = err instanceof BingoFailure ? err.backoffMs : profileTuning.backoffMs;
    downUntil = Date.now() + backoff;
    if (Date.now() - warnedAt > 5 * 60 * 1000) {
      warnedAt = Date.now();
      const msg = err instanceof Error ? (err.name === "TimeoutError" ? "timed out" : err.message) : String(err);
      console.warn(`[people] Bingo profile lookup failed (${msg}); names fall back for ${Math.round(backoff / 1000)} s`);
    }
  } finally {
    unslot();
  }
}

async function waitAtMost(p: Promise<unknown>, ms: number): Promise<void> {
  if (ms <= 0) return;
  let t: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise<void>((resolve) => (t = setTimeout(resolve, ms)))]);
  clearTimeout(t);
}

/**
 * Bingo profiles of `emails` that Bingo knows (absent from the map: unknown, not in Bingo, or no
 * key). Cached answers come back at once (a stale one starts a background refresh); missing ones
 * are looked up together and waited for at most `waitMs`.
 */
export async function profilesFor(emails: readonly string[], waitMs = profileTuning.waitMs): Promise<Map<string, BingoProfile>> {
  const out = new Map<string, BingoProfile>();
  if (!bingoKey()) return out;
  const wanted = [...new Set(emails.map(norm))].filter(askable);
  const pending: Promise<void>[] = [];
  const now = Date.now();
  for (const e of wanted) {
    const hit = cache.get(e);
    if (hit && isFresh(hit, now)) continue;
    const p = refresh(e);
    if (!hit?.value) pending.push(p); // a stale found profile is served while it refreshes
  }
  if (pending.length) await waitAtMost(Promise.all(pending), waitMs);
  for (const e of wanted) {
    const v = cache.get(e)?.value;
    if (v) out.set(e, v);
  }
  return out;
}

// ---------------------------------------------------------------- applying profiles

/** no name, or only the one derived from the email address */
export function isPlaceholderName(name: string | null | undefined, email: string): boolean {
  const n = (name ?? "").trim();
  return !n || n === nameFromEmail(email) || n === nameFromEmail(norm(email));
}

/** a person shown from stored data: Bingo's name over an email-derived one, Bingo's photo when none */
export function applyProfile<T extends Person>(p: T, profile: BingoProfile | null | undefined): T {
  if (!profile) return p;
  const name = profile.name && isPlaceholderName(p.name, p.email) ? profile.name : p.name;
  const picture = p.picture || profile.picture || null;
  return name === p.name && picture === p.picture ? p : { ...p, name, picture };
}

/** `applyProfile` for a list (one lookup per distinct email; nothing to do without a key) */
export async function enrichPeople<T extends Person>(list: readonly T[], waitMs = profileTuning.waitMs): Promise<T[]> {
  if (!bingoKey() || !list.length) return [...list];
  const open = list.filter((p) => isPlaceholderName(p.name, p.email) || !p.picture).map((p) => p.email);
  if (!open.length) return [...list];
  const profiles = await profilesFor(open, waitMs);
  return list.map((p) => applyProfile(p, profiles.get(norm(p.email))));
}

/** where a caller's name / picture came from (server/auth.ts `Caller`) */
export type NameSource = "claim" | "bingo" | "email";
export type PictureSource = "claim" | "bingo";

export interface ProfiledCaller {
  email: string;
  name: string;
  picture: string | null;
  nameSource?: NameSource;
  pictureSource?: PictureSource | null;
}

/** the caller's name source, inferring it for callers built without one */
export function nameSourceOf(c: ProfiledCaller): NameSource {
  return c.nameSource ?? (isPlaceholderName(c.name, c.email) ? "email" : "claim");
}

/** the caller's picture source (null: no picture) */
export function pictureSourceOf(c: ProfiledCaller): PictureSource | null {
  return c.pictureSource ?? (c.picture ? "claim" : null);
}

/**
 * The caller with Bingo's name and photo where the token gave none (or Bingo gave the current
 * ones, so a rename propagates). A verified claim is never replaced. Fails open: the caller as is.
 */
export async function enrichCaller<C extends ProfiledCaller>(caller: C): Promise<C> {
  if (!bingoKey()) return caller;
  const nameOpen = nameSourceOf(caller) !== "claim";
  const pictureOpen = pictureSourceOf(caller) !== "claim";
  if (!nameOpen && !pictureOpen) return caller;
  try {
    const profile = (await profilesFor([caller.email])).get(norm(caller.email));
    if (!profile) return caller;
    const out: C = { ...caller };
    if (nameOpen && profile.name) {
      out.name = profile.name;
      out.nameSource = "bingo";
    }
    if (pictureOpen && profile.picture) {
      out.picture = profile.picture;
      out.pictureSource = "bingo";
    }
    return out;
  } catch {
    return caller;
  }
}
