/**
 * Phase 3 fixes to the edit ops (server/agent/ops.ts, FIXES items 7, 8 + op wiring of 2, 5, 14 and
 * per-op change lists): transition modes (D2), titles that stack instead of replacing (D3), scenes
 * that follow clip starts, set_clip media, add_clip end, "at", roll's room, the music-bed note,
 * placement (D1), gain_db / target_lufs, letterbox notes, per-op `changes`, error wording. Pure.
 */
import { describe, expect, it } from "vitest";
import { clipById, clipEnd, validateDoc, type CutDoc, type CutMedia } from "../../shared/model";
import { layerSize, presetTransform } from "../../shared/model/transform";
import { applyBatch, formatErrors, type BatchResult, type OpsContext } from "../../server/agent/ops";
import { clip, doc, media } from "../model/helpers";

const MEDIA: CutMedia[] = [
  media("m_sun", { name: "sunrise.mp4", duration_frames: 240, audio_levels: { lufs: -24, peak_db: -3, mean_db: -28 } }),
  media("m_hive", { name: "hive-set.mp4", duration_frames: 210, audio_levels: null }),
  media("m_short", { name: "short.mp4", duration_frames: 45 }),
  media("m_mute", { name: "silent-broll.mp4", has_audio: false, duration_frames: 300 }),
  media("m_music", { name: "music.wav", kind: "audio", mime: "audio/wav", width: null, height: null, duration_frames: 1200, audio_levels: { lufs: -30, peak_db: -6, mean_db: -33 } }),
  media("m_quiet", { name: "room-tone.wav", kind: "audio", mime: "audio/wav", width: null, height: null, duration_frames: 1200, audio_levels: { lufs: null, peak_db: -95, mean_db: -99 } }),
  media("m_logo", { name: "logo.png", kind: "image", mime: "image/png", width: 512, height: 512, duration_frames: null, has_audio: false }),
  media("m_tall", { name: "tall.mp4", width: 1080, height: 1920, duration_frames: 300 }),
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

const span = (d: CutDoc, id: string) => {
  const c = clipById(d, id)!;
  return [c.start, clipEnd(c), c.in, c.out];
};

/** three shots on V1 at 30 fps: A 0-60 (sunrise src 30-90), B 60-120 (sunrise src 120-180), C 120-180 (short src 0-45... no: hive src 0-60) */
function shots(): CutDoc {
  return doc([
    clip({ id: "c_a", start: 0, media: "m_sun", in: 30, out: 90, name: "A" }),
    clip({ id: "c_b", start: 60, media: "m_sun", in: 120, out: 180, name: "B" }),
    clip({ id: "c_c", start: 120, media: "m_hive", in: 0, out: 60, name: "C" }),
  ]);
}

describe("transition modes (D2)", () => {
  it('overlap: the incoming clip and the later clips move earlier; the answer names them with ids and lists the changes', () => {
    const r = ok(applyBatch(shots(), [{ op: "transition", clip: "B", kind: "crossfade", duration: 20, mode: "overlap" }], ctx));
    expect(span(r.doc, "c_a")).toEqual([0, 60, 30, 90]);
    expect(span(r.doc, "c_b")).toEqual([40, 100, 120, 180]);
    expect(span(r.doc, "c_c")).toEqual([100, 160, 0, 60]);
    expect(r.summary).toBe("added a 0.7 s crossfade between “A” and “B”: moved “B” (c_b) and the clip after it 0.7 s earlier");
    const ch = r.results[0].changes!;
    expect(ch.map((c) => [c.id, c.action, c.before?.start, c.after?.start])).toEqual([
      ["c_b", "moved", 60, 40],
      ["c_c", "moved", 120, 100],
    ]);
    expect(ch[0].text).toContain("(c_b)");
  });

  it("extend: nothing moves; half from each handle; the summary says which clip grew", () => {
    const r = ok(applyBatch(shots(), [{ op: "transition", clip: "B", kind: "dip_black", duration: 20, mode: "extend" }], ctx));
    expect(span(r.doc, "c_a")).toEqual([0, 70, 30, 100]);
    expect(span(r.doc, "c_b")).toEqual([50, 120, 110, 180]);
    expect(span(r.doc, "c_c")).toEqual([120, 180, 0, 60]);
    expect(r.summary).toBe("added a 0.7 s dip to black between “A” and “B”: “A” (c_a) is now 2.3 s (was 2 s): 0.3 s of its tail handle; “B” (c_b) is now 2.3 s (was 2 s): it starts 0.3 s earlier (its head handle)");
  });

  it("extend without enough handle: the error says what each side has and the fixes", () => {
    // C (hive 0-60) has no head handle; B's tail is sunrise 180-240: 60 frames; ask 3 s
    const d = shots();
    d.clips = d.clips.map((c) => (c.id === "c_b" ? { ...c, in: 120, out: 230 } : c.id === "c_c" ? { ...c, start: 170, out: 60 } : c));
    const e = fail(applyBatch(d, [{ op: "transition", clip: "C", kind: "crossfade", duration: "1.5s", mode: "extend" }], ctx));
    expect(e.message).toBe(
      "Not enough source media for a 1.5 s crossfade without moving clips (mode \"extend\"): “B” (c_b) has 0.3 s after its out point and “C” (c_c) has 0 s before its in point (0.3 s together; it needs 1.5 s).",
    );
    expect(e.hint).toMatch(/^a duration of 10 frames or less fits; or mode "overlap" moves “C” \(c_c\)/);
  });

  it("no mode keeps the editor's rule (head handle, then tail, then pull)", () => {
    const r = ok(applyBatch(shots(), [{ op: "transition", clip: "C", kind: "crossfade", duration: 20 }], ctx));
    // C has no head handle: B's tail (sunrise 180-240) gives all 20 frames
    expect(span(r.doc, "c_b")).toEqual([60, 140, 120, 200]);
    expect(span(r.doc, "c_c")).toEqual([120, 180, 0, 60]);
    expect(r.summary).toBe('added a 0.7 s crossfade between “B” and “C”: “B” (c_b) is now 2.7 s (was 2 s): 0.7 s of its tail handle (mode "overlap" keeps every clip\'s length; removing the transition gives this back)');
  });
});

describe("titles stack instead of replacing (D3)", () => {
  it("a title over another goes on the next free overlay track (a new Titles 2), and says so", () => {
    const r = ok(applyBatch(shots(), [{ op: "title", text: "Hello", start: 0, duration: "2s", id: "c_t1" }, { op: "title", text: "World", start: "1s", duration: "2s", id: "c_t2" }], ctx));
    expect(clipById(r.doc, "c_t1")!.track).toBe("t_o1");
    const t2 = r.doc.tracks.find((t) => t.id === clipById(r.doc, "c_t2")!.track)!;
    expect(t2).toMatchObject({ kind: "overlay", name: "Titles 2" });
    expect(r.results[1].summary).toBe('added title “World” at 0:01 for 2 s and went on a new track Titles 2 (Titles is busy there with title “Hello” (c_t1); to replace it instead, use placement "overwrite")');
    // a third one at a free time stays on Titles; one more over both uses the existing Titles 2? no: it is taken, so Titles 3
    const r2 = ok(applyBatch(r.doc, [{ op: "title", text: "Late", start: "4s", duration: "1s", id: "c_t3" }, { op: "title", text: "Over", start: "1.5s", duration: "1s", id: "c_t4" }], ctx));
    expect(clipById(r2.doc, "c_t3")!.track).toBe("t_o1");
    expect(r2.doc.tracks.find((t) => t.id === clipById(r2.doc, "c_t4")!.track)!.name).toBe("Titles 3");
    // a free overlay track above is reused
    const r3 = ok(applyBatch(r.doc, [{ op: "title", text: "Later", start: "3.5s", duration: "1s", track: "Titles 2", id: "c_x" }, { op: "title", text: "Again", start: "0.2s", duration: "0.5s", id: "c_t5" }], ctx));
    expect(r3.doc.tracks.find((t) => t.id === clipById(r3.doc, "c_t5")!.track)!.name).toBe("Titles 2");
  });

  it('placement "overwrite" replaces what is there (the old behaviour)', () => {
    const r = ok(applyBatch(shots(), [{ op: "title", text: "Hello", duration: "2s", id: "c_t1" }, { op: "title", text: "World", duration: "2s", placement: "overwrite", id: "c_t2" }], ctx));
    expect(clipById(r.doc, "c_t1")).toBeUndefined();
    expect(clipById(r.doc, "c_t2")!.track).toBe("t_o1");
    expect(r.results[1].summary).toMatch(/\(also removed title “Hello” \(c_t1\)\)$/);
  });
});

describe("scenes follow clips through ripple trims (item 7)", () => {
  it("scenes_from_clips with crossfades, then sync-locked ripple trims: boundaries stay on the clips' starts", () => {
    let r = ok(
      applyBatch(
        doc([clip({ id: "c_1", start: 0, media: "m_sun", in: 0, out: 210 }), clip({ id: "c_2", start: 210, media: "m_sun", in: 0, out: 210 }), clip({ id: "c_3", start: 420, media: "m_sun", in: 0, out: 210 })]),
        [
          { op: "transition", clip: "c_2", kind: "crossfade", duration: 15, mode: "overlap" },
          { op: "transition", clip: "c_3", kind: "crossfade", duration: 15, mode: "overlap" },
          { op: "scenes_from_clips", track: "V1" },
        ],
        ctx,
      ),
    );
    const starts = (d: CutDoc) => ["c_1", "c_2", "c_3"].map((id) => clipById(d, id)!.start);
    const bounds = (d: CutDoc) => [...d.scenes].sort((a, b) => a.start - b.start).map((s) => s.start);
    expect(bounds(r.doc)).toEqual(starts(r.doc));
    r = ok(applyBatch(r.doc, ["c_1", "c_2", "c_3"].map((id) => ({ op: "trim", clip: id, edge: "end", by: "-1s", ripple: true })), { ...ctx, sync: true }));
    expect(starts(r.doc)).toEqual([0, 165, 330]);
    expect(bounds(r.doc)).toEqual([0, 165, 330]);
    expect(r.results[0].changes!.filter((c) => c.kind === "scene").map((c) => [c.id, c.after?.start, c.after?.end])).toHaveLength(3);
  });
});

describe("item 8: set_clip media, add_clip end, at, roll, the music bed", () => {
  it("set_clip media swaps the media keeping place, in point and fades; shorter media shortens the clip and says so", () => {
    const d = shots();
    d.clips = d.clips.map((c) => (c.id === "c_b" ? { ...c, fade_in: 10 } : c));
    let r = ok(applyBatch(d, [{ op: "set_clip", clips: ["B"], media: "hive-set.mp4" }], ctx));
    expect(clipById(r.doc, "c_b")).toMatchObject({ media: "m_hive", start: 60, in: 120, out: 180, fade_in: 10 });
    expect(r.summary).toBe("set “B” to media “hive-set.mp4”");
    r = ok(applyBatch(d, [{ op: "set_clip", clips: ["c_a"], media: "short" }], ctx));
    expect(clipById(r.doc, "c_a")).toMatchObject({ media: "m_short", in: 30, out: 45 });
    expect(r.summary).toBe("set “A” to media “short.mp4” (“short.mp4” is only 1.5 s long, so “A” (c_a) is now 0.5 s (was 2 s))");
    // an in point past the new media's end starts over at 0
    r = ok(applyBatch(d, [{ op: "set_clip", clips: ["c_b"], media: "m_short" }], ctx));
    expect(clipById(r.doc, "c_b")).toMatchObject({ in: 0, out: 45 });
  });

  it("set_clip media refuses titles, solids and the wrong kind; a typo says Did you mean with the id", () => {
    const r = ok(applyBatch(shots(), [{ op: "title", text: "Hi", id: "c_t" }], ctx));
    expect(fail(applyBatch(r.doc, [{ op: "set_clip", clips: ["c_t"], media: "m_sun" }], ctx)).message).toMatch(/is a title clip, not a media clip/);
    expect(fail(applyBatch(shots(), [{ op: "set_clip", clips: ["c_a"], media: "music.wav" }], ctx)).message).toBe("“music.wav” is audio; “A” (c_a) is on video track V1.");
    const e = fail(applyBatch(shots(), [{ op: "set_clip", clips: ["c_a"], media: "sunrse.mp4" }], ctx));
    expect(e).toMatchObject({ code: "not_found", path: "media", candidates: [{ id: "m_sun", label: "“sunrise.mp4”" }] });
    expect(e.message).toBe("No media “sunrse.mp4” in this cut. Did you mean “sunrise.mp4” (m_sun)?");
    expect(e.hint).toContain("media_list");
    expect(e.hint).not.toContain("get_media");
    // formatErrors numbers ops from 1 and doesn't repeat the suggestion
    const line = formatErrors([e]);
    expect(line.startsWith("op #1 (index 0, set_clip): No media “sunrse.mp4” in this cut. Did you mean “sunrise.mp4” (m_sun)?")).toBe(true);
    expect(line.match(/Did you mean/g)).toHaveLength(1);
  });

  it('add_clip end: "end" (the cut\'s end) and anchors; duration with a position says to use end', () => {
    let r = ok(applyBatch(shots(), [{ op: "add_clip", media: "music.wav", start: 0, end: "end", id: "c_m" }], ctx));
    expect(span(r.doc, "c_m")).toEqual([0, 180, 0, 180]);
    r = ok(applyBatch(shots(), [{ op: "add_clip", media: "music.wav", start: "1s", end: "clip:B:end", id: "c_m" }], ctx));
    expect(span(r.doc, "c_m")).toEqual([30, 120, 0, 90]);
    expect(fail(applyBatch(shots(), [{ op: "add_clip", media: "music.wav", duration: 30, end: "end" }], ctx)).message).toMatch(/one of out, duration or end/);
    const e = fail(applyBatch(shots(), [{ op: "add_clip", media: "music.wav", duration: "clip:B:end" }], ctx));
    expect(e).toMatchObject({ code: "bad_time" });
    expect(e.message).toContain('give it as end instead (end: "clip:B:end")');
    // trim to "end" and title end "end" work too
    r = ok(applyBatch(shots(), [{ op: "title", text: "Bye", start: "5s", end: "end", id: "c_bye" }, { op: "trim", clip: "c_a", edge: "end", to: "end" }], ctx));
    expect(span(r.doc, "c_bye")).toEqual([150, 180, 0, 30]);
  });

  it('"at" is "start" on add_clip, title and move; both at once is an error', () => {
    const r = ok(
      applyBatch(
        shots(),
        [
          { op: "add_clip", media: "logo.png", track: "V2", at: "1s", duration: "1s", id: "c_l" },
          { op: "title", text: "Hi", at: "2s", id: "c_t" },
          { op: "move", clips: ["c_l"], at: "3s" },
        ],
        ctx,
      ),
    );
    expect(clipById(r.doc, "c_l")!.start).toBe(90);
    expect(clipById(r.doc, "c_t")!.start).toBe(60);
    const e = fail(applyBatch(shots(), [{ op: "add_clip", media: "logo.png", at: "1s", start: "2s" }], ctx));
    expect(e).toMatchObject({ index: 0, op: "add_clip", path: "at" });
    expect(e.message).toMatch(/another name for "start"/);
  });

  it("roll: the error says how far it can roll each way and names same-named clips by id", () => {
    const d = doc([clip({ id: "c_1", start: 0, media: "m_sun", in: 200, out: 240 }), clip({ id: "c_2", start: 40, media: "m_sun", in: 35, out: 100 })]);
    const e = fail(applyBatch(d, [{ op: "roll", clip: "c_2", by: "+10f" }], ctx));
    expect(e.message).toBe("Couldn't roll the edit between “sunrise.mp4” (c_1) and “sunrise.mp4” (c_2) later: “sunrise.mp4” (c_1) has no more media after its out point. It can roll at most 0 frames later and 35 frames earlier (now at 0:01;10).");
    expect(e.hint).toBe('roll by between "-35f" and "+0f" (to 0:00;05–0:01;10)');
    const r = ok(applyBatch(d, [{ op: "roll", clip: "c_2", by: "-50f" }], ctx));
    expect(clipById(r.doc, "c_2")!.start).toBe(5);
    expect(r.summary).toMatch(/held by the media's length: at most 0 frames later, 35 frames earlier/);
  });

  it("a ripple that shortens the picture says when a music bed still runs past the new end", () => {
    const d = shots();
    d.clips.push(clip({ id: "c_music", track: "t_a1", start: 0, media: "m_music", in: 0, out: 180 }));
    const r = ok(applyBatch(d, [{ op: "trim", clip: "A", edge: "end", by: "-1s", ripple: true }, { op: "trim", clip: "B", edge: "end", by: "-1s", ripple: true }], { ...ctx, sync: true }));
    expect(r.results[0].summary).not.toContain("note:");
    expect(r.results[1].summary).toMatch(/\(note: A1 “music.wav” \(c_music\) still runs to 0:06, past the new end of V1 at 0:04; to end it there: \{"op": "trim", "clip": "c_music", "edge": "end", "to": "clip:c_c:end"\}\)$/);
    // trimming the music in the same batch: no note
    const r2 = ok(applyBatch(d, [{ op: "trim", clip: "A", edge: "end", by: "-1s", ripple: true }, { op: "trim", clip: "c_music", edge: "end", to: "clip:c_c:end" }], { ...ctx, sync: true }));
    expect(r2.summary).not.toContain("note:");
  });
});

describe("placement (D1)", () => {
  it("add_clip position + scale: a corner logo, summary says where", () => {
    const d = shots();
    const r = ok(applyBatch(d, [{ op: "add_clip", media: "logo.png", track: "V2", start: 0, duration: "3s", position: "top_right", scale: 0.15, id: "c_logo" }], ctx));
    const t = clipById(r.doc, "c_logo")!.transform!;
    expect(t).toEqual(presetTransform("top_right", { doc: d, size: layerSize(d, { fit: "contain", generator: null }, MEDIA[6]), scale: 0.15 }));
    expect(t.scale).toBe(0.15);
    expect(t.x).toBeGreaterThan(0.9);
    expect(t.y).toBeLessThan(0.15);
    expect(r.summary).toBe("added “logo.png” on V2 at 0:00 (3 s), top right, 15% size");
  });

  it("title position, transform, and the consistency checks", () => {
    let r = ok(applyBatch(shots(), [{ op: "title", text: "Top left", position: "top_left", margin: 0.05, id: "c_t" }], ctx));
    expect(clipById(r.doc, "c_t")!.transform!.x).toBeLessThan(0.5);
    expect(r.summary).toMatch(/^added title “Top left” at 0:00 for 3 s, top left, 100% size$/);
    r = ok(applyBatch(shots(), [{ op: "add_clip", solid: "#112233", track: "V2", start: 0, duration: 30, transform: { x: 0.25, scale: 0.5 }, id: "c_s" }], ctx));
    expect(clipById(r.doc, "c_s")!.transform).toEqual({ x: 0.25, y: 0.5, scale: 0.5 });
    expect(fail(applyBatch(shots(), [{ op: "title", text: "x", transform: { x: 0.1 }, position: "top" }], ctx)).message).toMatch(/transform, or position/);
    expect(fail(applyBatch(shots(), [{ op: "title", text: "x", margin: 0.1 }], ctx)).message).toMatch(/margin only goes with position/);
    expect(fail(applyBatch(shots(), [{ op: "add_clip", media: "music.wav", position: "top" }], ctx)).message).toMatch(/only apply to pictures/);
    expect(fail(applyBatch(shots(), [{ op: "title", text: "x", transform: { x: 2 } }], ctx)).path).toBe("transform.x");
  });

  it("set_clip: scale alone keeps the centre, position alone keeps the size, null removes it", () => {
    let r = ok(applyBatch(shots(), [{ op: "set_clip", clips: ["c_a"], transform: { x: 0.2, y: 0.3, scale: 0.5 } }], ctx));
    expect(r.summary).toBe("set “A” to centre at x 0.2, y 0.3, 50% size");
    r = ok(applyBatch(r.doc, [{ op: "set_clip", clips: ["c_a"], scale: 0.25 }], ctx));
    expect(clipById(r.doc, "c_a")!.transform).toEqual({ x: 0.2, y: 0.3, scale: 0.25 });
    expect(r.summary).toBe("set “A” to 25% size");
    r = ok(applyBatch(r.doc, [{ op: "set_clip", clips: ["c_a"], position: "bottom_right" }], ctx));
    expect(clipById(r.doc, "c_a")!.transform!.scale).toBe(0.25);
    expect(clipById(r.doc, "c_a")!.transform!.x).toBeGreaterThan(0.8);
    r = ok(applyBatch(r.doc, [{ op: "set_clip", clips: ["c_a"], transform: null }], ctx));
    expect(clipById(r.doc, "c_a")).not.toHaveProperty("transform");
    expect(r.summary).toBe("set “A” to full frame (no position)");
    const withSong = shots();
    withSong.clips.push(clip({ id: "c_song", track: "t_a1", start: 0, media: "m_music", in: 0, out: 90 }));
    expect(fail(applyBatch(withSong, [{ op: "set_clip", clips: ["c_song"], scale: 0.5 }], ctx)).message).toMatch(/audio track/);
  });
});

describe("gain_db and target_lufs (item 5)", () => {
  const bed = () => {
    const d = shots();
    d.clips.push(clip({ id: "c_music", track: "t_a1", start: 0, media: "m_music", in: 0, out: 180 }), clip({ id: "c_tone", track: "t_a1", start: 180, media: "m_quiet", in: 0, out: 30 }));
    return d;
  };

  it("gain_db sets the linear volume; volume goes up to 16", () => {
    let r = ok(applyBatch(bed(), [{ op: "set_clip", clips: ["c_music"], gain_db: -6 }], ctx));
    expect(clipById(r.doc, "c_music")!.volume).toBeCloseTo(0.5012, 4);
    expect(r.summary).toBe("set “music.wav” to volume −6 dB (0.5012×)");
    r = ok(applyBatch(bed(), [{ op: "set_clip", clips: ["c_music"], volume: 10 }], ctx));
    expect(clipById(r.doc, "c_music")!.volume).toBe(10);
    r = ok(applyBatch(bed(), [{ op: "add_clip", media: "music.wav", start: "end", duration: 30, gain_db: 6, id: "c_m2" }], ctx));
    expect(clipById(r.doc, "c_m2")!.volume).toBeCloseTo(1.9953, 4);
    expect(fail(applyBatch(bed(), [{ op: "set_clip", clips: ["c_music"], volume: 1, gain_db: 0 }], ctx)).message).toMatch(/one of volume, gain_db or target_lufs/);
  });

  it("target_lufs matches the measured loudness per clip; unmeasured, silent and soundless media are explained", () => {
    const r = ok(applyBatch(bed(), [{ op: "set_clip", clips: ["c_music", "c_a"], target_lufs: -18 }], ctx));
    expect(clipById(r.doc, "c_music")!.volume).toBeCloseTo(3.9811, 4); // -30 -> -18: +12 dB
    expect(clipById(r.doc, "c_a")!.volume).toBeCloseTo(1.9953, 4); // -24 -> -18: +6 dB
    expect(r.summary).toBe("set “music.wav” and “A” to volume for -18 LUFS (“music.wav” (c_music) 3.9811×, “A” (c_a) 1.9953×)");
    const one = ok(applyBatch(bed(), [{ op: "set_clip", clips: ["c_music"], target_lufs: -16 }], ctx));
    expect(one.summary).toBe("set “music.wav” to volume 5.0119× (+14 dB) for -16 LUFS (measured -30 LUFS)");
    expect(fail(applyBatch(bed(), [{ op: "set_clip", clips: ["c_c"], target_lufs: -16 }], ctx)).message).toMatch(/isn't measured yet/);
    expect(fail(applyBatch(bed(), [{ op: "set_clip", clips: ["c_tone"], target_lufs: -16 }], ctx)).message).toMatch(/is silent \(below -70 LUFS\)/);
    expect(fail(applyBatch(bed(), [{ op: "add_clip", media: "logo.png", track: "V2", target_lufs: -16 }], ctx)).message).toMatch(/has no sound/);
    const loud = ok(applyBatch(bed(), [{ op: "set_clip", clips: ["c_music"], target_lufs: 0 }], ctx));
    expect(loud.summary).toMatch(/capped at 16×: it reaches -5\.9 LUFS/);
  });

  it("a volume on something without sound gets a note", () => {
    const d = shots();
    d.clips.push(clip({ id: "c_m", track: "t_v2", start: 0, media: "m_mute", in: 0, out: 30 }));
    const r = ok(applyBatch(d, [{ op: "set_clip", clips: ["c_m"], volume: 0.5 }], ctx));
    expect(r.summary).toBe("set “silent-broll.mp4” to volume 50% (note: “silent-broll.mp4” (c_m) has no sound; volume does nothing there)");
  });
});

describe("letterbox notes (item 14) and per-op changes (item 6)", () => {
  it("add_clip says when fit contain letterboxes; fit cover and placed clips don't", () => {
    let r = ok(applyBatch(shots(), [{ op: "add_clip", media: "tall.mp4", track: "V2", start: 0, duration: 30, id: "c_tall" }], ctx));
    expect(r.summary).toBe('added “tall.mp4” on V2 at 0:00 (1 s) (1080×1920 in a 1920×1080 frame: letterboxed (fit contain); fit "cover" fills the frame)');
    r = ok(applyBatch(shots(), [{ op: "add_clip", media: "tall.mp4", track: "V2", start: 0, duration: 30, fit: "cover" }], ctx));
    expect(r.summary).not.toContain("letterboxed");
    r = ok(applyBatch(shots(), [{ op: "add_clip", media: "logo.png", track: "V2", start: 0, duration: 30, position: "top_left", scale: 0.2 }], ctx));
    expect(r.summary).not.toContain("letterboxed");
    r = ok(applyBatch(shots(), [{ op: "add_clip", media: "logo.png", track: "V2", start: 0, duration: 30 }], ctx));
    expect(r.summary).toBe('added “logo.png” on V2 at 0:00 (1 s) (512×512 in a 1920×1080 frame: letterboxed (fit contain); fit "cover" fills the frame; position and scale place it)');
    r = ok(applyBatch(shots(), [{ op: "set_clip", clips: ["c_a"], media: "tall.mp4" }], ctx));
    expect(r.summary).toContain("“A” (c_a): 1080×1920 in a 1920×1080 frame, letterboxed (fit contain)");
  });

  it("every op result lists its own changes; side effects name ids (insert's split-off tail)", () => {
    const r = ok(applyBatch(shots(), [{ op: "add_clip", media: "m_short", start: 30, mode: "insert", id: "c_ins" }, { op: "set_clip", clips: ["c_c"], volume: 0.5 }], ctx));
    expect(r.results[0].summary).toMatch(/^inserted “short.mp4” on V1 at 0:01 \(1\.5 s\) \(also trimmed “A” \(c_a\) to 1 s \(was 2 s\), split off “A” \(c_\w+\) and shifted “B” \(c_b\) and “C” \(c_c\)\)$/);
    const kinds = r.results[0].changes!.map((c) => `${c.action} ${c.id}`);
    expect(kinds).toEqual(expect.arrayContaining(["created c_ins", "trimmed c_a", "moved c_b", "moved c_c"]));
    expect(r.results[1].changes).toEqual([expect.objectContaining({ kind: "clip", id: "c_c", action: "changed", fields: [{ field: "volume", from: 1, to: 0.5 }] })]);
    const none = ok(applyBatch(shots(), [{ op: "set_track", track: "V1", muted: false }], ctx));
    expect(none.results[0].changes).toEqual([]);
  });
});

describe("a title box over letterbox bars (item 3 follow-up)", () => {
  /** a 1080×1080 cut with a 16:9 shot letterboxed on V1 (mcp2's case) */
  const square = (): CutDoc => ({ ...doc([clip({ id: "c_hive", start: 0, media: "m_hive", in: 0, out: 120, name: "hive" })]), width: 1080, height: 1080 });
  it("says so when the lower third reaches into the black bars, with the clip id and the fixes", () => {
    const r = ok(applyBatch(square(), [{ op: "title", text: "Ada Park", subtitle: "Site Lead", preset: "lower_third", start: 0 }], ctx));
    expect(r.summary).toContain("its box lies partly over the letterbox black under “hive” (c_hive)");
    expect(r.summary).toContain('fit "cover" on that clip');
  });
  it("is quiet when the box sits on the picture, or the clip fills the frame", () => {
    const centred = ok(applyBatch(square(), [{ op: "title", text: "Ada", start: 0 }], ctx));
    expect(centred.summary).not.toContain("letterbox");
    const filled = ok(applyBatch(square(), [{ op: "set_clip", clips: ["c_hive"], fit: "cover" }, { op: "title", text: "Ada Park", subtitle: "Site Lead", preset: "lower_third", start: 0 }], ctx));
    expect(filled.results[1].summary).not.toContain("letterbox");
  });
});
