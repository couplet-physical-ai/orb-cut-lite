/**
 * Phase-3 answer hygiene (FIXES items 9, 12, 13, 15, 16; no database): "did you mean" in every
 * not_found message, tool names that exist, one time/duration format that reads back, the
 * tools/list budget, replay marking, paging text, and the in-app agent's prompt and closing line.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CAPABILITIES, LEGACY_TOOL_NAMES, MCP_INSTRUCTIONS } from "../../shared/capabilities";
import { CapabilityError, ERROR_CODE_NAMES } from "../../shared/capabilities/errors";
import { opFieldNames } from "../../shared/capabilities/catalogue";
import { OP_HINTS, OP_NAMES, OP_SCHEMAS, type OpName } from "../../shared/capabilities/ops";
import { didYouMean, resolveChapter, resolveClip, resolveMarker, resolveScene, resolveTrack, type RefContext } from "../../shared/capabilities/resolve";
import { parseTime, REFS_AND_TIMES, timeLabel } from "../../shared/capabilities/time";
import type { CapabilityDef } from "../../shared/capabilities/types";
import { durationLabel } from "../../shared/model/time";
import type { CutMedia } from "../../shared/model";
import { replayed, tidy, withOrigin, withPaging } from "../../server/capabilities/dispatch";
import { endOnce, tc } from "../../server/agent/format";
import { formatErrors, parseOps } from "../../server/agent/ops";
import { systemPrompt } from "../../server/agent/prompt";
import { madeLine } from "../../server/agent/runner";
import { timelineText } from "../../server/agent/timeline";
import { mcpTools, TOOLS_LIST_BUDGET } from "../../server/mcp";
import { clip, doc, media } from "../model/helpers";

const caps = CAPABILITIES as readonly CapabilityDef[];
const MEDIA: CutMedia[] = [media("m_a", { name: "Interview.mp4" }), media("m_b", { name: "Broll.mov" })];
const ctx: RefContext = { media: new Map(MEDIA.map((m) => [m.id, m])) };

function fixture() {
  const d = doc([clip({ id: "c_intro", media: "m_a", start: 0, out: 90, name: "Intro" }), clip({ id: "c_broll", media: "m_b", start: 90, out: 60, name: "Broll" })]);
  d.scenes = [
    { id: "s_open", name: "Opening", start: 0, end: 90, color: null } as never,
    { id: "s_mid", name: "Middle", start: 90, end: 150, color: null } as never,
  ];
  d.chapters = [{ id: "ch_one", name: "Part one", scenes: ["s_open", "s_mid"], color: null } as never];
  d.markers = [{ id: "mk_beat", name: "Beat", frame: 45, color: null } as never];
  return d;
}

function caught(fn: () => unknown): CapabilityError {
  try {
    fn();
  } catch (e) {
    if (e instanceof CapabilityError) return e;
    throw e;
  }
  throw new Error("expected a CapabilityError");
}

describe("item 9: not_found says the fix in its message", () => {
  it("formats the first three suggestions with their ids", () => {
    expect(didYouMean([])).toBe("");
    expect(didYouMean([{ id: "c_a", label: "“A”" }])).toBe(" Did you mean “A” (c_a)?");
    expect(didYouMean([{ id: "c_a", label: "“A”" }, { id: "c_b", label: "“B”" }, { id: "c_c", label: "“C”" }, { id: "c_d", label: "“D”" }])).toBe(" Did you mean “A” (c_a), “B” (c_b) or “C” (c_c)?");
  });

  it("clips, tracks, scenes, chapters and markers: message + details.candidates", () => {
    const d = fixture();
    const c = caught(() => resolveClip(d, "Intr", ctx));
    expect(c.body.code).toBe("not_found");
    expect(c.body.message).toMatch(/Did you mean “Intro” \(c_intro\)/);
    expect((c.body.details as { candidates: unknown[] }).candidates[0]).toEqual({ id: "c_intro", label: "“Intro”" });
    const t = caught(() => resolveTrack(d, "V3", ctx));
    expect(t.body.message).toMatch(/Did you mean “V\d” \(t_/);
    const s = caught(() => resolveScene(d, "Openin", ctx));
    expect(s.body.message).toContain("Did you mean “Opening” (s_open)?");
    const at = caught(() => resolveScene(d, "@10s", ctx));
    expect(at.body.message).toMatch(/No scene covers 0:10\. Did you mean “Middle” 0:03–0:05 \(s_mid\)/);
    const ch = caught(() => resolveChapter(d, "Part on", ctx));
    expect(ch.body.message).toContain("“Part one” (ch_one)");
    const mk = caught(() => resolveMarker(d, "Bet", ctx));
    expect(mk.body.message).toContain("“Beat” (mk_beat)");
    const near = caught(() => resolveMarker(d, "@3s", ctx));
    expect(near.body.message).toContain("“Beat” at 0:01;15 (mk_beat)");
    // a clip at an empty time names the closest clips
    const gap = caught(() => resolveClip(d, "V1@20s", ctx));
    expect(gap.body.message).toMatch(/No clip on V1 at 0:20\. Did you mean “Broll” \(c_broll\)/);
  });

  it("hints with <server> get the real origin", () => {
    const e = withOrigin(new CapabilityError("not_found", "x", { hint: "Make a key at <server>/settings/keys." }), "https://cut.example");
    expect(e.body.hint).toBe("Make a key at https://cut.example/settings/keys.");
  });

  it("every tool name mentioned in the registry, hints and server strings exists", () => {
    // tools, plus the legacy names that still work and error codes (media_not_ready is a code, not a tool)
    const names = new Set<string>([...caps.map((c) => c.name), ...Object.keys(LEGACY_TOOL_NAMES), ...ERROR_CODE_NAMES]);
    const TOOL = /\b(?:cut|media|render|version|share|key|agent|chat|people)_[a-z_]+[a-z]\b|\bwhoami\b/g;
    // field names and other identifiers that look like tools but are not
    const NOT_TOOLS = new Set(["cut_id", "media_id", "render_id", "agent_run", "key_id", "share_url", "media_kind", "chat_id", "cut_ref", "media_ref", "agent_runs", "cut_members", "media_frames", "agent_person", "render_url", "cut_url", "media_url", "share_link", "key_prefix", "cut_access", "cut_info", "cut_doc", "media_list_", "people_hits", "version_n", "cut_name", "media_name", "render_preset", "key_name", "cut_summary", "chat_message", "agent_models", "agent_limits", "agent_color", "render_watch", "media_status", "render_status", "cut_presence_", "agent_key"]);
    const bad: string[] = [];
    const check = (where: string, text: unknown) => {
      if (typeof text !== "string") return;
      for (const m of text.matchAll(TOOL)) {
        const n = m[0];
        if (names.has(n) || NOT_TOOLS.has(n) || /_(id|ids|url|at|by|n|frames|count|tc|status|kind|role|email|name|json|row|rows|ref|refs)$/.test(n)) continue;
        bad.push(`${where}: ${n}`);
      }
    };
    const walk = (where: string, v: unknown) => {
      if (typeof v === "string") check(where, v);
      else if (Array.isArray(v)) v.forEach((x, i) => walk(`${where}[${i}]`, x));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (k !== "required") walk(`${where}.${k}`, x);
    };
    for (const t of mcpTools()) walk(t.name, { d: t.description, i: t.inputSchema, o: t.outputSchema });
    for (const c of caps) walk(`${c.name}.examples`, c.examples);
    walk("OP_HINTS", OP_HINTS);
    walk("OP_SCHEMAS", Object.fromEntries(Object.entries(OP_SCHEMAS).map(([k, v]) => [k, (v as { description?: string }).description])));
    check("MCP_INSTRUCTIONS", MCP_INSTRUCTIONS);
    // quoted strings in server/** and shared/** sources
    const files: string[] = [];
    const list = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) list(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    list("server");
    list("shared");
    for (const f of files) {
      const src = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const m of src.matchAll(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|'(?:[^'\\\n]|\\.)*'/g)) {
        const s = m[0];
        // SQL (table and column names) is not a tool mention
        if (/\b(select|insert into|update|delete from|create table|where)\b/i.test(s)) continue;
        check(f, s);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("item 12: one time format, durations with one decimal", () => {
  it("timeLabel reads back exactly for many frames and rates", () => {
    for (const fps of [24, 25, 30, 60, 23.976, 29.97, 59.94]) {
      for (const f of [0, 1, 2, 14, 29, 30, 31, 59, 60, 61, 89, 577, 1799, 1800, 1801, 3599, 3600, 107_999, 108_000, 108_001, 250_001]) {
        const label = timeLabel(f, fps);
        expect(parseTime(label, fps), `${f} @ ${fps}: ${label}`).toBe(f);
      }
    }
    expect(timeLabel(577, 30)).toBe("0:19;07");
    expect(timeLabel(60, 30)).toBe("0:02");
    expect(timeLabel(108_015, 30)).toMatch(/^1:00:00;15$/);
  });

  it("the agent/MCP timeline text uses it (no SMPTE 00:00:19:07)", () => {
    expect(tc(577, 30)).toBe("0:19;07");
    const t = timelineText(fixture(), { name: "Demo", media: ctx.media });
    expect(t).not.toMatch(/\d\d:\d\d:\d\d:\d\d/);
    expect(t).toContain("0:00–0:03");
  });

  it("durations: one decimal under a minute, never rounded to a whole second", () => {
    expect(durationLabel(795, 30)).toBe("26.5 s");
    expect(durationLabel(210, 30)).toBe("7 s");
    expect(durationLabel(15, 30)).toBe("0.5 s");
    expect(durationLabel(30 * 86.5, 30)).toBe("1 min 26.5 s");
    expect(durationLabel(30 * 60, 30)).toBe("1 min");
    expect(durationLabel(30 * 3725, 30)).toBe("1 h 02 min");
  });

  it("sentences end with exactly one period", () => {
    expect(endOnce("Added a title.")).toBe("Added a title.");
    expect(endOnce("Added a title..")).toBe("Added a title.");
    expect(endOnce("Added a title")).toBe("Added a title.");
    expect(endOnce("Done!")).toBe("Done!");
    expect(endOnce(null)).toBeNull();
    expect(tidy({ data: {}, message: "Run done: trimmed it.. (2 edits)." }).message).toBe("Run done: trimmed it. (2 edits).");
    expect(tidy({ data: {}, message: "Wait..." }).message).toBe("Wait...");
    expect(tidy({ data: {}, message: "ok", text: "range 0..1" }).text).toBe("range 0..1");
  });
});

describe("item 11: the timeline text", () => {
  it("counts, chapter ranges, the chapter of each scene, and filtered-out tracks", () => {
    const d = fixture();
    const v1 = d.tracks.find((t) => t.name === "V1")!.id;
    const a1 = d.tracks.find((t) => t.kind === "audio")!;
    const t = timelineText(d, { name: "Demo", media: ctx.media, tracks: [a1.id] });
    expect(t).toContain("2 clips, 2 scenes, 1 chapter, 1 marker.");
    expect(t).toContain(`V1 (${v1}`);
    expect(t).toMatch(/V1 \(t_[^)]*\): 2 clips \(not shown\)/);
    expect(t).toMatch(/ch_one “Part one” 0–150 \(0:00–0:05, 5 s\): scenes s_open, s_mid/);
    expect(t).toContain("s_open “Opening” 0–90 (0:00–0:03, 3 s) in chapter “Part one” (ch_one)");
    expect(t).toContain("duration 0–150");
  });
});

describe("item 13: tools/list fits the budget", () => {
  it(`is at most ${TOOLS_LIST_BUDGET} bytes as JSON of name, title, description, inputSchema, annotations`, () => {
    const tools = mcpTools();
    const lean = JSON.stringify(tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })));
    const full = JSON.stringify(tools);
    console.info(`tools/list: ${lean.length} bytes (${full.length} with output schemas)`);
    expect(lean.length).toBeLessThanOrEqual(TOOLS_LIST_BUDGET);
  });

  it("states the ref and time grammar once, in cut_edit, and keeps every field described", () => {
    const tools = mcpTools();
    const edit = tools.find((t) => t.name === "cut_edit")!;
    expect(edit.description).toContain(REFS_AND_TIMES);
    for (const t of tools) if (t.name !== "cut_edit") expect(t.description, t.name).not.toContain("Refs and times");
    const undescribed: string[] = [];
    for (const t of tools) for (const [k, p] of Object.entries((t.inputSchema.properties ?? {}) as Record<string, { description?: string }>)) if (!p.description?.trim()) undescribed.push(`${t.name}.${k}`);
    expect(undescribed).toEqual([]);
  });

  it("cut_edit's catalogue names every field of every op (required ones without ?), and keeps the examples", () => {
    const edit = mcpTools().find((t) => t.name === "cut_edit")!;
    const lines = new Map(edit.description!.split("\n").map((l) => [l.slice(0, l.indexOf(":")), l] as const));
    const missing: string[] = [];
    for (const op of OP_NAMES) {
      const line = lines.get(op);
      if (!line) {
        missing.push(`${op}: no line`);
        continue;
      }
      const shape = (OP_SCHEMAS[op] as unknown as { shape: Record<string, { isOptional(): boolean }> }).shape;
      const req = new Set(Object.entries(shape).filter(([k, s]) => k !== "op" && !s.isOptional()).map(([k]) => k));
      for (const f of opFieldNames(op)) {
        const re = new RegExp(`(\\{|; )${f}${req.has(f) ? "" : "\\?"}(:|;|\\})`);
        if (!re.test(line)) missing.push(`${op}.${f}${req.has(f) ? "" : "?"}`);
      }
    }
    expect(missing).toEqual([]);
    for (const t of mcpTools()) expect(t.description, t.name).toMatch(/Example/);
  });

  it("a schema mistake in an op answers that op's full field list in the error text", () => {
    for (const [ops, says] of [
      [[{ op: "add_clip", media: "x", positon: "top_right" }], 'add_clip has no field "positon". Did you mean "position"?'],
      [[{ op: "title" }], 'title needs "text".'],
      [[{ op: "transition", clip: "c_a", kind: "wipe" }], "kind:"],
    ] as const) {
      const r = parseOps(ops);
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      const text = formatErrors(r.errors);
      expect(text).toContain(says);
      const op = (ops[0] as { op: OpName }).op;
      expect(text).toContain(`The fields: ${op} {`);
      for (const f of opFieldNames(op)) expect(text, `${op}.${f}`).toContain(` ${f}`);
    }
  });
});

describe("item 10 / 15: paging text and replays", () => {
  it("a paged answer says the next cursor in its text", () => {
    expect(withPaging({ data: { next_cursor: "abc" }, message: "3 cuts." }).text).toBe("more: pass cursor abc");
    expect(withPaging({ data: { next_cursor: "abc" }, message: "3 cuts.", text: "a\nb" }).text).toBe("a\nb\nmore: pass cursor abc");
    expect(withPaging({ data: { next_cursor: null }, message: "3 cuts." }).text).toBeUndefined();
  });

  it("a replay is marked in data and text", () => {
    const r = replayed({ data: { written: true }, message: "Added a title." });
    expect(r.data).toEqual({ written: true, replayed: true });
    expect(r.message).toMatch(/^Added a title\. Replayed: /);
  });
});

describe("item 16: the in-app agent", () => {
  it("knows the placement, loudness, transition-mode and title-placement fields and says what it can't do", () => {
    const p = systemPrompt({ canEdit: true, askerName: "Ada" });
    for (const w of ["position", "scale", "transform", "target_lufs", '"overlap"', '"extend"', '"stack"', "share_set", "media_upload", "version_restore", "key_revoke"]) expect(p, w).toContain(w);
    expect(p).not.toMatch(/no position|can't (place|position|scale)|cannot (place|position|scale)/i);
    expect(p).toContain("never by ids");
    const api = systemPrompt({ canEdit: true, askerName: "Ada", via: "mcp" });
    expect(api).toContain("names AND ids");
  });

  it("closes with the ids of what it made", () => {
    const made = { clips: new Map([["c_t1", "Hello"]]), renders: [{ id: "r-1", preset: "preview", watch: "https://x/w/r-1" }] };
    expect(madeLine(made, "mcp")).toBe("For reference: preview render r-1 (watch: https://x/w/r-1); new clip c_t1 (“Hello”).");
    expect(madeLine(made, "app")).toBe("For reference: preview render r-1 (watch: https://x/w/r-1).");
    expect(madeLine({ clips: new Map(), renders: [] }, "cli")).toBe("");
  });
});
