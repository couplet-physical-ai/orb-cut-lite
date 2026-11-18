/**
 * The agent/MCP edit operations (server/agent/ops.ts) on fixture docs: each op goes through the
 * shared model's edit builders, a batch is atomic and validated, summaries are precise. Plus the
 * revert merge (server/agent/revert.ts) and the timeline text. Pure: no database.
 */
import { describe, expect, it } from "vitest";
import { applyEdit, clipById, clipEnd, diffDocs, moveClips, normalizeDoc, trimClip, validateDoc, type CutDoc, type CutMedia } from "../../shared/model";
import { durLabel, OpFail, toFrames } from "../../server/agent/format";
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
    // the shared grammar: "0:02" is M:SS (what the server prints), not SS:FF
    expect(toFrames("0:02", 30, "t")).toBe(60);
    expect(toFrames("0:02;15", 30, "t")).toBe(75);
    expect(toFrames("1m30s", 30, "t")).toBe(2700);
    expect(() => toFrames(2.5, 30, "t")).toThrow(/whole number|frames/);
    expect(() => toFrames("2.5", 30, "t")).toThrow(/ambiguous/);
    expect(() => toFrames("soon", 30, "t")).toThrow(OpFail);
    expect(() => toFrames(-3, 30, "t")).toThrow(/negative/);
    try {
      toFrames("soon", 30, "start");
    } catch (err) {
      expect(err).toMatchObject({ code: "bad_time", hint: expect.stringContaining("0:02") });
    }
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
    expect(r.summary).toMatch(/^inserted “Interview.mp4” on V1 at 0:03 \(1 s\) \(also shifted “Broll” \(c_b\)\)$/);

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
    expect(r.summary).toBe("trimmed “Intro” to 2 s (ends at 0:02) (also shifted “Broll” (c_b))");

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
    expect(b.transition_in).toEqual({ kind: "dip_black", frames: 30, made: { head: 30, tail: 0, slide: 0 } });
    expect(r.summary).toBe('added a 1 s dip to black between “Intro” and “Broll”: “Broll” (c_b) is now 5 s (was 4 s): it starts 1 s earlier (its head handle) (mode "overlap" keeps every clip\'s length; removing the transition gives this back)');
    r = ok(applyBatch(r.doc, [{ op: "remove_transition", clip: "c_b" }], ctx));
    expect(clipById(r.doc, "c_b")!.transition_in).toBeNull();
    expect(clipById(r.doc, "c_b")).toMatchObject(clipById(twoClips(), "c_b")!);
    expect(r.summary).toBe("removed the 1 s dip to black into “Broll” (c_b): “Broll” (c_b) is now 4 s (was 5 s): 1 s off its head (the way it was made)");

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
    if (!r.ok) expect(r.errors).toEqual([{ index: 1, op: "trim", path: "clip", code: "not_found", hint: expect.stringContaining("V1@2s"), message: "No clip “c_nope” in this cut." }]);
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
    // POLISH 4: a batch's summary tells where things ENDED (from its final changes); results[] keep each op's own words
    expect(r.summary).toBe("added title “Hello” at 0:00 (2 s, fade-in 0.3 s) on Titles, added a 1 s dip to black into “Broll” and extended “Broll” to 5 s");
    expect(r.results[2].summary).toBe("set title “Hello” to fade-in 0.3 s");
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
    expect(t).toContain("c_t  0–60 (0:00–0:02, 2 s)  title “Hello”");
    expect(t).toMatch(/c_b {2}60–210 .* media m_b “Broll.mp4” src 0–150 .*dip to black in 30 f/);
    expect(t).toContain("Maya (maya@exowatt.com, human) at 75 (0:02;15), selected c_a");
    expect(mediaText(MEDIA, 30)).toContain("m_s  “Song.mp3”  audio  900 f (30 s)");
  });

  it("shows a placed clip's transform (centre x/y and scale), and nothing for a full-frame clip", () => {
    const d = ok(applyBatch(twoClips(), [{ op: "set_clip", clips: ["c_a"], transform: { x: 0.9, y: 0.12, scale: 0.15 } }], ctx)).doc;
    const t = timelineText(d, { media: ctx.media });
    expect(t).toMatch(/c_a {2}0–90 .*\[.*transform x 0\.9 y 0\.12 scale 0\.15.*\]/);
    expect(t).not.toMatch(/c_b .*transform/);
  });
});

// ---------------------------------------------------------------- the agent-surface vocabulary

/** threeClips-like V1: A 0-30, B 30-60, C 60-90 (m_a, 300 f), a song on A1, scenes per shot, chapter, markers */
function story(): CutDoc {
  return doc(
    [
      clip({ id: "c_a", start: 0, media: "m_a", in: 30, out: 60, name: "A" }),
      clip({ id: "c_b", start: 30, media: "m_a", in: 90, out: 120, name: "B" }),
      clip({ id: "c_c", start: 60, media: "m_a", in: 150, out: 180, name: "C" }),
      clip({ id: "c_song", track: "t_a1", start: 0, media: "m_s", in: 0, out: 90 }),
    ],
    {
      scenes: [
        { id: "s_a", name: "Alpha", start: 0, end: 30, color: "#5B8DEF", notes: "" },
        { id: "s_b", name: "Bravo", start: 30, end: 60, color: "#5BBE8A", notes: "" },
        { id: "s_c", name: "Charlie", start: 60, end: 90, color: "#E3C65B", notes: "" },
      ],
      chapters: [
        { id: "ch_1", name: "Act 1", scenes: ["s_a"], color: "#5BC4C9", notes: "" },
        { id: "ch_2", name: "Act 2", scenes: ["s_b", "s_c"], color: "#E06C8C", notes: "" },
      ],
      markers: [
        { id: "k_1", name: "Beat", frame: 45, color: null },
        { id: "k_2", name: "Drop", frame: 75, color: null },
      ],
    },
  );
}

function fail(r: BatchResult): Extract<BatchResult, { ok: false }>["errors"][number] {
  if (r.ok) throw new Error(`expected a failure, got: ${r.summary}`);
  return r.errors[0];
}

const at = (d: CutDoc, id: string) => {
  const c = clipById(d, id)!;
  return [c.track, c.start, c.in, c.out];
};

describe("refs and times in ops", () => {
  it('reads "0:02" as two seconds (M:SS), and "0:02;15" back exactly', () => {
    let r = ok(applyBatch(story(), [{ op: "add_marker", at: "0:02", name: "Two" }], ctx));
    expect(r.doc.markers.find((m) => m.name === "Two")!.frame).toBe(60);
    expect(r.summary).toBe("added marker “Two” at 0:02");
    r = ok(applyBatch(story(), [{ op: "add_marker", at: "0:01;15", name: "Mid" }], ctx));
    expect(r.doc.markers.find((m) => m.name === "Mid")!.frame).toBe(45);
    const e = fail(applyBatch(story(), [{ op: "add_marker", at: "1.5" }], ctx));
    expect(e).toMatchObject({ index: 0, op: "add_marker", code: "bad_time" });
    expect(e.message).toMatch(/ambiguous/);
  });

  it('takes "V1@2s", "V1#n", "#n" and anchors anywhere a ref or position goes', () => {
    let r = ok(applyBatch(story(), [{ op: "set_clip", clips: ["V1@1s", "V1#3"], volume: 0.5 }], ctx));
    expect(r.doc.clips.filter((c) => c.volume === 0.5).map((c) => c.id)).toEqual(["c_b", "c_c"]);
    r = ok(applyBatch(story(), [{ op: "set_scene", scene: "#2", name: "Middle" }, { op: "set_marker", marker: "#2", at: "scene:Middle:end" }], ctx));
    expect(r.doc.scenes.find((s) => s.id === "s_b")!.name).toBe("Middle");
    expect(r.doc.markers.find((m) => m.id === "k_2")!.frame).toBe(60);
    r = ok(applyBatch(story(), [{ op: "split", at: "clip:B:start + 10f" }], ctx));
    expect(r.doc.clips.filter((c) => c.track === "t_v1")).toHaveLength(4);
    r = ok(applyBatch(story(), [{ op: "set_track", track: "#4", muted: true }], ctx));
    expect(r.doc.tracks[3]).toMatchObject({ id: "t_a1", muted: true });
  });

  it("a typo gets the nearest names, the code and the ref grammar", () => {
    const e = fail(applyBatch(twoClips(), [{ op: "trim", clip: "Intor", duration: 10 }], ctx));
    expect(e).toMatchObject({ index: 0, op: "trim", code: "not_found", path: "clip", nearest: ["Intro"] });
    expect(e.hint).toMatch(/V1@2s/);
    const t = fail(applyBatch(twoClips(), [{ op: "move", clips: ["c_a"], track: "V3" }], ctx));
    expect(t).toMatchObject({ code: "not_found", path: "track" });
    expect(t.nearest).toContain("V1");
    const amb = fail(applyBatch(doc([clip({ id: "c_1", start: 0, name: "Take" }), clip({ id: "c_2", start: 30, name: "take" })]), [{ op: "delete", clips: ["Take"] }], ctx));
    expect(amb).toMatchObject({ code: "ambiguous_ref", candidates: [{ id: "c_1" }, { id: "c_2" }] });
  });

  it("an unknown op gets the OP_HINTS hint and the nearest op names; an unknown field the nearest field", () => {
    const r = applyBatch(twoClips(), [{ op: "ripple_delete", clips: ["c_a"] }, { op: "trim", clip: "c_a", duraton: 10 }, { op: "dupliate", clips: ["c_a"] }], ctx);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]).toMatchObject({ index: 0, op: "ripple_delete", hint: 'use {"op": "delete", "clips": [...], "ripple": true}' });
    expect(r.errors[1]).toMatchObject({ index: 1, op: "trim", nearest: ["duration"] });
    expect(r.errors[2].nearest).toContain("duplicate");
  });

  it('"playhead" and "@selection" are the caller\'s, and not_in_cut without an open editor', () => {
    const none: OpsContext = { media: ctx.media, mediaKnown: true };
    expect(fail(applyBatch(story(), [{ op: "split", at: "playhead" }], none))).toMatchObject({ code: "not_in_cut", path: "at" });
    expect(fail(applyBatch(story(), [{ op: "delete", clips: ["@selection"] }], none))).toMatchObject({ code: "not_in_cut" });
    const live: OpsContext = { ...ctx, playhead: 40, selection: ["c_a", "s_c", "c_c"] };
    let r = ok(applyBatch(story(), [{ op: "delete", clips: ["@selection"] }], live));
    expect(r.doc.clips.map((c) => c.id)).toEqual(["c_b", "c_song"]);
    r = ok(applyBatch(story(), [{ op: "delete_scenes", scenes: ["@selection"] }, { op: "split", at: "playhead" }], live));
    expect(r.doc.scenes.map((s) => s.id)).toEqual(["s_a", "s_b"]);
    expect(r.doc.clips.filter((c) => c.track === "t_v1").length).toBe(4);
    expect(fail(applyBatch(story(), [{ op: "delete", clips: ["@selection"] }], { ...ctx, selection: ["s_a"] })).message).toMatch(/no clips selected/);
  });

  it("sync_lock: ripples shift scenes, markers and other tracks only when on (default on)", () => {
    const d = story();
    const on = ok(applyBatch(d, [{ op: "delete", clips: ["B"], ripple: true }], ctx));
    expect(on.doc.markers.find((m) => m.id === "k_2")!.frame).toBe(45);
    const off = ok(applyBatch(d, [{ op: "delete", clips: ["B"], ripple: true }], { ...ctx, sync: false }));
    expect(off.doc.markers.find((m) => m.id === "k_2")!.frame).toBe(75);
    expect(clipById(off.doc, "c_song")!.start).toBe(0);
    expect(clipById(off.doc, "c_c")!.start).toBe(30);
    const explicitOn = ok(applyBatch(d, [{ op: "delete", clips: ["B"], ripple: true }], { ...ctx, sync: true }));
    expect(explicitOn.doc).toEqual(on.doc);
  });
});

describe("new ops", () => {
  it("duplicate: after the clips by default (overwrite), at a position, onto a track, with ids", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "duplicate", clips: ["c_a"] }], ctx));
    const copy = r.doc.clips.find((c) => c.id === r.clips[0])!;
    expect([copy.start, copy.in, copy.out, copy.name]).toEqual([90, 0, 90, "Intro"]);
    expect(r.summary).toMatch(/^duplicated “Intro” to 0:03 \(also trimmed “Broll” \(c_b\) to 1 s \(was 4 s\)\)$/);
    r = ok(applyBatch(twoClips(), [{ op: "duplicate", clips: ["c_a", "c_b"], at: "end", track: "V2", ids: ["c_a2", "c_b2"] }], ctx));
    expect(at(r.doc, "c_a2")).toEqual(["t_v2", 210, 0, 90]);
    expect(at(r.doc, "c_b2")).toEqual(["t_v2", 300, 30, 150]);
    expect(r.clips).toEqual(["c_a2", "c_b2"]);
    expect(r.summary).toBe("duplicated “Intro” and “Broll” to 0:07 on V2");
    expect(fail(applyBatch(twoClips(), [{ op: "duplicate", clips: ["c_a"], track: "A1" }], ctx)).message).toMatch(/must come from audio tracks/);
    expect(fail(applyBatch(twoClips(), [{ op: "duplicate", clips: ["c_a"], ids: ["c_b"] }], ctx)).message).toMatch(/c_b/);
    expect(fail(applyBatch(twoClips(), [{ op: "duplicate", clips: ["c_a"], ids: ["c_x", "c_y"] }], ctx)).message).toMatch(/at most one per clip/);
  });

  it("roll: moves the cut between touching clips (to or by), clamps, refuses gaps and first clips", () => {
    let r = ok(applyBatch(story(), [{ op: "roll", clip: "B", by: "10f" }], ctx));
    expect([at(r.doc, "c_a"), at(r.doc, "c_b")]).toEqual([
      ["t_v1", 0, 30, 70],
      ["t_v1", 40, 100, 120],
    ]);
    expect(r.summary).toBe("rolled the edit between “A” and “B” to 0:01;10");
    r = ok(applyBatch(story(), [{ op: "roll", clip: "c_b", to: 20 }], ctx));
    expect([clipEnd(clipById(r.doc, "c_a")!), clipById(r.doc, "c_b")!.start, clipById(r.doc, "c_b")!.in]).toEqual([20, 20, 80]);
    r = ok(applyBatch(story(), [{ op: "roll", clip: "c_b", to: "end" }], ctx));
    expect(clipById(r.doc, "c_b")!.start).toBe(59);
    expect(r.summary).toMatch(/each clip keeps at least a frame/);
    expect(fail(applyBatch(story(), [{ op: "roll", clip: "A", by: 5 }], ctx))).toMatchObject({ hint: "roll takes the clip AFTER the edit point" });
    expect(fail(applyBatch(story(), [{ op: "roll", clip: "B" }], ctx)).message).toMatch(/one of them/);
    expect(fail(applyBatch(twoClips(), [{ op: "move", clips: ["c_b"], by: 10 }, { op: "roll", clip: "c_b", by: 5 }], ctx)).message).toMatch(/don't touch/);
  });

  it("split_scene: splits the scene there, adds one when none covers it, or refuses with add_if_none false", () => {
    let r = ok(applyBatch(story(), [{ op: "split_scene", at: 40 }], ctx));
    expect(r.doc.scenes.map((s) => [s.start, s.end])).toEqual([
      [0, 30],
      [30, 40],
      [40, 60],
      [60, 90],
    ]);
    expect(r.summary).toMatch(/^split scene “Bravo” at 0:01;10/);
    r = ok(applyBatch(story(), [{ op: "split_scene", at: 30 }], ctx));
    expect(r.changed).toBe(false);
    const bare = twoClips();
    r = ok(applyBatch(bare, [{ op: "split_scene", at: "1s" }], ctx));
    expect(r.doc.scenes.map((s) => [s.start, s.end])).toEqual([[0, 210]]);
    expect(r.summary).toMatch(/no scene covered 0:01/);
    expect(fail(applyBatch(bare, [{ op: "split_scene", at: "1s", add_if_none: false }], ctx))).toMatchObject({ code: "not_found" });
  });

  it("reorder_scene: moves a scene with its clips and markers; refuses moving before itself", () => {
    const r = ok(applyBatch(story(), [{ op: "reorder_scene", scene: "Charlie", before: "Alpha" }], ctx));
    expect([...r.doc.scenes].sort((a, b) => a.start - b.start).map((s) => s.name)).toEqual(["Charlie", "Alpha", "Bravo"]);
    expect(clipById(r.doc, "c_c")!.start).toBe(0);
    expect(r.doc.markers.find((m) => m.id === "k_2")!.frame).toBe(15);
    expect(r.summary).toMatch(/^moved scene “Charlie” before “Alpha” \(now 0:00–0:01/);
    expect(ok(applyBatch(story(), [{ op: "reorder_scene", scene: "Charlie" }], ctx)).changed).toBe(false);
    expect(fail(applyBatch(story(), [{ op: "reorder_scene", scene: "Bravo", before: "#2" }], ctx)).message).toMatch(/before itself/);
  });

  it("reorder_chapter: moves a chapter's scenes, or to the end", () => {
    const r = ok(applyBatch(story(), [{ op: "reorder_chapter", chapter: "Act 1" }], ctx));
    expect([...r.doc.scenes].sort((a, b) => a.start - b.start).map((s) => s.name)).toEqual(["Bravo", "Charlie", "Alpha"]);
    expect(clipById(r.doc, "c_a")!.start).toBe(60);
    expect(r.summary).toMatch(/^moved chapter “Act 1” to the end/);
    expect(ok(applyBatch(story(), [{ op: "reorder_chapter", chapter: "Act 2" }], ctx)).changed).toBe(false);
    expect(fail(applyBatch(story(), [{ op: "reorder_chapter", chapter: "Act 3" }], ctx))).toMatchObject({ code: "not_found", nearest: expect.arrayContaining(["Act 1"]) });
  });

  it("move_range: rotates a stretch of the timeline; refuses a target inside it", () => {
    const r = ok(applyBatch(story(), [{ op: "move_range", start: "1s", end: "2s", to: "end" }], ctx));
    expect(clipById(r.doc, "c_b")!.start).toBe(60);
    expect(clipById(r.doc, "c_c")!.start).toBe(30);
    expect(r.summary).toMatch(/^moved 0:01–0:02 \(1 s\) to 0:02 \(cutting “Song.mp3” at its edges\) \(also split off “Song.mp3” \(c_\w+\) and “Song.mp3” \(c_\w+\)\)$/);
    expect(r.doc.clips.filter((c) => c.media === "m_s").map((c) => [c.start, c.in])).toEqual([
      [0, 0],
      [60, 30],
      [30, 60],
    ]);
    expect(fail(applyBatch(story(), [{ op: "move_range", start: 30, end: 60, to: 45 }], ctx)).message).toMatch(/inside the section/);
    expect(fail(applyBatch(story(), [{ op: "move_range", start: 60, end: 30, to: 0 }], ctx)).message).toMatch(/must be after/);
  });

  it("move_track: to a position, above or below another; picture tracks stay above audio", () => {
    let r = ok(applyBatch(story(), [{ op: "move_track", track: "V1", above: "V2" }], ctx));
    expect(r.doc.tracks.map((t) => t.name)).toEqual(["V2", "V1", "Titles", "A1"]);
    expect(r.summary).toBe("moved track V1 above V2");
    r = ok(applyBatch(story(), [{ op: "move_track", track: "Titles", to: 1 }], ctx));
    expect(r.doc.tracks.map((t) => t.name)).toEqual(["Titles", "V1", "V2", "A1"]);
    r = ok(applyBatch(story(), [{ op: "add_track", kind: "audio", name: "A2" }, { op: "move_track", track: "A2", above: "A1" }], ctx));
    expect(r.doc.tracks.map((t) => t.name)).toEqual(["V1", "V2", "Titles", "A2", "A1"]);
    expect(ok(applyBatch(story(), [{ op: "move_track", track: "V2", below: "Titles" }], ctx)).changed).toBe(false);
    expect(fail(applyBatch(story(), [{ op: "move_track", track: "V1", to: 4 }], ctx)).message).toMatch(/picture track/);
    expect(fail(applyBatch(story(), [{ op: "move_track", track: "V1", to: 2, above: "V2" }], ctx)).message).toMatch(/exactly one/);
    expect(fail(applyBatch(story(), [{ op: "move_track", track: "V1", to: 9 }], ctx)).message).toMatch(/1-4/);
  });
});

describe("new fields on existing ops", () => {
  it("title: preset and backing (the editor's Shade); refuses backing with style.bg", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "title", text: "Ada Lovelace", preset: "lower_third", backing: true, id: "c_lt" }], ctx));
    expect(clipById(r.doc, "c_lt")!.generator).toEqual({ kind: "title", text: "Ada Lovelace", align: "lower_third", style: { bg: "rgba(0,0,0,0.55)" } });
    expect(r.summary).toBe("added lower third “Ada Lovelace” at 0:00 for 3 s");
    r = ok(applyBatch(twoClips(), [{ op: "title", text: "Big", preset: "title", align: "top", id: "c_big" }], ctx));
    expect(clipById(r.doc, "c_big")!.generator).toMatchObject({ align: "top", style: { size: 72 } });
    // POLISH 6: agreeing pairs are fine (backing true + a colour, false + null); contradictions are refused
    r = ok(applyBatch(twoClips(), [{ op: "title", text: "x", backing: true, style: { bg: "#000000" }, id: "c_x" }], ctx));
    expect(clipById(r.doc, "c_x")!.generator).toMatchObject({ style: { bg: "#000000" } });
    r = ok(applyBatch(twoClips(), [{ op: "title", text: "y", backing: false, style: { bg: null }, id: "c_y" }], ctx));
    expect((clipById(r.doc, "c_y")!.generator as { style?: { bg?: unknown } }).style?.bg ?? null).toBeNull();
    expect(fail(applyBatch(twoClips(), [{ op: "title", text: "x", backing: true, style: { bg: null } }], ctx)).message).toMatch(/backing: true and style.bg: null disagree/);
    expect(fail(applyBatch(twoClips(), [{ op: "title", text: "x", backing: false, style: { bg: "#000000" } }], ctx)).message).toMatch(/disagree/);
  });

  it("title: makes a Titles track when there is no unlocked overlay track", () => {
    const d = twoClips();
    d.tracks = d.tracks.filter((t) => t.id !== "t_o1");
    const r = ok(applyBatch(d, [{ op: "title", text: "Hi", id: "c_hi" }], ctx));
    expect(r.doc.tracks.find((t) => t.id === clipById(r.doc, "c_hi")!.track)!.kind).toBe("overlay");
    expect(r.summary).toMatch(/on a new .* track/);
  });

  it("set_clip: backing on/off, style.bg null removes the box, solid fills solids, ripple with speed", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "title", text: "Hi", id: "c_t", backing: true }, { op: "set_clip", clips: ["c_t"], backing: false }], ctx));
    expect(clipById(r.doc, "c_t")!.generator).not.toHaveProperty("style");
    r = ok(applyBatch(twoClips(), [{ op: "title", text: "Hi", id: "c_t", style: { bg: "#000000", color: "#FFFFFF" } }, { op: "set_clip", clips: ["c_t"], style: { bg: null } }], ctx));
    expect(clipById(r.doc, "c_t")!.generator).toMatchObject({ style: { color: "#FFFFFF" } });
    expect((clipById(r.doc, "c_t")!.generator as { style: object }).style).not.toHaveProperty("bg");
    expect(r.results[1].summary).toBe("set title “Hi” to no backing box");
    r = ok(applyBatch(twoClips(), [{ op: "add_clip", solid: "#1E90FF", track: "V2", start: 0, duration: 30, id: "c_sol" }, { op: "set_clip", clips: ["c_sol"], solid: "#FF00FF", color: "#00FF00" }], ctx));
    expect(clipById(r.doc, "c_sol")).toMatchObject({ generator: { kind: "solid", color: "#FF00FF" }, color: "#00FF00" });
    expect(fail(applyBatch(twoClips(), [{ op: "set_clip", clips: ["c_a"], solid: "#FF00FF" }], ctx)).message).toMatch(/not a solid color clip/);
    r = ok(applyBatch(twoClips(), [{ op: "set_clip", clips: ["c_a"], speed: 2, ripple: false }], ctx));
    expect(clipEnd(clipById(r.doc, "c_a")!)).toBe(45);
    expect(clipById(r.doc, "c_b")!.start).toBe(90);
    expect(r.summary).toMatch(/later clips stay put/);
    expect(fail(applyBatch(twoClips(), [{ op: "set_clip", clips: ["c_a"], ripple: true, volume: 1 }], ctx)).message).toMatch(/only goes with speed/);
  });

  it("trim: by a signed offset on an edge", () => {
    let r = ok(applyBatch(twoClips(), [{ op: "trim", clip: "c_b", edge: "end", by: "-1s" }], ctx));
    expect(clipEnd(clipById(r.doc, "c_b")!)).toBe(180);
    r = ok(applyBatch(twoClips(), [{ op: "trim", clip: "c_b", edge: "start", by: "+10f", ripple: false }], ctx));
    expect(clipById(r.doc, "c_b")).toMatchObject({ start: 100, in: 40 });
    expect(fail(applyBatch(twoClips(), [{ op: "trim", clip: "c_b", by: 10 }], ctx)).message).toMatch(/needs edge/);
    expect(fail(applyBatch(twoClips(), [{ op: "trim", clip: "c_b", edge: "end", by: 10, to: 20 }], ctx)).message).toMatch(/to \(0:00;20\) and by \(to 0:07;10\) disagree/);
    // POLISH 6: to and by that agree are fine
    r = ok(applyBatch(twoClips(), [{ op: "trim", clip: "c_b", edge: "end", by: "-1s", to: 180 }], ctx));
    expect(clipEnd(clipById(r.doc, "c_b")!)).toBe(180);
  });

  it("move: track_shift (+1 = up on screen, audio too), clamped and said so", () => {
    let r = ok(applyBatch(story(), [{ op: "move", clips: ["c_a"], track_shift: 1 }], ctx));
    expect(clipById(r.doc, "c_a")!.track).toBe("t_v2");
    r = ok(applyBatch(story(), [{ op: "move", clips: ["c_a"], track_shift: 5 }], ctx));
    expect(clipById(r.doc, "c_a")!.track).toBe("t_o1");
    expect(r.summary).toMatch(/only 2 tracks up/);
    r = ok(applyBatch(story(), [{ op: "add_track", kind: "audio", name: "A2" }, { op: "move", clips: ["c_song"], track_shift: -1 }], ctx));
    expect(r.doc.tracks.find((t) => t.id === clipById(r.doc, "c_song")!.track)!.name).toBe("A2");
    expect(fail(applyBatch(story(), [{ op: "move", clips: ["c_a"], track_shift: -1 }], ctx)).message).toMatch(/no picture track below/);
    expect(fail(applyBatch(story(), [{ op: "move", clips: ["c_a"], track_shift: 1, track: "V2" }], ctx)).message).toMatch(/track or track_shift/);
  });

  it("remove_track: with_clips deletes a track and its clips; without it a track with clips is refused", () => {
    const r = ok(applyBatch(story(), [{ op: "remove_track", track: "A1", with_clips: true }], ctx));
    expect(r.doc.tracks.some((t) => t.id === "t_a1")).toBe(false);
    expect(clipById(r.doc, "c_song")).toBeUndefined();
    expect(r.summary).toBe("removed track A1 and its clip “Song.mp3”");
    expect(fail(applyBatch(story(), [{ op: "remove_track", track: "A1" }], ctx)).message).toMatch(/with_clips: true/);
  });

  it("set_scene: roll moves the neighbour sharing the boundary; without it the scene is held", () => {
    let r = ok(applyBatch(story(), [{ op: "set_scene", scene: "Bravo", end: 70, roll: true }], ctx));
    expect(r.doc.scenes.map((s) => [s.id, s.start, s.end])).toEqual([
      ["s_a", 0, 30],
      ["s_b", 30, 70],
      ["s_c", 70, 90],
    ]);
    r = ok(applyBatch(story(), [{ op: "set_scene", scene: "Bravo", start: 20, end: 70 }], ctx));
    expect(r.summary).toBe("left scene “Bravo” as it was (held at 0:01–0:02 by its neighbours; roll: true moves them too)");
    expect(fail(applyBatch(story(), [{ op: "set_scene", scene: "Bravo", roll: true, name: "B" }], ctx)).message).toMatch(/roll only goes with start or end/);
  });

  it('scenes_from_clips: name_from_clips false names them "Scene N"', () => {
    let r = ok(applyBatch(twoClips(), [{ op: "scenes_from_clips", name_from_clips: false }], ctx));
    expect([...r.doc.scenes].sort((a, b) => a.start - b.start).map((s) => s.name)).toEqual(["Scene 1", "Scene 2"]);
    r = ok(applyBatch(twoClips(), [{ op: "scenes_from_clips" }], ctx));
    expect([...r.doc.scenes].sort((a, b) => a.start - b.start).map((s) => s.name)).toEqual(["Intro", "Broll"]);
    expect(fail(applyBatch(story(), [{ op: "scenes_from_clips", track: "Titles" }], ctx)).message).toMatch(/No new scenes/);
  });

  it("set_sequence: size changes with clips; fps only on an empty cut; even sizes", () => {
    const r = ok(applyBatch(twoClips(), [{ op: "set_sequence", width: 1080, height: 1920 }], ctx));
    expect(r.doc).toMatchObject({ width: 1080, height: 1920 });
    expect(r.summary).toBe('set the sequence to 1080×1920 (2 clips are letterboxed now (fit contain): “Intro” (c_a) and “Broll” (c_b); set_clip fit "cover" fills the frame)');
    expect(fail(applyBatch(twoClips(), [{ op: "set_sequence", width: 1081 }], ctx)).message).toMatch(/even/);
    expect(fail(applyBatch(twoClips(), [{ op: "set_sequence", fps: 25 }], ctx)).message).toMatch(/no clips/);
  });
});

describe("revert: keptFields", () => {
  it("names each change it left alone", () => {
    const pre = normalizeDoc(story());
    const post = ok(applyBatch(pre, [{ op: "set_clip", clips: ["c_a"], volume: 0.5 }, { op: "set_scene", scene: "Bravo", name: "B2" }, { op: "set_sequence", background: "#101010" }], ctx)).doc;
    let human = { ...post, background: "#202020", clips: post.clips.map((c) => (c.id === "c_a" ? { ...c, volume: 0.25 } : c)) };
    human = { ...human, scenes: human.scenes.map((s) => (s.id === "s_b" ? { ...s, start: 35 } : s)) };
    const r = revertWrites(human, [diffDocs(pre, post)]);
    expect(r.keptFields.sort()).toEqual(["clip c_a volume", "doc background"]);
    expect(r.kept).toBe(2);
    expect(r.doc.scenes.find((s) => s.id === "s_b")!.name).toBe("Bravo");
    const clean = revertWrites(post, [diffDocs(pre, post)]);
    expect(clean.keptFields).toEqual([]);
  });
});
