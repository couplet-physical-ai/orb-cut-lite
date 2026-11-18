/**
 * Edit builders: each takes a doc (+ arguments) and returns an `Edit` (a labelled list of
 * primitive ops, see ops.ts) or null when it would change nothing / isn't allowed. They never
 * mutate. Apply with `applyEdit`, undo with `invertEdit`.
 *
 * Semantics (the bay's toolbar toggles map onto the options):
 * - Locked tracks are never changed by any edit.
 * - "overwrite" placement trims/splits/removes whatever is under the placed clip on its track.
 * - Ripple edits shift later clips on the edited track. With `sync` (sync lock, default on),
 *   they also shift scenes, markers and the later clips of every other unlocked track, where
 *   that is possible without a collision (a track whose content straddles the edit point stays).
 * - Transitions: removing or moving one clip of a transition pair drops the transition
 *   (the incoming clip's head is restored where that is needed to stay legal).
 * - Scenes and markers follow clip starts (cut-lite): a scene boundary or marker sitting on the
 *   start of a clip that a ripple shifts moves with that clip (so scenes made from clips keep
 *   their boundaries on the clips' starts, crossfades included); any other frame inside a removed
 *   stretch closes up to its start.
 */
import { sceneOrder, trackClips } from "./doc";
import { newId } from "./ids";
import { VOLUME_MAX } from "./loudness";
import { applyEdit, Draft, type Edit, type Op } from "./ops";
import {
  CHAPTER_COLORS,
  clipDuration,
  clipEnd,
  isVisualTrack,
  SCENE_COLORS,
  SPEED_MAX,
  SPEED_MIN,
  type Chapter,
  type Clip,
  type CutDoc,
  type CutMedia,
  type Marker,
  type Scene,
  type Track,
  type TrackKind,
  type Transition,
  type TransitionMade,
  CLIP_DEFAULTS,
} from "./types";

export type MediaLookup = (id: string) => CutMedia | undefined;

export interface EditOptions {
  /** media metadata for source-length limits (trims, transitions); unknown media = unlimited */
  media?: MediaLookup;
  /** sync lock: ripple edits also shift scenes, markers and other unlocked tracks */
  sync?: boolean;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n === 1 ? "a" : n} ${n === 1 ? one : many}`;
const pluralCap = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------- source math

/** the largest source length n (frames) with round(n / speed) <= dur, at least 1 */
export function srcFrames(dur: number, speed: number): number {
  const s = speed || 1;
  let n = Math.max(1, Math.round(dur * s));
  while (n > 1 && Math.round(n / s) > dur) n--;
  return n;
}

/** the fewest source frames that still make a clip at least one timeline frame long */
export function minSource(speed: number): number {
  const s = speed || 1;
  let n = 1;
  while (Math.round(n / s) < 1) n++;
  return n;
}

/** the furthest source frame (exclusive, doc frames) a clip may use; null = unlimited */
export function sourceLimit(doc: CutDoc, clip: Pick<Clip, "media">, media?: MediaLookup): number | null {
  if (clip.media == null) return null;
  const m = media?.(clip.media);
  if (!m || m.kind === "image" || m.duration_frames == null) return null;
  const fps = m.fps || doc.fps;
  return Math.floor((m.duration_frames * doc.fps) / fps + 1e-6);
}

/** stills and generators have no real source time: their range can grow either way */
function isStill(doc: CutDoc, clip: Clip, media?: MediaLookup): boolean {
  if (clip.media == null) return true;
  return media?.(clip.media)?.kind === "image";
}

function isLocked(d: Draft, trackId: string): boolean {
  return d.get("tracks", trackId)?.locked ?? true;
}

function clipsOn(d: Draft, trackId: string): Clip[] {
  return trackClips(d.doc, trackId);
}

/** the clip a transition on `c` blends from: the previous clip on the track, if it overlaps `c` */
export function transitionPartner(doc: CutDoc, c: Clip): Clip | null {
  let best: Clip | null = null;
  for (const o of doc.clips) {
    if (o.track !== c.track || o.id === c.id) continue;
    if (o.start <= c.start && clipEnd(o) > c.start && (o.start < c.start || clipEnd(o) < clipEnd(c))) {
      if (!best || o.start > best.start) best = o;
    }
  }
  return best;
}

/** the clip right before `c` on its track (by start), overlapping or not */
function previousClip(doc: CutDoc, c: Clip): Clip | null {
  let best: Clip | null = null;
  for (const o of doc.clips) {
    if (o.track !== c.track || o.id === c.id) continue;
    if (o.start < c.start || (o.start === c.start && clipEnd(o) < clipEnd(c))) {
      if (!best || o.start > best.start || (o.start === best.start && clipEnd(o) > clipEnd(best))) best = o;
    }
  }
  return best;
}

function nextClip(doc: CutDoc, c: Clip): Clip | null {
  let best: Clip | null = null;
  for (const o of doc.clips) {
    if (o.track !== c.track || o.id === c.id) continue;
    if (o.start > c.start && (!best || o.start < best.start)) best = o;
  }
  return best;
}

/**
 * Move a clip's head to `newStart` keeping its end (never later). Below speed 1 a clip can't be
 * shorter than one source frame (1/speed timeline frames): then the head lands earlier than
 * asked, still inside the clip's old range.
 */
function headTrimmed(c: Clip, newStart: number): { start: number; in: number } {
  const end = clipEnd(c);
  const s = c.speed || 1;
  let inn = c.in + Math.round((newStart - c.start) * s);
  const maxIn = c.out - minSource(s);
  inn = Math.min(inn, maxIn);
  while (inn < maxIn && newStart + Math.round((c.out - inn) / s) > end) inn++;
  const dur = Math.round((c.out - inn) / s);
  return { start: Math.min(newStart, end - dur), in: inn };
}

/** drop the transition on `c`; when it still overlaps its partner, restore its head to the partner's end */
function dropTransition(d: Draft, id: string): void {
  const c = d.get("clips", id);
  if (!c || !c.transition_in) return;
  const p = transitionPartner(d.doc, c);
  if (p) {
    const pe = clipEnd(p);
    if (pe > c.start && pe < clipEnd(c)) {
      const h = headTrimmed(c, pe);
      if (h.start >= pe) d.set("clips", id, { transition_in: null, ...h });
      else {
        // too little of c is left past the overlap at its speed: give the overlap to c instead
        d.set("clips", id, { transition_in: null });
        keepHead(d, p, c.start - p.start);
      }
      return;
    }
  }
  d.set("clips", id, { transition_in: null });
}

/**
 * Keep transitions honest after an edit: one with nothing to blend from (no overlap with the
 * previous clip) is dropped, and `frames` always equals the actual overlap (the contract's
 * "the incoming clip starts `frames` before the previous clip ends").
 */
function dropDangling(d: Draft): void {
  for (const tid of d.list("tracks").map((t) => t.id)) {
    for (const c of clipsOn(d, tid)) {
      if (!c.transition_in) continue;
      const p = transitionPartner(d.doc, c);
      if (!p) d.set("clips", c.id, { transition_in: null });
      else {
        const D = clipEnd(p) - c.start;
        if (D !== c.transition_in.frames) d.set("clips", c.id, { transition_in: { ...c.transition_in, frames: D } });
      }
    }
  }
}

/** drop transitions of pairs where either clip intersects [a, b) */
function dropTransitionsTouching(d: Draft, trackId: string, a: number, b: number, exclude?: Set<string>): void {
  for (const c of clipsOn(d, trackId)) {
    if (!c.transition_in || exclude?.has(c.id)) continue;
    const p = transitionPartner(d.doc, c);
    if (!p) continue;
    const touches = (x: Clip) => x.start < b && clipEnd(x) > a;
    if (touches(c) || touches(p)) dropTransition(d, c.id);
  }
}

/**
 * Split clip `c` at frame `f` (start < f < end); returns the new right part's id. Below speed 1
 * a source frame spans several timeline frames, so the cut lands on the last representable
 * frame <= f; with `exact` the right part then starts exactly at `f` (its head trimmed).
 */
function splitAt(d: Draft, c: Clip, f: number, exact = false): string | null {
  const rid = splitGrid(d, c, f);
  if (rid && exact) {
    const r = d.get("clips", rid)!;
    if (r.start < f) keepTail(d, r, f);
    if (!d.get("clips", rid)) return null;
  }
  return rid;
}

function splitGrid(d: Draft, c: Clip, f: number): string | null {
  const end = clipEnd(c);
  if (!(c.start < f && f < end)) return null;
  const s = c.speed || 1;
  const n = srcFrames(f - c.start, s);
  const leftOut = c.in + n;
  if (leftOut >= c.out) return null;
  const leftEnd = c.start + Math.round(n / s);
  if (leftEnd > f) return null; // too short to exist at this speed
  let rightOut = c.out;
  while (rightOut > leftOut + 1 && leftEnd + Math.round((rightOut - leftOut) / s) > end) rightOut--;
  if (leftEnd + Math.round((rightOut - leftOut) / s) > end) return null;
  const rid = newId("clip", { has: (id) => !!d.get("clips", id) });
  const right: Clip = { ...c, id: rid, start: leftEnd, in: leftOut, out: rightOut, fade_in: 0, transition_in: null };
  const leftDur = leftEnd - c.start;
  d.set("clips", c.id, { out: leftOut, fade_out: 0, fade_in: Math.min(c.fade_in, leftDur) });
  const rightDur = clipDuration(right);
  right.fade_out = Math.min(c.fade_out, rightDur);
  const at = d.list("clips").findIndex((x) => x.id === c.id) + 1;
  d.add("clips", right, at);
  return rid;
}

/** keep the first `dur` timeline frames of a clip, or remove it when that is too short at its speed */
function keepHead(d: Draft, c: Clip, dur: number): void {
  const n = srcFrames(dur, c.speed);
  if (dur < 1 || Math.round(n / (c.speed || 1)) > dur) {
    d.remove("clips", c.id);
    return;
  }
  d.set("clips", c.id, { out: c.in + n, fade_out: Math.min(c.fade_out, dur), fade_in: Math.min(c.fade_in, dur) });
}

/** move a clip's head to `newStart`, or remove it when what is left can't exist at its speed */
function keepTail(d: Draft, c: Clip, newStart: number): void {
  const end = clipEnd(c);
  const h = headTrimmed(c, newStart);
  if (newStart >= end || h.start < newStart) {
    d.remove("clips", c.id);
    return;
  }
  d.set("clips", c.id, { ...h, transition_in: null, fade_in: 0, fade_out: Math.min(c.fade_out, end - newStart) });
}

/** clear [a, b) on a track: trim, split or remove whatever is there (except `exclude`) */
function clearRange(d: Draft, trackId: string, a: number, b: number, exclude: Set<string> = new Set()): void {
  if (b <= a) return;
  dropTransitionsTouching(d, trackId, a, b, exclude);
  for (const c of clipsOn(d, trackId)) {
    if (exclude.has(c.id)) continue;
    const s = c.start;
    const e = clipEnd(c);
    if (e <= a || s >= b) continue;
    if (s >= a && e <= b) d.remove("clips", c.id);
    else if (s < a && e > b) {
      const rid = splitGrid(d, c, b);
      if (rid) {
        const r = d.get("clips", rid)!;
        if (r.start < b) keepTail(d, r, b);
        keepHead(d, d.get("clips", c.id)!, a - s);
      }
      else {
        // too short to split at this speed: keep the longer side
        if (a - s >= e - b) keepHead(d, c, a - s);
        else keepTail(d, c, b);
      }
    } else if (s < a) keepHead(d, c, a - s);
    else keepTail(d, c, b);
  }
}

// ---------------------------------------------------------------- ripple / time maps

/** frame map for removing [r0, r1) from the timeline */
const removalMap = (r0: number, r1: number) => (f: number) => (f >= r1 ? f - (r1 - r0) : f > r0 ? r0 : f);

/**
 * Shift scenes and markers for a ripple at `at` by `delta` (delta < 0 removes [at+delta, at)).
 * `follow` (old frame -> new frame): the starts of clips this ripple shifted on the edited track;
 * a scene boundary or marker on one of those frames moves with the clip (cut-lite: with a
 * transition the incoming clip starts inside the removed stretch, and a scene made from it would
 * otherwise close up to the outgoing clip's new end). When following would make scenes overlap
 * or vanish where the plain shift doesn't, the plain shift is used.
 */
function rippleSequence(d: Draft, at: number, delta: number, follow?: ReadonlyMap<number, number>): void {
  if (!delta) return;
  const removal = delta < 0 ? removalMap(at + delta, at) : null;
  const plain = (f: number, end: boolean) => (removal ? removal(f) : (end ? f > at : f >= at) ? f + delta : f);
  const at2 = (f: number, end: boolean, fol: boolean) => (fol ? follow?.get(f) : undefined) ?? plain(f, end);
  const mapScenes = (fol: boolean) => d.list("scenes").map((s) => ({ id: s.id, start: at2(s.start, false, fol), end: at2(s.end, true, fol) }));
  const base = mapScenes(false);
  let scenes = base;
  if (follow?.size) {
    const fol = mapScenes(true);
    const gone = new Set(base.filter((s) => s.end <= s.start).map((s) => s.id));
    const kept = fol.filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
    const okGone = fol.every((s) => s.end > s.start || gone.has(s.id));
    const okOrder = kept.every((s, i) => i === 0 || kept[i - 1].end <= s.start);
    if (okGone && okOrder) scenes = fol;
  }
  const removed: string[] = [];
  for (const s of scenes) {
    if (s.end <= s.start) removed.push(s.id);
    else d.set("scenes", s.id, { start: s.start, end: s.end });
  }
  for (const m of d.list("markers")) {
    const f = follow?.get(m.frame) ?? plain(m.frame, false);
    if (f !== m.frame) d.set("markers", m.id, { frame: f });
  }
  if (removed.length) removeScenesRaw(d, removed);
}

/**
 * Shift every clip starting at or after `at` on `trackId` by `delta`; with `sync`, also other
 * unlocked tracks (when possible) and the scenes/markers. delta < 0 closes [at+delta, at),
 * which the caller has made free on `trackId`.
 */
function rippleShift(d: Draft, trackId: string, at: number, delta: number, sync: boolean, exclude: Set<string> = new Set()): void {
  if (!delta) return;
  const shiftTrack = (tid: string) => {
    for (const c of shiftable(d, tid, at)) if (!exclude.has(c.id)) d.set("clips", c.id, { start: Math.max(0, c.start + delta) });
  };
  shiftTrack(trackId);
  if (!sync) return;
  for (const t of d.list("tracks")) {
    if (t.id === trackId || t.locked) continue;
    const clips = clipsOn(d, t.id).filter((c) => !exclude.has(c.id));
    if (delta < 0 && clips.some((c) => c.start < at && clipEnd(c) > at + delta)) continue;
    if (delta < 0 && clips.some((c) => c.start >= at && c.start + delta < 0)) continue;
    shiftTrack(t.id);
  }
  rippleSequence(d, at, delta);
}

/** the parts of [a, b) not covered by the given clips */
function freeSegments(a: number, b: number, clips: Clip[]): [number, number][] {
  const cover = clips
    .map((c) => [Math.max(a, c.start), Math.min(b, clipEnd(c))] as [number, number])
    .filter(([x, y]) => y > x)
    .sort((p, q) => p[0] - q[0]);
  const out: [number, number][] = [];
  let cur = a;
  for (const [x, y] of cover) {
    if (x > cur) out.push([cur, x]);
    cur = Math.max(cur, y);
  }
  if (cur < b) out.push([cur, b]);
  return out;
}

function intersectIntervals(x: [number, number][], y: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of x) for (const [c, e] of y) {
    const lo = Math.max(a, c);
    const hi = Math.min(b, e);
    if (hi > lo) out.push([lo, hi]);
  }
  return out.sort((p, q) => p[0] - q[0]);
}

function subtractIntervals(x: [number, number][], y: [number, number][]): [number, number][] {
  let cur = x.map((p) => [...p] as [number, number]);
  for (const [c, e] of y) {
    const next: [number, number][] = [];
    for (const [a, b] of cur) {
      if (e <= a || c >= b) next.push([a, b]);
      else {
        if (c > a) next.push([a, c]);
        if (e < b) next.push([e, b]);
      }
    }
    cur = next;
  }
  return cur.filter(([a, b]) => b > a);
}

function unionIntervals(list: [number, number][]): [number, number][] {
  const s = [...list].sort((p, q) => p[0] - q[0]);
  const out: [number, number][] = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

// ---------------------------------------------------------------- clips

export type ClipInit = Pick<Clip, "track" | "start" | "in" | "out"> & Partial<Clip>;

function fullClip(d: Draft, p: ClipInit): Clip {
  return { ...CLIP_DEFAULTS, media: null, ...p, id: p.id ?? newId("clip", { has: (id) => !!d.get("clips", id) }) } as Clip;
}

/** add clips, overwriting whatever is under them (mode "overwrite") or pushing it right ("insert") */
export function addClips(doc: CutDoc, inits: ClipInit[], opts: EditOptions & { mode?: "overwrite" | "insert" } = {}): Edit | null {
  const d = new Draft(doc);
  const ids: string[] = [];
  for (const init of inits) {
    if (isLocked(d, init.track)) continue;
    const clip = fullClip(d, init);
    if (clip.out <= clip.in) continue;
    const dur = clipDuration(clip);
    if (opts.mode === "insert") {
      let at = clip.start;
      const under = clipsOn(d, clip.track).find((c) => c.start < at && clipEnd(c) > at);
      if (under) {
        const p = transitionPartner(d.doc, under);
        const nx = d.list("clips").find((x) => x.track === under.track && x.transition_in && transitionPartner(d.doc, x)?.id === under.id);
        if ((p && at < clipEnd(p)) || (nx && at >= nx.start)) at = nx ? Math.max(clipEnd(under), clipEnd(nx)) : clipEnd(under);
        else if (!splitAt(d, under, at, true)) at = clipEnd(under);
      }
      rippleShift(d, clip.track, at, dur, opts.sync ?? true);
      clip.start = at;
    } else {
      clearRange(d, clip.track, clip.start, clip.start + dur);
    }
    d.add("clips", clip);
    ids.push(clip.id);
  }
  dropDangling(d);
  const n = ids.length;
  if (opts.mode === "insert") return d.finish("clip.insert", `Insert ${pluralCap(n, "clip")}`, `inserted ${plural(n, "clip")}`, { select: { clips: ids } });
  return d.finish("clip.add", `Add ${pluralCap(n, "clip")}`, `added ${plural(n, "clip")}`, { select: { clips: ids } });
}

/** insert edit: source range of a media at `at` on `track`, later clips pushed right */
export function insertEdit(doc: CutDoc, init: ClipInit, opts: EditOptions = {}): Edit | null {
  const e = addClips(doc, [init], { ...opts, mode: "insert" });
  return e && { ...e, kind: "edit.insert", label: "Insert edit", summary: "inserted a clip" };
}

/** overwrite edit: source range of a media at `at` on `track`, replacing what is there */
export function overwriteEdit(doc: CutDoc, init: ClipInit, opts: EditOptions = {}): Edit | null {
  const e = addClips(doc, [init], { ...opts, mode: "overwrite" });
  return e && { ...e, kind: "edit.overwrite", label: "Overwrite edit", summary: "overwrote with a clip" };
}

function liveIds(d: Draft, ids: Iterable<string>): Clip[] {
  const out: Clip[] = [];
  for (const id of new Set(ids)) {
    const c = d.get("clips", id);
    if (c && !isLocked(d, c.track)) out.push(c);
  }
  return out;
}

/** lift: remove clips and leave their gaps */
export function removeClips(doc: CutDoc, ids: Iterable<string>): Edit | null {
  const d = new Draft(doc);
  const list = liveIds(d, ids);
  const gone = new Set(list.map((c) => c.id));
  for (const c of d.list("clips")) {
    if (gone.has(c.id) || !c.transition_in) continue;
    const p = transitionPartner(d.doc, c);
    if (p && gone.has(p.id)) d.set("clips", c.id, { transition_in: null });
  }
  for (const c of list) d.remove("clips", c.id);
  const n = list.length;
  return d.finish("clip.lift", `Delete ${pluralCap(n, "clip")}`, `deleted ${plural(n, "clip")}`, { select: { clips: [] } });
}

/** ripple delete: remove clips and close the gaps they leave (sync lock shifts the rest) */
export function rippleDelete(doc: CutDoc, ids: Iterable<string>, opts: EditOptions = {}): Edit | null {
  const sync = opts.sync ?? true;
  const d = new Draft(doc);
  const list = liveIds(d, ids);
  if (!list.length) return null;
  const gone = new Set(list.map((c) => c.id));
  for (const c of d.list("clips")) {
    if (gone.has(c.id) || !c.transition_in) continue;
    const p = transitionPartner(d.doc, c);
    if (p && gone.has(p.id)) d.set("clips", c.id, { transition_in: null });
  }
  const byTrack = new Map<string, [number, number][]>();
  for (const c of list) {
    const l = byTrack.get(c.track) ?? [];
    l.push([c.start, clipEnd(c)]);
    byTrack.set(c.track, l);
  }
  for (const c of list) d.remove("clips", c.id);
  // close every freed segment, right to left so earlier coordinates hold. Time freed on every
  // edited track is closed once with sync lock (scenes, markers, other tracks follow); time
  // freed on only some edited tracks closes on those tracks alone.
  const freed = new Map<string, [number, number][]>();
  for (const [track, ivs] of byTrack) {
    const rest = clipsOn(d, track);
    freed.set(track, unionIntervals(ivs).flatMap(([a, b]) => freeSegments(a, b, rest)));
  }
  let common: [number, number][] = sync ? [...freed.values()].reduce((acc, segs) => intersectIntervals(acc, segs)) : [];
  common = common.filter(([a, b]) => b > a);
  const jobs: { track: string; a: number; b: number; global: boolean }[] = [];
  for (const [track, segs] of freed) for (const [a, b] of subtractIntervals(segs, common)) jobs.push({ track, a, b, global: false });
  const first = [...byTrack.keys()][0];
  for (const [a, b] of common) jobs.push({ track: first, a, b, global: true });
  jobs.sort((p, q) => q.b - p.b || Number(p.global) - Number(q.global));
  for (const j of jobs) rippleShift(d, j.track, j.b, j.a - j.b, j.global);
  dropDangling(d);
  const n = list.length;
  return d.finish("clip.rippleDelete", `Ripple delete ${pluralCap(n, "clip")}`, `ripple-deleted ${plural(n, "clip")}`, { select: { clips: [] } });
}

/** tracks a clip may move to: same class (visual: video/overlay; audio) */
function trackClass(t: Pick<Track, "kind">): "visual" | "audio" {
  return isVisualTrack(t) ? "visual" : "audio";
}

export interface MoveOptions extends EditOptions {
  /** magnetic: lift the clips out (closing their gaps) and insert them at the drop point */
  magnetic?: boolean;
  /** coalesce key, e.g. "nudge" */
  coalesce?: string;
}

/**
 * Move clips by `delta` frames and `trackShift` tracks (within their track class; the shift
 * is clamped so every clip stays on a track, and locked target tracks refuse the move).
 */
export function moveClips(doc: CutDoc, ids: Iterable<string>, delta: number, trackShift = 0, opts: MoveOptions = {}): Edit | null {
  const d = new Draft(doc);
  const list = liveIds(d, ids).sort((a, b) => a.start - b.start);
  if (!list.length) return null;
  // clamp delta so nothing starts before 0
  const minStart = Math.min(...list.map((c) => c.start));
  delta = Math.max(delta, -minStart);
  // per class track lists and clamped shift
  const tracks = d.list("tracks");
  const cls = { visual: tracks.filter((t) => isVisualTrack(t)), audio: tracks.filter((t) => !isVisualTrack(t)) };
  let lo = -Infinity;
  let hi = Infinity;
  for (const c of list) {
    const t = d.get("tracks", c.track)!;
    const arr = cls[trackClass(t)];
    const i = arr.findIndex((x) => x.id === t.id);
    lo = Math.max(lo, -i);
    hi = Math.min(hi, arr.length - 1 - i);
  }
  trackShift = Math.max(lo, Math.min(hi, trackShift));
  const target = new Map<string, string>();
  for (const c of list) {
    const t = d.get("tracks", c.track)!;
    const arr = cls[trackClass(t)];
    const nt = arr[arr.findIndex((x) => x.id === t.id) + trackShift];
    if (nt.locked) return null;
    target.set(c.id, nt.id);
  }
  if (!delta && !trackShift) return null;
  const moved = new Set(list.map((c) => c.id));

  // transitions between a moved and an unmoved clip are dropped
  for (const c of d.list("clips")) {
    if (!c.transition_in) continue;
    const p = transitionPartner(d.doc, c);
    if (!p) continue;
    if (moved.has(c.id) !== moved.has(p.id) || (moved.has(c.id) && target.get(c.id) !== target.get(p.id))) d.set("clips", c.id, { transition_in: null });
  }

  const n = list.length;
  const singleTrack = new Set(list.map((c) => c.track)).size === 1;
  if (opts.magnetic && singleTrack) {
    magneticMove(d, list, delta, target.get(list[0].id)!);
  } else {
    for (const c of list) {
      const cur = d.get("clips", c.id)!;
      const ns = cur.start + delta;
      clearRange(d, target.get(c.id)!, ns, ns + clipDuration(cur), moved);
    }
    for (const c of list) {
      const cur = d.get("clips", c.id)!;
      d.set("clips", c.id, { start: cur.start + delta, track: target.get(c.id)! });
    }
  }
  dropDangling(d);
  return d.finish("clip.move", `Move ${pluralCap(n, "clip")}`, `moved ${plural(n, "clip")}`, { coalesce: opts.coalesce, select: { clips: list.map((c) => c.id) } });
}

/** FCP-style magnetic move of clips that share one source track */
function magneticMove(d: Draft, list: Clip[], delta: number, targetTrack: string): void {
  const src = list[0].track;
  const moved = new Set(list.map((c) => c.id));
  const m0 = Math.min(...list.map((c) => c.start));
  const m1 = Math.max(...list.map((c) => clipEnd(c)));
  const L = m1 - m0;
  // 1. close the freed time on the source track
  const rest = clipsOn(d, src).filter((c) => !moved.has(c.id));
  const freed = unionIntervals(list.map((c) => [c.start, clipEnd(c)] as [number, number])).flatMap(([a, b]) => freeSegments(a, b, rest));
  const closed = (f: number) => f - freed.reduce((acc, [a, b]) => acc + Math.max(0, Math.min(b, f) - a), 0);
  for (const c of rest) {
    const ns = closed(c.start);
    if (ns !== c.start) d.set("clips", c.id, { start: ns });
  }
  // 2. drop point in the closed timeline, snapped out of any clip it lands in
  let P = Math.max(0, closed(m0) + delta);
  if (targetTrack !== src) P = Math.max(0, m0 + delta);
  const tgt = clipsOn(d, targetTrack).filter((c) => !moved.has(c.id));
  for (const c of tgt) {
    const e = clipEnd(c);
    if (c.start < P && P < e) {
      P = P - c.start < e - P ? c.start : e;
      // a transition window would be cut: go to the end of the pair
      const nx = tgt.find((x) => x.transition_in && transitionPartner(d.doc, x)?.id === c.id);
      if (nx && P > nx.start) P = clipEnd(nx);
      break;
    }
  }
  // 3. open space and place the block
  for (const c of tgt) if (c.start >= P) d.set("clips", c.id, { start: d.get("clips", c.id)!.start + L });
  for (const c of list) d.set("clips", c.id, { start: P + (c.start - m0), track: targetTrack });
}

export interface TrimOptions extends EditOptions {
  /** ripple: the clip's edit point moves and later clips follow (⌥ in the bay) */
  ripple?: boolean;
}

/**
 * Trim a clip edge to timeline frame `frame` (for a ripple head trim, `frame` is where the
 * head would be dragged to: the clip stays put and loses/gains that much of its head).
 */
export function trimClip(doc: CutDoc, id: string, edge: "start" | "end", frame: number, opts: TrimOptions = {}): Edit | null {
  const d = new Draft(doc);
  const c = d.get("clips", id);
  if (!c || isLocked(d, c.track)) return null;
  const s = c.speed || 1;
  const end = clipEnd(c);
  const still = isStill(doc, c, opts.media);
  const limit = sourceLimit(doc, c, opts.media);
  const sync = opts.sync ?? true;
  const label = (r: boolean) => (r ? "Ripple trim" : "Trim");
  if (edge === "end") {
    let newEnd = Math.max(c.start + 1, frame);
    // the incoming clip of a transition must outlast the outgoing one
    const partner = c.transition_in ? transitionPartner(d.doc, c) : null;
    if (partner) newEnd = Math.max(newEnd, clipEnd(partner) + 1);
    if (limit !== null) newEnd = Math.min(newEnd, c.start + Math.floor((limit - c.in) / s + 1e-9));
    const nx = nextClip(d.doc, c);
    // rippling an outgoing clip carries the overlapping incoming one along: keep it after our start
    if (opts.ripple && nx && nx.start < end) newEnd = Math.max(newEnd, c.start + (end - nx.start) + 1);
    if (!opts.ripple && nx) {
      const overlapping = nx.start < end;
      newEnd = Math.min(newEnd, overlapping ? Math.min(end, clipEnd(nx) - 1) : nx.start);
    }
    const n = srcFrames(newEnd - c.start, s);
    const actualEnd = c.start + Math.round(n / s);
    if (actualEnd === end && c.out === c.in + n) return null;
    d.set("clips", id, { out: c.in + n, fade_out: Math.min(c.fade_out, actualEnd - c.start), fade_in: Math.min(c.fade_in, actualEnd - c.start) });
    if (opts.ripple) {
      const delta = actualEnd - end;
      const follow = shiftLater(d, c, delta);
      if (sync) syncOthers(d, c.track, end, delta, follow);
    }
    dropDangling(d);
    return d.finish(opts.ripple ? "clip.rippleTrim" : "clip.trim", `${label(!!opts.ripple)} clip`, `trimmed ${c.name ? `“${c.name}”` : "a clip"}`, { coalesce: `trim:${id}`, select: { clips: [id] } });
  }
  // head
  if (opts.ripple) {
    let deltaHead = frame - c.start; // + shortens, - extends
    if (!still || limit !== null) deltaHead = Math.max(deltaHead, -Math.floor(c.in / s + 1e-9));
    let minDur = 1;
    const nx = nextClip(d.doc, c);
    if (nx && nx.start < end) minDur = Math.max(minDur, end - nx.start + 1);
    const partner = c.transition_in ? transitionPartner(d.doc, c) : null;
    if (partner) minDur = Math.max(minDur, clipEnd(partner) + 1 - c.start);
    deltaHead = Math.min(deltaHead, clipDuration(c) - minDur);
    if (deltaHead <= 0 && frame > c.start) return null;
    if (!deltaHead) return null;
    let inn = c.in + Math.round(deltaHead * s);
    let out = c.out;
    if (inn < 0) {
      out -= inn;
      inn = 0;
    }
    inn = Math.min(inn, out - 1);
    const newEnd = c.start + Math.round((out - inn) / s);
    d.set("clips", id, { in: inn, out, fade_in: Math.min(c.fade_in, newEnd - c.start), fade_out: Math.min(c.fade_out, newEnd - c.start) });
    const delta = newEnd - end;
    const follow = shiftLater(d, c, delta);
    if (sync) syncOthers(d, c.track, end, delta, follow);
    dropDangling(d);
    return d.finish("clip.rippleTrim", "Ripple trim clip", `trimmed ${c.name ? `“${c.name}”` : "a clip"}`, { coalesce: `trim:${id}`, select: { clips: [id] } });
  }
  let newStart = Math.min(frame, end - 1);
  const nxo = nextClip(d.doc, c);
  if (nxo && nxo.start < end) newStart = Math.min(newStart, nxo.start - 1);
  newStart = Math.max(0, newStart);
  if (!still || limit !== null) newStart = Math.max(newStart, c.start - Math.floor(c.in / s + 1e-9));
  const pv = previousClip(d.doc, c);
  if (pv) {
    const pe = clipEnd(pv);
    const allow = c.transition_in && pe > c.start ? c.transition_in.frames : 0;
    newStart = Math.max(newStart, pe - allow, pv.start + 1);
    if (!allow) newStart = Math.max(newStart, pe);
  }
  if (newStart === c.start) return null;
  let patch: Partial<Clip>;
  if (still && limit === null && c.in + Math.round((newStart - c.start) * s) < 0) {
    const n = srcFrames(end - newStart, s);
    patch = { start: newStart, in: 0, out: n };
  } else patch = headTrimmed(c, newStart);
  const dur = end - newStart;
  d.set("clips", id, { ...patch, fade_in: Math.min(c.fade_in, dur), fade_out: Math.min(c.fade_out, dur) });
  dropDangling(d);
  return d.finish("clip.trim", "Trim clip", `trimmed ${c.name ? `“${c.name}”` : "a clip"}`, { coalesce: `trim:${id}`, select: { clips: [id] } });
}

/**
 * Shift every clip on `c`'s track that starts after `c` by `delta` (a ripple of `c`'s length);
 * returns their old -> new starts, for scenes and markers to follow (rippleSequence).
 */
function shiftLater(d: Draft, c: Clip, delta: number): Map<number, number> {
  const follow = new Map<number, number>();
  if (!delta) return follow;
  for (const o of clipsOn(d, c.track)) {
    if (o.id === c.id || o.start <= c.start) continue;
    follow.set(o.start, o.start + delta);
    d.set("clips", o.id, { start: o.start + delta });
  }
  return follow;
}

/** sync-lock companion of a ripple on one track: other tracks, scenes, markers (`follow`: see rippleSequence) */
function syncOthers(d: Draft, trackId: string, at: number, delta: number, follow?: ReadonlyMap<number, number>): void {
  if (!delta) return;
  for (const t of d.list("tracks")) {
    if (t.id === trackId || t.locked) continue;
    const clips = clipsOn(d, t.id);
    if (delta < 0 && clips.some((c) => c.start < at && clipEnd(c) > at + delta)) continue;
    for (const c of shiftable(d, t.id, at)) d.set("clips", c.id, { start: Math.max(0, c.start + delta) });
  }
  rippleSequence(d, at, delta, follow);
}

/** clips that follow a ripple at `at`: those starting there or later, except the incoming clip
 * of a transition whose outgoing clip starts before `at` (the pair stays together) */
function shiftable(d: Draft, trackId: string, at: number): Clip[] {
  const clips = clipsOn(d, trackId);
  const stay = new Set<string>();
  for (const c of clips) {
    if (c.start < at) {
      stay.add(c.id);
      continue;
    }
    const p = c.transition_in ? transitionPartner(d.doc, c) : null;
    if (p && stay.has(p.id)) stay.add(c.id);
  }
  return clips.filter((c) => !stay.has(c.id));
}

/**
 * Blade: split clips at `frame`. `ids` limits it to those clips (the selection); otherwise every
 * clip under the frame on unlocked tracks (or `trackIds`). Clips inside a transition window
 * are not split.
 */
export function splitClips(doc: CutDoc, frame: number, opts: { ids?: Iterable<string>; trackIds?: Iterable<string> } = {}): Edit | null {
  const d = new Draft(doc);
  const only = opts.ids ? new Set(opts.ids) : null;
  const tracks = opts.trackIds ? new Set(opts.trackIds) : null;
  const created: string[] = [];
  const kept: string[] = [];
  for (const c of [...d.list("clips")]) {
    if (only && !only.has(c.id)) continue;
    if (tracks && !tracks.has(c.track)) continue;
    if (isLocked(d, c.track)) continue;
    if (!(c.start < frame && frame < clipEnd(c))) continue;
    const p = c.transition_in ? transitionPartner(d.doc, c) : null;
    if (p && frame <= clipEnd(p)) continue;
    const nx = d.list("clips").find((x) => x.track === c.track && x.transition_in && transitionPartner(d.doc, x)?.id === c.id);
    if (nx && frame >= nx.start) continue;
    const rid = splitAt(d, d.get("clips", c.id)!, frame);
    if (rid) {
      created.push(rid);
      kept.push(c.id);
    }
  }
  const n = kept.length;
  return d.finish("clip.split", n === 1 ? "Split clip" : `Split ${n} clips`, `split ${plural(n, "clip")}`, { select: { clips: created }, at: frame });
}

export function setClips(doc: CutDoc, ids: Iterable<string>, patch: Partial<Clip>, label = "Change clip", opts: { coalesce?: string } = {}): Edit | null {
  const d = new Draft(doc);
  const list = liveIds(d, ids);
  for (const c of list) {
    const p: Partial<Clip> = { ...patch };
    delete (p as { id?: unknown }).id;
    delete (p as { start?: unknown }).start;
    delete (p as { track?: unknown }).track;
    delete (p as { in?: unknown }).in;
    delete (p as { out?: unknown }).out;
    delete (p as { speed?: unknown }).speed;
    delete (p as { transition_in?: unknown }).transition_in;
    const dur = clipDuration(c);
    if (p.fade_in !== undefined) p.fade_in = Math.max(0, Math.min(dur, Math.round(p.fade_in)));
    if (p.fade_out !== undefined) p.fade_out = Math.max(0, Math.min(dur, Math.round(p.fade_out)));
    if (p.opacity !== undefined) p.opacity = Math.max(0, Math.min(1, p.opacity));
    if (p.volume !== undefined) p.volume = Math.max(0, Math.min(VOLUME_MAX, p.volume));
    if (p.generator !== undefined && c.media !== null) delete p.generator;
    d.set("clips", c.id, p as Record<string, unknown>);
  }
  const n = list.length;
  const noun = n === 1 ? (list[0].name ? `“${list[0].name}”` : "a clip") : `${n} clips`;
  return d.finish("clip.set", label, `changed ${noun}`, { coalesce: opts.coalesce, select: { clips: list.map((c) => c.id) } });
}

export const setVolume = (doc: CutDoc, ids: Iterable<string>, volume: number) => setClips(doc, ids, { volume }, "Change volume", { coalesce: "volume" });

/**
 * Swap a media clip's media (cut-lite): it keeps its place, in point, speed, fades and
 * transitions; `out` is clamped to the new media's length (an `in` at or past that length starts
 * over at 0), fades to the new length, transitions retimed to the new overlap. null: not a media
 * clip, a locked track, or the same media.
 *
 * Its name stays (POLISH 5): a clip without a name of its own, shown by its media's file name, is
 * named after the old media (refs by that name keep working); a clip named exactly like the new
 * media drops the name (it would show that anyway: swapping back restores the clip exactly).
 * Needs `opts.media` for the names.
 */
export function setClipMedia(doc: CutDoc, id: string, mediaId: string, opts: EditOptions = {}): Edit | null {
  const d = new Draft(doc);
  const c = d.get("clips", id);
  if (!c || isLocked(d, c.track) || c.media === null || c.media === mediaId) return null;
  const lim = sourceLimit(doc, { media: mediaId }, opts.media);
  let inn = c.in;
  let out = c.out;
  if (lim !== null && out > lim) {
    if (inn >= lim) {
      out = Math.min(out - inn, lim);
      inn = 0;
    } else out = lim;
  }
  const dur = clipDuration({ in: inn, out, speed: c.speed });
  const oldName = opts.media?.(c.media)?.name;
  const newName = opts.media?.(mediaId)?.name;
  const own = c.name?.trim() ?? "";
  const name = !own && oldName && oldName !== newName ? { name: oldName } : own && newName && own === newName ? { name: undefined } : {};
  d.set("clips", id, { media: mediaId, in: inn, out, fade_in: Math.min(c.fade_in, dur), fade_out: Math.min(c.fade_out, dur), ...name });
  dropDangling(d);
  return d.finish("clip.media", "Replace media", "replaced a clip's media", { select: { clips: [id] } });
}
export const setOpacity = (doc: CutDoc, ids: Iterable<string>, opacity: number) => setClips(doc, ids, { opacity }, "Change opacity", { coalesce: "opacity" });
export const setFades = (doc: CutDoc, ids: Iterable<string>, fades: { fade_in?: number; fade_out?: number }) => setClips(doc, ids, fades, "Change fades", { coalesce: "fades" });

/** retime clips; with ripple (default) later clips on the track follow the new length */
export function setSpeed(doc: CutDoc, ids: Iterable<string>, speed: number, opts: TrimOptions = {}): Edit | null {
  const ripple = opts.ripple ?? true;
  const sync = opts.sync ?? true;
  speed = Math.max(SPEED_MIN, Math.min(SPEED_MAX, Math.round(speed * 1000) / 1000));
  const d = new Draft(doc);
  const list = liveIds(d, ids).sort((a, b) => b.start - a.start);
  for (const c0 of list) {
    const c = d.get("clips", c0.id)!;
    if (c.speed === speed) continue;
    const oldEnd = clipEnd(c);
    let out = c.out;
    const newDur = Math.max(1, Math.round((out - c.in) / speed));
    if (!ripple) {
      const nx = nextClip(d.doc, c);
      if (nx) {
        const avail = (nx.start < oldEnd ? oldEnd : nx.start) - c.start;
        if (newDur > avail) out = c.in + srcFrames(avail, speed);
        if (Math.round((out - c.in) / speed) > avail) continue; // can't fit at this speed
      }
    }
    // a transition pair must survive the retime: the outgoing clip outlasts the overlap,
    // the incoming clip outlasts the outgoing one
    const finalDur = Math.round((out - c.in) / speed);
    if (finalDur < 1) continue;
    const nxt = nextClip(d.doc, c);
    if (nxt && nxt.start < oldEnd && finalDur <= oldEnd - nxt.start) continue;
    const prt = c.transition_in ? transitionPartner(d.doc, c) : null;
    if (prt && c.start + finalDur <= clipEnd(prt)) continue;
    d.set("clips", c.id, { speed, out });
    const cur = d.get("clips", c.id)!;
    const dur = clipDuration(cur);
    d.set("clips", c.id, { fade_in: Math.min(cur.fade_in, dur), fade_out: Math.min(cur.fade_out, dur) });
    if (ripple) {
      const delta = clipEnd(cur) - oldEnd;
      const follow = shiftLater(d, cur, delta);
      if (sync) syncOthers(d, c.track, oldEnd, delta, follow);
    }
  }
  dropDangling(d);
  const n = list.length;
  return d.finish("clip.speed", `Change speed`, `changed the speed of ${plural(n, "clip")}`, { coalesce: "speed", select: { clips: list.map((c) => c.id) } });
}

/**
 * Set (or with null, remove) the transition into clip `id` from the previous clip on its
 * track. The overlap is made from the incoming clip's head handle first, then the outgoing
 * clip's tail handle, and only then by pulling the incoming clip (and the rest of the track)
 * earlier.
 */
/**
 * How a transition gets its overlap (cut-lite, FIXES D2). Absent: the editor's rule (see
 * setTransition). "overlap": no handles; the incoming clip and every later clip on its track move
 * earlier by the missing frames (clip lengths kept, the cut gets shorter; with `sync` the other
 * tracks, scenes and markers ripple too). "extend": nothing moves; the overlap comes from source
 * handles, centred on the edit (half from the incoming clip's head handle, half from the outgoing
 * clip's tail handle, the other side giving more when one has less); null when they don't add up
 * (transitionRoom says how much each side has).
 */
export type TransitionMode = "overlap" | "extend";

export interface TransitionRoom {
  /** the outgoing clip (null: none touching) */
  prev: string | null;
  /** frames the clips already overlap */
  overlap: number;
  /** the longest transition the clips allow (lengths and neighbouring transitions), before handles */
  max: number;
  /** timeline frames the incoming clip can reach earlier from its source head handle (up to `max - overlap`) */
  head: number;
  /** timeline frames the outgoing clip can run later from its source tail handle (up to `max - overlap`) */
  tail: number;
}

/** what a transition into `id` has to work with (null: no clip, a locked track, or nothing to blend from) */
export function transitionRoom(doc: CutDoc, id: string, opts: EditOptions = {}): TransitionRoom | null {
  const c = doc.clips.find((x) => x.id === id);
  if (!c || isLocked(new Draft(doc), c.track)) return null;
  const p = previousClip(doc, c);
  if (!p || clipEnd(p) < c.start) return null;
  const lim = transitionLimit(doc, p, c);
  const overlap = clipEnd(p) - c.start;
  const room = Math.max(0, lim - overlap);
  return { prev: p.id, overlap, max: Math.max(0, lim), head: headExtension(doc, c, room, opts).frames, tail: tailExtension(doc, p, room, opts) };
}

/** the longest transition between p and c: lengths, and never three clips at once */
function transitionLimit(doc: CutDoc, p: Clip, c: Clip, want = Infinity): number {
  let F = Math.min(Math.round(want), clipDuration(p) - 1, clipDuration(c) - 1);
  // never three clips at once: c may not reach back into p's own incoming transition
  const q = p.transition_in ? transitionPartner(doc, p) : null;
  if (q) F = Math.min(F, clipEnd(p) - clipEnd(q));
  // p's tail may not reach c's own outgoing transition
  const nxt = nextClip(doc, c);
  if (nxt && nxt.start < clipEnd(c)) F = Math.min(F, nxt.start - c.start);
  return F;
}

/** the incoming clip's head handle: up to `want` timeline frames earlier, its end staying put (at speed != 1 in whole source frames) */
function headExtension(doc: CutDoc, c: Clip, want: number, opts: EditOptions): { frames: number; patch: { in: number; out: number; start: number } | null } {
  if (want <= 0) return { frames: 0, patch: null };
  const s = c.speed || 1;
  const still = isStill(doc, c, opts.media) && sourceLimit(doc, c, opts.media) === null;
  const end = clipEnd(c);
  const at = (hs: number) => {
    const inn = c.in - hs;
    const r = still && inn < 0 ? { in: 0, out: c.out - inn } : { in: inn, out: c.out };
    return { ...r, start: end - Math.round((r.out - r.in) / s) };
  };
  let hs = Math.floor(Math.min(want, c.start) * s + 1e-9);
  if (!still) hs = Math.min(hs, c.in);
  while (hs > 0 && (at(hs).start < 0 || c.start - at(hs).start > want)) hs--;
  if (hs <= 0) return { frames: 0, patch: null };
  const r = at(hs);
  return { frames: c.start - r.start, patch: r };
}

/** the outgoing clip's tail handle: up to `want` timeline frames later */
function tailExtension(doc: CutDoc, p: Clip, want: number, opts: EditOptions): number {
  if (want <= 0) return 0;
  const ps = p.speed || 1;
  const lim = sourceLimit(doc, p, opts.media);
  const pstill = isStill(doc, p, opts.media) && lim === null;
  const avail = pstill || lim === null ? want : Math.floor((lim - p.out) / ps + 1e-9);
  return Math.max(0, Math.min(want, avail));
}

/** extend p's tail by `t` timeline frames (in whole source frames); returns the frames gained */
function extendTail(d: Draft, p: Clip, t: number): number {
  if (t <= 0) return 0;
  const pe = clipEnd(p);
  d.set("clips", p.id, { out: p.in + srcFrames(clipDuration(p) + t, p.speed || 1) });
  return clipEnd(d.get("clips", p.id)!) - pe;
}

// ---------------------------------------------------------------- how a transition was made (POLISH 1)

const NO_MADE: TransitionMade = { head: 0, tail: 0, slide: 0 };

/** a transition's record (`made`) as whole frames >= 0; null when it has none (older, or another app's) */
export function transitionMade(tr: Pick<Transition, "made"> | null | undefined): TransitionMade | null {
  const m = tr?.made as Partial<TransitionMade> | undefined;
  if (!m || typeof m !== "object") return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  return { head: n(m.head), tail: n(m.tail), slide: n(m.slide), ...(m.sync === true ? { sync: true } : {}) };
}

/** frames of overlap to give back, per part: `slide` (the incoming clip and later ones move later), `tail` (off the outgoing clip's tail), `head` (off the incoming clip's head) */
export interface GiveBack {
  slide: number;
  tail: number;
  head: number;
}

/**
 * How `k` frames of a transition's overlap come back (removing it, or making it shorter):
 * - no mode: the way it was made (`made`): what slid slides back, a borrowed tail handle goes back,
 *   then a borrowed head handle; whatever the record doesn't cover comes off the incoming clip's
 *   head (the old rule, and the only one for a transition without a record);
 * - "overlap": the incoming clip and every later clip on its track slide later by k (lengths kept);
 * - "extend": nothing moves; the borrowed handles go back (the record's tail and head first, the
 *   rest half off each clip, like extend made it).
 */
export function giveBackPlan(k: number, made: TransitionMade | null, mode?: TransitionMode): GiveBack {
  if (k <= 0) return { slide: 0, tail: 0, head: 0 };
  if (mode === "overlap") return { slide: k, tail: 0, head: 0 };
  const m = made ?? NO_MADE;
  if (mode === "extend") {
    let tail = Math.min(m.tail, k);
    let head = Math.min(m.head, k - tail);
    const rest = k - tail - head;
    tail += Math.floor(rest / 2);
    head += rest - Math.floor(rest / 2);
    return { slide: 0, tail, head };
  }
  const slide = Math.min(m.slide, k);
  const tail = Math.min(m.tail, k - slide);
  return { slide, tail, head: k - slide - tail };
}

/**
 * Give back `plan` frames of the overlap between the outgoing clip `pId` and the incoming `cId`:
 * `slide` moves c and every later clip on its track later (`sync`: the other unlocked tracks,
 * scenes and markers too), `tail` trims p's end, `head` trims c's head. A clip keeps at least a
 * frame (and an outgoing clip stays past its own incoming transition): what one side can't give,
 * the other does. Returns what each part really gave.
 */
function giveBack(d: Draft, cId: string, pId: string, plan: GiveBack, sync: boolean): GiveBack {
  const k = plan.slide + plan.tail + plan.head;
  const got: GiveBack = { slide: 0, tail: 0, head: 0 };
  let c = d.get("clips", cId)!;
  if (plan.slide > 0) {
    const at = c.start;
    const follow = new Map<number, number>();
    for (const o of clipsOn(d, c.track)) {
      if (o.id !== cId && o.start <= at) continue;
      follow.set(o.start, o.start + plan.slide);
      d.set("clips", o.id, { start: o.start + plan.slide });
    }
    if (sync) syncOthers(d, c.track, at, plan.slide, follow);
    got.slide = plan.slide;
  }
  const trimTail = (frames: number): number => {
    const p = d.get("clips", pId);
    if (!p || frames <= 0) return 0;
    const q = p.transition_in ? transitionPartner(d.doc, p) : null;
    const cur = d.get("clips", cId)!;
    const pe = clipEnd(p);
    const minEnd = Math.max(p.start + 1, q ? clipEnd(q) + 1 : 0, cur.start);
    const want = Math.max(minEnd, pe - frames);
    if (want >= pe) return 0;
    keepHead(d, p, want - p.start);
    const after = d.get("clips", pId);
    return after ? pe - clipEnd(after) : 0;
  };
  got.tail = trimTail(plan.tail);
  // the rest off c's head; when c can't lose that much at its speed, p's tail gives it
  const headWant = k - got.slide - got.tail;
  if (headWant > 0) {
    c = d.get("clips", cId)!;
    const p = d.get("clips", pId);
    const target = Math.min(p ? clipEnd(p) : c.start + headWant, c.start + headWant);
    const end = clipEnd(c);
    if (target > c.start && target < end) {
      const h = headTrimmed(c, target);
      if (h.start > c.start) {
        const dur = end - h.start;
        d.set("clips", cId, { ...h, fade_in: Math.min(c.fade_in, dur), fade_out: Math.min(c.fade_out, dur) });
        got.head = h.start - c.start;
      }
    }
    if (got.head < headWant) got.tail += trimTail(headWant - got.head);
  }
  return got;
}

/**
 * Add, retime or remove (`tr` null) the transition into clip `id`. The overlap it needs, when the
 * clips don't overlap enough yet (`opts.mode`, see TransitionMode; absent = the editor's rule):
 * first the incoming clip's head handle (it starts earlier, its end stays), then the outgoing
 * clip's tail handle (it runs longer), and only then by pulling the incoming clip and every later
 * clip on its track earlier (no other track, scene or marker moves). The transition records how
 * (`made`: head, tail, slide frames); removing it or making it shorter gives exactly that back
 * (giveBackPlan; `opts.mode` overrides: "overlap" slides the clips back later, "extend" gives
 * handles back). A transition without a record loses its overlap off the incoming clip's head.
 */
export function setTransition(doc: CutDoc, id: string, tr: Transition | null, opts: EditOptions & { mode?: TransitionMode } = {}): Edit | null {
  const d = new Draft(doc);
  const c = d.get("clips", id);
  if (!c || isLocked(d, c.track)) return null;
  const prev = c.transition_in ? transitionMade(c.transition_in) : null;
  if (!tr) {
    if (!c.transition_in) return null;
    const p = transitionPartner(d.doc, c);
    if (p && clipEnd(p) > c.start && clipEnd(p) < clipEnd(c)) {
      const k = clipEnd(p) - c.start;
      giveBack(d, id, p.id, giveBackPlan(k, prev, opts.mode), opts.mode === "overlap" ? !!opts.sync : !!prev?.sync);
      d.set("clips", id, { transition_in: null });
    } else dropTransition(d, id);
    dropDangling(d);
    return d.finish("clip.transition", "Remove transition", "removed a transition", { select: { clips: [id] } });
  }
  const p = previousClip(d.doc, c);
  if (!p) return null;
  const pe = clipEnd(p);
  if (pe < c.start) return null; // a gap: nothing to blend from
  const F = transitionLimit(d.doc, p, c, tr.frames);
  if (F < 1) return null;
  const O = pe - c.start;
  let need = F - O;
  const made: TransitionMade = { ...(prev ?? NO_MADE) };
  if (opts.mode === "overlap" && need !== 0) {
    // no handles: the incoming clip and the rest of its track move by -need (lengths kept)
    const follow = new Map<number, number>();
    for (const o of clipsOn(d, c.track)) {
      if (o.id !== id && o.start <= c.start) continue;
      follow.set(o.start, o.start - need);
      d.set("clips", o.id, { start: o.start - need });
    }
    if (opts.sync) syncOthers(d, c.track, c.start, -need, follow);
    if (need > 0) {
      if (made.slide && !made.sync !== !opts.sync) delete made.sync;
      else if (opts.sync) made.sync = true;
      made.slide += need;
    } else made.slide = Math.max(0, made.slide + need);
  } else if (need < 0 && (opts.mode === "extend" || (prev && prev.head + prev.tail + prev.slide > 0))) {
    // shorter: give back the way it was made (extend: handles only, nothing moves)
    const got = giveBack(d, id, p.id, giveBackPlan(-need, prev, opts.mode), !!prev?.sync);
    made.slide = Math.max(0, made.slide - got.slide);
    made.tail = Math.max(0, made.tail - got.tail);
    made.head = Math.max(0, made.head - got.head);
  } else if (opts.mode === "extend" && need > 0) {
    // nothing moves: half from each side's source handle, the other side giving more
    const headMax = headExtension(doc, c, need, opts).frames;
    const tailMax = tailExtension(doc, p, need, opts);
    if (headMax + tailMax < need) return null;
    let tailWant = Math.min(tailMax, Math.floor(need / 2));
    let headWant = need - tailWant;
    if (headWant > headMax) {
      headWant = headMax;
      tailWant = need - headWant;
    }
    const h = headExtension(doc, c, headWant, opts);
    if (h.patch) d.set("clips", id, h.patch);
    made.head += h.frames;
    made.tail += extendTail(d, p, need - h.frames);
  } else if (need > 0) {
    // the editor's rule: incoming head handle, then outgoing tail handle, then pull
    const h = headExtension(doc, c, need, opts);
    if (h.patch) {
      d.set("clips", id, h.patch);
      need -= h.frames;
      made.head += h.frames;
    }
    if (need > 0) {
      const t = extendTail(d, p, tailExtension(doc, p, need, opts));
      need -= t;
      made.tail += t;
    }
    // pull the incoming clip and the rest of the track earlier
    if (need > 0) {
      const cur = d.get("clips", id)!;
      const pulled = Math.min(need, cur.start);
      for (const o of clipsOn(d, c.track)) if (o.id === id || o.start > cur.start) d.set("clips", o.id, { start: Math.max(0, d.get("clips", o.id)!.start - need) });
      made.slide += pulled;
      delete made.sync; // the pull moves this track only
    }
  } else if (need < 0) {
    // a transition without a record: the old rule, off the incoming clip's head
    const cur = d.get("clips", id)!;
    d.set("clips", id, headTrimmed(cur, cur.start - need));
  }
  const fin = d.get("clips", id)!;
  const finP = d.get("clips", p.id)!;
  const overlap = Math.max(1, clipEnd(finP) - fin.start);
  // the record never claims more than the overlap (give back order: slide, tail, head)
  let over = made.head + made.tail + made.slide - overlap;
  for (const k of ["slide", "tail", "head"] as const) {
    const cut = Math.min(made[k], Math.max(0, over));
    made[k] -= cut;
    over -= cut;
  }
  if (!made.slide) delete made.sync;
  d.set("clips", id, { transition_in: { kind: tr.kind, frames: overlap, made } });
  return d.finish("clip.transition", tr.kind === "dip_black" ? "Add dip to black" : "Add cross dissolve", `added a ${tr.kind === "dip_black" ? "dip to black" : "crossfade"}`, { select: { clips: [id] } });
}

// ---------------------------------------------------------------- clipboard

export interface ClipboardData {
  /** clips with `start` relative to the earliest copied clip */
  clips: Clip[];
}

export function copyClips(doc: CutDoc, ids: Iterable<string>): ClipboardData | null {
  const set = new Set(ids);
  const clips = doc.clips.filter((c) => set.has(c.id));
  if (!clips.length) return null;
  const s0 = Math.min(...clips.map((c) => c.start));
  return { clips: clips.map((c) => ({ ...c, start: c.start - s0 })) };
}

/** paste at `at` (overwrite), onto the original tracks or shifted to start at `track` */
export function pasteClips(doc: CutDoc, data: ClipboardData, at: number, opts: EditOptions & { track?: string } = {}): Edit | null {
  let shift = 0;
  if (opts.track) {
    const tracks = doc.tracks;
    const cls = (id: string) => trackClass(tracks.find((t) => t.id === id) ?? { kind: "video" });
    const target = tracks.find((t) => t.id === opts.track);
    const first = data.clips.find((c) => target && cls(c.track) === trackClass(target));
    if (target && first) {
      const arr = tracks.filter((t) => trackClass(t) === trackClass(target));
      shift = arr.findIndex((t) => t.id === target.id) - arr.findIndex((t) => t.id === first.track);
    }
  }
  const inits: ClipInit[] = [];
  for (const c of data.clips) {
    const t = doc.tracks.find((x) => x.id === c.track);
    if (!t) continue;
    const arr = doc.tracks.filter((x) => trackClass(x) === trackClass(t));
    const nt = arr[Math.max(0, Math.min(arr.length - 1, arr.findIndex((x) => x.id === t.id) + shift))];
    const { id: _id, ...rest } = c;
    void _id;
    inits.push({ ...rest, track: nt.id, start: at + c.start });
  }
  // a transition pasted without its partner is dropped by addClips' dangling pass
  const e = addClips(doc, inits, { ...opts, mode: "overwrite" });
  return e && { ...e, kind: "clip.paste", label: `Paste ${pluralCap(inits.length, "clip")}`, summary: `pasted ${plural(inits.length, "clip")}` };
}

// ---------------------------------------------------------------- ranges

/** remove everything in [a, b) on unlocked tracks; with ripple, close the gap everywhere */
export function deleteRange(doc: CutDoc, a: number, b: number, opts: { ripple?: boolean; trackIds?: Iterable<string> } = {}): Edit | null {
  if (b <= a) return null;
  const d = new Draft(doc);
  const only = opts.trackIds ? new Set(opts.trackIds) : null;
  const tracks = d.list("tracks").filter((t) => !t.locked && (!only || only.has(t.id)));
  for (const t of tracks) clearRange(d, t.id, a, b);
  if (opts.ripple) {
    for (const t of tracks) for (const c of clipsOn(d, t.id)) if (c.start >= b) d.set("clips", c.id, { start: c.start - (b - a) });
    rippleSequence(d, b, a - b);
  }
  dropDangling(d);
  return d.finish(opts.ripple ? "range.extract" : "range.lift", opts.ripple ? "Ripple delete range" : "Delete range", opts.ripple ? "removed a range" : "cleared a range", { select: { clips: [] } });
}

/**
 * Move the content of [a, b) — clips on every unlocked track, scenes, markers — so it starts at
 * `to` (a frame outside (a, b)); what lies between shifts the other way (a rotation). Clips
 * crossing a boundary are split there; transitions whose overlap a boundary cuts are dropped.
 */
export function moveRange(doc: CutDoc, a: number, b: number, to: number, meta: { kind?: string; label?: string; summary?: string } = {}): Edit | null {
  if (b <= a || (to >= a && to <= b) || to < 0) return null;
  const d = new Draft(doc);
  const bounds = [a, b, to];
  const lo = Math.min(a, to);
  const hi = Math.max(b, to);
  // locked content can't follow the rotation: refuse rather than desync it
  for (const t of d.list("tracks")) if (t.locked && clipsOn(d, t.id).some((c) => c.start < hi && clipEnd(c) > lo)) return null;
  const tracks = d.list("tracks").filter((t) => !t.locked);
  for (const t of tracks) {
    for (const c of clipsOn(d, t.id)) {
      if (!c.transition_in) continue;
      const p = transitionPartner(d.doc, c);
      if (p && bounds.some((x) => c.start <= x && x <= clipEnd(p))) dropTransition(d, c.id);
    }
    for (const x of bounds) for (const c of clipsOn(d, t.id)) if (c.start < x && x < clipEnd(c)) splitAt(d, c, x, true);
    // a clip too short to split at its speed still straddles a boundary: refuse
    for (const x of bounds) if (clipsOn(d, t.id).some((c) => c.start < x && x < clipEnd(c))) return null;
  }
  // scenes crossing a boundary are split too
  for (const x of bounds) {
    for (const s of [...d.list("scenes")]) if (s.start < x && x < s.end) splitSceneRaw(d, s, x);
  }
  const len = b - a;
  const map =
    to < a
      ? (f: number) => (f >= to && f < a ? f + len : f >= a && f < b ? f - (a - to) : f)
      : (f: number) => (f >= b && f < to ? f - len : f >= a && f < b ? f + (to - b) : f);
  for (const t of tracks) for (const c of clipsOn(d, t.id)) {
    const ns = map(c.start);
    if (ns !== c.start) d.set("clips", c.id, { start: ns });
  }
  for (const s of [...d.list("scenes")]) {
    const ns = map(s.start);
    if (ns !== s.start) d.set("scenes", s.id, { start: ns, end: ns + (s.end - s.start) });
  }
  for (const m of d.list("markers")) {
    const nf = map(m.frame);
    if (nf !== m.frame) d.set("markers", m.id, { frame: nf });
  }
  sortScenes(d);
  fixChapters(d);
  dropDangling(d);
  return d.finish(meta.kind ?? "range.move", meta.label ?? "Move range", meta.summary ?? "moved a section");
}

// ---------------------------------------------------------------- tracks

function nextTrackName(doc: CutDoc, kind: TrackKind): string {
  const prefix = kind === "audio" ? "A" : kind === "overlay" ? "Titles " : "V";
  const used = new Set(doc.tracks.map((t) => t.name));
  if (kind === "overlay" && !used.has("Titles")) return "Titles";
  for (let i = kind === "overlay" ? 2 : 1; ; i++) if (!used.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

/** add a track: video above the other video tracks, overlay above everything visual, audio last */
export function addTrack(doc: CutDoc, kind: TrackKind, opts: { name?: string; index?: number; id?: string } = {}): Edit | null {
  const d = new Draft(doc);
  const t: Track = { id: opts.id ?? newId("track", { has: (id) => !!d.get("tracks", id) }), kind, name: opts.name ?? nextTrackName(doc, kind), muted: false, locked: false, hidden: false };
  let index = opts.index;
  if (index === undefined) {
    const tr = doc.tracks;
    const lastOf = (pred: (x: Track) => boolean) => tr.reduce((acc, x, i) => (pred(x) ? i : acc), -1);
    if (kind === "video") index = lastOf((x) => x.kind === "video") + 1 || lastOf(isVisualTrack) + 1 || 0;
    else if (kind === "overlay") index = lastOf(isVisualTrack) + 1;
    else index = tr.length;
  }
  d.add("tracks", t, index);
  return d.finish("track.add", `Add ${kind} track`, `added track ${t.name}`);
}

export function removeTrack(doc: CutDoc, id: string): Edit | null {
  const d = new Draft(doc);
  const t = d.get("tracks", id);
  if (!t) return null;
  for (const c of [...d.list("clips")]) if (c.track === id) d.remove("clips", c.id);
  d.remove("tracks", id);
  return d.finish("track.remove", `Delete track ${t.name}`, `deleted track ${t.name}`);
}

export function moveTrack(doc: CutDoc, id: string, to: number): Edit | null {
  const d = new Draft(doc);
  const t = d.get("tracks", id);
  if (!t) return null;
  d.move("tracks", id, to);
  return d.finish("track.reorder", `Move track ${t.name}`, `reordered tracks`);
}

export function setTrack(doc: CutDoc, id: string, patch: Partial<Pick<Track, "name" | "muted" | "locked" | "hidden">> & Record<string, unknown>): Edit | null {
  const d = new Draft(doc);
  const t = d.get("tracks", id);
  if (!t) return null;
  const p = { ...patch };
  delete p.id;
  delete p.kind;
  if (typeof p.name === "string") p.name = p.name.trim() || t.name;
  d.set("tracks", id, p);
  const what = p.muted !== undefined ? (p.muted ? "muted" : "unmuted") : p.locked !== undefined ? (p.locked ? "locked" : "unlocked") : p.hidden !== undefined ? (p.hidden ? "hid" : "showed") : "renamed";
  const label = { muted: "Mute", unmuted: "Unmute", locked: "Lock", unlocked: "Unlock", hid: "Hide", showed: "Show", renamed: "Rename" }[what];
  return d.finish("track.set", `${label} track ${t.name}`, `${what} track ${p.name ?? t.name}`);
}

// ---------------------------------------------------------------- scenes

function sortScenes(d: Draft): void {
  const sorted = [...d.list("scenes")].sort((a, b) => a.start - b.start || a.end - b.end);
  sorted.forEach((s, i) => d.move("scenes", s.id, i));
}

function sortedChapterIndex(d: Draft): void {
  const order = new Map(d.list("scenes").map((s, i) => [s.id, i] as const));
  const key = (c: Chapter) => Math.min(...c.scenes.map((id) => order.get(id) ?? Infinity));
  const sorted = [...d.list("chapters")].sort((a, b) => key(a) - key(b));
  sorted.forEach((c, i) => d.move("chapters", c.id, i));
}

/**
 * Restore the chapter rules: drop scene ids that no longer exist or already belong to an
 * earlier chapter, keep scene order, split a chapter whose scenes stopped being consecutive
 * (the later runs become new chapters with the same color), remove empty chapters, keep the
 * chapters sorted by scene order.
 */
function fixChapters(d: Draft): void {
  const order = new Map(d.list("scenes").map((s, i) => [s.id, i] as const));
  const owned = new Set<string>();
  for (const ch of [...d.list("chapters")]) {
    const ids = ch.scenes.filter((id) => order.has(id) && !owned.has(id));
    const uniq = [...new Set(ids)].sort((x, y) => order.get(x)! - order.get(y)!);
    const runs: string[][] = [];
    for (const id of uniq) {
      const last = runs[runs.length - 1];
      if (last && order.get(id)! === order.get(last[last.length - 1])! + 1) last.push(id);
      else runs.push([id]);
    }
    for (const id of uniq) owned.add(id);
    if (!runs.length) {
      d.remove("chapters", ch.id);
      continue;
    }
    d.set("chapters", ch.id, { scenes: runs[0] });
    runs.slice(1).forEach((run, k) => {
      const nc: Chapter = { ...ch, id: newId("chapter", { has: (x) => !!d.get("chapters", x) }), name: `${ch.name} (${k + 2})`, scenes: run };
      d.add("chapters", nc);
    });
  }
  sortedChapterIndex(d);
}

function removeScenesRaw(d: Draft, ids: string[]): void {
  const gone = new Set(ids);
  for (const id of ids) d.remove("scenes", id);
  for (const ch of d.list("chapters")) if (ch.scenes.some((s) => gone.has(s))) d.set("chapters", ch.id, { scenes: ch.scenes.filter((s) => !gone.has(s)) });
  fixChapters(d);
}

function nextSceneColor(doc: CutDoc): string {
  return SCENE_COLORS[doc.scenes.length % SCENE_COLORS.length];
}

/** split scene `s` at `x`; the right part joins the same chapter right after it */
function splitSceneRaw(d: Draft, s: Scene, x: number, name?: string): string {
  const id = newId("scene", { has: (q) => !!d.get("scenes", q) });
  d.set("scenes", s.id, { end: x });
  const idx = d.list("scenes").findIndex((q) => q.id === s.id) + 1;
  d.add("scenes", { ...s, id, start: x, end: s.end, name: name ?? nextName(d.doc, s.name) }, idx);
  for (const ch of d.list("chapters")) {
    const i = ch.scenes.indexOf(s.id);
    if (i >= 0) d.set("chapters", ch.id, { scenes: [...ch.scenes.slice(0, i + 1), id, ...ch.scenes.slice(i + 1)] });
  }
  return id;
}

function nextName(doc: CutDoc, base: string): string {
  const m = /^(.*?)(?:\s+(\d+))?$/.exec(base.trim());
  const stem = (m?.[1] || "Scene").trim();
  const used = new Set(doc.scenes.map((s) => s.name));
  for (let i = Number(m?.[2] ?? 1) + 1; ; i++) if (!used.has(`${stem} ${i}`)) return `${stem} ${i}`;
}

/** create a scene over [start, end); existing scenes there are trimmed, split or replaced */
export function createScene(doc: CutDoc, start: number, end: number, opts: { name?: string; color?: string; id?: string } = {}): Edit | null {
  start = Math.max(0, Math.round(start));
  end = Math.round(end);
  if (end <= start) return null;
  const d = new Draft(doc);
  let joinChapter: string | null = null;
  const removed: string[] = [];
  for (const s of [...d.list("scenes")]) {
    if (s.end <= start || s.start >= end) continue;
    if (s.start >= start && s.end <= end) removed.push(s.id);
    else if (s.start < start && s.end > end) {
      const ch = d.list("chapters").find((c) => c.scenes.includes(s.id));
      if (ch) joinChapter = ch.id;
      const right = splitSceneRaw(d, s, end);
      void right;
      d.set("scenes", s.id, { end: start });
    } else if (s.start < start) d.set("scenes", s.id, { end: start });
    else d.set("scenes", s.id, { start: end });
  }
  if (removed.length) removeScenesRaw(d, removed);
  const id = opts.id ?? newId("scene", { has: (q) => !!d.get("scenes", q) });
  const n = d.list("scenes").length + 1;
  const scene: Scene = { id, name: opts.name ?? uniqueSceneName(d.doc, `Scene ${n}`), start, end, color: opts.color ?? nextSceneColor(d.doc), notes: "" };
  const idx = d.list("scenes").filter((s) => s.start < start).length;
  d.add("scenes", scene, idx);
  if (joinChapter) {
    const ch = d.get("chapters", joinChapter)!;
    const order = new Map(d.list("scenes").map((s, i) => [s.id, i] as const));
    d.set("chapters", ch.id, { scenes: [...ch.scenes, id].sort((x, y) => order.get(x)! - order.get(y)!) });
  }
  sortScenes(d);
  fixChapters(d);
  return d.finish("scene.create", "New scene", `created scene “${scene.name}”`, { select: { scenes: [id] } });
}

function uniqueSceneName(doc: CutDoc, want: string): string {
  const used = new Set(doc.scenes.map((s) => s.name));
  if (!used.has(want)) return want;
  return nextName(doc, want);
}

export function splitScene(doc: CutDoc, id: string, frame: number): Edit | null {
  const d = new Draft(doc);
  const s = d.get("scenes", id);
  if (!s || !(s.start < frame && frame < s.end)) return null;
  const rid = splitSceneRaw(d, s, Math.round(frame));
  return d.finish("scene.split", "Split scene", `split scene “${s.name}”`, { select: { scenes: [rid] } });
}

export function setScene(doc: CutDoc, id: string, patch: Partial<Pick<Scene, "name" | "color" | "notes">> & Record<string, unknown>): Edit | null {
  const d = new Draft(doc);
  const s = d.get("scenes", id);
  if (!s) return null;
  const p = { ...patch };
  delete p.id;
  delete p.start;
  delete p.end;
  if (typeof p.name === "string") p.name = p.name.trim() || s.name;
  d.set("scenes", id, p);
  const what = p.name !== undefined ? `renamed scene “${s.name}” to “${p.name}”` : p.color !== undefined ? `recolored scene “${s.name}”` : `edited scene “${s.name}”`;
  return d.finish("scene.set", p.name !== undefined ? "Rename scene" : p.color !== undefined ? "Recolor scene" : "Edit scene", what, { coalesce: `scene:${id}`, select: { scenes: [id] } });
}

/**
 * Drag a scene edge to `frame`. With `roll` (default) a neighbour sharing that boundary moves
 * with it; otherwise the edge stops at the neighbour.
 */
export function moveSceneEdge(doc: CutDoc, id: string, edge: "start" | "end", frame: number, opts: { roll?: boolean } = {}): Edit | null {
  const roll = opts.roll ?? true;
  const d = new Draft(doc);
  const order = sceneOrder(doc);
  const i = order.findIndex((s) => s.id === id);
  if (i < 0) return null;
  const s = order[i];
  const prev = order[i - 1];
  const next = order[i + 1];
  frame = Math.round(frame);
  if (edge === "start") {
    let lo = 0;
    if (prev) lo = roll && prev.end === s.start ? prev.start + 1 : prev.end;
    const f = Math.max(lo, Math.min(s.end - 1, frame));
    if (f === s.start) return null;
    if (roll && prev && prev.end === s.start) d.set("scenes", prev.id, { end: f });
    d.set("scenes", id, { start: f });
  } else {
    let hi = Infinity;
    if (next) hi = roll && next.start === s.end ? next.end - 1 : next.start;
    const f = Math.min(hi, Math.max(s.start + 1, frame));
    if (f === s.end) return null;
    if (roll && next && next.start === s.end) d.set("scenes", next.id, { start: f });
    d.set("scenes", id, { end: f });
  }
  return d.finish("scene.bounds", "Move scene edge", `adjusted scene “${s.name}”`, { coalesce: `scene-edge:${id}`, select: { scenes: [id] } });
}

/** set a scene's range, clamped between its neighbours */
export function setSceneRange(doc: CutDoc, id: string, start: number, end: number): Edit | null {
  const order = sceneOrder(doc);
  const i = order.findIndex((s) => s.id === id);
  if (i < 0) return null;
  const lo = order[i - 1]?.end ?? 0;
  const hi = order[i + 1]?.start ?? Infinity;
  const st = Math.max(lo, Math.round(start));
  const en = Math.min(hi, Math.round(end));
  if (en <= st) return null;
  const d = new Draft(doc);
  d.set("scenes", id, { start: st, end: en });
  return d.finish("scene.bounds", "Change scene range", `adjusted scene “${order[i].name}”`, { select: { scenes: [id] } });
}

export function deleteScenes(doc: CutDoc, ids: Iterable<string>): Edit | null {
  const d = new Draft(doc);
  const list = [...new Set(ids)].filter((id) => d.get("scenes", id));
  if (!list.length) return null;
  const names = list.map((id) => d.get("scenes", id)!.name);
  removeScenesRaw(d, list);
  return d.finish("scene.delete", list.length === 1 ? "Delete scene" : `Delete ${list.length} scenes`, list.length === 1 ? `deleted scene “${names[0]}”` : `deleted ${list.length} scenes`, { select: { scenes: [] } });
}

/**
 * Where a scene made from clips cuts inside a transition (POLISH 8): "start" (default) where the
 * incoming clip starts (the boundary sits on a clip start, so sync-locked ripple edits carry it
 * along), "middle" halfway through the blend, "end" where the outgoing clip ends (a chapter
 * exported from there opens clean on the incoming shot).
 */
export type SceneBoundary = "start" | "middle" | "end";

function crossfadeCut(p: Clip, n: Clip, boundary: SceneBoundary = "start"): number {
  const pe = clipEnd(p);
  if (boundary === "end") return pe;
  if (boundary === "middle") return n.start + Math.floor((pe - n.start) / 2);
  return n.start;
}

/**
 * One scene per clip of a track (default: the bottom-most visible video track with clips).
 * `replace` removes every scene and chapter first; otherwise only the time no scene covers
 * gets new scenes. Overlapping clips (transitions) cut at the incoming clip's start.
 * `plainNames` names them "Scene N" instead of after their clips.
 */
/** the track autoScenes reads: `trackId`, else the first visible video track with clips, else any picture track with clips */
export function autoScenesTrack(doc: CutDoc, trackId?: string): Track | undefined {
  return (
    (trackId && doc.tracks.find((t) => t.id === trackId)) ||
    doc.tracks.find((t) => t.kind === "video" && !t.hidden && doc.clips.some((c) => c.track === t.id)) ||
    doc.tracks.find((t) => isVisualTrack(t) && doc.clips.some((c) => c.track === t.id))
  );
}

export function autoScenes(doc: CutDoc, opts: { trackId?: string; replace?: boolean; nameOf?: (c: Clip) => string | undefined; plainNames?: boolean; boundary?: SceneBoundary } = {}): Edit | null {
  const track = autoScenesTrack(doc, opts.trackId);
  if (!track) return null;
  const clips = trackClips(doc, track.id);
  if (!clips.length) return null;
  const d = new Draft(doc);
  if (opts.replace) {
    for (const ch of [...d.list("chapters")]) d.remove("chapters", ch.id);
    for (const s of [...d.list("scenes")]) d.remove("scenes", s.id);
  }
  const created: string[] = [];
  let k = d.list("scenes").length;
  clips.forEach((c, i) => {
    const nx = clips[i + 1];
    const a = c.start;
    const b = nx && nx.start < clipEnd(c) ? crossfadeCut(c, nx, opts.boundary) : clipEnd(c);
    const existing = d.list("scenes");
    const free = freeSegments(
      a,
      b,
      existing.map((s) => ({ start: s.start, in: 0, out: s.end - s.start, speed: 1 }) as Clip),
    );
    for (const [x, y] of free) {
      if (y - x < 1) continue;
      const name = uniqueSceneName(d.doc, (opts.plainNames ? "" : opts.nameOf?.(c) || c.name) || `Scene ${k + 1}`);
      const id = newId("scene", { has: (q) => !!d.get("scenes", q) });
      const idx = d.list("scenes").filter((s) => s.start < x).length;
      d.add("scenes", { id, name, start: x, end: y, color: SCENE_COLORS[k % SCENE_COLORS.length], notes: "" }, idx);
      created.push(id);
      k++;
    }
  });
  sortScenes(d);
  fixChapters(d);
  const n = created.length;
  return d.finish("scene.auto", "Scenes from clips", `made ${plural(n, "scene")} from clips`, { select: { scenes: created } });
}

/** move a scene's content to before `beforeSceneId` (null = after the last scene) */
export function reorderScene(doc: CutDoc, id: string, beforeSceneId: string | null): Edit | null {
  const order = sceneOrder(doc);
  const s = order.find((x) => x.id === id);
  if (!s || beforeSceneId === id) return null;
  const before = beforeSceneId ? order.find((x) => x.id === beforeSceneId) : null;
  const to = before ? before.start : Math.max(...order.map((x) => x.end));
  const e = moveRange(doc, s.start, s.end, to, { kind: "scene.reorder", label: "Move scene", summary: `moved scene “${s.name}”` });
  return e && { ...e, select: { scenes: [id] } };
}

// ---------------------------------------------------------------- chapters

/**
 * Group scenes into a new chapter. The chapter takes every scene from the first to the last
 * given one (chapters are consecutive); those scenes leave the chapters they were in.
 */
export function groupChapter(doc: CutDoc, sceneIds: Iterable<string>, opts: { name?: string; color?: string; id?: string } = {}): Edit | null {
  const order = sceneOrder(doc);
  const want = new Set(sceneIds);
  const idx = order.map((s, i) => (want.has(s.id) ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return null;
  const run = order.slice(Math.min(...idx), Math.max(...idx) + 1).map((s) => s.id);
  const runSet = new Set(run);
  const d = new Draft(doc);
  for (const ch of d.list("chapters")) if (ch.scenes.some((s) => runSet.has(s))) d.set("chapters", ch.id, { scenes: ch.scenes.filter((s) => !runSet.has(s)) });
  const id = opts.id ?? newId("chapter", { has: (q) => !!d.get("chapters", q) });
  const n = d.list("chapters").length + 1;
  const usedNames = new Set(d.list("chapters").map((c) => c.name));
  let name = opts.name ?? `Chapter ${n}`;
  for (let i = n + 1; !opts.name && usedNames.has(name); i++) name = `Chapter ${i}`;
  const color = opts.color ?? CHAPTER_COLORS[(n - 1) % CHAPTER_COLORS.length];
  d.add("chapters", { id, name, scenes: run, color, notes: "" });
  fixChapters(d);
  return d.finish("chapter.group", "Group into chapter", `grouped ${plural(run.length, "scene")} into chapter “${name}”`, { select: { chapters: [id], scenes: run } });
}

export function ungroupChapter(doc: CutDoc, ids: Iterable<string>): Edit | null {
  const d = new Draft(doc);
  const list = [...new Set(ids)].filter((id) => d.get("chapters", id));
  if (!list.length) return null;
  const names = list.map((id) => d.get("chapters", id)!.name);
  for (const id of list) d.remove("chapters", id);
  return d.finish("chapter.ungroup", "Ungroup chapter", list.length === 1 ? `ungrouped chapter “${names[0]}”` : `ungrouped ${list.length} chapters`, { select: { chapters: [] } });
}

export function setChapter(doc: CutDoc, id: string, patch: Partial<Pick<Chapter, "name" | "color" | "notes">> & Record<string, unknown>): Edit | null {
  const d = new Draft(doc);
  const ch = d.get("chapters", id);
  if (!ch) return null;
  const p = { ...patch };
  delete p.id;
  delete p.scenes;
  if (typeof p.name === "string") p.name = p.name.trim() || ch.name;
  d.set("chapters", id, p);
  const what = p.name !== undefined ? `renamed chapter “${ch.name}” to “${p.name}”` : p.color !== undefined ? `recolored chapter “${ch.name}”` : `edited chapter “${ch.name}”`;
  return d.finish("chapter.set", p.name !== undefined ? "Rename chapter" : p.color !== undefined ? "Recolor chapter" : "Edit chapter", what, { coalesce: `chapter:${id}`, select: { chapters: [id] } });
}

/** move a chapter (its scenes and their content) to before chapter `beforeId` (null = to the end) */
export function reorderChapter(doc: CutDoc, id: string, beforeId: string | null): Edit | null {
  const ch = doc.chapters.find((c) => c.id === id);
  if (!ch || beforeId === id) return null;
  const range = (c: Chapter) => {
    const ss = c.scenes.map((s) => doc.scenes.find((x) => x.id === s)).filter((s): s is Scene => !!s);
    return ss.length ? { start: Math.min(...ss.map((s) => s.start)), end: Math.max(...ss.map((s) => s.end)) } : null;
  };
  const r = range(ch);
  if (!r) return null;
  let to: number;
  if (beforeId) {
    const b = doc.chapters.find((c) => c.id === beforeId);
    const br = b && range(b);
    if (!br) return null;
    to = br.start;
  } else {
    to = Math.max(...doc.chapters.map((c) => range(c)?.end ?? 0));
  }
  const e = moveRange(doc, r.start, r.end, to, { kind: "chapter.reorder", label: "Move chapter", summary: `moved chapter “${ch.name}”` });
  return e && { ...e, select: { chapters: [id] } };
}

// ---------------------------------------------------------------- markers

export function addMarker(doc: CutDoc, frame: number, opts: { name?: string; color?: string | null; id?: string } = {}): Edit | null {
  const d = new Draft(doc);
  const id = opts.id ?? newId("marker", { has: (q) => !!d.get("markers", q) });
  const m: Marker = { id, frame: Math.max(0, Math.round(frame)), name: opts.name ?? `Marker ${doc.markers.length + 1}`, color: opts.color ?? null };
  d.add("markers", m);
  return d.finish("marker.add", "Add marker", `added marker “${m.name}”`);
}

export function removeMarkers(doc: CutDoc, ids: Iterable<string>): Edit | null {
  const d = new Draft(doc);
  let n = 0;
  for (const id of new Set(ids)) if (d.get("markers", id)) (d.remove("markers", id), n++);
  return d.finish("marker.remove", n === 1 ? "Delete marker" : `Delete ${n} markers`, `deleted ${plural(n, "marker")}`);
}

export function setMarker(doc: CutDoc, id: string, patch: Partial<Pick<Marker, "frame" | "name" | "color">>): Edit | null {
  const d = new Draft(doc);
  const m = d.get("markers", id);
  if (!m) return null;
  const p: Record<string, unknown> = { ...patch };
  if (typeof p.frame === "number") p.frame = Math.max(0, Math.round(p.frame));
  d.set("markers", id, p);
  return d.finish("marker.set", p.frame !== undefined ? "Move marker" : "Edit marker", `edited marker “${m.name}”`, { coalesce: `marker:${id}` });
}

// ---------------------------------------------------------------- doc

export function setDocProps(doc: CutDoc, patch: Partial<Pick<CutDoc, "background" | "width" | "height">> & Record<string, unknown>): Edit | null {
  const d = new Draft(doc);
  d.setDoc(patch);
  return d.finish("doc.set", "Change sequence settings", "changed the sequence settings");
}

/** combine several edits (each built on the result of the previous) into one undo step */
export function chain(doc: CutDoc, kind: string, label: string, summary: string, steps: ((doc: CutDoc) => Edit | null)[]): Edit | null {
  let cur = doc;
  const ops: Op[] = [];
  let select: Edit["select"];
  for (const step of steps) {
    const e = step(cur);
    if (!e) continue;
    ops.push(...e.ops);
    select = e.select ?? select;
    cur = applyEdit(cur, e);
  }
  return ops.length ? { kind, label, summary, ops, select } : null;
}

// ---------------------------------------------------------------- repair (after a merge)

/**
 * Make a doc that came out of a merge legal again, preferring to keep everything: illegal clip
 * overlaps push the later clip right; scenes re-sorted, overlaps trimmed; chapters fixed.
 * Returns the repair as an edit (null when nothing needed fixing).
 */
export function repairDoc(doc: CutDoc): Edit | null {
  const d = new Draft(doc);
  const trackIds = new Set(d.list("tracks").map((t) => t.id));
  for (const c of [...d.list("clips")]) {
    if (!trackIds.has(c.track)) {
      d.remove("clips", c.id);
      continue;
    }
    // per-clip sanity (a field-level replay can mix two sides' values)
    const p: Partial<Clip> = {};
    if (!(c.speed >= SPEED_MIN && c.speed <= SPEED_MAX)) p.speed = Math.max(SPEED_MIN, Math.min(SPEED_MAX, c.speed || 1));
    if (c.in < 0) p.in = 0;
    const inn = p.in ?? c.in;
    if (c.out <= inn) p.out = inn + Math.max(1, Math.round(p.speed ?? c.speed ?? 1));
    if (c.start < 0) p.start = 0;
    if (Object.keys(p).length) d.set("clips", c.id, p as Record<string, unknown>);
  }
  for (const t of d.list("tracks")) {
    let prev: Clip | null = null;
    let beforeEnd = -Infinity;
    for (const c0 of clipsOn(d, t.id)) {
      let c = d.get("clips", c0.id)!;
      if (prev) {
        const pe = clipEnd(prev);
        const allowed = c.transition_in?.frames ?? 0;
        const minStart = Math.max(beforeEnd, pe - allowed);
        if (c.start < minStart || (pe > c.start && clipEnd(c) <= pe)) {
          const ns = Math.max(minStart, clipEnd(c) <= pe ? pe : minStart);
          d.set("clips", c.id, { start: ns, ...(ns >= pe ? { transition_in: null } : {}) });
          c = d.get("clips", c.id)!;
        }
        beforeEnd = Math.max(beforeEnd, pe);
      }
      prev = c;
    }
  }
  sortScenes(d);
  let last: Scene | null = null;
  for (const s of [...d.list("scenes")]) {
    if (last && s.start < last.end) {
      if (s.end <= last.end) {
        removeScenesRaw(d, [s.id]);
        continue;
      }
      d.set("scenes", s.id, { start: last.end });
    }
    last = d.get("scenes", s.id) ?? last;
  }
  fixChapters(d);
  return d.finish("doc.repair", "Repair", "merged changes");
}
