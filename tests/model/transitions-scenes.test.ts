/**
 * cut-lite phase 3 (FIXES D2 + item 7): transition modes (the editor's rule untouched, "overlap",
 * "extend" centred on the edit, transitionRoom), and scenes/markers following clip starts through
 * ripple edits (crossfades included).
 */
import { describe, expect, it } from "vitest";
import { applyEdit, autoScenes, clipEnd, invertEdit, setSpeed, setTransition, transitionRoom, trimClip, validateDoc, type CutDoc, type Edit } from "../../shared/model";
import { clip, doc, lookup, media } from "./helpers";

const M = lookup([media("m_a", { duration_frames: 300 }), media("m_b", { duration_frames: 90 }), media("m_img", { kind: "image", duration_frames: null, has_audio: false })]);

function roundTrip(d: CutDoc, e: Edit | null): CutDoc {
  expect(e, "edit should not be null").not.toBeNull();
  const after = applyEdit(d, e!);
  expect(validateDoc(after).errors).toEqual([]);
  expect(applyEdit(after, invertEdit(e!))).toStrictEqual(d);
  return after;
}

const byId = (d: CutDoc, id: string) => d.clips.find((c) => c.id === id)!;
const span = (d: CutDoc, id: string) => {
  const c = byId(d, id);
  return [c.start, clipEnd(c), c.in, c.out];
};

/** A 0-60 (m_a src 30-90: 30 f head, 210 f tail), B 60-120 (m_a src 120-180), C 120-180 (m_b src 0-60: no head, 30 f tail) */
function handles(): CutDoc {
  return doc([
    clip({ id: "c_a", start: 0, media: "m_a", in: 30, out: 90 }),
    clip({ id: "c_b", start: 60, media: "m_a", in: 120, out: 180 }),
    clip({ id: "c_c", start: 120, media: "m_b", in: 0, out: 60 }),
  ]);
}

/** no handles at all: A 0-90 (m_b 0-90), B 90-180 (m_b 0-90), C 180-270 */
function tight(): CutDoc {
  return doc([clip({ id: "c_a", start: 0, media: "m_b", in: 0, out: 90 }), clip({ id: "c_b", start: 90, media: "m_b", in: 0, out: 90 }), clip({ id: "c_c", start: 180, media: "m_b", in: 0, out: 90 })]);
}

describe("transition modes (D2)", () => {
  it("no mode: the editor's rule is unchanged (incoming head, then outgoing tail, then pull)", () => {
    const d = handles();
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 20 }, { media: M }));
    // B has 120 f of head: all from it, nothing else moves
    expect(span(a, "c_b")).toEqual([40, 120, 100, 180]);
    expect(span(a, "c_a")).toEqual([0, 60, 30, 90]);
    // C has no head: A's... B's tail (m_a, 120 f left) gives it
    const b = roundTrip(d, setTransition(d, "c_c", { kind: "crossfade", frames: 20 }, { media: M }));
    expect(span(b, "c_b")).toEqual([60, 140, 120, 200]);
    expect(span(b, "c_c")).toEqual([120, 180, 0, 60]);
    // nothing anywhere: pull C (and later clips) earlier
    const t = tight();
    const c = roundTrip(t, setTransition(t, "c_b", { kind: "crossfade", frames: 15 }, { media: M }));
    expect(span(c, "c_b")).toEqual([75, 165, 0, 90]);
    expect(span(c, "c_c")).toEqual([165, 255, 0, 90]);
  });

  it("overlap: the incoming clip and every later clip move earlier; lengths kept; handles untouched", () => {
    const d = handles();
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 20 }, { media: M, mode: "overlap" }));
    expect(span(a, "c_a")).toEqual([0, 60, 30, 90]);
    expect(span(a, "c_b")).toEqual([40, 100, 120, 180]);
    expect(span(a, "c_c")).toEqual([100, 160, 0, 60]);
    expect(byId(a, "c_b").transition_in).toEqual({ kind: "crossfade", frames: 20, made: { head: 0, tail: 0, slide: 20 } });
    // shrinking in overlap mode moves them back later
    const b = roundTrip(a, setTransition(a, "c_b", { kind: "crossfade", frames: 10 }, { media: M, mode: "overlap" }));
    expect(span(b, "c_b")).toEqual([50, 110, 120, 180]);
    expect(span(b, "c_c")).toEqual([110, 170, 0, 60]);
  });

  it("overlap with sync: scenes, markers and other tracks ripple with the clips", () => {
    const d = { ...handles(), scenes: [{ id: "s_1", name: "One", start: 0, end: 60, color: "#5B8DEF", notes: "" }, { id: "s_2", name: "Two", start: 60, end: 120, color: "#5BBE8A", notes: "" }, { id: "s_3", name: "Three", start: 120, end: 180, color: "#E3C65B", notes: "" }], markers: [{ id: "k_1", name: "Beat", frame: 150, color: null }] };
    d.clips = [...d.clips, clip({ id: "c_t", track: "t_v2", start: 130, media: "m_a", in: 0, out: 20 })];
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 20 }, { media: M, mode: "overlap", sync: true }));
    expect(a.scenes.map((s) => [s.start, s.end])).toEqual([
      [0, 40],
      [40, 100],
      [100, 160],
    ]);
    expect(a.markers[0].frame).toBe(130);
    expect(byId(a, "c_t").start).toBe(110);
    // without sync only the track moves
    const b = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 20 }, { media: M, mode: "overlap" }));
    expect(b.scenes.map((s) => [s.start, s.end])).toEqual(d.scenes.map((s) => [s.start, s.end]));
    expect(byId(b, "c_t").start).toBe(130);
  });

  it("extend: nothing moves; centred on the edit from both handles, the other side giving more", () => {
    const d = handles();
    // A→B: B's head 120, A's tail 210: 10 + 10
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "dip_black", frames: 20 }, { media: M, mode: "extend" }));
    expect(span(a, "c_a")).toEqual([0, 70, 30, 100]);
    expect(span(a, "c_b")).toEqual([50, 120, 110, 180]);
    expect(span(a, "c_c")).toEqual([120, 180, 0, 60]);
    // an odd length: the incoming head takes the extra frame
    const odd = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 15 }, { media: M, mode: "extend" }));
    expect([clipEnd(byId(odd, "c_a")), byId(odd, "c_b").start]).toEqual([67, 52]);
    // B→C: C has no head, so B's tail gives all of it
    const b = roundTrip(d, setTransition(d, "c_c", { kind: "crossfade", frames: 20 }, { media: M, mode: "extend" }));
    expect(span(b, "c_b")).toEqual([60, 140, 120, 200]);
    expect(span(b, "c_c")).toEqual([120, 180, 0, 60]);
  });

  it("extend: refuses (null) when the handles don't add up; transitionRoom says what each side has", () => {
    const t = tight();
    expect(setTransition(t, "c_b", { kind: "crossfade", frames: 15 }, { media: M, mode: "extend" })).toBeNull();
    expect(transitionRoom(t, "c_b", { media: M })).toEqual({ prev: "c_a", overlap: 0, max: 89, head: 0, tail: 0 });
    const d = handles();
    expect(transitionRoom(d, "c_c", { media: M })).toEqual({ prev: "c_b", overlap: 0, max: 59, head: 0, tail: 59 });
    expect(transitionRoom(d, "c_b", { media: M })).toEqual({ prev: "c_a", overlap: 0, max: 59, head: 59, tail: 59 });
    expect(transitionRoom(d, "c_a", { media: M })).toBeNull();
    // stills have endless handles
    const s = doc([clip({ id: "c_i", start: 0, media: "m_img", in: 0, out: 60 }), clip({ id: "c_v", start: 60, media: "m_b", in: 0, out: 60 })]);
    const e = roundTrip(s, setTransition(s, "c_v", { kind: "crossfade", frames: 10 }, { media: M, mode: "extend" }));
    expect([clipEnd(byId(e, "c_i")), byId(e, "c_v").start]).toEqual([70, 60]);
  });
});

describe("scenes follow clip starts through ripple edits (item 7)", () => {
  /** four 7 s shots at 30 fps with three 15 f crossfades, scenes from clips (boundaries on the incoming clips' starts) */
  function reel(): CutDoc {
    const d = doc([
      clip({ id: "c_1", start: 0, media: "m_a", in: 0, out: 210 }),
      clip({ id: "c_2", start: 195, media: "m_a", in: 0, out: 210, transition_in: { kind: "crossfade", frames: 15 } }),
      clip({ id: "c_3", start: 390, media: "m_a", in: 0, out: 210, transition_in: { kind: "crossfade", frames: 15 } }),
      clip({ id: "c_4", start: 585, media: "m_a", in: 0, out: 210, transition_in: { kind: "crossfade", frames: 15 } }),
      clip({ id: "c_mus", track: "t_a1", start: 0, media: "m_a", in: 0, out: 300 }),
    ]);
    const s = applyEdit(d, autoScenes(d, { trackId: "t_v1" })!);
    return { ...s, markers: [{ id: "k_1", name: "Beat", frame: 390, color: null }, { id: "k_2", name: "Mid", frame: 500, color: null }] };
  }
  const bounds = (d: CutDoc) => [...d.scenes].sort((a, b) => a.start - b.start).map((s) => [s.start, s.end]);
  const starts = (d: CutDoc) => ["c_1", "c_2", "c_3", "c_4"].map((id) => byId(d, id).start);

  it("scenes_from_clips puts the boundary at a crossfade on the incoming clip's start", () => {
    const d = reel();
    expect(bounds(d)).toEqual([
      [0, 195],
      [195, 390],
      [390, 585],
      [585, 795],
    ]);
  });

  it("ripple trims with sync lock keep every boundary on its clip's start (not the outgoing clip's end)", () => {
    let d = reel();
    for (const id of ["c_1", "c_2", "c_3", "c_4"]) {
      const c = byId(d, id);
      d = roundTrip(d, trimClip(d, id, "end", clipEnd(c) - 30, { media: M, ripple: true, sync: true }));
    }
    expect(starts(d)).toEqual([0, 165, 330, 495]);
    expect(bounds(d)).toEqual([
      [0, 165],
      [165, 330],
      [330, 495],
      [495, 675],
    ]);
    // a marker on a clip start follows it; one elsewhere ripples as before
    expect(d.markers.map((m) => m.frame)).toEqual([330, 440]);
    expect(d.clips.filter((c) => c.track === "t_v1").every((c) => c.id === "c_1" || c.transition_in?.frames === 15)).toBe(true);
  });

  it("ripple head trims, ripple extends and speed changes follow too", () => {
    const d = reel();
    const head = roundTrip(d, trimClip(d, "c_2", "start", 225, { media: M, ripple: true, sync: true }));
    expect(starts(head)).toEqual([0, 195, 360, 555]);
    expect(bounds(head)).toEqual([
      [0, 195],
      [195, 360],
      [360, 555],
      [555, 765],
    ]);
    const shorter = applyEdit(d, trimClip(d, "c_1", "end", 195, { media: M, ripple: true, sync: true })!);
    const longer = roundTrip(shorter, trimClip(shorter, "c_1", "end", 215, { media: M, ripple: true, sync: true }));
    expect(starts(longer)).toEqual([0, 200, 395, 590]);
    expect(bounds(longer)).toEqual([
      [0, 200],
      [200, 395],
      [395, 590],
      [590, 800],
    ]);
    const fast = roundTrip(d, setSpeed(d, ["c_1"], 2, { media: M, sync: true }));
    expect(bounds(fast).map((b) => b[0])).toEqual(starts(fast));
  });

  it("without sync lock scenes stay put (as before)", () => {
    const d = reel();
    const a = roundTrip(d, trimClip(d, "c_1", "end", 180, { media: M, ripple: true, sync: false }));
    expect(bounds(a)).toEqual(bounds(d));
  });
});
