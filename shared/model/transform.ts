/**
 * Clip transform (cut-lite, FIXES D1): where a visual layer sits and how big it is.
 *
 * `clip.transform = {x, y, scale}`: x/y = where the layer's CENTRE sits as a fraction of the frame
 * (0..1), scale = multiplier of the fitted size (0.05..4). Absent/null = today's layout, pixel for
 * pixel. The layer at scale 1 is (`layerSize`):
 * - media/images: the picture fitted by `fit` (contain: letterboxed size; cover/fill: full frame);
 * - solids: the full frame;
 * - titles: the title block (text + subtitle + box padding), laid out as the renderer lays it out.
 *
 * Agent sugar (cut_edit add_clip/set_clip/title): `position` (9 presets) + `margin` (fraction of
 * the frame's short side, default 0.04) + `scale` resolve to x/y with `presetTransform`.
 *
 * The preview (shared/model/resolve.ts -> web/cut/lib/preview) and the export
 * (renderer/cutrender/render.py) draw it identically: the layer is scaled about its centre by
 * `scale` and its centre placed at (x * width, y * height).
 */
import { TITLE_FONT_CHARS, TITLE_FONT_METRICS, TITLE_FONT_PAIRS, TITLE_FONT_UPM } from "./title-metrics";
import type { Clip, ClipTransform, CutDoc, CutMedia } from "./types";

export const POSITION_PRESETS = ["top_left", "top", "top_right", "left", "center", "right", "bottom_left", "bottom", "bottom_right"] as const;
export type PositionPreset = (typeof POSITION_PRESETS)[number];

export const TRANSFORM_SCALE_MIN = 0.05;
export const TRANSFORM_SCALE_MAX = 4;
/** default margin of a position preset: a fraction of the frame's short side */
export const DEFAULT_MARGIN = 0.04;
export const IDENTITY_TRANSFORM: Readonly<ClipTransform> = Object.freeze({ x: 0.5, y: 0.5, scale: 1 });

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round4 = (v: number) => Math.round(v * 10000) / 10000;

/** a full transform from a partial one (defaults 0.5/0.5/1), clamped to the valid ranges, rounded to 4 decimals */
export function clampTransform(t: Partial<ClipTransform> | null | undefined): ClipTransform {
  const x = typeof t?.x === "number" && Number.isFinite(t.x) ? t.x : 0.5;
  const y = typeof t?.y === "number" && Number.isFinite(t.y) ? t.y : 0.5;
  const s = typeof t?.scale === "number" && Number.isFinite(t.scale) ? t.scale : 1;
  return { x: round4(clamp(x, 0, 1)), y: round4(clamp(y, 0, 1)), scale: round4(clamp(s, TRANSFORM_SCALE_MIN, TRANSFORM_SCALE_MAX)) };
}

export function isPositionPreset(v: unknown): v is PositionPreset {
  return typeof v === "string" && (POSITION_PRESETS as readonly string[]).includes(v);
}

/**
 * The layer's size in doc pixels at scale 1 (before the transform): media fitted by `fit`, a
 * solid's full frame, a title's text block. null when it can't be known (media size unknown).
 */
export function layerSize(
  doc: Pick<CutDoc, "width" | "height">,
  clip: Pick<Clip, "fit" | "generator">,
  media?: Pick<CutMedia, "width" | "height"> | null,
): { w: number; h: number } | null {
  const W = doc.width;
  const H = doc.height;
  const gen = clip.generator;
  if (gen && gen.kind === "title") return titleBlockSize(gen as TitleGen, W, H);
  if (gen) return { w: W, h: H };
  if (clip.fit === "cover" || clip.fit === "fill") return { w: W, h: H };
  const mw = Number(media?.width);
  const mh = Number(media?.height);
  if (!(mw > 0 && mh > 0)) return null;
  const k = Math.min(W / mw, H / mh);
  return { w: mw * k, h: mh * k };
}

/** Python's round(): half to even (titles.py lays titles out with it; Math.round is half up) */
export function pyRound(v: number): number {
  const f = Math.floor(v);
  const d = v - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

type TitleRole = "title" | "subtitle";
type TitleTables = { adv: Map<string, number>; kern: Map<string, number>; fallback: number };
const TABLES = new Map<TitleRole, TitleTables>();
const ASCII_END = 95; // TITLE_FONT_CHARS[0..95) is printable ASCII

function tables(role: TitleRole): TitleTables {
  let t = TABLES.get(role);
  if (!t) {
    const m = TITLE_FONT_METRICS[role];
    const chars = [...TITLE_FONT_CHARS];
    const adv = new Map(chars.map((c, i) => [c, m.advance[i]] as const));
    const kern = new Map<string, number>();
    m.kern.forEach((k, i) => {
      if (k) kern.set(TITLE_FONT_PAIRS.slice(2 * i, 2 * i + 2), k);
    });
    t = { adv, kern, fallback: adv.get("n")! };
    TABLES.set(role, t);
  }
  return t;
}

function kernBase(ch: string): string {
  if (TITLE_FONT_CHARS.indexOf(ch) >= 0 && TITLE_FONT_CHARS.indexOf(ch) < ASCII_END) return ch;
  const b = ch.normalize("NFD").charAt(0);
  return b >= " " && b <= "~" ? b : ch;
}

/**
 * The advance width in pixels of one line of `text` at font size `px` in the bundled title fonts
 * (title: Inter Display SemiBold, subtitle: Medium), kerning included: what Pillow (with raqm) and
 * browsers measure. Same numbers as renderer/cutrender/metrics.py `text_width`.
 */
export function titleTextWidth(text: string, role: TitleRole, px: number): number {
  const t = tables(role);
  let units = 0;
  let prev = "";
  for (const ch of String(text)) {
    const b = kernBase(ch);
    units += (t.adv.get(ch) ?? t.fallback) + (prev ? (t.kern.get(prev + b) ?? 0) : 0);
    prev = b;
  }
  return (units * px) / TITLE_FONT_UPM;
}

/** titles.py `_wrap`: greedy word wrap to maxW pixels, explicit newlines kept */
function wrapTitle(text: string, role: TitleRole, px: number, maxW: number): string[] {
  const lines: string[] = [];
  for (const para of String(text).split("\n")) {
    let cur = "";
    for (const w of para.split(/\s+/).filter(Boolean)) {
      const trial = cur ? `${cur} ${w}` : w;
      if (!cur || titleTextWidth(trial, role, px) <= maxW) cur = trial;
      else {
        lines.push(cur);
        cur = w;
      }
    }
    lines.push(cur);
  }
  return lines.length ? lines : [""];
}

type TitleGen = { text?: unknown; subtitle?: unknown; align?: unknown; style?: { size?: unknown; color?: unknown; bg?: unknown } | null };

export interface TitleLine {
  text: string;
  role: TitleRole;
  /** font size in doc px */
  fontSize: number;
  /** left edge of the line's text (lower third) or of the box (centred lines: centre within `width`) */
  x: number;
  /** the line box: top and height (the text is centred in it vertically, as Pillow's "lm" anchor) */
  top: number;
  height: number;
  /** the line's advance width (titleTextWidth) */
  width: number;
  /** centred in the box (centre/top) or left-aligned (lower third) */
  centred: boolean;
}

export interface TitleLayout {
  align: "center" | "lower_third" | "top";
  /** the title's text size in doc px (after the transform's scale) */
  size: number;
  /** the block (the box's rectangle, drawn or not), doc px */
  box: { x: number; y: number; w: number; h: number };
  radius: number;
  lines: TitleLine[];
}

/**
 * A title's layout in doc pixels, exactly as renderer/cutrender/titles.py `_pillow` draws it (and the
 * drawtext fallback): size = max(8, (style.size || 64) * H / 1080), subtitle max(8, size / 2); wrap to
 * 84 % of the width (lower third 62 %); line heights 1.18 x size (subtitle 0.65 x size), a gap of
 * 0.22 x size between them; padding 0.5 x size across, 0.32 x size down; the block's bottom-left at
 * (6 %, 86 %) for a lower third, centred at 8 % from the top for `top`, centred for `center`.
 * With a transform: everything at `scale` times (the wrap width too), the block centred at
 * (x * W, y * H). Pillow's sizes are whole pixels without a transform, exact with one.
 * Returns null when there is nothing to draw (no text, no subtitle).
 */
export function titleLayout(gen: TitleGen, W: number, H: number, transform?: ClipTransform | null): TitleLayout | null {
  const k = transform ? transform.scale : 1;
  const raw = Number(gen.style?.size);
  const base = Math.max(8, (Number.isFinite(raw) && raw ? raw : 64) * (H / 1080));
  const subSize = Math.max(8, base * 0.5) * k;
  const size = base * k;
  const align = gen.align === "lower_third" || gen.align === "top" ? gen.align : "center";
  const text = gen.text ? String(gen.text) : ""; // titles.py: str(gen.get("text") or "")
  const sub = gen.subtitle ? String(gen.subtitle) : "";
  const tPx = transform ? size : Math.max(1, pyRound(size));
  const sPx = transform ? subSize : Math.max(1, pyRound(subSize));
  const maxW = W * (align === "lower_third" ? 0.62 : 0.84) * k;
  const tLines = text ? wrapTitle(text, "title", tPx, maxW) : [];
  const sLines = sub ? wrapTitle(sub, "subtitle", sPx, maxW) : [];
  const tLh = pyRound(size * 1.18);
  const sLh = pyRound(size * 0.5 * 1.3);
  const gap = tLines.length && sLines.length ? pyRound(size * 0.22) : 0;
  const tW = tLines.map((l) => titleTextWidth(l, "title", tPx));
  const sW = sLines.map((l) => titleTextWidth(l, "subtitle", sPx));
  const tw = Math.max(0, ...tW, ...sW);
  const th = tLines.length * tLh + gap + sLines.length * sLh;
  if (tw <= 0 || th <= 0) return null;
  const px = pyRound(size * 0.5);
  const py = pyRound(size * 0.32);
  const bw = pyRound(tw) + 2 * px;
  const bh = th + 2 * py;
  let bx: number;
  let by: number;
  if (transform) {
    bx = pyRound(transform.x * W - bw / 2);
    by = pyRound(transform.y * H - bh / 2);
  } else if (align === "lower_third") {
    bx = pyRound(W * 0.06);
    by = pyRound(H * 0.86) - bh;
  } else {
    bx = Math.floor((W - bw) / 2);
    by = align === "top" ? pyRound(H * 0.08) : Math.floor((H - bh) / 2);
  }
  const lines: TitleLine[] = [];
  let y = by + py;
  const centred = align !== "lower_third";
  tLines.forEach((t, i) => {
    lines.push({ text: t, role: "title", fontSize: tPx, x: centred ? bx : bx + px, top: y, height: tLh, width: tW[i], centred });
    y += tLh;
  });
  y += gap;
  sLines.forEach((t, i) => {
    lines.push({ text: t, role: "subtitle", fontSize: sPx, x: centred ? bx : bx + px, top: y, height: sLh, width: sW[i], centred });
    y += sLh;
  });
  return { align, size, box: { x: bx, y: by, w: bw, h: bh }, radius: pyRound(size * 0.16), lines };
}

/**
 * The title block's size in doc pixels at scale 1 (text lines + subtitle lines + box padding), as
 * the renderer lays it out (titleLayout). {0, 0} for an empty title.
 */
export function titleBlockSize(gen: TitleGen, W: number, H: number): { w: number; h: number } {
  const l = titleLayout(gen, W, H, null);
  return l ? { w: l.box.w, h: l.box.h } : { w: 0, h: 0 };
}

/**
 * The position preset a transform is (POLISH 10): the preset whose x/y (at the transform's own
 * scale, default margin) match within half a pixel, else null. `size` as for presetTransform (the
 * layer's size at scale 1; null = the full frame).
 */
export function presetOf(t: ClipTransform | null | undefined, opts: { doc: Pick<CutDoc, "width" | "height">; size: { w: number; h: number } | null }): PositionPreset | null {
  if (!t) return null;
  const W = opts.doc.width;
  const H = opts.doc.height;
  for (const p of POSITION_PRESETS) {
    const q = presetTransform(p, { doc: opts.doc, size: opts.size, scale: t.scale });
    if (Math.abs(q.x - t.x) * W <= 0.5 && Math.abs(q.y - t.y) * H <= 0.5) return p;
  }
  return null;
}

/**
 * x/y for a position preset: the layer (its size at scale 1 times `scale`) sits `margin` (a
 * fraction of the frame's short side, default 0.04) inside the named edges; "center" centres it.
 * `size` null (unknown) treats the layer as the full frame.
 */
export function presetTransform(
  preset: PositionPreset,
  opts: { doc: Pick<CutDoc, "width" | "height">; size: { w: number; h: number } | null; scale?: number; margin?: number },
): ClipTransform {
  const W = opts.doc.width;
  const H = opts.doc.height;
  const scale = clamp(opts.scale ?? 1, TRANSFORM_SCALE_MIN, TRANSFORM_SCALE_MAX);
  const m = Math.max(0, opts.margin ?? DEFAULT_MARGIN) * Math.min(W, H);
  const lw = (opts.size?.w ?? W) * scale;
  const lh = (opts.size?.h ?? H) * scale;
  const col = preset.endsWith("left") ? "left" : preset.endsWith("right") ? "right" : "mid";
  const row = preset.startsWith("top") ? "top" : preset.startsWith("bottom") ? "bottom" : "mid";
  const cx = col === "left" ? m + lw / 2 : col === "right" ? W - m - lw / 2 : W / 2;
  const cy = row === "top" ? m + lh / 2 : row === "bottom" ? H - m - lh / 2 : H / 2;
  return clampTransform({ x: cx / W, y: cy / H, scale });
}
