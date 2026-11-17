/**
 * Cuts endpoints (list scopes, get, PATCH, DELETE) with their auth matrix, live rename, and
 * archiving closing every live socket. Real Postgres (DATABASE_URL); skipped without it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Cut, CutSummary } from "../../shared/protocol";
import { COLLAB_CLOSE } from "../../shared/protocol";
import { readInfo } from "../../shared/ydoc";
import { threeClips } from "../model/helpers";
import { apiClient, createCut, openClient, people, startServer, waitFor, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;

describe.skipIf(!DB)("cuts endpoints (Postgres)", () => {
  let srv: TestServer;
  let api: ReturnType<typeof apiClient>;
  const { at } = people("cu");
  const owner = at("olga");
  const editor = at("eddie"); // member row: editor
  const viewer = at("vic"); // member row: viewer
  const general = at("gus"); // no row: general_access
  const stranger = at("sam"); // no row, used where general_access is none

  beforeAll(async () => {
    srv = await startServer();
    api = apiClient(srv.base);
  });
  afterAll(async () => {
    await srv?.close();
  });

  async function sharedCut(name: string, generalAccess: "edit" | "view" | "none" = "edit"): Promise<Cut> {
    const cut = await createCut(api, owner, name, threeClips());
    expect((await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: owner, body: { members: [{ email: editor, role: "editor" }, { email: viewer, role: "viewer" }] } })).status).toBe(200);
    if (generalAccess !== "edit") expect((await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: owner, body: { general_access: generalAccess } })).status).toBe(200);
    return cut;
  }

  it("lists mine / shared / all with role, member count, duration, newest first", async () => {
    const a = await sharedCut("List A");
    const b = await createCut(api, owner, "List B");
    // A was created first; renaming it bumps updated_at so it sorts first
    expect((await api(`/api/cuts/${a.id}`, { method: "PATCH", as: owner, body: { name: "List A2" } })).status).toBe(200);

    const mine = (await api<CutSummary[]>("/api/cuts?scope=mine", { as: owner })).body;
    const ids = mine.map((c) => c.id);
    expect(ids.indexOf(a.id)).toBeLessThan(ids.indexOf(b.id));
    const ma = mine.find((c) => c.id === a.id)!;
    expect(ma).toMatchObject({ name: "List A2", role: "owner", member_count: 3, duration_frames: 90, fps: 30, general_access: "edit" });
    expect(mine.find((c) => c.id === b.id)).toMatchObject({ role: "owner", member_count: 1, duration_frames: 0 });

    const shared = (await api<CutSummary[]>("/api/cuts?scope=shared", { as: editor })).body;
    expect(shared.find((c) => c.id === a.id)?.role).toBe("editor");
    expect(shared.map((c) => c.id)).not.toContain(b.id);
    expect((await api<CutSummary[]>("/api/cuts?scope=shared", { as: viewer })).body.find((c) => c.id === a.id)?.role).toBe("viewer");
    expect((await api<CutSummary[]>("/api/cuts?scope=mine", { as: editor })).body.map((c) => c.id)).not.toContain(a.id);

    // general access: visible under all, never under shared/mine
    const all = (await api<CutSummary[]>("/api/cuts?scope=all", { as: general })).body;
    expect(all.find((c) => c.id === a.id)?.role).toBe("editor");
    expect(all.find((c) => c.id === b.id)?.role).toBe("editor");
    expect((await api<CutSummary[]>("/api/cuts?scope=shared", { as: general })).body.map((c) => c.id)).not.toContain(a.id);
    await api(`/api/cuts/${b.id}`, { method: "PATCH", as: owner, body: { general_access: "view" } });
    expect((await api<CutSummary[]>("/api/cuts?scope=all", { as: general })).body.find((c) => c.id === b.id)?.role).toBe("viewer");
    await api(`/api/cuts/${b.id}`, { method: "PATCH", as: owner, body: { general_access: "none" } });
    expect((await api<CutSummary[]>("/api/cuts?scope=all", { as: general })).body.map((c) => c.id)).not.toContain(b.id);

    expect((await api("/api/cuts?scope=bogus", { as: owner })).status).toBe(400);
    expect((await api("/api/cuts")).status).toBe(401);
  });

  it("list cards carry the first 4 people (owner first) and how many have the cut open now", async () => {
    const cut = await sharedCut("Card people");
    const extra = [at("zed"), at("amy"), at("bea")];
    expect((await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: owner, body: { members: extra.map((email) => ({ email, role: "viewer" })) } })).status).toBe(200);
    const card = async (as: string) => (await api<CutSummary[]>("/api/cuts?scope=all", { as })).body.find((c) => c.id === cut.id)!;
    let c = await card(editor);
    expect(c.member_count).toBe(6);
    expect(c.members).toHaveLength(4);
    expect(c.members![0]).toMatchObject({ email: owner });
    for (const p of c.members!) expect(Object.keys(p).sort()).toEqual(["email", "name", "picture"]);
    // members by name after the owner (names default to the email's local part)
    const rest = c.members!.slice(1).map((p) => p.name.toLowerCase());
    expect(rest).toEqual([...rest].sort());
    expect(c.live).toBe(0);
    // two people open it (one of them twice): live counts people, not sockets
    const a = openClient(srv.base, editor, cut.id);
    const b = openClient(srv.base, viewer, cut.id);
    const a2 = openClient(srv.base, editor, cut.id);
    await Promise.all([a.synced, b.synced, a2.synced]);
    c = await card(owner);
    expect(c.live).toBe(2);
    a.destroy();
    a2.destroy();
    await waitFor(async () => (await card(owner)).live === 1, 3000, "live drops to 1");
    b.destroy();
    await waitFor(async () => (await card(owner)).live === 0, 3000, "live drops to 0");
    // a cut with only its owner: one card person
    const solo = await createCut(api, owner, "Card solo");
    expect((await api<CutSummary[]>("/api/cuts?scope=mine", { as: owner })).body.find((x) => x.id === solo.id)).toMatchObject({ member_count: 1, members: [{ email: owner }], live: 0 });
  });

  it("GET /api/cuts/:id: role and can_edit per person; 404 for strangers of a private cut", async () => {
    const cut = await sharedCut("Get", "none");
    const roleOf = async (who: string) => {
      const r = await api<Cut>(`/api/cuts/${cut.id}`, { as: who });
      return r.status === 200 ? [r.body.role, r.body.can_edit] : r.status;
    };
    expect(await roleOf(owner)).toEqual(["owner", true]);
    expect(await roleOf(editor)).toEqual(["editor", true]);
    expect(await roleOf(viewer)).toEqual(["viewer", false]);
    expect(await roleOf(stranger)).toBe(404);
    expect((await api(`/api/cuts/${cut.id}`)).status).toBe(401);
    await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: owner, body: { general_access: "view" } });
    expect(await roleOf(stranger)).toEqual(["viewer", false]);
    const r = await api<Cut>(`/api/cuts/${cut.id}`, { as: owner });
    expect(r.body.members.map((m) => [m.email, m.role])).toEqual([
      [owner, "owner"],
      [editor, "editor"],
      [viewer, "viewer"],
    ]);
    expect(r.body.member_count).toBe(3);
  });

  it("PATCH: name/description for editors+, general_access for the owner only", async () => {
    const cut = await sharedCut("Patch", "none");
    const patch = (as: string | undefined, body: unknown) => api<Cut & { code?: string }>(`/api/cuts/${cut.id}`, { method: "PATCH", as, body });
    expect((await patch(owner, { name: "By owner" })).body.name).toBe("By owner");
    expect((await patch(editor, { name: "By editor", description: "notes" })).body).toMatchObject({ name: "By editor", description: "notes", role: "editor" });
    expect((await patch(viewer, { name: "By viewer" })).status).toBe(403);
    expect((await patch(stranger, { name: "By stranger" })).status).toBe(404);
    expect((await patch(undefined, { name: "Anon" })).status).toBe(401);
    expect((await patch(editor, { general_access: "edit" })).status).toBe(403);
    expect((await patch(viewer, { general_access: "edit" })).status).toBe(403);
    expect((await patch(owner, { general_access: "bogus" })).status).toBe(400);
    expect((await patch(owner, { name: "   " })).status).toBe(400);
    // general_access edit: everyone at Exowatt edits, so a stranger may rename now
    expect((await patch(owner, { general_access: "edit" })).body.general_access).toBe("edit");
    expect((await patch(stranger, { name: "By anyone" })).body).toMatchObject({ name: "By anyone", role: "editor" });
    expect((await patch(stranger, { general_access: "none" })).status).toBe(403);
    // an empty patch changes nothing
    expect((await patch(owner, {})).body.name).toBe("By anyone");
  });

  it("PATCH renames live: connected clients see the new name in the doc's info", async () => {
    const cut = await sharedCut("Live name");
    const c = openClient(srv.base, viewer, cut.id);
    expect(await c.synced).toBe("readonly");
    expect(readInfo(c.doc).name).toBe("Live name");
    await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: editor, body: { name: "Renamed live", description: "d" } });
    await waitFor(() => readInfo(c.doc).name === "Renamed live", 2000, "live rename");
    expect(readInfo(c.doc).description).toBe("d");
    c.destroy();
  });

  it("DELETE: owner only; archives, closes every live socket, then the cut is gone", async () => {
    const cut = await sharedCut("Doomed");
    const a = openClient(srv.base, owner, cut.id);
    const e = openClient(srv.base, editor, cut.id);
    const v = openClient(srv.base, viewer, cut.id);
    expect(await a.synced).toBe("read-write");
    expect(await e.synced).toBe("read-write");
    expect(await v.synced).toBe("readonly");
    const { connectionsOf } = await import("../../server/collab");
    expect(connectionsOf(cut.id)).toHaveLength(3);

    expect((await api(`/api/cuts/${cut.id}`, { method: "DELETE", as: editor })).status).toBe(403);
    expect((await api(`/api/cuts/${cut.id}`, { method: "DELETE", as: viewer })).status).toBe(403);
    expect((await api(`/api/cuts/${cut.id}`, { method: "DELETE" })).status).toBe(401);
    const t0 = Date.now();
    expect((await api(`/api/cuts/${cut.id}`, { method: "DELETE", as: owner })).status).toBe(204);
    for (const c of [a, e, v]) {
      await waitFor(() => c.closes.some((x) => x.code === COLLAB_CLOSE.archived.code), 1500, `${c.email} socket closed`);
      expect(c.closes.find((x) => x.code === COLLAB_CLOSE.archived.code)?.reason).toBe(COLLAB_CLOSE.archived.reason);
      expect(c.denied).toContain(COLLAB_CLOSE.archived.reason);
    }
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(connectionsOf(cut.id)).toHaveLength(0);
    // the providers reconnect and are refused
    await waitFor(() => a.denied.includes("No such cut."), 4000, "reconnect refused");

    expect((await api(`/api/cuts/${cut.id}`, { as: owner })).status).toBe(404);
    expect((await api(`/api/cuts/${cut.id}/doc`, { as: owner })).status).toBe(404);
    expect((await api(`/api/cuts/${cut.id}`, { method: "DELETE", as: owner })).status).toBe(404);
    expect((await api<CutSummary[]>("/api/cuts?scope=mine", { as: owner })).body.map((c) => c.id)).not.toContain(cut.id);
    for (const c of [a, e, v]) c.destroy();
  });
});
