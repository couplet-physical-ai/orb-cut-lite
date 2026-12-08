/**
 * v0.2.0 polish (POLISH.md item 12, worker CLI): comma lists in repeatable flags (decided per field
 * from the registry), distinct lines for the `ocl edit` shortcuts, and the render JSON fields in the
 * render commands' help (generated from the output schema).
 */
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { namesOf } from "../../cli/commas";
import { opTable } from "../../cli/edit";
import { editHelp } from "../../cli/help";
import { commandTable } from "../../cli/run";
import { splitCommas } from "../../cli/values";
import { commandSpecs, commaNote, commaRule, opCommandSpecs, outputFields, patternMayHoldComma } from "../../shared/capabilities/cli";
import { capabilityByName, CAPABILITIES } from "../../shared/capabilities/index";
import { OP_CLI_ALIASES } from "../../shared/capabilities/ops";
import { RenderOut } from "../../shared/capabilities/outputs";
import { ChapterRef, ClipRef, Email, MarkerRef, SceneRef, TrackRef } from "../../shared/capabilities/refs";
import { Position, Time } from "../../shared/capabilities/time";
import type { CapabilityDef } from "../../shared/capabilities/types";
import { CUT_ID, sandbox, startMock, synth, type MockServer, type Sandbox } from "./helpers";

type Obj = Record<string, unknown>;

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

const lastCall = (name: string) => [...mock.calls].reverse().find((c) => c.name === name);
const callsOf = (name: string) => mock.calls.filter((c) => c.name === name);
const lastOp = () => (lastCall("cut_edit")!.args.ops as Obj[])[0];
const itemSchema = (s: z.ZodType) => z.toJSONSchema(z.array(s), { io: "input", unrepresentable: "any" }).items as Parameters<typeof commaRule>[0];

/** a cut_get answer (valid for the registry) holding these clips, scenes, chapters and markers */
function cutGetWith(parts: { clips?: Obj[]; scenes?: Obj[]; chapters?: Obj[]; markers?: Obj[] }) {
  const js = z.toJSONSchema(capabilityByName("cut_get")!.output, { io: "output", unrepresentable: "any" }) as { properties: Record<string, { items: object }> };
  const one = (k: string, o: Obj) => ({ ...(synth(js.properties[k].items as never) as Obj), ...o });
  const base = synth(js as never) as Obj;
  return () => ({
    structured: {
      ...base,
      cut: { id: CUT_ID, name: "Launch teaser", description: "", role: "owner", owner: { email: "maya@exowatt.com", name: "Maya", picture: null }, general_access: "edit", updated_at: new Date().toISOString(), duration_frames: 90, fps: 30, url: "x", live: 0, created_at: new Date().toISOString(), can_edit: true, width: 1920, height: 1080, member_count: 1 },
      clips: (parts.clips ?? []).map((c) => one("clips", c)),
      scenes: (parts.scenes ?? []).map((c) => one("scenes", c)),
      chapters: (parts.chapters ?? []).map((c) => one("chapters", c)),
      markers: (parts.markers ?? []).map((c) => one("markers", c)),
    },
    text: "cut",
  });
}

describe("1. comma lists in repeatable flags", () => {
  it("every list flag has a rule from its item type (pinned: a new list field is a decision)", () => {
    const rules: Record<string, string> = {};
    for (const c of CAPABILITIES as readonly CapabilityDef[]) for (const s of commandSpecs(c)) for (const f of s.flags) if (f.type === "list") rules[`${s.path.join(" ")} --${f.name}`] = String(f.comma);
    for (const s of opCommandSpecs()) for (const f of s.flags) if (f.type === "list") rules[`edit ${s.name} --${f.name}`] = String(f.comma);
    expect(rules).toEqual({
      "cut show --tracks": "split",
      "storyboard --at": "times",
      "share add --emails": "split",
      "share access --emails": "split",
      "share rm --emails": "split",
      "media frame --at": "times",
      "edit move --clips": "clip",
      "edit split --clips": "clip",
      "edit split --tracks": "split",
      "edit delete --clips": "clip",
      "edit delete-range --tracks": "split",
      "edit set-clip --clips": "clip",
      "edit duplicate --clips": "clip",
      "edit duplicate --ids": "split",
      "edit delete-scenes --scenes": "scene",
      "edit group-chapter --scenes": "scene",
      "edit ungroup-chapter --chapters": "chapter",
      "edit delete-markers --markers": "marker",
      "edit ripple-delete --clips": "clip",
      "edit lift --clips": "clip",
      "edit blade --clips": "clip",
      "edit blade --tracks": "split",
      "edit nudge --clips": "clip",
    });
  });

  it("decides the rule from the item schema: refs, times, emails, ids, choices; free text never splits", () => {
    expect(commaRule(itemSchema(TrackRef))).toBe("split");
    expect(commaRule(itemSchema(ClipRef))).toBe("clip");
    expect(commaRule(itemSchema(SceneRef))).toBe("scene");
    expect(commaRule(itemSchema(ChapterRef))).toBe("chapter");
    expect(commaRule(itemSchema(MarkerRef))).toBe("marker");
    expect(commaRule(itemSchema(Time))).toBe("times");
    expect(commaRule(itemSchema(Position))).toBe("times");
    expect(commaRule(itemSchema(Email))).toBe("split");
    expect(commaRule(itemSchema(z.string().regex(/^c_[a-z0-9_]{1,40}$/)))).toBe("split");
    expect(commaRule(itemSchema(z.enum(["a", "b"])))).toBe("split");
    expect(commaRule(itemSchema(z.number()))).toBe("split");
    expect(commaRule(itemSchema(z.string().describe("a title's text")))).toBeUndefined();
    expect(commaRule(itemSchema(z.string().regex(/^.+$/)))).toBeUndefined();
    expect(patternMayHoldComma("^c_[a-z0-9_]{1,40}$")).toBe(false);
    expect(patternMayHoldComma("^[A-Za-z0-9\\-]+\\.[a-z]{2,}$")).toBe(false);
    for (const p of ["^.+$", "^[^@]+$", "^\\S+$", "^a,b$", "\\W"]) expect(patternMayHoldComma(p), p).toBe(true);
    expect(commaNote({ type: "list", comma: "split" })).toContain("comma-separated");
    expect(commaNote({ type: "list", comma: "clip" })).toContain("exact name of a clip");
    expect(commaNote({ type: "list" })).toContain("one value each");
    expect(commaNote({ type: "string" })).toBe("");
  });

  it("splits at commas: trims, drops empty pieces; times keep an anchor's name whole", () => {
    expect(splitCommas("A1,V1", "split")).toEqual(["A1", "V1"]);
    expect(splitCommas(" A1 , V1 ,", "split")).toEqual(["A1", "V1"]);
    expect(splitCommas("A1,,V1", "split")).toEqual(["A1", "V1"]);
    expect(splitCommas("V1", "split")).toEqual(["V1"]);
    expect(splitCommas("1s,3s,0:04;15,90", "times")).toEqual(["1s", "3s", "0:04;15", "90"]);
    expect(splitCommas("clip:Hello, world:end,5s", "times")).toEqual(["clip:Hello, world:end", "5s"]);
    expect(splitCommas("clip:Intro,clip:Outro:end - 1f", "times")).toEqual(["clip:Intro", "clip:Outro:end - 1f"]);
    expect(splitCommas("end - 2s,marker:Beat + 12f", "times")).toEqual(["end - 2s", "marker:Beat + 12f"]);
  });

  it("ocl show --tracks A1,V1 sends two tracks (no more unknown track “A1,V1”)", async () => {
    const r = await sb.run(["show", "--tracks", "A1,V1"]);
    expect(r.code, r.stderr).toBe(0);
    expect(lastCall("cut_get")!.args.tracks).toEqual(["A1", "V1"]);
    await sb.run(["show", "--tracks", "A1", "--tracks", "V1,Titles", "--json"]);
    expect(lastCall("cut_get")!.args.tracks).toEqual(["A1", "V1", "Titles"]);
    await sb.run(["show", "--tracks", '["A1","V1"]', "--json"]);
    expect(lastCall("cut_get")!.args.tracks).toEqual(["A1", "V1"]);
  });

  it("ocl storyboard --at 1s,3s and media frame --at 0,5s (digits stay frames)", async () => {
    const r = await sb.run(["storyboard", "--at", "1s,3s", "--at", "0:04;15", "-o", "b.jpg", "--json"]);
    expect(r.code, r.stdout).toBe(0);
    expect(lastCall("cut_storyboard")!.args.at).toEqual(["1s", "3s", "0:04;15"]);
    await sb.run(["storyboard", "--at", "clip:Hello, world:end,5s", "-o", "c.jpg", "--json"]);
    expect(lastCall("cut_storyboard")!.args.at).toEqual(["clip:Hello, world:end", "5s"]);
    await sb.run(["media", "frame", "intro.mp4", "--at", "0,5s,90", "-o", "f.jpg", "--json"]);
    expect(lastCall("media_frame")!.args.at).toEqual([0, "5s", 90]);
  });

  it("share add --emails a,b and edit split --tracks V1,A1", async () => {
    await sb.run(["share", "add", "--emails", "ada@exowatt.com,bo@exowatt.com", "--role", "viewer", "--json"]);
    expect(lastCall("share_set")!.args.emails).toEqual(["ada@exowatt.com", "bo@exowatt.com"]);
    await sb.run(["edit", "split", "4s", "--tracks", "V1,A1", "--json"]);
    expect(lastOp()).toEqual({ op: "split", at: "4s", tracks: ["V1", "A1"] });
    await sb.run(["edit", "duplicate", "Intro", "--ids", "c_a,c_b", "--json"]);
    expect(lastOp()).toMatchObject({ op: "duplicate", clips: ["Intro"], ids: ["c_a", "c_b"] });
  });

  it("clip refs: ids and patterns split without reading the cut", async () => {
    await sb.run(["edit", "delete", "--clips", "c_ab12,V1@2s,V1#3,@selection", "--json"]);
    expect(lastOp()).toEqual({ op: "delete", clips: ["c_ab12", "V1@2s", "V1#3", "@selection"] });
    await sb.run(["edit", "delete-scenes", "--scenes", "#2,#3", "--json"]);
    expect(lastOp()).toEqual({ op: "delete_scenes", scenes: ["#2", "#3"] });
    expect(callsOf("cut_get")).toEqual([]);
  });

  it("names: a value that is the exact name of one thing in the cut stays whole; others split (one read)", async () => {
    mock.tools.cut_get = cutGetWith({
      clips: [{ id: "c_hw", name: null, title: { text: "Hello, world" }, media_name: null }, { id: "c_in", name: "Intro", title: null, media_name: "intro.mp4" }, { id: "c_rb", name: null, title: null, media_name: "robot, wide.mp4" }],
      scenes: [{ id: "s_1", name: "Cold open, take 2" }],
      markers: [{ id: "k_1", name: "Beat" }, { id: "k_2", name: "Drop" }],
    });
    await sb.run(["edit", "set-clip", "--clips", "Hello, world", "--volume", "0.5", "--json"]);
    expect(lastOp()).toEqual({ op: "set_clip", clips: ["Hello, world"], volume: 0.5 });
    expect(callsOf("cut_get")).toHaveLength(1);
    expect(lastCall("cut_get")!.args).toMatchObject({ cut: CUT_ID });
    // a media file name, with or without its extension; case-insensitive like the server
    await sb.run(["edit", "delete", "--clips", "Robot, Wide", "--json"]);
    expect(lastOp()).toEqual({ op: "delete", clips: ["Robot, Wide"] });
    // not one name: a list
    await sb.run(["edit", "delete", "--clips", "Intro,Hello", "--clips", "Hello, world", "--json"]);
    expect(lastOp()).toEqual({ op: "delete", clips: ["Intro", "Hello", "Hello, world"] });
    await sb.run(["edit", "delete-scenes", "--scenes", "Cold open, take 2", "--json"]);
    expect(lastOp()).toEqual({ op: "delete_scenes", scenes: ["Cold open, take 2"] });
    await sb.run(["edit", "delete-markers", "--markers", "Beat,Drop", "--json"]);
    expect(lastOp()).toEqual({ op: "delete_markers", markers: ["Beat", "Drop"] });
  });

  it("positionals follow the same rule: ocl edit ripple-delete c_a,c_b; share add a,b; a title's text stays whole", async () => {
    await sb.run(["edit", "ripple-delete", "c_ab12,c_cd34", "V1@2s", "--json"]);
    expect(lastOp()).toEqual({ op: "delete", clips: ["c_ab12", "c_cd34", "V1@2s"], ripple: true });
    await sb.run(["edit", "split", "4s", "c_ab12,c_cd34", "--json"]);
    expect(lastOp()).toEqual({ op: "split", at: "4s", clips: ["c_ab12", "c_cd34"] });
    const s = await sb.run(["share", "add", "ada@exowatt.com,bo@exowatt.com", "--role", "viewer", "--json"]);
    expect(s.code, s.stdout).toBe(0);
    expect(lastCall("share_set")!.args).toMatchObject({ cut: CUT_ID, emails: ["ada@exowatt.com", "bo@exowatt.com"] });
    expect(callsOf("cut_get")).toEqual([]);
    mock.tools.cut_get = cutGetWith({ clips: [{ id: "c_hw", name: null, title: { text: "Hello, world" }, media_name: null }] });
    await sb.run(["edit", "set-clip", "Hello, world", "--volume", "0.5", "--json"]);
    expect(lastOp()).toEqual({ op: "set_clip", clips: ["Hello, world"], volume: 0.5 });
    expect(callsOf("cut_get")).toHaveLength(1);
  });

  it("JSON arrays never split; an unreadable cut keeps the split", async () => {
    await sb.run(["edit", "delete", "--clips", '["Hello, world", "c_ab12"]', "--json"]);
    expect(lastOp()).toEqual({ op: "delete", clips: ["Hello, world", "c_ab12"] });
    expect(callsOf("cut_get")).toEqual([]);
    mock.tools.cut_get = () => ({ error: { code: "unavailable", message: "busy", status: 503 } });
    const r = await sb.run(["edit", "delete", "--clips", "Intro,Outro", "--json"]);
    expect(r.code, r.stdout).toBe(0);
    expect(lastOp()).toEqual({ op: "delete", clips: ["Intro", "Outro"] });
  });

  it("namesOf reads the names a ref can use", () => {
    const sc = { clips: [{ id: "c_1", name: " Intro ", title: { text: "Hi" }, media_name: "a.MP4" }], scenes: [{ id: "s_1", name: "One" }] };
    expect([...namesOf(sc, "clip")].sort()).toEqual(["a", "a.mp4", "c_1", "hi", "intro"]);
    expect([...namesOf(sc, "scene")].sort()).toEqual(["one", "s_1"]);
    expect([...namesOf(sc, "marker")]).toEqual([]);
  });

  it("--help says how each list flag reads commas", async () => {
    expect((await sb.run(["show", "--help"])).stdout).toMatch(/--tracks <value>\s+only clips on these tracks \(repeatable, or comma-separated: a,b\)/);
    expect((await sb.run(["storyboard", "--help"])).stdout).toContain("(repeatable, or comma-separated: 1s,3s)");
    expect((await sb.run(["edit", "delete", "--help"])).stdout).toContain("the exact name of a clip in the cut stays whole");
  });
});

describe("2. ocl edit --help: one distinct line per shortcut", () => {
  const help = editHelp(commandTable().find((e) => e.cap.name === "cut_edit")!);
  const indexLines = help.split("\n").filter((l) => /^ {2}[a-z][a-z-]+ {2,}\S/.test(l) && opTable().has(l.trim().split(/\s+/)[0]));

  it("every op and shortcut has a line, and no two lines say the same", () => {
    expect(indexLines.map((l) => l.trim().split(/\s+/)[0]).sort()).toEqual([...opTable().keys()].sort());
    const texts = indexLines.map((l) => l.trim().replace(/^\S+\s+/, ""));
    expect(new Set(texts).size).toBe(texts.length);
  });

  it("shortcuts come under their own heading with OP_CLI_ALIASES' summary", () => {
    expect(help).toContain("Shortcuts (an op with some fields set; same flags as that op):");
    const after = help.slice(help.indexOf("Shortcuts ("));
    for (const [name, a] of Object.entries(OP_CLI_ALIASES)) {
      expect(after, name).toMatch(new RegExp(`\\n {2}${name} +${a.summary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    }
    expect(help).toMatch(/\n {2}insert +=\s*add_clip mode:insert: place media and push later clips right/);
    expect(help).toMatch(/\n {2}ripple-delete += delete ripple:true/);
    expect(help).toMatch(/\n {2}lift += delete ripple:false/);
  });

  it("a shortcut's own --help starts with its line, then the op's description", async () => {
    const r = await sb.run(["edit", "insert", "--help"]);
    const lines = r.stdout.split("\n");
    expect(lines[0]).toBe(`ocl edit insert ${OP_CLI_ALIASES.insert.summary.replace(/\.?$/, ".")}`);
    expect(lines[2]).toMatch(/^add_clip: Place media/);
    expect(r.stdout).toContain('Is: add_clip with {"mode":"insert"}');
    const l = await sb.run(["edit", "lift", "--help"]);
    expect(l.stdout.split("\n")[0]).toContain("= delete ripple:false");
    // an op's own help is unchanged: its description first
    expect((await sb.run(["edit", "delete", "--help"])).stdout.split("\n")[0]).toMatch(/^Remove clips from the timeline/);
  });

  it("op specs: shortcuts carry their own summary and the op's", () => {
    for (const o of opCommandSpecs()) {
      if (o.alias) {
        expect(o.summary, o.name).toBe(OP_CLI_ALIASES[o.name].summary.replace(/\.?$/, "."));
        expect(o.opSummary).toBe(opCommandSpecs().find((x) => x.name === o.op.replace(/_/g, "-"))!.summary);
      } else expect(o.opSummary).toBe(o.summary);
    }
  });
});

describe("3. the render JSON fields in the render commands' help", () => {
  const keys = Object.keys(RenderOut.shape);

  it("outputFields reads them from the registry, nested objects included", () => {
    const fields = outputFields(capabilityByName("render_get")!, "render");
    expect(fields.map((f) => f.name)).toEqual(keys);
    expect(fields.find((f) => f.name === "audio_levels")).toMatchObject({ keys: ["lufs", "peak_db", "mean_db", "true_peak_db"], list: false });
    expect(fields.find((f) => f.name === "duration_frames")!.help).toContain("length");
    expect(outputFields(capabilityByName("render_list")!, "renders").map((f) => f.name)).toEqual(keys);
    expect(outputFields(capabilityByName("render_download")!).map((f) => f.name)).toEqual(["download", "name", "size", "watch_url"]);
  });

  it("export / render new / render show list every render field with its description", async () => {
    for (const cmd of [["export"], ["render", "new"], ["render", "show"]]) {
      const out = (await sb.run([...cmd, "--help"])).stdout;
      const tail = out.slice(out.indexOf("--json prints"));
      for (const k of keys) expect(tail, `${cmd.join(" ")}: ${k}`).toMatch(new RegExp(`\\n {2}${k}\\b`));
      expect(tail).toMatch(/\n {2}audio_levels \{lufs, peak_db, mean_db, true_peak_db\} +the mix's measured loudness/);
      expect(tail).toMatch(/\n {2}duration_frames +the export's length in frames/);
    }
    const ex = (await sb.run(["export", "--help"])).stdout;
    expect(ex).toContain("--json prints {render, file, name, size}");
    expect(ex).toMatch(/\n {2}file +where the MP4 was saved/);
  });

  it("render download / ls / cancel name the render fields too", async () => {
    const dl = (await sb.run(["render", "download", "--help"])).stdout;
    expect(dl).toMatch(/\n {2}watch_url +the watch page/);
    expect(dl).toMatch(/\n {2}file +where it was saved/);
    expect(dl).toContain("audio_levels {lufs, peak_db, mean_db, true_peak_db}");
    expect(dl).toContain("ocl render show RENDER --json");
    for (const cmd of [["render", "ls"], ["render", "cancel"]]) {
      const out = (await sb.run([...cmd, "--help"])).stdout;
      for (const k of keys) expect(out, `${cmd.join(" ")}: ${k}`).toContain(k);
      expect(out).toContain("audio_levels {lufs, peak_db, mean_db, true_peak_db}");
    }
  });
});
