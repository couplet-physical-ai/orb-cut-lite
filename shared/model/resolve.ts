/**
 * `resolveFrame(doc, frame)`: what the sequence shows and plays at one timeline frame. The
 * preview engine draws exactly this, and it is the same picture the CLI renderer
 * (`orb cut render`, orb/cut/render.py `plan`) produces: its fades and transitions are ffmpeg
 * `fade` ramps, which the formulas below reproduce frame for frame (tests/cut-resolve.test.ts
 * checks the pixel values tests/test_cut_render.py asserts on real renders). Everything is
 * integer frames at doc.fps; k = frame - clip.start is the clip-local frame.
 *
 * Layers
 * - Visual tracks (video, overlay) are layers, bottom (track index 0) to top, over a full-frame
 *   `doc.background`. Audio tracks are not drawn. A hidden track is off entirely (not drawn,
 *   not heard, not counted in the duration). A muted track is drawn but not heard.
 * - A clip covers [start, start + round((out - in) / speed)).
 *
 * Source time (what frame of the media to show)
 * - sourceFrameExact = in + k * speed; sourceTime = sourceFrameExact / doc.fps seconds;
 *   sourceFrame = min(out - 1, floor(sourceFrameExact + 1e-9)). (in/out are doc frames.)
 *   Images and generators ignore it.
 *
 * Opacity of a draw = clip.opacity x fades x transition alpha (ffmpeg `fade` ramps, N = the
 * fade's length capped at the clip's, dur = the clip's length):
 * - fade_in N  : clamp(k / N, 0, 1)             (first frame fully transparent)
 * - fade_out N : clamp((dur - k) / N, 0, 1)     (last frame at 1/N)
 * - transitions: the incoming clip B with transition_in overlaps the outgoing clip A for
 *   D = end(A) - start(B) frames (the actual overlap, <= transition_in.frames). For a frame
 *   in the window, j = frame - start(B) in 0..D-1:
 *     crossfade: A drawn as it is, then B over it with alpha j / D (so the first frame of the
 *                window is all A); sound: A at 1 - j/D, B at j/D.
 *     dip_black: h = floor(D / 2). While j < h only A is drawn (and heard), its brightness
 *                (and gain) 1 - j/h; from j = h only B, brightness (and gain) (j - h)/(D - h).
 *                Brightness darkens the colour, not the alpha: a dip on an overlay track goes
 *                to black too.
 * - fit: contain (letterbox, centred) | cover (fill + crop, centred) | fill (stretch).
 * - transform (cut-lite, shared/model/transform.ts): null = the full-frame layout above, exactly.
 *   Else the layer (the picture fitted by `fit`, a solid's full frame, a title's text block) is
 *   scaled by `scale` about its centre and its centre placed at (x * width, y * height); a title's
 *   block is laid out as without a transform (its `align` picks the look), then centred and scaled.
 * - Audio media on a visual track draws nothing (it is heard); media not known here is a
 *   "missing" draw (the offline slate).
 * - Generators: only the kinds the CLI draws (RENDERED_GENERATORS: title, solid) are drawn; a
 *   clip with any other generator kind (or none) is left out, as render.py `plan` leaves it out.
 * - The background is always opaque: `doc.background` parsed as orb/cut/doc.py `parse_color`
 *   does (black when it can't be parsed), its alpha dropped (render.py `_Ctx.bg`).
 *
 * Audio = every clip on a non-hidden, non-muted track whose media has audio (video clips with
 * audio included; generators and images have none), gain = volume x fades x transition gain.
 */
import { sceneAt, chapterOfScene, sequenceDuration } from "./doc";
import { clampTransform } from "./transform";
import { clipDuration, isVisualTrack, type Chapter, type Clip, type ClipTransform, type CutDoc, type CutMedia, type Fit, type Generator, type Scene, type TransitionKind } from "./types";

export type DrawKind = "video" | "image" | "generator" | "missing";

export interface Draw {
  clipId: string;
  trackId: string;
  kind: DrawKind;
  mediaId: string | null;
  generator: Generator | null;
  /** exact source position in doc frames (fractional at speed != 1) */
  sourceFrameExact: number;
  sourceFrame: number;
  /** seconds into the media file */
  sourceTime: number;
  speed: number;
  /** final alpha 0..1 (opacity x fades x transition alpha) */
  opacity: number;
  /** colour multiplier 0..1 (dip to black); 1 otherwise */
  brightness: number;
  /** compositing: always "over" for orb-cut/1 ("add" is reserved for generators that mix) */
  blend: "over" | "add";
  fit: Fit;
  /** where the layer sits and its size (defaults filled in, clamped); null = full frame (no transform) */
  transform: ClipTransform | null;
  /** clip-local frame */
  local: number;
  role: "main" | "outgoing" | "incoming";
  transition: { kind: TransitionKind; progress: number } | null;
}

export interface LayerResolution {
  trackId: string;
  trackIndex: number;
  /** drawn in order (outgoing first) */
  draws: Draw[];
}

export interface AudioDraw {
  clipId: string;
  trackId: string;
  mediaId: string;
  sourceTime: number;
  speed: number;
  gain: number;
}

export interface FrameResolution {
  frame: number;
  duration: number;
  background: string;
  layers: LayerResolution[];
  audio: AudioDraw[];
  scene: Scene | null;
  chapter: Chapter | null;
}

export type MediaKindOf = (mediaId: string) => Pick<CutMedia, "kind" | "has_audio"> | undefined;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** generator kinds both renderers draw (render.py `plan`); any other kind is left out */
export const RENDERED_GENERATORS: ReadonlySet<string> = new Set(["title", "solid"]);

export type RGBA = [r: number, g: number, b: number, a: number];

const NAMED_COLORS: Record<string, RGBA> = {
  black: [0, 0, 0, 1],
  white: [255, 255, 255, 1],
  transparent: [0, 0, 0, 0],
  red: [255, 0, 0, 1],
  green: [0, 128, 0, 1],
  blue: [0, 0, 255, 1],
  gray: [128, 128, 128, 1],
  grey: [128, 128, 128, 1],
};
const HEX_COLOR = /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const FUNC_COLOR = /^rgba?\(\s*([^)]*)\)$/i;
const NUM = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** Python's round(): halves to even */
function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function pyFloat(p: string): number | null {
  return NUM.test(p) ? Number(p) : null;
}

/**
 * orb/cut/doc.py `parse_color`: '#fff', '#ff7212', '#ff721280', 'rgb(…)', 'rgba(0,0,0,.5)', a few
 * names -> [r, g, b, a 0..1], or `fallback` when the text is not one of those.
 */
export function parseColor(text: string | null | undefined, fallback: RGBA = [0, 0, 0, 1]): RGBA {
  if (text == null) return fallback;
  const t = String(text).trim();
  const named = NAMED_COLORS[t.toLowerCase()];
  if (named) return [...named] as RGBA;
  let m = HEX_COLOR.exec(t);
  if (m) {
    let h = m[1];
    if (h.length <= 4) h = [...h].map((ch) => ch + ch).join("");
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    return [r, g, b, h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
  }
  m = FUNC_COLOR.exec(t);
  if (m) {
    const parts = m[1].trim().split(/[,\s/]+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 3 || parts.length === 4) {
      const num = (p: string, pct: number) => {
        const v = pyFloat(p.endsWith("%") ? p.slice(0, -1) : p);
        return v == null ? null : p.endsWith("%") ? v * pct : v;
      };
      const rgb = parts.slice(0, 3).map((p) => num(p, 2.55));
      const a = parts.length === 4 ? num(parts[3], 0.01) : 1;
      if (rgb.every((v) => v != null) && a != null) {
        const [r, g, b] = rgb.map((v) => Math.max(0, Math.min(255, roundHalfEven(v as number))));
        return [r, g, b, clamp01(a)];
      }
    }
  }
  return fallback;
}

/** the background as the CLI renders it: `doc.background` parsed, made opaque, as #rrggbb */
export function opaqueBackground(background: string | null | undefined): string {
  const [r, g, b] = parseColor(background, [0, 0, 0, 1]);
  return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
}

/** the product of a clip's fades at clip-local frame k (as the CLI's `fade` filters) */
export function fadeWeight(c: Pick<Clip, "fade_in" | "fade_out">, k: number, dur: number): number {
  let w = 1;
  const fi = Math.min(c.fade_in || 0, dur);
  const fo = Math.min(c.fade_out || 0, dur);
  if (fi > 0) w *= clamp01(k / fi);
  if (fo > 0) w *= clamp01((dur - k) / fo);
  return w;
}

/** how far through a D-frame transition window frame j (0..D-1) is: j / D */
export function transitionProgress(j: number, D: number): number {
  return D > 0 ? clamp01(j / D) : 1;
}

/** one side of a transition at a frame: drawn/heard at all, its alpha, brightness and gain */
export interface TransitionSide {
  visible: boolean;
  alpha: number;
  brightness: number;
  gain: number;
}

/** the outgoing and incoming sides at window frame j of D (see the header for the rules) */
export function transitionRamps(kind: TransitionKind, j: number, D: number): { out: TransitionSide; in: TransitionSide } {
  const off: TransitionSide = { visible: false, alpha: 0, brightness: 0, gain: 0 };
  if (kind === "dip_black") {
    const h = Math.floor(D / 2);
    if (j < h) {
      const b = clamp01(1 - j / h);
      return { out: { visible: true, alpha: 1, brightness: b, gain: b }, in: off };
    }
    const b = clamp01((j - h) / (D - h));
    return { out: off, in: { visible: true, alpha: 1, brightness: b, gain: b } };
  }
  const p = transitionProgress(j, D);
  return { out: { visible: true, alpha: 1, brightness: 1, gain: 1 - p }, in: { visible: true, alpha: p, brightness: 1, gain: p } };
}

export function sourceAt(doc: Pick<CutDoc, "fps">, c: Clip, frame: number): { exact: number; frame: number; time: number } {
  const k = frame - c.start;
  const exact = c.in + k * (c.speed || 1);
  return { exact, frame: Math.min(c.out - 1, Math.floor(exact + 1e-9)), time: exact / doc.fps };
}

/** clips per track sorted by start; build once per doc and reuse for many frames */
export interface ResolveIndex {
  doc: CutDoc;
  byTrack: Map<string, { clip: Clip; start: number; end: number }[]>;
  duration: number;
}

export function buildIndex(doc: CutDoc): ResolveIndex {
  const byTrack = new Map<string, { clip: Clip; start: number; end: number }[]>();
  for (const t of doc.tracks) byTrack.set(t.id, []);
  for (const c of doc.clips) {
    const l = byTrack.get(c.track);
    if (!l) continue;
    l.push({ clip: c, start: c.start, end: c.start + clipDuration(c) });
  }
  for (const l of byTrack.values()) l.sort((a, b) => a.start - b.start || a.end - b.end);
  return { doc, byTrack, duration: sequenceDuration(doc) };
}

/** the (at most two) clips active at `frame` on one track, by start */
function activeOn(list: { clip: Clip; start: number; end: number }[], frame: number): { clip: Clip; start: number; end: number }[] {
  // binary search the last clip starting at or before frame
  let lo = 0;
  let hi = list.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].start <= frame) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const out: { clip: Clip; start: number; end: number }[] = [];
  for (let i = idx; i >= 0 && i >= idx - 3; i--) if (list[i].end > frame) out.unshift(list[i]);
  return out.slice(-2);
}

/** a clip's transform for drawing: null when it has none (a non-object counts as none) */
export function drawTransform(c: Pick<Clip, "transform">): ClipTransform | null {
  const t = c.transform as unknown;
  return t && typeof t === "object" && !Array.isArray(t) ? clampTransform(t as Partial<ClipTransform>) : null;
}

/** what a clip on a visual track draws; null: nothing (audio media there is heard, not seen, as the CLI renders it) */
function drawKind(c: Clip, media?: MediaKindOf): DrawKind | null {
  if (c.media == null) return c.generator && RENDERED_GENERATORS.has(c.generator.kind) ? "generator" : null;
  const m = media?.(c.media);
  if (!m) return media ? "missing" : "video";
  return m.kind === "image" ? "image" : m.kind === "video" ? "video" : m.kind === "audio" ? null : "missing";
}

function hasAudio(c: Clip, media?: MediaKindOf): boolean {
  if (c.media == null) return false;
  const m = media?.(c.media);
  if (!m) return !media; // without media info, assume video with audio
  if (m.kind === "audio") return true;
  if (m.kind === "image") return false;
  return m.has_audio !== false;
}

export function resolveFrame(docOrIndex: CutDoc | ResolveIndex, frame: number, media?: MediaKindOf): FrameResolution {
  const ix = "byTrack" in docOrIndex ? docOrIndex : buildIndex(docOrIndex);
  const doc = ix.doc;
  const layers: LayerResolution[] = [];
  const audio: AudioDraw[] = [];
  doc.tracks.forEach((t, ti) => {
    if (t.hidden) return;
    const list = ix.byTrack.get(t.id) ?? [];
    const act = activeOn(list, frame);
    const visual = isVisualTrack(t);
    const draws: Draw[] = [];
    const FULL: TransitionSide = { visible: true, alpha: 1, brightness: 1, gain: 1 };
    const weights: { e: { clip: Clip; start: number; end: number }; side: TransitionSide; role: Draw["role"]; tr: Draw["transition"] }[] = [];
    if (act.length === 2) {
      const [A, B] = act;
      const tr = B.clip.transition_in;
      const D = A.end - B.start;
      if (tr && D > 0) {
        const j = frame - B.start;
        const sides = transitionRamps(tr.kind, j, D);
        const info = { kind: tr.kind, progress: transitionProgress(j, D) };
        if (sides.out.visible) weights.push({ e: A, side: sides.out, role: "outgoing", tr: info });
        if (sides.in.visible) weights.push({ e: B, side: sides.in, role: "incoming", tr: info });
      } else {
        // not legal (validator rejects it): the later clip wins
        weights.push({ e: B, side: FULL, role: "main", tr: null });
      }
    } else if (act.length === 1) weights.push({ e: act[0], side: FULL, role: "main", tr: null });

    for (const { e, side, role, tr } of weights) {
      const c = e.clip;
      const k = frame - e.start;
      const dur = e.end - e.start;
      const fw = fadeWeight(c, k, dur);
      const src = sourceAt(doc, c, frame);
      if (visual) {
        const kind = drawKind(c, media);
        if (kind !== null)
          draws.push({
            clipId: c.id,
            trackId: t.id,
            kind,
            mediaId: c.media,
            generator: c.generator ?? null,
            sourceFrameExact: src.exact,
            sourceFrame: src.frame,
            sourceTime: src.time,
            speed: c.speed || 1,
            opacity: clamp01((c.opacity ?? 1) * fw * side.alpha),
            brightness: side.brightness,
            blend: "over",
            fit: c.fit ?? "contain",
            transform: drawTransform(c),
            local: k,
            role,
            transition: tr,
          });
      }
      if (!t.muted && c.media != null && hasAudio(c, media)) {
        const gain = Math.max(0, (c.volume ?? 1) * fw * side.gain);
        audio.push({ clipId: c.id, trackId: t.id, mediaId: c.media, sourceTime: src.time, speed: c.speed || 1, gain });
      }
    }
    if (visual) layers.push({ trackId: t.id, trackIndex: ti, draws });
  });
  const scene = sceneAt(doc, frame);
  return {
    frame,
    duration: ix.duration,
    background: opaqueBackground(doc.background),
    layers,
    audio,
    scene,
    chapter: scene ? chapterOfScene(doc, scene.id) : null,
  };
}

/**
 * Clips per track that start showing after `frame` within `horizon` frames — what the preview
 * engine pre-rolls (loads and parks on that first frame) so cuts play without a stall.
 */
export function upcoming(ix: ResolveIndex, frame: number, horizon: number): { clip: Clip; trackId: string; start: number; at: number }[] {
  const out: { clip: Clip; trackId: string; start: number; at: number }[] = [];
  for (const t of ix.doc.tracks) {
    if (t.hidden) continue;
    const list = ix.byTrack.get(t.id) ?? [];
    list.forEach((e, i) => {
      // `at`: the first frame it shows (the second half of a dip to black)
      let at = e.start;
      const prev = list[i - 1];
      if (e.clip.transition_in?.kind === "dip_black" && prev && prev.end > e.start) at = e.start + Math.floor((prev.end - e.start) / 2);
      if (at > frame && at <= frame + horizon) out.push({ clip: e.clip, trackId: t.id, start: e.start, at });
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * Where the Edit tab parks a freshly opened cut (R1 §8): frame 0, unless frame 0 shows nothing because
 * the opening picture fades in (a fade-in's first frame is fully transparent by design, above). Then the
 * first frame within `within` frames whose picture is fully shown, else the most-shown one there; 0
 * when no picture draws in that window at all (an intentional black open stays black). "Picture": media
 * and solid fills; a title over black is not one.
 */
export function firstShownFrame(doc: CutDoc, within?: number, media?: MediaKindOf): number {
  const ix = buildIndex(doc);
  if (ix.duration <= 0) return 0;
  const shown = (f: number) => {
    // how much of the frame a picture covers: layers stack, so 1 - Π(1 - alpha)
    let clear = 1;
    for (const l of resolveFrame(ix, f, media).layers)
      for (const d of l.draws) {
        if (d.kind === "missing" || (d.kind === "generator" && d.generator?.kind !== "solid")) continue;
        clear *= 1 - clamp01(d.opacity * d.brightness);
      }
    return 1 - clear;
  };
  const at0 = shown(0);
  if (at0 >= 0.99) return 0;
  const end = Math.min(within ?? Math.round((doc.fps || 30) * 3), ix.duration - 1);
  let bestF = 0;
  let bestV = at0;
  for (let f = 1; f <= end; f++) {
    const v = shown(f);
    if (v >= 0.99) return f;
    if (v > bestV + 1e-6) {
      bestV = v;
      bestF = f;
    }
  }
  return bestV > 0 ? bestF : 0;
}
