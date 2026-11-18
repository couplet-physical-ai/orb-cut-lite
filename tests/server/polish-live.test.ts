/**
 * v0.2.0 polish over the real MCP endpoint (POLISH 3, 4, 13): a dry run's new ids are the write's
 * (same ops; or the dry run's plan_id when the cut changed in between), the activity feed says the
 * batch where things ended up, and a paged list that fit says "all N … (no more pages)".
 * Real server over /mcp with dev identities. Skipped without DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;

type Json = any;

describe.skipIf(!DB)("polish over MCP (Postgres, live server)", () => {
  let srv: TestServer;
  const tag = `p${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const ada = `ada.${tag}@exowatt.com`;
  let cutId = "";

  beforeAll(async () => {
    srv = await startServer();
    const made = await ok(ada, "cut_create", { name: `Polish ${tag}` });
    cutId = made.data.cut.id;
    await ok(ada, "share_set", { cut: cutId, general_access: "none" });
  }, 60_000);

  afterAll(async () => {
    await srv?.close();
  }, 60_000);

  let id = 1;
  const call = async (as: string, name: string, args: Record<string, unknown>): Promise<{ data: Json; error: Json; text: string }> => {
    const r = await fetch(`${srv.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-dev-user": as },
      body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Json;
    expect(j.error, JSON.stringify(j.error)).toBeUndefined();
    const res = j.result;
    return { data: res.isError ? null : res.structuredContent, error: res.isError ? res.structuredContent.error : null, text: res.content[0].text };
  };
  async function ok(as: string, name: string, args: Record<string, unknown>) {
    const r = await call(as, name, args);
    expect(r.error, `${name}: ${JSON.stringify(r.error)}`).toBeNull();
    return r;
  }
  const ids = (doc: Json) => ({
    tracks: doc.tracks.map((t: Json) => t.id).sort(),
    clips: doc.clips.map((c: Json) => c.id).sort(),
    scenes: doc.scenes.map((s: Json) => s.id).sort(),
    chapters: doc.chapters.map((c: Json) => c.id).sort(),
    markers: doc.markers.map((m: Json) => m.id).sort(),
  });
  const created = (r: { data: Json }) =>
    r.data.changes
      .filter((c: Json) => c.action === "created")
      .map((c: Json) => `${c.kind}:${c.id}`)
      .sort();

  it("POLISH 3: a dry run's new ids are the write's (tracks, clips, scenes, chapters, markers)", async () => {
    const ops = [
      { op: "add_track", kind: "overlay", name: "Logos" },
      { op: "add_clip", solid: "#224466", track: "V1", start: 0, duration: "2s" },
      { op: "add_clip", solid: "#446622", track: "V1", start: "append", duration: "2s" },
      { op: "title", text: "Hello", start: 0, duration: "1s" },
      { op: "scenes_from_clips", track: "V1" },
      { op: "group_chapter", scenes: ["#1", "#2"], name: "All" },
      { op: "add_marker", at: "1s", name: "Beat" },
    ];
    const dry = await ok(ada, "cut_edit", { cut: cutId, ops, dry_run: true });
    expect(dry.data.plan_id).toMatch(/^p_[0-9a-f]{20}$/);
    expect(dry.text).toContain(`plan_id ${dry.data.plan_id}`);
    expect(created(dry)).toHaveLength(8); // track, 2 solids, title, 2 scenes, chapter, marker
    const again = await ok(ada, "cut_edit", { cut: cutId, ops, dry_run: true });
    expect(created(again)).toEqual(created(dry));
    const done = await ok(ada, "cut_edit", { cut: cutId, ops });
    expect(done.data.plan_id).toBe(dry.data.plan_id);
    expect(created(done)).toEqual(created(dry));
    expect(done.data.changes).toEqual(dry.data.changes);
    const doc = (await ok(ada, "cut_doc_get", { cut: cutId })).data.doc;
    for (const c of created(dry)) {
      const [kind, cid] = c.split(":");
      expect(ids(doc)[`${kind}s` as keyof ReturnType<typeof ids>], c).toContain(cid);
    }
    // POLISH 4: the activity entry says the batch from its final changes
    const log = await ok(ada, "cut_activity", { cut: cutId, limit: 1 });
    expect(log.data.entries[0].summary).toMatch(/^added track “Logos”, added solid #224466 at 0:00 \(2 s\) and solid #446622 at 0:02 \(2 s\) on V1, added title “Hello” at 0:00 \(1 s\) on Titles, added scenes .*, added chapter “All” and added marker “Beat” at 0:01/);
  }, 60_000);

  it("POLISH 3: plan_id keeps the dry run's ids when the cut changed in between; without it they would differ", async () => {
    const ops = [{ op: "add_marker", at: "3s", name: "Later" }];
    const dry = await ok(ada, "cut_edit", { cut: cutId, ops, dry_run: true });
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: "0.5s", name: "Someone else" }] });
    const moved = await ok(ada, "cut_edit", { cut: cutId, ops, dry_run: true });
    expect(created(moved)).not.toEqual(created(dry)); // the cut changed: a new plan
    const done = await ok(ada, "cut_edit", { cut: cutId, ops, plan_id: dry.data.plan_id });
    expect(created(done)).toEqual(created(dry));
  }, 60_000);

  it("POLISH 13: a list that fit says so; the last page after a cursor too", async () => {
    const all = await ok(ada, "cut_activity", { cut: cutId, limit: 50 });
    expect(all.data.next_cursor).toBeNull();
    const n = all.data.entries.length;
    expect(n).toBeGreaterThan(2);
    expect(all.text).toContain(`all ${n} entries (no more pages)`);
    const p1 = await ok(ada, "cut_activity", { cut: cutId, limit: n - 1 });
    expect(p1.text).toContain(`more: pass cursor ${p1.data.next_cursor}`);
    expect(p1.text).not.toContain("no more pages");
    const p2 = await ok(ada, "cut_activity", { cut: cutId, limit: n - 1, cursor: p1.data.next_cursor });
    expect(p2.data.next_cursor).toBeNull();
    expect(p2.text).toContain("last page: 1 entry (no more pages)");
    const cuts = await ok(ada, "cut_list", {});
    if (cuts.data.next_cursor === null) expect(cuts.text).toMatch(/(all \d+ cuts|1 cut) \(no more pages\)/);
  }, 60_000);
});
