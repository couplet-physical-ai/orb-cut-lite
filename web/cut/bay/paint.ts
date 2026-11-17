/**
 * Canvas painting for the timeline: the ruler and each track lane's clip bodies (filmstrip
 * thumbnails, waveforms, fades, generator swatches). The DOM draws borders, labels and handles
 * on top; the canvas covers only the visible part of the lane (virtualized).
 */
import { fadeWeight } from "../../../shared/model/resolve";
import { rulerStep, shortTime } from "../../../shared/model/time";
import { clipDuration, type Clip, type CutMedia, type Track } from "../../../shared/model/types";
import { MediaCache, PEAKS_PER_SECOND, generatorDef } from "../lib/preview";

export interface LaneView {
  zoom: number;
  scrollPx: number;
  width: number;
  height: number;
  fps: number;
}

export function sizeCanvas(c: HTMLCanvasElement, w: number, h: number): CanvasRenderingContext2D | null {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.max(1, Math.round(w * dpr));
  const H = Math.max(1, Math.round(h * dpr));
  if (c.width !== W) c.width = W;
  if (c.height !== H) c.height = H;
  c.style.width = `${w}px`;
  c.style.height = `${h}px`;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return ctx;
}

// ---------------------------------------------------------------- ruler

export function paintRuler(ctx: CanvasRenderingContext2D, v: LaneView, duration: number): void {
  const { zoom, scrollPx, width, height, fps } = v;
  const { major, minor } = rulerStep(zoom, fps, 92);
  const f0 = Math.floor(scrollPx / zoom);
  const f1 = Math.ceil((scrollPx + width) / zoom);
  // past the end of the sequence
  const endX = duration * zoom - scrollPx;
  if (endX < width) {
    ctx.fillStyle = "rgba(0,0,0,0.22)";
    ctx.fillRect(Math.max(0, endX), 0, width - Math.max(0, endX), height);
  }
  ctx.strokeStyle = "rgba(255,255,255,0.13)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let f = Math.floor(f0 / minor) * minor; f <= f1; f += minor) {
    if (f % major === 0) continue;
    const x = Math.round(f * zoom - scrollPx) + 0.5;
    ctx.moveTo(x, height - 5);
    ctx.lineTo(x, height);
  }
  ctx.stroke();
  ctx.strokeStyle = "rgba(255,255,255,0.3)";
  ctx.fillStyle = "rgba(236,238,242,0.62)";
  ctx.font = '10.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';
  ctx.textBaseline = "top";
  ctx.beginPath();
  const withFrames = major < fps;
  for (let f = Math.floor(f0 / major) * major; f <= f1; f += major) {
    const x = Math.round(f * zoom - scrollPx) + 0.5;
    ctx.moveTo(x, height - 10);
    ctx.lineTo(x, height);
    ctx.fillText(shortTime(f, fps, withFrames), x + 4, 5);
  }
  ctx.stroke();
}

// ---------------------------------------------------------------- lanes

export interface PaintClip {
  clip: Clip;
  /** drawn end (an outgoing clip stops at its transition partner's start) */
  drawEnd: number;
  missing: boolean;
  color: string;
  media: CutMedia | undefined;
}

export interface LaneOpts {
  thumbs: boolean;
  waveforms: boolean;
  track: Track;
  cache: MediaCache;
}

function rr(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, Math.min(r, w / 2, h / 2));
}

/** hex "#rrggbb" → "rgba(r,g,b,a)" */
export function alpha(hex: string, a: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

export const CLIP_PAD_Y = 3;

/** waveform display scale: 48 dB of range, so quiet ambience still reads (like most NLEs) */
export function dbShape(v: number): number {
  if (!v) return 0;
  const a = Math.min(1, Math.abs(v));
  return Math.sign(v) * Math.max(0, 1 + (20 * Math.log10(a)) / 48);
}
export const LABEL_H = 17;

export function paintLane(ctx: CanvasRenderingContext2D, v: LaneView, clips: PaintClip[], o: LaneOpts): void {
  const { zoom, scrollPx, width, height, fps } = v;
  const top = CLIP_PAD_Y;
  const h = height - CLIP_PAD_Y * 2;
  for (const pc of clips) {
    const c = pc.clip;
    const x0 = c.start * zoom - scrollPx;
    const x1 = pc.drawEnd * zoom - scrollPx;
    if (x1 < -2 || x0 > width + 2) continue;
    const w = Math.max(1, x1 - x0);
    ctx.save();
    rr(ctx, x0, top, w, h, 5);
    ctx.clip();
    // body
    const gen = c.generator;
    if (pc.missing) {
      ctx.fillStyle = "#2a1d1d";
      ctx.fillRect(x0, top, w, h);
      ctx.strokeStyle = "rgba(255,90,72,0.22)";
      ctx.lineWidth = 6;
      ctx.beginPath();
      for (let x = Math.floor((x0 - h) / 14) * 14; x < x1 + h; x += 14) {
        ctx.moveTo(x, top + h);
        ctx.lineTo(x + h, top);
      }
      ctx.stroke();
    } else if (gen && gen.kind === "solid") {
      ctx.fillStyle = String((gen as { color?: string }).color || "#000");
      ctx.fillRect(x0, top, w, h);
      ctx.fillStyle = "rgba(15,17,21,0.55)";
      ctx.fillRect(x0, top, w, LABEL_H);
    } else if (gen) {
      const def = generatorDef(gen.kind);
      const sw = def?.swatch?.(gen) ?? pc.color;
      const g = ctx.createLinearGradient(0, top, 0, top + h);
      g.addColorStop(0, alpha(pc.color, 0.5));
      g.addColorStop(1, alpha(pc.color, 0.3));
      ctx.fillStyle = g;
      ctx.fillRect(x0, top, w, h);
      if (sw !== pc.color) {
        ctx.fillStyle = alpha(sw, 0.4);
        ctx.fillRect(x0, top + h - 4, w, 4);
      }
      // text preview
      const text = String((gen as { text?: string }).text ?? "");
      if (text && h > LABEL_H + 12 && w > 40) {
        ctx.fillStyle = "rgba(255,255,255,0.5)";
        ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif';
        ctx.textBaseline = "middle";
        ctx.fillText(text.split("\n")[0], Math.max(x0, 0) + 8, top + LABEL_H + (h - LABEL_H) / 2, Math.max(0, Math.min(x1, width) - Math.max(x0, 0) - 16));
      }
    } else {
      ctx.fillStyle = alpha(pc.color, o.track.kind === "audio" ? 0.24 : 0.3);
      ctx.fillRect(x0, top, w, h);
      const isAudio = o.track.kind === "audio" || pc.media?.kind === "audio";
      const hasWave = !!c.media && (isAudio || pc.media?.has_audio !== false) && pc.media?.kind !== "image";
      const filmH = isAudio ? 0 : hasWave && o.waveforms && h >= 52 ? h - LABEL_H - 14 : h - LABEL_H;
      if (!isAudio && o.thumbs && c.media && filmH > 10) paintFilmstrip(ctx, v, pc, x0, x1, top + LABEL_H, filmH, o.cache);
      if (hasWave && o.waveforms) {
        const wy = isAudio ? top + LABEL_H : top + LABEL_H + filmH;
        const wh = isAudio ? h - LABEL_H : h - LABEL_H - filmH;
        if (wh >= 8) paintWave(ctx, v, pc, x0, x1, wy, wh, o.cache, isAudio ? alpha("#7ee0c3", 0.85) : "rgba(200,214,240,0.55)");
      }
    }
    // fades: a shaded wedge over the faded head/tail
    const dur = clipDuration(c);
    if (c.fade_in > 0) {
      const fx = x0 + c.fade_in * zoom;
      ctx.fillStyle = "rgba(0,0,0,0.38)";
      ctx.beginPath();
      ctx.moveTo(x0, top);
      ctx.lineTo(fx, top);
      ctx.lineTo(x0, top + h);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.4)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x0, top + h);
      ctx.lineTo(fx, top);
      ctx.stroke();
    }
    if (c.fade_out > 0) {
      const ex = x0 + dur * zoom;
      const fx = ex - c.fade_out * zoom;
      ctx.fillStyle = "rgba(0,0,0,0.38)";
      ctx.beginPath();
      ctx.moveTo(ex, top);
      ctx.lineTo(fx, top);
      ctx.lineTo(ex, top + h);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.4)";
      ctx.beginPath();
      ctx.moveTo(fx, top);
      ctx.lineTo(ex, top + h);
      ctx.stroke();
    }
    // label band
    if (!pc.missing && !(gen && gen.kind === "solid")) {
      ctx.fillStyle = alpha(pc.color, 0.42);
      ctx.fillRect(x0, top, w, LABEL_H);
    }
    ctx.restore();
  }
  void fps;
}

function paintFilmstrip(ctx: CanvasRenderingContext2D, v: LaneView, pc: PaintClip, x0: number, x1: number, y: number, h: number, cache: MediaCache) {
  const c = pc.clip;
  const m = pc.media;
  const ar = m?.width && m?.height ? m.width / m.height : 16 / 9;
  const tw = Math.max(16, Math.round(h * ar));
  const speed = c.speed || 1;
  const vis0 = Math.max(x0, -tw);
  const vis1 = Math.min(x1, v.width + tw);
  const k0 = Math.max(0, Math.floor((vis0 - x0) / tw));
  const k1 = Math.ceil((vis1 - x0) / tw);
  const spacingSec = ((tw / v.zoom) * speed) / v.fps;
  const isImage = m?.kind === "image";
  for (let k = k0; k <= k1; k++) {
    const sx = x0 + k * tw;
    if (sx > x1) break;
    const localFrames = (k * tw) / v.zoom;
    const t = MediaCache.quantize((c.in + localFrames * speed) / v.fps, spacingSec);
    const img = isImage ? cache.thumb(c.media!, 0) : cache.thumb(c.media!, t);
    if (!img) continue;
    const iw = "naturalWidth" in img ? img.naturalWidth : img.width;
    const ih = "naturalHeight" in img ? img.naturalHeight : img.height;
    if (!iw || !ih) continue;
    // cover-crop into the slot
    const sAr = tw / h;
    const iAr = iw / ih;
    let cw = iw;
    let ch = ih;
    if (iAr > sAr) cw = ih * sAr;
    else ch = iw / sAr;
    ctx.globalAlpha = 0.92;
    ctx.drawImage(img, (iw - cw) / 2, (ih - ch) / 2, cw, ch, sx, y, Math.min(tw, x1 - sx), h);
    ctx.globalAlpha = 1;
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.fillRect(sx + tw - 1, y, 1, h);
  }
}

function paintWave(ctx: CanvasRenderingContext2D, v: LaneView, pc: PaintClip, x0: number, x1: number, y: number, h: number, cache: MediaCache, color: string) {
  const c = pc.clip;
  const m = pc.media;
  const seconds = (m?.duration_frames ?? 0) / (m?.fps || v.fps) || 60;
  const peaks = cache.waveform(c.media!, seconds);
  const mid = y + h / 2;
  if (!peaks) {
    ctx.fillStyle = "rgba(255,255,255,0.08)";
    ctx.fillRect(Math.max(0, x0), mid - 0.5, Math.min(v.width, x1) - Math.max(0, x0), 1);
    return;
  }
  const n = peaks.length / 2;
  const speed = c.speed || 1;
  const dur = clipDuration(c);
  const gain = Math.min(2, c.volume ?? 1);
  const a = Math.max(Math.floor(x0), 0);
  const b = Math.min(Math.ceil(x1), Math.ceil(v.width));
  ctx.fillStyle = color;
  const pxFrames = 1 / v.zoom;
  for (let x = a; x < b; x++) {
    const local = (x - x0) / v.zoom;
    const s0 = ((c.in + local * speed) / v.fps) * PEAKS_PER_SECOND;
    const s1 = ((c.in + (local + pxFrames) * speed) / v.fps) * PEAKS_PER_SECOND;
    let lo = 0;
    let hi = 0;
    const i0 = Math.max(0, Math.floor(s0));
    const i1 = Math.min(n - 1, Math.max(i0, Math.ceil(s1) - 1));
    for (let i = i0; i <= i1; i++) {
      const l = peaks[i * 2];
      const u = peaks[i * 2 + 1];
      if (l < lo) lo = l;
      if (u > hi) hi = u;
    }
    if (i0 >= n) continue;
    const env = gain * fadeWeight(c, Math.floor(local), dur);
    const top = Math.max(y, mid - dbShape(hi * env) * (h / 2));
    const bot = Math.min(y + h, mid - dbShape(lo * env) * (h / 2));
    ctx.fillRect(x, top, 1, Math.max(1, bot - top));
  }
}
