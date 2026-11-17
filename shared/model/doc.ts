/** Doc factories and read-only queries (pure, no mutation). */
import { newId } from "./ids";
import { CHAPTER_COLORS, CLIP_DEFAULTS, clipEnd, SCHEMA, type Chapter, type Clip, type CutDoc, type Scene, type Track, type TrackKind } from "./types";

/** the cloud's default doc: 30 fps 1920x1080, tracks V1, V2, Titles (overlay), A1 */
export function emptyDoc(over: Partial<CutDoc> = {}): CutDoc {
  return {
    schema: SCHEMA,
    fps: 30,
    width: 1920,
    height: 1080,
    sample_rate: 48000,
    background: "#000000",
    tracks: [
      makeTrack("video", "V1", "t_v1"),
      makeTrack("video", "V2", "t_v2"),
      makeTrack("overlay", "Titles", "t_o1"),
      makeTrack("audio", "A1", "t_a1"),
    ],
    clips: [],
    scenes: [],
    chapters: [],
    markers: [],
    ext: {},
    ...over,
  };
}

export function makeTrack(kind: TrackKind, name: string, id = newId("track")): Track {
  return { id, kind, name, muted: false, locked: false, hidden: false };
}

export function makeClip(p: Pick<Clip, "track" | "start" | "in" | "out"> & Partial<Clip>): Clip {
  return { id: p.id ?? newId("clip"), media: null, ...CLIP_DEFAULTS, ...p } as Clip;
}

/** max clip end over all non-hidden tracks (0 if empty) */
export function sequenceDuration(doc: CutDoc): number {
  const hidden = new Set(doc.tracks.filter((t) => t.hidden).map((t) => t.id));
  let end = 0;
  for (const c of doc.clips) if (!hidden.has(c.track)) end = Math.max(end, clipEnd(c));
  return end;
}

/** the end of everything on the timeline, hidden tracks, scenes and markers included (for scroll extents) */
export function contentEnd(doc: CutDoc): number {
  let end = 0;
  for (const c of doc.clips) end = Math.max(end, clipEnd(c));
  for (const s of doc.scenes) end = Math.max(end, s.end);
  for (const m of doc.markers) end = Math.max(end, m.frame + 1);
  return end;
}

export function trackById(doc: CutDoc, id: string): Track | undefined {
  return doc.tracks.find((t) => t.id === id);
}

export function clipById(doc: CutDoc, id: string): Clip | undefined {
  return doc.clips.find((c) => c.id === id);
}

/** clips of one track sorted by start (stable for equal starts by end) */
export function trackClips(doc: CutDoc, trackId: string): Clip[] {
  return doc.clips.filter((c) => c.track === trackId).sort((a, b) => a.start - b.start || clipEnd(a) - clipEnd(b));
}

/** index of a scene in scene order (scenes are kept sorted by start) */
export function sceneOrder(doc: CutDoc): Scene[] {
  return [...doc.scenes].sort((a, b) => a.start - b.start);
}

export function sceneAt(doc: CutDoc, frame: number): Scene | null {
  for (const s of doc.scenes) if (frame >= s.start && frame < s.end) return s;
  return null;
}

export function chapterOfScene(doc: CutDoc, sceneId: string): Chapter | null {
  return doc.chapters.find((c) => c.scenes.includes(sceneId)) ?? null;
}

/** chapter range = first scene start .. last scene end (null when it lists no existing scene) */
export function chapterRange(doc: CutDoc, ch: Chapter): { start: number; end: number } | null {
  const scenes = ch.scenes.map((id) => doc.scenes.find((s) => s.id === id)).filter((s): s is Scene => !!s);
  if (!scenes.length) return null;
  return { start: Math.min(...scenes.map((s) => s.start)), end: Math.max(...scenes.map((s) => s.end)) };
}

export function chapterAt(doc: CutDoc, frame: number): Chapter | null {
  const s = sceneAt(doc, frame);
  return s ? chapterOfScene(doc, s.id) : null;
}

/** every clip edge on the timeline: starts and ends, sorted and unique */
export function editPoints(doc: CutDoc, opts: { includeHidden?: boolean } = {}): number[] {
  const hidden = new Set(opts.includeHidden ? [] : doc.tracks.filter((t) => t.hidden).map((t) => t.id));
  const s = new Set<number>([0]);
  for (const c of doc.clips) {
    if (hidden.has(c.track)) continue;
    s.add(c.start);
    s.add(clipEnd(c));
  }
  return [...s].sort((a, b) => a - b);
}

/** structural clone (docs are plain JSON) */
export function cloneDoc<T>(v: T): T {
  return typeof structuredClone === "function" ? structuredClone(v) : JSON.parse(JSON.stringify(v));
}

/**
 * Bring a doc from the wire into shape without dropping anything: fill missing optional clip
 * fields with their defaults, missing collections with [], and keep every unknown key.
 */
export function normalizeDoc(raw: unknown): CutDoc {
  const d = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const arr = (v: unknown) => (Array.isArray(v) ? v : []);
  const doc = {
    ...d,
    schema: (d.schema as string) ?? SCHEMA,
    fps: typeof d.fps === "number" ? d.fps : 30,
    width: typeof d.width === "number" ? d.width : 1920,
    height: typeof d.height === "number" ? d.height : 1080,
    sample_rate: typeof d.sample_rate === "number" ? d.sample_rate : 48000,
    background: typeof d.background === "string" ? d.background : "#000000",
    tracks: arr(d.tracks).map((t: Record<string, unknown>) => ({ muted: false, locked: false, hidden: false, ...t })),
    clips: arr(d.clips).map((c: Record<string, unknown>) => ({ media: null, ...CLIP_DEFAULTS, ...c })),
    scenes: arr(d.scenes).map((s: Record<string, unknown>) => ({ color: "#8F9BB3", name: "", ...s })),
    chapters: arr(d.chapters).map((c: Record<string, unknown>) => ({ color: CHAPTER_COLORS[0], name: "", scenes: [], ...c })),
    markers: arr(d.markers),
  } as unknown as CutDoc;
  return doc;
}
