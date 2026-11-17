/**
 * The agent/MCP edit operations (server/agent/ops.ts) on fixture docs: each op goes through the
 * shared model's edit builders, a batch is atomic and validated, summaries are precise. Plus the
 * revert merge (server/agent/revert.ts) and the timeline text. Pure: no database.
 */
import { describe, expect, it } from "vitest";
import { applyEdit, clipById, clipEnd, diffDocs, moveClips, normalizeDoc, trimClip, validateDoc, type CutDoc, type CutMedia } from "../../shared/model";
import { durLabel, toFrames } from "../../server/agent/format";
import { applyBatch, editOpsJsonSchema, OP_NAMES, type BatchResult, type OpsContext } from "../../server/agent/ops";
import { revertWrites } from "../../server/agent/revert";
import { mediaText, timelineText } from "../../server/agent/timeline";
import { clip, doc, media } from "../model/helpers";

const MEDIA: CutMedia[] = [media("m_a", { name: "Interview.mp4" }), media("m_b", { name: "Broll.mp4" }), media("m_s", { name: "Song.mp3", kind: "audio", mime: "audio/mpeg", width: null, height: null, duration_frames: 900 }), media("m_i", { name: "Logo.png", kind: "image", mime: "image/png", duration_frames: null })];
const ctx: OpsContext = { media: new Map(MEDIA.map((m) => [m.id, m])), mediaKnown: true, playhead: 45 };

/** A (0-90, m_a 0-90) and B (90-210, m_b 30-150) on V1 */
function twoClips(): CutDoc {
  return doc([clip({ id: "c_a", start: 0, media: "m_a", in: 0, out: 90, name: "Intro" }), clip({ id: "c_b", start: 90, media: "m_b", in: 30, out: 150, name: "Broll" })]);
}

function ok(r: BatchResult): Extract<BatchResult, { ok: true }> {
  if (!r.ok) throw new Error(`batch failed: ${JSON.stringify(r.errors)}`);
  expect(validateDoc(r.doc).ok).toBe(true);
  return r;
}

describe("time input", () => {
  it("reads frames, seconds, frame counts and timecode at the doc fps; refuses ambiguity", () => {
    expect(toFrames(48, 30, "t")).toBe(48);
    expect(toFrames("2s", 30, "t")).toBe(60);
    expect(toFrames("2.5s", 30, "t")).toBe(75);
    expect(toFrames("2 sec", 30, "t")).toBe(60);
    expect(toFrames("48f", 30, "t")).toBe(48);
    expect(toFrames("00:00:02:15", 30, "t")).toBe(75);
    expect(toFrames("-0.5s", 30, "t", { signed: true })).toBe(-15);
    expect(() => toFrames(2.5, 30, "t")).toThrow(/whole number/);
    expect(() => toFrames("2.5", 30, "t")).toThrow(/ambiguous/);
    expect(() => toFrames("soon", 30, "t")).toThrow(/can't read/);
    expect(() => toFrames(-3, 30, "t")).toThrow(/negative/);
  });

  it("labels durations so a tiny clip never reads as 0 s", () => {
    expect(durLabel(1, 30)).toBe("1 frame");
    expect(durLabel(1, 24)).toBe("1 frame");
    expect(durLabel(2, 60)).toBe("2 frames");
    expect(durLabel(0, 30)).toBe("0 s");
    expect(durLabel(15, 30)).toBe("0.5 s");
    expect(durLabel(90, 30)).toBe("3 s");
  });
});

describe("ops", () => {
  it("exposes every op in the JSON schema the model and MCP see", () => {
    const s = JSON.stringify(editOpsJsonSchema());
    for (const op of OP_NAMES) expect(s).toContain(`"${op}"`);
    expect(s).not.toContain("$schema");
  });

  it("title: adds a title clip on the Titles track", () => {
    const r = ok(applyBatch(twoClips(), [{ op: "title", text: "Hello", duration: "2s", id: "c_hello" }], ctx));
    const t = clipById(r.doc, "c_hello")!;
    expect(t).toMatchObject({ track: "t_o1", start: 0, in: 0, out: 60, media: null, generator: { kind: "title", text: "Hello", align: "center" } });
    expect(r.summary).toBe("added title “Hello” at 0:00 for 2 s");
    expect(r.clips).toEqual(["c_hello"]);
  });

  it("add_clip: appends media, inserts with ripple, clamps to the media length, refuses audio on video", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "add_clip", media: "m_b", in: "1s", duration: "3s", id: "c_new" }], ctx));
    expect(clipById(r.doc, "c_new")).toMatchObject({ track: "t_v1", start: 210, in: 30, out: 120 });
    expect(r.summary).toBe("added “Broll.mp4” on V1 at 0:07 (3 s)");

    r = ok(applyBatch(twoClips(), [{ op: "add_clip", media: "Interview.mp4", start: 90, in: 0, out: 30, mode: "insert", id: "c_ins" }], ctx));
    expect(clipById(r.doc, "c_ins")!.start).toBe(90);
    expect(clipById(r.doc, "c_b")!.start).toBe(120);
    expect(r.summary).toMatch(/^inserted “Interview.mp4” on V1 at 0:03 \(1 s\) \(also shifted 1 other clip\)$/);

    r = ok(applyBatch(twoClips(), [{ op: "add_clip", media: "m_a", in: "9s", id: "c_tail" }], ctx));
    expect(clipById(r.doc, "c_tail")).toMatchObject({ in: 270, out: 300 });

    r = ok(applyBatch(twoClips(), [{ op: "add_clip", media: "m_s", start: 0 }], ctx));
    expect(r.doc.clips.find((c) => c.media === "m_s")!.track).toBe("t_a1");

    const bad = applyBatch(twoClips(), [{ op: "add_clip", media: "m_s", track: "V1" }], ctx);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors[0].message).toMatch(/audio track/);

    r = ok(applyBatch(twoClips(), [{ op: "add_clip", solid: "#1E90FF", track: "V2", start: "playhead", duration: 30 }], ctx));
    expect(r.doc.clips.find((c) => c.track === "t_v2")).toMatchObject({ start: 45, generator: { kind: "solid", color: "#1E90FF" } });
  });

  it("trim: duration with and without ripple, head trims by source in, reports what held it", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "trim", clip: "Intro", duration: "2s", ripple: true }], ctx));
    expect(clipById(r.doc, "c_a")).toMatchObject({ start: 0, out: 60 });
    expect(clipById(r.doc, "c_b")!.start).toBe(60);
    expect(r.summary).toBe("trimmed “Intro” to 2 s (ends at 0:02) (also shifted 1 other clip)");

    r = ok(applyBatch(twoClips(), [{ op: "trim", clip: "c_a", duration: "2s" }], ctx));
    expect(clipById(r.doc, "c_b")!.start).toBe(90);

    r = ok(applyBatch(twoClips(), [{ op: "trim", clip: "c_b", in: "2s" }], ctx));
    expect(clipById(r.doc, "c_b")).toMatchObject({ start: 120, in: 60, out: 150 });
    expect(r.summary).toMatch(/^trimmed the head of “Broll”/);

    r = ok(applyBatch(twoClips(), [{ op: "trim", clip: "c_a", edge: "end", to: 120 }], ctx));
    expect(clipEnd(clipById(r.doc, "c_a")!)).toBe(90);
    expect(r.summary).toMatch(/left “Intro” as it was|held by/);
  });

  it("move: absolute, relative, to another track; refuses kind mismatch", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "move", clips: ["c_b"], start: "10s" }], ctx));
    expect(clipById(r.doc, "c_b")!.start).toBe(300);
    expect(r.summary).toBe("moved “Broll” to 0:10");

    r = ok(applyBatch(twoClips(), [{ op: "move", clips: ["c_b"], track: "V2", by: 30 }], ctx));
    expect(clipById(r.doc, "c_b")).toMatchObject({ track: "t_v2", start: 120 });
    expect(r.summary).toBe("moved “Broll” to 0:04 on V2");

    const bad = applyBatch(twoClips(), [{ op: "move", clips: ["c_a"], track: "A1" }], ctx);
    expect(bad.ok).toBe(false);
  });

  it("split: at a frame on all tracks or on given clips; nothing under the frame is an error", () => {
    const r = ok(applyBatch(twoClips(), [{ op: "split", at: 45 }], ctx));
    expect(r.doc.clips.filter((c) => c.track === "t_v1")).toHaveLength(3);
    expect(r.summary).toBe("split “Intro” at 0:01;15");
    const none = applyBatch(twoClips(), [{ op: "split", at: 9999 }], ctx);
    expect(none.ok).toBe(false);
  });

  it("delete: lift or ripple; delete_range clears a range", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "delete", clips: ["c_a"], ripple: true }], ctx));
    expect(r.doc.clips.map((c) => [c.id, c.start])).toEqual([["c_b", 0]]);
    expect(r.summary).toBe("deleted “Intro” and closed the gap");
    r = ok(applyBatch(twoClips(), [{ op: "delete", clips: ["Broll"] }], ctx));
    expect(r.doc.clips.map((c) => c.id)).toEqual(["c_a"]);
    r = ok(applyBatch(twoClips(), [{ op: "delete_range", start: "1s", end: "2s", ripple: true }], ctx));
    expect(r.doc.clips.reduce((a, c) => Math.max(a, clipEnd(c)), 0)).toBe(180);
  });

  it("set_clip: properties, fades, speed (later clips follow), title text; refuses title fields on media", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "set_clip", clips: ["c_a"], volume: 0.5, opacity: 0.8, fade_in: "0.5s", name: "Opening" }], ctx));
    expect(clipById(r.doc, "c_a")).toMatchObject({ volume: 0.5, opacity: 0.8, fade_in: 15, name: "Opening" });
    expect(r.summary).toBe("set “Intro” to volume 50%, opacity 80%, fade-in 0.5 s, name “Opening”");
    r = ok(applyBatch(twoClips(), [{ op: "set_clip", clips: ["c_a"], speed: 2 }], ctx));
    expect(clipEnd(clipById(r.doc, "c_a")!)).toBe(45);
    expect(clipById(r.doc, "c_b")!.start).toBe(45);
    r = ok(applyBatch(twoClips(), [{ op: "title", text: "Hi", id: "c_t" }, { op: "set_clip", clips: ["c_t"], text: "Hello there", align: "lower_third" }], ctx));
    expect(clipById(r.doc, "c_t")!.generator).toMatchObject({ text: "Hello there", align: "lower_third" });
    expect(applyBatch(twoClips(), [{ op: "set_clip", clips: ["c_a"], text: "x" }], ctx).ok).toBe(false);
  });

  it("transition: dip to black between touching clips (by incoming or outgoing clip); refuses gaps; removes", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "transition", after: "c_a", kind: "dip_black", duration: "1s" }], ctx));
    const b = clipById(r.doc, "c_b")!;
    expect(b.transition_in).toEqual({ kind: "dip_black", frames: 30 });
    expect(r.summary).toBe("added a 1 s dip to black between “Intro” and “Broll”");
    r = ok(applyBatch(r.doc, [{ op: "remove_transition", clip: "c_b" }], ctx));
    expect(clipById(r.doc, "c_b")!.transition_in).toBeNull();

    const gap = doc([clip({ id: "c_a", start: 0, media: "m_a", in: 0, out: 30 }), clip({ id: "c_b", start: 60, media: "m_b", in: 30, out: 60 })]);
    const bad = applyBatch(gap, [{ op: "transition", clip: "c_b", kind: "crossfade" }], ctx);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors[0].message).toMatch(/gap/);
  });

  it("tracks, scenes, chapters, markers", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "add_track", kind: "overlay", name: "Lower thirds" }], ctx));
    expect(r.doc.tracks.some((t) => t.name === "Lower thirds" && t.kind === "overlay")).toBe(true);
    r = ok(applyBatch(twoClips(), [{ op: "set_track", track: "A1", muted: true, name: "Music" }], ctx));
    expect(r.doc.tracks.find((t) => t.id === "t_a1")).toMatchObject({ muted: true, name: "Music" });
    expect(r.summary).toBe("renamed track A1 to “Music” and muted track A1");
    expect(applyBatch(twoClips(), [{ op: "remove_track", track: "V1" }], ctx).ok).toBe(false);
    r = ok(applyBatch(twoClips(), [{ op: "remove_track", track: "V2" }], ctx));
    expect(r.doc.tracks.some((t) => t.id === "t_v2")).toBe(false);

    r = ok(applyBatch(twoClips(), [{ op: "scenes_from_clips" }], ctx));
    expect(r.doc.scenes).toHaveLength(2);
    const [s1, s2] = [...r.doc.scenes].sort((a, b) => a.start - b.start);
    r = ok(applyBatch(r.doc, [{ op: "set_scene", scene: s1.id, name: "Opening" }, { op: "group_chapter", scenes: [s1.id, s2.id], name: "Part 1" }], ctx));
    expect(r.doc.chapters[0]).toMatchObject({ name: "Part 1", scenes: [s1.id, s2.id] });
    r = ok(applyBatch(r.doc, [{ op: "add_marker", at: "1s", name: "Beat" }], ctx));
    const k = r.doc.markers[0];
    expect(k).toMatchObject({ frame: 30, name: "Beat" });
    r = ok(applyBatch(r.doc, [{ op: "set_marker", marker: k.id, at: 45 }, { op: "delete_scenes", scenes: [s2.id] }], ctx));
    expect(r.doc.markers[0].frame).toBe(45);
    expect(r.doc.scenes).toHaveLength(1);
  });

  it("set_sequence: background any time, fps/size only while empty", () => {
    expect(ok(applyBatch(twoClips(), [{ op: "set_sequence", background: "#101010" }], ctx)).doc.background).toBe("#101010");
    expect(applyBatch(twoClips(), [{ op: "set_sequence", fps: 25 }], ctx).ok).toBe(false);
    const r = ok(applyBatch(doc(), [{ op: "set_sequence", fps: 25, width: 1280, height: 720 }], ctx));
    expect(r.doc).toMatchObject({ fps: 25, width: 1280, height: 720 });
  });

  it("a batch is atomic: a failing op leaves nothing, and errors say which op and why", () => {
    const base = twoClips();
    const r = applyBatch(base, [{ op: "title", text: "Hello" }, { op: "trim", clip: "c_nope", duration: 10 }], ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toEqual([{ index: 1, op: "trim", message: expect.stringMatching(/No clip "c_nope"/) }]);
    const bad = applyBatch(base, [{ op: "frob" }, { op: "trim", clip: 7 }, { op: "title" }], ctx);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors.map((e) => e.index)).toEqual([0, 1, 2]);
      expect(bad.errors[0].message).toMatch(/Unknown op "frob"/);
    }
    expect(applyBatch(base, [], ctx).ok).toBe(false);
    expect(applyBatch(base, "nope", ctx).ok).toBe(false);
    // the input doc is never mutated
    expect(base).toEqual(twoClips());
  });

  it("later ops in a batch see earlier ones (new ids are addressable)", () => {
    const r = ok(applyBatch(twoClips(), [{ op: "title", text: "Hello", duration: "2s", id: "c_t" }, { op: "transition", clip: "c_b", kind: "dip_black", duration: 30 }, { op: "set_clip", clips: ["c_t"], fade_in: 10 }], ctx));
    expect(r.results.map((x) => x.op)).toEqual(["title", "transition", "set_clip"]);
    expect(r.summary).toBe("added title “Hello” at 0:00 for 2 s, added a 1 s dip to black between “Intro” and “Broll” and set title “Hello” to fade-in 0.3 s");
    expect(r.frame).toBe(0);
  });

  it("locked tracks are refused with a hint", () => {
    const d = twoClips();
    d.tracks = d.tracks.map((t) => (t.id === "t_v1" ? { ...t, locked: true } : t));
    const r = applyBatch(d, [{ op: "trim", clip: "c_a", duration: 30 }], ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0].message).toMatch(/locked/);
  });
});

describe("revert (three-way)", () => {
  it("undoes the run's writes but keeps what people changed since", () => {
    const pre = normalizeDoc(twoClips());
    // the run: a title, then a trim of Broll's tail (two writes)
    const w1 = ok(applyBatch(pre, [{ op: "title", text: "Hello", duration: "2s", id: "c_t" }], ctx)).doc;
    const w2 = ok(applyBatch(w1, [{ op: "trim", clip: "c_b", duration: "2s" }, { op: "set_clip", clips: ["c_a"], volume: 0.5 }], ctx)).doc;
    const writes = [diffDocs(pre, w1), diffDocs(w1, w2)];

    // nobody touched anything: back to exactly pre
    const clean = revertWrites(w2, writes);
    expect(clean.ok).toBe(true);
    expect(clean.kept).toBe(0);
    expect(clean.doc.clips.map((c) => c.id).sort()).toEqual(["c_a", "c_b"]);
    expect(clipById(clean.doc, "c_b")).toMatchObject({ out: 150 });
    expect(clipById(clean.doc, "c_a")!.volume).toBe(1);

    // a human then moved Broll and changed Intro's volume again: those survive the revert
    let human = applyEdit(w2, moveClips(w2, ["c_b"], 30)!);
    human = { ...human, clips: human.clips.map((c) => (c.id === "c_a" ? { ...c, volume: 0.7 } : c)) };
    const r = revertWrites(human, writes);
    expect(r.ok).toBe(true);
    expect(r.kept).toBeGreaterThan(0);
    expect(clipById(r.doc, "c_t")).toBeUndefined(); // the title is gone
    expect(clipById(r.doc, "c_a")!.volume).toBe(0.7); // the human's later volume stays
    expect(clipById(r.doc, "c_b")).toMatchObject({ start: 120, out: 90 }); // the human's move (and the timing it carried) stays
  });

  it("undoes a ripple shift as a shift when someone trimmed the shifted clip since (clip and scene keep their place)", () => {
    // V1: Intro 0-90, Broll 90-210 (crossfade 15 in), Tail 195-315 (crossfade in); scenes per shot
    const base = doc(
      [
        clip({ id: "c_a", start: 0, media: "m_a", in: 0, out: 105, name: "Intro" }),
        clip({ id: "c_b", start: 90, media: "m_b", in: 0, out: 120, name: "Broll", transition_in: { kind: "crossfade", frames: 15 } }),
        clip({ id: "c_c", start: 195, media: "m_b", in: 120, out: 240, name: "Tail", transition_in: { kind: "crossfade", frames: 15 } }),
      ],
      {
        scenes: [
          { id: "s_1", name: "One", start: 0, end: 90, color: "#5B8DEF" },
          { id: "s_2", name: "Two", start: 90, end: 210, color: "#5BBE8A" },
          { id: "s_3", name: "Three", start: 210, end: 315, color: "#E3C65B" },
        ],
      },
    );
    const pre = normalizeDoc(base);
    expect(validateDoc(pre).ok).toBe(true);
    // the run halves Broll with a ripple (Tail and its scene shift left 60 frames)
    const post = applyEdit(pre, trimClip(pre, "c_b", "end", 150, { ripple: true, sync: true })!);
    expect(clipById(post, "c_c")!.start).toBe(135);
    expect(post.scenes.find((x) => x.id === "s_3")).toMatchObject({ start: 150, end: 255 });
    // then a person trims Tail's end by 10 frames (ripple + sync: its scene's end follows)
    const human = applyEdit(post, trimClip(post, "c_c", "end", 245, { ripple: true, sync: true })!);
    expect(clipById(human, "c_c")).toMatchObject({ start: 135, out: 230 });
    const r = revertWrites(human, [diffDocs(pre, post)]);
    expect(r.ok).toBe(true);
    // Broll is whole again; Tail went back to its place, keeping the person's trim and its crossfade
    expect(clipById(r.doc, "c_b")).toMatchObject({ start: 90, out: 120 });
    expect(clipById(r.doc, "c_c")).toMatchObject({ start: 195, in: 120, out: 230, transition_in: { kind: "crossfade", frames: 15 } });
    // and no scene disappeared: Three moved back with it, keeping the person's shorter end
    expect(r.doc.scenes.map((x) => [x.id, x.start, x.end])).toEqual([
      ["s_1", 0, 90],
      ["s_2", 90, 210],
      ["s_3", 210, 305],
    ]);
  });

  it("keeps an entity the run added when someone changed it since; restores deleted ones", () => {
    const pre = normalizeDoc(twoClips());
    const post = ok(applyBatch(pre, [{ op: "title", text: "Hello", id: "c_t" }, { op: "delete", clips: ["c_b"] }], ctx)).doc;
    const edited = { ...post, clips: post.clips.map((c) => (c.id === "c_t" ? { ...c, opacity: 0.5 } : c)) };
    const r = revertWrites(edited, [diffDocs(pre, post)]);
    expect(clipById(r.doc, "c_t")?.opacity).toBe(0.5);
    expect(clipById(r.doc, "c_b")).toBeTruthy();
  });
});

describe("timeline text", () => {
  it("lists tracks top-first, clips with ids, frames and timecode, titles and people", () => {
    const d = ok(applyBatch(twoClips(), [{ op: "title", text: "Hello", duration: 60, id: "c_t" }, { op: "transition", clip: "c_b", kind: "dip_black", duration: 30 }], ctx)).doc;
    const t = timelineText(d, { name: "Demo", media: ctx.media, presence: [{ user: { email: "maya@exowatt.com", name: "Maya", picture: null, color: "#5B8DEF", kind: "human" }, frame: 75, selection: ["c_a"], playing: false, tool: null, view: "edit" }] });
    expect(t).toContain("Cut “Demo”: 1920×1080, 30 fps");
    expect(t.indexOf("Titles (t_o1")).toBeLessThan(t.indexOf("V1 (t_v1"));
    expect(t).toContain("c_t  0–60 (00:00:00:00–00:00:02:00, 2 s)  title “Hello”");
    expect(t).toMatch(/c_b {2}60–210 .* media m_b “Broll.mp4” src 0–150 .*dip to black in 30 f/);
    expect(t).toContain("Maya (maya@exowatt.com, human) at 75 (00:00:02:15), selected c_a");
    expect(mediaText(MEDIA, 30)).toContain("m_s  “Song.mp3”  audio  900 f (30 s)");
  });
});
