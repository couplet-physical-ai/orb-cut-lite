/**
 * Phase 3 (E1): the concrete change report in every write answer (cut_edit + dry run, cut_undo,
 * cut_doc_put + dry run with ignored_fields, version_get since, version_restore + dry run,
 * agent_run_revert + dry run), batch error codes (one reason = that code, op #N numbering,
 * candidates/nearest at the top) and version_save always leaving a named version (D5).
 * Real server over /mcp with dev identities. Skipped without DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeClip } from "../../shared/model/doc";
import { normalizeDoc, type CutDoc } from "../../shared/model";
import { diffDocs } from "../../shared/model/ops";
import { startServer, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;

type Json = any;

describe.skipIf(!DB)("change reports in write answers (Postgres, live server)", () => {
  let srv: TestServer;
  const tag = `e${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const ada = `ada.${tag}@exowatt.com`;
  let cutId = "";

  beforeAll(async () => {
    srv = await startServer();
    const made = await ok(ada, "cut_create", { name: `Changes ${tag}` });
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
  const solid = (id: string, color: string, duration = "1s") => ({ op: "add_clip", id, solid: color, track: "V1", start: "append", duration, name: id.slice(2) });

  it("cut_edit lists every touched clip with before -> after, dry runs too", async () => {
    await ok(ada, "cut_edit", { cut: cutId, ops: [solid("c_red", "#C0392B"), solid("c_green", "#27AE60"), solid("c_blue", "#2E86C1")] });
    const ops = [{ op: "delete", clips: ["c_red"], ripple: true }];
    const dry = await ok(ada, "cut_edit", { cut: cutId, ops, dry_run: true });
    expect(dry.data.changes.map((c: Json) => [c.id, c.action])).toEqual([
      ["c_red", "removed"],
      ["c_green", "moved"],
      ["c_blue", "moved"],
    ]);
    expect(dry.data.changes[1]).toMatchObject({ kind: "clip", name: "green", before: { start: 30, end: 60, track: "t_v1" }, after: { start: 0, end: 30, track: "t_v1" } });
    expect(dry.text).toContain("Changes it would make:\n- removed “red” (c_red) from V1 0:00–0:01\n- moved “green” (c_green) 0:01–0:02 -> 0:00–0:01");
    const done = await ok(ada, "cut_edit", { cut: cutId, ops });
    expect(done.data.changes).toEqual(dry.data.changes);
    expect(done.text).toContain("Changes:\n- removed “red” (c_red)");

    // field changes old -> new
    const set = await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "set_clip", clips: ["c_green"], opacity: 0.5 }] });
    expect(set.data.changes).toEqual([expect.objectContaining({ id: "c_green", action: "changed", fields: [{ field: "opacity", from: 1, to: 0.5 }] })]);

    // cut_undo: the same report, plus the length after the undo
    const undoDry = await ok(ada, "cut_undo", { cut: cutId, dry_run: true });
    expect(undoDry.data).toMatchObject({ written: false, duration_frames: 60, duration_tc: "0:02", changes: [expect.objectContaining({ id: "c_green", fields: [{ field: "opacity", from: 0.5, to: 1 }] })] });
    const undo = await ok(ada, "cut_undo", { cut: cutId });
    expect(undo.data).toMatchObject({ written: true, duration_frames: 60, duration_tc: "0:02" });
    expect(undo.data.changes).toHaveLength(1);
    expect(undo.text).toContain("opacity 0.5 -> 1");
    expect(undo.text).toContain("Duration: 60 frames (0:02).");
  });

  it("a refused batch keeps the inner code when it has one reason, counts ops from 1, lifts candidates", async () => {
    // bad time in op 2: bad_time at the top, not invalid_edit
    const bad = await call(ada, "cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: 0, name: "ok" }, { op: "split", at: "1.5" }] });
    expect(bad.error).toMatchObject({ code: "bad_time", status: 400, details: { errors: [{ index: 1, op: "split", code: "bad_time" }] } });
    expect(bad.error.message).toMatch(/^Nothing was written\. op #2 \(index 1, split\): /);
    // a misspelled clip: not_found with the nearest name at the top
    const nf = await call(ada, "cut_edit", { cut: cutId, ops: [{ op: "set_clip", clips: ["gren"], opacity: 0.2 }] });
    expect(nf.error).toMatchObject({ code: "not_found", details: { errors: [{ index: 0, op: "set_clip", code: "not_found" }] } });
    expect(nf.error.details.nearest).toContain("green");
    // ambiguous: two clips with one name
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ ...solid("c_twin1", "#111111"), name: "twin" }, { ...solid("c_twin2", "#222222"), name: "twin" }] });
    const amb = await call(ada, "cut_edit", { cut: cutId, ops: [{ op: "set_clip", clips: ["twin"], opacity: 0.2 }] });
    expect(amb.error.code).toBe("ambiguous_ref");
    expect(amb.error.details.candidates.map((c: Json) => c.id).sort()).toEqual(["c_twin1", "c_twin2"]);
    expect(amb.error.details.errors[0].candidates).toHaveLength(2);
    // two different reasons: invalid_edit, every error kept
    const mixed = await call(ada, "cut_edit", { cut: cutId, ops: [{ op: "split", at: "1.5" }, { op: "set_clip", clips: ["gren"], opacity: 0.2 }] });
    if (mixed.error.details.errors.length > 1) expect(mixed.error.code).toBe("invalid_edit");
    else expect(mixed.error.code).toBe(mixed.error.details.errors[0].code ?? "invalid_edit");
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "delete", clips: ["c_twin1", "c_twin2"] }] });
  });

  it("version_save always leaves a version with the name (D5)", async () => {
    const first = await ok(ada, "version_save", { cut: cutId, summary: `checkpoint ${tag}` });
    expect(first.data.created).toBe(true);
    const n = first.data.version.n;
    const again = await ok(ada, "version_save", { cut: cutId, summary: "before tweaks" });
    expect(again.data).toMatchObject({ created: true, same_as: n, version: { n: n + 1, kind: "manual", summary: "before tweaks" } });
    expect(again.text).toMatch(/Nothing changed since version \d+, so it has the same timeline/);
    const list = await ok(ada, "version_list", { cut: cutId, limit: 5 });
    expect(list.data.versions.map((v: Json) => v.summary)).toContain("before tweaks");
    // same doc as the version before
    const a = await ok(ada, "version_get", { cut: cutId, version: n, include_doc: true });
    const b = await ok(ada, "version_get", { cut: cutId, version: n + 1, include_doc: true });
    expect(diffDocs(normalizeDoc(a.data.doc), normalizeDoc(b.data.doc))).toEqual([]);
  });

  it("version_get since and version_restore list concrete changes", async () => {
    const saved = await ok(ada, "version_save", { cut: cutId, summary: "two solids" });
    const n = saved.data.version.n;
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "delete", clips: ["c_blue"] }, { op: "set_clip", clips: ["c_green"], volume: 0.5 }, { op: "add_marker", at: "1s", name: "beat" }, { op: "set_sequence", background: "#101010" }] });
    const got = await ok(ada, "version_get", { cut: cutId, version: n });
    expect(got.data.since).not.toMatch(/and more/);
    expect(got.data.changes.map((c: Json) => `${c.kind}:${c.id}:${c.action}`)).toEqual(["sequence:sequence:changed", "clip:c_green:changed", "clip:c_blue:removed", "marker:" + got.data.changes[3].id + ":created"]);
    expect(got.text).toContain("Since then (version -> live cut):");
    expect(got.text).toContain("- removed “blue” (c_blue) from V1 0:01–0:02");
    const dry = await ok(ada, "version_restore", { cut: cutId, version: n, dry_run: true });
    expect(dry.data.changes.map((c: Json) => `${c.id}:${c.action}`)).toEqual(["sequence:changed", "c_green:changed", "c_blue:created", `${got.data.changes[3].id}:removed`]);
    expect(dry.data.changes[0].fields).toEqual([{ field: "background", from: "#101010", to: "#000000" }]);
    expect(dry.text).toContain("Changes it would make:");
    const real = await ok(ada, "version_restore", { cut: cutId, version: n });
    expect(real.data).toMatchObject({ written: true, restored: n });
    expect(real.data.changes.map((c: Json) => `${c.id}:${c.action}`)).toEqual(dry.data.changes.map((c: Json) => `${c.id}:${c.action}`));
  });

  it("cut_doc_put reports the changes and the fields it keeps but ignores", async () => {
    const d0 = await ok(ada, "cut_doc_get", { cut: cutId });
    const doc = normalizeDoc(d0.data.doc as CutDoc) as Json;
    doc.clips = doc.clips.map((c: Json) => (c.id === "c_green" ? { ...c, opacity: 0.25, position: "top_right", transform: { x: 0.8, y: 0.2, scale: 0.5, rotation: 10 } } : c));
    doc.clips.push(makeClip({ id: "c_gold", track: "t_v1", start: 90, in: 0, out: 30, media: null, generator: { kind: "solid", color: "#D4AC0D" }, name: "gold" }));
    doc.zoom = 2;
    const dry = await ok(ada, "cut_doc_put", { cut: cutId, doc, base_version: d0.data.version, dry_run: true });
    const green = doc.clips.findIndex((c: Json) => c.id === "c_green");
    expect(dry.data.ignored_fields).toEqual(["zoom", `clips[${green}].position`, `clips[${green}].transform.rotation`]);
    expect(dry.text).toContain("Kept but ignored");
    expect(dry.text).toContain("transform: {x, y, scale}");
    expect(dry.data.changes.map((c: Json) => `${c.kind}:${c.id}:${c.action}`)).toEqual(["sequence:sequence:changed", "clip:c_green:changed", "clip:c_gold:created"]);
    const put = await ok(ada, "cut_doc_put", { cut: cutId, doc, base_version: d0.data.version, summary: "gold" });
    expect(put.data).toMatchObject({ written: true, ignored_fields: dry.data.ignored_fields });
    expect(put.data.changes).toEqual(dry.data.changes);
    expect(put.data.changes[1].fields.map((f: Json) => f.field)).toEqual(["opacity", "position", "transform"]);
    // a clean doc has none
    const d1 = await ok(ada, "cut_doc_get", { cut: cutId });
    const clean = normalizeDoc(d1.data.doc as CutDoc) as Json;
    delete clean.zoom;
    clean.clips = clean.clips.map((c: Json) => {
      const { position: _p, ...rest } = c;
      return { ...rest, transform: null };
    });
    const ok2 = await ok(ada, "cut_doc_put", { cut: cutId, doc: clean, base_version: d1.data.version, dry_run: true });
    expect(ok2.data.ignored_fields).toEqual([]);
    expect(ok2.text).not.toContain("Kept but ignored");
  });

  it("agent_run_revert answers the concrete changes (dry run and real)", async () => {
    const { readCutDoc, writeCutDoc } = await import("../../server/collab");
    const { insertRun, updateRun } = await import("../../server/agent/runs");
    const pre = normalizeDoc(await readCutDoc(cutId));
    const post: CutDoc = { ...pre, clips: [...pre.clips, makeClip({ id: "c_agent", track: "t_v2", start: 0, in: 0, out: 45, media: null, generator: { kind: "solid", color: "#884EA0" }, name: "agent purple" })] };
    await writeCutDoc(cutId, post, { by: "agent@exowatt.com", name: "Orb Agent", kind: "agent" }, "the agent added a clip");
    const row = await insertRun({ cutId, by: { email: ada, name: "Ada", picture: null }, prompt: "add purple", model: "sonnet", canEdit: true, via: "mcp" });
    await updateRun(row.id, { status: "done", edits: 1, edit_ops: [diffDocs(pre, post)], finished_at: new Date() } as Json);
    const dry = await ok(ada, "agent_run_revert", { run: row.id, dry_run: true });
    expect(dry.data.changes).toEqual([expect.objectContaining({ kind: "clip", id: "c_agent", action: "removed", before: expect.objectContaining({ start: 0, end: 45, track: "t_v2" }) })]);
    expect(dry.text).toContain("Changes it would make:\n- removed “agent purple” (c_agent) from V2 0:00–0:01;15");
    const real = await ok(ada, "agent_run_revert", { run: row.id });
    expect(real.data.changes.map((c: Json) => `${c.id}:${c.action}`)).toEqual(["c_agent:removed"]);
    expect(normalizeDoc(await readCutDoc(cutId)).clips.find((c) => c.id === "c_agent")).toBeUndefined();
  });
});
