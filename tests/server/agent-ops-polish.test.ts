/**
 * v0.2.0 polish of the edit ops (POLISH.md items 1-10), on cli3's reel: four 7 s shots, three
 * 0.5 s crossfades, music, titles. remove_transition gives back how it was made (1); every length
 * change is said outright (2); the same seed makes the same ids (3, the dry-run/write half is in
 * tests/server/polish-live.test.ts); the batch summary is told from the final changes (4);
 * set_clip media keeps the clip's name (5); agreeing field pairs are accepted (6); the stacking
 * wording (7); scenes_from_clips boundary (8); overlays over a different shot after a ripple (9);
 * caption box note and placed titles in cut_get text (10). Pure.
 */
import { describe, expect, it } from "vitest";
import { clipById, clipDuration, clipEnd, emptyDoc, validateDoc, type CutDoc, type CutMedia } from "../../shared/model";
import { presetOf, presetTransform } from "../../shared/model/transform";
import { applyBatch, type BatchResult, type OpsContext } from "../../server/agent/ops";
import { timelineText } from "../../server/agent/timeline";
import { media } from "../model/helpers";

const MEDIA: CutMedia[] = [
  media("m_sun", { name: "sunrise.mp4", duration_frames: 240 }),
  media("m_robot", { name: "layout-robot.mp4", duration_frames: 210 }),
  media("m_yard", { name: "staging-yard.mp4", duration_frames: 210 }),
  media("m_hive", { name: "hive-set.mp4", duration_frames: 210 }),
  media("m_short", { name: "short.mp4", duration_frames: 45 }),
  media("m_music", { name: "music.wav", kind: "audio", mime: "audio/wav", width: null, height: null, duration_frames: 1200, audio_levels: { lufs: -40, peak_db: -33.6, mean_db: -45 } }),
];
const ctx: OpsContext = { media: new Map(MEDIA.map((m) => [m.id, m])), mediaKnown: true, playhead: 0 };

function ok(r: BatchResult): Extract<BatchResult, { ok: true }> {
  if (!r.ok) throw new Error(`batch failed: ${JSON.stringify(r.errors)}`);
  expect(validateDoc(r.doc).errors).toEqual([]);
  return r;
}
function fail(r: BatchResult): Extract<BatchResult, { ok: false }>["errors"][number] {
  if (r.ok) throw new Error(`expected a failure, got: ${r.summary}`);
  return r.errors[0];
}
const lengths = (d: CutDoc, ids: string[]) => ids.map((id) => clipDuration(clipById(d, id)!));
const SHOTS = ["c_sun", "c_robot", "c_yard", "c_hive"];

/** cli3's reel ops: four 7 s shots, then three 0.5 s crossfades (`mode` for all three, or the editor's rule) */
function reelOps(mode?: "overlap" | "extend") {
  return [
    { op: "add_clip", media: "sunrise.mp4", id: "c_sun", in: 0, duration: "7s" },
    { op: "add_clip", media: "layout-robot.mp4", id: "c_robot", in: 0, duration: "7s" },
    { op: "add_clip", media: "staging-yard.mp4", id: "c_yard", in: 0, duration: "7s" },
    { op: "add_clip", media: "hive-set.mp4", id: "c_hive", in: 0, duration: "7s" },
    ...["c_robot", "c_yard", "c_hive"].map((c) => ({ op: "transition", clip: c, kind: "crossfade", duration: "0.5s", ...(mode ? { mode } : {}) })),
  ];
}
const reel = (mode?: "overlap" | "extend") => ok(applyBatch(emptyDoc({ fps: 30 }), reelOps(mode), ctx)).doc;

describe("POLISH 1 + 2: transitions give back how they were made and say every length change", () => {
  it("overlap crossfade: removing slides robot and the later shots back later; every clip keeps 7 s", () => {
    const d = reel("overlap");
    expect(lengths(d, SHOTS)).toEqual([210, 210, 210, 210]);
    expect(clipById(d, "c_robot")!.transition_in).toEqual({ kind: "crossfade", frames: 15, made: { head: 0, tail: 0, slide: 15 } });
    const r = ok(applyBatch(d, [{ op: "remove_transition", clip: "c_robot" }], ctx));
    expect(lengths(r.doc, SHOTS)).toEqual([210, 210, 210, 210]);
    expect(clipById(r.doc, "c_robot")!.start).toBe(210);
    expect(r.summary).toBe("removed the 0.5 s crossfade into “layout-robot.mp4” (c_robot): moved “layout-robot.mp4” (c_robot) and the 2 clips after it 0.5 s later; every clip keeps its length (the way it was made)");
  });

  it("the editor's rule took sunrise's tail: the answer says sunrise is now 7.5 s; removing gives it back and says so", () => {
    const r0 = ok(applyBatch(emptyDoc({ fps: 30 }), reelOps(), ctx));
    expect(r0.results[4].summary).toBe(
      'added a 0.5 s crossfade between “sunrise.mp4” and “layout-robot.mp4”: “sunrise.mp4” (c_sun) is now 7.5 s (was 7 s): 0.5 s of its tail handle (mode "overlap" keeps every clip\'s length; removing the transition gives this back)',
    );
    const r = ok(applyBatch(r0.doc, [{ op: "remove_transition", clip: "c_robot" }], ctx));
    expect(lengths(r.doc, SHOTS)).toEqual([210, 210, 210, 210]);
    expect(r.summary).toBe("removed the 0.5 s crossfade into “layout-robot.mp4” (c_robot): “sunrise.mp4” (c_sun) is now 7 s (was 7.5 s): gave back 0.5 s of its tail (the way it was made)");
  });

  it("mode overrides: overlap slides the clips back even when the tail was used", () => {
    const d = reel();
    const r = ok(applyBatch(d, [{ op: "remove_transition", clip: "c_robot", mode: "overlap" }], ctx));
    expect(lengths(r.doc, SHOTS)).toEqual([225, 210, 210, 210]);
    expect(r.summary).toContain('every clip keeps its length (mode "overlap")');
  });

  it("an older transition without a record: the old head trim, said with the new length and how to keep it", () => {
    const d = reel("overlap");
    const old = { ...d, clips: d.clips.map((c) => (c.id === "c_robot" ? { ...c, transition_in: { kind: "crossfade" as const, frames: 15 } } : c)) };
    const r = ok(applyBatch(old, [{ op: "remove_transition", clip: "c_robot" }], ctx));
    expect(r.summary).toBe(
      'removed the 0.5 s crossfade into “layout-robot.mp4” (c_robot): “layout-robot.mp4” (c_robot) is now 6.5 s (was 7 s): 0.5 s off its head (it has no record of how it was made, so its overlap came off the incoming clip\'s head; mode "overlap" slides the clips later instead and keeps every length)',
    );
    const slid = ok(applyBatch(old, [{ op: "remove_transition", clip: "c_robot", mode: "overlap" }], ctx));
    expect(lengths(slid.doc, SHOTS)).toEqual([210, 210, 210, 210]);
  });

  it("a ripple trim that shortens a clip it did not name says the new length (was …)", () => {
    const d = ok(applyBatch(reel("overlap"), [{ op: "add_clip", media: "music.wav", id: "c_music", track: "A1", start: 0, duration: "26s" }], ctx)).doc;
    const r = ok(applyBatch(d, [{ op: "delete_range", start: "0:25", end: "0:26", ripple: true }], ctx));
    expect(r.summary).toMatch(/“music\.wav” \(c_music\) to 25 s \(was 26 s\)|“hive-set\.mp4” \(c_hive\) to/);
  });

  it("set_clip media to shorter media: the length change is said with its old length", () => {
    const d = reel("overlap");
    const r = ok(applyBatch(d, [{ op: "set_clip", clips: ["c_hive"], media: "short.mp4" }], ctx));
    expect(r.summary).toContain("“short.mp4” is only 1.5 s long, so “hive-set.mp4” (c_hive) is now 1.5 s (was 7 s)");
  });
});

describe("POLISH 3: the same seed makes the same ids", () => {
  const ops = [
    { op: "add_track", kind: "overlay", name: "Logos" },
    { op: "add_clip", media: "sunrise.mp4", duration: "2s" },
    { op: "title", text: "Hello", start: 0 },
    { op: "add_scene", start: 0, end: "1s", name: "Open" },
    { op: "add_marker", at: "1s", name: "Beat" },
    { op: "group_chapter", scenes: ["Open"], name: "Intro" },
  ];
  const ids = (d: CutDoc) => [d.tracks, d.clips, d.scenes, d.chapters, d.markers].map((xs) => (xs as { id: string }[]).map((x) => x.id).sort());
  it("equal ids with one seed, different ids with another, random without", () => {
    const a = ok(applyBatch(emptyDoc({ fps: 30 }), ops, { ...ctx, idSeed: "p_one" }));
    const b = ok(applyBatch(emptyDoc({ fps: 30 }), ops, { ...ctx, idSeed: "p_one" }));
    const c = ok(applyBatch(emptyDoc({ fps: 30 }), ops, { ...ctx, idSeed: "p_two" }));
    const r1 = ok(applyBatch(emptyDoc({ fps: 30 }), ops, ctx));
    const r2 = ok(applyBatch(emptyDoc({ fps: 30 }), ops, ctx));
    expect(ids(a.doc)).toEqual(ids(b.doc));
    expect(ids(a.doc).flat()).toHaveLength(ids(emptyDoc({ fps: 30 })).flat().length + 6);
    expect(ids(a.doc)).not.toEqual(ids(c.doc));
    expect(ids(r1.doc)).not.toEqual(ids(r2.doc));
  });
});

describe("POLISH 4: the batch summary tells where things ended up", () => {
  it("clips moved by later transitions in the same batch are summarized at their final places", () => {
    const r = ok(applyBatch(emptyDoc({ fps: 30 }), reelOps("overlap"), ctx));
    expect(r.summary).toBe("added “sunrise.mp4” at 0:00 (7 s), “layout-robot.mp4” at 0:06;15 (7 s), “staging-yard.mp4” at 0:13 (7 s) and “hive-set.mp4” at 0:19;15 (7 s) on V1 and added 3 crossfades (0.5 s each)");
    // each op's own line still says what it did at that point
    expect(r.results[1].summary).toBe("added “layout-robot.mp4” on V1 at 0:07 (7 s)");
  });
  it("one changing op keeps its own (precise) words", () => {
    const r = ok(applyBatch(reel("overlap"), [{ op: "add_marker", at: "0:20", name: "Beat" }], ctx));
    expect(r.summary).toBe("added marker “Beat” at 0:20");
  });
});

describe("POLISH 5: set_clip media keeps the clip's name", () => {
  it("an unnamed clip is named after its old media, refs by that name keep working, swapping back is exact", () => {
    const d = reel("overlap");
    const r = ok(applyBatch(d, [{ op: "set_clip", clips: ["staging-yard.mp4"], media: "hive-set.mp4" }], ctx));
    expect(clipById(r.doc, "c_yard")).toMatchObject({ media: "m_hive", name: "staging-yard.mp4" });
    expect(r.summary).toBe("set “staging-yard.mp4” to media “hive-set.mp4” (it keeps its name “staging-yard.mp4”, so refs by that name still work; give name to rename)");
    const back = ok(applyBatch(r.doc, [{ op: "set_clip", clips: ["staging-yard.mp4"], media: "staging-yard.mp4" }], ctx));
    expect(clipById(back.doc, "c_yard")).toEqual(clipById(d, "c_yard"));
    // a name given in the same op wins
    const named = ok(applyBatch(d, [{ op: "set_clip", clips: ["c_yard"], media: "hive-set.mp4", name: "Yard (alt)" }], ctx));
    expect(clipById(named.doc, "c_yard")!.name).toBe("Yard (alt)");
  });
  it("scenes from clips name a kept file name without its extension, like an unnamed clip", () => {
    const d = ok(applyBatch(reel("overlap"), [{ op: "set_clip", clips: ["c_yard"], media: "hive-set.mp4" }], ctx)).doc;
    const r = ok(applyBatch(d, [{ op: "scenes_from_clips", track: "V1" }], ctx));
    expect(r.doc.scenes.map((s) => s.name)).toEqual(["sunrise", "layout-robot", "staging-yard", "hive-set"]);
  });
  it("scenes keep their names", () => {
    const d = ok(applyBatch(reel("overlap"), [{ op: "scenes_from_clips", track: "V1" }], ctx)).doc;
    const r = ok(applyBatch(d, [{ op: "set_clip", clips: ["c_yard"], media: "hive-set.mp4" }], ctx));
    expect(r.doc.scenes.map((s) => s.name)).toEqual(d.scenes.map((s) => s.name));
  });
});

describe("POLISH 6: agreeing field pairs are accepted, contradictions refused", () => {
  const base = () => reel("overlap");
  it("add_clip: out, duration and end together when they agree", () => {
    const r = ok(applyBatch(base(), [{ op: "add_clip", media: "sunrise.mp4", track: "V2", start: "1s", in: "0.5s", out: "2.5s", duration: "2s", end: "3s", id: "c_x" }], ctx));
    expect(clipById(r.doc, "c_x")).toMatchObject({ start: 30, in: 15, out: 75 });
    const e = fail(applyBatch(base(), [{ op: "add_clip", media: "sunrise.mp4", track: "V2", in: 0, out: "2s", duration: "3s" }], ctx));
    expect(e.message).toBe("out and duration disagree: out makes it 2 s, duration makes it 3 s. Give one of out, duration or end (or values that agree).");
    expect(e.hint).toMatch(/SOURCE out point/);
  });
  it("add_clip: start and after together when they agree", () => {
    ok(applyBatch(base(), [{ op: "add_clip", media: "short.mp4", track: "V1", after: "c_hive", start: "end" }], ctx));
    expect(fail(applyBatch(base(), [{ op: "add_clip", media: "short.mp4", after: "c_sun", start: 0 }], ctx)).message).toMatch(/start \(0:00\) and after \(0:07, where that clip ends\) disagree/);
  });
  it("title: duration and end, start and at, backing and style.bg", () => {
    const r = ok(applyBatch(base(), [{ op: "title", text: "Draft", start: 0, at: 0, duration: "2s", end: "2s", backing: false, style: { bg: null }, id: "c_d" }], ctx));
    expect(clipById(r.doc, "c_d")).toMatchObject({ start: 0, out: 60 });
    expect(r.summary).not.toMatch(/title style/);
    expect(fail(applyBatch(base(), [{ op: "title", text: "x", duration: "2s", end: "3s" }], ctx)).message).toMatch(/duration \(2 s\) and end \(0:03, 3 s after start\) disagree/);
    expect(fail(applyBatch(base(), [{ op: "title", text: "x", start: 0, at: "1s" }], ctx)).message).toMatch(/"at" is another name for "start" and the two disagree/);
  });
  it("move: start and by together when they agree", () => {
    const r = ok(applyBatch(base(), [{ op: "move", clips: ["c_hive"], start: "0:20", by: "+15f" }], ctx));
    expect(clipById(r.doc, "c_hive")!.start).toBe(600);
    expect(fail(applyBatch(base(), [{ op: "move", clips: ["c_hive"], start: "0:20", by: "+1s" }], ctx)).message).toMatch(/disagree/);
  });
});

describe("POLISH 7: stacking wording", () => {
  it("says where the title went and why; overwrite only as the how-to", () => {
    const r = ok(applyBatch(reel("overlap"), [{ op: "title", text: "Exowatt", start: 0, duration: "3s", id: "c_open" }, { op: "title", text: "Draft", start: 0, duration: "1s" }], ctx));
    expect(r.results[1].summary).toBe('added title “Draft” at 0:00 for 1 s and went on a new track Titles 2 (Titles is busy there with title “Exowatt” (c_open); to replace it instead, use placement "overwrite")');
  });
});

describe("POLISH 8: scenes_from_clips boundary inside crossfades", () => {
  const bounds = (d: CutDoc) => d.scenes.map((s) => [s.start, s.end]);
  it("start (default), middle, end", () => {
    const d = reel("overlap"); // robot starts 195, sun ends 210
    const s = ok(applyBatch(d, [{ op: "scenes_from_clips", track: "V1" }], ctx));
    expect(bounds(s.doc)).toEqual([
      [0, 195],
      [195, 390],
      [390, 585],
      [585, 795],
    ]);
    expect(s.summary).toMatch(/at the 3 transitions a scene cuts where the incoming clip starts; boundary "end" cuts where the blend is over/);
    const m = ok(applyBatch(d, [{ op: "scenes_from_clips", track: "V1", boundary: "middle" }], ctx));
    expect(bounds(m.doc)).toEqual([
      [0, 202],
      [202, 397],
      [397, 592],
      [592, 795],
    ]);
    const e = ok(applyBatch(d, [{ op: "scenes_from_clips", track: "V1", boundary: "end" }], ctx));
    expect(bounds(e.doc)).toEqual([
      [0, 210],
      [210, 405],
      [405, 600],
      [600, 795],
    ]);
    expect(e.summary).toMatch(/where the outgoing clip ends/);
  });
});

describe("POLISH 9: overlays over a different shot after a ripple", () => {
  it("a sync-locked ripple trim names the lower third that now starts over another shot, with the move that puts it back", () => {
    const d = ok(
      applyBatch(
        reel("overlap"),
        [
          { op: "title", text: "Hive install", preset: "lower_third", start: "0:12", duration: "4s", id: "c_lt" },
          { op: "title", text: "Day 1", start: "0:07", end: "0:10", id: "c_day" },
        ],
        ctx,
      ),
    ).doc;
    const r = ok(applyBatch(d, SHOTS.map((c) => ({ op: "trim", clip: c, duration: "6s", ripple: true })), { ...ctx, sync: true }));
    const last = r.results[r.results.length - 1].summary;
    expect(last).toContain('title “Hive install” (c_lt) at 0:11 now starts over “staging-yard.mp4” (c_yard), not “layout-robot.mp4” (c_robot); to keep it on that shot: {"op": "move", "clips": ["c_lt"], "start": "clip:c_robot:start + 165f"}');
    expect(last).not.toContain("c_day"); // it moved with its shot
    // the suggested op puts it back over its shot
    const back = ok(applyBatch(r.doc, [{ op: "move", clips: ["c_lt"], start: "clip:c_robot:start + 165f" }], ctx));
    const lt = clipById(back.doc, "c_lt")!;
    const robot = clipById(back.doc, "c_robot")!;
    expect(lt.start >= robot.start && lt.start < clipEnd(robot)).toBe(true);
  });
});

describe("POLISH 9: when the old shot got too short for the overlay's offset", () => {
  it("says so instead of suggesting a move onto its last frame", () => {
    const d = ok(applyBatch(reel("overlap"), [{ op: "title", text: "Site prep", start: "0:06", end: "0:11", id: "c_prep" }], ctx)).doc;
    const r = ok(applyBatch(d, [{ op: "trim", clip: "c_sun", duration: "5s", ripple: true }], ctx));
    expect(r.summary).toContain("title “Site prep” (c_prep) at 0:06 now starts over “layout-robot.mp4” (c_robot), not “sunrise.mp4” (c_sun) (that shot is now 5 s, shorter than where it started in it)");
  });
});

describe("POLISH 10: caption box note and placed titles in the timeline text", () => {
  it("a caption with no box over pictures says how to add one; an explicit choice says nothing", () => {
    const r = ok(applyBatch(reel("overlap"), [{ op: "title", text: "Site prep", preset: "caption", start: "0:06", end: "0:11" }], ctx));
    expect(r.summary).toBe("added caption “Site prep” at 0:06 for 5 s (no box behind the text: add backing: true for busy or bright backgrounds)");
    const b = ok(applyBatch(reel("overlap"), [{ op: "title", text: "Site prep", preset: "caption", start: "0:06", end: "0:11", backing: false }], ctx));
    expect(b.summary).toBe("added caption “Site prep” at 0:06 for 5 s");
  });
  it("cut_get text: a placed title shows its preset position, never its unused align", () => {
    const r = ok(applyBatch(reel("overlap"), [{ op: "title", text: "Day 1", position: "top_left", start: "0:07", end: "0:10", id: "c_day" }, { op: "title", text: "Mid", transform: { x: 0.3, y: 0.6, scale: 0.5 }, start: 0, id: "c_mid" }], ctx));
    const text = timelineText(r.doc, { media: ctx.media });
    expect(text).toContain("title “Day 1” (top left, 100% size)  [transform x 0.0785 y 0.0937 scale 1]");
    expect(text).toContain("title “Mid” (placed at x 0.3, y 0.6, 50% size)");
    expect(text).not.toMatch(/“Day 1” \(center\)/);
  });
  it("presetOf reads presets back at any scale", () => {
    const doc = { width: 1920, height: 1080 };
    for (const p of ["top_left", "bottom_right", "center", "top"] as const) {
      const t = presetTransform(p, { doc, size: { w: 400, h: 120 }, scale: 0.4 });
      expect(presetOf(t, { doc, size: { w: 400, h: 120 } })).toBe(p);
    }
    expect(presetOf({ x: 0.3, y: 0.6, scale: 1 }, { doc, size: null })).toBeNull();
  });
});
