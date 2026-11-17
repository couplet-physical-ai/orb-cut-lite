import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  chapterRange,
  clipDuration,
  durationLabel,
  emptyDoc,
  newId,
  normalizeDoc,
  parseTimecode,
  rulerStep,
  sequenceDuration,
  setIdRandom,
  seeded,
  shortTime,
  snapEdges,
  snapFrame,
  snapTargets,
  timecode,
  validateDoc,
  subFrameClips,
  type CutDoc,
} from "../../shared/model";
import { clip, doc, threeClips } from "./helpers";

const errs = (d: unknown) => validateDoc(d).errors.map((e) => e.message).join(" | ");

/** documents with orb/cut/doc.py's verdicts (tests/test_cut_doc.py checks them against it and the cloud) */
const SHARED = (JSON.parse(readFileSync(new URL("./fixtures/cut-docs.json", import.meta.url), "utf8")) as { cases: { name: string; valid: boolean; doc: unknown }[] }).cases;

describe("validateDoc: the same verdicts as the CLI and the cloud", () => {
  it("has the shared fixture", () => expect(SHARED.length).toBeGreaterThan(40));
  it.each(SHARED.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const r = validateDoc(structuredClone(c.doc));
    expect(r.ok, r.errors.map((e) => e.message).join(" | ")).toBe(c.valid);
  });
});

describe("validateDoc: the orb-cut/1 rules", () => {
  it("accepts the default doc and a simple sequence", () => {
    expect(validateDoc(emptyDoc()).ok).toBe(true);
    expect(validateDoc(threeClips()).ok).toBe(true);
  });

  it("requires the schema, fps, an integer size and lists (as the cloud: fps may be fractional, lists missing)", () => {
    expect(errs({ ...emptyDoc(), schema: "orb-cut/2" })).toMatch(/schema must be "orb-cut\/1"/);
    expect(errs({ ...emptyDoc(), fps: 0 })).toMatch(/fps must be a number greater than 0/);
    expect(errs({ ...emptyDoc(), fps: 1001 })).toMatch(/at most 1000/);
    expect(validateDoc({ ...emptyDoc(), fps: 29.97 }).ok).toBe(true);
    const { clips: _c, sample_rate: _s, ...bare } = emptyDoc();
    expect(validateDoc(bare).ok).toBe(true);
    expect(errs({ ...emptyDoc(), width: 20000 })).toMatch(/width must be an integer from 1 to 16384/);
    expect(errs({ ...emptyDoc(), width: 0 })).toMatch(/width/);
    expect(errs({ ...emptyDoc(), clips: {} })).toMatch(/clips must be a list/);
    expect(validateDoc(null).ok).toBe(false);
    expect(validateDoc([]).ok).toBe(false);
  });

  it("requires integer frames", () => {
    expect(errs(doc([clip({ id: "c_1", start: 1.5 })]))).toMatch(/start must be an integer frame/);
    expect(errs(doc([clip({ id: "c_1", start: 0, out: 30.2 })]))).toMatch(/out must be an integer/);
    expect(errs(doc([clip({ id: "c_1", start: 0, fade_in: 2.5 })]))).toMatch(/fade_in/);
    expect(errs(doc([], { scenes: [{ id: "s_1", name: "x", start: 0.5, end: 10, color: "#fff" }] }))).toMatch(/start must be an integer frame/);
    expect(errs(doc([], { markers: [{ id: "k_1", frame: 3.3, name: "m" }] }))).toMatch(/frame must be an integer/);
  });

  it("requires ids unique in their list (as the cloud) and valid refs", () => {
    expect(errs(doc([clip({ id: "c_1", start: 0 }), clip({ id: "c_1", start: 40 })]))).toMatch(/Duplicate id "c_1"/);
    expect(validateDoc(doc([clip({ id: "t_v1", start: 0 })])).ok).toBe(true);
    expect(errs(doc([clip({ id: "", start: 0 })]))).toMatch(/needs an id/);
    expect(errs(doc([clip({ id: "c_1", start: 0, track: "t_nope" })]))).toMatch(/does not exist/);
    expect(errs(doc([], { scenes: [], chapters: [{ id: "ch_1", name: "A", scenes: ["s_x"], color: "#f00" }] }))).toMatch(/lists scene "s_x", which does not exist/);
  });

  it("accepts a clip shorter than one frame at its speed (as the cloud) and counts it", () => {
    const d = doc([clip({ id: "c_1", start: 0, in: 0, out: 1, speed: 4 })]);
    expect(validateDoc(d).ok).toBe(true);
    expect(subFrameClips(d)).toBe(1);
    expect(subFrameClips(threeClips())).toBe(0);
  });

  it("checks clip fields", () => {
    expect(errs(doc([clip({ id: "c_1", start: 0, in: 10, out: 10 })]))).toMatch(/must be after in/);
    expect(errs(doc([clip({ id: "c_1", start: 0, speed: 5 })]))).toMatch(/speed must be between 0.25 and 4/);
    expect(errs(doc([clip({ id: "c_1", start: 0, opacity: 1.5 })]))).toMatch(/opacity/);
    expect(errs(doc([clip({ id: "c_1", start: -1 })]))).toMatch(/before frame 0/);
    expect(errs(doc([clip({ id: "c_1", start: 0, fit: "zoom" as never })]))).toMatch(/fit/);
    expect(errs(doc([clip({ id: "c_1", start: 0, media: null })]))).toMatch(/no media and no generator/);
    expect(errs(doc([clip({ id: "c_1", start: 0, media: null, track: "t_a1", generator: { kind: "solid", color: "#000" } })]))).toMatch(/audio track/);
    expect(validateDoc(doc([clip({ id: "c_1", start: 0, media: null, track: "t_o1", generator: { kind: "title", text: "Hi" } })])).ok).toBe(true);
    expect(errs(doc([clip({ id: "c_1", start: 0, transition_in: { kind: "wipe" as never, frames: 5 } })]))).toMatch(/crossfade or dip_black/);
  });

  it("forbids overlaps except the one a transition declares", () => {
    const a = clip({ id: "c_a", start: 0, out: 60 });
    expect(errs(doc([a, clip({ id: "c_b", start: 50, out: 60 })]))).toMatch(/without a transition/);
    const b = clip({ id: "c_b", start: 45, out: 60, transition_in: { kind: "crossfade", frames: 15 } });
    expect(validateDoc(doc([a, b])).ok).toBe(true);
    // overlap smaller than the transition is fine, larger is not
    expect(validateDoc(doc([a, { ...b, start: 50 }])).ok).toBe(true);
    expect(errs(doc([a, { ...b, start: 40 }]))).toMatch(/more than its 15-frame transition/);
    // different tracks never overlap
    expect(validateDoc(doc([a, clip({ id: "c_b", start: 10, track: "t_v2" })])).ok).toBe(true);
    // the incoming clip must end after the outgoing one
    expect(errs(doc([a, clip({ id: "c_b", start: 50, out: 5, transition_in: { kind: "crossfade", frames: 15 } })]))).toMatch(/ends inside/);
    // no three clips at once
    const c3 = [clip({ id: "c_a", start: 0, out: 100 }), clip({ id: "c_b", start: 50, out: 70, transition_in: { kind: "crossfade", frames: 50 } }), clip({ id: "c_c", start: 60, out: 140, transition_in: { kind: "crossfade", frames: 60 } })];
    expect(errs(doc(c3))).toMatch(/overlaps/);
    // adjacent clips are fine
    expect(validateDoc(doc([a, clip({ id: "c_b", start: 60 })])).ok).toBe(true);
  });

  it("scenes: sorted, non-overlapping, gaps allowed", () => {
    const s = (id: string, start: number, end: number) => ({ id, name: id, start, end, color: "#5B8DEF" });
    expect(validateDoc(doc([], { scenes: [s("s_a", 0, 30), s("s_b", 40, 60)] })).ok).toBe(true);
    expect(errs(doc([], { scenes: [s("s_a", 0, 30), s("s_b", 20, 60)] }))).toMatch(/overlaps scene/);
    expect(errs(doc([], { scenes: [s("s_b", 40, 60), s("s_a", 0, 30)] }))).toMatch(/sorted/);
    expect(errs(doc([], { scenes: [s("s_a", 30, 30)] }))).toMatch(/end must be after start/);
  });

  it("chapters: consecutive scenes, at most one chapter per scene, not empty", () => {
    const s = (id: string, start: number, end: number) => ({ id, name: id, start, end, color: "#5B8DEF" });
    const scenes = [s("s_a", 0, 30), s("s_b", 30, 60), s("s_c", 60, 90)];
    const ch = (id: string, ids: string[]) => ({ id, name: id, scenes: ids, color: "#f00" });
    expect(validateDoc(doc([], { scenes, chapters: [ch("ch_1", ["s_a", "s_b"]), ch("ch_2", ["s_c"])] })).ok).toBe(true);
    expect(errs(doc([], { scenes, chapters: [ch("ch_1", ["s_a", "s_c"])] }))).toMatch(/consecutive/);
    expect(errs(doc([], { scenes, chapters: [ch("ch_1", ["s_b", "s_a"])] }))).toMatch(/consecutive/);
    expect(errs(doc([], { scenes, chapters: [ch("ch_1", ["s_a"]), ch("ch_2", ["s_a", "s_b"])] }))).toMatch(/in two chapters/);
    expect(errs(doc([], { scenes, chapters: [ch("ch_1", [])] }))).toMatch(/at least one scene/);
    // chapter ranges: first scene start .. last scene end
    const d = doc([], { scenes, chapters: [ch("ch_1", ["s_b", "s_c"])] });
    expect(chapterRange(d, d.chapters[0])).toEqual({ start: 30, end: 90 });
  });

  it("keeps unknown keys valid (forward compatible) and caps the size", () => {
    const d = { ...threeClips(), future: { x: 1 } } as CutDoc;
    d.clips[0] = { ...d.clips[0], zz_new_field: [1, 2] } as never;
    expect(validateDoc(d).ok).toBe(true);
    const big = { ...emptyDoc(), ext: { blob: "x".repeat(4 * 1024 * 1024 + 10) } };
    expect(validateDoc(big, { checkSize: true }).ok).toBe(false);
  });

  it("sequence duration = max clip end over non-hidden tracks", () => {
    const d = doc([clip({ id: "c_1", start: 0, out: 30 }), clip({ id: "c_2", start: 100, out: 30, track: "t_v2" }), clip({ id: "c_3", start: 0, out: 60, speed: 2 })].slice(0, 2));
    expect(sequenceDuration(d)).toBe(130);
    expect(sequenceDuration({ ...d, tracks: d.tracks.map((t) => (t.id === "t_v2" ? { ...t, hidden: true } : t)) })).toBe(30);
    expect(sequenceDuration(emptyDoc())).toBe(0);
    expect(clipDuration({ in: 0, out: 100, speed: 3 })).toBe(33);
    expect(clipDuration({ in: 0, out: 30, speed: 0.25 })).toBe(120);
  });

  it("normalizeDoc fills defaults and keeps unknown keys", () => {
    const n = normalizeDoc({ schema: "orb-cut/1", fps: 25, tracks: [{ id: "t_1", kind: "video", name: "V1" }], clips: [{ id: "c_1", track: "t_1", media: "m", start: 0, in: 0, out: 10, custom: 1 }], extra: true });
    expect(n.fps).toBe(25);
    expect(n.clips[0].speed).toBe(1);
    expect((n.clips[0] as unknown as { custom: number }).custom).toBe(1);
    expect((n as unknown as { extra: boolean }).extra).toBe(true);
    expect(n.tracks[0].muted).toBe(false);
    expect(validateDoc(n).ok).toBe(true);
  });
});

describe("time", () => {
  it("formats timecode HH:MM:SS:FF", () => {
    expect(timecode(0, 30)).toBe("00:00:00:00");
    expect(timecode(29, 30)).toBe("00:00:00:29");
    expect(timecode(30, 30)).toBe("00:00:01:00");
    expect(timecode(30 * 3661 + 5, 30)).toBe("01:01:01:05");
    expect(timecode(-31, 30)).toBe("-00:00:01:01");
    expect(timecode(24 * 60, 24)).toBe("00:01:00:00");
    expect(timecode(119, 60)).toBe("00:00:01:59");
  });
  it("parses what people type", () => {
    expect(parseTimecode("00:00:01:00", 30)).toBe(30);
    expect(parseTimecode("1:00", 30)).toBe(30);
    expect(parseTimecode("01:01:01:05", 30)).toBe(30 * 3661 + 5);
    expect(parseTimecode("2.5s", 30)).toBe(75);
    expect(parseTimecode("90f", 30)).toBe(90);
    expect(parseTimecode("90", 30)).toBe(90);
    expect(parseTimecode("+15", 30, 100)).toBe(115);
    expect(parseTimecode("-1:00", 30, 100)).toBe(70);
    expect(parseTimecode("00:00:00:30", 30)).toBeNull();
    expect(parseTimecode("abc", 30)).toBeNull();
    expect(parseTimecode("", 30)).toBeNull();
    // round trip
    for (const f of [0, 1, 29, 30, 1799, 108000 - 1]) expect(parseTimecode(timecode(f, 30), 30)).toBe(f);
  });
  it("short labels and durations", () => {
    expect(shortTime(0, 30)).toBe("0:00");
    expect(shortTime(30 * 75, 30)).toBe("1:15");
    expect(shortTime(30 * 3725, 30)).toBe("1:02:05");
    expect(shortTime(45, 30, true)).toBe("0:01;15");
    expect(durationLabel(135, 30)).toBe("4.5 s");
    expect(durationLabel(30 * 72, 30)).toBe("1 min 12 s");
    expect(durationLabel(30 * 3720, 30)).toBe("1 h 02 min");
  });
  it("ruler steps grow with zoom-out and stay readable", () => {
    const a = rulerStep(10, 30);
    expect(a.major * 10).toBeGreaterThanOrEqual(80);
    const b = rulerStep(0.05, 30);
    expect(b.major).toBeGreaterThan(a.major);
    expect(b.major % b.minor).toBe(0);
  });
});

describe("ids", () => {
  it("prefix + 10 base36 chars, unique against taken", () => {
    const prev = setIdRandom(seeded(1));
    try {
      const id = newId("clip");
      expect(id).toMatch(/^c_[0-9a-z]{10}$/);
      expect(newId("chapter")).toMatch(/^ch_[0-9a-z]{10}$/);
      const taken = new Set<string>();
      for (let i = 0; i < 500; i++) taken.add(newId("scene", taken));
      expect(taken.size).toBe(500);
    } finally {
      setIdRandom(prev);
    }
  });
});

describe("snapping", () => {
  const d = doc([clip({ id: "c_a", start: 0, out: 30 }), clip({ id: "c_b", start: 50, out: 30 })], {
    markers: [{ id: "k_1", frame: 100, name: "beat" }],
    scenes: [{ id: "s_1", name: "S", start: 10, end: 70, color: "#fff" }],
  });
  it("collects targets from playhead, clip edges, markers, scenes and marks", () => {
    const t = snapTargets(d, { playhead: 42, marks: { in: 5, out: null } });
    const frames = t.map((x) => x.frame);
    expect(frames).toEqual([...frames].sort((a, b) => a - b));
    expect(t.find((x) => x.kind === "playhead")?.frame).toBe(42);
    expect(t.filter((x) => x.kind === "clip-start").map((x) => x.frame)).toEqual([0, 50]);
    expect(t.filter((x) => x.kind === "clip-end").map((x) => x.frame)).toEqual([30, 80]);
    expect(t.find((x) => x.kind === "marker")?.frame).toBe(100);
    expect(t.find((x) => x.kind === "mark-in")?.frame).toBe(5);
    expect(t.filter((x) => x.kind.startsWith("scene")).map((x) => x.frame)).toEqual([10, 70]);
  });
  it("excludes the dragged clips' own edges", () => {
    const t = snapTargets(d, { exclude: new Set(["c_b"]) });
    expect(t.some((x) => x.id === "c_b")).toBe(false);
  });
  it("snaps to the nearest target within the threshold; playhead wins ties", () => {
    const t = snapTargets(d, { playhead: 30 });
    expect(snapFrame(t, 33, 4)).toMatchObject({ frame: 30 });
    expect(snapFrame(t, 30, 4).target?.kind).toBe("playhead");
    expect(snapFrame(t, 40, 4)).toEqual({ frame: 40, target: null });
    expect(snapFrame(t, 97, 5).frame).toBe(100);
  });
  it("snaps a moving block by whichever edge is closest", () => {
    const t = snapTargets(d, { exclude: new Set(["c_b"]) });
    // block [52, 82): its start is 22 from 30, its end 12 from 70 (scene end) → +... closest: end→70? 82-70=12 > threshold 5
    expect(snapEdges(t, [52, 82], 5).target).toBeNull();
    // block [27, 57): start is 3 from 30 (clip end)
    expect(snapEdges(t, [27, 57], 5)).toMatchObject({ delta: 3, edge: 0 });
    // block [44, 74): end is 4 from 70 (scene end), start 4 from 40? none; → -4
    expect(snapEdges(t, [44, 74], 5)).toMatchObject({ delta: -4, edge: 1 });
  });
});
