import { describe, expect, it } from "vitest";
import { applyEdit, cloneDoc, moveClips, rippleDelete, setClips, setIdRandom, seeded, setTrack, moveTrack, trimClip, type CutDoc } from "../../shared/model";
import { changeLines, changeReport, changeSummary } from "../../shared/model/changes";
import { parseTime } from "../../shared/capabilities/time";
import { clip, doc, threeClips } from "./helpers";

setIdRandom(seeded(7));

const MEDIA = new Map([
  ["m_a", { name: "sunrise.mp4" }],
  ["m_b", { name: "hive.mp4" }],
]);

describe("changeReport", () => {
  it("is empty for the same doc, whatever the key order", () => {
    const a = threeClips();
    const rev = (v: unknown): unknown => (Array.isArray(v) ? v.map(rev) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, rev(x)])) : v);
    const b = rev(a) as CutDoc;
    expect(Object.keys(b)[0]).not.toBe(Object.keys(a)[0]);
    expect(changeReport(a, b)).toEqual({ changes: [], text: [] });
    expect(changeSummary([])).toBe("");
  });

  it("reports moves with before/after ranges and the id", () => {
    const a = threeClips();
    const b = applyEdit(a, moveClips(a, ["c_b"], 15)!);
    const r = changeReport(a, b, MEDIA);
    // moving B 15f later overwrites the first half of C, which is trimmed
    const moved = r.changes.find((c) => c.id === "c_b")!;
    expect(moved).toMatchObject({ kind: "clip", action: "moved", name: "B", before: { start: 30, end: 60, track: "t_v1", in: 30, out: 60 }, after: { start: 45, end: 75 } });
    expect(moved.text).toBe("moved “B” (c_b) 0:01–0:02 -> 0:01;15–0:02;15");
    expect(r.text).toContain(moved.text);
    // labels read back with the time grammar
    expect(parseTime("0:01;15", 30)).toBe(45);
  });

  it("trims, extends and retimes", () => {
    const a = threeClips();
    const t = applyEdit(a, trimClip(a, "c_c", "end", 75)!);
    expect(changeReport(a, t).changes).toEqual([
      expect.objectContaining({ id: "c_c", action: "trimmed", before: expect.objectContaining({ end: 90, out: 90 }), after: expect.objectContaining({ end: 75, out: 75 }) }),
    ]);
    const e = applyEdit(t, trimClip(t, "c_c", "end", 90)!);
    expect(changeReport(t, e).changes[0]).toMatchObject({ id: "c_c", action: "extended" });
    const s = cloneDoc(a);
    s.clips[0] = { ...s.clips[0], speed: 2 };
    const sp = changeReport(a, s).changes[0];
    expect(sp).toMatchObject({ id: "c_a", action: "retimed", fields: [{ field: "speed", from: 1, to: 2 }] });
    expect(sp.text).toContain("speed 1 -> 2");
  });

  it("lists created and removed clips with tracks, and ripple shifts", () => {
    const a = threeClips();
    const b = applyEdit(a, rippleDelete(a, ["c_a"])!);
    const r = changeReport(a, b, MEDIA);
    expect(r.changes.map((c) => [c.id, c.action])).toEqual([
      ["c_a", "removed"],
      ["c_b", "moved"],
      ["c_c", "moved"],
    ]);
    expect(r.changes[0].text).toBe("removed “A” (c_a) from V1 0:00–0:01");
    const add = cloneDoc(a);
    add.clips.push(clip({ id: "c_new", start: 90, media: "m_b" }));
    expect(changeReport(a, add, MEDIA).changes[0].text).toBe("created “hive.mp4” (c_new) on V1 0:03–0:04");
    expect(changeSummary(r.changes)).toBe("removed a clip and moved 2 clips");
  });

  it("reports track moves of clips and field changes old -> new (nested, media names)", () => {
    const a = threeClips();
    const b = cloneDoc(a);
    b.clips[0] = { ...b.clips[0], track: "t_v2", volume: 0.5, media: "m_b", fade_out: 15, transition_in: { kind: "crossfade", frames: 15 } };
    const ch = changeReport(a, b, MEDIA).changes[0];
    expect(ch.action).toBe("moved");
    expect(ch.fields).toEqual([
      { field: "fade_out", from: 0, to: 15 },
      { field: "media", from: "m_a", to: "m_b" },
      { field: "transition_in", from: null, to: { kind: "crossfade", frames: 15 } },
      { field: "volume", from: 1, to: 0.5 },
    ]);
    expect(ch.text).toBe("moved “A” (c_a) V1 0:00–0:01 -> V2 0:00–0:01; fade_out 0f -> 15f, media “sunrise.mp4” -> “hive.mp4”, transition_in none -> crossfade 15f, volume 1 -> 0.5");
  });

  it("diffs titles, transforms and generator fields per key", () => {
    const a = doc([clip({ id: "c_t", start: 0, track: "t_o1", media: null, generator: { kind: "title", text: "Hello", align: "center", style: { color: "#ffffff" } } })]);
    const b = cloneDoc(a);
    b.clips[0] = { ...b.clips[0], generator: { kind: "title", text: "Hi", align: "center", style: { color: "#000000" } }, transform: { x: 0.9, y: 0.1, scale: 0.2 } };
    const ch = changeReport(a, b).changes[0];
    expect(ch.fields).toEqual([
      { field: "generator.style.color", from: "#ffffff", to: "#000000" },
      { field: "generator.text", from: "Hello", to: "Hi" },
      { field: "transform", from: null, to: { x: 0.9, y: 0.1, scale: 0.2 } },
    ]);
    expect(ch.text.startsWith("changed title “Hi” (c_t) generator.style.color “#ffffff” -> “#000000”")).toBe(true);
    const c = cloneDoc(b);
    c.clips[0] = { ...c.clips[0], transform: { x: 0.5, y: 0.1, scale: 0.2 } };
    expect(changeReport(b, c).changes[0].fields).toEqual([{ field: "transform.x", from: 0.9, to: 0.5 }]);
  });

  it("covers tracks, scenes, chapters, markers and the sequence", () => {
    const a = threeClips();
    a.scenes = [
      { id: "s_1", name: "One", start: 0, end: 30, color: "#5B8DEF" },
      { id: "s_2", name: "Two", start: 30, end: 90, color: "#5B8DEF" },
    ];
    a.chapters = [{ id: "ch_1", name: "Intro", scenes: ["s_1"], color: "#6E8BFF" }];
    a.markers = [{ id: "m_1", name: "Beat", frame: 40 }];
    let b = applyEdit(a, setTrack(a, "t_v2", { name: "B-roll", muted: true })!);
    b = applyEdit(b, moveTrack(b, "t_o1", 0)!);
    b = cloneDoc(b);
    b.width = 1080;
    b.height = 1920;
    b.scenes[0] = { ...b.scenes[0], end: 45 };
    b.scenes[1] = { ...b.scenes[1], start: 45 };
    b.chapters[0] = { ...b.chapters[0], scenes: ["s_1", "s_2"] };
    b.markers[0] = { ...b.markers[0], frame: 45 };
    b.markers.push({ id: "m_2", name: "Out", frame: 80 });
    const r = changeReport(a, b);
    const brief = r.changes.map((c) => `${c.kind}:${c.id}:${c.action}`);
    expect(brief).toEqual([
      "sequence:sequence:changed",
      "track:t_o1:moved",
      "track:t_v1:moved",
      "track:t_v2:moved",
      "scene:s_1:extended",
      "scene:s_2:trimmed",
      "chapter:ch_1:extended",
      "marker:m_1:moved",
      "marker:m_2:created",
    ]);
    expect(r.changes[0].text).toBe("changed the sequence: height 1080 -> 1920, width 1920 -> 1080");
    expect(r.changes.find((c) => c.id === "t_v2")!.text).toBe("moved track “B-roll” (t_v2): position 2 -> 3 (1 = bottom of the picture); muted false -> true, name “V2” -> “B-roll”");
    expect(r.changes.find((c) => c.id === "ch_1")!.text).toBe("extended chapter “Intro” (ch_1) 0:00–0:01 -> 0:00–0:03; scenes [\"s_1\"] -> [\"s_1\",\"s_2\"]");
    expect(r.changes.find((c) => c.id === "m_1")!).toMatchObject({ before: { start: 40, end: 40 }, after: { start: 45, end: 45 }, text: "moved marker “Beat” (m_1) 0:01;10 -> 0:01;15" });
    expect(changeSummary(r.changes)).toBe("changed the sequence settings, moved 3 tracks, extended a scene, trimmed a scene, extended a chapter, moved a marker and created a marker");
  });

  it("a track added at the bottom does not 'move' the others", () => {
    const a = threeClips();
    const b = cloneDoc(a);
    b.tracks.unshift({ id: "t_new", kind: "video", name: "V0", muted: false, locked: false, hidden: false });
    expect(changeReport(a, b).changes.map((c) => `${c.id}:${c.action}`)).toEqual(["t_new:created"]);
  });

  it("is deterministic and caps the text, never the data", () => {
    const clips = Array.from({ length: 60 }, (_, i) => clip({ id: `c_${String(i).padStart(2, "0")}`, start: i * 30 }));
    const a = doc(clips);
    const b = applyEdit(a, setClips(a, clips.map((c) => c.id), { volume: 0.5 })!);
    const r = changeReport(a, b);
    expect(r.changes).toHaveLength(60);
    expect(r.text).toHaveLength(40);
    expect(r.text[39]).toBe("and 21 more (see changes)");
    expect(r.changes.map((c) => c.id)).toEqual(clips.map((c) => c.id));
    expect(changeReport(a, b)).toEqual(r);
    expect(changeLines(r.changes, 5)).toHaveLength(5);
    expect(changeReport(a, b, undefined, { maxLines: 100 }).text).toHaveLength(60);
  });
});
