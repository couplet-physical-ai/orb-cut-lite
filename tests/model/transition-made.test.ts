/**
 * POLISH item 1: a transition records how its overlap was made (`transition_in.made`: head handle,
 * tail handle, slide) and removing it (or making it shorter) gives exactly that back: overlap mode
 * slides the incoming and later clips back later (every clip keeps its length), extend gives the
 * borrowed handles back, the editor's rule undoes whatever mix it used. `mode` overrides.
 */
import { describe, expect, it } from "vitest";
import { applyEdit, clipDuration, clipEnd, giveBackPlan, invertEdit, setTransition, trimClip, validateDoc, type CutDoc, type Edit } from "../../shared/model";
import { clip, doc, lookup, media } from "./helpers";

const M = lookup([media("m_a", { duration_frames: 300 }), media("m_b", { duration_frames: 90 }), media("m_c", { duration_frames: 240 })]);

function roundTrip(d: CutDoc, e: Edit | null): CutDoc {
  expect(e, "edit should not be null").not.toBeNull();
  const after = applyEdit(d, e!);
  expect(validateDoc(after).errors).toEqual([]);
  expect(applyEdit(after, invertEdit(e!))).toStrictEqual(d);
  return after;
}

const byId = (d: CutDoc, id: string) => d.clips.find((c) => c.id === id)!;
const spans = (d: CutDoc) => d.clips.map((c) => [c.id, c.start, clipEnd(c), c.in, c.out]);
const lengths = (d: CutDoc) => d.clips.map((c) => clipDuration(c));

/** cli3's reel: four 7 s shots (210 f) with no handles except A's 30 f tail (m_c is 240 f) */
function reel(): CutDoc {
  return doc([
    clip({ id: "c_a", start: 0, media: "m_c", in: 0, out: 210, name: "sunrise" }),
    clip({ id: "c_b", start: 210, media: "m_a", in: 0, out: 210, name: "robot" }),
    clip({ id: "c_c", start: 420, media: "m_a", in: 90, out: 300, name: "yard" }),
    clip({ id: "c_d", start: 630, media: "m_a", in: 0, out: 210, name: "hive" }),
  ]);
}

describe("transition records how it was made (POLISH 1)", () => {
  it("overlap: removing slides the incoming and later clips back later; every clip keeps its length", () => {
    const d = reel();
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 15 }, { media: M, mode: "overlap" }));
    expect(byId(a, "c_b").transition_in).toEqual({ kind: "crossfade", frames: 15, made: { head: 0, tail: 0, slide: 15 } });
    expect(lengths(a)).toEqual([210, 210, 210, 210]);
    expect(byId(a, "c_d").start).toBe(615);
    const r = roundTrip(a, setTransition(a, "c_b", null, { media: M }));
    expect(spans(r)).toEqual(spans(d));
    expect(byId(r, "c_b").transition_in).toBeNull();
  });

  it("the editor's rule taking the outgoing tail: removing gives the tail back (the incoming clip keeps its length)", () => {
    const d = reel();
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 15 }, { media: M }));
    expect(byId(a, "c_b").transition_in?.made).toEqual({ head: 0, tail: 15, slide: 0 });
    expect(clipDuration(byId(a, "c_a"))).toBe(225); // sunrise 7 s -> 7.5 s
    const r = roundTrip(a, setTransition(a, "c_b", null, { media: M }));
    expect(spans(r)).toEqual(spans(d));
  });

  it("the editor's rule pulling clips (no handles): removing slides them back", () => {
    const d = reel();
    const a = roundTrip(d, setTransition(d, "c_c", { kind: "crossfade", frames: 15 }, { media: M }));
    // B has no tail handle past 210? m_a is 300 f and B uses 0-210: 90 f tail; C has a 90 f head: head first
    expect(byId(a, "c_c").transition_in?.made).toEqual({ head: 15, tail: 0, slide: 0 });
    const r = roundTrip(a, setTransition(a, "c_c", null, { media: M }));
    expect(spans(r)).toEqual(spans(d));
    // no handles at all: m_b clips
    const t = doc([clip({ id: "c_x", start: 0, media: "m_b", in: 0, out: 90 }), clip({ id: "c_y", start: 90, media: "m_b", in: 0, out: 90 }), clip({ id: "c_z", start: 180, media: "m_b", in: 0, out: 90 })]);
    const p = roundTrip(t, setTransition(t, "c_y", { kind: "crossfade", frames: 10 }, { media: M }));
    expect(byId(p, "c_y").transition_in?.made).toEqual({ head: 0, tail: 0, slide: 10 });
    expect(byId(p, "c_z").start).toBe(170);
    const pr = roundTrip(p, setTransition(p, "c_y", null, { media: M }));
    expect(spans(pr)).toEqual(spans(t));
  });

  it("extend: removing gives both borrowed handles back", () => {
    const d = doc([clip({ id: "c_a", start: 0, media: "m_a", in: 30, out: 90 }), clip({ id: "c_b", start: 60, media: "m_a", in: 120, out: 180 })]);
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 20 }, { media: M, mode: "extend" }));
    expect(byId(a, "c_b").transition_in?.made).toEqual({ head: 10, tail: 10, slide: 0 });
    const r = roundTrip(a, setTransition(a, "c_b", null, { media: M }));
    expect(spans(r)).toEqual(spans(d));
  });

  it("shortening gives back the same way; lengthening adds to the record", () => {
    const d = reel();
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 30 }, { media: M, mode: "overlap" }));
    const s = roundTrip(a, setTransition(a, "c_b", { kind: "crossfade", frames: 10 }, { media: M }));
    expect(byId(s, "c_b").transition_in).toMatchObject({ frames: 10, made: { head: 0, tail: 0, slide: 10 } });
    expect(lengths(s)).toEqual([210, 210, 210, 210]);
    expect(byId(s, "c_b").start).toBe(200);
    const l = roundTrip(s, setTransition(s, "c_b", { kind: "crossfade", frames: 20 }, { media: M }));
    // the editor's rule now: A's tail handle (30 f left) gives the extra 10
    expect(byId(l, "c_b").transition_in?.made).toEqual({ head: 0, tail: 10, slide: 10 });
    const r = roundTrip(l, setTransition(l, "c_b", null, { media: M }));
    expect(spans(r)).toEqual(spans(d));
  });

  it("overlap with sync: removing slides the other tracks, scenes and markers back too", () => {
    const base = reel();
    const d: CutDoc = {
      ...base,
      clips: [...base.clips, clip({ id: "c_t", track: "t_v2", start: 300, media: "m_a", in: 0, out: 60 })],
      scenes: [
        { id: "s_1", name: "One", start: 0, end: 210, color: "#5B8DEF" },
        { id: "s_2", name: "Two", start: 210, end: 840, color: "#5BBE8A" },
      ],
      markers: [{ id: "k_1", name: "Beat", frame: 600, color: null }],
    };
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 15 }, { media: M, mode: "overlap", sync: true }));
    expect(byId(a, "c_b").transition_in?.made).toEqual({ head: 0, tail: 0, slide: 15, sync: true });
    expect(byId(a, "c_t").start).toBe(285);
    expect(a.markers[0].frame).toBe(585);
    // the remover's own sync setting doesn't matter: the record says the slide was synced
    const r = roundTrip(a, setTransition(a, "c_b", null, { media: M, sync: false }));
    expect(spans(r)).toEqual(spans(d));
    expect(r.markers[0].frame).toBe(600);
    expect(r.scenes.map((s) => [s.start, s.end])).toEqual([
      [0, 210],
      [210, 840],
    ]);
  });

  it("mode overrides: overlap slides even a tail-made transition back; extend never moves clips", () => {
    const d = reel();
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 15 }, { media: M }));
    const slid = roundTrip(a, setTransition(a, "c_b", null, { media: M, mode: "overlap" }));
    expect(byId(slid, "c_b").start).toBe(225); // robot slid later, sunrise kept its 7.5 s
    expect(clipDuration(byId(slid, "c_a"))).toBe(225);
    expect(lengths(slid).slice(1)).toEqual([210, 210, 210]);
    const o = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 16 }, { media: M, mode: "overlap" }));
    const ext = roundTrip(o, setTransition(o, "c_b", null, { media: M, mode: "extend" }));
    expect(byId(ext, "c_c").start).toBe(byId(o, "c_c").start); // nothing moved
    expect(clipEnd(byId(ext, "c_a"))).toBe(byId(ext, "c_b").start);
    expect(clipDuration(byId(ext, "c_a"))).toBe(202); // half off each side
    expect(clipDuration(byId(ext, "c_b"))).toBe(202);
  });

  it("a transition without a record (older docs): the old rule, the incoming clip's head", () => {
    const d = reel();
    const a = applyEdit(d, setTransition(d, "c_b", { kind: "crossfade", frames: 15 }, { media: M, mode: "overlap" })!);
    const old: CutDoc = { ...a, clips: a.clips.map((c) => (c.id === "c_b" ? { ...c, transition_in: { kind: "crossfade", frames: 15 } } : c)) };
    const r = roundTrip(old, setTransition(old, "c_b", null, { media: M }));
    expect(byId(r, "c_b").start).toBe(210);
    expect(clipDuration(byId(r, "c_b"))).toBe(195);
  });

  it("an outside trim that shrinks the overlap keeps the record honest (never more than the overlap)", () => {
    const d = reel();
    const a = roundTrip(d, setTransition(d, "c_b", { kind: "crossfade", frames: 30 }, { media: M, mode: "overlap" }));
    const t = roundTrip(a, trimClip(a, "c_a", "end", clipEnd(byId(a, "c_a")) - 10, { media: M }));
    expect(byId(t, "c_b").transition_in?.frames).toBe(20);
    const r = roundTrip(t, setTransition(t, "c_b", null, { media: M }));
    expect(clipEnd(byId(r, "c_a"))).toBe(byId(r, "c_b").start);
    expect(lengths(r).slice(1)).toEqual([210, 210, 210]);
  });

  it("giveBackPlan", () => {
    expect(giveBackPlan(15, { head: 5, tail: 5, slide: 5 })).toEqual({ slide: 5, tail: 5, head: 5 });
    expect(giveBackPlan(8, { head: 5, tail: 5, slide: 5 })).toEqual({ slide: 5, tail: 3, head: 0 });
    expect(giveBackPlan(15, null)).toEqual({ slide: 0, tail: 0, head: 15 });
    expect(giveBackPlan(15, { head: 0, tail: 15, slide: 0 }, "overlap")).toEqual({ slide: 15, tail: 0, head: 0 });
    expect(giveBackPlan(15, { head: 0, tail: 0, slide: 15 }, "extend")).toEqual({ slide: 0, tail: 7, head: 8 });
  });
});
