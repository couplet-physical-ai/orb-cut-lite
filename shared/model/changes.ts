/**
 * Concrete change report between two docs (cut-lite, agent surface): every touched clip, track,
 * scene, chapter, marker and the sequence settings, each with its id, what happened to it and
 * before -> after (timeline ranges with source in/out for clips, old -> new for every other
 * field). The MCP/CLI answers of cut_edit, version_get `since`, version_restore, cut_doc_put,
 * cut_undo and agent_run_revert list these, so an agent sees exactly what a write did (or would
 * do) instead of "changed a clip and more".
 *
 * Pure (no DOM, no Node). Comparison ignores object key order (jsonb reorders keys). The order is
 * deterministic: sequence, tracks, clips, scenes, chapters, markers; inside a kind by position
 * (start frame, then id).
 */
import { timeLabel } from "../capabilities/time";
import { clipEnd, type Chapter, type Clip, type CutDoc, type Marker, type Scene, type Track } from "./types";

export type ChangeKind = "clip" | "track" | "scene" | "chapter" | "marker" | "sequence";
export type ChangeAction = "created" | "removed" | "moved" | "trimmed" | "extended" | "retimed" | "changed";

/** a timeline range in frames ([start, end), markers start = end = frame); clips add track + source in/out */
export type Range = {
  start: number;
  end: number;
  track?: string;
  in?: number;
  out?: number;
};

export type FieldChange = {
  /** dotted path inside the entity: "volume", "generator.text", "transform.scale", "transition_in" */
  field: string;
  /** old value (null when absent) */
  from: unknown;
  /** new value (null when removed) */
  to: unknown;
};

export type Change = {
  kind: ChangeKind;
  id: string;
  name: string;
  action: ChangeAction;
  before?: Range | null;
  after?: Range | null;
  fields?: FieldChange[];
  /** one line with the id and before -> after, e.g. `moved “hive.mp4” (c_hive) 0:14–0:21 -> 0:13;15–0:20;15` */
  text: string;
};

export interface ChangeReport {
  changes: Change[];
  /** one line per change, capped at `maxLines` (default 40) with "and N more (see changes)" */
  text: string[];
}

export interface ChangeReportOptions {
  /** cap of `text` lines (the data stays complete); default 40 */
  maxLines?: number;
}

type MediaNames = ReadonlyMap<string, { name: string }>;
type Obj = Record<string, unknown>;

export const CHANGE_TEXT_MAX = 40;

// ---------------------------------------------------------------- comparison helpers

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** JSON with sorted keys (key order never counts as a change) */
function stable(v: unknown): string {
  if (v === undefined) return "null";
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (isObj(v)) {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const same = (a: unknown, b: unknown) => stable(a) === stable(b);
const orNull = (v: unknown) => (v === undefined ? null : v);

/** field changes between two entities (nested plain objects are compared per key: "generator.text") */
function fieldDiff(a: Obj, b: Obj, skip: ReadonlySet<string>, prefix = "", out: FieldChange[] = []): FieldChange[] {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const k of keys) {
    if (!prefix && skip.has(k)) continue;
    const va = a[k];
    const vb = b[k];
    if (same(va, vb)) continue;
    const path = prefix ? `${prefix}.${k}` : k;
    // recurse into two objects (generator, style, transform, ext) but keep small value objects whole
    if (isObj(va) && isObj(vb) && !WHOLE.has(path)) fieldDiff(va, vb, skip, path, out);
    else out.push({ field: path, from: orNull(va), to: orNull(vb) });
  }
  return out;
}

/** objects reported as one value: a transition is "crossfade 15f", not two fields */
const WHOLE = new Set(["transition_in"]);

// ---------------------------------------------------------------- text helpers

function q(v: unknown): string {
  const s = typeof v === "string" ? v : String(v ?? "");
  return `“${s.length > 48 ? `${s.slice(0, 47)}…` : s}”`;
}

const FRAME_FIELDS = new Set(["fade_in", "fade_out", "transition_in.frames", "frame", "start", "end", "in", "out"]);

function valueText(field: string, v: unknown, media: MediaNames | undefined): string {
  if (v === null || v === undefined) return "none";
  if (field === "media" && typeof v === "string") return media?.get(v) ? q(media.get(v)!.name) : v;
  if (field === "transition_in" && isObj(v)) return `${String(v.kind ?? "transition")} ${String(v.frames ?? "?")}f`;
  if (typeof v === "number") return FRAME_FIELDS.has(field) ? `${v}f` : String(Math.round(v * 1e4) / 1e4);
  if (typeof v === "string") return q(v);
  if (typeof v === "boolean") return String(v);
  const s = stable(v);
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

function fieldsText(fields: readonly FieldChange[], media: MediaNames | undefined, max = 6): string {
  const shown = fields.slice(0, max).map((f) => `${f.field} ${valueText(f.field, f.from, media)} -> ${valueText(f.field, f.to, media)}`);
  if (fields.length > max) shown.push(`${fields.length - max} more field${fields.length - max === 1 ? "" : "s"}`);
  return shown.join(", ");
}

// ---------------------------------------------------------------- names

function clipName(c: Clip, media: MediaNames | undefined): string {
  if (c.name) return c.name;
  const g = c.generator as { kind?: string; text?: string; color?: string } | null;
  if (g?.kind === "title") return g.text ? g.text : "title";
  if (g?.kind === "solid") return g.color ? `solid ${g.color}` : "solid";
  if (c.media) return media?.get(c.media)?.name ?? c.media;
  return c.id;
}

const clipNoun = (c: Clip) => ((c.generator as { kind?: string } | null)?.kind === "title" ? "title " : "");

// ---------------------------------------------------------------- per kind

function rangeLabel(r: Range, fps: number, trackName?: (id: string) => string): string {
  const span = r.start === r.end ? timeLabel(r.start, fps) : `${timeLabel(r.start, fps)}–${timeLabel(r.end, fps)}`;
  return r.track && trackName ? `${trackName(r.track)} ${span}` : span;
}

const clipRange = (c: Clip): Range => ({ start: c.start, end: clipEnd(c), track: c.track, in: c.in, out: c.out });

/** frames of the range */
const len = (r: Range) => r.end - r.start;

function rangeAction(b: Range, a: Range, speedChanged = false): ChangeAction | null {
  const sameSpan = b.start === a.start && b.end === a.end && b.track === a.track;
  const sameSource = b.in === a.in && b.out === a.out;
  if (sameSpan && sameSource) return speedChanged ? "retimed" : null;
  if (speedChanged) return "retimed";
  if (len(a) > len(b)) return "extended";
  if (len(a) < len(b)) return "trimmed";
  if (b.start !== a.start || b.track !== a.track) return "moved";
  return "changed"; // same span, other source frames (a slip)
}

const CLIP_RANGE_KEYS = new Set(["id", "start", "in", "out", "track"]);
const PLAIN_KEYS = new Set(["id"]);
const SCENE_RANGE_KEYS = new Set(["id", "start", "end"]);
const MARKER_KEYS = new Set(["id", "frame"]);

interface Ctx {
  fps: number;
  media: MediaNames | undefined;
  trackName: (id: string) => string;
}

function diffById<T extends { id: string }>(a: readonly T[], b: readonly T[]) {
  const ma = new Map(a.map((e) => [e.id, e]));
  const mb = new Map(b.map((e) => [e.id, e]));
  return {
    removed: a.filter((e) => !mb.has(e.id)),
    created: b.filter((e) => !ma.has(e.id)),
    both: b.filter((e) => ma.has(e.id)).map((e) => [ma.get(e.id)!, e] as const),
  };
}

function clipChanges(before: CutDoc, after: CutDoc, ctx: Ctx): Change[] {
  const out: Change[] = [];
  const { removed, created, both } = diffById(before.clips, after.clips);
  const label = (c: Clip) => `${clipNoun(c)}${q(clipName(c, ctx.media))} (${c.id})`;
  for (const c of created) {
    const r = clipRange(c);
    out.push({ kind: "clip", id: c.id, name: clipName(c, ctx.media), action: "created", before: null, after: r, text: `created ${label(c)} on ${rangeLabel(r, ctx.fps, ctx.trackName)}` });
  }
  for (const c of removed) {
    const r = clipRange(c);
    out.push({ kind: "clip", id: c.id, name: clipName(c, ctx.media), action: "removed", before: r, after: null, text: `removed ${label(c)} from ${rangeLabel(r, ctx.fps, ctx.trackName)}` });
  }
  for (const [a, b] of both) {
    if (same(a, b)) continue;
    const ra = clipRange(a);
    const rb = clipRange(b);
    const fields = fieldDiff(a as unknown as Obj, b as unknown as Obj, CLIP_RANGE_KEYS);
    const action = rangeAction(ra, rb, fields.some((f) => f.field === "speed")) ?? "changed";
    const moved = !(ra.start === rb.start && ra.end === rb.end && ra.track === rb.track && ra.in === rb.in && ra.out === rb.out);
    const parts: string[] = [];
    if (moved) {
      const withTrack = ra.track !== rb.track;
      const tn = withTrack ? ctx.trackName : undefined;
      let span = `${rangeLabel(ra, ctx.fps, tn)} -> ${rangeLabel(rb, ctx.fps, tn)}`;
      if (ra.in !== rb.in || ra.out !== rb.out) {
        const srcShift = ra.in !== undefined && rb.in !== undefined && rb.in - ra.in === rb.start - ra.start && ra.out! - ra.in === rb.out! - rb.in!;
        if (!srcShift || action === "changed") span += ` (source ${ra.in}–${ra.out} -> ${rb.in}–${rb.out})`;
      }
      parts.push(span);
    }
    if (fields.length) parts.push(fieldsText(fields, ctx.media));
    out.push({ kind: "clip", id: b.id, name: clipName(b, ctx.media), action, before: ra, after: rb, ...(fields.length ? { fields } : {}), text: `${action} ${label(b)} ${parts.join("; ")}` });
  }
  const pos = (c: Change) => (c.after ?? c.before)!;
  return out.sort((x, y) => pos(x).start - pos(y).start || order(x.action) - order(y.action) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}

/** removed before created at the same frame, then the rest */
const order = (a: ChangeAction) => (a === "removed" ? 0 : a === "created" ? 2 : 1);

function trackChanges(before: CutDoc, after: CutDoc, ctx: Ctx): Change[] {
  const out: Change[] = [];
  const { removed, created, both } = diffById(before.tracks, after.tracks);
  const ia = new Map(before.tracks.map((t, i) => [t.id, i]));
  const ib = new Map(after.tracks.map((t, i) => [t.id, i]));
  // reorders: compare the order of the tracks both docs have, so adding a track doesn't "move" the others
  const common = before.tracks.filter((t) => ib.has(t.id)).map((t) => t.id);
  const commonAfter = [...common].sort((x, y) => ib.get(x)! - ib.get(y)!);
  const reordered = new Set(common.filter((id, i) => commonAfter[i] !== id));
  const label = (t: Track) => `track ${q(t.name)} (${t.id})`;
  for (const t of created) out.push({ kind: "track", id: t.id, name: t.name, action: "created", text: `created ${t.kind} ${label(t)} at position ${ib.get(t.id)! + 1}` });
  for (const t of removed) out.push({ kind: "track", id: t.id, name: t.name, action: "removed", text: `removed ${t.kind} ${label(t)}` });
  for (const [a, b] of both) {
    const fields = fieldDiff(a as unknown as Obj, b as unknown as Obj, PLAIN_KEYS);
    const moved = reordered.has(b.id);
    if (!fields.length && !moved) continue;
    const parts: string[] = [];
    if (moved) parts.push(`position ${ia.get(a.id)! + 1} -> ${ib.get(b.id)! + 1} (1 = bottom of the picture)`);
    if (fields.length) parts.push(fieldsText(fields, ctx.media));
    out.push({ kind: "track", id: b.id, name: b.name, action: moved ? "moved" : "changed", ...(fields.length ? { fields } : {}), text: `${moved ? "moved" : "changed"} ${label(b)}: ${parts.join("; ")}` });
  }
  const idx = (c: Change) => ib.get(c.id) ?? (ia.get(c.id) ?? 0) + 1000;
  return out.sort((x, y) => idx(x) - idx(y));
}

function sceneChanges(before: CutDoc, after: CutDoc, ctx: Ctx): Change[] {
  const out: Change[] = [];
  const { removed, created, both } = diffById(before.scenes, after.scenes);
  const r = (s: Scene): Range => ({ start: s.start, end: s.end });
  const label = (s: Scene) => `scene ${q(s.name || s.id)} (${s.id})`;
  for (const s of created) out.push({ kind: "scene", id: s.id, name: s.name, action: "created", before: null, after: r(s), text: `created ${label(s)} ${rangeLabel(r(s), ctx.fps)}` });
  for (const s of removed) out.push({ kind: "scene", id: s.id, name: s.name, action: "removed", before: r(s), after: null, text: `removed ${label(s)} ${rangeLabel(r(s), ctx.fps)}` });
  for (const [a, b] of both) {
    const fields = fieldDiff(a as unknown as Obj, b as unknown as Obj, SCENE_RANGE_KEYS);
    const action = rangeAction(r(a), r(b));
    if (!fields.length && !action) continue;
    const parts: string[] = [];
    if (action) parts.push(`${rangeLabel(r(a), ctx.fps)} -> ${rangeLabel(r(b), ctx.fps)}`);
    if (fields.length) parts.push(fieldsText(fields, ctx.media));
    out.push({ kind: "scene", id: b.id, name: b.name, action: action ?? "changed", before: r(a), after: r(b), ...(fields.length ? { fields } : {}), text: `${action ?? "changed"} ${label(b)} ${parts.join("; ")}` });
  }
  return sortByStart(out);
}

function chapterRangeOf(doc: CutDoc, ch: Chapter): Range | null {
  const scenes = doc.scenes.filter((s) => ch.scenes.includes(s.id));
  if (!scenes.length) return null;
  return { start: Math.min(...scenes.map((s) => s.start)), end: Math.max(...scenes.map((s) => s.end)) };
}

function chapterChanges(before: CutDoc, after: CutDoc, ctx: Ctx): Change[] {
  const out: Change[] = [];
  const { removed, created, both } = diffById(before.chapters, after.chapters);
  const label = (c: Chapter) => `chapter ${q(c.name || c.id)} (${c.id})`;
  const span = (r: Range | null) => (r ? rangeLabel(r, ctx.fps) : "(no scenes)");
  for (const c of created) {
    const r = chapterRangeOf(after, c);
    out.push({ kind: "chapter", id: c.id, name: c.name, action: "created", before: null, after: r, text: `created ${label(c)} ${span(r)} (${c.scenes.length} scene${c.scenes.length === 1 ? "" : "s"})` });
  }
  for (const c of removed) {
    const r = chapterRangeOf(before, c);
    out.push({ kind: "chapter", id: c.id, name: c.name, action: "removed", before: r, after: null, text: `removed ${label(c)} ${span(r)}` });
  }
  for (const [a, b] of both) {
    const fields = fieldDiff(a as unknown as Obj, b as unknown as Obj, PLAIN_KEYS);
    const ra = chapterRangeOf(before, a);
    const rb = chapterRangeOf(after, b);
    const action = ra && rb ? rangeAction(ra, rb) : same(ra, rb) ? null : "changed";
    if (!fields.length && !action) continue;
    const parts: string[] = [];
    if (action && !same(ra, rb)) parts.push(`${span(ra)} -> ${span(rb)}`);
    if (fields.length) parts.push(fieldsText(fields, ctx.media));
    out.push({ kind: "chapter", id: b.id, name: b.name, action: action ?? "changed", before: ra, after: rb, ...(fields.length ? { fields } : {}), text: `${action ?? "changed"} ${label(b)} ${parts.join("; ")}` });
  }
  return sortByStart(out);
}

function markerChanges(before: CutDoc, after: CutDoc, ctx: Ctx): Change[] {
  const out: Change[] = [];
  const { removed, created, both } = diffById(before.markers, after.markers);
  const r = (m: Marker): Range => ({ start: m.frame, end: m.frame });
  const label = (m: Marker) => `marker ${q(m.name || m.id)} (${m.id})`;
  for (const m of created) out.push({ kind: "marker", id: m.id, name: m.name, action: "created", before: null, after: r(m), text: `created ${label(m)} at ${timeLabel(m.frame, ctx.fps)}` });
  for (const m of removed) out.push({ kind: "marker", id: m.id, name: m.name, action: "removed", before: r(m), after: null, text: `removed ${label(m)} at ${timeLabel(m.frame, ctx.fps)}` });
  for (const [a, b] of both) {
    const fields = fieldDiff(a as unknown as Obj, b as unknown as Obj, MARKER_KEYS);
    const moved = a.frame !== b.frame;
    if (!fields.length && !moved) continue;
    const parts: string[] = [];
    if (moved) parts.push(`${timeLabel(a.frame, ctx.fps)} -> ${timeLabel(b.frame, ctx.fps)}`);
    if (fields.length) parts.push(fieldsText(fields, ctx.media));
    out.push({ kind: "marker", id: b.id, name: b.name, action: moved ? "moved" : "changed", before: r(a), after: r(b), ...(fields.length ? { fields } : {}), text: `${moved ? "moved" : "changed"} ${label(b)} ${parts.join("; ")}` });
  }
  return sortByStart(out);
}

const COLLECTION_KEYS = new Set(["tracks", "clips", "scenes", "chapters", "markers"]);

function sequenceChange(before: CutDoc, after: CutDoc, ctx: Ctx): Change[] {
  const fields = fieldDiff(before as unknown as Obj, after as unknown as Obj, COLLECTION_KEYS);
  if (!fields.length) return [];
  return [{ kind: "sequence", id: "sequence", name: "sequence", action: "changed", fields, text: `changed the sequence: ${fieldsText(fields, ctx.media, 8)}` }];
}

function sortByStart(cs: Change[]): Change[] {
  const pos = (c: Change) => (c.after ?? c.before)?.start ?? Number.MAX_SAFE_INTEGER;
  return cs.sort((x, y) => pos(x) - pos(y) || order(x.action) - order(y.action) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}

// ---------------------------------------------------------------- public

/**
 * Every change from `before` to `after`: `changes` complete (data), `text` one line per change
 * capped at `opts.maxLines` (default 40) with a last line "and N more (see changes)".
 * `media` (id -> {name}) names media clips and media swaps; without it they show ids.
 */
export function changeReport(before: CutDoc, after: CutDoc, media?: MediaNames, opts: ChangeReportOptions = {}): ChangeReport {
  const fps = after.fps || before.fps || 30;
  const names = new Map<string, string>();
  for (const t of before.tracks ?? []) names.set(t.id, t.name);
  for (const t of after.tracks ?? []) names.set(t.id, t.name);
  const ctx: Ctx = { fps, media, trackName: (id) => names.get(id) ?? id };
  const b = { ...before, tracks: before.tracks ?? [], clips: before.clips ?? [], scenes: before.scenes ?? [], chapters: before.chapters ?? [], markers: before.markers ?? [] };
  const a = { ...after, tracks: after.tracks ?? [], clips: after.clips ?? [], scenes: after.scenes ?? [], chapters: after.chapters ?? [], markers: after.markers ?? [] };
  const changes = [...sequenceChange(b, a, ctx), ...trackChanges(b, a, ctx), ...clipChanges(b, a, ctx), ...sceneChanges(b, a, ctx), ...chapterChanges(b, a, ctx), ...markerChanges(b, a, ctx)];
  return { changes, text: changeLines(changes, opts.maxLines) };
}

/** the text lines of `changes`, capped at `max` lines (default 40) with "and N more (see changes)" */
export function changeLines(changes: readonly Change[], max = CHANGE_TEXT_MAX): string[] {
  if (changes.length <= max) return changes.map((c) => c.text);
  const keep = Math.max(1, max - 1);
  return [...changes.slice(0, keep).map((c) => c.text), `and ${changes.length - keep} more (see changes)`];
}

const NOUN: Record<ChangeKind, [string, string]> = {
  clip: ["clip", "clips"],
  track: ["track", "tracks"],
  scene: ["scene", "scenes"],
  chapter: ["chapter", "chapters"],
  marker: ["marker", "markers"],
  sequence: ["the sequence settings", "the sequence settings"],
};

/**
 * One sentence counting every change, nothing dropped: "moved 3 clips, trimmed a clip and created a
 * marker". "" when there is nothing.
 */
export function changeSummary(changes: readonly Change[]): string {
  const counts = new Map<string, { action: ChangeAction; kind: ChangeKind; n: number }>();
  for (const c of changes) {
    const key = `${c.action} ${c.kind}`;
    const e = counts.get(key) ?? { action: c.action, kind: c.kind, n: 0 };
    e.n++;
    counts.set(key, e);
  }
  const parts = [...counts.values()].map(({ action, kind, n }) => {
    if (kind === "sequence") return `${action} the sequence settings`;
    const [one, many] = NOUN[kind];
    return `${action} ${n === 1 ? `a ${one}` : `${n} ${many}`}`;
  });
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

// ---------------------------------------------------------------- fields the model doesn't know

const KNOWN: Record<"doc" | "tracks" | "clips" | "scenes" | "chapters" | "markers", ReadonlySet<string>> = {
  doc: new Set(["schema", "fps", "width", "height", "sample_rate", "background", "loudness", "tracks", "clips", "scenes", "chapters", "markers", "ext"]),
  tracks: new Set(["id", "kind", "name", "muted", "locked", "hidden", "ext"]),
  clips: new Set(["id", "track", "media", "start", "in", "out", "speed", "volume", "opacity", "fit", "transition_in", "fade_in", "fade_out", "generator", "transform", "name", "color", "ext"]),
  scenes: new Set(["id", "name", "start", "end", "color", "notes"]),
  chapters: new Set(["id", "name", "scenes", "color", "notes"]),
  markers: new Set(["id", "frame", "name", "color"]),
};
const KNOWN_TRANSITION = new Set(["kind", "frames", "made"]);
const KNOWN_TRANSFORM = new Set(["x", "y", "scale"]);
const KNOWN_GENERATOR: Record<string, ReadonlySet<string>> = {
  title: new Set(["kind", "text", "subtitle", "align", "style"]),
  solid: new Set(["kind", "color"]),
};
const KNOWN_STYLE = new Set(["color", "bg", "size"]);

/**
 * JSON paths of keys in a raw orb-cut/1 document that the model doesn't know (doc, track, clip,
 * scene, chapter and marker level, plus a clip's transition_in, transform, title/solid generator
 * and title style): `["clips[2].position", "clips[2].transform.rotation"]`. The format keeps
 * unknown keys (a newer client's fields survive a round trip), but nothing reads them, so a
 * document write reports them as `ignored_fields`. `ext` objects are free-form and never listed.
 */
export function unknownDocFields(raw: unknown): string[] {
  const out: string[] = [];
  if (!isObj(raw)) return out;
  const extra = (o: unknown, known: ReadonlySet<string>, path: string) => {
    if (!isObj(o)) return;
    for (const k of Object.keys(o)) if (!known.has(k)) out.push(path ? `${path}.${k}` : k);
  };
  extra(raw, KNOWN.doc, "");
  for (const coll of ["tracks", "clips", "scenes", "chapters", "markers"] as const) {
    const list = raw[coll];
    if (!Array.isArray(list)) continue;
    list.forEach((e, i) => {
      const p = `${coll}[${i}]`;
      extra(e, KNOWN[coll], p);
      if (coll !== "clips" || !isObj(e)) return;
      extra(e.transition_in, KNOWN_TRANSITION, `${p}.transition_in`);
      extra(e.transform, KNOWN_TRANSFORM, `${p}.transform`);
      const g = e.generator;
      if (isObj(g) && typeof g.kind === "string" && KNOWN_GENERATOR[g.kind]) {
        extra(g, KNOWN_GENERATOR[g.kind], `${p}.generator`);
        if (g.kind === "title") extra(g.style, KNOWN_STYLE, `${p}.generator.style`);
      }
    });
  }
  return out;
}
