/**
 * Doc-level refs and positions (shared/capabilities/resolve.ts): every ref form of refs.ts, the
 * resolution order, and the errors agents act on (not_found + nearest, ambiguous_ref +
 * candidates, not_in_cut, bad_time).
 */
import { describe, expect, it } from "vitest";
import { CapabilityError } from "../../shared/capabilities/errors";
import {
  clipDisplayName,
  nearest,
  resolveChapter,
  resolveClip,
  resolveClips,
  resolveMarker,
  resolveMarkers,
  resolvePosition,
  resolveScene,
  resolveScenes,
  resolveTrack,
  trackEnd,
  trackOrder,
  type RefContext,
} from "../../shared/capabilities/resolve";
import type { CutDoc, CutMedia } from "../../shared/model";
import { clip, doc, media } from "../model/helpers";

const MEDIA: CutMedia[] = [media("m_a", { name: "Interview.mp4" }), media("m_b", { name: "Broll.mov" }), media("m_s", { name: "Song.mp3", kind: "audio" })];
const ctx: RefContext = { media: new Map(MEDIA.map((m) => [m.id, m])) };

/**
 * V1: Intro (0-90, m_a), c_b (90-210, m_b, unnamed), c_c (210-300, m_b, unnamed)
 * V2: c_v2 (60-120, m_a, "Cutaway"); Titles: title "Hello world" (30-120); A1: c_song (0-300)
 * scenes: Opening 0-90, Middle 90-210, Ending 210-300; chapter Act 1 = Opening + Middle
 * markers: Beat at 45, Drop at 150, beat at 240 (a name clash, other case)
 */
function fixture(): CutDoc {
  return doc(
    [
      clip({ id: "c_intro", start: 0, media: "m_a", in: 0, out: 90, name: "Intro" }),
      clip({ id: "c_b", start: 90, media: "m_b", in: 0, out: 120 }),
      clip({ id: "c_c", start: 210, media: "m_b", in: 120, out: 210 }),
      clip({ id: "c_v2", track: "t_v2", start: 60, media: "m_a", in: 0, out: 60, name: "Cutaway" }),
      clip({ id: "c_title", track: "t_o1", start: 30, media: null, in: 0, out: 90, generator: { kind: "title", text: "Hello world" } }),
      clip({ id: "c_song", track: "t_a1", start: 0, media: "m_s", in: 0, out: 300 }),
    ],
    {
      scenes: [
        { id: "s_open", name: "Opening", start: 0, end: 90, color: "#5B8DEF", notes: "" },
        { id: "s_mid", name: "Middle", start: 90, end: 210, color: "#5BBE8A", notes: "" },
        { id: "s_end", name: "Ending", start: 210, end: 300, color: "#E3C65B", notes: "" },
      ],
      chapters: [{ id: "ch_1", name: "Act 1", scenes: ["s_open", "s_mid"], color: "#5BC4C9", notes: "" }],
      markers: [
        { id: "k_beat", name: "Beat", frame: 45, color: null },
        { id: "k_drop", name: "Drop", frame: 150, color: null },
        { id: "k_beat2", name: "beat", frame: 240, color: null },
      ],
    },
  );
}

function err(fn: () => unknown): CapabilityError["body"] {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CapabilityError);
    return (e as CapabilityError).body;
  }
  throw new Error("expected a CapabilityError");
}

describe("nearest", () => {
  it("finds typos and prefixes, closest first, capped", () => {
    expect(nearest("Intor", ["Intro", "Outro", "Interview.mp4", "c_b"])).toEqual(["Intro"]);
    expect(nearest("Intr", ["Intro", "Outro", "Interview.mp4"])).toEqual(["Intro", "Outro"]);
    expect(nearest("inter", ["Interview.mp4", "Intro"])).toContain("Interview.mp4");
    expect(nearest("delte", ["delete", "delete_range", "ripple"], 3)).toEqual(["delete"]);
    expect(nearest("x", [])).toEqual([]);
    expect(nearest("aaaa", ["aaab", "aaac", "aaad", "aaae", "aaaf", "aaag"]).length).toBe(5);
  });
});

describe("tracks", () => {
  it("by id, name (any case) and #n in cut_get order (1 = the bottom of the picture stack)", () => {
    const d = fixture();
    expect(trackOrder(d).map((t) => t.id)).toEqual(["t_v1", "t_v2", "t_o1", "t_a1"]);
    expect(resolveTrack(d, "t_v2").id).toBe("t_v2");
    expect(resolveTrack(d, "titles").id).toBe("t_o1");
    expect(resolveTrack(d, " A1 ").id).toBe("t_a1");
    expect(resolveTrack(d, "#1").id).toBe("t_v1");
    expect(resolveTrack(d, "#4").id).toBe("t_a1");
  });

  it("says what exists when a track is missing", () => {
    const d = fixture();
    const e = err(() => resolveTrack(d, "V3", { what: "track" }));
    expect(e).toMatchObject({ code: "not_found", status: 404, details: { kind: "track", ref: "V3", field: "track" } });
    expect((e.details as { nearest: string[] }).nearest).toContain("V1");
    expect(e.hint).toMatch(/#<n>/);
    expect(err(() => resolveTrack(d, "#9")).message).toMatch(/has 4 tracks/);
  });
});

describe("clips", () => {
  it("resolves id -> exact name -> title text -> media name -> patterns", () => {
    const d = fixture();
    expect(resolveClip(d, "c_b", ctx).id).toBe("c_b");
    expect(resolveClip(d, "intro", ctx).id).toBe("c_intro");
    expect(resolveClip(d, "Hello World", ctx).id).toBe("c_title");
    expect(resolveClip(d, "Song.mp3", ctx).id).toBe("c_song");
    expect(resolveClip(d, "song", ctx).id).toBe("c_song"); // without the extension
    expect(resolveClip(d, "V1@4s", ctx).id).toBe("c_b");
    expect(resolveClip(d, "V1@0:07", ctx).id).toBe("c_c");
    expect(resolveClip(d, "v1#2", ctx).id).toBe("c_b");
    expect(resolveClip(d, "Titles@1s", ctx).id).toBe("c_title");
  });

  it("refuses a media name two clips use, listing both", () => {
    const d = fixture();
    const e = err(() => resolveClip(d, "Broll.mov", ctx));
    expect(e.code).toBe("ambiguous_ref");
    expect((e.details as { candidates: { id: string }[] }).candidates.map((c) => c.id)).toEqual(["c_b", "c_c"]);
    expect(e.message).toMatch(/several clips use that media/);
  });

  it("@<time> on every track is ambiguous when several clips run there", () => {
    const d = fixture();
    const e = err(() => resolveClip(d, "@1s", ctx));
    expect(e.code).toBe("ambiguous_ref");
    expect(e.message).toMatch(/name the track/);
  });

  it("nearest names for a typo, and the closest clips for an empty time", () => {
    const d = fixture();
    const e = err(() => resolveClip(d, "Intor", { ...ctx, what: "clips[1]" }));
    expect(e).toMatchObject({ code: "not_found", details: { kind: "clip", ref: "Intor", field: "clips[1]" } });
    expect((e.details as { nearest: string[] }).nearest[0]).toBe("Intro");
    const gap = err(() => resolveClip(d, "V2@0:10", ctx));
    expect(gap.message).toMatch(/No clip on V2 at 0:10/);
    expect((gap.details as { nearest: string[] }).nearest).toEqual(["c_v2"]);
    expect(err(() => resolveClip(d, "V1#7", ctx)).message).toMatch(/track V1 has 3 clips/);
    expect(err(() => resolveClip(d, "V9@2s", ctx)).message).toMatch(/no track “V9”/);
    expect(err(() => resolveClip(d, "V1@soon", ctx)).code).toBe("bad_time");
  });

  it("@selection: the caller's selected clips; not_in_cut without an open editor", () => {
    const d = fixture();
    const sel = { ...ctx, selection: ["s_open", "c_c", "c_intro", "c_c"] };
    expect(resolveClips(d, ["@selection"], sel).map((c) => c.id)).toEqual(["c_c", "c_intro"]);
    expect(resolveClips(d, ["c_b", "@selection", "c_intro"], sel).map((c) => c.id)).toEqual(["c_b", "c_c", "c_intro"]);
    expect(err(() => resolveClip(d, "@selection", sel)).code).toBe("ambiguous_ref");
    expect(resolveClip(d, "@selection", { ...ctx, selection: ["c_b"] }).id).toBe("c_b");
    expect(err(() => resolveClips(d, ["@selection"], ctx))).toMatchObject({ code: "not_in_cut", status: 409 });
    expect(err(() => resolveClips(d, ["@selection"], { ...ctx, selection: ["s_open"] })).message).toMatch(/no clips selected/);
  });

  it("labels clips the way summaries do", () => {
    const d = fixture();
    expect(clipDisplayName(d.clips[0], ctx.media)).toBe("Intro");
    expect(clipDisplayName(d.clips[1], ctx.media)).toBe("Broll.mov");
    expect(clipDisplayName(d.clips[4], ctx.media)).toBe("Hello world");
  });
});

describe("scenes, chapters, markers", () => {
  it("by id, name, #n (time order), @<time> and @selection", () => {
    const d = fixture();
    expect(resolveScene(d, "middle").id).toBe("s_mid");
    expect(resolveScene(d, "#3").id).toBe("s_end");
    expect(resolveScene(d, "@0:05").id).toBe("s_mid");
    expect(resolveScene(d, "@selection", { selection: ["c_b", "s_end"] }).id).toBe("s_end");
    expect(resolveScenes(d, ["#1", "Opening", "s_end"]).map((s) => s.id)).toEqual(["s_open", "s_end"]);
    expect(resolveChapter(d, "act 1").id).toBe("ch_1");
    expect(resolveChapter(d, "@2s").id).toBe("ch_1");
    expect(resolveChapter(d, "#1").id).toBe("ch_1");
    expect(err(() => resolveChapter(d, "@9s")).message).toMatch(/No chapter covers 0:09/);
    expect(resolveMarker(d, "Drop").id).toBe("k_drop");
    expect(resolveMarker(d, "#3").id).toBe("k_beat2");
    expect(resolveMarker(d, "@1.5s").id).toBe("k_beat");
    expect(resolveMarkers(d, ["k_drop", "#2"]).map((m) => m.id)).toEqual(["k_drop"]);
  });

  it("names that clash are ambiguous; misses say what is near", () => {
    const d = fixture();
    const e = err(() => resolveMarker(d, "BEAT"));
    expect(e.code).toBe("ambiguous_ref");
    expect((e.details as { candidates: { id: string; label: string }[] }).candidates).toEqual([
      { id: "k_beat", label: "marker “Beat” at 0:01;15" },
      { id: "k_beat2", label: "marker “beat” at 0:08" },
    ]);
    const m = err(() => resolveMarker(d, "@0:03"));
    expect(m.message).toMatch(/No marker at 0:03/);
    expect((m.details as { nearest: string[] }).nearest[0]).toBe("Beat (0:01;15)");
    expect((err(() => resolveScene(d, "Endng")).details as { nearest: string[] }).nearest).toContain("Ending");
  });
});

describe("positions", () => {
  const d = fixture();
  const at = (p: number | string, extra: RefContext & { trackId?: string | null } = {}) => resolvePosition(d, p, { ...ctx, ...extra });

  it("takes times, keywords, anchors and offsets", () => {
    expect(at(45)).toBe(45);
    expect(at("0:02")).toBe(60);
    expect(at("start")).toBe(0);
    expect(at("end")).toBe(300);
    expect(at("append", { trackId: "t_v2" })).toBe(120);
    expect(trackEnd(d, "t_o1")).toBe(120);
    expect(at("append")).toBe(300);
    expect(at("playhead", { playhead: 77.4 })).toBe(77);
    expect(at("clip:Intro")).toBe(0);
    expect(at("clip:Intro:end")).toBe(90);
    expect(at("clip:V1#2:end")).toBe(210);
    expect(at("scene:Ending")).toBe(210);
    expect(at("scene:#2:end")).toBe(210);
    expect(at("chapter:Act 1:end")).toBe(210);
    expect(at("marker:Drop")).toBe(150);
    expect(at("marker:Drop + 12f")).toBe(162);
    expect(at("clip:Intro:end - 0.5s")).toBe(75);
    expect(at("end - 2s")).toBe(240);
    expect(at("playhead+1s", { playhead: 10 })).toBe(40);
  });

  it("refuses what it can't place", () => {
    expect(err(() => at("playhead"))).toMatchObject({ code: "not_in_cut" });
    expect(err(() => at("marker:Drop:end")).code).toBe("bad_time");
    expect(err(() => at("start - 1s")).message).toMatch(/before the start/);
    expect(err(() => at("clip:Nope")).code).toBe("not_found");
    const bad = err(() => at("later", { what: "start" }));
    expect(bad.code).toBe("bad_time");
    expect(bad.hint).toMatch(/anchor/);
  });

  it("keeps a sign that belongs to a name", () => {
    const d2 = fixture();
    d2.clips[0].name = "Take - 2";
    expect(resolvePosition(d2, "clip:Take - 2:end", ctx)).toBe(90);
  });
});
