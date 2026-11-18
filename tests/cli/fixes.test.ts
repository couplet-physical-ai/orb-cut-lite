/**
 * Phase 3 fixes from the real-agent evals (FIXES.md, worker FIX-CLI): one JSON document for every
 * --json outcome, CLI-native hints, innermost exit codes, side-effect-free `doc get --json`, doc put
 * conflicts saved with the rebase command, agent steps / full tables / run ids in text, the
 * complete help index, `ocl redo`, and op help with JSON field names and a JSON op example.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { exampleOp } from "../../cli/edit";
import { cliText, detailLines } from "../../cli/hints";
import { mainHelp } from "../../cli/help";
import { LOCAL_COMMANDS } from "../../cli/local-commands";
import { commandTable } from "../../cli/run";
import { innerSummary, redoTarget, undoDepth, undoTarget } from "../../cli/commands/redo";
import { opCommandSpecs } from "../../shared/capabilities/cli";
import { CAPABILITIES } from "../../shared/capabilities/index";
import { OP_SCHEMAS } from "../../shared/capabilities/ops";
import type { CapabilityDef } from "../../shared/capabilities/types";
import { CUT_ID, RUN_ID, sandbox, startMock, type MockServer, type Sandbox } from "./helpers";

let mock: MockServer;
let sb: Sandbox;

beforeAll(async () => {
  mock = await startMock();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => {
  mock.reset();
  sb = sandbox({ ORB_CUT_LITE_URL: mock.url, OCL_AS: "maya@exowatt.com", OCL_CUT: CUT_ID });
});
afterEach(() => sb.cleanup());

const lastCall = (name: string) => [...mock.calls].reverse().find((c) => c.name === name)!;
const iso = () => new Date().toISOString();
const entry = (o: Record<string, unknown>) => ({ id: `l_${Math.random().toString(36).slice(2, 8)}`, at: iso(), by: "maya@exowatt.com", name: "Maya", kind: "human", summary: "x", on_behalf_of: null, run_id: null, batch_id: null, undone: false, ...o });

describe("1. one JSON document for every --json outcome", () => {
  it("a failed export is ONE document: the error with the render in details", async () => {
    mock.tools.render_get = (_a, { mock: m }) => {
      m.state.render!.status = "failed";
      return { structured: { render: { id: "b4dd6f5b-a047-4fe7-916b-a7d040d35e40", cut_id: CUT_ID, preset: "final", status: "failed", done: true, progress: null, chapter: null, start: null, end: null, error: "the timeline uses media that is missing", size: null, duration_frames: 90, audio_levels: null, watch_url: "x", by: { email: "maya@exowatt.com", name: "Maya", picture: null }, created_at: iso(), finished_at: iso() } }, text: "Render failed." };
    };
    const r = await sb.run(["export", "--final", "--json"]);
    expect(r.code).toBe(1);
    const doc = JSON.parse(r.stdout);
    expect(Object.keys(doc)).toEqual(["error"]);
    expect(doc.error).toMatchObject({ code: "render_failed", details: { render: { status: "failed", error: "the timeline uses media that is missing" } } });
    expect(r.stderr).toContain("ocl render show b4dd6f5b");
  });

  it("-o - with --json is refused (both would write to stdout)", async () => {
    const r = await sb.run(["frame", "1s", "-o", "-", "--json"]);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).error.message).toContain("pick one");
  });
});

describe("2. CLI-native hints", () => {
  it("rewrites tools, field: value and details.X from the registry", () => {
    expect(cliText("Delete those clips (details.clips) first, or pass force: true to delete them with it.", { capability: "media_delete", printed: new Set(["clips"]) })).toBe("Delete those clips (the clips listed below) first, or pass --force to delete them with it.");
    expect(cliText("ask the owner (share_get lists them).")).toBe("ask the owner (`ocl share` lists them).");
    expect(cliText("Wait for it (agent_run_get wait_seconds) or cancel it first.")).toBe("Wait for it (`ocl agent show` --wait) or cancel it first.");
    expect(cliText("Use video or image media (media_list kind video).")).toBe("Use video or image media (`ocl media ls` --kind video).");
    expect(cliText("unlock the track (set_track locked: false) first", { capability: "cut_edit", op: "move" })).toBe("unlock the track (`ocl edit set-track` --no-locked) first");
    expect(cliText("Use per: scene, per: clip or count instead.", { capability: "cut_storyboard" })).toBe("Use --per scene, --per clip or count instead.");
    // a value that is not one of the field's choices is prose, not a flag
    expect(cliText("count: evenly spaced; per: one per clip.", { capability: "cut_storyboard" })).toBe("count: evenly spaced; per: one per clip.");
    expect(cliText('on Titles 2 (placement "overwrite" replaces it)', { capability: "cut_edit", op: "title" })).toBe("on Titles 2 (--placement overwrite replaces it)");
    expect(cliText('on Titles 2 (placement "overwrite" replaces it)', { capability: "cut_edit", batch: true })).toBe('on Titles 2 (placement "overwrite" replaces it)');
    expect(cliText("Nothing was written. op #1 (index 0, set_clip): no", { capability: "cut_edit", op: "set_clip" })).toBe("Nothing was written. op #1 (index 0, set_clip): no");
    expect(cliText('position: "top_right" with scale 0.15', { capability: "cut_edit", op: "add_clip" })).toBe("--position top-right with scale 0.15");
    expect(cliText("retry with that base_version.", { capability: "cut_doc_put" })).toBe("retry with that --base-version.");
    expect(cliText("details.doc is the current state", { capability: "cut_doc_put", saved: { doc: "/tmp/a.v5.json" } })).toBe("the file /tmp/a.v5.json is the current state");
    expect(cliText("details.doc is the current state", { json: true })).toBe("details.doc is the current state");
    expect(cliText("details.doc is the current state", {})).toBe("`.error.details.doc` (--json) is the current state");
    // names people typed, URLs and JSON stay as they are
    expect(cliText("No clip “media_list” at https://x.test/a_b?q=cut_get; try {\"op\":\"set_clip\"}")).toBe("No clip “media_list” at https://x.test/a_b?q=cut_get; try {\"op\":\"set_clip\"}");
    // a JSON batch keeps op names and op fields
    expect(cliText("unlock the track (set_track locked: false); dry_run: true checks it", { capability: "cut_edit", batch: true })).toBe("unlock the track (set_track locked: false); --dry-run checks it");
  });

  it("prints the details an error points at under it", () => {
    const d = detailLines("“intro.mp4” is used by 1 clip.", "Delete those clips (details.clips) first", { clips: ["c_sz60387lby"], role: "editor" });
    expect(d.lines).toEqual(["Clips: c_sz60387lby"]);
    expect(cliText("details.role is yours, details.need the role it takes", { values: { role: "viewer", need: "editor" } })).toBe("role (viewer) is yours, need (editor) the role it takes");
    const c = detailLines("No cut “Smok”. Did you mean “Smoke” (207e1c41)?", undefined, { candidates: [{ id: "207e1c41", label: "Smoke" }] });
    expect(c.lines).toEqual([]);
    const e = detailLines("Nothing was written. op 0 (split): bad", undefined, { errors: [{ index: 0, op: "split", message: "a", code: "bad_time" }, { index: 2, op: "trim", path: "clip", message: "No clip “Intro”", nearest: ["Intro 2"] }] });
    expect(e.lines).toEqual(["Problems (2):", "  op #1 (split): a", "  op #3 (trim) clip: No clip “Intro”", "    Did you mean: Intro 2?"]);
  });

  it("media rm in use: --force in the hint, the clip ids in text, the hint translated in --json too", async () => {
    mock.tools.media_delete = () => ({ error: { code: "in_use", status: 409, message: "“intro.mp4” is used by 1 clip.", hint: "Delete those clips (details.clips) first, or pass force: true to delete them with it.", details: { clips: ["c_sz60387lby"] } } });
    const r = await sb.run(["media", "rm", "intro.mp4", "--yes"]);
    expect(r.code).toBe(5);
    expect(r.stderr).toContain("Clips: c_sz60387lby");
    expect(r.stderr).toContain("Hint: Delete those clips (the clips listed below) first, or pass --force to delete them with it.");
    const j = await sb.run(["media", "rm", "intro.mp4", "--yes", "--json"]);
    expect(JSON.parse(j.stdout).error).toMatchObject({ code: "in_use", hint: "Delete those clips (details.clips) first, or pass --force to delete them with it.", details: { clips: ["c_sz60387lby"] } });
  });

  it("server texts on success name commands too; `ocl call` keeps the server's words", async () => {
    mock.tools.cut_get = () => ({ structured: { cut: {} } as never, text: "Read the full timeline with cut_get detail: full." });
    mock.tools.share_get = () => ({ error: { code: "forbidden", status: 403, message: "You are a viewer.", hint: "ask the owner (share_get lists them)." } });
    const c = await sb.run(["call", "share_get", '{"cut":"x"}']);
    expect(c.stderr).toContain("share_get lists them");
    const s = await sb.run(["share"]);
    expect(s.code).toBe(4);
    expect(s.stderr).toContain("`ocl share` lists them");
  });
});

describe("3. exit codes follow the innermost error code", () => {
  const badTime = { code: "invalid_edit", status: 422, message: "Nothing was written. op 0 (split): “1.5” is ambiguous: write \"1.5s\" (seconds) or \"45f\".", hint: "Times are frames (90) or strings.", details: { errors: [{ index: 0, op: "split", path: "at", code: "bad_time", message: "“1.5” is ambiguous" }] } };

  it("bad_time is exit 2 from frame and from edit (a batch refused for one reason)", async () => {
    mock.tools.cut_frame = () => ({ error: { code: "bad_time", status: 400, message: "“1.5” is ambiguous: write \"1.5s\"." } });
    mock.tools.cut_edit = () => ({ error: badTime });
    const f = await sb.run(["frame", "1.5", "--json"]);
    expect(f.code).toBe(2);
    expect(JSON.parse(f.stdout).error.code).toBe("bad_time");
    const e = await sb.run(["edit", "split", "1.5", "--json"]);
    expect(e.code).toBe(2);
    expect(JSON.parse(e.stdout).error).toMatchObject({ code: "bad_time", status: 400, details: { errors: [{ code: "bad_time" }] } });
    const b = await sb.run(["edit", "-"], { stdin: '[{"op":"split","at":"1.5"}]' });
    expect(b.code).toBe(2);
  });

  it("mixed reasons stay invalid_edit (exit 5)", async () => {
    mock.tools.cut_edit = () => ({ error: { ...badTime, details: { errors: [...badTime.details.errors, { index: 1, op: "trim", code: "not_found", message: "No clip" }] } } });
    const e = await sb.run(["edit", "-", "--json"], { stdin: '[{"op":"split","at":"1.5"},{"op":"trim","clip":"x","duration":"1s"}]' });
    expect(e.code).toBe(5);
    expect(JSON.parse(e.stdout).error.code).toBe("invalid_edit");
  });
});

describe("4. doc get / doc put", () => {
  it("doc get --json writes no file; -o does", async () => {
    const r = await sb.run(["doc", "get", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ version: 7, doc: { format: "orb-cut/1" } });
    expect(readdirSync(sb.dir).filter((f) => f.endsWith(".json"))).toEqual([]);
    const o = await sb.run(["doc", "get", "--json", "-o", "mine.json"]);
    expect(JSON.parse(o.stdout).file).toBe(join(sb.dir, "mine.json"));
    expect(existsSync(join(sb.dir, "mine.json"))).toBe(true);
  });

  it("a conflict saves the cut as it is now next to the file and prints the rebase command", async () => {
    const current = { schema: "orb-cut/1", fps: 30, tracks: [], background: "#000000" };
    mock.tools.cut_doc_put = () => ({ error: { code: "conflict", status: 409, message: "The cut changed since version 4: it is version 5 now. Rebase your change onto details.doc and put it with base_version 5.", hint: "details.version and details.doc are the current state: rebase onto them and retry with that base_version.", details: { version: 5, doc: current } } });
    writeFileSync(join(sb.dir, "fn.upper.json"), JSON.stringify({ schema: "orb-cut/1", fps: 30, tracks: [] }));
    const r = await sb.run(["doc", "put", "fn.upper.json", "--base-version", "4", "--summary", "upper case titles"]);
    expect(r.code).toBe(5);
    const saved = join(sb.dir, "fn.upper.v5.json");
    expect(JSON.parse(readFileSync(saved, "utf8"))).toEqual(current);
    expect(r.stderr).toContain("Saved the cut as it is now (version 5) to fn.upper.v5.json.");
    expect(r.stderr).toContain(`ocl doc put fn.upper.v5.json --cut ${CUT_ID} --base-version 5 --summary 'upper case titles'`);
    const j = await sb.run(["doc", "put", "fn.upper.json", "--base-version", "4", "--json"]);
    const err = JSON.parse(j.stdout).error;
    expect(err).toMatchObject({ code: "conflict", details: { version: 5, doc: current, doc_file: join(sb.dir, "fn.upper.v5-2.json") } });
    expect(err.details.rebase_command).toContain("--base-version 5");
  });
});

describe("5. agent steps, full tables, run ids", () => {
  it("agent show --include-steps prints the steps in text", async () => {
    mock.state.run = { status: "done", polls: 5, model: "sonnet", prompt: "tighten" };
    mock.tools.agent_run_get = (a) => ({
      structured: {
        run: { id: RUN_ID, cut_id: CUT_ID, by: { email: "maya@exowatt.com", name: "Maya", picture: null }, prompt: "tighten", model: "sonnet", status: "done", done: true, summary: "ok", error: null, edits: 1, can_edit: true, can_revert: true, via: "cli", steps: 2, queue_position: null, reverted_at: null, created_at: iso(), finished_at: iso() },
        reply: "Done.",
        ...(a.include_steps ? { steps: [{ id: "m1", role: "tool", by: "agent", name: "Orb Agent", text: "Read the timeline", at: iso(), run_id: RUN_ID, status: "done", tool: "get_timeline" }, { id: "m2", role: "tool", by: "agent", name: "Orb Agent", text: "Trimmed “Intro” to 8 s\nand more", at: iso(), run_id: RUN_ID, status: "done", tool: "edit" }] } : {}),
      },
      text: "Done.",
    });
    const r = await sb.run(["agent", "show", RUN_ID, "--include-steps"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Steps (2):");
    expect(r.stdout).toContain("1. get_timeline: Read the timeline");
    expect(r.stdout).toContain("2. edit: Trimmed “Intro” to 8 s");
    expect(r.stdout).toContain("      and more");
  });

  it("activity shows batch and run ids; long summaries are whole off a terminal; --full/--wide on one", async () => {
    const long = `added “sunrise.mp4” on V1 at 0:00 (8 s), added “Yard” on V1 at 0:08 (7 s), added title “Field notes” on Titles and more words to pass seventy characters`;
    mock.tools.cut_activity = () => ({ structured: { entries: [entry({ summary: long, run_id: RUN_ID, kind: "agent" }), entry({ summary: "trimmed “Intro” (via CLI)", batch_id: "9a1c0000-0000-4000-8000-000000000001" })], next_cursor: null }, text: "2 entries." });
    const r = await sb.run(["activity"]);
    expect(r.stdout).toContain(long);
    expect(r.stdout).toContain(RUN_ID);
    expect(r.stdout).toContain("9a1c0000-0000-4000-8000-000000000001");
    expect(r.stdout.split("\n")[0]).toMatch(/BATCH\s+RUN\s+ID/);
    expect(r.stderr).toContain("ocl agent revert RUN");
    const t = await sb.run(["activity"], { tty: true });
    expect(t.stdout).not.toContain(long);
    expect(t.stderr).toContain("--full shows them whole");
    const w = await sb.run(["activity", "--wide"], { tty: true });
    expect(w.stdout).toContain(long);
    const f = await sb.run(["chat", "--full"], { tty: true });
    expect(f.code).toBe(0);
  });
});

describe("6. the help index lists every command", () => {
  it("every generated and local command, redo right after undo", () => {
    const h = mainHelp();
    for (const e of commandTable()) expect(h, e.spec.path.join(" ")).toContain(`  ${e.spec.path.join(" ")}`);
    for (const c of LOCAL_COMMANDS) expect(h, c.name).toContain(`  ${c.name}`);
    for (const w of ["storyboard", "undo", "redo", "guide"]) expect(h).toMatch(new RegExp(`^  ${w}\\b`, "m"));
    expect(h.indexOf("  redo [CUT]")).toBeGreaterThan(h.indexOf("  undo [CUT]"));
    // short: one line per command
    for (const l of h.split("\n").filter((x) => /^ {2}[a-z]/.test(x))) expect(l.length, l).toBeLessThan(140);
  });

  it("ocl undo --help mentions redo", async () => {
    const r = await sb.run(["undo", "--help"]);
    expect(r.stdout).toContain("Redo: `ocl redo`");
  });
});

describe("redo", () => {
  it("reads the undo depth of a summary", () => {
    expect(undoDepth("trimmed “Intro” (via CLI)")).toBe(0);
    expect(undoDepth("undid “trimmed “Intro””")).toBe(1);
    expect(undoDepth("undid “undid “trimmed “Intro””” (via CLI)")).toBe(2);
    expect(innerSummary("undid “undid “trimmed “Intro””” (via CLI)")).toBe("trimmed “Intro”");
  });

  it("picks the newest undo still in place; a fresh edit ends the chain", () => {
    const me = "maya@exowatt.com";
    const u1 = entry({ summary: "undid “b1”", batch_id: "u1" });
    const u2 = entry({ summary: "undid “b2”", batch_id: "u2", undone: true });
    const r2 = entry({ summary: "undid “undid “b2””", batch_id: "r2" });
    expect(redoTarget([r2, u2, u1, entry({ summary: "b2", batch_id: "b2", undone: true })], me)).toBe(u1);
    expect(redoTarget([entry({ summary: "b3", batch_id: "b3" }), u1], me)).toBe("edited");
    expect(redoTarget([r2, u2, entry({ summary: "b1", batch_id: "b1" })], me)).toBe("redone");
    expect(redoTarget([entry({ summary: "undid “x”", batch_id: "o1", by: "ada@exowatt.com" })], me)).toBe(null);
  });

  it("ocl undo (no --batch) undoes my newest edit or redo, never an undo: two undos go back two steps", async () => {
    const me = "maya@exowatt.com";
    const u2 = entry({ summary: "undid “b2”", batch_id: "u2" });
    const b2 = entry({ summary: "b2", batch_id: "b2", undone: true });
    const b1 = entry({ summary: "b1", batch_id: "b1" });
    expect(undoTarget([u2, b2, b1], me)).toBe(b1);
    const r2 = entry({ summary: "undid “undid “b2””", batch_id: "r2" });
    expect(undoTarget([r2, { ...u2, undone: true }, b2, b1], me)).toBe(r2);
    expect(undoTarget([u2, b2], me)).toBe(null);
    mock.tools.cut_activity = () => ({ structured: { entries: [{ ...u2, batch_id: "44444444-0000-4000-8000-000000000004" }, { ...b2 }, { ...b1, batch_id: "55555555-0000-4000-8000-000000000005" }], next_cursor: null }, text: "" });
    const r = await sb.run(["undo"]);
    expect(r.code).toBe(0);
    expect(lastCall("cut_undo").args.batch).toBe("55555555-0000-4000-8000-000000000005");
    // --batch is sent as given
    await sb.run(["undo", "--batch", "44444444"]);
    expect(lastCall("cut_undo").args.batch).toBe("44444444");
  });

  it("ocl redo undoes the newest undo; nothing to redo is exit 5", async () => {
    mock.tools.cut_activity = () => ({ structured: { entries: [entry({ summary: "undid “trimmed “Intro”” (via CLI)", batch_id: "11111111-0000-4000-8000-000000000001" }), entry({ summary: "trimmed “Intro” (via CLI)", batch_id: "22222222-0000-4000-8000-000000000002", undone: true })], next_cursor: null }, text: "" });
    mock.tools.cut_undo = (a) => ({ structured: { written: true, dry_run: false, undone: String(a.batch), batch_id: "33333333-0000-4000-8000-000000000003", summary: "undid “undid …”", kept: [], changes: [], duration_frames: 90, duration_tc: "0:03" }, text: "Undid it." });
    const r = await sb.run(["redo"]);
    expect(r.code).toBe(0);
    expect(lastCall("cut_undo").args).toMatchObject({ cut: CUT_ID, batch: "11111111-0000-4000-8000-000000000001" });
    expect(r.stdout).toContain("Redid “trimmed “Intro””");
    const j = await sb.run(["redo", "--json", "--dry-run"]);
    expect(JSON.parse(j.stdout)).toMatchObject({ redone: "trimmed “Intro”", undo_batch: "11111111-0000-4000-8000-000000000001" });
    expect(lastCall("cut_undo").args.dry_run).toBe(true);
    mock.tools.cut_activity = () => ({ structured: { entries: [entry({ summary: "trimmed “Intro” (via CLI)", batch_id: "22222222-0000-4000-8000-000000000002" })], next_cursor: null }, text: "" });
    const n = await sb.run(["redo", "--json"]);
    expect(n.code).toBe(5);
    expect(JSON.parse(n.stdout).error).toMatchObject({ code: "nothing_to_undo" });
    expect(JSON.parse(n.stdout).error.message).toContain("Nothing to redo");
  });
});

describe("8. op help: JSON field names and a JSON op example", () => {
  it("every op example converts to a JSON op the registry accepts", async () => {
    for (const o of opCommandSpecs()) {
      for (const ex of o.examples) {
        const op = await exampleOp(ex);
        expect(op, ex).not.toBeNull();
        const r = (OP_SCHEMAS as Record<string, { safeParse(v: unknown): { success: boolean; error?: unknown } }>)[String(op!.op)].safeParse(op);
        expect(r.success, `${ex} -> ${JSON.stringify(op)}: ${String(r.error)}`).toBe(true);
      }
    }
  });

  it("add-clip --help shows [JSON start] for --at and the JSON op", async () => {
    const r = await sb.run(["edit", "add-clip", "--help"]);
    expect(r.stdout).toMatch(/--start, --at <time>\s+\[JSON start\]/);
    expect(r.stdout).toContain('= {"op":"add_clip","media":"intro.mp4","start":0,"duration":"8s"}');
    const s = await sb.run(["help", "edit", "set-clip"]);
    expect(s.stdout).toMatch(/--fade-in <time>\s+\[JSON fade_in\]/);
    expect(s.stdout).toMatch(/--style-color <text>\s+\[JSON style\.color\]/);
  });
});

describe("registry sanity for the hints", () => {
  it("every capability has a command the hints can name", () => {
    for (const c of CAPABILITIES) expect(cliText(c.name), c.name).toMatch(/^`ocl [a-z -]+`$/);
  });
});

describe("7. new op fields derive into readable flags", () => {
  it("--x/--y with --scale sets the transform (an exact centre and its size); --position keeps --scale as is", async () => {
    await sb.run(["edit", "set-clip", "Logo", "--x", "0.2", "--y", "0.8", "--scale", "0.25"]);
    expect(lastCall("cut_edit").args.ops).toEqual([{ op: "set_clip", clips: ["Logo"], transform: { x: 0.2, y: 0.8, scale: 0.25 } }]);
    await sb.run(["edit", "add-clip", "logo.png", "--position", "top-right", "--scale", "0.15", "--at", "2s"]);
    expect(lastCall("cut_edit").args.ops).toEqual([{ op: "add_clip", media: "logo.png", position: "top_right", scale: 0.15, start: "2s" }]);
  });

  it("a transform object, a position enum with _, numbers: --x/--y/--scale/--position top-right/--no-transform", async () => {
    const { z } = await import("zod");
    const { commandSpecs } = await import("../../shared/capabilities/cli");
    const { parseArgv } = await import("../../cli/argv");
    const { flagValue, setField, Inputs } = await import("../../cli/values");
    const { PassThrough } = await import("node:stream");
    const cap = {
      name: "fake_place",
      group: "timeline",
      title: "t",
      summary: "s",
      description: "d",
      input: z.strictObject({
        transform: z.object({ x: z.number().min(0).max(1).optional(), y: z.number().optional(), scale: z.number().optional() }).nullable().optional().describe("where and how big"),
        position: z.enum(["top_left", "top", "top_right", "center", "bottom_right"]).optional(),
        scale: z.number().min(0.05).max(4).optional(),
        target_lufs: z.number().optional(),
        general_access: z.enum(["edit", "view", "none"]).optional(),
      }),
      output: z.looseObject({}),
      annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
      role: "editor",
      errors: [],
      cli: { path: ["fake"] },
      examples: [],
    } as unknown as CapabilityDef;
    const [spec] = commandSpecs(cap);
    const by = (n: string) => spec.flags.find((f) => f.name === n)!;
    expect(by("transform-x").aliases).toEqual(["x"]);
    expect(by("transform-y").aliases).toEqual(["y"]);
    expect(by("general-access").aliases).toEqual(["access"]);
    expect(by("position").arg).toBe("<choice>");
    expect(by("general-access").arg).toBe("<edit|view|none>");
    expect(by("transform").nullable).toBe(true);
    const p = parseArgv(["--position", "top-right", "--scale", "0.15", "--x", "0.9", "--target-lufs", "-16", "--access", "view"], spec.flags, "ocl fake");
    const s = new PassThrough();
    s.end();
    const ins = new Inputs("/", s, {});
    const input: Record<string, unknown> = {};
    for (const f of spec.flags) {
      const raws = p.values.get(f.name);
      if (raws?.length && f.field) setField(input, f.field, await flagValue(f, raws, ins));
    }
    expect(input).toEqual({ position: "top_right", scale: 0.15, transform: { x: 0.9 }, target_lufs: -16, general_access: "view" });
    const n = parseArgv(["--no-transform"], spec.flags, "ocl fake");
    expect(n.values.get("transform")).toEqual([null]);
  });
});
