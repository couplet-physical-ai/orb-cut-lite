/**
 * Phase 3: cut_undo `batch: "last"` steps back through YOUR edits like the editor's Undo (an undo is
 * never "last", so undoing twice goes back two edits; a redo counts as an edit), and `batch: "redo"`
 * undoes your newest undo (a new edit ends the redo chain). cut_activity entries name the batch an
 * undo undid (`undoes`). Real server over /mcp with dev identities. Skipped without DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { undoWords } from "../../server/capabilities/handlers/timeline";
import { startServer, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;

type Json = any;

describe.skipIf(!DB)("cut_undo last / redo (Postgres, live server)", () => {
  let srv: TestServer;
  const tag = `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const ada = `ada.${tag}@exowatt.com`;
  const bob = `bob.${tag}@exowatt.com`;
  let cutId = "";

  beforeAll(async () => {
    srv = await startServer();
    cutId = (await ok(ada, "cut_create", { name: `Undo ${tag}` })).data.cut.id;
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
    const res = ((await r.json()) as Json).result;
    return { data: res.isError ? null : res.structuredContent, error: res.isError ? res.structuredContent.error : null, text: res.content[0].text };
  };
  async function ok(as: string, name: string, args: Record<string, unknown>) {
    const r = await call(as, name, args);
    expect(r.error, `${name}: ${JSON.stringify(r.error)}`).toBeNull();
    return r;
  }
  const add = (id: string) => ({ op: "add_clip", id, solid: "#2E86C1", track: "V1", start: "append", duration: "1s" });
  const clips = async () => ((await ok(ada, "cut_get", { cut: cutId })).data.clips as Json[]).map((c) => c.id).sort();

  it("undo last twice steps back two edits; redo walks forward again; a new edit ends the chain", async () => {
    const a = (await ok(ada, "cut_edit", { cut: cutId, ops: [add("c_a")] })).data.batch_id;
    const b = (await ok(ada, "cut_edit", { cut: cutId, ops: [add("c_b")] })).data.batch_id;
    // someone else's edit in between is never "last" for ada
    await ok(bob, "cut_edit", { cut: cutId, ops: [add("c_x")] });
    expect(await clips()).toEqual(["c_a", "c_b", "c_x"]);

    const u1 = await ok(ada, "cut_undo", { cut: cutId, batch: "last" });
    expect(u1.data.undone).toBe(b);
    const u2 = await ok(ada, "cut_undo", { cut: cutId });
    expect(u2.data.undone).toBe(a);
    expect(await clips()).toEqual(["c_x"]);

    // redo: the newest undo first (a comes back), then the one before (b)
    expect(u2.text).toMatch(/^Undid “added .*batch "redo" redoes it/);
    const r1 = await ok(ada, "cut_undo", { cut: cutId, batch: "redo" });
    expect(r1.data.undone).toBe(u2.data.batch_id);
    expect(r1.text).toMatch(/^Redid “added .*batch "last" undoes it again/);
    expect(await clips()).toEqual(["c_a", "c_x"]);
    const r2 = await ok(ada, "cut_undo", { cut: cutId, batch: "redo" });
    expect(r2.data.undone).toBe(u1.data.batch_id);
    expect(await clips()).toEqual(["c_a", "c_b", "c_x"]);
    const none = await call(ada, "cut_undo", { cut: cutId, batch: "redo" });
    expect(none.error?.code).toBe("nothing_to_undo");
    expect(none.error?.message).toMatch(/^Nothing to redo/);

    // a redo counts as an edit for "last": undo last now undoes the redo of b
    const u3 = await ok(ada, "cut_undo", { cut: cutId, batch: "last" });
    expect(u3.data.undone).toBe(r2.data.batch_id);
    expect(await clips()).toEqual(["c_a", "c_x"]);

    // a new edit ends the redo chain
    await ok(ada, "cut_edit", { cut: cutId, ops: [add("c_c")] });
    const ended = await call(ada, "cut_undo", { cut: cutId, batch: "redo" });
    expect(ended.error?.code).toBe("nothing_to_undo");

    // the activity feed names the batch each undo undid
    const act = await ok(ada, "cut_activity", { cut: cutId, limit: 20 });
    const byBatch = new Map((act.data.entries as Json[]).filter((e) => e.batch_id).map((e) => [e.batch_id, e]));
    expect(byBatch.get(u1.data.batch_id)?.undoes).toBe(b);
    expect(byBatch.get(r1.data.batch_id)?.undoes).toBe(u2.data.batch_id);
    expect(byBatch.get(a)?.undoes).toBeNull();
  });
});

describe("undoWords", () => {
  it("says undid / redid for nested undo summaries and leaves an edit's summary alone", () => {
    expect(undoWords("trimmed “Intro”")).toBe("trimmed “Intro”");
    expect(undoWords("undid “trimmed “Intro””")).toBe("undid “trimmed “Intro””");
    expect(undoWords("undid “undid “trimmed “Intro”””")).toBe("redid “trimmed “Intro””");
    expect(undoWords("undid “undid “undid “a”””")).toBe("undid “a”");
  });
});
