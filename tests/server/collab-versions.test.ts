/**
 * Docs and versions: GET/PUT doc (422, 409 base_version, 413), the automatic snapshot cadence
 * (snapshotMs after the first change, and when the last editor leaves), summaries and authors,
 * versions list/get, restore broadcast to connected clients, pruning. Real Postgres
 * (DATABASE_URL); skipped without it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { applyEdit, moveClips, normalizeDoc, setClips, type CutDoc } from "../../shared/model";
import { nameFromEmail, type CutDocConflict, type CutDocResponse, type PutCutDocResponse, type Version, type VersionWithDoc } from "../../shared/protocol";
import { lastLog, touchesTimeline } from "../../shared/ydoc";
import { clip, doc as makeDoc, threeClips } from "../model/helpers";
import { TIME_FACTOR } from "../time";
import { apiClient, createCut, openClient, people, sleep, startServer, waitFor, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;
// scaled on slow machines: the "not yet" check at SNAP_MS / 2 must land before the snapshot does
const SNAP_MS = 400 * TIME_FACTOR;

describe.skipIf(!DB)("docs and versions (Postgres)", () => {
  let srv: TestServer;
  let api: ReturnType<typeof apiClient>;
  const { at } = people("ve");
  const owner = at("olga");
  const editor = at("eddie");
  const viewer = at("vic");
  const stranger = at("sam");

  beforeAll(async () => {
    const { setCollabTuning } = await import("../../server/collab");
    setCollabTuning({ snapshotMs: SNAP_MS });
    srv = await startServer();
    api = apiClient(srv.base);
  });
  afterAll(async () => {
    await srv?.close();
  });

  async function privateCut(name: string, d: CutDoc | undefined = threeClips()) {
    const cut = await createCut(api, owner, name, d);
    await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: owner, body: { members: [{ email: editor, role: "editor" }, { email: viewer, role: "viewer" }] } });
    await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: owner, body: { general_access: "none" } });
    return cut;
  }
  const versions = async (id: string) => (await api<Version[]>(`/api/cuts/${id}/versions`, { as: owner })).body;
  const renamed = (name: string) => {
    const d = normalizeDoc(threeClips());
    return applyEdit(d, setClips(d, ["c_b"], { name })!);
  };

  it("creating a cut writes version 1; GET /doc returns the doc and the version it exactly is", async () => {
    const imported = await privateCut("Imported");
    const empty = await createCut(api, owner, "Empty");
    expect(await versions(imported.id)).toMatchObject([{ n: 1, kind: "import", summary: "imported the cut", by: { email: owner } }]);
    expect(await versions(empty.id)).toMatchObject([{ n: 1, kind: "auto", summary: "created the cut" }]);
    for (const who of [owner, editor, viewer]) {
      const r = await api<CutDocResponse>(`/api/cuts/${imported.id}/doc`, { as: who });
      expect(r.status, who).toBe(200);
      expect(r.body.version).toBe(1);
      expect(r.body.doc.clips.map((c) => c.id)).toEqual(["c_a", "c_b", "c_c"]);
    }
    expect((await api(`/api/cuts/${imported.id}/doc`, { as: stranger })).status).toBe(404);
    expect((await api(`/api/cuts/${imported.id}/doc`)).status).toBe(401);
    // a live change not yet versioned: GET /doc versions it first, so `version` is exact
    const c = openClient(srv.base, editor, imported.id);
    await c.synced;
    c.edit((d) => moveClips(d, ["c_c"], 10), "moved C");
    await waitFor(async () => (await api<CutDocResponse>(`/api/cuts/${imported.id}/doc`, { as: viewer })).body.version === 2, 2000, "GET /doc snapshot");
    const now = await api<CutDocResponse>(`/api/cuts/${imported.id}/doc`, { as: viewer });
    expect(now.body.doc.clips.find((x) => x.id === "c_c")?.start).toBe(70);
    const v2 = await api<VersionWithDoc>(`/api/cuts/${imported.id}/versions/2`, { as: viewer });
    expect(v2.body.doc).toEqual(now.body.doc);
    c.destroy();
  });

  it("PUT /doc: editors only; 422 with the validator's problems; success is live and a manual version", async () => {
    const cut = await privateCut("Put doc");
    const live = openClient(srv.base, viewer, cut.id);
    await live.synced;
    const put = (as: string | undefined, body: unknown) => api<PutCutDocResponse & { code?: string; errors?: { path: string; message: string }[] }>(`/api/cuts/${cut.id}/doc`, { method: "PUT", as, body });
    const next = renamed("Bee");
    expect((await put(viewer, { doc: next, summary: "x" })).status).toBe(403);
    expect((await put(stranger, { doc: next, summary: "x" })).status).toBe(404);
    expect((await put(undefined, { doc: next, summary: "x" })).status).toBe(401);
    expect((await put(editor, { summary: "no doc" })).status).toBe(400);

    const bad = await put(editor, { doc: { ...threeClips(), fps: 0 }, summary: "broke it" });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe("invalid_doc");
    expect(bad.body.errors!.length).toBeGreaterThan(0);
    const overlap = makeDoc([clip({ id: "c_x", start: 0 }), clip({ id: "c_y", start: 10 })]);
    const bad2 = await put(editor, { doc: overlap, summary: "overlap" });
    expect(bad2.status).toBe(422);
    expect(bad2.body.errors!.some((e) => /overlap/i.test(e.message))).toBe(true);
    expect(await versions(cut.id)).toHaveLength(1);

    const ok = await put(editor, { doc: next, summary: "renamed B to Bee" });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ version: 2, repaired: false });
    expect(ok.body.doc.clips.find((c) => c.id === "c_b")?.name).toBe("Bee");
    await waitFor(() => live.timeline().clips.find((c) => c.id === "c_b")?.name === "Bee", 2000, "PUT reaches clients");
    expect(lastLog(live.doc)).toMatchObject({ by: editor, summary: "renamed B to Bee", kind: "human" });
    expect((await versions(cut.id))[0]).toMatchObject({ n: 2, kind: "manual", summary: "renamed B to Bee", by: { email: editor } });
    // the same doc again: nothing changed, no new version
    expect((await put(editor, { doc: next, summary: "again" })).body.version).toBe(2);
    expect(await versions(cut.id)).toHaveLength(2);
    // a body over 8 MB is refused before parsing
    const huge = await api(`/api/cuts/${cut.id}/doc`, { method: "PUT", as: editor, raw: JSON.stringify({ doc: next, summary: "x".repeat(8.5 * 1024 * 1024) }) });
    expect(huge.status).toBe(413);
    live.destroy();
  });

  it("base_version: a stale base gets 409 with the current doc and version; the current one writes", async () => {
    const cut = await privateCut("Base version");
    const got = (await api<CutDocResponse>(`/api/cuts/${cut.id}/doc`, { as: editor })).body;
    expect(got.version).toBe(1);
    // someone else writes in between
    expect((await api(`/api/cuts/${cut.id}/doc`, { method: "PUT", as: owner, body: { doc: renamed("Theirs"), summary: "renamed B" } })).status).toBe(200);
    const stale = await api<CutDocConflict>(`/api/cuts/${cut.id}/doc`, { method: "PUT", as: editor, body: { doc: renamed("Mine"), summary: "mine", base_version: 1 } });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "conflict", version: 2 });
    expect(stale.body.doc.clips.find((c) => c.id === "c_b")?.name).toBe("Theirs");
    const ok = await api<PutCutDocResponse>(`/api/cuts/${cut.id}/doc`, { method: "PUT", as: editor, body: { doc: renamed("Mine"), summary: "mine", base_version: stale.body.version } });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(3);
    // a live edit since the GET makes the base stale too (the server versions it on the spot)
    const c = openClient(srv.base, owner, cut.id);
    await c.synced;
    c.edit((d) => moveClips(d, ["c_c"], 5), "moved C");
    const { readCutDoc } = await import("../../server/collab");
    await waitFor(async () => (await readCutDoc(cut.id)).clips.find((x) => x.id === "c_c")?.start === 65, 2000, "the live edit to reach the server");
    const live = await api<CutDocConflict>(`/api/cuts/${cut.id}/doc`, { method: "PUT", as: editor, body: { doc: renamed("Late"), summary: "late", base_version: 3 } });
    expect(live.status).toBe(409);
    expect(live.body.version).toBe(4);
    expect(live.body.doc.clips.find((x) => x.id === "c_c")?.start).toBe(65);
    c.destroy();
  });

  it("automatic versions: one, snapshotMs after the first change, summarizing the log by its main author", async () => {
    const cut = await privateCut("Auto");
    const a = openClient(srv.base, owner, cut.id);
    const b = openClient(srv.base, editor, cut.id);
    await a.synced;
    await b.synced;
    const t0 = Date.now();
    a.edit((d) => moveClips(d, ["c_c"], 10), "moved C", "Olga");
    b.edit((d) => setClips(d, ["c_a"], { name: "Intro" }), "renamed A", "Eddie");
    a.edit((d) => moveClips(d, ["c_c"], 5), "moved C", "Olga");
    await sleep(SNAP_MS / 2);
    expect(await versions(cut.id)).toHaveLength(1); // not yet
    const list = await waitFor(async () => {
      const v = await versions(cut.id);
      return v.length === 2 ? v : null;
    }, 3000, "auto version");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(SNAP_MS - 50);
    // log entries from a connection speak for its signed-in person (the server rewrites by/name)
    expect(list[0]).toMatchObject({ n: 2, kind: "auto", by: { email: owner, name: nameFromEmail(owner) } });
    // distinct summaries, in the log's (CRDT-merged) order
    expect(list[0].summary.split("; ").sort()).toEqual(["moved C", "renamed A"]);
    const v2 = (await api<VersionWithDoc>(`/api/cuts/${cut.id}/versions/2`, { as: owner })).body;
    expect(v2.doc.clips.find((c) => c.id === "c_c")?.start).toBe(75);
    expect(v2.doc.clips.find((c) => c.id === "c_a")?.name).toBe("Intro");
    // quiet: no further versions
    await sleep(SNAP_MS + 200);
    expect(await versions(cut.id)).toHaveLength(2);
    // the next burst only summarizes what came after version 2
    b.edit((d) => moveClips(d, ["c_c"], 5), "nudged C", "Eddie");
    const next = await waitFor(async () => {
      const v = await versions(cut.id);
      return v.length === 3 ? v : null;
    }, 3000, "second auto version");
    expect(next[0]).toMatchObject({ n: 3, summary: "nudged C", by: { email: editor } });
    a.destroy();
    b.destroy();
  });

  it("the last editor leaving versions at once, even with viewers still connected", async () => {
    const { setCollabTuning } = await import("../../server/collab");
    setCollabTuning({ snapshotMs: 60_000 });
    try {
      const cut = await privateCut("Leaving");
      const v = openClient(srv.base, viewer, cut.id);
      const e = openClient(srv.base, editor, cut.id);
      const o = openClient(srv.base, owner, cut.id);
      await v.synced;
      await e.synced;
      await o.synced;
      e.edit((d) => moveClips(d, ["c_c"], 10), "moved C");
      await waitFor(() => o.timeline().clips.find((c) => c.id === "c_c")?.start === 70, 2000, "edit lands");
      e.destroy();
      await sleep(500);
      expect(await versions(cut.id)).toHaveLength(1); // the owner (an editor) is still here
      o.destroy();
      const list = await waitFor(async () => {
        const l = await versions(cut.id);
        return l.length === 2 ? l : null;
      }, 1500, "version on last editor leaving");
      expect(list[0]).toMatchObject({ kind: "auto", summary: "moved C", by: { email: editor } });
      v.destroy();
    } finally {
      setCollabTuning({ snapshotMs: SNAP_MS });
    }
  });

  it("versions list and get: newest first, without docs; 404s", async () => {
    const cut = await privateCut("List");
    await api(`/api/cuts/${cut.id}/doc`, { method: "PUT", as: owner, body: { doc: renamed("One"), summary: "one" } });
    await api(`/api/cuts/${cut.id}/doc`, { method: "PUT", as: owner, body: { doc: renamed("Two"), summary: "two" } });
    const list = await api<Version[]>(`/api/cuts/${cut.id}/versions`, { as: viewer });
    expect(list.status).toBe(200);
    expect(list.body.map((v) => v.n)).toEqual([3, 2, 1]);
    expect(list.body.every((v) => !("doc" in v))).toBe(true);
    expect(list.body[0]).toMatchObject({ summary: "two", kind: "manual", by: { email: owner } });
    expect(typeof list.body[0].created_at).toBe("string");
    expect((await api<Version[]>(`/api/cuts/${cut.id}/versions?limit=1`, { as: viewer })).body.map((v) => v.n)).toEqual([3]);
    const one = await api<VersionWithDoc>(`/api/cuts/${cut.id}/versions/2`, { as: viewer });
    expect(one.body).toMatchObject({ n: 2, summary: "one" });
    expect(one.body.doc.clips.find((c) => c.id === "c_b")?.name).toBe("One");
    expect((await api(`/api/cuts/${cut.id}/versions/99`, { as: viewer })).status).toBe(404);
    expect((await api(`/api/cuts/${cut.id}/versions/0`, { as: viewer })).status).toBe(404);
    expect((await api(`/api/cuts/${cut.id}/versions/abc`, { as: viewer })).status).toBe(404);
    expect((await api(`/api/cuts/${cut.id}/versions`, { as: stranger })).status).toBe(404);
    expect((await api(`/api/cuts/${cut.id}/versions/1`, { as: stranger })).status).toBe(404);
  });

  it("restore: one change both connected clients see, then a restore version", async () => {
    const cut = await privateCut("Restore");
    const a = openClient(srv.base, owner, cut.id);
    const b = openClient(srv.base, viewer, cut.id);
    await a.synced;
    await b.synced;
    await api(`/api/cuts/${cut.id}/doc`, { method: "PUT", as: owner, body: { doc: renamed("Changed"), summary: "renamed B" } });
    a.edit((d) => moveClips(d, ["c_c"], 30), "moved C");
    await waitFor(() => b.timeline().clips.find((c) => c.id === "c_c")?.start === 90, 2000, "edits land");
    const v1 = (await api<VersionWithDoc>(`/api/cuts/${cut.id}/versions/1`, { as: owner })).body;

    expect((await api(`/api/cuts/${cut.id}/versions/1/restore`, { method: "POST", as: viewer })).status).toBe(403);
    expect((await api(`/api/cuts/${cut.id}/versions/1/restore`, { method: "POST", as: stranger })).status).toBe(404);
    expect((await api(`/api/cuts/${cut.id}/versions/77/restore`, { method: "POST", as: editor })).status).toBe(404);
    const r = await api<PutCutDocResponse>(`/api/cuts/${cut.id}/versions/1/restore`, { method: "POST", as: editor });
    expect(r.status).toBe(200);
    expect(r.body.doc).toEqual(v1.doc);
    for (const c of [a, b]) {
      await waitFor(() => JSON.stringify(c.timeline()) === JSON.stringify(v1.doc), 2000, `${c.email} sees the restore`);
      expect(lastLog(c.doc)).toMatchObject({ by: editor, summary: "restored version 1" });
    }
    const list = await versions(cut.id);
    // 1 import, 2 manual (PUT), 3 auto (the live edit, versioned before the restore), 4 restore
    expect(list.map((v) => [v.n, v.kind])).toEqual([
      [4, "restore"],
      [3, "auto"],
      [2, "manual"],
      [1, "import"],
    ]);
    expect(list[0]).toMatchObject({ summary: "restored version 1", by: { email: editor } });
    expect(r.body.version).toBe(4);
    a.destroy();
    b.destroy();
  });

  it("an automatic snapshot due between a write and its manual / restore version never takes that change", async () => {
    const collabMod = await import("../../server/collab");
    const cut = await privateCut("Race");
    // a connected client keeps the doc loaded, so the hook below sees the server's own write
    const live = openClient(srv.base, viewer, cut.id);
    await live.synced;
    const ydoc = collabMod.collab().documents.get(`cut:${cut.id}`)!;
    expect(ydoc).toBeTruthy();
    // the worst moment for the automatic snapshot to come due: right after the server's live
    // write of a PUT /doc or a restore, before that route records its own version
    const due: Promise<unknown>[] = [];
    const onWrite = (tr: Y.Transaction) => {
      if ((tr.origin as { source?: string } | null)?.source === "local" && touchesTimeline(tr, ydoc)) due.push(collabMod.flushSnapshot(cut.id));
    };
    ydoc.on("afterTransaction", onWrite);
    try {
      const put = await api<PutCutDocResponse>(`/api/cuts/${cut.id}/doc`, { method: "PUT", as: editor, body: { doc: renamed("Raced"), summary: "renamed B" } });
      expect(put.status).toBe(200);
      expect(due).toHaveLength(1);
      await Promise.all(due);
      expect(put.body.version).toBe(2);
      const restored = await api<PutCutDocResponse>(`/api/cuts/${cut.id}/versions/1/restore`, { method: "POST", as: editor });
      expect(restored.status).toBe(200);
      expect(due).toHaveLength(2);
      await Promise.all(due);
      expect(restored.body.version).toBe(3);
    } finally {
      ydoc.off("afterTransaction", onWrite);
      live.destroy();
    }
    expect((await versions(cut.id)).map((v) => [v.n, v.kind, v.summary])).toEqual([
      [3, "restore", "restored version 1"],
      [2, "manual", "renamed B"],
      [1, "import", "imported the cut"],
    ]);

    // the real timer, due almost at once: every write is still its own manual / restore version,
    // and none leaves an automatic snapshot pending behind it
    const { setCollabTuning } = collabMod;
    setCollabTuning({ snapshotMs: 1 });
    try {
      const quick = await privateCut("Race timer");
      for (const name of ["One", "Two", "Three"]) {
        const r = await api<PutCutDocResponse>(`/api/cuts/${quick.id}/doc`, { method: "PUT", as: editor, body: { doc: renamed(name), summary: `renamed B to ${name}` } });
        expect(r.status).toBe(200);
        expect(collabMod.hasPendingSnapshot(quick.id)).toBe(false);
      }
      expect((await api(`/api/cuts/${quick.id}/versions/2/restore`, { method: "POST", as: editor })).status).toBe(200);
      expect(collabMod.hasPendingSnapshot(quick.id)).toBe(false);
      await sleep(50);
      expect((await versions(quick.id)).map((v) => [v.n, v.kind])).toEqual([
        [5, "restore"],
        [4, "manual"],
        [3, "manual"],
        [2, "manual"],
        [1, "import"],
      ]);
    } finally {
      setCollabTuning({ snapshotMs: SNAP_MS });
    }
  });

  it("keeps only the newest keepVersions per cut", async () => {
    const { setCollabTuning } = await import("../../server/collab");
    setCollabTuning({ keepVersions: 3 });
    try {
      const cut = await privateCut("Prune");
      for (let i = 0; i < 5; i++) await api(`/api/cuts/${cut.id}/doc`, { method: "PUT", as: owner, body: { doc: renamed(`v${i}`), summary: `v${i}` } });
      const list = await versions(cut.id);
      expect(list.map((v) => v.n)).toEqual([6, 5, 4]);
      expect((await api(`/api/cuts/${cut.id}/versions/1`, { as: owner })).status).toBe(404);
    } finally {
      setCollabTuning({ keepVersions: 500 });
    }
  });
});
