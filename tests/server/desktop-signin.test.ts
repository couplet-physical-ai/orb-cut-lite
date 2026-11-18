/**
 * Orb Cut Lite for Mac's browser sign-in (server/routes/desktop.ts: one-time codes, the PKCE
 * exchange for a personal key, its rate limits), the key's sign-out (`DELETE /api/keys/self`) and
 * the `/api/collab` alias of the live-doc socket (the platform edge lets a Bearer key through only
 * under /api). Real server on a random port, native Postgres (skipped without DATABASE_URL); the
 * PKCE helper, the client-address rule and the exchange limiter run without a database.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Context } from "hono";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { openApiDocument } from "../../server/openapi";
import { clientAddress, pkceChallenge, setExchangeLimitsForTests, takeExchangeAttempt } from "../../server/routes/desktop";
import { MAX_KEYS } from "../../server/routes/keys";
import {
  desktopKeyName,
  DESKTOP_CHALLENGE_RE,
  DESKTOP_CODE_TTL_S,
  DESKTOP_VERIFIER_RE,
  type ApiKey,
  type CreateApiKeyResponse,
  type CreateDesktopCodeResponse,
  type DesktopExchangeResponse,
  nameFromEmail,
} from "../../shared/protocol";
import { readInfo } from "../../shared/ydoc";
import { apiClient, createCut, people, sleep, startServer, waitFor, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;
const EVIL = "https://evil.apps.exowatt.com";
const INVALID = { detail: "This sign-in code is not valid any more. Start signing in again from Orb Cut Lite for Mac.", code: "invalid_code" };

/** what the app makes per attempt: a verifier (kept), its S256 challenge and a state */
function attempt() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: pkceChallenge(verifier), state: randomBytes(18).toString("base64url") };
}

describe("PKCE, client address and the exchange limiter", () => {
  it("makes RFC 7636 S256 challenges", () => {
    // `printf %s <verifier> | openssl dgst -sha256 -binary | base64 | tr '+/' '-_' | tr -d =`
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r7wW1gFWFOEjXk")).toBe("bwWFMyPfdG9qreDhH2lmftFx_dFeLDalzcT1gb_j68g");
    const a = attempt();
    expect(a.verifier).toMatch(DESKTOP_VERIFIER_RE);
    expect(a.challenge).toMatch(DESKTOP_CHALLENGE_RE);
    expect(a.challenge).toBe(createHash("sha256").update(a.verifier).digest("base64url"));
  });

  it("lists the endpoints in the OpenAPI document; the exchange needs no auth", () => {
    type Op = { summary: string; security?: unknown[] };
    const paths = openApiDocument().paths as Record<string, Record<string, Op>>;
    expect(paths["/api/desktop/exchange"].post).toMatchObject({ summary: "POST /api/desktop/exchange", security: [] });
    expect(paths["/api/desktop/codes"].post.security).toBeUndefined();
    expect(paths["/api/keys/self"].delete.summary).toBe("DELETE /api/keys/self");
  });

  it("takes the first X-Forwarded-For hop, else X-Real-IP, else the socket's address", () => {
    const ctx = (headers: Record<string, string>, remoteAddress?: string) =>
      ({ req: { header: (n: string) => headers[n.toLowerCase()] }, env: remoteAddress ? { incoming: { socket: { remoteAddress } } } : undefined }) as unknown as Context;
    expect(clientAddress(ctx({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }, "10.0.0.2"))).toBe("203.0.113.7");
    expect(clientAddress(ctx({ "x-real-ip": "198.51.100.4" }, "10.0.0.2"))).toBe("198.51.100.4");
    expect(clientAddress(ctx({}, "10.0.0.2"))).toBe("10.0.0.2");
    expect(clientAddress(ctx({}))).toBe("unknown");
  });

  it("allows N attempts per address and M per server in a window, then answers the wait", () => {
    let t = 1_000_000;
    setExchangeLimitsForTests({ perAddress: 2, global: 3, windowMs: 60_000, now: () => t });
    try {
      expect(takeExchangeAttempt("a")).toBe(0);
      expect(takeExchangeAttempt("a")).toBe(0);
      expect(takeExchangeAttempt("a")).toBe(60);
      t += 15_000;
      expect(takeExchangeAttempt("a")).toBe(45);
      expect(takeExchangeAttempt("b")).toBe(0);
      // the server's budget (3) is spent: refused attempts were not counted
      expect(takeExchangeAttempt("c")).toBe(45);
      t += 45_000;
      expect(takeExchangeAttempt("a")).toBe(0);
      expect(takeExchangeAttempt("c")).toBe(0);
    } finally {
      setExchangeLimitsForTests(null);
    }
  });
});

describe.skipIf(!DB)("Orb Cut Lite for Mac sign-in (Postgres)", () => {
  let srv: TestServer;
  let api: ReturnType<typeof apiClient>;
  const { at } = people("ds");

  beforeAll(async () => {
    srv = await startServer();
    api = apiClient(srv.base);
    // every request here comes from 127.0.0.1: the limiter gets its own test below
    setExchangeLimitsForTests({ perAddress: 10_000, global: 10_000 });
  });
  afterAll(async () => {
    setExchangeLimitsForTests(null);
    await srv?.close();
  });

  const db = async () => (await import("../../server/db")).query;
  const codeHash = (code: string) => createHash("sha256").update(code).digest("hex");

  async function makeCode(as: string, a = attempt(), device = "Studio Mac", port = 47_123) {
    const r = await api<CreateDesktopCodeResponse>("/api/desktop/codes", { as, body: { state: a.state, challenge: a.challenge, port, device } });
    return { ...r, a };
  }

  async function exchange(body: unknown, headers: Record<string, string> = {}) {
    const r = await fetch(`${srv.base}/api/desktop/exchange`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, headers: r.headers, text, body: (text ? JSON.parse(text) : null) as DesktopExchangeResponse & { code?: string; detail?: string } };
  }

  async function signIn(as: string, device = "Studio Mac") {
    const made = await makeCode(as, attempt(), device);
    expect(made.status).toBe(201);
    const r = await exchange({ code: made.body.code, state: made.a.state, verifier: made.a.verifier });
    expect(r.status, r.text).toBe(201);
    return r.body;
  }

  const withKey = (secret: string, path: string, init: RequestInit = {}) => fetch(srv.base + path, { ...init, headers: { authorization: `Bearer ${secret}`, ...(init.headers ?? {}) } });

  // ---------------------------------------------------------------- codes

  it("codes need a signed-in person: anonymous 401, a personal key 403 key_cannot_manage_keys", async () => {
    const maya = at("maya");
    const a = attempt();
    const anon = await api("/api/desktop/codes", { body: { state: a.state, challenge: a.challenge, port: 4000, device: "Mac" } });
    if (!process.env.DEV_USER_EMAIL) expect(anon.status).toBe(401);
    const key = await api<CreateApiKeyResponse>("/api/keys", { as: maya, body: { name: "script" } });
    const r = await withKey(key.body.secret, "/api/desktop/codes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ state: a.state, challenge: a.challenge, port: 4000, device: "Mac" }) });
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ code: "key_cannot_manage_keys" });
  });

  it("validates state, challenge, port and device (trimmed, 1-64 characters, no control characters)", async () => {
    const as = at("val");
    const a = attempt();
    const ok = { state: a.state, challenge: a.challenge, port: 4000, device: "Mac" };
    const bad = async (patch: Record<string, unknown>) => {
      const r = await api<{ code: string; detail: string }>("/api/desktop/codes", { as, body: { ...ok, ...patch } });
      expect(r.status, JSON.stringify(patch)).toBe(400);
      expect(r.body.code).toBe("bad_request");
      return r.body.detail;
    };
    expect(await bad({ state: "short-15-chars-" })).toMatch(/^state: /);
    expect(await bad({ state: `${"a".repeat(20)}!` })).toMatch(/^state: /);
    expect(await bad({ state: "a".repeat(129) })).toMatch(/^state: /);
    expect(await bad({ challenge: a.challenge.slice(1) })).toMatch(/^challenge: /);
    expect(await bad({ challenge: `${a.challenge.slice(0, 42)}=` })).toMatch(/^challenge: /);
    expect(await bad({ port: 1023 })).toMatch(/^port: /);
    expect(await bad({ port: 65_536 })).toMatch(/^port: /);
    expect(await bad({ port: 4000.5 })).toMatch(/^port: /);
    expect(await bad({ port: "4000" })).toMatch(/^port: /);
    expect(await bad({ device: "" })).toMatch(/^device: /);
    expect(await bad({ device: "   " })).toMatch(/^device: /);
    expect(await bad({ device: "M".repeat(65) })).toMatch(/^device: /);
    expect(await bad({ device: "Mac\nBook" })).toMatch(/^device: control characters/);
    expect(await bad({ device: "Mac\u0007" })).toMatch(/^device: /);
    expect(await bad({ device: "Mac\u202Eko" })).toMatch(/^device: /);
    await bad({ host: "evil.example" });
    expect(await bad({ device: undefined })).toMatch(/^device: /);
    // 64 characters after trimming is fine
    expect((await api("/api/desktop/codes", { as, body: { ...ok, device: `  ${"M".repeat(64)}  ` } })).status).toBe(201);
    const plain = await fetch(`${srv.base}/api/desktop/codes`, { method: "POST", headers: { "x-dev-user": as, "content-type": "text/plain" }, body: JSON.stringify(ok) });
    expect(plain.status).toBe(415);
  });

  it("answers a one-time code and the redirect to the app's loopback (always 127.0.0.1); stores only its hash", async () => {
    const as = at("redir");
    const before = Date.now();
    const made = await makeCode(as, attempt(), "Felipe’s MacBook Pro", 51_234);
    expect(made.status).toBe(201);
    const { code, redirect_url, expires_at } = made.body;
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const u = new URL(redirect_url);
    expect(u.protocol).toBe("http:");
    expect(u.hostname).toBe("127.0.0.1");
    expect(u.port).toBe("51234");
    expect(u.pathname).toBe("/auth/callback");
    expect([...u.searchParams.keys()]).toEqual(["code", "state"]);
    expect(u.searchParams.get("code")).toBe(code);
    expect(u.searchParams.get("state")).toBe(made.a.state);
    expect(redirect_url).toBe(`http://127.0.0.1:51234/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(made.a.state)}`);
    const ttl = Date.parse(expires_at) - before;
    expect(ttl).toBeGreaterThan((DESKTOP_CODE_TTL_S - 10) * 1000);
    expect(ttl).toBeLessThan((DESKTOP_CODE_TTL_S + 10) * 1000);
    // a forwarded host never changes where the code goes
    const forwarded = await api<CreateDesktopCodeResponse>("/api/desktop/codes", { as, body: { state: made.a.state, challenge: made.a.challenge, port: 51_234, device: "Mac" }, headers: { "x-forwarded-host": "evil.example" } });
    expect(new URL(forwarded.body.redirect_url).host).toBe("127.0.0.1:51234");

    const query = await db();
    const rows = await query<Record<string, unknown>>("select * from desktop_codes where owner_email = $1 and device = $2", [as, "Felipe’s MacBook Pro"]);
    expect(rows).toHaveLength(1);
    expect(rows[0].code_hash).toBe(codeHash(code));
    expect(JSON.stringify(rows[0])).not.toContain(code);
    expect(rows[0]).toMatchObject({ state: made.a.state, challenge: made.a.challenge, port: 51_234, used_at: null });
  });

  it("allows 10 codes per person per 10 minutes (429 too_many_codes with Retry-After)", async () => {
    const as = at("busy");
    for (let i = 0; i < 10; i++) expect((await makeCode(as)).status).toBe(201);
    const a = attempt();
    const r = await fetch(`${srv.base}/api/desktop/codes`, { method: "POST", headers: { "x-dev-user": as, "content-type": "application/json" }, body: JSON.stringify({ state: a.state, challenge: a.challenge, port: 4000, device: "Mac" }) });
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ code: "too_many_codes" });
    const wait = Number(r.headers.get("retry-after"));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(600);
    // someone else is not affected
    expect((await makeCode(at("calm"))).status).toBe(201);
    // the window moves on
    const query = await db();
    await query("update desktop_codes set created_at = created_at - interval '11 minutes' where owner_email = $1", [as]);
    expect((await makeCode(as)).status).toBe(201);
  });

  it("deletes codes a day past their expiry when a new one is made", async () => {
    const query = await db();
    const old = at("old");
    await query(
      `insert into desktop_codes (code_hash, owner_email, state, challenge, device, port, created_at, expires_at)
       values ($1, $2, 's', 'c', 'Mac', 4000, now() - interval '2 days', now() - interval '2 days'), ($3, $2, 's', 'c', 'Mac', 4000, now() - interval '1 hour', now() - interval '1 hour')`,
      [codeHash(`a${old}`), old, codeHash(`b${old}`)],
    );
    expect((await makeCode(at("cleaner"))).status).toBe(201);
    await vi.waitFor(async () => expect((await query("select 1 from desktop_codes where code_hash = $1", [codeHash(`a${old}`)])).length).toBe(0), { timeout: 3000, interval: 50 });
    // an hour-old one stays (for diagnosis) until it is a day old
    expect(await query("select 1 from desktop_codes where code_hash = $1", [codeHash(`b${old}`)])).toHaveLength(1);
  });

  // ---------------------------------------------------------------- exchange

  it("exchanges the code and verifier for a personal key that acts as its owner", async () => {
    const owner = at("ravi");
    const made = await makeCode(owner, attempt(), "  Studio Mac  ");
    const r = await exchange({ code: made.body.code, state: made.a.state, verifier: made.a.verifier });
    expect(r.status, r.text).toBe(201);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.body.secret).toMatch(/^ocl_[0-9A-Za-z]{40}$/);
    expect(r.body.email).toBe(owner);
    expect(r.body.name).toBe(nameFromEmail(owner));
    expect(r.body.key).toMatchObject({ name: desktopKeyName("Studio Mac"), prefix: r.body.secret.slice(0, 12), revoked_at: null });
    expect(r.body.key.name).toBe("Orb Cut Lite for Mac (Studio Mac)");

    const me = await withKey(r.body.secret, "/api/me");
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ email: owner, auth: "key" });
    const keys = await api<ApiKey[]>("/api/keys", { as: owner });
    expect(keys.body.map((k) => k.id)).toContain(r.body.key.id);
    expect(JSON.stringify(keys.body)).not.toContain(r.body.secret);
    const query = await db();
    const [row] = await query<{ used_at: Date | null }>("select used_at from desktop_codes where code_hash = $1", [codeHash(made.body.code)]);
    expect(row.used_at).not.toBeNull();
  });

  it("works once: a second exchange of the same code is invalid_code", async () => {
    const made = await makeCode(at("once"));
    const body = { code: made.body.code, state: made.a.state, verifier: made.a.verifier };
    expect((await exchange(body)).status).toBe(201);
    const again = await exchange(body);
    expect(again.status).toBe(400);
    expect(again.body).toEqual(INVALID);
  });

  it("refuses expired, unknown, malformed, wrong-state and wrong-verifier codes with one identical answer", async () => {
    const query = await db();
    const owner = at("tries");
    const answers: string[] = [];
    const refused = async (body: unknown) => {
      const r = await exchange(body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body).toEqual(INVALID);
      answers.push(r.text);
    };

    const expired = await makeCode(owner);
    await query("update desktop_codes set expires_at = now() - interval '1 second' where code_hash = $1", [codeHash(expired.body.code)]);
    await refused({ code: expired.body.code, state: expired.a.state, verifier: expired.a.verifier });

    const a = attempt();
    await refused({ code: randomBytes(32).toString("base64url"), state: a.state, verifier: a.verifier });
    await refused({ code: "not-a-code", state: a.state, verifier: a.verifier });
    await refused({ code: `${randomBytes(32).toString("base64url").slice(0, 42)}=`, state: a.state, verifier: a.verifier });

    const wrongState = await makeCode(owner);
    await refused({ code: wrongState.body.code, state: attempt().state, verifier: wrongState.a.verifier });
    // the code was burned by that attempt: the right state no longer helps
    await refused({ code: wrongState.body.code, state: wrongState.a.state, verifier: wrongState.a.verifier });

    const wrongVerifier = await makeCode(owner);
    await refused({ code: wrongVerifier.body.code, state: wrongVerifier.a.state, verifier: attempt().verifier });
    await refused({ code: wrongVerifier.body.code, state: wrongVerifier.a.state, verifier: wrongVerifier.a.verifier });

    // a malformed verifier or state never reaches the database (and burns nothing)
    const malformed = await makeCode(owner);
    await refused({ code: malformed.body.code, state: malformed.a.state, verifier: "short" });
    await refused({ code: malformed.body.code, state: "has spaces in it, nope", verifier: malformed.a.verifier });
    expect((await exchange({ code: malformed.body.code, state: malformed.a.state, verifier: malformed.a.verifier })).status).toBe(201);

    expect(new Set(answers).size).toBe(1);
    // a body that is not the contract's shape is a plain 400
    expect((await exchange({ code: malformed.body.code })).body.code).toBe("bad_request");
    expect((await exchange({ ...a, code: "x", extra: 1 })).body.code).toBe("bad_request");
  });

  it("refuses an owner outside the allowed domains (same answer)", async () => {
    const outsider = `someone.${people("x").tag}@example.com`;
    const made = await makeCode(outsider);
    expect(made.status).toBe(201);
    const r = await exchange({ code: made.body.code, state: made.a.state, verifier: made.a.verifier });
    expect(r.status).toBe(400);
    expect(r.body).toEqual(INVALID);
  });

  it("keeps one key per Mac: signing in again on the same Mac revokes the old key, another Mac keeps its own", async () => {
    const owner = at("twice");
    const first = await signIn(owner, "Studio Mac");
    const laptop = await signIn(owner, "Laptop");
    expect((await withKey(first.secret, "/api/me")).status).toBe(200);
    const second = await signIn(owner, "Studio Mac");
    expect(second.key.id).not.toBe(first.key.id);
    expect((await withKey(first.secret, "/api/me")).status).toBe(401);
    expect((await withKey(second.secret, "/api/me")).status).toBe(200);
    expect((await withKey(laptop.secret, "/api/me")).status).toBe(200);
    const keys = (await api<ApiKey[]>("/api/keys", { as: owner })).body;
    expect(keys.find((k) => k.id === first.key.id)?.revoked_at).toBeTruthy();
    expect(keys.filter((k) => k.name === desktopKeyName("Studio Mac") && !k.revoked_at).map((k) => k.id)).toEqual([second.key.id]);
  });

  it("follows the key limit (409 too_many_keys), except when it replaces the Mac's own key", async () => {
    const owner = at("full");
    const mac = await signIn(owner, "Studio Mac");
    for (let i = 1; i < MAX_KEYS; i++) expect((await api("/api/keys", { as: owner, body: { name: `k${i}` } })).status).toBe(201);
    // a new Mac does not fit
    const made = await makeCode(owner, attempt(), "Laptop");
    const r = await exchange({ code: made.body.code, state: made.a.state, verifier: made.a.verifier });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("too_many_keys");
    // the code was spent anyway
    expect((await exchange({ code: made.body.code, state: made.a.state, verifier: made.a.verifier })).status).toBe(400);
    // the Studio Mac signing in again swaps its key
    const again = await signIn(owner, "Studio Mac");
    expect((await withKey(mac.secret, "/api/me")).status).toBe(401);
    expect((await withKey(again.secret, "/api/me")).status).toBe(200);
  });

  it("rate-limits exchange attempts per client address and for the server (429 rate_limited with Retry-After)", async () => {
    let t = 5_000_000;
    setExchangeLimitsForTests({ perAddress: 3, global: 5, now: () => t });
    try {
      const a = attempt();
      const junk = { code: randomBytes(32).toString("base64url"), state: a.state, verifier: a.verifier };
      const from = (ip: string) => ({ "x-forwarded-for": `${ip}, 10.9.8.7` });
      for (let i = 0; i < 3; i++) expect((await exchange(junk, from("203.0.113.7"))).status).toBe(400);
      const limited = await exchange(junk, from("203.0.113.7"));
      expect(limited.status).toBe(429);
      expect(limited.body.code).toBe("rate_limited");
      expect(limited.headers.get("retry-after")).toBe("60");
      // another address still gets the rest of the server's budget, then the server's limit applies
      expect((await exchange(junk, from("203.0.113.8"))).status).toBe(400);
      expect((await exchange(junk, from("203.0.113.8"))).status).toBe(400);
      t += 20_000;
      const global = await exchange(junk, from("203.0.113.9"));
      expect(global.status).toBe(429);
      expect(global.headers.get("retry-after")).toBe("40");
      // a valid code is refused too while limited, and works once the window has passed
      const made = await makeCode(at("limited"));
      const body = { code: made.body.code, state: made.a.state, verifier: made.a.verifier };
      expect((await exchange(body, from("203.0.113.7"))).status).toBe(429);
      t += 40_000;
      expect((await exchange(body, from("203.0.113.7"))).status).toBe(201);
    } finally {
      setExchangeLimitsForTests({ perAddress: 10_000, global: 10_000 });
    }
  });

  it("refuses cross-site browser POSTs to both endpoints", async () => {
    const as = at("csrf");
    const a = attempt();
    const codes = await api("/api/desktop/codes", { as, body: { state: a.state, challenge: a.challenge, port: 4000, device: "Mac" }, headers: { origin: EVIL } });
    expect(codes.status).toBe(403);
    expect(codes.body).toMatchObject({ code: "cross_site" });
    const site = await api("/api/desktop/codes", { as, body: { state: a.state, challenge: a.challenge, port: 4000, device: "Mac" }, headers: { "sec-fetch-site": "cross-site" } });
    expect(site.status).toBe(403);
    const made = await makeCode(as);
    const ex = await exchange({ code: made.body.code, state: made.a.state, verifier: made.a.verifier }, { origin: EVIL });
    expect(ex.status).toBe(403);
    expect(ex.body.code).toBe("cross_site");
    // refused before anything else: the code still works for the app
    expect((await exchange({ code: made.body.code, state: made.a.state, verifier: made.a.verifier })).status).toBe(201);
  });

  // ---------------------------------------------------------------- DELETE /api/keys/self

  it("DELETE /api/keys/self revokes the key it is called with, and only that key", async () => {
    const owner = at("leaver");
    const mac = await signIn(owner);
    const other = await api<CreateApiKeyResponse>("/api/keys", { as: owner, body: { name: "scripts" } });
    const del = await withKey(mac.secret, "/api/keys/self", { method: "DELETE" });
    expect(del.status).toBe(204);
    expect((await withKey(mac.secret, "/api/me")).status).toBe(401);
    expect((await withKey(mac.secret, "/api/keys/self", { method: "DELETE" })).status).toBe(401);
    expect((await withKey(other.body.secret, "/api/me")).status).toBe(200);
    const keys = (await api<ApiKey[]>("/api/keys", { as: owner })).body;
    expect(keys.find((k) => k.id === mac.key.id)?.revoked_at).toBeTruthy();
    expect(keys.find((k) => k.id === other.body.key.id)?.revoked_at).toBeNull();
  });

  it("DELETE /api/keys/self is 400 not_a_key for a sign-in session, 401 anonymously", async () => {
    const r = await api<{ code: string; detail: string }>("/api/keys/self", { method: "DELETE", as: at("sso") });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ code: "not_a_key", detail: "Only a personal key can revoke itself; sign-in sessions manage keys at /settings/keys." });
    if (!process.env.DEV_USER_EMAIL) expect((await api("/api/keys/self", { method: "DELETE" })).status).toBe(401);
    // and /api/keys/:id still answers ids
    expect((await api("/api/keys/00000000-0000-4000-8000-000000000000", { method: "DELETE", as: at("sso") })).status).toBe(404);
  });

  // ---------------------------------------------------------------- /api/collab

  /** status of a raw upgrade (101 when it opened; 0 when the server dropped it) */
  function upgradeStatus(path: string, opts: { origin?: string; headers?: Record<string, string> } = {}): Promise<number> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`${srv.base.replace("http", "ws")}${path}`, { ...(opts.origin ? { origin: opts.origin } : {}), headers: opts.headers ?? {} });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => {
        resolve(101);
        ws.close();
      });
      ws.on("error", () => resolve(0));
    });
  }

  it("serves the live doc at /api/collab too: a key syncs there; cross-site 403; unauthenticated 401", async () => {
    const owner = at("live");
    const cut = await createCut(api, owner, "Over /api");
    const mac = await signIn(owner);
    const bearer = { authorization: `Bearer ${mac.secret}` };
    expect(await upgradeStatus("/api/collab", { headers: bearer })).toBe(101);
    expect(await upgradeStatus("/api/collab/", { headers: bearer })).toBe(101);
    expect(await upgradeStatus(`/api/collab?as=${encodeURIComponent(owner)}`)).toBe(101);
    expect(await upgradeStatus("/api/collab", { origin: EVIL, headers: bearer })).toBe(403);
    expect(await upgradeStatus("/api/collab", { headers: { ...bearer, "sec-fetch-site": "cross-site" } })).toBe(403);
    expect(await upgradeStatus("/api/collab", { origin: srv.base, headers: { ...bearer, "sec-fetch-site": "same-origin" } })).toBe(101);
    if (!process.env.DEV_USER_EMAIL) expect(await upgradeStatus("/api/collab")).toBe(401);
    expect(await upgradeStatus("/api/collab", { headers: { authorization: `Bearer ocl_${"x".repeat(40)}` } })).toBe(401);
    // nothing else under /api upgrades
    expect(await upgradeStatus("/api/collabx", { headers: bearer })).toBe(0);
    expect(await upgradeStatus("/api/cuts", { headers: bearer })).toBe(0);

    // a Hocuspocus client with the key syncs at /api/collab
    class KeyedWs extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers: bearer });
      }
    }
    const doc = new Y.Doc();
    const closes: number[] = [];
    const p = new HocuspocusProvider({ url: `${srv.base.replace("http", "ws")}/api/collab`, name: `cut:${cut.id}`, document: doc, WebSocketPolyfill: KeyedWs, delay: 200, minDelay: 200, maxDelay: 500 } as never);
    p.on("close", (e: { event: { code: number } }) => closes.push(e.event?.code));
    try {
      await waitFor(() => p.isSynced, 6000, `the keyed client to sync at /api/collab (closes ${closes.join(",")})`);
      expect(readInfo(doc).name).toBe("Over /api");
      const { connectionsOf } = await import("../../server/collab");
      expect(connectionsOf(cut.id).map((c) => c.email)).toContain(owner);

      // the app signs out: its key revokes itself and the live socket closes (4403)
      expect((await withKey(mac.secret, "/api/keys/self", { method: "DELETE" })).status).toBe(204);
      await waitFor(() => closes.includes(4403), 4000, "the keyed socket to close with 4403");
      await waitFor(() => connectionsOf(cut.id).every((c) => c.email !== owner), 4000, "the server to drop the connection");
      await sleep(300);
      expect(connectionsOf(cut.id).filter((c) => c.email === owner)).toHaveLength(0);
      expect(await upgradeStatus("/api/collab", { headers: bearer })).toBe(401);
    } finally {
      p.destroy();
      doc.destroy();
    }
  });

  it("closes the replaced key's live /api/collab socket when the Mac signs in again", async () => {
    const owner = at("swap");
    const cut = await createCut(api, owner, "Swap");
    const first = await signIn(owner, "Studio Mac");
    class KeyedWs extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers: { authorization: `Bearer ${first.secret}` } });
      }
    }
    const doc = new Y.Doc();
    const closes: number[] = [];
    const p = new HocuspocusProvider({ url: `${srv.base.replace("http", "ws")}/api/collab`, name: `cut:${cut.id}`, document: doc, WebSocketPolyfill: KeyedWs, delay: 200, minDelay: 200, maxDelay: 500 } as never);
    p.on("close", (e: { event: { code: number } }) => closes.push(e.event?.code));
    try {
      await waitFor(() => p.isSynced, 6000, "the keyed client to sync");
      await signIn(owner, "Studio Mac");
      await waitFor(() => closes.includes(4403), 4000, "the old key's socket to close with 4403");
    } finally {
      p.destroy();
      doc.destroy();
    }
  });
});
