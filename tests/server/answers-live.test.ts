/**
 * Phase-3 answers over /mcp on a real server (Postgres; FIXES items 9, 10, 11, 15, D4): who can
 * open a new cut, "did you mean" for cuts, media and tools, a pending upload never making a name
 * ambiguous, owner and next cursor in list text, sharing changes in the activity feed, cut_activity
 * `since` by batch or agent run id, the timeline text with a track filter, replays, and the key a
 * call uses. Skipped without DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emptyDoc, makeClip } from "../../shared/model/doc";
import { startServer, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;
type Json = any;

describe.skipIf(!DB)("phase-3 answers over /mcp (Postgres, live server)", () => {
  let srv: TestServer;
  const tag = `m${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const ada = `ada.${tag}@exowatt.com`;
  const bob = `bob.${tag}@exowatt.com`;
  let cutId = "";

  beforeAll(async () => {
    srv = await startServer();
  }, 60_000);

  afterAll(async () => {
    await srv?.close();
  }, 30_000);

  let id = 1;
  const call = async (as: string | { key: string }, name: string, args: Record<string, unknown>): Promise<{ data: Json; error: Json; text: string }> => {
    const who: Record<string, string> = typeof as === "string" ? { "x-dev-user": as } : { authorization: `Bearer ${as.key}` };
    const r = await fetch(`${srv.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...who },
      body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(r.status).toBe(200);
    const res = ((await r.json()) as Json).result;
    return { data: res.isError ? null : res.structuredContent, error: res.isError ? res.structuredContent.error : null, text: res.content.map((c: Json) => c.text ?? "").join("\n") };
  };
  const ok = async (as: string | { key: string }, name: string, args: Record<string, unknown>) => {
    const r = await call(as, name, args);
    expect(r.error, `${name}: ${JSON.stringify(r.error)}`).toBeNull();
    return r;
  };

  it("D4: a new cut says who can open it; general_access sets it at creation", async () => {
    const open = await ok(ada, "cut_create", { name: `Open ${tag}` });
    expect(open.data.cut.general_access).toBe("edit");
    expect(open.text).toContain("Anyone at Exowatt with the link can edit it");
    const closed = await ok(ada, "cut_create", { name: `Closed ${tag}`, general_access: "none" });
    expect(closed.data.cut.general_access).toBe("none");
    expect(closed.text).toContain("Only you can open it until you share it");
    expect((await call(bob, "cut_get", { cut: closed.data.cut.id })).error.code).toBe("not_found");
    const view = await ok(ada, "cut_create", { name: `View ${tag}`, general_access: "view" });
    expect(view.text).toContain("can view it");
    cutId = closed.data.cut.id;
  });

  it("item 15: an idempotent replay is marked and says so", async () => {
    const key = `idem-${tag}-create`;
    const first = await ok(ada, "cut_create", { name: `Idem ${tag}`, idempotency_key: key });
    expect(first.data.replayed).toBeUndefined();
    const again = await ok(ada, "cut_create", { name: `Idem ${tag}`, idempotency_key: key });
    expect(again.data.replayed).toBe(true);
    expect(again.data.cut.id).toBe(first.data.cut.id);
    expect(again.text).toContain("Replayed:");
  });

  it("item 9: cut, media and tool not_found messages say the fix", async () => {
    const cut = await call(ada, "cut_get", { cut: `Closed ${tag}x` });
    expect(cut.error.code).toBe("not_found");
    expect(cut.error.message).toContain(`Did you mean “Closed ${tag}” (${cutId})`);
    expect(cut.error.details.candidates[0]).toEqual({ id: cutId, label: `“Closed ${tag}”` });
    const tool = await call(ada, "cut_gett", { cut: cutId });
    expect(tool.error.message).toMatch(/^No tool cut_gett\. Did you mean cut_get/);
    // media: one real item and an upload placeholder (declared, never sent) with the same name
    const a = await ok(ada, "media_upload", { cut: cutId, name: "logo.png", size: 1000 });
    const b = await ok(ada, "media_upload", { cut: cutId, name: "logo.png", size: 2000 });
    const both = await call(ada, "media_get", { cut: cutId, media: "logo.png" });
    if (a.data.media.id !== b.data.media.id) expect(both.error.code).toBe("ambiguous_ref");
    const { query } = await import("../../server/db");
    await query("update media set status = 'ready' where id = $1", [a.data.media.id]);
    const one = await ok(ada, "media_get", { cut: cutId, media: "logo" });
    expect(one.data.media.id).toBe(a.data.media.id);
    const typo = await call(ada, "media_get", { cut: cutId, media: "lgo.png" });
    expect(typo.error.code).toBe("not_found");
    expect(typo.error.message).toMatch(/Did you mean “logo\.png” \([0-9a-f-]{36}\)/);
  });

  it("item 10: cut_list text shows the owner and the next cursor", async () => {
    await ok(bob, "cut_create", { name: `Bobs ${tag}` });
    const p1 = await ok(ada, "cut_list", { query: tag, limit: 1 });
    expect(p1.data.next_cursor).toBeTruthy();
    expect(p1.text).toContain(`more: pass cursor ${p1.data.next_cursor}`);
    const all = await ok(ada, "cut_list", { query: tag });
    expect(all.text).toContain(`“Open ${tag}”  yours`);
    expect(all.text).toMatch(new RegExp(`“Bobs ${tag}”  editor · owner [^<]+<${bob.replace(/\./g, "\\.")}>`));
    expect(all.text).not.toContain("more: pass cursor");
  });

  it("item 10: sharing changes are in the activity feed; since takes a batch or run id; lines show every id", async () => {
    await ok(ada, "share_set", { cut: cutId, people: [{ email: bob, role: "editor" }] });
    await ok(ada, "share_set", { cut: cutId, people: [{ email: bob, role: "viewer" }] });
    await ok(ada, "share_set", { cut: cutId, general_access: "view" });
    await ok(ada, "share_remove", { cut: cutId, emails: [bob] });
    const feed = await ok(ada, "cut_activity", { cut: cutId });
    const sums = feed.data.entries.map((e: Json) => e.summary);
    expect(sums.slice(0, 4)).toEqual([`removed ${bob} from the cut`, "set general access to view: everyone at Exowatt can view", `made ${bob} a viewer (was an editor)`, `shared the cut with ${bob} as an editor`]);
    expect(feed.data.entries[0]).toMatchObject({ id: expect.stringMatching(/^sh_/), by: ada, kind: "human", batch_id: null });
    expect(feed.text).toMatch(/removed .* from the cut {2}\[entry sh_[0-9a-f-]{36}\]/);
    // sharing is not a timeline change: it never lands in a version's summary
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: "0.5s", name: "Zero" }] });
    const saved = await ok(ada, "version_save", { cut: cutId, summary: `after sharing ${tag}` });
    const versions = await ok(ada, "version_list", { cut: cutId });
    expect(JSON.stringify(versions.data)).not.toContain("shared the cut");
    expect(saved.data.version.n).toBeGreaterThan(0);
    // since a sharing entry: what came after it
    const sinceShare = await ok(ada, "cut_activity", { cut: cutId, since: feed.data.entries[1].id });
    expect(sinceShare.data.entries[0].summary).toContain("Zero");
    expect(sinceShare.data.entries.map((e: Json) => e.summary)).toContain(`removed ${bob} from the cut`);

    const edit = await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: "1s", name: "One" }] });
    const batch = edit.data.batch_id as string;
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: "2s", name: "Two" }] });
    // an agent run's entry (written the way the runner writes: run_id on the log entry)
    const runId = "7d0e6c1a-1b2c-4d3e-8f90-a1b2c3d4e5f6";
    const { withCutDoc, logEntryFor } = await import("../../server/collab");
    const { appendLog } = await import("../../shared/ydoc");
    await withCutDoc(cutId, { by: "agent@orb-cut-lite", name: "Orb Agent", kind: "agent", on_behalf_of: ada, run_id: runId }, (y) => {
      appendLog(y, logEntryFor({ by: "agent@orb-cut-lite", name: "Orb Agent", kind: "agent", on_behalf_of: ada, run_id: runId }, "added a title"));
    });
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: "3s", name: "Three" }] });

    const sinceBatch = await ok(ada, "cut_activity", { cut: cutId, since: batch });
    expect(sinceBatch.data.entries.map((e: Json) => e.summary)).toEqual([expect.stringContaining("Three"), "added a title", expect.stringContaining("Two")]);
    const sincePrefix = await ok(ada, "cut_activity", { cut: cutId, since: batch.slice(0, 8) });
    expect(sincePrefix.data.entries).toHaveLength(3);
    const sinceRun = await ok(ada, "cut_activity", { cut: cutId, since: runId });
    expect(sinceRun.data.entries).toHaveLength(1);
    expect(sinceRun.data.entries[0].summary).toContain("Three");
    expect((await call(ada, "cut_activity", { cut: cutId, since: "nope" })).error.code).toBe("invalid_input");

    const lines = (await ok(ada, "cut_activity", { cut: cutId, limit: 5 })).text;
    expect(lines).toMatch(/\[entry l_[a-z0-9]+, batch [0-9a-f-]{36}\]/);
    expect(lines).toContain(`agent run ${runId}`);
  });

  it("item 11: cut_get with a track filter keeps the real duration and counts the rest", async () => {
    const doc = emptyDoc();
    const v1 = doc.tracks.find((t) => t.name === "V1")!.id;
    const ti = doc.tracks.find((t) => t.name === "Titles")!.id;
    doc.clips = [makeClip({ id: "c_red", track: v1, start: 0, in: 0, out: 795, generator: { kind: "solid", color: "#ff0000" } }), makeClip({ id: "c_t", track: ti, start: 30, in: 0, out: 60, generator: { kind: "title", text: "Hi" } })];
    const made = await ok(ada, "cut_create", { name: `Tracks ${tag}`, doc });
    const got = await ok(ada, "cut_get", { cut: made.data.cut.id, tracks: ["Titles"] });
    expect(got.text).toContain("26.5 s");
    expect(got.text).toMatch(/V1 \(t_[^)]*\): 1 clip \(not shown\)/);
    expect(got.text).toContain("c_t  30–90 (0:01–0:03, 2 s)");
    expect(got.text).not.toMatch(/\d\d:\d\d:\d\d:\d\d/);
    const sum = await ok(ada, "cut_get", { cut: made.data.cut.id, detail: "summary" });
    expect(sum.text).toMatch(/26\.5 s \(0:26;15\), 2 clips on 4 tracks, 0 scenes, 0 chapters, 0 markers/);
  });

  it("item 15: key_list marks the key the call uses", async () => {
    const mk = async (name: string) => {
      const r = await fetch(`${srv.base}/api/keys`, { method: "POST", headers: { "x-dev-user": ada, "content-type": "application/json" }, body: JSON.stringify({ name }) });
      expect(r.status).toBe(201);
      return (await r.json()) as { secret: string; key: { id: string } };
    };
    const k1 = await mk(`one ${tag}`);
    await mk(`two ${tag}`);
    const list = await ok({ key: k1.secret }, "key_list", {});
    const mine = list.data.keys.filter((k: Json) => k.current);
    expect(mine).toHaveLength(1);
    expect(mine[0].name).toBe(`one ${tag}`);
    expect(list.text).toContain(`this call uses “one ${tag}”`);
    const sso = await ok(ada, "key_list", {});
    expect(sso.data.keys.every((k: Json) => !k.current)).toBe(true);
    const typo = await call(ada, "key_revoke", { key: `tw0 ${tag}` });
    expect(typo.error.code).toBe("not_found");
    expect(typo.error.message).toContain(`Did you mean “two ${tag}” (`);
    const revoke = await call({ key: k1.secret }, "key_revoke", { key: `two ${tag}` });
    expect(revoke.error.code).toBe("key_cannot_manage_keys");
    expect(revoke.error.hint).toContain(`${srv.base}/settings/keys`);
  });
});
