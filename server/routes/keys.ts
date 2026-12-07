/**
 * Personal API keys `ocl_…` (contract: shared/protocol/keys.ts): create (secret shown once,
 * sha256 stored), list, revoke. `registerKeyRoutes` also installs the Bearer resolver
 * (`setApiKeyResolver`, server/auth.ts), so keys work everywhere (/api, /collab, /mcp).
 *
 * - Only a person signed in with SSO (or the local dev identity) can create or revoke keys: a key
 *   never mints or revokes a key (403 `key_cannot_manage_keys`). Listing works with a key too.
 * - The secret is `ocl_` + 40 base62 characters (~238 bits); the row keeps sha256(secret) and a
 *   12-character prefix. Resolution looks the row up by hash and compares the hashes in constant
 *   time; revoked keys and keys of people outside the allowed domains authenticate nobody.
 * - `last_used_at` is written at most once a minute per key.
 * - Revoking a key also closes every live /collab connection it opened (4403, `closeKeyConnections`)
 *   and takes its agent out of every cut it was in (`dropKeyPresence`).
 * - `DELETE /api/keys/self`: a key caller revokes the key it is calling with (the Mac app's sign-out);
 *   nothing broader (a key still cannot list-revoke or mint). Any other caller: 400 `not_a_key`.
 * - `mintKey` is the one way to make a key (`POST /api/keys`, and the Mac app's sign-in in
 *   server/routes/desktop.ts); `KeyRow` / `toApiKey` are shared with it.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import { z } from "zod";
import { nameFromEmail } from "../../shared/protocol/common";
import { API_KEY_PREFIX, looksLikeApiKey, type ApiKey, type CreateApiKeyResponse } from "../../shared/protocol/keys";
import { emailAllowed, requireCaller, setApiKeyResolver, type AppEnv, type Caller } from "../auth";
import { closeKeyConnections } from "../collab";
import { dropKeyPresence } from "../capabilities/presence";
import { dbConfigured, getPool, iso, maybeOne, one, query, type Queryable } from "../db";
import { apiError, isUuid, readJson } from "../http";
import { isPlaceholderName, type NameSource, type PictureSource } from "../people";

/** endpoints of this module that are still 501 (none) */
export const KEY_STUBS = [] as const;

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SECRET_CHARS = 40;
const PREFIX_CHARS = API_KEY_PREFIX.length + 8;
/** keys per person (revoked ones excluded) */
export const MAX_KEYS = 25;
const TOUCH_EVERY_MS = 60_000;

/** a fresh `ocl_…` secret (rejection sampling: uniform over the alphabet) */
export function newSecret(): string {
  let out = API_KEY_PREFIX;
  while (out.length < API_KEY_PREFIX.length + SECRET_CHARS) {
    for (const b of randomBytes(64)) {
      if (b >= 248) continue; // 248 = 4 * 62: keeps the distribution uniform
      out += ALPHABET[b % 62];
      if (out.length === API_KEY_PREFIX.length + SECRET_CHARS) break;
    }
  }
  return out;
}

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export interface KeyRow {
  id: string;
  owner_email: string;
  name: string;
  key_hash: string;
  prefix: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

export function toApiKey(r: KeyRow): ApiKey {
  return { id: r.id, name: r.name, prefix: r.prefix, created_at: iso(r.created_at)!, last_used_at: iso(r.last_used_at), revoked_at: iso(r.revoked_at) };
}

/**
 * Make a key for `owner` (lowercase email) named `name`: 409 `too_many_keys` when they already
 * have `MAX_KEYS` active ones. `q`: a transaction's client to make it part of a larger change.
 */
export async function mintKey(owner: string, name: string, q: Queryable = getPool()): Promise<CreateApiKeyResponse> {
  const live = await maybeOne<{ n: number }>("select count(*)::int as n from api_keys where owner_email = $1 and revoked_at is null", [owner], q);
  if ((live?.n ?? 0) >= MAX_KEYS) throw apiError(409, `You already have ${MAX_KEYS} active keys; revoke one first.`, { code: "too_many_keys" });
  const secret = newSecret();
  const row = await one<KeyRow>("insert into api_keys (owner_email, name, key_hash, prefix) values ($1, $2, $3, $4) returning *", [owner, name, hashSecret(secret), secret.slice(0, PREFIX_CHARS)], q);
  return { key: toApiKey(row), secret };
}

const lastTouch = new Map<string, number>();

/** `Bearer ocl_…` -> the key's owner, or null (unknown, revoked, malformed, or outside the domains) */
export async function resolveApiKey(token: string): Promise<Caller | null> {
  if (!dbConfigured() || !looksLikeApiKey(token) || token.length > 200) return null;
  const hash = hashSecret(token);
  const row = await maybeOne<KeyRow & { user_name: string | null; picture: string | null; name_source: NameSource | null; picture_source: PictureSource | null }>(
    `select k.*, u.name as user_name, u.picture, u.name_source, u.picture_source
       from api_keys k
       left join users u on u.email = k.owner_email
      where k.key_hash = $1`,
    [hash],
  );
  if (!row) return null;
  // the lookup is by hash; compare once more in constant time (defence in depth)
  const a = Buffer.from(row.key_hash, "hex");
  const b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (row.revoked_at) return null;
  if (!emailAllowed(row.owner_email)) return null;
  const now = Date.now();
  if (now - (lastTouch.get(row.id) ?? 0) > TOUCH_EVERY_MS) {
    lastTouch.set(row.id, now);
    void query("update api_keys set last_used_at = now() where id = $1", [row.id]).catch(() => {});
  }
  // the stored profile; resolveCaller then lets Bingo refresh what is not a claim (a NULL source
  // is a legacy row: its non-email-derived name / its picture could only have come from a claim)
  const name = row.user_name || nameFromEmail(row.owner_email);
  const nameSource: NameSource = row.name_source ?? (isPlaceholderName(name, row.owner_email) ? "email" : "claim");
  const pictureSource: PictureSource | null = row.picture ? (row.picture_source ?? "claim") : null;
  return { email: row.owner_email, name, picture: row.picture ?? null, auth: "key", keyId: row.id, keyName: row.name, nameSource, pictureSource };
}

const CreateKey = z.strictObject({ name: z.string().trim().min(1, "name is required").max(80) });

function refuseKeys(caller: Caller): void {
  if (caller.auth === "key") throw apiError(403, "A personal key can't create or revoke keys; sign in to Orb Cut Lite to manage your keys.", { code: "key_cannot_manage_keys" });
}

export function registerKeyRoutes(app: Hono<AppEnv>): void {
  setApiKeyResolver(resolveApiKey);

  app.get("/api/keys", async (c) => {
    const caller = requireCaller(c);
    const rows = await query<KeyRow>("select * from api_keys where owner_email = $1 order by created_at desc limit 200", [caller.email.toLowerCase()]);
    return c.json(rows.map(toApiKey));
  });

  app.post("/api/keys", async (c) => {
    const caller = requireCaller(c);
    refuseKeys(caller);
    const body = await readJson(c, CreateKey);
    const out = await mintKey(caller.email.toLowerCase(), body.name);
    c.header("cache-control", "no-store");
    return c.json(out, 201);
  });

  // before /:id ("self" is not a key id): the key a request is made with revokes itself
  app.delete("/api/keys/self", async (c) => {
    const caller = requireCaller(c);
    if (caller.auth !== "key" || !caller.keyId)
      throw apiError(400, "Only a personal key can revoke itself; sign-in sessions manage keys at /settings/keys.", { code: "not_a_key" });
    await query("update api_keys set revoked_at = now() where id = $1 and owner_email = $2 and revoked_at is null", [caller.keyId, caller.email.toLowerCase()]);
    closeKeyConnections(caller.keyId);
    dropKeyPresence(caller.keyId);
    return c.body(null, 204);
  });

  app.delete("/api/keys/:id", async (c) => {
    const caller = requireCaller(c);
    refuseKeys(caller);
    const id = c.req.param("id");
    if (!isUuid(id)) throw apiError(404, "No such key.", { code: "not_found" });
    const row = await maybeOne<KeyRow>("select * from api_keys where id = $1 and owner_email = $2", [id.toLowerCase(), caller.email.toLowerCase()]);
    if (!row) throw apiError(404, "No such key.", { code: "not_found" });
    if (!row.revoked_at) await query("update api_keys set revoked_at = now() where id = $1 and revoked_at is null", [row.id]);
    // a socket it opened would otherwise keep reading and writing the person's cuts
    closeKeyConnections(row.id);
    dropKeyPresence(row.id);
    return c.body(null, 204);
  });
}
