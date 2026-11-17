/**
 * /collab hardening: upgrade auth, document-name checks, awareness impersonation, the update and
 * document size caps, server-side merge repair (3 concurrent clients converge; the repair-leader
 * rule), server presence for agents, idle unload, and graceful shutdown flushing everything.
 * Real Postgres (DATABASE_URL); skipped without it.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { normalizeDoc, setClips, validateDoc, type CutDoc } from "../../shared/model";
import { COLLAB_CLOSE, SERVER_CLIENT_ID_MIN, type AwarenessState } from "../../shared/protocol";
import { readLog, ydocToCutDoc } from "../../shared/ydoc";
import { clip, doc as makeDoc } from "../model/helpers";
import { apiClient, createCut, openClient, people, sleep, startServer, waitFor, type TestClient, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;

/** A 0-30, B 50-80, C 100-130 on V1: each client's edit below is valid alone, not merged */
function gapped(): CutDoc {
  return makeDoc([clip({ id: "c_a", start: 0, name: "A" }), clip({ id: "c_b", start: 50, in: 30, out: 60, name: "B" }), clip({ id: "c_c", start: 100, in: 60, out: 90, name: "C" })]);
}

/** a forged awareness update: `state` for `clientId` at `clock` */
function forgedAwareness(clientId: number, clock: number, state: Record<string, unknown>): Uint8Array {
  const d = new Y.Doc();
  const a = new Awareness(d);
  a.states.delete(a.clientID);
  a.meta.delete(a.clientID);
  a.states.set(clientId, state);
  a.meta.set(clientId, { clock, lastUpdated: Date.now() });
  const u = encodeAwarenessUpdate(a, [clientId]);
  a.destroy();
  d.destroy();
  return u;
}

const valid = (d: CutDoc) => validateDoc(normalizeDoc(d)).ok;
const same = (cs: TestClient[]) => cs.every((c) => JSON.stringify(c.timeline()) === JSON.stringify(cs[0].timeline()));

describe.skipIf(!DB)("collab hardening (Postgres)", () => {
  let srv: TestServer;
  let api: ReturnType<typeof apiClient>;
  const { at } = people("ha");
  const alice = at("alice");
  const bob = at("bob");
  const carol = at("carol");
  const mallory = at("mallory");
  const viewer = at("vic");

  beforeAll(async () => {
    const { setCollabTuning } = await import("../../server/collab");
    setCollabTuning({ leaderGraceMs: 300, validateDelayMs: 50 });
    srv = await startServer();
    api = apiClient(srv.base);
  });
  afterAll(async () => {
    await srv?.close();
  });

  it("refuses unauthenticated upgrades with 401 before the socket opens", async () => {
    if (process.env.DEV_USER_EMAIL) return; // a dev default identity would authenticate anyone
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${srv.base.replace("http", "ws")}/collab`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => resolve(101));
      ws.on("error", () => {});
    });
    expect(status).toBe(401);
  });

  it("refuses documents that are not cut:<uuid>, and cuts that do not exist", async () => {
    const cut = await createCut(api, alice, "Names");
    const odd = openClient(srv.base, alice, cut.id, { name: "notes:shopping" });
    await expect(odd.synced).rejects.toThrow(/only cut:<uuid>/);
    const bad = openClient(srv.base, alice, cut.id, { name: "cut:not-a-uuid" });
    await expect(bad.synced).rejects.toThrow(/only cut:<uuid>/);
    const ghostId = randomUUID();
    const ghost = openClient(srv.base, alice, ghostId);
    await expect(ghost.synced).rejects.toThrow("No such cut.");
    const { query } = await import("../../server/db");
    expect(await query("select 1 from ydocs where name = $1", [`cut:${ghostId}`])).toHaveLength(0);
    for (const c of [odd, bad, ghost]) c.destroy();
  });

  it("strips awareness impersonation: user is the caller, never an agent; foreign clientIDs are dropped", async () => {
    const cut = await createCut(api, alice, "Awareness");
    const a = openClient(srv.base, alice, cut.id);
    const b = openClient(srv.base, bob, cut.id);
    const m = openClient(srv.base, mallory, cut.id);
    await Promise.all([a.synced, b.synced, m.synced]);
    a.provider.setAwarenessField("user", { email: alice, name: "Alice", picture: null, color: "#5B8DEF", kind: "human" });
    a.provider.setAwarenessField("frame", 10);
    await waitFor(() => (b.provider.awareness!.getStates().get(a.doc.clientID) as AwarenessState | undefined)?.frame === 10, 2000, "alice's presence");

    // mallory claims to be alice, as an agent of a run
    m.provider.awareness!.setLocalState({ user: { email: alice, name: "Alice", picture: null, color: "#000", kind: "agent" }, frame: 3, selection: ["c_x"], run_id: "r1" });
    const seen = await waitFor(() => b.provider.awareness!.getStates().get(m.doc.clientID) as (AwarenessState & { run_id?: string }) | undefined, 2000, "mallory's presence");
    await waitFor(() => (b.provider.awareness!.getStates().get(m.doc.clientID) as AwarenessState | undefined)?.frame === 3, 2000, "mallory's frame");
    const ms = b.provider.awareness!.getStates().get(m.doc.clientID) as AwarenessState & { run_id?: string };
    expect(seen).toBeTruthy();
    expect(ms.user).toMatchObject({ email: mallory, kind: "human" });
    expect(ms.run_id).toBeUndefined();
    expect(ms.selection).toEqual(["c_x"]);
    const { presenceOf } = await import("../../server/collab");
    expect((presenceOf(cut.id) as AwarenessState[]).filter((s) => s.user?.email === alice)).toHaveLength(1);

    // mallory forges alice's clientID, and a server (agent) clientID
    const forged = { user: { email: alice, name: "Alice", picture: null, color: "#000", kind: "human" }, frame: 999 };
    applyAwarenessUpdate(m.provider.awareness!, forgedAwareness(a.doc.clientID, 10_000, forged), "forge");
    applyAwarenessUpdate(m.provider.awareness!, forgedAwareness(SERVER_CLIENT_ID_MIN + 7, 1, { ...forged, user: { ...forged.user, kind: "agent" } }), "forge");
    await sleep(400);
    expect((b.provider.awareness!.getStates().get(a.doc.clientID) as AwarenessState).frame).toBe(10);
    expect(b.provider.awareness!.getStates().has(SERVER_CLIENT_ID_MIN + 7)).toBe(false);
    for (const c of [a, b, m]) c.destroy();
  });

  it("closes a socket that sends one update over 8 MB, with a clear reason; nothing lands", async () => {
    const cut = await createCut(api, alice, "Big update", gapped());
    const b = openClient(srv.base, bob, cut.id);
    const m = openClient(srv.base, mallory, cut.id);
    await Promise.all([b.synced, m.synced]);
    const big = "x".repeat(Math.round(8.5 * 1024 * 1024));
    m.edit((d) => setClips(d, ["c_a"], { name: big }), "named A");
    await waitFor(() => m.closes.some((c) => c.code === COLLAB_CLOSE.updateTooBig.code), 3000, "1009 close");
    expect(m.closes.find((c) => c.code === COLLAB_CLOSE.updateTooBig.code)?.reason).toBe(COLLAB_CLOSE.updateTooBig.reason);
    m.destroy();
    await sleep(200);
    expect(b.timeline().clips.find((c) => c.id === "c_a")?.name).toBe("A");
    const { readCutDoc } = await import("../../server/collab");
    expect((await readCutDoc(cut.id)).clips.find((c) => c.id === "c_a")?.name).toBe("A");
    b.destroy();
  });

  it("refuses updates that would grow the stored doc past its cap (4413)", async () => {
    const { setCollabTuning } = await import("../../server/collab");
    setCollabTuning({ maxDocBytes: 200_000 });
    try {
      const cut = await createCut(api, alice, "Big doc", gapped());
      const b = openClient(srv.base, bob, cut.id);
      const m = openClient(srv.base, mallory, cut.id);
      await Promise.all([b.synced, m.synced]);
      m.edit((d) => setClips(d, ["c_a"], { name: "a".repeat(120_000) }), "named A");
      await waitFor(() => b.timeline().clips.find((c) => c.id === "c_a")?.name?.length === 120_000, 2000, "first write lands");
      m.edit((d) => setClips(d, ["c_b"], { name: "b".repeat(120_000) }), "named B");
      await waitFor(() => m.closes.some((c) => c.code === COLLAB_CLOSE.docTooBig.code), 2000, "4413 close");
      expect(m.closes.find((c) => c.code === COLLAB_CLOSE.docTooBig.code)?.reason).toBe(COLLAB_CLOSE.docTooBig.reason);
      m.destroy();
      await sleep(200);
      expect(b.timeline().clips.find((c) => c.id === "c_b")?.name).toBe("B");
      b.destroy();
    } finally {
      setCollabTuning({ maxDocBytes: 32 * 1024 * 1024 });
    }
  });

  it("concurrent edits from 3 clients converge to one valid doc (the server repairs the merge)", async () => {
    const cut = await createCut(api, alice, "Three way", gapped());
    const cs = [openClient(srv.base, alice, cut.id), openClient(srv.base, bob, cut.id), openClient(srv.base, carol, cut.id)];
    await Promise.all(cs.map((c) => c.synced));
    // each edit is valid on its own; together A (15-45) and B (40-80) overlap
    cs[0].set((d) => void (d.clips.find((c) => c.id === "c_a")!.start = 15), "moved A");
    cs[1].set((d) => void (d.clips.find((c) => c.id === "c_b")!.start = 40), "moved B");
    cs[2].set((d) => Object.assign(d.clips.find((c) => c.id === "c_b")!, { out: 70, name: "B long" }), "trimmed B");
    const merged = await waitFor(() => (same(cs) && valid(cs[0].timeline()) ? cs[0].timeline() : null), 5000, "convergence");
    for (const c of cs) {
      expect(valid(c.timeline())).toBe(true);
      expect(c.timeline()).toEqual(merged);
    }
    expect(merged.clips.find((c) => c.id === "c_b")?.name).toBe("B long");
    expect(readLog(cs[0].doc).some((e) => e.summary === "repaired a merge" && e.by === "system@orb-cut-lite")).toBe(true);
    const { readCutDoc } = await import("../../server/collab");
    expect(await readCutDoc(cut.id)).toEqual(merged);
    for (const c of cs) c.destroy();
  });

  it("repair leader: the server repairs at once when the lowest clientID is a viewer, waits for an editor leader", async () => {
    const { setCollabTuning } = await import("../../server/collab");
    setCollabTuning({ leaderGraceMs: 1500 });
    try {
      // a viewer leads: nobody else will repair, so the server does right away
      const cut = await createCut(api, alice, "Viewer leads", gapped());
      await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: alice, body: { email: viewer, role: "viewer" } });
      const v = openClient(srv.base, viewer, cut.id, { clientId: 1 });
      const a = openClient(srv.base, alice, cut.id, { clientId: 1001 });
      const b = openClient(srv.base, bob, cut.id, { clientId: 1002 });
      expect(await v.synced).toBe("readonly");
      await Promise.all([a.synced, b.synced]);
      for (const c of [v, a, b]) c.present();
      await waitFor(() => a.provider.awareness!.getStates().has(1) && a.provider.awareness!.getStates().has(1002), 2000, "awareness");
      const t0 = Date.now();
      a.set((d) => void (d.clips.find((c) => c.id === "c_a")!.start = 15), "moved A");
      b.set((d) => void (d.clips.find((c) => c.id === "c_b")!.start = 40), "moved B");
      await waitFor(() => same([v, a, b]) && valid(v.timeline()), 1200, "server repair without waiting");
      expect(Date.now() - t0).toBeLessThan(1200);
      for (const c of [v, a, b]) c.destroy();

      // an editor leads: the server leaves it the chance (grace), then steps in
      const cut2 = await createCut(api, alice, "Editor leads", gapped());
      const lead = openClient(srv.base, alice, cut2.id, { clientId: 1 });
      const other = openClient(srv.base, bob, cut2.id, { clientId: 2001 });
      await Promise.all([lead.synced, other.synced]);
      lead.present();
      other.present();
      await waitFor(() => lead.provider.awareness!.getStates().has(2001) && other.provider.awareness!.getStates().has(1), 2000, "awareness 2");
      const t1 = Date.now();
      lead.set((d) => void (d.clips.find((c) => c.id === "c_a")!.start = 15), "moved A");
      other.set((d) => void (d.clips.find((c) => c.id === "c_b")!.start = 40), "moved B");
      await waitFor(() => same([lead, other]) && !valid(lead.timeline()), 1000, "merged (invalid)");
      await sleep(600);
      expect(valid(lead.timeline())).toBe(false); // the server did not jump in front of the leader
      await waitFor(() => same([lead, other]) && valid(lead.timeline()), 3000, "repair after grace");
      expect(Date.now() - t1).toBeGreaterThanOrEqual(1400);
      lead.destroy();
      other.destroy();
    } finally {
      setCollabTuning({ leaderGraceMs: 300 });
    }
  });

  it("server presence: an agent shows up with a server clientID, moves, and leaves", async () => {
    const cut = await createCut(api, alice, "Agent presence");
    const { setServerPresence, serverClientId } = await import("../../server/collab");
    const agent = (frame: number) => ({ user: { email: "agent@orb-cut-lite", name: "Agent", picture: null, color: "#8F9BB3", kind: "agent" }, frame, selection: [], playing: false, tool: null, view: "edit", run_id: "run-1" });
    // set before anyone has the doc open: applied when it loads
    setServerPresence(cut.id, "run-1", agent(42));
    const a = openClient(srv.base, alice, cut.id);
    await a.synced;
    const id = serverClientId(`${cut.id}:run-1`);
    expect(id).toBeGreaterThanOrEqual(SERVER_CLIENT_ID_MIN);
    await waitFor(() => (a.provider.awareness!.getStates().get(id) as AwarenessState | undefined)?.frame === 42, 2000, "agent presence");
    expect(a.provider.awareness!.getStates().get(id)).toMatchObject({ user: { kind: "agent", email: "agent@orb-cut-lite" }, run_id: "run-1" });
    setServerPresence(cut.id, "run-1", agent(50));
    await waitFor(() => (a.provider.awareness!.getStates().get(id) as AwarenessState | undefined)?.frame === 50, 2000, "agent moved");
    setServerPresence(cut.id, "run-1", null);
    await waitFor(() => !a.provider.awareness!.getStates().has(id), 2000, "agent left");
    a.destroy();
  });

  it("unloads a document once its last client leaves (after storing it)", async () => {
    const cut = await createCut(api, alice, "Unload", gapped());
    const a = openClient(srv.base, alice, cut.id);
    await a.synced;
    const { collab } = await import("../../server/collab");
    expect(collab().documents.has(`cut:${cut.id}`)).toBe(true);
    a.edit((d) => setClips(d, ["c_a"], { name: "Stored" }), "renamed A");
    await sleep(100);
    a.destroy();
    await waitFor(() => !collab().documents.has(`cut:${cut.id}`), 3000, "unloaded");
    const { query } = await import("../../server/db");
    const [row] = await query<{ state: Buffer }>("select state from ydocs where name = $1", [`cut:${cut.id}`]);
    const y = new Y.Doc();
    Y.applyUpdate(y, new Uint8Array(row.state));
    expect(ydocToCutDoc(y).clips.find((c) => c.id === "c_a")?.name).toBe("Stored");
  });

  // last: shuts the collab layer down (a fresh one starts on the next connection)
  it("graceful shutdown persists pending edits and versions, then closes every socket", async () => {
    const { setCollabTuning, closeCollab, hasPendingSnapshot } = await import("../../server/collab");
    setCollabTuning({ snapshotMs: 60_000 });
    const cut = await createCut(api, alice, "Shutdown", gapped());
    const a = openClient(srv.base, alice, cut.id);
    const b = openClient(srv.base, bob, cut.id);
    await Promise.all([a.synced, b.synced]);
    a.edit((d) => setClips(d, ["c_c"], { name: "Before shutdown" }), "renamed C");
    await waitFor(() => b.timeline().clips.find((c) => c.id === "c_c")?.name === "Before shutdown", 2000, "edit lands");
    expect(hasPendingSnapshot(cut.id)).toBe(true);
    const { query } = await import("../../server/db");
    const read = async () => {
      const [row] = await query<{ state: Buffer }>("select state from ydocs where name = $1", [`cut:${cut.id}`]);
      const y = new Y.Doc();
      Y.applyUpdate(y, new Uint8Array(row.state));
      return ydocToCutDoc(y);
    };
    // the store is still debounced (COLLAB_STORE_DEBOUNCE_MS)
    expect((await read()).clips.find((c) => c.id === "c_c")?.name).toBe("C");
    await closeCollab();
    expect((await read()).clips.find((c) => c.id === "c_c")?.name).toBe("Before shutdown");
    const versions = await query<{ n: number; summary: string }>("select n, summary from cut_versions where cut_id = $1 order by n desc", [cut.id]);
    expect(versions[0]).toMatchObject({ n: 2, summary: "renamed C" });
    await waitFor(() => a.closes.length > 0 && b.closes.length > 0, 2000, "sockets closed");
    a.destroy();
    b.destroy();
  });
});
