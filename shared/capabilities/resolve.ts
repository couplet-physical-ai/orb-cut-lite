/**
 * Doc-level refs and positions (CONTRACT §5.1-5.2), shared by `cut_edit` (MCP), `ocl edit` and the
 * in-app agent (server/agent/ops.ts) so they all read names the same way. Pure: no DOM, no Node.
 *
 * Resolution order for every ref: exact id -> "@selection" -> exact name (case-insensitive) ->
 * the patterns of refs.ts ("V1@2s", "V1#3", "#2", "@0:02"). No match throws
 * `CapabilityError("not_found")` with `details: {kind, ref, nearest}`; several throw
 * `"ambiguous_ref"` with `details.candidates: [{id, label}]`; "@selection" / "playhead" without a
 * live editor throw `"not_in_cut"`; an unreadable time throws `"bad_time"` (time.ts).
 */
import { chapterRange, sceneOrder, sequenceDuration, trackClips } from "../model/doc";
import { clipEnd, type Chapter, type Clip, type CutDoc, type CutMedia, type Marker, type Scene, type Track } from "../model/types";
import { CapabilityError } from "./errors";
import { CHAPTER_REF_HELP, CLIP_REF_HELP, MARKER_REF_HELP, REF_PATTERNS, SCENE_REF_HELP, TRACK_REF_HELP } from "./refs";
import { parseTime, POSITION_HELP, timeLabel } from "./time";

export interface RefContext {
  /** the cut's media by id, for clip refs by media name and labels */
  media?: ReadonlyMap<string, CutMedia>;
  /** the caller's live selection in an open editor (ids); null/undefined = not in the cut -> "@selection" is not_in_cut */
  selection?: readonly string[] | null;
  /** the caller's playhead (frames); null/undefined -> "playhead" is not_in_cut */
  playhead?: number | null;
  /** field name for messages ("clips[1]", "start") */
  what?: string;
}

export type RefKind = "clip" | "track" | "scene" | "chapter" | "marker";

const norm = (s: string) => s.trim().toLowerCase();
const quote = (s: string) => `“${s}”`;
const stripExt = (s: string) => s.replace(/\.[a-z0-9]{1,5}$/i, "");

// ---------------------------------------------------------------- nearest

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Up to `n` of `candidates` closest to `ref`: case-insensitive Levenshtein distance within
 * max(3, a third of the longer string), plus candidates that start with or contain `ref` (or the
 * other way round, from 3 characters); closest first, duplicates dropped. For `details.nearest`.
 */
export function nearest(ref: string, candidates: readonly string[], n = 5): string[] {
  const a = norm(ref);
  if (!a || n <= 0) return [];
  const scored: { c: string; d: number; sub: number }[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (typeof c !== "string" || !c.trim()) continue;
    const b = norm(c);
    if (seen.has(b)) continue;
    seen.add(b);
    const d = levenshtein(a, b);
    // prefix / substring matches count only from 3 characters ("to" is not near "duraton")
    const short = Math.min(a.length, b.length) >= 3;
    const sub = !short ? 0 : b.startsWith(a) || a.startsWith(b) ? 2 : b.includes(a) || a.includes(b) ? 1 : 0;
    const limit = Math.max(3, Math.floor(Math.max(a.length, b.length) / 3));
    if (d <= limit || sub) scored.push({ c, d, sub });
  }
  scored.sort((x, y) => x.d - y.d || y.sub - x.sub || x.c.localeCompare(y.c));
  return scored.slice(0, n).map((x) => x.c);
}

// ---------------------------------------------------------------- labels and errors

/** what a clip is called: its name, its title text, its media's name, "solid #RRGGBB", or its id */
export function clipDisplayName(c: Pick<Clip, "id" | "name" | "media" | "generator">, media?: ReadonlyMap<string, CutMedia> | null): string {
  if (c.name?.trim()) return c.name.trim();
  const text = titleText(c);
  if (text) return text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text;
  const g = c.generator as { kind?: string; color?: unknown } | null;
  if (g?.kind === "solid") return `solid ${typeof g.color === "string" ? g.color : "color"}`;
  const m = c.media ? media?.get(c.media) : null;
  return m?.name ?? c.id;
}

function titleText(c: Pick<Clip, "generator">): string | null {
  const g = c.generator as { kind?: string; text?: unknown } | null;
  return g?.kind === "title" && typeof g.text === "string" && g.text.trim() ? g.text.trim() : null;
}

function trackName(doc: CutDoc, id: string): string {
  return doc.tracks.find((t) => t.id === id)?.name ?? id;
}

function clipCandidate(doc: CutDoc, c: Clip, media?: ReadonlyMap<string, CutMedia>): { id: string; label: string } {
  return { id: c.id, label: `${quote(clipDisplayName(c, media))} on ${trackName(doc, c.track)} at ${timeLabel(c.start, doc.fps)}–${timeLabel(clipEnd(c), doc.fps)}` };
}

/** the hint of a not_found: how that kind of thing is named (the timeline read lists them) */
const HINTS: Record<RefKind, string> = {
  clip: `Refer to ${CLIP_REF_HELP}.`,
  track: `Refer to ${TRACK_REF_HELP}.`,
  scene: `Refer to ${SCENE_REF_HELP}.`,
  chapter: `Refer to ${CHAPTER_REF_HELP}.`,
  marker: `Refer to ${MARKER_REF_HELP}.`,
};

/** a "did you mean" candidate: the id to use and how it reads ("“Intro”") */
export interface Suggestion {
  id: string;
  label: string;
}

/**
 * " Did you mean “Intro” (c_intro)?" / "… “A” (c_a), “B” (c_b) or “C” (c_c)?" for the first 3
 * suggestions ("" when there are none): every not_found says the fix in its MESSAGE, because many
 * MCP hosts show the model only the text, never structuredContent.
 */
export function didYouMean(list: readonly Suggestion[], max = 3): string {
  const shown = list.slice(0, max).map((c) => (c.label && c.label !== c.id ? `${c.label} (${c.id})` : c.id));
  if (!shown.length) return "";
  const joined = shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(", ")} or ${shown[shown.length - 1]}`;
  return ` Did you mean ${joined}?`;
}

/** the entities a list of nearest names/ids point at (in that order, de-duplicated) */
function suggestionsFor<T extends { id: string }>(near: readonly string[], list: readonly T[], names: (x: T) => (string | null | undefined)[], label: (x: T) => string): Suggestion[] {
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  for (const n of near) {
    const k = norm(n);
    for (const x of list) {
      if (seen.has(x.id)) continue;
      if (norm(x.id) === k || names(x).some((v) => !!v && norm(v) === k)) {
        seen.add(x.id);
        out.push({ id: x.id, label: label(x) });
      }
    }
  }
  return out.slice(0, 5);
}

function notFound(kind: RefKind, ref: string, near: string[], ctx: RefContext, message?: string, candidates: Suggestion[] = []): CapabilityError {
  return new CapabilityError("not_found", `${message ?? `No ${kind} ${quote(ref)} in this cut.`}${didYouMean(candidates)}`, {
    hint: HINTS[kind],
    details: { kind, ref, nearest: near.slice(0, 5), ...(candidates.length ? { candidates } : {}), ...(ctx.what ? { field: ctx.what } : {}) },
  });
}

/** suggestions among clips (names, title texts, media names, ids) */
function clipSuggestions(doc: CutDoc, near: readonly string[], media?: ReadonlyMap<string, CutMedia>): Suggestion[] {
  return suggestionsFor(near, doc.clips, (c) => [c.name, titleText(c), c.media ? media?.get(c.media)?.name : null], (c) => quote(clipDisplayName(c, media)));
}

const byName = <T extends { id: string; name: string }>(near: readonly string[], list: readonly T[]) => suggestionsFor(near, list, (x) => [x.name], (x) => quote(x.name));

function ambiguous(kind: RefKind, ref: string, list: { id: string; label: string }[], ctx: RefContext, why?: string): CapabilityError {
  const shown = list.slice(0, 10);
  return new CapabilityError("ambiguous_ref", `${quote(ref)} matches ${list.length} ${kind}s${why ? ` (${why})` : ""}: ${shown.map((c) => `${c.id} ${c.label}`).join("; ")}${list.length > shown.length ? "; …" : ""}. Use the id.`, {
    details: { kind, ref, candidates: shown, ...(ctx.what ? { field: ctx.what } : {}) },
  });
}

function notInCut(ref: string, ctx: RefContext): CapabilityError {
  const what = ref.toLowerCase() === "playhead" ? '"playhead" means your playhead' : '"@selection" means what you have selected';
  return new CapabilityError("not_in_cut", `${ctx.what ? `${ctx.what}: ` : ""}${what} in the open editor, but you don't have this cut open.`, {
    details: { ref, ...(ctx.what ? { field: ctx.what } : {}) },
  });
}

type Coll = "clips" | "scenes" | "chapters" | "markers";
const KIND_OF: Record<Coll, RefKind> = { clips: "clip", scenes: "scene", chapters: "chapter", markers: "marker" };

/** the selected entities of one collection, in selection order */
function selected<C extends Coll>(doc: CutDoc, coll: C, ctx: RefContext): CutDoc[C][number][] {
  if (!ctx.selection) throw notInCut("@selection", ctx);
  const list = doc[coll] as readonly { id: string }[];
  const byId = new Map(list.map((x) => [x.id, x] as const));
  const out = [...new Set(ctx.selection)].map((id) => byId.get(id)).filter((x): x is { id: string } => !!x);
  if (!out.length) throw notFound(KIND_OF[coll], "@selection", [], ctx, `You have no ${KIND_OF[coll]}s selected in the editor.`);
  return out as CutDoc[C][number][];
}

/** a 1-based "#n" index into a list */
function nth<T>(kind: RefKind, ref: string, list: readonly T[], n: number, ctx: RefContext, where = "this cut"): T {
  if (n >= 1 && n <= list.length) return list[n - 1];
  const has = list.length === 0 ? `no ${kind}s` : list.length === 1 ? `1 ${kind}` : `${list.length} ${kind}s`;
  return thrower(notFound(kind, ref, list.length ? [`#${list.length}`] : [], ctx, `No ${kind} ${quote(ref)}: ${where} has ${has}.`));
}

function thrower(err: Error): never {
  throw err;
}

function timeIn(doc: CutDoc, s: string, ctx: RefContext, ref: string): number {
  return parseTime(s, doc.fps, { what: `${ctx.what ?? "ref"} (${quote(ref)})` });
}

// ---------------------------------------------------------------- tracks

/** the cut_get track order (1 = bottom of the picture stack): what "#n" means for tracks */
export function trackOrder(doc: CutDoc): Track[] {
  return [...doc.tracks];
}

export function resolveTrack(doc: CutDoc, ref: string, ctx: RefContext = {}): Track {
  const r = String(ref).trim();
  const exact = doc.tracks.find((t) => t.id === r) ?? doc.tracks.find((t) => t.id.toLowerCase() === norm(r));
  if (exact) return exact;
  const named = doc.tracks.filter((t) => norm(t.name) === norm(r));
  if (named.length === 1) return named[0];
  if (named.length > 1) throw ambiguous("track", r, named.map((t) => ({ id: t.id, label: `${t.kind} track ${t.name}` })), ctx);
  const ix = REF_PATTERNS.index.exec(r);
  if (ix) return nth("track", r, trackOrder(doc), Number(ix.groups!.n), ctx);
  const near = nearest(r, doc.tracks.flatMap((t) => [t.name, t.id]));
  throw notFound("track", r, near, ctx, undefined, byName(near, doc.tracks));
}

// ---------------------------------------------------------------- clips

function oneClip(doc: CutDoc, ref: string, hits: Clip[], ctx: RefContext, why?: string): Clip {
  if (hits.length === 1) return hits[0];
  throw ambiguous("clip", ref, hits.map((c) => clipCandidate(doc, c, ctx.media)), ctx, why);
}

/** clips on `trackId` (or every track) running at frame `f` */
function clipsAt(doc: CutDoc, f: number, trackId?: string): Clip[] {
  return doc.clips.filter((c) => (!trackId || c.track === trackId) && c.start <= f && f < clipEnd(c));
}

/** clip ids on `trackId` closest in time to `f`, for nearest */
function closestClips(doc: CutDoc, f: number, trackId?: string): string[] {
  return doc.clips
    .filter((c) => !trackId || c.track === trackId)
    .map((c) => ({ id: c.id, d: f < c.start ? c.start - f : Math.max(0, f - clipEnd(c) + 1) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 5)
    .map((x) => x.id);
}

function clipNames(doc: CutDoc, media?: ReadonlyMap<string, CutMedia>): string[] {
  const out: string[] = [];
  for (const c of doc.clips) {
    if (c.name?.trim()) out.push(c.name.trim());
    const t = titleText(c);
    if (t) out.push(t);
    const m = c.media ? media?.get(c.media) : null;
    if (m?.name) out.push(m.name);
    out.push(c.id);
  }
  return out;
}

/** a clip on a track at a time ("V1@2s") or the n-th on a track ("V1#3"); null: not that pattern */
function clipByPattern(doc: CutDoc, r: string, ctx: RefContext): Clip | null {
  const at = REF_PATTERNS.trackAt.exec(r);
  const ix = at ? null : REF_PATTERNS.trackIndex.exec(r);
  const trackRef = at?.groups?.track ?? ix?.groups?.track;
  if (!trackRef) {
    // "@2s": the one clip at that time on any track
    const any = REF_PATTERNS.at.exec(r);
    if (!any) return null;
    const f = timeIn(doc, any.groups!.time, ctx, r);
    const hits = clipsAt(doc, f);
    if (!hits.length) {
      const near = closestClips(doc, f);
      throw notFound("clip", r, near, ctx, `No clip at ${timeLabel(f, doc.fps)}.`, clipSuggestions(doc, near, ctx.media));
    }
    return oneClip(doc, r, hits, ctx, `clips on several tracks run at ${timeLabel(f, doc.fps)}; name the track: "V1@${timeLabel(f, doc.fps)}"`);
  }
  let t: Track;
  try {
    t = resolveTrack(doc, trackRef, ctx);
  } catch (err) {
    if (err instanceof CapabilityError && err.body.code === "not_found") {
      const near = nearest(r, clipNames(doc, ctx.media));
      throw notFound("clip", r, near, ctx, `No clip ${quote(r)} in this cut (and no track ${quote(trackRef)}).`, clipSuggestions(doc, near, ctx.media));
    }
    throw err;
  }
  if (at) {
    const f = timeIn(doc, at.groups!.time, ctx, r);
    const hits = clipsAt(doc, f, t.id);
    if (!hits.length) {
      const near = closestClips(doc, f, t.id);
      throw notFound("clip", r, near, ctx, `No clip on ${t.name} at ${timeLabel(f, doc.fps)}.`, clipSuggestions(doc, near, ctx.media));
    }
    return oneClip(doc, r, hits, ctx, `a transition: both run at ${timeLabel(f, doc.fps)}`);
  }
  return nth("clip", r, trackClips(doc, t.id), Number(ix!.groups!.n), ctx, `track ${t.name}`);
}

export function resolveClip(doc: CutDoc, ref: string, ctx: RefContext = {}): Clip {
  const r = String(ref).trim();
  const exact = doc.clips.find((c) => c.id === r) ?? doc.clips.find((c) => c.id.toLowerCase() === norm(r));
  if (exact) return exact;
  if (REF_PATTERNS.selection.test(r)) {
    const sel = selected(doc, "clips", ctx);
    return oneClip(doc, r, sel, ctx, "you have several clips selected");
  }
  const n = norm(r);
  let hits = doc.clips.filter((c) => !!c.name && norm(c.name) === n);
  if (hits.length) return oneClip(doc, r, hits, ctx, "several clips have that name");
  hits = doc.clips.filter((c) => norm(titleText(c) ?? "") === n);
  if (hits.length) return oneClip(doc, r, hits, ctx, "several titles say that");
  if (ctx.media) {
    const ms = new Set([...ctx.media.values()].filter((m) => norm(m.name) === n || norm(stripExt(m.name)) === n).map((m) => m.id));
    hits = ms.size ? doc.clips.filter((c) => !!c.media && ms.has(c.media)) : [];
    if (hits.length) return oneClip(doc, r, hits, ctx, "several clips use that media");
  }
  const p = clipByPattern(doc, r, ctx);
  if (p) return p;
  const near = nearest(r, clipNames(doc, ctx.media));
  throw notFound("clip", r, near, ctx, undefined, clipSuggestions(doc, near, ctx.media));
}

function many<T extends { id: string }>(refs: readonly string[], ctx: RefContext, sel: () => T[], one: (ref: string, c: RefContext) => T): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  refs.forEach((ref, i) => {
    const list = REF_PATTERNS.selection.test(String(ref).trim()) ? sel() : [one(ref, { ...ctx, what: ctx.what ? `${ctx.what}[${i}]` : undefined })];
    for (const x of list) {
      if (seen.has(x.id)) continue;
      seen.add(x.id);
      out.push(x);
    }
  });
  return out;
}

/** clips for a list of refs; "@selection" expands to every selected clip; de-duplicated, order kept */
export function resolveClips(doc: CutDoc, refs: readonly string[], ctx: RefContext = {}): Clip[] {
  return many(refs, ctx, () => selected(doc, "clips", ctx), (r, c) => resolveClip(doc, r, c));
}

// ---------------------------------------------------------------- scenes, chapters, markers

function sceneLabel(doc: CutDoc, s: Scene): { id: string; label: string } {
  return { id: s.id, label: `scene ${quote(s.name)} ${timeLabel(s.start, doc.fps)}–${timeLabel(s.end, doc.fps)}` };
}

export function resolveScene(doc: CutDoc, ref: string, ctx: RefContext = {}): Scene {
  const r = String(ref).trim();
  const exact = doc.scenes.find((s) => s.id === r) ?? doc.scenes.find((s) => s.id.toLowerCase() === norm(r));
  if (exact) return exact;
  if (REF_PATTERNS.selection.test(r)) {
    const sel = selected(doc, "scenes", ctx);
    if (sel.length === 1) return sel[0];
    throw ambiguous("scene", r, sel.map((s) => sceneLabel(doc, s)), ctx, "you have several scenes selected");
  }
  const named = doc.scenes.filter((s) => norm(s.name) === norm(r));
  if (named.length === 1) return named[0];
  if (named.length > 1) throw ambiguous("scene", r, named.map((s) => sceneLabel(doc, s)), ctx);
  const ix = REF_PATTERNS.index.exec(r);
  if (ix) return nth("scene", r, sceneOrder(doc), Number(ix.groups!.n), ctx);
  const at = REF_PATTERNS.at.exec(r);
  if (at) {
    const f = timeIn(doc, at.groups!.time, ctx, r);
    const s = sceneOrder(doc).find((x) => x.start <= f && f < x.end);
    if (s) return s;
    const byDist = sceneOrder(doc)
      .map((x) => ({ x, d: f < x.start ? x.start - f : f - x.end + 1 }))
      .sort((a, b) => a.d - b.d);
    throw notFound("scene", r, byDist.map((y) => y.x.name), ctx, `No scene covers ${timeLabel(f, doc.fps)}.`, byDist.slice(0, 3).map((y) => ({ id: y.x.id, label: `${quote(y.x.name)} ${timeLabel(y.x.start, doc.fps)}–${timeLabel(y.x.end, doc.fps)}` })));
  }
  const near = nearest(r, doc.scenes.flatMap((s) => [s.name, s.id]));
  throw notFound("scene", r, near, ctx, undefined, byName(near, doc.scenes));
}

export function resolveScenes(doc: CutDoc, refs: readonly string[], ctx: RefContext = {}): Scene[] {
  return many(refs, ctx, () => selected(doc, "scenes", ctx), (r, c) => resolveScene(doc, r, c));
}

/** chapters in time order (by their first scene) */
function chapterOrder(doc: CutDoc): Chapter[] {
  const start = (c: Chapter) => chapterRange(doc, c)?.start ?? Infinity;
  return [...doc.chapters].sort((a, b) => start(a) - start(b));
}

function chapterLabel(doc: CutDoc, c: Chapter): { id: string; label: string } {
  const r = chapterRange(doc, c);
  return { id: c.id, label: `chapter ${quote(c.name)}${r ? ` ${timeLabel(r.start, doc.fps)}–${timeLabel(r.end, doc.fps)}` : ""}` };
}

export function resolveChapter(doc: CutDoc, ref: string, ctx: RefContext = {}): Chapter {
  const r = String(ref).trim();
  const exact = doc.chapters.find((c) => c.id === r) ?? doc.chapters.find((c) => c.id.toLowerCase() === norm(r));
  if (exact) return exact;
  if (REF_PATTERNS.selection.test(r)) {
    const sel = selected(doc, "chapters", ctx);
    if (sel.length === 1) return sel[0];
    throw ambiguous("chapter", r, sel.map((c) => chapterLabel(doc, c)), ctx, "you have several chapters selected");
  }
  const named = doc.chapters.filter((c) => norm(c.name) === norm(r));
  if (named.length === 1) return named[0];
  if (named.length > 1) throw ambiguous("chapter", r, named.map((c) => chapterLabel(doc, c)), ctx);
  const ix = REF_PATTERNS.index.exec(r);
  if (ix) return nth("chapter", r, chapterOrder(doc), Number(ix.groups!.n), ctx);
  const at = REF_PATTERNS.at.exec(r);
  if (at) {
    const f = timeIn(doc, at.groups!.time, ctx, r);
    const c = chapterOrder(doc).find((x) => {
      const rg = chapterRange(doc, x);
      return !!rg && rg.start <= f && f < rg.end && x.scenes.some((id) => doc.scenes.some((s) => s.id === id && s.start <= f && f < s.end));
    });
    if (c) return c;
    throw notFound("chapter", r, chapterOrder(doc).map((x) => x.name), ctx, `No chapter covers ${timeLabel(f, doc.fps)}.`, chapterOrder(doc).slice(0, 3).map((x) => chapterLabel(doc, x)));
  }
  const near = nearest(r, doc.chapters.flatMap((c) => [c.name, c.id]));
  throw notFound("chapter", r, near, ctx, undefined, byName(near, doc.chapters));
}

export function resolveChapters(doc: CutDoc, refs: readonly string[], ctx: RefContext = {}): Chapter[] {
  return many(refs, ctx, () => selected(doc, "chapters", ctx), (r, c) => resolveChapter(doc, r, c));
}

function markerOrder(doc: CutDoc): Marker[] {
  return [...doc.markers].sort((a, b) => a.frame - b.frame);
}

function markerLabel(doc: CutDoc, m: Marker): { id: string; label: string } {
  return { id: m.id, label: `marker ${quote(m.name)} at ${timeLabel(m.frame, doc.fps)}` };
}

export function resolveMarker(doc: CutDoc, ref: string, ctx: RefContext = {}): Marker {
  const r = String(ref).trim();
  const exact = doc.markers.find((m) => m.id === r) ?? doc.markers.find((m) => m.id.toLowerCase() === norm(r));
  if (exact) return exact;
  if (REF_PATTERNS.selection.test(r)) {
    const sel = selected(doc, "markers", ctx);
    if (sel.length === 1) return sel[0];
    throw ambiguous("marker", r, sel.map((m) => markerLabel(doc, m)), ctx, "you have several markers selected");
  }
  const named = doc.markers.filter((m) => norm(m.name) === norm(r));
  if (named.length === 1) return named[0];
  if (named.length > 1) throw ambiguous("marker", r, named.map((m) => markerLabel(doc, m)), ctx);
  const ix = REF_PATTERNS.index.exec(r);
  if (ix) return nth("marker", r, markerOrder(doc), Number(ix.groups!.n), ctx);
  const at = REF_PATTERNS.at.exec(r);
  if (at) {
    const f = timeIn(doc, at.groups!.time, ctx, r);
    const hits = doc.markers.filter((m) => m.frame === f);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw ambiguous("marker", r, hits.map((m) => markerLabel(doc, m)), ctx);
    const byDist = markerOrder(doc)
      .map((m) => ({ m, d: Math.abs(m.frame - f) }))
      .sort((a, b) => a.d - b.d);
    throw notFound("marker", r, byDist.map((x) => `${x.m.name} (${timeLabel(x.m.frame, doc.fps)})`), ctx, `No marker at ${timeLabel(f, doc.fps)}.`, byDist.slice(0, 3).map((x) => ({ id: x.m.id, label: `${quote(x.m.name)} at ${timeLabel(x.m.frame, doc.fps)}` })));
  }
  const near = nearest(r, doc.markers.flatMap((m) => [m.name, m.id]));
  throw notFound("marker", r, near, ctx, undefined, byName(near, doc.markers));
}

export function resolveMarkers(doc: CutDoc, refs: readonly string[], ctx: RefContext = {}): Marker[] {
  return many(refs, ctx, () => selected(doc, "markers", ctx), (r, c) => resolveMarker(doc, r, c));
}

// ---------------------------------------------------------------- positions

/** the end of the last clip on one track (0 when empty) */
export function trackEnd(doc: CutDoc, trackId: string): number {
  let end = 0;
  for (const c of doc.clips) if (c.track === trackId) end = Math.max(end, clipEnd(c));
  return end;
}

const ANCHOR = /^(clip|scene|chapter|marker):\s*(.+?)(?::(start|end))?$/i;

function positionBase(doc: CutDoc, s: string, ctx: RefContext & { trackId?: string | null }, what: string): number {
  const k = norm(s);
  if (k === "start") return 0;
  if (k === "end") return sequenceDuration(doc);
  if (k === "append") return ctx.trackId ? trackEnd(doc, ctx.trackId) : sequenceDuration(doc);
  if (k === "playhead") {
    if (typeof ctx.playhead !== "number" || !Number.isFinite(ctx.playhead)) throw notInCut("playhead", { ...ctx, what });
    return Math.max(0, Math.round(ctx.playhead));
  }
  const a = ANCHOR.exec(s.trim());
  if (a) {
    const kind = a[1].toLowerCase();
    const ref = a[2].trim();
    const end = a[3]?.toLowerCase() === "end";
    const rc: RefContext = { ...ctx, what };
    if (kind === "clip") {
      const c = resolveClip(doc, ref, rc);
      return end ? clipEnd(c) : c.start;
    }
    if (kind === "scene") {
      const sc = resolveScene(doc, ref, rc);
      return end ? sc.end : sc.start;
    }
    if (kind === "chapter") {
      const ch = resolveChapter(doc, ref, rc);
      const r = chapterRange(doc, ch);
      if (!r) throw notFound("chapter", ref, [], rc, `Chapter ${quote(ch.name)} has no scenes.`);
      return end ? r.end : r.start;
    }
    if (end) throw new CapabilityError("bad_time", `${what}: a marker is a single frame; write "marker:${ref}" without ":end".`, { hint: `Positions are ${POSITION_HELP}.`, details: { field: what, input: s } });
    return resolveMarker(doc, ref, rc).frame;
  }
  try {
    return parseTime(s, doc.fps, { what });
  } catch (err) {
    if (err instanceof CapabilityError && err.body.code === "bad_time") throw new CapabilityError("bad_time", err.message, { hint: `Positions are ${POSITION_HELP}.`, details: err.body.details });
    throw err;
  }
}

/**
 * A Position (time, "start" | "end" | "append" | "playhead", anchors "clip:<ref>[:end]",
 * "scene:<ref>[:end]", "chapter:<ref>[:end]", "marker:<ref>", each with an optional
 * " + <time>" / " - <time>" offset) in frames. "append" is the end of `trackId` (the sequence end
 * without one).
 */
export function resolvePosition(doc: CutDoc, input: number | string, ctx: RefContext & { trackId?: string | null } = {}): number {
  const what = ctx.what ?? "position";
  if (typeof input === "number") return parseTime(input, doc.fps, { what });
  const s = String(input).trim();
  const m = /^(.*\S)\s+([+-])\s*(\S.*)$/.exec(s) ?? /^(start|end|append|playhead)\s*([+-])\s*(\S.*)$/i.exec(s);
  if (!m) return positionBase(doc, s, ctx, what);
  try {
    const base = positionBase(doc, m[1], ctx, what);
    const off = parseTime(m[3], doc.fps, { what: `${what} offset` });
    const f = m[2] === "-" ? base - off : base + off;
    if (f < 0) {
      throw new CapabilityError("bad_time", `${what}: ${quote(s)} is ${timeLabel(-f, doc.fps)} before the start of the timeline.`, { hint: `Positions are ${POSITION_HELP}.`, details: { field: what, input: s } });
    }
    return f;
  } catch (err) {
    // the sign may belong to a name ("clip:Take - 2"): the whole string, before giving up
    if (!(err instanceof CapabilityError)) throw err;
    try {
      return positionBase(doc, s, ctx, what);
    } catch {
      throw err;
    }
  }
}
