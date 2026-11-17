/**
 * Snapping: the frames an edge may stick to (playhead, clip edges, markers, scene and chapter
 * bounds, I/O marks) and the nearest one within a threshold. Pure; the bay converts its pixel
 * threshold to frames with the zoom.
 */
import { chapterRange } from "./doc";
import { clipEnd, type CutDoc } from "./types";

export type SnapKind = "playhead" | "clip-start" | "clip-end" | "marker" | "scene-start" | "scene-end" | "chapter" | "mark-in" | "mark-out" | "origin";

export interface SnapTarget {
  frame: number;
  kind: SnapKind;
  id?: string;
}

export interface SnapSources {
  playhead?: number | null;
  /** clip ids that are being dragged: their own edges are not targets */
  exclude?: Set<string>;
  marks?: { in: number | null; out: number | null };
  clips?: boolean;
  markers?: boolean;
  scenes?: boolean;
  /** scene ids being dragged */
  excludeScenes?: Set<string>;
}

/** kind priority when two targets are equally close (lower wins) */
const PRIORITY: Record<SnapKind, number> = { playhead: 0, "mark-in": 1, "mark-out": 1, marker: 2, "clip-start": 3, "clip-end": 3, "scene-start": 4, "scene-end": 4, chapter: 5, origin: 6 };

export function snapTargets(doc: CutDoc, src: SnapSources = {}): SnapTarget[] {
  const out: SnapTarget[] = [{ frame: 0, kind: "origin" }];
  if (src.playhead != null) out.push({ frame: src.playhead, kind: "playhead" });
  if (src.marks?.in != null) out.push({ frame: src.marks.in, kind: "mark-in" });
  if (src.marks?.out != null) out.push({ frame: src.marks.out, kind: "mark-out" });
  if (src.clips !== false) {
    const hidden = new Set(doc.tracks.filter((t) => t.hidden).map((t) => t.id));
    for (const c of doc.clips) {
      if (src.exclude?.has(c.id) || hidden.has(c.track)) continue;
      out.push({ frame: c.start, kind: "clip-start", id: c.id });
      out.push({ frame: clipEnd(c), kind: "clip-end", id: c.id });
    }
  }
  if (src.markers !== false) for (const m of doc.markers) out.push({ frame: m.frame, kind: "marker", id: m.id });
  if (src.scenes !== false) {
    for (const s of doc.scenes) {
      if (src.excludeScenes?.has(s.id)) continue;
      out.push({ frame: s.start, kind: "scene-start", id: s.id });
      out.push({ frame: s.end, kind: "scene-end", id: s.id });
    }
    for (const ch of doc.chapters) {
      const r = chapterRange(doc, ch);
      if (!r) continue;
      out.push({ frame: r.start, kind: "chapter", id: ch.id });
      out.push({ frame: r.end, kind: "chapter", id: ch.id });
    }
  }
  return out.sort((a, b) => a.frame - b.frame || PRIORITY[a.kind] - PRIORITY[b.kind]);
}

function lowerBound(targets: SnapTarget[], f: number): number {
  let lo = 0;
  let hi = targets.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (targets[mid].frame < f) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** nearest target to frame `f` within `threshold` frames (ties: higher-priority kind) */
export function nearestTarget(targets: SnapTarget[], f: number, threshold: number): SnapTarget | null {
  if (!targets.length || threshold <= 0) return null;
  const i = lowerBound(targets, f - threshold);
  let best: SnapTarget | null = null;
  let bestD = Infinity;
  for (let j = i; j < targets.length && targets[j].frame <= f + threshold; j++) {
    const t = targets[j];
    const dd = Math.abs(t.frame - f);
    if (dd < bestD || (dd === bestD && best && PRIORITY[t.kind] < PRIORITY[best.kind])) {
      best = t;
      bestD = dd;
    }
  }
  return best;
}

export function snapFrame(targets: SnapTarget[], f: number, threshold: number): { frame: number; target: SnapTarget | null } {
  const t = nearestTarget(targets, f, threshold);
  return t ? { frame: t.frame, target: t } : { frame: f, target: null };
}

/**
 * Snap a moving span: try every edge of the moving thing (e.g. [start, end] of a dragged
 * block, already offset by the drag) and return the smallest correction.
 */
export function snapEdges(targets: SnapTarget[], edges: number[], threshold: number): { delta: number; target: SnapTarget | null; edge: number } {
  let best: { delta: number; target: SnapTarget | null; edge: number } = { delta: 0, target: null, edge: -1 };
  let bestD = Infinity;
  edges.forEach((e, i) => {
    const t = nearestTarget(targets, e, threshold);
    if (!t) return;
    const dd = Math.abs(t.frame - e);
    if (dd < bestD) {
      bestD = dd;
      best = { delta: t.frame - e, target: t, edge: i };
    }
  });
  return best;
}
