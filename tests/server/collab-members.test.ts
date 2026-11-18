/**
 * Members and sharing: the GET/PUT/DELETE members auth matrix, ownership transfer, live role
 * changes on open /collab connections (demotion -> read-only, removal -> socket closed, the
 * per-message re-check), and the people search (users + Bingo, with fallback). Real Postgres
 * (DATABASE_URL); skipped without it.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { moveClips, setClips } from "../../shared/model";
import type { Cut, Member, PersonHit } from "../../shared/protocol";
import { COLLAB_CLOSE } from "../../shared/protocol";
import { threeClips } from "../model/helpers";
import { apiClient, createCut, openClient, people, sleep, startServer, waitFor, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;

describe.skipIf(!DB)("members and sharing (Postgres)", () => {
  let srv: TestServer;
  let api: ReturnType<typeof apiClient>;
  const { tag, at } = people("me");
  const owner = at("olga");
  const editor = at("eddie");
  const viewer = at("vic");
  const general = at("gus");
  const newbie = at("nina");

  // never call the real directory from tests (the developer's shell may carry a real key)
  const savedBingo = { key: process.env.BINGO_API_KEY, url: process.env.BINGO_URL };

  beforeAll(async () => {
    delete process.env.BINGO_API_KEY;
    delete process.env.BINGO_URL;
    srv = await startServer();
    api = apiClient(srv.base);
  });
  afterAll(async () => {
    await srv?.close();
    if (savedBingo.key !== undefined) process.env.BINGO_API_KEY = savedBingo.key;
    if (savedBingo.url !== undefined) process.env.BINGO_URL = savedBingo.url;
  });

  async function sharedCut(name: string, generalAccess: "edit" | "view" | "none" = "none"): Promise<Cut> {
    const cut = await createCut(api, owner, name, threeClips());
    const put = await api<Member[]>(`/api/cuts/${cut.id}/members`, { method: "PUT", as: owner, body: { members: [{ email: editor, role: "editor" }, { email: viewer, role: "viewer" }] } });
    expect(put.status).toBe(200);
    if (generalAccess !== "edit") await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: owner, body: { general_access: generalAccess } });
    return cut;
  }
  const roles = (list: Member[]) => Object.fromEntries(list.map((m) => [m.email, m.role]));

  it("GET members: anyone who can see the cut; 404 / 401 otherwise", async () => {
    const cut = await sharedCut("Members get");
    for (const who of [owner, editor, viewer]) {
      const r = await api<Member[]>(`/api/cuts/${cut.id}/members`, { as: who });
      expect(r.status, who).toBe(200);
      expect(r.body[0]).toMatchObject({ email: owner, role: "owner" });
      expect(roles(r.body)).toEqual({ [owner]: "owner", [editor]: "editor", [viewer]: "viewer" });
    }
    expect((await api(`/api/cuts/${cut.id}/members`, { as: general })).status).toBe(404);
    expect((await api(`/api/cuts/${cut.id}/members`)).status).toBe(401);
    await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: owner, body: { general_access: "view" } });
    expect((await api(`/api/cuts/${cut.id}/members`, { as: general })).status).toBe(200);
  });

  it("PUT members: owner any change; editors only add new people; viewers and strangers refused", async () => {
    const cut = await sharedCut("Members put");
    const put = (as: string | undefined, body: unknown) => api<Member[] & { code?: string }>(`/api/cuts/${cut.id}/members`, { method: "PUT", as, body });
    // owner: single form, upsert, case-insensitive
    expect(roles((await put(owner, { email: newbie.toUpperCase(), role: "viewer" })).body)[newbie]).toBe("viewer");
    expect(roles((await put(owner, { email: newbie, role: "editor" })).body)[newbie]).toBe("editor");
    // editor: may add someone new as viewer/editor
    const added = at("ada");
    const r = await put(editor, { members: [{ email: added, role: "viewer" }] });
    expect(r.status).toBe(200);
    expect(r.body.find((m) => m.email === added)).toMatchObject({ role: "viewer", added_by: editor });
    // ...but not change existing people, nor hand the cut over
    expect((await put(editor, { email: viewer, role: "editor" })).status).toBe(403);
    expect((await put(editor, { email: owner, role: "viewer" })).status).toBe(403);
    expect((await put(editor, { email: at("zed"), role: "owner" })).status).toBe(403);
    expect((await put(viewer, { email: at("zed"), role: "viewer" })).status).toBe(403);
    expect((await put(general, { email: at("zed"), role: "viewer" })).status).toBe(404);
    expect((await put(undefined, { email: at("zed"), role: "viewer" })).status).toBe(401);
    // bad input
    expect((await put(owner, { email: `someone.${tag}@gmail.com`, role: "viewer" })).status).toBe(400);
    expect((await put(owner, { email: at("zed"), role: "admin" })).status).toBe(400);
    expect((await put(owner, { members: [] })).status).toBe(400);
    // the owner's own role can't be lowered here
    const self = await put(owner, { email: owner, role: "editor" });
    expect(self.status).toBe(400);
    expect(self.body.code).toBe("owner_required");
    expect((await put(owner, { email: owner, role: "owner" })).status).toBe(200);
  });

  it("hands ownership over: the new owner owns it, the old owner becomes an editor", async () => {
    const cut = await sharedCut("Handover");
    const r = await api<Member[]>(`/api/cuts/${cut.id}/members`, { method: "PUT", as: owner, body: { email: viewer, role: "owner" } });
    expect(r.status).toBe(200);
    expect(r.body[0]).toMatchObject({ email: viewer, role: "owner" });
    expect(roles(r.body)).toEqual({ [viewer]: "owner", [owner]: "editor", [editor]: "editor" });
    expect(r.body.filter((m) => m.role === "owner")).toHaveLength(1);
    expect((await api<Cut>(`/api/cuts/${cut.id}`, { as: owner })).body).toMatchObject({ role: "editor", owner: { email: viewer } });
    expect((await api<Cut>(`/api/cuts/${cut.id}`, { as: viewer })).body.role).toBe("owner");
    // owner-only actions moved with it
    expect((await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: owner, body: { general_access: "view" } })).status).toBe(403);
    expect((await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: viewer, body: { general_access: "view" } })).status).toBe(200);
    expect((await api(`/api/cuts/${cut.id}/members/${encodeURIComponent(viewer)}`, { method: "DELETE", as: viewer })).status).toBe(400);
    expect((await api(`/api/cuts?scope=mine`, { as: viewer })).body.map((c: { id: string }) => c.id)).toContain(cut.id);
    // and back
    const back = await api<Member[]>(`/api/cuts/${cut.id}/members`, { method: "PUT", as: viewer, body: { email: owner, role: "owner" } });
    expect(roles(back.body)).toEqual({ [owner]: "owner", [viewer]: "editor", [editor]: "editor" });
  });

  it("DELETE members: the owner removes anyone else; anyone removes themselves", async () => {
    const cut = await sharedCut("Members delete");
    const del = (who: string, as: string | undefined) => api<{ code?: string }>(`/api/cuts/${cut.id}/members/${encodeURIComponent(who)}`, { method: "DELETE", as });
    await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: owner, body: { email: newbie, role: "viewer" } });
    expect((await del(viewer, editor)).status).toBe(403);
    expect((await del(viewer, undefined)).status).toBe(401);
    expect((await del(viewer, general)).status).toBe(404);
    expect((await del(viewer, owner)).status).toBe(204);
    const missing = await del(viewer, owner);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("not_member");
    expect((await del(newbie, newbie)).status).toBe(204); // a viewer leaves
    expect((await del(editor, editor)).status).toBe(204); // an editor leaves
    const owned = await del(owner, owner);
    expect(owned.status).toBe(400);
    expect(owned.body.code).toBe("owner_required");
    expect(roles((await api<Member[]>(`/api/cuts/${cut.id}/members`, { as: owner })).body)).toEqual({ [owner]: "owner" });
  });

  it("demotion is live: the editor's connection turns read-only and its next update is refused", async () => {
    const cut = await sharedCut("Demote live");
    const o = openClient(srv.base, owner, cut.id);
    const e = openClient(srv.base, editor, cut.id);
    expect(await o.synced).toBe("read-write");
    expect(await e.synced).toBe("read-write");
    // while an editor: edits land
    e.edit((d) => moveClips(d, ["c_c"], 10), "moved C");
    await waitFor(() => o.timeline().clips.find((c) => c.id === "c_c")?.start === 70, 2000, "editor edit");

    expect((await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: owner, body: { email: editor, role: "viewer" } })).status).toBe(200);
    await waitFor(() => e.scopes.at(-1) === "readonly", 1000, "readonly scope pushed");
    const { connectionsOf } = await import("../../server/collab");
    expect(connectionsOf(cut.id).find((c) => c.email === editor)).toMatchObject({ role: "viewer", readOnly: true });
    // the next update is refused: nobody else sees it, the server doc does not change
    e.edit((d) => setClips(d, ["c_a"], { name: "Refused" }), "renamed A");
    await sleep(400);
    expect(e.timeline().clips.find((c) => c.id === "c_a")?.name).toBe("Refused");
    expect(o.timeline().clips.find((c) => c.id === "c_a")?.name).toBe("A");
    const { readCutDoc } = await import("../../server/collab");
    expect((await readCutDoc(cut.id)).clips.find((c) => c.id === "c_a")?.name).toBe("A");

    // promoted again: read-write, and edits land again (the server resyncs, so the client's
    // refused change reconciles too: Yjs updates of one client depend on each other)
    await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: owner, body: { email: editor, role: "editor" } });
    await waitFor(() => e.scopes.at(-1) === "read-write", 1000, "read-write scope pushed");
    e.edit((d) => moveClips(d, ["c_c"], 3), "moved C again");
    await waitFor(() => o.timeline().clips.find((c) => c.id === "c_c")?.start === 73, 2000, "edit after promotion");
    expect(o.timeline()).toEqual(e.timeline());
    o.destroy();
    e.destroy();
  });

  it("removal is live: the removed person's socket closes within a second", async () => {
    const cut = await sharedCut("Remove live", "none");
    const v = openClient(srv.base, viewer, cut.id);
    const e = openClient(srv.base, editor, cut.id);
    expect(await v.synced).toBe("readonly");
    await e.synced;
    const t0 = Date.now();
    expect((await api(`/api/cuts/${cut.id}/members/${encodeURIComponent(viewer)}`, { method: "DELETE", as: owner })).status).toBe(204);
    await waitFor(() => v.closes.some((c) => c.code === COLLAB_CLOSE.revoked.code), 1000, "viewer socket closed");
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(v.denied).toContain(COLLAB_CLOSE.revoked.reason);
    const { connectionsOf } = await import("../../server/collab");
    expect(connectionsOf(cut.id).map((c) => c.email)).toEqual([editor]);
    // reconnecting is refused; the editor was untouched
    await waitFor(() => v.denied.includes("No such cut."), 4000, "reconnect refused");
    expect(e.closes).toHaveLength(0);
    // an editor removing themselves from a general_access 'edit' cut keeps editing (access is the live role)
    await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: owner, body: { general_access: "edit" } });
    expect((await api(`/api/cuts/${cut.id}/members/${encodeURIComponent(editor)}`, { method: "DELETE", as: editor })).status).toBe(204);
    await sleep(300);
    expect(e.closes).toHaveLength(0);
    expect(connectionsOf(cut.id).find((c) => c.email === editor)).toMatchObject({ role: "editor", readOnly: false });
    v.destroy();
    e.destroy();
  });

  it("general_access changes apply live to people without a member row", async () => {
    const cut = await sharedCut("General live", "edit");
    const g = openClient(srv.base, general, cut.id);
    expect(await g.synced).toBe("read-write");
    await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: owner, body: { general_access: "view" } });
    await waitFor(() => g.scopes.at(-1) === "readonly", 1000, "readonly via general access");
    await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: owner, body: { general_access: "none" } });
    await waitFor(() => g.closes.some((c) => c.code === COLLAB_CLOSE.revoked.code), 1000, "closed via general access");
    g.destroy();
  });

  it("re-checks access on every message: a change made behind the API's back applies within ~1 s", async () => {
    const cut = await sharedCut("Recheck", "edit");
    const o = openClient(srv.base, owner, cut.id);
    const g = openClient(srv.base, general, cut.id);
    await o.synced;
    expect(await g.synced).toBe("read-write");
    const { query } = await import("../../server/db");
    await query("insert into cut_members (cut_id, email, role) values ($1, $2, 'viewer')", [cut.id, general]);
    await sleep(1100); // the role cache (accessTtlMs = 1 s) expires
    g.edit((d) => setClips(d, ["c_a"], { name: "Refused" }), "renamed A");
    await waitFor(() => g.scopes.at(-1) === "readonly", 1000, "readonly after re-check");
    await sleep(300);
    expect(o.timeline().clips.find((c) => c.id === "c_a")?.name).toBe("A");
    // and a revocation behind the API's back closes the socket on the next message
    await query("update cuts set general_access = 'none' where id = $1", [cut.id]);
    await query("delete from cut_members where cut_id = $1 and email = $2", [cut.id, general]);
    await sleep(1100);
    g.provider.setAwarenessField("frame", 12);
    await waitFor(() => g.closes.some((c) => c.code === COLLAB_CLOSE.revoked.code), 1500, "closed after re-check");
    o.destroy();
    g.destroy();
  });

  describe("GET /api/people", () => {
    let bingo: Server;
    let bingoUrl = "";
    let mode: "ok" | "fail" | "slow" = "ok";
    const seen: { auth?: string; url: string }[] = [];
    const bingoPeople = () => [
      { email: `Olga.Bingo.${tag}@exowatt.com`, name: "Olga Bingo", title: "Engineer", department: { name: "Software" }, status: "ACTIVE", picture: "https://lightspeed-photos.share.exowatt.com/p.png" },
      { email: `elsewhere.${tag}@exowatt.com`, name: "Elsewhere", status: "ACTIVE", picture: "https://x/p.png" },
      { email: owner, name: "Olga (dup)", status: "ACTIVE" },
      { email: `gone.${tag}@exowatt.com`, name: "Gone", status: "TERMINATED" },
      { email: `outside.${tag}@gmail.com`, name: "Outside", status: "ACTIVE" },
    ];

    beforeAll(async () => {
      bingo = createServer((req: IncomingMessage, res) => {
        // per-person profile lookups (server/people.ts, for every signed-in caller): nobody is known
        if (req.url?.startsWith("/api/v1/people/by-email/")) return void res.writeHead(404).end();
        seen.push({ auth: req.headers.authorization, url: req.url ?? "" });
        if (mode === "fail") {
          res.writeHead(500).end("boom");
          return;
        }
        const send = () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ people: bingoPeople() }));
        if (mode === "slow") setTimeout(send, 600);
        else send();
      });
      await new Promise<void>((r) => bingo.listen(0, "127.0.0.1", () => r()));
      bingoUrl = `http://127.0.0.1:${(bingo.address() as AddressInfo).port}`;
      // people who have signed in
      await api("/api/me", { as: owner });
      await api(`/api/cuts`, { as: owner });
      const { query } = await import("../../server/db");
      await query(`insert into users (email, name) values ($1, 'Olga Owner') on conflict (email) do update set name = 'Olga Owner'`, [owner]);
      await query(`insert into users (email, name) values ($1, 'Eddie Editor') on conflict (email) do update set name = 'Eddie Editor'`, [editor]);
    });
    afterEach(async () => {
      delete process.env.BINGO_API_KEY;
      delete process.env.BINGO_URL;
      const { resetPeopleCache, peopleTuning } = await import("../../server/routes/cuts");
      resetPeopleCache();
      peopleTuning.timeoutMs = 3000;
      mode = "ok";
    });
    afterAll(async () => {
      await new Promise<void>((r) => bingo.close(() => r()));
    });

    it("searches people who signed in (name or email); needs a caller", async () => {
      expect((await api("/api/people?q=olga")).status).toBe(401);
      const r = await api<PersonHit[]>(`/api/people?q=${encodeURIComponent(`olga.${tag}`)}`, { as: viewer });
      expect(r.status).toBe(200);
      expect(r.body).toEqual([{ email: owner, name: "Olga Owner", picture: null, source: "users" }]);
      expect((await api<PersonHit[]>(`/api/people?q=Eddie%20Editor`, { as: viewer })).body.map((p) => p.email)).toContain(editor);
      expect((await api<PersonHit[]>(`/api/people?q=${encodeURIComponent("%_")}`, { as: viewer })).body).toEqual([]);
      expect(seen).toHaveLength(0); // no key: Bingo is never called
    });

    it("empty or whitespace q: the caller's collaborators first, then recent users; never the caller, never Bingo", async () => {
      process.env.BINGO_API_KEY = "test-bingo-key";
      process.env.BINGO_URL = bingoUrl;
      seen.length = 0;
      await sharedCut("People suggestions");
      for (const q of ["", "%20", "%20%20%09", null]) {
        const r = await api<PersonHit[]>(q === null ? "/api/people" : `/api/people?q=${q}`, { as: viewer });
        expect(r.status, `q=${q}`).toBe(200);
        const emails = r.body.map((p) => p.email);
        expect(emails).not.toContain(viewer);
        // collaborators on the cuts the viewer is on come first (they share the most cuts)
        expect(emails.slice(0, 2).sort()).toEqual([editor, owner].sort());
        expect(r.body.every((p) => p.source === "users")).toBe(true);
        expect(r.body.length).toBeLessThanOrEqual(20);
      }
      expect(seen).toHaveLength(0);
      // someone who shares no cut still gets recent users (and the endpoint never 500s)
      const lonely = await api<PersonHit[]>("/api/people?q=%20", { as: newbie });
      expect(lonely.status).toBe(200);
      expect(lonely.body.map((p) => p.email)).not.toContain(newbie);
    });

    it("adds Bingo's active Exowatt people when BINGO_API_KEY is set (deduped, cached)", async () => {
      process.env.BINGO_API_KEY = "test-bingo-key";
      process.env.BINGO_URL = bingoUrl;
      seen.length = 0;
      const r = await api<PersonHit[]>(`/api/people?q=${encodeURIComponent(`olga.${tag}`)}`, { as: viewer });
      expect(r.status).toBe(200);
      // one hit per email; the directory's name / photo / title win for someone in both
      expect(r.body).toEqual([
        { email: owner, name: "Olga (dup)", picture: null, title: null, department: null, source: "users" },
        { email: `olga.bingo.${tag}@exowatt.com`, name: "Olga Bingo", picture: "https://lightspeed-photos.share.exowatt.com/p.png", title: "Engineer", department: "Software", source: "bingo" },
        // a photo outside the photo hosts (the CSP's img-src) is dropped
        { email: `elsewhere.${tag}@exowatt.com`, name: "Elsewhere", picture: null, title: null, department: null, source: "bingo" },
      ]);
      expect(seen).toHaveLength(1);
      expect(seen[0].auth).toBe("Bearer test-bingo-key");
      const u = new URL(seen[0].url, "http://x");
      expect(u.pathname).toBe("/api/v1/people");
      expect(Object.fromEntries(u.searchParams)).toEqual({ status: "ACTIVE", limit: "20", q: `olga.${tag}` });
      await api(`/api/people?q=${encodeURIComponent(`olga.${tag}`)}`, { as: viewer });
      expect(seen).toHaveLength(1); // cached
    });

    it("falls back to users when Bingo fails or is slow", async () => {
      process.env.BINGO_API_KEY = "test-bingo-key";
      process.env.BINGO_URL = bingoUrl;
      mode = "fail";
      const r = await api<PersonHit[]>(`/api/people?q=${encodeURIComponent(`olga.${tag}`)}`, { as: viewer });
      expect(r.status).toBe(200);
      expect(r.body.map((p) => p.source)).toEqual(["users"]);
      const { resetPeopleCache, peopleTuning } = await import("../../server/routes/cuts");
      resetPeopleCache();
      mode = "slow";
      peopleTuning.timeoutMs = 150;
      const t0 = Date.now();
      const slow = await api<PersonHit[]>(`/api/people?q=${encodeURIComponent(`olga.${tag}`)}`, { as: viewer });
      expect(Date.now() - t0).toBeLessThan(550);
      expect(slow.body.map((p) => p.source)).toEqual(["users"]);
    });
  });
});
