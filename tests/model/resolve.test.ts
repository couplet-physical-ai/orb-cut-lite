import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildIndex,
  normalizeDoc,
  opaqueBackground,
  parseColor,
  fadeWeight,
  resolveFrame,
  seeded,
  sourceAt,
  transitionProgress,
  transitionRamps,
  upcoming,
  validateDoc,
  type Clip,
  type CutDoc,
  type FrameResolution,
} from "../../shared/model";
import { clip, doc, lookup, media } from "./helpers";

const M = lookup([media("m_a"), media("m_b"), media("m_img", { kind: "image", has_audio: false, duration_frames: null }), media("m_mus", { kind: "audio", mime: "audio/mpeg", width: null, height: null })]);
const kindOf = (id: string) => M(id);

const draws = (r: FrameResolution) => r.layers.flatMap((l) => l.draws);
const ids = (r: FrameResolution) => draws(r).map((d) => d.clipId);

describe("resolveFrame: basics", () => {
  const d = doc([clip({ id: "c_a", start: 10, in: 5, out: 35 })]);
  it("half-open clip ranges [start, end)", () => {
    expect(ids(resolveFrame(d, 9, kindOf))).toEqual([]);
    expect(ids(resolveFrame(d, 10, kindOf))).toEqual(["c_a"]);
    expect(ids(resolveFrame(d, 39, kindOf))).toEqual(["c_a"]);
    expect(ids(resolveFrame(d, 40, kindOf))).toEqual([]);
  });
  it("source frame = in + k * speed, time = that / fps", () => {
    const r = draws(resolveFrame(d, 12, kindOf))[0];
    expect(r).toMatchObject({ sourceFrame: 7, sourceFrameExact: 7, local: 2, opacity: 1, kind: "video", fit: "contain", role: "main", blend: "over" });
    expect(r.sourceTime).toBeCloseTo(7 / 30, 10);
  });
  it("speed scales source time and clamps to out-1", () => {
    const fast = doc([clip({ id: "c_f", start: 0, in: 0, out: 90, speed: 3 })]); // 30 frames long
    expect(draws(resolveFrame(fast, 10, kindOf))[0].sourceFrame).toBe(30);
    expect(draws(resolveFrame(fast, 29, kindOf))[0].sourceFrame).toBe(87);
    const slow = doc([clip({ id: "c_s", start: 0, in: 10, out: 20, speed: 0.25 })]); // 40 frames long
    const r = draws(resolveFrame(slow, 5, kindOf))[0];
    expect(r.sourceFrameExact).toBe(11.25);
    expect(r.sourceFrame).toBe(11);
    expect(draws(resolveFrame(slow, 39, kindOf))[0].sourceFrame).toBe(19);
    expect(sourceAt({ fps: 30 }, clip({ id: "x", start: 0, in: 0, out: 3, speed: 4 }), 5).frame).toBe(2);
  });
  it("layers stack bottom (track 0) to top; audio tracks are not drawn", () => {
    const d2 = doc([clip({ id: "c_v1", start: 0 }), clip({ id: "c_v2", start: 0, track: "t_v2" }), clip({ id: "c_t", start: 0, track: "t_o1", media: null, generator: { kind: "title", text: "Hi" } }), clip({ id: "c_au", start: 0, track: "t_a1", media: "m_mus" })]);
    const r = resolveFrame(d2, 5, kindOf);
    expect(r.layers.map((l) => l.trackId)).toEqual(["t_v1", "t_v2", "t_o1"]);
    expect(ids(r)).toEqual(["c_v1", "c_v2", "c_t"]);
    expect(draws(r)[2]).toMatchObject({ kind: "generator", generator: { kind: "title", text: "Hi" }, mediaId: null });
    expect(r.audio.map((a) => a.clipId)).toEqual(["c_v1", "c_v2", "c_au"]);
  });
  it("hidden tracks are off (picture, sound, duration); muted tracks are seen not heard", () => {
    const base = doc([clip({ id: "c_v1", start: 0 }), clip({ id: "c_v2", start: 0, out: 90, track: "t_v2" })]);
    const hidden: CutDoc = { ...base, tracks: base.tracks.map((t) => (t.id === "t_v2" ? { ...t, hidden: true } : t)) };
    const r = resolveFrame(hidden, 5, kindOf);
    expect(ids(r)).toEqual(["c_v1"]);
    expect(r.audio.map((a) => a.clipId)).toEqual(["c_v1"]);
    expect(r.duration).toBe(30);
    const muted: CutDoc = { ...base, tracks: base.tracks.map((t) => (t.id === "t_v2" ? { ...t, muted: true } : t)) };
    const m = resolveFrame(muted, 5, kindOf);
    expect(ids(m)).toEqual(["c_v1", "c_v2"]);
    expect(m.audio.map((a) => a.clipId)).toEqual(["c_v1"]);
  });
  it("images draw without sound; video without audio is silent; audio media never draws", () => {
    const d2 = doc([clip({ id: "c_i", start: 0, media: "m_img" }), clip({ id: "c_m", start: 0, media: "m_mus", track: "t_v2" })]);
    const r = resolveFrame(d2, 3, kindOf);
    // as orb cut render: audio media on a video track is heard, and the layers below it show
    expect(draws(r).map((x) => [x.clipId, x.kind])).toEqual([["c_i", "image"]]);
    expect(r.audio.map((a) => a.clipId)).toEqual(["c_m"]);
    const silent = lookup([media("m_a", { has_audio: false })]);
    expect(resolveFrame(doc([clip({ id: "c_a", start: 0 })]), 0, silent).audio).toEqual([]);
  });
  it("unknown media is a 'missing' draw (offline slate) with no sound", () => {
    const r = resolveFrame(doc([clip({ id: "c_x", start: 0, media: "m_gone" })]), 0, kindOf);
    expect(draws(r)[0].kind).toBe("missing");
    expect(r.audio).toEqual([]);
  });
  it("opacity and volume multiply in; fit passes through", () => {
    const d2 = doc([clip({ id: "c_a", start: 0, opacity: 0.5, volume: 0.8, fit: "cover" })]);
    const r = resolveFrame(d2, 3, kindOf);
    expect(draws(r)[0]).toMatchObject({ opacity: 0.5, fit: "cover" });
    expect(r.audio[0].gain).toBeCloseTo(0.8);
  });
  it("reports the scene and chapter at the frame", () => {
    const d2 = doc([], {
      scenes: [
        { id: "s_1", name: "One", start: 0, end: 10, color: "#fff" },
        { id: "s_2", name: "Two", start: 20, end: 30, color: "#fff" },
      ],
      chapters: [{ id: "ch_1", name: "Act", scenes: ["s_2"], color: "#f00" }],
    });
    expect(resolveFrame(d2, 5).scene?.id).toBe("s_1");
    expect(resolveFrame(d2, 5).chapter).toBeNull();
    expect(resolveFrame(d2, 15).scene).toBeNull();
    expect(resolveFrame(d2, 25).chapter?.id).toBe("ch_1");
    expect(resolveFrame(d2, 30).scene).toBeNull();
  });
  it("background comes from the doc", () => {
    expect(resolveFrame(doc([], { background: "#112233" }), 0).background).toBe("#112233");
  });
});

describe("resolveFrame: fades", () => {
  it("fade in: first frame transparent, linear k/N", () => {
    const d = doc([clip({ id: "c_a", start: 100, fade_in: 4 })]);
    const op = [100, 101, 102, 103, 104, 110].map((f) => draws(resolveFrame(d, f, kindOf))[0].opacity);
    expect(op).toEqual([0, 0.25, 0.5, 0.75, 1, 1]);
  });
  it("fade out: (dur - k)/N, so the last frame is at 1/N (ffmpeg's fade=t=out)", () => {
    const d = doc([clip({ id: "c_a", start: 0, fade_out: 4 })]); // [0, 30)
    const op = [20, 25, 26, 27, 28, 29].map((f) => draws(resolveFrame(d, f, kindOf))[0].opacity);
    expect(op).toEqual([1, 1, 1, 0.75, 0.5, 0.25]);
  });
  it("audio gain follows the fades", () => {
    const d = doc([clip({ id: "c_a", start: 0, fade_in: 10, volume: 0.5 })]);
    expect(resolveFrame(d, 5, kindOf).audio[0].gain).toBeCloseTo(0.25);
  });
  it("fadeWeight multiplies overlapping fades and caps them at the clip's length", () => {
    expect(fadeWeight({ fade_in: 10, fade_out: 10 }, 5, 10)).toBeCloseTo(0.5 * 0.5);
    expect(fadeWeight({ fade_in: 40, fade_out: 0 }, 5, 10)).toBeCloseTo(0.5);
  });
});

describe("resolveFrame: transitions", () => {
  // A [0,60), B [50,110) with a 10-frame crossfade
  const d = doc([clip({ id: "c_a", start: 0, out: 60 }), clip({ id: "c_b", start: 50, media: "m_b", in: 0, out: 60, transition_in: { kind: "crossfade", frames: 10 } })]);
  it("is valid", () => expect(validateDoc(d).ok).toBe(true));
  it("progress p = j / D across the overlap", () => {
    expect(transitionProgress(0, 10)).toBe(0);
    expect(transitionProgress(5, 10)).toBe(0.5);
    expect(transitionProgress(9, 10)).toBeCloseTo(0.9);
  });
  it("crossfade: outgoing as it is, incoming over it at alpha j/D; sound (1 - p, p)", () => {
    expect(ids(resolveFrame(d, 49, kindOf))).toEqual(["c_a"]);
    for (let f = 50; f < 60; f++) {
      const r = resolveFrame(d, f, kindOf);
      const [a, b] = draws(r);
      const p = (f - 50) / 10;
      expect([a.clipId, b.clipId]).toEqual(["c_a", "c_b"]);
      expect(a).toMatchObject({ role: "outgoing", blend: "over", opacity: 1, brightness: 1 });
      expect(b).toMatchObject({ role: "incoming", blend: "over", brightness: 1 });
      expect(b.opacity).toBeCloseTo(p, 10);
      expect(a.transition?.progress).toBeCloseTo(p, 10);
      expect(r.audio.map((x) => +x.gain.toFixed(10))).toEqual([+(1 - p).toFixed(10), +p.toFixed(10)]);
    }
    expect(ids(resolveFrame(d, 60, kindOf))).toEqual(["c_b"]);
    // the outgoing clip keeps playing its own source through the overlap
    expect(draws(resolveFrame(d, 55, kindOf))[0].sourceFrame).toBe(55);
    expect(draws(resolveFrame(d, 55, kindOf))[1].sourceFrame).toBe(5);
  });
  it("dip to black: A darkens over the first half, then only B, brightening", () => {
    const dip: CutDoc = { ...d, clips: d.clips.map((c) => (c.id === "c_b" ? { ...c, transition_in: { kind: "dip_black", frames: 10 } } : c)) };
    const at = (f: number) => draws(resolveFrame(dip, f, kindOf)).map((x) => [x.clipId, +x.brightness.toFixed(4), x.opacity]);
    expect(at(50)).toEqual([["c_a", 1, 1]]);
    expect(at(52)).toEqual([["c_a", 0.6, 1]]);
    expect(at(54)).toEqual([["c_a", 0.2, 1]]);
    expect(at(55)).toEqual([["c_b", 0, 1]]);
    expect(at(57)).toEqual([["c_b", 0.4, 1]]);
    expect(at(60)).toEqual([["c_b", 1, 1]]);
    expect(resolveFrame(dip, 52, kindOf).audio.map((x) => [x.clipId, +x.gain.toFixed(4)])).toEqual([["c_a", 0.6]]);
    expect(transitionRamps("dip_black", 0, 1)).toMatchObject({ out: { visible: false }, in: { visible: true, brightness: 0 } });
  });
  it("uses the actual overlap when it is shorter than declared", () => {
    const short: CutDoc = { ...d, clips: d.clips.map((c) => (c.id === "c_b" ? { ...c, start: 56 } : c)) }; // overlap 4, declared 10
    expect(draws(resolveFrame(short, 58, kindOf))[1].opacity).toBeCloseTo(2 / 4);
  });
  it("fades and transitions multiply", () => {
    const f: CutDoc = { ...d, clips: d.clips.map((c) => (c.id === "c_b" ? { ...c, opacity: 0.5 } : c)) };
    const [, b] = draws(resolveFrame(f, 55, kindOf));
    expect(b.opacity).toBeCloseTo(0.5 * 0.5);
  });
});

/**
 * The CLI renderer's pixel tests (tests/test_cut_render.py, real ffmpeg renders of solid-colour
 * clips) composited from resolveFrame: same frames, same values (±2 for rounding/yuv).
 */
describe("resolveFrame agrees with `orb cut render`", () => {
  type RGB = [number, number, number];
  const hex = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as RGB;
  const PAL: RGB[] = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [0, 255, 255], [255, 0, 255]];
  const COLOR: Record<string, RGB | ((srcFrame: number) => RGB)> = {
    m_red: PAL[0], m_lime: PAL[1], m_blue: PAL[2],
    m_pal: (n) => PAL[Math.floor(n / 5) % 6], // the renderer's test pattern: a colour per 5 frames
  };
  const pixel = (d: CutDoc, f: number): RGB => {
    let out = hex(d.background);
    for (const L of resolveFrame(d, f, () => ({ kind: "video", has_audio: true })).layers)
      for (const x of L.draws) {
        const c = COLOR[x.mediaId!];
        const rgb = (typeof c === "function" ? c(x.sourceFrame) : c).map((v) => v * x.brightness);
        out = out.map((o, i) => o * (1 - x.opacity) + rgb[i] * x.opacity) as RGB;
      }
    return out.map(Math.round) as RGB;
  };
  const near = (a: RGB, b: RGB) => a.every((v, i) => Math.abs(v - b[i]) <= 2);
  const mk = (bg: string, clips: (Partial<Clip> & Pick<Clip, "id" | "start">)[]) => ({ ...doc(clips.map((c) => clip({ in: 0, ...c }))), background: bg });
  const check = (d: CutDoc, expect_: Record<number, RGB>) => {
    expect(validateDoc(d).errors).toEqual([]);
    const bad = Object.entries(expect_).filter(([n, want]) => !near(pixel(d, +n), want)).map(([n, want]) => ({ n, got: pixel(d, +n), want }));
    expect(bad).toEqual([]);
  };

  it("test_pixels_layering_trims_speed_crossfade", () => {
    const d = mk("#336699", [
      { id: "c1", track: "t_v1", media: "m_red", start: 0, out: 30 },
      { id: "c2", track: "t_v1", media: "m_lime", start: 20, out: 30, transition_in: { kind: "crossfade", frames: 10 } },
      { id: "c3", track: "t_v2", media: "m_blue", start: 60, out: 20 },
      { id: "c4", track: "t_v1", media: "m_pal", start: 70, in: 7, out: 37, speed: 2 },
    ]);
    check(d, { 0: PAL[0], 19: PAL[0], 20: PAL[0], 25: [128, 128, 0], 29: [26, 230, 0], 30: PAL[1], 49: PAL[1], 50: [0x33, 0x66, 0x99], 59: [0x33, 0x66, 0x99], 60: PAL[2], 79: PAL[2], 80: PAL[5], 81: PAL[5], 82: PAL[0], 83: PAL[0], 84: PAL[1] });
    expect(buildIndex(d).duration).toBe(85);
  });
  it("test_dip_to_black_fades_and_opacity", () => {
    const d = mk("#000000", [
      { id: "a", track: "t_v1", media: "m_red", start: 0, out: 30 },
      { id: "b", track: "t_v1", media: "m_lime", start: 20, out: 30, transition_in: { kind: "dip_black", frames: 10 } },
      { id: "c", track: "t_v1", media: "m_blue", start: 60, out: 20, fade_in: 10, fade_out: 4 },
      { id: "d", track: "t_v1", media: "m_red", start: 80, out: 10 },
      { id: "e", track: "t_v2", media: "m_lime", start: 80, out: 10, opacity: 0.5 },
    ]);
    check(d, { 19: PAL[0], 20: PAL[0], 22: [153, 0, 0], 24: [51, 0, 0], 25: [0, 0, 0], 27: [0, 102, 0], 30: PAL[1], 49: PAL[1], 55: [0, 0, 0], 60: [0, 0, 0], 65: [0, 0, 128], 70: PAL[2], 76: PAL[2], 77: [0, 0, 191], 79: [0, 0, 64], 85: [128, 128, 0] });
  });
  it("test_trims_and_speeds_hit_exact_source_frames", () => {
    const d = mk("#000000", [
      { id: "a", track: "t_v1", media: "m_pal", start: 0, in: 7, out: 37 },
      { id: "b", track: "t_v1", media: "m_pal", start: 30, in: 0, out: 10, speed: 0.5 },
      { id: "c", track: "t_v1", media: "m_pal", start: 50, in: 0, out: 30, speed: 1.5 },
      { id: "d", track: "t_v1", media: "m_pal", start: 70, in: 3, out: 15, speed: 4 },
    ]);
    expect(buildIndex(d).duration).toBe(73);
    const want: Record<number, RGB> = {};
    const idx = (n: number) => PAL[Math.floor(n / 5) % 6];
    for (let t = 0; t < 30; t++) want[t] = idx(7 + t);
    for (let i = 0; i < 20; i++) {
      want[30 + i] = idx(Math.floor(i * 0.5));
      want[50 + i] = idx(Math.floor(i * 1.5));
    }
    for (let i = 0; i < 3; i++) want[70 + i] = idx(3 + 4 * i);
    check(d, want);
  });
});

describe("resolveFrame: index + horizon", () => {
  it("an index gives the same answers as the doc for every frame", () => {
    const rnd = seeded(7);
    const clips = [];
    let t = 0;
    for (let i = 0; i < 30; i++) {
      const len = 5 + Math.floor(rnd() * 40);
      clips.push(clip({ id: `c_${i}`, start: t, in: 0, out: len, track: i % 3 === 0 ? "t_v2" : "t_v1" }));
      t += i % 3 === 0 ? 0 : len;
    }
    const d = doc(clips.filter((c, i, all) => all.findIndex((o) => o.track === c.track && o.start === c.start) === i));
    const ix = buildIndex(d);
    for (let f = 0; f < ix.duration + 5; f += 3) expect(resolveFrame(ix, f, kindOf)).toStrictEqual(resolveFrame(d, f, kindOf));
  });
  it("matches a brute-force reference on random valid docs", () => {
    for (let seed = 1; seed < 40; seed++) {
      const rnd = seeded(seed);
      const clips = [];
      for (const track of ["t_v1", "t_v2", "t_a1"]) {
        let t = Math.floor(rnd() * 20);
        for (let i = 0; i < 6; i++) {
          const len = 10 + Math.floor(rnd() * 30);
          const D = i > 0 && rnd() < 0.4 ? 1 + Math.floor(rnd() * 4) : 0;
          clips.push(clip({ id: `c_${track}_${i}`, track, start: t - D, in: 0, out: len, transition_in: D ? { kind: rnd() < 0.5 ? "crossfade" : "dip_black", frames: D } : null }));
          t = t - D + len + (rnd() < 0.3 ? Math.floor(rnd() * 15) : 0);
        }
      }
      const d = doc(clips);
      expect(validateDoc(d).errors).toEqual([]);
      const ix = buildIndex(d);
      for (let f = 0; f < ix.duration; f++) {
        const r = resolveFrame(ix, f, kindOf);
        for (const track of ["t_v1", "t_v2"]) {
          const active = d.clips.filter((c) => c.track === track && c.start <= f && f < c.start + (c.out - c.in)).sort((a, b) => a.start - b.start);
          const got = r.layers.find((l) => l.trackId === track)!.draws.map((x) => x.clipId);
          // a dip to black shows one side at a time: the outgoing over the first half
          const shown = active.length === 2 && active[1].transition_in?.kind === "dip_black" ? [f - active[1].start < Math.floor((active[0].start + active[0].out - active[1].start) / 2) ? active[0] : active[1]] : active;
          expect(got).toEqual(shown.map((c) => c.id));
          const ds = r.layers.find((l) => l.trackId === track)!.draws;
          if (active.length === 2 && active[1].transition_in?.kind === "crossfade") {
            expect(ds[0].opacity).toBe(1);
            expect(ds[1].opacity).toBeCloseTo((f - active[1].start) / (active[0].start + active[0].out - active[1].start), 10);
          }
        }
      }
    }
  });
  it("upcoming lists the clip starts the preview should pre-roll", () => {
    const d = doc([clip({ id: "c_a", start: 0 }), clip({ id: "c_b", start: 30 }), clip({ id: "c_c", start: 60, track: "t_v2" })]);
    expect(upcoming(buildIndex(d), 20, 45).map((u) => u.clip.id)).toEqual(["c_b", "c_c"]);
    expect(upcoming(buildIndex(d), 30, 10).map((u) => u.clip.id)).toEqual([]);
  });
});

describe("resolveFrame: parity with orb/cut/render.py (fixtures/cut-resolve-parity.json)", () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/cut-resolve-parity.json", import.meta.url), "utf8")) as {
    frames: { name: string; doc: unknown; expect: Record<string, string[]> }[];
    backgrounds: { background: string; expect: string }[];
  };
  for (const c of fx.frames) {
    it(c.name, () => {
      const d = normalizeDoc(c.doc);
      for (const [f, want] of Object.entries(c.expect)) expect([f, ids(resolveFrame(d, Number(f), kindOf))]).toEqual([f, want]);
    });
  }
  it("the background is parsed as parse_color does and made opaque", () => {
    for (const b of fx.backgrounds) {
      expect([b.background, opaqueBackground(b.background)]).toEqual([b.background, b.expect]);
      expect([b.background, resolveFrame(doc([], { background: b.background }), 0).background]).toEqual([b.background, b.expect]);
    }
  });
  it("parseColor keeps alpha and falls back", () => {
    expect(parseColor("#ff721280")).toEqual([255, 114, 18, 128 / 255]);
    expect(parseColor("rgba(0,0,0,.5)")).toEqual([0, 0, 0, 0.5]);
    expect(parseColor("rgba(0,0,0,50%)")).toEqual([0, 0, 0, 0.5]);
    expect(parseColor("rgb(300, -4, 0x10)", [1, 2, 3, 1])).toEqual([1, 2, 3, 1]);
    expect(parseColor("rgb(300, -4, 10)")).toEqual([255, 0, 10, 1]);
    expect(parseColor(undefined, [9, 9, 9, 1])).toEqual([9, 9, 9, 1]);
  });
});
