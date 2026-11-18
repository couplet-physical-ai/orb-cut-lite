import { describe, expect, it } from "vitest";
import {
  addClips,
  addMarker,
  addTrack,
  applyEdit,
  applyOps,
  autoScenes,
  clipEnd,
  copyClips,
  createScene,
  deleteRange,
  deleteScenes,
  diffDocs,
  groupChapter,
  History,
  insertEdit,
  invertEdit,
  moveClips,
  moveRange,
  moveSceneEdge,
  moveTrack,
  overwriteEdit,
  pasteClips,
  rebaseEdits,
  removeClips,
  removeMarkers,
  removeTrack,
  reorderChapter,
  reorderScene,
  repairDoc,
  rippleDelete,
  seeded,
  setChapter,
  setClips,
  setIdRandom,
  setMarker,
  setScene,
  setSpeed,
  setTrack,
  setTransition,
  splitClips,
  splitScene,
  srcFrames,
  threeWayMerge,
  trimClip,
  ungroupChapter,
  validateDoc,
  describeChange,
  type CutDoc,
  type Edit,
} from "../../shared/model";
import { clip, doc, lookup, media, threeClips } from "./helpers";

setIdRandom(seeded(42));

const M = lookup([media("m_a", { duration_frames: 300 }), media("m_b", { duration_frames: 90 }), media("m_img", { kind: "image", duration_frames: null, has_audio: false })]);

/** apply, check validity, check that the inverse restores the exact doc */
function roundTrip(d: CutDoc, e: Edit | null): CutDoc {
  expect(e, "edit should not be null").not.toBeNull();
  const after = applyEdit(d, e!);
  const v = validateDoc(after);
  expect(v.errors).toEqual([]);
  const back = applyEdit(after, invertEdit(e!));
  expect(back).toStrictEqual(d);
  return after;
}

const byId = (d: CutDoc, id: string) => d.clips.find((c) => c.id === id)!;
const starts = (d: CutDoc, track = "t_v1") =>
  d.clips
    .filter((c) => c.track === track)
    .sort((a, b) => a.start - b.start)
    .map((c) => [c.start, clipEnd(c)]);

describe("primitive ops", () => {
  it("are immutable and share untouched entities", () => {
    const d = threeClips();
    const e = moveClips(d, ["c_b"], 0, 1)!;
    const a = applyEdit(d, e);
    expect(d.clips.find((c) => c.id === "c_b")!.track).toBe("t_v1");
    expect(a.clips.find((c) => c.id === "c_a")).toBe(d.clips.find((c) => c.id === "c_a"));
    expect(a.tracks).toBe(d.tracks);
  });
  it("preserve unknown keys", () => {
    const d = doc([{ ...clip({ id: "c_a", start: 0 }), zz: { keep: 1 } } as never]);
    const a = roundTrip(d, moveClips(d, ["c_a"], 10));
    expect((a.clips[0] as unknown as { zz: unknown }).zz).toEqual({ keep: 1 });
  });
  it("set ops record and restore absent keys exactly", () => {
    const d = doc([clip({ id: "c_a", start: 0 })]);
    const a = roundTrip(d, setClips(d, ["c_a"], { name: "New" }));
    expect(a.clips[0].name).toBe("New");
  });
});

describe("clip edits", () => {
  it("move: overwrite what is under the clip", () => {
    const d = threeClips();
    const a = roundTrip(d, moveClips(d, ["c_c"], -45));
    // C [15,45) overwrites A's tail and B's head
    expect(starts(a)).toEqual([
      [0, 15],
      [15, 45],
      [45, 60],
    ]);
    expect(byId(a, "c_b").in).toBe(45);
  });
  it("move: splits a clip it lands inside", () => {
    const d = doc([clip({ id: "c_long", start: 0, out: 100 }), clip({ id: "c_s", start: 200, out: 10, track: "t_v2" })]);
    const a = roundTrip(d, moveClips(d, ["c_s"], -160, -1));
    expect(starts(a)).toEqual([
      [0, 40],
      [40, 50],
      [50, 100],
    ]);
    const right = a.clips.find((c) => c.start === 50)!;
    expect(right.in).toBe(50);
  });
  it("move across tracks keeps classes and clamps at the edges", () => {
    const d = doc([clip({ id: "c_a", start: 0 }), clip({ id: "c_au", start: 0, track: "t_a1" })]);
    const a = roundTrip(d, moveClips(d, ["c_a"], 0, 5));
    expect(byId(a, "c_a").track).toBe("t_o1"); // clamped to the top visual track
    expect(moveClips(d, ["c_au"], 0, -1)).toBeNull(); // audio has nowhere else to go
    expect(moveClips(d, ["c_a"], -10)).toBeNull(); // already at 0
  });
  it("magnetic move reorders clips and closes the gap", () => {
    const d = threeClips();
    const a = roundTrip(d, moveClips(d, ["c_a"], 40, 0, { magnetic: true }));
    // A dropped after B (40 in the closed timeline is inside C [30,60) → nearer edge: 30)
    const order = a.clips.filter((c) => c.track === "t_v1").sort((x, y) => x.start - y.start).map((c) => c.name);
    expect(order).toEqual(["B", "A", "C"]);
    expect(starts(a)).toEqual([
      [0, 30],
      [30, 60],
      [60, 90],
    ]);
  });
  it("refuses to touch locked tracks", () => {
    const d = { ...threeClips(), tracks: threeClips().tracks.map((t) => (t.id === "t_v1" ? { ...t, locked: true } : t)) };
    expect(moveClips(d, ["c_a"], 10)).toBeNull();
    expect(trimClip(d, "c_a", "end", 10)).toBeNull();
    expect(splitClips(d, 15)).toBeNull();
    expect(rippleDelete(d, ["c_a"])).toBeNull();
    const d2 = doc([clip({ id: "c_x", start: 0, track: "t_v2" })], { tracks: d.tracks });
    expect(moveClips(d2, ["c_x"], 0, -1)).toBeNull();
  });
  it("lift leaves a gap, ripple delete closes it", () => {
    const d = threeClips();
    const lifted = roundTrip(d, removeClips(d, ["c_b"]));
    expect(starts(lifted)).toEqual([
      [0, 30],
      [60, 90],
    ]);
    const rippled = roundTrip(d, rippleDelete(d, ["c_b"]));
    expect(starts(rippled)).toEqual([
      [0, 30],
      [30, 60],
    ]);
  });
  it("ripple delete with sync lock shifts other tracks, scenes and markers when it can", () => {
    const d = doc([...threeClips().clips, clip({ id: "c_t", start: 70, out: 10, track: "t_o1", media: null, generator: { kind: "title", text: "T" } }), clip({ id: "c_x", start: 20, out: 20, track: "t_v2" })], {
      scenes: [
        { id: "s_1", name: "one", start: 0, end: 30, color: "#fff" },
        { id: "s_2", name: "two", start: 30, end: 60, color: "#fff" },
        { id: "s_3", name: "three", start: 60, end: 90, color: "#fff" },
      ],
      chapters: [{ id: "ch_1", name: "c", scenes: ["s_2", "s_3"], color: "#f00" }],
      markers: [{ id: "k_1", frame: 75, name: "m" }],
    });
    const a = roundTrip(d, rippleDelete(d, ["c_b"]));
    expect(byId(a, "c_t").start).toBe(40); // Titles shifted
    expect(byId(a, "c_x").start).toBe(20); // V2 straddles the cut [20,40): stays
    expect(a.markers[0].frame).toBe(45);
    expect(a.scenes.map((s) => s.id)).toEqual(["s_1", "s_3"]); // s_2 fully removed
    expect(a.scenes[1]).toMatchObject({ start: 30, end: 60 });
    expect(a.chapters[0].scenes).toEqual(["s_3"]);
    const noSync = roundTrip(d, rippleDelete(d, ["c_b"], { sync: false }));
    expect(byId(noSync, "c_t").start).toBe(70);
    expect(noSync.scenes.length).toBe(3);
  });
  it("ripple delete of clips on two tracks closes the common gap once", () => {
    const d = doc([clip({ id: "c_v", start: 0 }), clip({ id: "c_v2", start: 30 }), clip({ id: "c_a", start: 0, track: "t_a1" }), clip({ id: "c_a2", start: 30, track: "t_a1" })]);
    const a = roundTrip(d, rippleDelete(d, ["c_v", "c_a"]));
    expect(byId(a, "c_v2").start).toBe(0);
    expect(byId(a, "c_a2").start).toBe(0);
  });

  it("trim end: clamps to the next clip and the media length; ripple pushes", () => {
    const d = threeClips();
    expect(trimClip(d, "c_a", "end", 40)).toBeNull(); // already touching B
    const short = roundTrip(d, trimClip(d, "c_a", "end", 20));
    expect(starts(short)[0]).toEqual([0, 20]);
    const rip = roundTrip(d, trimClip(d, "c_a", "end", 40, { ripple: true, media: M }));
    expect(starts(rip)).toEqual([
      [0, 40],
      [40, 70],
      [70, 100],
    ]);
    // media m_b is 90 frames: can't extend past its end
    const d2 = doc([clip({ id: "c_1", start: 0, media: "m_b", in: 60, out: 80 })]);
    const e = trimClip(d2, "c_1", "end", 500, { media: M })!;
    expect(applyEdit(d2, e).clips[0].out).toBe(90);
  });
  it("trim start: clamps to in=0 and the previous clip", () => {
    const d = doc([clip({ id: "c_1", start: 50, in: 10, out: 40 })]);
    const a = roundTrip(d, trimClip(d, "c_1", "start", 0, { media: M }));
    expect(a.clips[0]).toMatchObject({ start: 40, in: 0, out: 40 });
    const b = roundTrip(d, trimClip(d, "c_1", "start", 60, { media: M }));
    expect(b.clips[0]).toMatchObject({ start: 60, in: 20 });
    const t = threeClips();
    expect(trimClip(t, "c_b", "start", 10, { media: M })).toBeNull();
  });
  it("ripple trim start keeps the clip in place and moves the rest", () => {
    const d = threeClips();
    const a = roundTrip(d, trimClip(d, "c_b", "start", 40, { ripple: true, media: M }));
    expect(byId(a, "c_b")).toMatchObject({ start: 30, in: 40, out: 60 });
    expect(byId(a, "c_c").start).toBe(50);
  });
  it("stills and generators extend freely", () => {
    const d = doc([clip({ id: "c_t", start: 30, media: null, in: 0, out: 30, track: "t_o1", generator: { kind: "title", text: "Hi" } })]);
    const a = roundTrip(d, trimClip(d, "c_t", "start", 0));
    expect(a.clips[0]).toMatchObject({ start: 0, in: 0, out: 60 });
    const b = roundTrip(d, trimClip(d, "c_t", "end", 500));
    expect(clipEnd(b.clips[0])).toBe(500);
  });

  it("split: at a frame, only strictly inside, fades go to the outer parts", () => {
    const d = doc([clip({ id: "c_1", start: 0, out: 60, fade_in: 10, fade_out: 10, name: "X" })]);
    const a = roundTrip(d, splitClips(d, 20));
    expect(starts(a)).toEqual([
      [0, 20],
      [20, 60],
    ]);
    const [l, r] = a.clips;
    expect(l).toMatchObject({ id: "c_1", out: 20, fade_in: 10, fade_out: 0 });
    expect(r).toMatchObject({ in: 20, out: 60, fade_in: 0, fade_out: 10, name: "X" });
    expect(splitClips(d, 0)).toBeNull();
    expect(splitClips(d, 60)).toBeNull();
  });
  it("split at speed keeps the source contiguous and never overlaps", () => {
    for (const speed of [0.25, 0.5, 0.75, 1.5, 2, 3, 4]) {
      const d = doc([clip({ id: "c_1", start: 0, out: 120, speed }), clip({ id: "c_n", start: Math.round(120 / speed) })]);
      for (const f of [1, 7, 13, Math.round(60 / speed)]) {
        const e = splitClips(d, f, { ids: ["c_1"] });
        if (!e) continue;
        const a = roundTrip(d, e);
        const parts = a.clips.filter((c) => c.id !== "c_n").sort((x, y) => x.start - y.start);
        expect(parts[0].out).toBe(parts[1].in);
        expect(clipEnd(parts[1])).toBeLessThanOrEqual(Math.round(120 / speed));
      }
    }
  });
  it("split selected only, and never inside a transition window", () => {
    const d = doc([clip({ id: "c_a", start: 0, out: 60 }), clip({ id: "c_b", start: 50, in: 50, out: 100, transition_in: { kind: "crossfade", frames: 10 } }), clip({ id: "c_v", start: 0, out: 100, track: "t_v2" })]);
    expect(splitClips(d, 55, { trackIds: ["t_v1"] })).toBeNull();
    const a = roundTrip(d, splitClips(d, 20, { ids: ["c_v"] }));
    expect(a.clips.length).toBe(4);
    roundTrip(d, splitClips(d, 70));
  });

  it("insert edit pushes later clips (splitting the one under the playhead)", () => {
    const d = threeClips();
    const a = roundTrip(d, insertEdit(d, { track: "t_v1", start: 45, media: "m_b", in: 0, out: 10 }));
    expect(starts(a)).toEqual([
      [0, 30],
      [30, 45],
      [45, 55],
      [55, 70],
      [70, 100],
    ]);
  });
  it("overwrite edit replaces the range", () => {
    const d = threeClips();
    const a = roundTrip(d, overwriteEdit(d, { track: "t_v1", start: 25, media: "m_b", in: 0, out: 10 }));
    expect(starts(a)).toEqual([
      [0, 25],
      [25, 35],
      [35, 60],
      [60, 90],
    ]);
  });
  it("add clips onto an empty track", () => {
    const d = doc();
    const a = roundTrip(d, addClips(d, [{ track: "t_v1", start: 0, media: "m_a", in: 0, out: 90 }]));
    expect(a.clips.length).toBe(1);
  });

  it("speed: retime with ripple, or fit into the space", () => {
    const d = threeClips();
    const a = roundTrip(d, setSpeed(d, ["c_a"], 0.5));
    expect(starts(a)).toEqual([
      [0, 60],
      [60, 90],
      [90, 120],
    ]);
    const b = roundTrip(d, setSpeed(d, ["c_a"], 0.5, { ripple: false }));
    expect(starts(b)[0]).toEqual([0, 30]);
    expect(byId(b, "c_a").out).toBe(15);
    const c = roundTrip(d, setSpeed(d, ["c_b"], 2));
    expect(starts(c)).toEqual([
      [0, 30],
      [30, 45],
      [45, 75],
    ]);
  });
  it("volume, opacity, fades are clamped", () => {
    const d = threeClips();
    const a = roundTrip(d, setClips(d, ["c_a"], { volume: 20, opacity: -1, fade_in: 100, fade_out: 5 }));
    expect(byId(a, "c_a")).toMatchObject({ volume: 16, opacity: 0, fade_in: 30, fade_out: 5 });
  });

  it("transition: from the incoming head handle first", () => {
    const d = threeClips(); // B has in=30: 30 frames of head handle
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 10 }, { media: M }));
    expect(byId(a, "c_b")).toMatchObject({ start: 20, in: 20, transition_in: { kind: "crossfade", frames: 10 } });
    expect(byId(a, "c_a").out).toBe(30);
    // remove restores the head
    const r = roundTrip(a, setTransition(a, "c_b", null, { media: M }));
    expect(byId(r, "c_b")).toMatchObject({ start: 30, in: 30, transition_in: null });
  });
  it("transition: then the outgoing tail handle, then pulls the clip earlier", () => {
    const d = doc([clip({ id: "c_a", start: 0, media: "m_b", in: 60, out: 80 }), clip({ id: "c_b", start: 20, media: "m_b", in: 0, out: 40 })]);
    // B has no head handle; A has 10 frames of tail (m_b is 90 long)
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "dip_black", frames: 15 }, { media: M }));
    const A = byId(a, "c_a");
    const B = byId(a, "c_b");
    expect(A.out).toBe(90);
    expect(clipEnd(A) - B.start).toBe(15);
    expect(B.transition_in).toEqual({ kind: "dip_black", frames: 15, made: { head: 0, tail: 10, slide: 5 } });
  });
  it("transition: needs an adjacent previous clip", () => {
    const d = doc([clip({ id: "c_a", start: 0 }), clip({ id: "c_b", start: 40 })]);
    expect(setTransition(d, "c_b", { kind: "crossfade", frames: 10 })).toBeNull();
    expect(setTransition(d, "c_a", { kind: "crossfade", frames: 10 })).toBeNull();
  });
  it("moving or deleting one clip of a transition pair drops the transition", () => {
    const d0 = threeClips();
    const d = applyEdit(d0, setTransition(d0, "c_b", { kind: "crossfade", frames: 10 }, { media: M })!);
    const moved = roundTrip(d, moveClips(d, ["c_a"], 0, 1));
    expect(byId(moved, "c_b").transition_in).toBeNull();
    const del = roundTrip(d, removeClips(d, ["c_a"]));
    expect(byId(del, "c_b").transition_in).toBeNull();
    const rip = roundTrip(d, rippleDelete(d, ["c_a"]));
    expect(byId(rip, "c_b").start).toBe(0);
    const both = roundTrip(d, moveClips(d, ["c_a", "c_b"], 100));
    expect(byId(both, "c_b").transition_in).not.toBeNull();
  });

  it("copy/paste with new ids, onto another track", () => {
    const d = threeClips();
    const data = copyClips(d, ["c_a", "c_b"])!;
    const a = roundTrip(d, pasteClips(d, data, 200, { track: "t_v2" }));
    const pasted = a.clips.filter((c) => c.track === "t_v2");
    expect(pasted.map((c) => c.start)).toEqual([200, 230]);
    expect(pasted.every((c) => !["c_a", "c_b"].includes(c.id))).toBe(true);
  });

  it("delete range (lift / extract)", () => {
    const d = threeClips();
    const lift = roundTrip(d, deleteRange(d, 20, 70));
    expect(starts(lift)).toEqual([
      [0, 20],
      [70, 90],
    ]);
    const ext = roundTrip(d, deleteRange(d, 20, 70, { ripple: true }));
    expect(starts(ext)).toEqual([
      [0, 20],
      [20, 40],
    ]);
  });
});

describe("tracks", () => {
  it("add puts video above video, overlay above visual, audio last", () => {
    const d = doc();
    const v = roundTrip(d, addTrack(d, "video"));
    expect(v.tracks.map((t) => t.name)).toEqual(["V1", "V2", "V3", "Titles", "A1"]);
    const o = roundTrip(d, addTrack(d, "overlay"));
    expect(o.tracks.map((t) => t.kind)).toEqual(["video", "video", "overlay", "overlay", "audio"]);
    const a = roundTrip(d, addTrack(d, "audio"));
    expect(a.tracks[a.tracks.length - 1].name).toBe("A2");
  });
  it("remove takes its clips; reorder, mute, lock, hide, rename", () => {
    const d = threeClips();
    const r = roundTrip(d, removeTrack(d, "t_v1"));
    expect(r.clips.length).toBe(0);
    const m = roundTrip(d, moveTrack(d, "t_a1", 0));
    expect(m.tracks[0].id).toBe("t_a1");
    roundTrip(d, setTrack(d, "t_v1", { muted: true }));
    roundTrip(d, setTrack(d, "t_v1", { locked: true }));
    roundTrip(d, setTrack(d, "t_v1", { hidden: true }));
    const n = roundTrip(d, setTrack(d, "t_v1", { name: "  Story  " }));
    expect(n.tracks[0].name).toBe("Story");
    expect(setTrack(d, "t_v1", { muted: false })).toBeNull();
  });
});

describe("scenes and chapters", () => {
  const base = () =>
    doc(threeClips().clips, {
      scenes: [
        { id: "s_1", name: "One", start: 0, end: 30, color: "#111111" },
        { id: "s_2", name: "Two", start: 30, end: 60, color: "#222222" },
        { id: "s_3", name: "Three", start: 60, end: 90, color: "#333333" },
      ],
      chapters: [{ id: "ch_1", name: "Act 1", scenes: ["s_1", "s_2", "s_3"], color: "#ff7212" }],
    });

  it("create from a range trims, splits or replaces what is there", () => {
    const d = doc();
    const a = roundTrip(d, createScene(d, 10, 40, { name: "Arrival" }));
    expect(a.scenes[0]).toMatchObject({ name: "Arrival", start: 10, end: 40 });
    const b = roundTrip(a, createScene(a, 20, 30, { name: "Inner" }));
    expect(b.scenes.map((s) => [s.name, s.start, s.end])).toEqual([
      ["Arrival", 10, 20],
      ["Inner", 20, 30],
      ["Arrival 2", 30, 40],
    ]);
    const c = roundTrip(base(), createScene(base(), 20, 70, { name: "Big" }));
    expect(c.scenes.map((s) => [s.name, s.start, s.end])).toEqual([
      ["One", 0, 20],
      ["Big", 20, 70],
      ["Three", 70, 90],
    ]);
    // the chapter lost "Two" and is split around the new chapterless scene
    expect(c.chapters.map((ch) => ch.scenes)).toEqual([["s_1"], ["s_3"]]);
  });
  it("a scene created inside a chaptered scene joins that chapter", () => {
    const d = base();
    const a = roundTrip(d, createScene(d, 35, 50, { name: "Mid" }));
    expect(a.chapters.length).toBe(1);
    expect(a.chapters[0].scenes.length).toBe(5);
  });
  it("split, rename, recolor, delete", () => {
    const d = base();
    const s = roundTrip(d, splitScene(d, "s_2", 45));
    expect(s.scenes.map((x) => [x.start, x.end])).toEqual([
      [0, 30],
      [30, 45],
      [45, 60],
      [60, 90],
    ]);
    expect(s.chapters[0].scenes.length).toBe(4);
    expect(splitScene(d, "s_2", 30)).toBeNull();
    const r = roundTrip(d, setScene(d, "s_1", { name: "Arrival" }));
    expect(r.scenes[0].name).toBe("Arrival");
    roundTrip(d, setScene(d, "s_1", { color: "#abcdef" }));
    const del = roundTrip(d, deleteScenes(d, ["s_2"]));
    expect(del.chapters[0].scenes).toEqual(["s_1", "s_3"]); // still consecutive: s_2 is gone
  });
  it("scene edges roll with an adjacent neighbour, or stop at a gap", () => {
    const d = base();
    const a = roundTrip(d, moveSceneEdge(d, "s_2", "start", 20));
    expect(a.scenes.map((s) => [s.start, s.end])).toEqual([
      [0, 20],
      [20, 60],
      [60, 90],
    ]);
    expect(moveSceneEdge(d, "s_2", "start", 20, { roll: false })).toBeNull(); // s_1 ends at 30
    expect(moveSceneEdge(d, "s_1", "start", -50)).toBeNull();
    const gap = applyEdit(d, deleteScenes(d, ["s_1"])!);
    const g = roundTrip(gap, moveSceneEdge(gap, "s_2", "start", 5, { roll: false }));
    expect(g.scenes[0].start).toBe(5);
    expect(moveSceneEdge(d, "s_2", "end", 500)?.ops.length).toBeGreaterThan(0);
    const e = applyEdit(d, moveSceneEdge(d, "s_2", "end", 500)!);
    expect(e.scenes[1].end).toBe(89);
  });
  it("auto scenes from clips", () => {
    const d = threeClips();
    const a = roundTrip(d, autoScenes(d));
    expect(a.scenes.map((s) => [s.name, s.start, s.end])).toEqual([
      ["A", 0, 30],
      ["B", 30, 60],
      ["C", 60, 90],
    ]);
    // only uncovered time gets scenes unless replace
    const b = roundTrip(base(), autoScenes(base(), { replace: true }));
    expect(b.chapters.length).toBe(0);
    expect(b.scenes.length).toBe(3);
    expect(autoScenes(base())).toBeNull();
  });
  it("group into a chapter takes the run between the first and last scene", () => {
    const d = { ...base(), chapters: [] };
    const a = roundTrip(d, groupChapter(d, ["s_1", "s_3"], { name: "All" }));
    expect(a.chapters[0]).toMatchObject({ name: "All", scenes: ["s_1", "s_2", "s_3"] });
    // regrouping the middle scene splits the old chapter
    const b = roundTrip(base(), groupChapter(base(), ["s_2"], { name: "Mid" }));
    expect(b.chapters.map((c) => [c.name, c.scenes])).toEqual([
      ["Act 1", ["s_1"]],
      ["Mid", ["s_2"]],
      ["Act 1 (2)", ["s_3"]],
    ]);
    const u = roundTrip(base(), ungroupChapter(base(), ["ch_1"]));
    expect(u.chapters.length).toBe(0);
    const r = roundTrip(base(), setChapter(base(), "ch_1", { name: "Opening" }));
    expect(r.chapters[0].name).toBe("Opening");
  });
  it("reorder a scene moves its content (a rotation of the timeline)", () => {
    const d = { ...base(), chapters: [] };
    const a = roundTrip(d, reorderScene(d, "s_3", "s_1"));
    expect(a.scenes.map((s) => [s.name, s.start, s.end])).toEqual([
      ["Three", 0, 30],
      ["One", 30, 60],
      ["Two", 60, 90],
    ]);
    const c = a.clips.filter((x) => x.track === "t_v1").sort((x, y) => x.start - y.start).map((x) => x.name);
    expect(c).toEqual(["C", "A", "B"]);
  });
  it("reorder chapters", () => {
    const d = doc(threeClips().clips, {
      scenes: base().scenes,
      chapters: [
        { id: "ch_1", name: "One", scenes: ["s_1"], color: "#f00" },
        { id: "ch_2", name: "Two+Three", scenes: ["s_2", "s_3"], color: "#0f0" },
      ],
    });
    const a = roundTrip(d, reorderChapter(d, "ch_2", "ch_1"));
    expect(a.chapters.map((c) => c.name)).toEqual(["Two+Three", "One"]);
    expect(a.scenes.map((s) => s.name)).toEqual(["Two", "Three", "One"]);
    const b = roundTrip(d, reorderChapter(d, "ch_1", null));
    expect(b.chapters.map((c) => c.name)).toEqual(["Two+Three", "One"]);
  });
  it("moveRange splits clips at the boundaries", () => {
    const d = doc([clip({ id: "c_1", start: 0, out: 100 })]);
    const a = roundTrip(d, moveRange(d, 20, 40, 80));
    expect(starts(a)).toEqual([
      [0, 20],
      [20, 60],
      [60, 80],
      [80, 100],
    ]);
    const mid = a.clips.find((c) => c.start === 60)!;
    expect(mid.in).toBe(20);
    expect(moveRange(d, 20, 40, 30)).toBeNull();
  });
});

describe("markers", () => {
  it("add, move, rename, delete", () => {
    const d = doc();
    const a = roundTrip(d, addMarker(d, 12.4, { name: "beat" }));
    expect(a.markers[0]).toMatchObject({ frame: 12, name: "beat" });
    const id = a.markers[0].id;
    roundTrip(a, setMarker(a, id, { frame: 50 }));
    roundTrip(a, setMarker(a, id, { name: "drop" }));
    roundTrip(a, removeMarkers(a, [id]));
  });
});

// ---------------------------------------------------------------- property-style

function randomDoc(rnd: () => number): CutDoc {
  const clips = [];
  let t = 0;
  for (let i = 0; i < 6; i++) {
    t += Math.floor(rnd() * 10);
    const len = 10 + Math.floor(rnd() * 40);
    clips.push(clip({ id: `c_${i}`, start: t, in: Math.floor(rnd() * 20), out: 0, name: `n${i}`, media: rnd() < 0.5 ? "m_a" : "m_b" }));
    clips[i].out = clips[i].in + len;
    t += len;
  }
  clips.push(clip({ id: "c_v2", start: 15, out: 50, track: "t_v2" }));
  clips.push(clip({ id: "c_au", start: 5, out: 80, track: "t_a1" }));
  clips.push(clip({ id: "c_ti", start: 40, out: 30, track: "t_o1", media: null, generator: { kind: "title", text: "Hello" } }));
  return doc(clips, {
    scenes: [
      { id: "s_a", name: "A", start: 0, end: 40, color: "#fff" },
      { id: "s_b", name: "B", start: 40, end: 90, color: "#fff" },
      { id: "s_c", name: "C", start: 100, end: 160, color: "#fff" },
    ],
    chapters: [{ id: "ch_a", name: "Ch", scenes: ["s_a", "s_b"], color: "#f00" }],
    markers: [{ id: "k_a", frame: 70, name: "m" }],
  });
}

function randomEdit(d: CutDoc, rnd: () => number): Edit | null {
  const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)];
  const ids = d.clips.map((c) => c.id);
  const anyClip = () => (ids.length ? pick(ids) : "none");
  const f = () => Math.floor(rnd() * 220);
  const scene = () => (d.scenes.length ? pick(d.scenes).id : "none");
  const opts = { media: M, sync: rnd() < 0.6 };
  const kinds: (() => Edit | null)[] = [
    () => moveClips(d, [anyClip()], Math.floor(rnd() * 60 - 30), Math.floor(rnd() * 3 - 1), { ...opts, magnetic: rnd() < 0.3 }),
    () => moveClips(d, [anyClip(), anyClip()], Math.floor(rnd() * 40 - 20)),
    () => trimClip(d, anyClip(), rnd() < 0.5 ? "start" : "end", f(), { ...opts, ripple: rnd() < 0.4 }),
    () => splitClips(d, f()),
    () => rippleDelete(d, [anyClip()], opts),
    () => removeClips(d, [anyClip()]),
    () => insertEdit(d, { track: pick(["t_v1", "t_v2", "t_a1"]), start: f(), media: "m_b", in: 0, out: 5 + Math.floor(rnd() * 30) }, opts),
    () => overwriteEdit(d, { track: pick(["t_v1", "t_v2"]), start: f(), media: "m_a", in: 0, out: 5 + Math.floor(rnd() * 30) }, opts),
    () => setSpeed(d, [anyClip()], pick([0.25, 0.5, 1.5, 2, 4]), { ...opts, ripple: rnd() < 0.5 }),
    () => setTransition(d, anyClip(), rnd() < 0.8 ? { kind: pick(["crossfade", "dip_black"] as const), frames: 3 + Math.floor(rnd() * 12) } : null, opts),
    () => setClips(d, [anyClip()], { volume: rnd(), fade_in: Math.floor(rnd() * 10) }),
    () => createScene(d, f(), f() + 1 + Math.floor(rnd() * 40)),
    () => splitScene(d, scene(), f()),
    () => moveSceneEdge(d, scene(), rnd() < 0.5 ? "start" : "end", f(), { roll: rnd() < 0.5 }),
    () => deleteScenes(d, [scene()]),
    () => groupChapter(d, [scene(), scene()]),
    () => (d.chapters.length ? ungroupChapter(d, [pick(d.chapters).id]) : null),
    () => (d.scenes.length > 1 ? reorderScene(d, scene(), rnd() < 0.3 ? null : scene()) : null),
    () => (d.chapters.length > 1 ? reorderChapter(d, pick(d.chapters).id, rnd() < 0.5 ? null : pick(d.chapters).id) : null),
    () => autoScenes(d, { replace: rnd() < 0.3 }),
    () => addTrack(d, pick(["video", "overlay", "audio"] as const)),
    () => setTrack(d, pick(d.tracks).id, { muted: rnd() < 0.5, hidden: rnd() < 0.2 }),
    () => moveTrack(d, pick(d.tracks).id, Math.floor(rnd() * d.tracks.length)),
    () => addMarker(d, f()),
    () => deleteRange(d, f(), f() + 20, { ripple: rnd() < 0.5 }),
    () => (ids.length ? pasteClips(d, copyClips(d, [anyClip()])!, f()) : null),
  ];
  return pick(kinds)();
}

describe("random op sequences (property-style)", () => {
  it("every edit keeps the doc valid; undoing everything returns the identical doc", () => {
    for (let seed = 1; seed <= Number(process.env.CUT_SEEDS ?? 60); seed++) {
      const rnd = seeded(seed);
      const d0 = randomDoc(rnd);
      expect(validateDoc(d0).errors).toEqual([]);
      const h = new History(1000, 0);
      let d = d0;
      const docs: CutDoc[] = [d0];
      for (let i = 0; i < 40; i++) {
        const e = randomEdit(d, rnd);
        if (!e) continue;
        const next = applyEdit(d, e);
        const v = validateDoc(next);
        if (!v.ok) {
          if (process.env.CUT_DEBUG) console.log(JSON.stringify({ before: d.clips.filter((c) => c.track === (process.env.CUT_TRACK ?? "t_v2")).map((c) => ({ id: c.id, s: c.start, i: c.in, o: c.out, sp: c.speed, tr: c.transition_in?.frames })), e }, null, 1));
          throw new Error(`seed ${seed} step ${i} ${e.kind}: ${v.errors.map((x) => x.message).join("; ")}`);
        }
        // transitions declare exactly their overlap
        for (const c of next.clips) {
          if (!c.transition_in) continue;
          const prev = next.clips.filter((o) => o.track === c.track && o.id !== c.id && o.start < c.start && clipEnd(o) > c.start);
          expect(prev.length, `seed ${seed} step ${i} ${e.kind}`).toBe(1);
          expect(clipEnd(prev[0]) - c.start, `seed ${seed} step ${i} ${e.kind}`).toBe(c.transition_in.frames);
        }
        // each edit's inverse is exact
        expect(applyEdit(next, invertEdit(e))).toStrictEqual(d);
        h.push(e, i * 10_000);
        d = next;
        docs.push(d);
      }
      // undo all → the original, redo all → the last
      let u = d;
      while (h.canUndo) u = h.undo(u)!.doc;
      expect(u).toStrictEqual(d0);
      let r = u;
      while (h.canRedo) r = h.redo(r)!.doc;
      expect(r).toStrictEqual(d);
    }
  }, 300_000);
});

describe("history", () => {
  it("coalesces consecutive edits with the same key", () => {
    const d = threeClips();
    const h = new History(100, 1000);
    let cur = d;
    for (let i = 0; i < 5; i++) {
      const e = moveClips(cur, ["c_c"], 1, 0, { coalesce: "nudge" })!;
      h.push(e, 1000 + i * 100);
      cur = applyEdit(cur, e);
    }
    expect(h.undoStack.length).toBe(1);
    expect(byId(cur, "c_c").start).toBe(65);
    const back = h.undo(cur)!.doc;
    expect(back).toStrictEqual(d);
    expect(h.redoLabel).toBe("Move 1 clip");
  });
});

describe("rebase and merge (409)", () => {
  it("replays local ops on a remote doc, LWW per field", () => {
    const base = threeClips();
    const local = applyEdit(base, moveClips(base, ["c_a"], 0, 1)!); // A → V2
    const remote = applyEdit(base, setClips(base, ["c_a"], { name: "Remote name" })!);
    const m = threeWayMerge(base, local, remote);
    expect(m.ok).toBe(true);
    const A = byId(m.doc, "c_a");
    expect(A.track).toBe("t_v2"); // local move kept
    expect(A.name).toBe("Remote name"); // remote rename kept
  });
  it("same field: the local (later) write wins", () => {
    const base = threeClips();
    const local = applyEdit(base, setClips(base, ["c_a"], { name: "Mine" })!);
    const remote = applyEdit(base, setClips(base, ["c_a"], { name: "Theirs" })!);
    expect(byId(threeWayMerge(base, local, remote).doc, "c_a").name).toBe("Mine");
  });
  it("entities deleted remotely stay deleted; added on both sides are kept", () => {
    const base = threeClips();
    const local = applyEdit(base, setClips(base, ["c_c"], { volume: 0.5 })!);
    const local2 = applyEdit(local, addMarker(local, 5, { name: "mine" })!);
    const remote = applyEdit(base, removeClips(base, ["c_c"])!);
    const remote2 = applyEdit(remote, addMarker(remote, 9, { name: "theirs" })!);
    const m = threeWayMerge(base, local2, remote2);
    expect(m.doc.clips.find((c) => c.id === "c_c")).toBeUndefined();
    expect(m.doc.markers.map((k) => k.name).sort()).toEqual(["mine", "theirs"]);
    expect(m.skipped.length).toBe(1);
    expect(m.ok).toBe(true);
  });
  it("conflicting placements are repaired into a legal doc", () => {
    const base = doc([clip({ id: "c_a", start: 0 }), clip({ id: "c_b", start: 100 })]);
    const local = applyEdit(base, moveClips(base, ["c_a"], 90)!); // A → [90,120) — overwrites B's head locally
    const remote = applyEdit(base, moveClips(base, ["c_b"], -95)!); // B → [5,35)
    const m = threeWayMerge(base, local, remote);
    expect(m.ok).toBe(true);
    expect(validateDoc(m.doc).errors).toEqual([]);
  });
  it("rebaseEdits uses the op log", () => {
    const base = threeClips();
    const e1 = moveClips(base, ["c_a"], 0, 1)!;
    const s1 = applyEdit(base, e1);
    const e2 = trimClip(s1, "c_b", "end", 50, { media: M })!;
    const remote = applyEdit(base, addTrack(base, "video", { id: "t_new" })!);
    const m = rebaseEdits(remote, [e1, e2]);
    expect(m.ok).toBe(true);
    expect(m.doc.tracks.some((t) => t.id === "t_new")).toBe(true);
    expect(byId(m.doc, "c_a").track).toBe("t_v2");
    expect(clipEnd(byId(m.doc, "c_b"))).toBe(50);
  });
  it("random concurrent edits always merge into a valid doc", () => {
    for (let seed = 100; seed < 100 + Number(process.env.CUT_SEEDS ?? 60); seed++) {
      const rnd = seeded(seed);
      const base = randomDoc(rnd);
      let local = base;
      let remote = base;
      for (let i = 0; i < 6; i++) {
        const el = randomEdit(local, rnd);
        if (el) local = applyEdit(local, el);
        const er = randomEdit(remote, rnd);
        if (er) remote = applyEdit(remote, er);
      }
      const m = threeWayMerge(base, local, remote);
      if (!m.ok) throw new Error(`seed ${seed}: ${validateDoc(m.doc).errors.map((x) => x.message).join("; ")}`);
    }
  }, 300_000);
  it("diffDocs reproduces the target exactly", () => {
    for (let seed = 200; seed < 230; seed++) {
      const rnd = seeded(seed);
      const a = randomDoc(rnd);
      let b = a;
      for (let i = 0; i < 8; i++) {
        const e = randomEdit(b, rnd);
        if (e) b = applyEdit(b, e);
      }
      const ops = diffDocs(a, b);
      const out = applyOps(a, ops);
      expect(out.tracks).toStrictEqual(b.tracks);
      const sortById = <T extends { id: string }>(l: T[]) => [...l].sort((x, y) => x.id.localeCompare(y.id));
      expect(sortById(out.clips)).toStrictEqual(sortById(b.clips));
      expect(sortById(out.scenes)).toStrictEqual(sortById(b.scenes));
      expect(sortById(out.chapters)).toStrictEqual(sortById(b.chapters));
    }
  });
  it("describes remote changes for a toast", () => {
    const base = threeClips();
    const moved = applyEdit(base, moveClips(base, ["c_a", "c_b", "c_c"], 100)!);
    expect(describeChange(base, moved)).toBe("moved 3 clips");
    const trimmed = applyEdit(base, trimClip(base, "c_a", "end", 10)!);
    expect(describeChange(base, trimmed)).toBe("trimmed a clip");
    const added = applyEdit(base, addMarker(base, 3)!);
    expect(describeChange(base, added)).toBe("added a marker");
  });
  it("repairDoc is a no-op on legal docs", () => {
    expect(repairDoc(threeClips())).toBeNull();
  });
});

describe("srcFrames", () => {
  it("never makes a clip longer than asked", () => {
    for (const s of [0.25, 0.3, 0.5, 0.7, 1, 1.3, 2, 4]) for (let dur = 1; dur < 50; dur++) {
      const n = srcFrames(dur, s);
      if (dur >= Math.round(1 / s)) expect(Math.round(n / s)).toBeLessThanOrEqual(dur);
      expect(n).toBeGreaterThanOrEqual(1);
    }
  });
});
