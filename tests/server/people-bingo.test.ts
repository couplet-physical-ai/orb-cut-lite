/**
 * Identity enrichment from Bingo (server/people.ts): exact-email lookups against a local fake
 * Bingo, claim precedence, the found / not-found caches and their TTLs, fail-open when Bingo is
 * down, slow or refuses the key, no calls without a key, the photo-host allowlist + CSP, and (with
 * Postgres) the enriched person in /api/me, the users row, members lists, people search and live
 * presence. Never the real Bingo: BINGO_API_KEY / BINGO_URL point at the fake.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Cut, Me, Member, PersonHit } from "../../shared/protocol";
import { nameFromEmail } from "../../shared/protocol/common";
import { applyProfile, enrichCaller, enrichPeople, imgSrcPolicy, photoUrl, profilesFor, profileTuning, resetProfileCache } from "../../server/people";
import { resolveCaller, type Caller } from "../../server/auth";
import { apiClient, createCut, openClient, people, sleep, startServer, waitFor, type TestServer } from "./collab-helpers";

const PHOTO = (id: string) => `https://lightspeed-photos.share.exowatt.com/api/public/photos/${id}/512.jpg`;
const TUNING = { ...profileTuning };

type Rec = { method: string; url: string; auth: string | undefined; bytes: number };

/** a fake Bingo: by-email lookups from `directory`; `mode` fails, slows or refuses them */
function fakeBingo() {
  const directory = new Map<string, Record<string, unknown>>();
  const seen: Rec[] = [];
  const state = { mode: "ok" as "ok" | "fail" | "slow" | "auth" | "other", delayMs: 600 };
  const server: Server = createServer((req: IncomingMessage, res) => {
    let bytes = 0;
    req.on("data", (c: Buffer) => (bytes += c.length));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, bytes });
      const u = new URL(req.url ?? "/", "http://x");
      const m = /^\/api\/v1\/people\/by-email\/([^/]+)$/.exec(u.pathname);
      if (state.mode === "fail") return void res.writeHead(500).end("boom");
      if (state.mode === "auth") return void res.writeHead(401, { "content-type": "application/json" }).end('{"detail":"bad key"}');
      const send = () => {
        if (!m) return void res.writeHead(404).end();
        const email = decodeURIComponent(m[1]).toLowerCase();
        const p = directory.get(email);
        if (state.mode === "other") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ email: "someone.else@exowatt.com", name: "Someone Else" }));
        if (!p) return void res.writeHead(404, { "content-type": "application/json" }).end('{"detail":"Person not found"}');
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "1", status: "ACTIVE", ...p, email }));
      };
      if (state.mode === "slow") setTimeout(send, state.delayMs);
      else send();
    });
  });
  return {
    directory,
    seen,
    state,
    server,
    lookups: () => seen.filter((s) => s.url.startsWith("/api/v1/people/by-email/")),
    async listen(): Promise<string> {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const saved = { key: process.env.BINGO_API_KEY, url: process.env.BINGO_URL, hosts: process.env.BINGO_PHOTO_HOSTS };
function restoreEnv() {
  for (const [k, v] of [
    ["BINGO_API_KEY", saved.key],
    ["BINGO_URL", saved.url],
    ["BINGO_PHOTO_HOSTS", saved.hosts],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const caller = (email: string, extra: Partial<Caller> = {}): Caller => ({ email, name: email.split("@")[0], picture: null, auth: "dev", nameSource: "email", pictureSource: null, ...extra });

describe("Bingo profiles (fake Bingo)", () => {
  const bingo = fakeBingo();
  let base = "";

  beforeAll(async () => {
    base = await bingo.listen();
  });
  afterAll(async () => {
    await bingo.close();
    restoreEnv();
  });
  beforeEach(() => {
    process.env.BINGO_API_KEY = "test-bingo-key";
    process.env.BINGO_URL = base;
    resetProfileCache();
    Object.assign(profileTuning, TUNING);
    bingo.seen.length = 0;
    bingo.state.mode = "ok";
    bingo.directory.clear();
    bingo.directory.set("maya.ortiz@exowatt.com", { name: "Maya Ortiz-Reyes", picture: PHOTO("maya") });
  });
  afterEach(() => {
    Object.assign(profileTuning, TUNING);
    resetProfileCache();
  });

  it("no key: no calls, people unchanged", async () => {
    delete process.env.BINGO_API_KEY;
    const c = caller("maya.ortiz@exowatt.com", { name: "Maya Ortiz" });
    expect(await enrichCaller(c)).toBe(c);
    expect((await profilesFor(["maya.ortiz@exowatt.com"])).size).toBe(0);
    const list = [{ email: "maya.ortiz@exowatt.com", name: "Maya Ortiz", picture: null }];
    expect(await enrichPeople(list)).toEqual(list);
    process.env.BINGO_API_KEY = "   ";
    expect(await enrichCaller(c)).toBe(c);
    expect(bingo.seen).toHaveLength(0);
  });

  it("looks the person up by exact email: a GET with the email in the path and the Bearer key, nothing else", async () => {
    const out = await enrichCaller(caller("Maya.Ortiz@Exowatt.com".toLowerCase(), { name: "Maya Ortiz" }));
    expect(out).toMatchObject({ name: "Maya Ortiz-Reyes", picture: PHOTO("maya"), nameSource: "bingo", pictureSource: "bingo" });
    expect(bingo.seen).toHaveLength(1);
    expect(bingo.seen[0]).toMatchObject({ method: "GET", url: "/api/v1/people/by-email/maya.ortiz%40exowatt.com", auth: "Bearer test-bingo-key", bytes: 0 });
    // case-insensitive: the same cached person
    expect((await profilesFor(["MAYA.ORTIZ@EXOWATT.COM"])).get("maya.ortiz@exowatt.com")?.name).toBe("Maya Ortiz-Reyes");
    expect(bingo.seen).toHaveLength(1);
  });

  it("an answer for another email counts as not found; other domains are never asked", async () => {
    bingo.state.mode = "other";
    expect((await enrichCaller(caller("maya.ortiz@exowatt.com", { name: "Maya Ortiz" }))).name).toBe("Maya Ortiz");
    expect((await profilesFor(["x@gmail.com", "not-an-email", "a@b@exowatt.com"])).size).toBe(0);
    expect(bingo.lookups().map((s) => s.url)).toEqual(["/api/v1/people/by-email/maya.ortiz%40exowatt.com"]);
  });

  it("a verified name claim is never replaced (the photo still fills in); a claim photo is kept", async () => {
    const claimed = await enrichCaller(caller("maya.ortiz@exowatt.com", { name: "Maya O.", nameSource: "claim" }));
    expect(claimed).toMatchObject({ name: "Maya O.", nameSource: "claim", picture: PHOTO("maya"), pictureSource: "bingo" });
    const both = caller("maya.ortiz@exowatt.com", { name: "Maya O.", nameSource: "claim", picture: "https://lh3.googleusercontent.com/a/x", pictureSource: "claim" });
    bingo.seen.length = 0;
    expect(await enrichCaller(both)).toBe(both);
    expect(bingo.seen).toHaveLength(0); // nothing to fill: no lookup at all
    // a caller without sources: a non-email-derived name is treated as a claim
    expect((await enrichCaller({ email: "maya.ortiz@exowatt.com", name: "Mayita", picture: null, auth: "key" })).name).toBe("Mayita");
  });

  it("caches found people for foundMs (stale served while one refresh runs: renames propagate)", async () => {
    const c = caller("maya.ortiz@exowatt.com", { name: "Maya Ortiz" });
    expect((await enrichCaller(c)).name).toBe("Maya Ortiz-Reyes");
    for (let i = 0; i < 5; i++) await enrichCaller(c);
    expect(bingo.lookups()).toHaveLength(1);
    // rename in Bingo; past the TTL the old name is served at once and the refresh brings the new one
    bingo.directory.set("maya.ortiz@exowatt.com", { name: "Maya Reyes", picture: PHOTO("maya2") });
    profileTuning.foundMs = 30;
    await sleep(60);
    expect((await enrichCaller(c)).name).toBe("Maya Ortiz-Reyes");
    await waitFor(() => bingo.lookups().length === 2, 2000, "refresh");
    profileTuning.foundMs = TUNING.foundMs;
    await waitFor(async () => (await enrichCaller(c)).name === "Maya Reyes", 2000, "renamed");
    expect((await enrichCaller(c)).picture).toBe(PHOTO("maya2"));
  });

  it("caches not-found people for missingMs, then asks again", async () => {
    const c = caller("new.hire@exowatt.com", { name: "New Hire" });
    expect(await enrichCaller(c)).toEqual(c);
    expect(await enrichCaller(c)).toEqual(c);
    expect(bingo.lookups()).toHaveLength(1);
    bingo.directory.set("new.hire@exowatt.com", { name: "Nadia Hirsch", picture: null });
    profileTuning.missingMs = 20;
    await sleep(40);
    expect(await enrichCaller(c)).toMatchObject({ name: "Nadia Hirsch", picture: null, nameSource: "bingo" });
    expect(bingo.lookups()).toHaveLength(2);
  });

  it("fails open when Bingo is down (and backs off), refuses the key, or is slow (capped wait, cache filled later)", async () => {
    const c = caller("maya.ortiz@exowatt.com", { name: "Maya Ortiz" });
    bingo.state.mode = "fail";
    expect(await enrichCaller(c)).toEqual(c);
    expect(await enrichCaller(c)).toEqual(c);
    expect(bingo.seen).toHaveLength(1); // backing off: not asked again
    resetProfileCache();
    bingo.seen.length = 0;
    bingo.state.mode = "auth";
    expect(await enrichCaller(c)).toEqual(c);
    expect(await enrichCaller(c)).toEqual(c);
    expect(bingo.seen).toHaveLength(1);
    resetProfileCache();
    bingo.seen.length = 0;
    bingo.state.mode = "slow";
    bingo.state.delayMs = 400;
    profileTuning.waitMs = 80;
    const t0 = Date.now();
    expect(await enrichCaller(c)).toEqual(c);
    expect(Date.now() - t0).toBeLessThan(350);
    // the lookup kept going: the next request has the name
    await waitFor(async () => (await enrichCaller(c)).name === "Maya Ortiz-Reyes", 3000, "late answer cached");
    expect(bingo.lookups()).toHaveLength(1);
    // a lookup slower than the fetch timeout fails open too
    resetProfileCache();
    profileTuning.fetchTimeoutMs = 100;
    bingo.state.delayMs = 400;
    expect(await enrichCaller(c)).toEqual(c);
  });

  it("dedupes concurrent lookups and caps how many run at once", async () => {
    bingo.state.mode = "slow";
    bingo.state.delayMs = 50;
    profileTuning.concurrency = 2;
    const emails = Array.from({ length: 6 }, (_, i) => `p${i}@exowatt.com`);
    for (const e of emails) bingo.directory.set(e, { name: `Person ${e[1]}`, picture: null });
    const [a, b] = await Promise.all([profilesFor(emails, 2000), profilesFor(emails, 2000)]);
    expect(a.size).toBe(6);
    expect(b.size).toBe(6);
    expect(bingo.lookups()).toHaveLength(6);
  });

  it("enrichPeople: Bingo's name over an email-derived one, Bingo's photo when none; stored names stay", async () => {
    const list = [
      { email: "maya.ortiz@exowatt.com", name: "Maya Ortiz", picture: null }, // nameFromEmail
      { email: "maya.ortiz@exowatt.com", name: "Maya From Claim", picture: null },
      { email: "maya.ortiz@exowatt.com", name: "Maya Ortiz", picture: "https://lh3.googleusercontent.com/a/y" },
      { email: "nobody@exowatt.com", name: "Nobody", picture: null },
    ];
    expect(await enrichPeople(list)).toEqual([
      { email: "maya.ortiz@exowatt.com", name: "Maya Ortiz-Reyes", picture: PHOTO("maya") },
      { email: "maya.ortiz@exowatt.com", name: "Maya From Claim", picture: PHOTO("maya") },
      { email: "maya.ortiz@exowatt.com", name: "Maya Ortiz-Reyes", picture: "https://lh3.googleusercontent.com/a/y" },
      { email: "nobody@exowatt.com", name: "Nobody", picture: null },
    ]);
    expect(applyProfile(list[1], undefined)).toBe(list[1]);
  });

  it("only photo URLs from the photo hosts are kept; the CSP allows exactly those for img-src", () => {
    expect(photoUrl(PHOTO("a"))).toBe(PHOTO("a"));
    expect(photoUrl("https://avatars.slack-edge.com/2024/x_512.jpg")).toBeTruthy();
    expect(photoUrl("https://secure.gravatar.com/avatar/abc")).toBeTruthy();
    expect(photoUrl("https://lh3.googleusercontent.com/a/x")).toBeTruthy();
    for (const bad of ["http://lightspeed-photos.share.exowatt.com/p.jpg", "https://evil.example/p.jpg", "https://lightspeed-photos.share.exowatt.com.evil.io/p.jpg", "javascript:alert(1)", "https://u:p@secure.gravatar.com/x", "https://googleusercontent.com/x", ""])
      expect(photoUrl(bad), bad).toBeNull();
    process.env.BINGO_PHOTO_HOSTS = "photos.example.org, *.cdn.example.net, not a host";
    expect(photoUrl("https://photos.example.org/x.png")).toBeTruthy();
    expect(photoUrl("https://a.cdn.example.net/x.png")).toBeTruthy();
    const csp = imgSrcPolicy();
    expect(csp).toBe(
      "img-src 'self' data: blob: https://lightspeed-photos.share.exowatt.com https://avatars.slack-edge.com https://secure.gravatar.com https://*.googleusercontent.com https://photos.example.org https://*.cdn.example.net",
    );
    expect(csp).not.toMatch(/\s(\*|https:)(\s|$)/);
    delete process.env.BINGO_PHOTO_HOSTS;
  });

  it("resolveCaller enriches dev identities (and they work without Bingo)", async () => {
    const as = (q: string) => resolveCaller(new Headers(), new URL(`http://localhost/api/me?as=${encodeURIComponent(q)}`));
    expect(await as("maya.ortiz@exowatt.com")).toMatchObject({ email: "maya.ortiz@exowatt.com", name: "Maya Ortiz-Reyes", picture: PHOTO("maya"), auth: "dev" });
    delete process.env.BINGO_API_KEY;
    resetProfileCache();
    expect(await as("maya.ortiz@exowatt.com")).toMatchObject({ email: "maya.ortiz@exowatt.com", name: "Maya Ortiz", picture: null, auth: "dev" });
    process.env.BINGO_API_KEY = "test-bingo-key";
    bingo.state.mode = "fail";
    expect(await as("maya.ortiz@exowatt.com")).toMatchObject({ name: "Maya Ortiz", picture: null });
  });
});

const DB = !!process.env.DATABASE_URL;

describe.skipIf(!DB)("Bingo names everywhere people are shown (Postgres)", () => {
  const bingo = fakeBingo();
  let srv: TestServer;
  let api: ReturnType<typeof apiClient>;
  const { tag, at } = people("bg");
  const felipe = at("felipe");
  const claimed = at("claire");
  const member = at("never.signed");
  const viewer = at("vera");

  beforeAll(async () => {
    process.env.BINGO_API_KEY = "test-bingo-key";
    process.env.BINGO_URL = await bingo.listen();
    srv = await startServer();
    api = apiClient(srv.base);
  });
  afterAll(async () => {
    await srv?.close();
    await bingo.close();
    restoreEnv();
  });
  beforeEach(async () => {
    process.env.BINGO_API_KEY = "test-bingo-key";
    resetProfileCache();
    Object.assign(profileTuning, TUNING);
    bingo.state.mode = "ok";
    bingo.directory.clear();
    bingo.directory.set(felipe, { name: `Felipe Arce ${tag}`, picture: PHOTO("felipe") });
    bingo.directory.set(claimed, { name: "Claire From Bingo", picture: PHOTO("claire") });
    bingo.directory.set(member, { name: `Nev Signed ${tag}`, picture: PHOTO("nev") });
  });

  async function userRow(email: string) {
    const { maybeOne } = await import("../../server/db");
    return maybeOne<{ name: string; picture: string | null; name_source: string | null; picture_source: string | null }>(
      "select name, picture, name_source, picture_source from users where email = $1",
      [email],
    );
  }

  it("/api/me shows Bingo's name and photo, and the users row stores them", async () => {
    const me = await api<Me>("/api/me", { as: felipe });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ email: felipe, name: `Felipe Arce ${tag}`, picture: PHOTO("felipe"), auth: "dev" });
    await waitFor(async () => (await userRow(felipe))?.name_source === "bingo", 3000, "users row");
    expect(await userRow(felipe)).toEqual({ name: `Felipe Arce ${tag}`, picture: PHOTO("felipe"), name_source: "bingo", picture_source: "bingo" });
    // a rename reaches the row as soon as the cache refreshes (no 5-minute throttle on a change)
    bingo.directory.set(felipe, { name: `Felipe A. ${tag}`, picture: PHOTO("felipe") });
    resetProfileCache();
    expect((await api<Me>("/api/me", { as: felipe })).body.name).toBe(`Felipe A. ${tag}`);
    await waitFor(async () => (await userRow(felipe))?.name === `Felipe A. ${tag}`, 3000, "renamed row");
  });

  it("Bingo down: the email-derived name, nothing stored over the known one", async () => {
    bingo.state.mode = "fail";
    const me = await api<Me>("/api/me", { as: felipe });
    expect(me.body.name).toBe(nameFromEmail(felipe));
    await sleep(100);
    expect((await userRow(felipe))?.name_source).toBe("bingo"); // the stored Bingo name stays
  });

  it("a stored claim name is never replaced by Bingo's (the photo still fills in)", async () => {
    const { touchUser } = await import("../../server/auth");
    await touchUser({ email: claimed, name: "Claire Claimed", picture: null, auth: "sso", nameSource: "claim", pictureSource: null });
    await touchUser({ email: claimed, name: "Claire From Bingo", picture: PHOTO("claire"), auth: "key", nameSource: "bingo", pictureSource: "bingo" });
    expect(await userRow(claimed)).toEqual({ name: "Claire Claimed", picture: PHOTO("claire"), name_source: "claim", picture_source: "bingo" });
    // a legacy row (no source) with a real name counts as a claim too
    const { query } = await import("../../server/db");
    const legacy = at("legacy");
    await query("insert into users (email, name) values ($1, 'Legacy Name')", [legacy]);
    await touchUser({ email: legacy, name: "Bingo Name", picture: null, auth: "dev", nameSource: "bingo", pictureSource: null });
    expect((await userRow(legacy))?.name).toBe("Legacy Name");
    // an email-derived legacy name is replaced
    const placeholder = at("place.holder");
    await query("insert into users (email, name) values ($1, $2)", [placeholder, nameFromEmail(placeholder)]);
    await touchUser({ email: placeholder, name: "Pat Holder", picture: null, auth: "dev", nameSource: "bingo", pictureSource: null });
    expect(await userRow(placeholder)).toMatchObject({ name: "Pat Holder", name_source: "bingo" });
  });

  it("members lists, cut cards, people search and live presence use the enriched person", async () => {
    const cut: Cut = await createCut(api, felipe, "Bingo names");
    expect(cut.owner).toMatchObject({ email: felipe, name: `Felipe Arce ${tag}`, picture: PHOTO("felipe") });
    const put = await api<Member[]>(`/api/cuts/${cut.id}/members`, { method: "PUT", as: felipe, body: { members: [{ email: member, role: "editor" }, { email: viewer, role: "viewer" }] } });
    expect(put.status).toBe(200);
    // the member never signed in: no users row, Bingo's name all the same
    expect(await userRow(member)).toBeNull();
    const members = await api<Member[]>(`/api/cuts/${cut.id}/members`, { as: viewer });
    const byEmail = Object.fromEntries(members.body.map((m) => [m.email, m]));
    expect(byEmail[felipe]).toMatchObject({ name: `Felipe Arce ${tag}`, picture: PHOTO("felipe"), role: "owner" });
    expect(byEmail[member]).toMatchObject({ name: `Nev Signed ${tag}`, picture: PHOTO("nev"), role: "editor" });
    expect(byEmail[viewer]).toMatchObject({ name: nameFromEmail(viewer), picture: null }); // not in Bingo
    const cards = await api<Cut[]>("/api/cuts?scope=shared", { as: viewer });
    const card = cards.body.find((c) => c.id === cut.id)!;
    expect(card.owner).toMatchObject({ name: `Felipe Arce ${tag}`, picture: PHOTO("felipe") });
    expect(card.members?.find((m) => m.email === member)).toMatchObject({ name: `Nev Signed ${tag}` });
    // people search: users rows show the Bingo profile (cached), deduped by email
    await waitFor(async () => (await userRow(felipe))?.name === `Felipe Arce ${tag}`, 3000, "row back to Bingo's name");
    const hits = await api<PersonHit[]>(`/api/people?q=${encodeURIComponent(`felipe.${tag}`)}`, { as: viewer });
    expect(hits.body.filter((h) => h.email === felipe)).toEqual([{ email: felipe, name: `Felipe Arce ${tag}`, picture: PHOTO("felipe"), source: "users" }]);
    // live presence: the server rewrites the awareness user from the enriched caller
    const { presenceOf } = await import("../../server/collab");
    const client = openClient(srv.base, member, cut.id);
    try {
      await client.synced;
      client.present();
      const user = await waitFor(
        () => (presenceOf(cut.id) as { user?: { email: string; name: string; picture: string | null } }[]).find((s) => s.user?.email === member)?.user,
        4000,
        "presence",
      );
      expect(user).toMatchObject({ email: member, name: `Nev Signed ${tag}`, picture: PHOTO("nev"), kind: "human" });
    } finally {
      client.destroy();
    }
  });

  it("the SPA carries an img-src CSP for the photo hosts", async () => {
    const r = await fetch(`${srv.base}/`);
    if (r.status === 503) return; // web not built in this checkout
    expect(r.headers.get("content-security-policy")).toBe(imgSrcPolicy());
  });
});
