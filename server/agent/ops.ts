/**
 * The edit operations of the in-app agent, MCP `cut_edit` and `ocl edit`: ONE vocabulary
 * (shared/capabilities/ops.ts, re-exported here) mapped onto the shared model's edit builders
 * (shared/model/edits.ts), the very functions the human edit bay uses. Nothing here writes JSON
 * by hand: every op builds an `Edit` with the model, applies it, and describes precisely what
 * happened.
 *
 * A batch is atomic: ops apply in order (each sees what the previous left), then the result is
 * validated with the model's validator; any failure returns structured errors and nothing is
 * written. `applyBatch` is pure; server/agent/edit.ts writes a successful batch in one
 * transaction on the live Y.Doc.
 *
 * Times use the shared grammar (shared/capabilities/time.ts: frames, "2s", "0:02" = M:SS,
 * "0:02;15", timecode); positions add "start" / "end" / "append" / "playhead" and anchors
 * ("clip:Intro:end - 0.5s"). Refs use shared/capabilities/resolve.ts: ids, exact names, title
 * text, media names, "V1@2s", "V1#3", "#2", "@0:02", "@selection".
 */
import { z } from "zod";
import { CapabilityError, type ErrorCode } from "../../shared/capabilities/errors";
import { EditOpSchema, EditOpsSchema, OP_HINTS, OP_NAMES, OP_SCHEMAS, TITLE_BACKING, TITLE_PRESETS, type EditOp, type OpName } from "../../shared/capabilities/ops";
import {
  nearest,
  resolveChapter,
  resolveChapters,
  resolveClip,
  resolveClips,
  resolveMarker,
  resolveMarkers,
  resolvePosition,
  resolveScene,
  resolveScenes,
  resolveTrack,
  type RefContext,
} from "../../shared/capabilities/resolve";
import { parseTime } from "../../shared/capabilities/time";
import { clipById, contentEnd, normalizeDoc, sceneAt, sceneOrder, trackClips } from "../../shared/model/doc";
import {
  addClips,
  addMarker,
  addTrack,
  autoScenes,
  chain,
  createScene,
  deleteRange,
  deleteScenes,
  groupChapter,
  moveClips,
  moveRange,
  moveSceneEdge,
  moveTrack,
  removeClips,
  removeMarkers,
  removeTrack,
  reorderChapter,
  reorderScene,
  rippleDelete,
  setChapter,
  setClips,
  setDocProps,
  setMarker,
  setScene,
  setSceneRange,
  setSpeed,
  setTrack,
  setTransition,
  sourceLimit,
  splitClips,
  splitScene,
  srcFrames,
  trimClip,
  ungroupChapter,
  type ClipInit,
  type EditOptions,
  type MediaLookup,
} from "../../shared/model/edits";
import { applyEdit, type Edit } from "../../shared/model/ops";
import { clipDuration, clipEnd, isVisualTrack, type Chapter, type Clip, type CutDoc, type CutMedia, type Marker, type Scene, type TitleGenerator, type TitleStyle, type Track } from "../../shared/model/types";
import { describeErrors, subFrameClips, validateDoc } from "../../shared/model/validate";
import { AGENT_LIMITS } from "../../shared/protocol/agent";
import { atLabel, capitalize, clipLabel, durLabel, joinPhrases, listLabel, OpFail, pct, truncate, type TimeInput } from "./format";

// ---------------------------------------------------------------- schema (shared)

export { EditOpSchema, EditOpsSchema, OP_NAMES, OP_SCHEMAS };
export type { EditOp, OpName };
type OpOf<K extends OpName> = z.infer<(typeof OP_SCHEMAS)[K]>;

/** the ops batch as JSON Schema (for the model's tool definition and the MCP tool) */
export function editOpsJsonSchema(): Record<string, unknown> {
  const s = z.toJSONSchema(z.object({ ops: EditOpsSchema }), { io: "input" }) as Record<string, unknown>;
  return cleanJsonSchema(s) as Record<string, unknown>;
}

/** drop noise the model doesn't need ($schema, ±2^53 integer bounds) */
export function cleanJsonSchema(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(cleanJsonSchema);
  if (!v || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k === "$schema") continue;
    if ((k === "minimum" || k === "maximum") && typeof x === "number" && Math.abs(x) >= Number.MAX_SAFE_INTEGER) continue;
    out[k] = cleanJsonSchema(x);
  }
  return out;
}

// ---------------------------------------------------------------- results

export interface OpsContext {
  /** the cut's media by id (CutMedia: kind, duration_frames, fps, name, status) */
  media: ReadonlyMap<string, CutMedia>;
  /** false when the media list could not be read (media services down): media ids are not checked */
  mediaKnown: boolean;
  /** the asker's / caller's playhead, when they are in the cut ("playhead" positions) */
  playhead?: number | null;
  /** their live selection in the open editor (ids), when they are in the cut ("@selection" refs) */
  selection?: readonly string[] | null;
  /**
   * the editor's Sync lock, passed as `EditOptions.sync` to every builder: ripple edits also shift
   * scenes, markers and the other unlocked tracks. undefined = the builders' default (on, like
   * the editor); cut_edit passes its `sync_lock` (default false).
   */
  sync?: boolean;
}

export interface OpResult {
  index: number;
  op: OpName;
  /** past tense, lower case: "trimmed “Intro” to 8 s" */
  summary: string;
  /** clips the op created or changed (the agent's selection) */
  clips: string[];
  /** where it happened (the agent's playhead) */
  frame: number | null;
  /** false when the op changed nothing (already so) */
  changed: boolean;
}

export interface OpError {
  /** index of the failing op in the batch (null: the batch as a whole) */
  index: number | null;
  op: string | null;
  message: string;
  /** the field ("clips.1", "start"), when one field is wrong */
  path?: string;
  /** how to fix it: the op to use instead (OP_HINTS), the time grammar, how refs are written */
  hint?: string;
  /** close matches: op names, field names, clip/track/scene names */
  nearest?: string[];
  /** a more specific code than invalid_edit: bad_time, not_found, ambiguous_ref, not_in_cut */
  code?: ErrorCode;
  /** ambiguous_ref: the things the ref matched */
  candidates?: { id: string; label: string }[];
}

export type BatchResult =
  | {
      ok: true;
      doc: CutDoc;
      results: OpResult[];
      /** past tense, lower case, for the activity log: "added title “Hello” and trimmed “B” to 2 s" */
      summary: string;
      /** clip ids the batch created or changed */
      clips: string[];
      /** where the batch happened (first op with a frame) */
      frame: number | null;
      /** true when the doc changed */
      changed: boolean;
    }
  | { ok: false; errors: OpError[] };

// ---------------------------------------------------------------- parsing

/** fields that hold a time (number issues there are reported in the time grammar) */
const TIME_FIELDS = new Set(["start", "end", "at", "to", "by", "in", "out", "duration", "fade_in", "fade_out"]);
const SIGNED_FIELDS = new Set(["by"]);

const opKey = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

function valueAt(o: unknown, path: readonly PropertyKey[]): unknown {
  let v = o;
  for (const k of path) {
    if (!v || typeof v !== "object") return undefined;
    v = (v as Record<PropertyKey, unknown>)[k];
  }
  return v;
}

function unknownOp(i: number, name: unknown): OpError {
  if (typeof name !== "string" || !name.trim()) {
    return { index: i, op: null, message: `Op ${i} has no "op" name; every op is an object like {"op": "trim", "clip": …}.`, hint: `Ops: ${OP_NAMES.join(", ")}.` };
  }
  const key = opKey(name);
  const near = nearest(key, OP_NAMES, 3);
  const same = (OP_NAMES as string[]).includes(key) ? key : null;
  const hint = same ? `write "op": "${same}"` : (OP_HINTS[key] ?? `Ops: ${OP_NAMES.join(", ")}.`);
  return { index: i, op: name, message: `Unknown op ${JSON.stringify(name)}.`, hint, ...(near.length ? { nearest: near } : {}) };
}

/** validate raw ops (zod): structured errors with the op index, the field path and fixes */
export function parseOps(raw: unknown): { ok: true; ops: EditOp[] } | { ok: false; errors: OpError[] } {
  if (!Array.isArray(raw)) return { ok: false, errors: [{ index: null, op: null, message: "ops must be a list of operations." }] };
  if (raw.length === 0) return { ok: false, errors: [{ index: null, op: null, message: "ops is empty." }] };
  if (raw.length > AGENT_LIMITS.maxOpsPerEdit) return { ok: false, errors: [{ index: null, op: null, message: `At most ${AGENT_LIMITS.maxOpsPerEdit} ops per batch.` }] };
  const errors: OpError[] = [];
  const ops: EditOp[] = [];
  raw.forEach((o, i) => {
    const name = o && typeof o === "object" ? (o as { op?: unknown }).op : undefined;
    const schema = typeof name === "string" && Object.hasOwn(OP_SCHEMAS, name) ? (OP_SCHEMAS[name as OpName] as unknown as z.ZodObject) : undefined;
    if (!schema) {
      errors.push(unknownOp(i, name));
      return;
    }
    const r = schema.safeParse(o);
    if (!r.success) {
      for (const issue of r.error.issues.slice(0, 4)) errors.push(issueError(i, name as OpName, o, schema, issue));
      return;
    }
    ops.push(r.data as EditOp);
  });
  return errors.length ? { ok: false, errors } : { ok: true, ops };
}

function issueError(i: number, op: OpName, raw: unknown, schema: z.ZodObject, issue: z.core.$ZodIssue): OpError {
  const path = issue.path.map(String).join(".");
  if (issue.code === "unrecognized_keys") {
    const fields = Object.keys(schema.shape).filter((k) => k !== "op");
    const near = [...new Set(issue.keys.flatMap((k) => nearest(k, fields, 3)))];
    return {
      index: i,
      op,
      ...(path ? { path } : {}),
      message: `${op} has no field${issue.keys.length === 1 ? "" : "s"} ${issue.keys.map((k) => JSON.stringify(k)).join(", ")}.`,
      hint: `${op} takes: ${fields.join(", ")}.`,
      ...(near.length ? { nearest: near } : {}),
    };
  }
  const field = String(issue.path[issue.path.length - 1] ?? "");
  const v = valueAt(raw, issue.path);
  if (typeof v === "number" && TIME_FIELDS.has(field) && op !== "move_track") {
    try {
      parseTime(v, 30, { signed: SIGNED_FIELDS.has(field), what: path });
    } catch (err) {
      if (err instanceof CapabilityError) return { index: i, op, path, message: err.message, code: "bad_time", ...(err.body.hint ? { hint: err.body.hint } : {}) };
    }
  }
  return { index: i, op, path: path || undefined, message: `${path ? `${path}: ` : ""}${issue.message}` };
}

/** one line per error for the model / an MCP caller */
export function formatErrors(errors: OpError[]): string {
  return errors
    .map((e) => {
      const where = e.index !== null ? `op ${e.index}${e.op ? ` (${e.op})` : ""}: ` : "";
      const near = e.nearest?.length ? ` Did you mean ${listLabel(e.nearest.map((x) => JSON.stringify(x)), "", 5).replace(/ and /, " or ")}?` : "";
      return `${where}${e.message}${near}${e.hint ? ` (${e.hint})` : ""}`;
    })
    .join("\n");
}

/** an error thrown inside an op as an OpError */
function opError(index: number, op: OpName, err: unknown): OpError {
  if (err instanceof OpFail) {
    return { index, op, message: err.message, ...(err.hint ? { hint: err.hint } : {}), ...(err.nearest?.length ? { nearest: err.nearest } : {}), ...(err.code ? { code: err.code } : {}) };
  }
  if (err instanceof CapabilityError) {
    const d = (err.body.details ?? {}) as { field?: unknown; nearest?: unknown; candidates?: unknown };
    const near = Array.isArray(d.nearest) ? d.nearest.filter((x): x is string => typeof x === "string") : [];
    const cands = Array.isArray(d.candidates) ? (d.candidates as { id: string; label: string }[]) : [];
    return {
      index,
      op,
      message: err.message,
      ...(typeof d.field === "string" && !d.field.includes(" ") ? { path: d.field.replace(/\[(\d+)\]/g, ".$1") } : {}),
      ...(err.body.hint ? { hint: err.body.hint } : {}),
      ...(near.length ? { nearest: near } : {}),
      code: err.body.code,
      ...(cands.length ? { candidates: cands } : {}),
    };
  }
  return { index, op, message: `Unexpected error: ${(err as Error)?.message ?? String(err)}` };
}

// ---------------------------------------------------------------- lookups

const norm = (s: string) => s.trim().toLowerCase();
const stripExt = (s: string) => s.replace(/\.[a-z0-9]{1,5}$/i, "");

const refs = (ctx: OpsContext, what: string): RefContext => ({ media: ctx.media, selection: ctx.selection ?? null, playhead: ctx.playhead ?? null, what });
const findClip = (doc: CutDoc, ref: string, ctx: OpsContext, what: string): Clip => resolveClip(doc, ref, refs(ctx, what));
const findClips = (doc: CutDoc, list: readonly string[], ctx: OpsContext, what: string): Clip[] => resolveClips(doc, list, refs(ctx, what));
const findTrack = (doc: CutDoc, ref: string, ctx: OpsContext, what: string): Track => resolveTrack(doc, ref, refs(ctx, what));
const findScene = (doc: CutDoc, ref: string, ctx: OpsContext, what: string): Scene => resolveScene(doc, ref, refs(ctx, what));
const findChapter = (doc: CutDoc, ref: string, ctx: OpsContext, what: string): Chapter => resolveChapter(doc, ref, refs(ctx, what));
const findMarker = (doc: CutDoc, ref: string, ctx: OpsContext, what: string): Marker => resolveMarker(doc, ref, refs(ctx, what));

/** a media item: its id, a unique id prefix (8+), or its exact file name with or without the extension */
function findMedia(ctx: OpsContext, ref: string): CutMedia | undefined {
  const m = ctx.media.get(ref);
  if (m) return m;
  const all = [...ctx.media.values()];
  const r = norm(ref);
  let named = all.filter((x) => norm(x.name) === r);
  if (!named.length) named = all.filter((x) => norm(stripExt(x.name)) === r);
  if (!named.length && /^[0-9a-f-]{8,}$/i.test(r)) named = all.filter((x) => x.id.toLowerCase().startsWith(r));
  if (named.length > 1) {
    throw new CapabilityError("ambiguous_ref", `Media “${ref}” matches ${named.length} items: ${named.map((x) => `${x.id} “${x.name}”`).join("; ")}. Use the id.`, {
      details: { kind: "media", ref, candidates: named.map((x) => ({ id: x.id, label: `media “${x.name}”` })), field: "media" },
    });
  }
  return named[0];
}

function unlocked(doc: CutDoc, c: Clip, media?: ReadonlyMap<string, CutMedia>): void {
  const t = doc.tracks.find((x) => x.id === c.track);
  if (t?.locked) throw new OpFail(`${clipLabel(c, media)} is on locked track ${t.name}; unlock it first (set_track locked: false).`);
}

function trackUnlocked(t: Track): void {
  if (t.locked) throw new OpFail(`Track ${t.name} is locked; unlock it first (set_track locked: false).`);
}

const mediaLookup =
  (ctx: OpsContext): MediaLookup =>
  (id: string) =>
    ctx.media.get(id);

/** the builders' options: media limits and the Sync lock */
const editOpts = (ctx: OpsContext): EditOptions => ({ media: mediaLookup(ctx), ...(ctx.sync !== undefined ? { sync: ctx.sync } : {}) });

/** a length or a source time (never negative unless signed) */
const frames = (doc: CutDoc, v: TimeInput, what: string, signed = false): number => parseTime(v, doc.fps, { signed, what });

/** a timeline point: a time, "start" / "end" / "append" / "playhead", or an anchor with an offset */
function point(doc: CutDoc, v: TimeInput, ctx: OpsContext, what: string, trackId: string | null = null): number {
  return resolvePosition(doc, v, { ...refs(ctx, what), trackId });
}

function newClipId(doc: CutDoc, id: string | undefined): string | undefined {
  if (id && doc.clips.some((c) => c.id === id)) throw new OpFail(`A clip with id ${id} already exists.`, { hint: "pick another id, or leave id out" });
  return id;
}

function apply(doc: CutDoc, edit: Edit | null, fail: string): { next: CutDoc; edit: Edit } {
  if (!edit) throw new OpFail(fail);
  return { next: applyEdit(doc, edit), edit };
}

const trackNameOf = (doc: CutDoc, id: string) => doc.tracks.find((t) => t.id === id)?.name ?? id;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------- the ops

interface Step {
  next: CutDoc;
  summary: string;
  clips?: string[];
  frame?: number | null;
  /** clip ids the op names (resolved): their changes are the op itself, not side effects */
  named?: string[];
  /** the summary already says later clips moved ("closed the gap") */
  shiftSaid?: boolean;
}

type Handler<K extends OpName> = (doc: CutDoc, op: OpOf<K>, ctx: OpsContext) => Step;

/** the track shift moveClips will really do (clamped so every clip stays on a track of its class) */
function clampedShift(doc: CutDoc, list: readonly Clip[], shift: number): number {
  let lo = -Infinity;
  let hi = Infinity;
  for (const c of list) {
    const t = doc.tracks.find((x) => x.id === c.track);
    if (!t) continue;
    const arr = doc.tracks.filter((x) => isVisualTrack(x) === isVisualTrack(t));
    const i = arr.findIndex((x) => x.id === t.id);
    lo = Math.max(lo, -i);
    hi = Math.min(hi, arr.length - 1 - i);
  }
  return Math.max(lo, Math.min(hi, shift));
}

/** a title style merged with a patch: null removes a key */
function mergeStyle(base: TitleStyle | undefined, patch: Record<string, unknown> | undefined): TitleStyle {
  const out: TitleStyle = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined) continue;
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

const HANDLERS: { [K in OpName]: Handler<K> } = {
  // ------------------------------------------------------------ clips

  add_clip(doc, op, ctx) {
    const fps = doc.fps;
    if (!op.media === !op.solid) throw new OpFail("add_clip needs exactly one of media (a media id or file name) or solid (a color).");
    let m: CutMedia | undefined;
    if (op.media) {
      m = findMedia(ctx, op.media);
      if (!m && ctx.mediaKnown) {
        const names = [...ctx.media.values()].flatMap((x) => [x.name, stripExt(x.name)]);
        throw new CapabilityError("not_found", `No media “${op.media}” in this cut.`, {
          hint: "Refer to a media item by its id or its exact file name (the media list, get_media / media_list, shows them).",
          details: { kind: "media", ref: op.media, nearest: nearest(op.media, names), field: "media" },
        });
      }
      if (m?.status === "failed") throw new OpFail(`Media ${m.name} failed to process; it can't be used.`);
    }
    const kind = op.solid ? "solid" : (m?.kind ?? "video");
    let track: Track;
    if (op.track) track = findTrack(doc, op.track, ctx, "track");
    else {
      const t = kind === "audio" ? doc.tracks.find((x) => x.kind === "audio" && !x.locked) : (doc.tracks.find((x) => x.kind === "video" && !x.locked) ?? doc.tracks.find((x) => isVisualTrack(x) && !x.locked));
      if (!t) throw new OpFail(`There is no unlocked ${kind === "audio" ? "audio" : "video"} track; add one first (add_track).`);
      track = t;
    }
    trackUnlocked(track);
    if (kind === "audio" && isVisualTrack(track)) throw new OpFail(`${m?.name ?? "This media"} is audio: put it on an audio track (${doc.tracks.filter((t) => t.kind === "audio").map((t) => t.name).join(", ") || "add one"}).`);
    if ((kind === "image" || kind === "solid") && track.kind === "audio") throw new OpFail(`Track ${track.name} is an audio track; ${kind === "solid" ? "solid colors" : "images"} go on a video or overlay track.`);
    const speed = op.speed ?? 1;
    const inF = op.in !== undefined ? frames(doc, op.in, "in") : 0;
    const mediaId = m?.id ?? op.media ?? null;
    const limit = mediaId ? sourceLimit(doc, { media: mediaId }, mediaLookup(ctx)) : null;
    if (limit !== null && inF >= limit) throw new OpFail(`in (${atLabel(inF, fps)}) is at or past the end of ${m?.name ?? "the media"} (${durLabel(limit, fps)} long).`);
    let out: number;
    let note = "";
    if (op.out !== undefined && op.duration !== undefined) throw new OpFail("Give out or duration, not both.");
    if (op.out !== undefined) out = frames(doc, op.out, "out");
    else if (op.duration !== undefined) {
      const d = frames(doc, op.duration, "duration");
      if (d < 1) throw new OpFail("duration must be at least 1 frame.");
      out = inF + srcFrames(d, speed);
    } else if (limit !== null) out = limit;
    else if (kind === "image" || kind === "solid") out = inF + srcFrames(5 * Math.round(fps), speed);
    else throw new OpFail(`The length of ${m?.name ?? op.media} is not known yet; give out or duration.`);
    if (limit !== null && out > limit) {
      note = ` (the media is only ${durLabel(limit - inF, fps)} long from that in point)`;
      out = limit;
    }
    if (out <= inF) throw new OpFail(`out (${atLabel(out, fps)}) must be after in (${atLabel(inF, fps)}).`);
    if (op.after !== undefined && op.start !== undefined) throw new OpFail("Give start or after, not both.");
    const start = op.after ? clipEnd(findClip(doc, op.after, ctx, "after")) : point(doc, op.start ?? "append", ctx, "start", track.id);
    const id = newClipId(doc, op.id);
    const init: ClipInit = {
      ...(id ? { id } : {}),
      track: track.id,
      start,
      in: inF,
      out,
      media: op.solid ? null : mediaId,
      generator: op.solid ? { kind: "solid", color: op.solid } : null,
      speed,
      ...(op.fit ? { fit: op.fit } : {}),
      ...(op.volume !== undefined ? { volume: op.volume } : {}),
      ...(op.opacity !== undefined ? { opacity: op.opacity } : {}),
      ...(op.name ? { name: op.name } : {}),
    };
    const mode = op.mode ?? "overwrite";
    const { next, edit } = apply(doc, addClips(doc, [init], { ...editOpts(ctx), mode }), `Couldn't add the clip on ${track.name}.`);
    const nid = edit.select?.clips?.[0] ?? id ?? "";
    const c = clipById(next, nid);
    if (!c) throw new OpFail("Couldn't add the clip (it would be shorter than one frame).");
    return {
      next,
      summary: `${mode === "insert" ? "inserted" : "added"} ${clipLabel(c, ctx.media)} on ${track.name} at ${atLabel(c.start, fps)} (${durLabel(clipDuration(c), fps)})${note}`,
      clips: [c.id],
      frame: c.start,
    };
  },

  title(doc, op, ctx) {
    const fps = doc.fps;
    let cur = doc;
    let track: Track | undefined;
    let added = "";
    if (op.track) track = findTrack(cur, op.track, ctx, "track");
    else {
      track = cur.tracks.find((t) => t.kind === "overlay" && !t.locked);
      if (!track) {
        const e = addTrack(cur, "overlay");
        if (!e) throw new OpFail("Couldn't add a Titles track.");
        cur = applyEdit(cur, e);
        track = cur.tracks.find((t) => t.kind === "overlay" && !t.locked && !doc.tracks.some((o) => o.id === t.id))!;
        added = ` (on a new ${track.name} track)`;
      }
    }
    trackUnlocked(track);
    if (track.kind === "audio") throw new OpFail(`Track ${track.name} is an audio track; titles go on an overlay or video track.`);
    const start = point(cur, op.start ?? 0, ctx, "start", track.id);
    if (op.end !== undefined && op.duration !== undefined) throw new OpFail("Give duration or end, not both.");
    const dur = op.end !== undefined ? point(cur, op.end, ctx, "end", track.id) - start : op.duration !== undefined ? frames(cur, op.duration, "duration") : 3 * Math.round(fps);
    if (dur < 1) throw new OpFail(`The title must last at least 1 frame (end must be after start ${atLabel(start, fps)}).`);
    if (op.backing !== undefined && op.style?.bg !== undefined) throw new OpFail("Give backing or style.bg, not both.");
    const preset = op.preset ? (TITLE_PRESETS[op.preset] as { align: TitleGenerator["align"]; size?: number }) : null;
    const style = mergeStyle(preset?.size ? { size: preset.size } : undefined, { ...(op.style ?? {}), ...(op.backing ? { bg: TITLE_BACKING } : {}) });
    const gen: TitleGenerator = {
      kind: "title",
      text: op.text,
      ...(op.subtitle ? { subtitle: op.subtitle } : {}),
      align: op.align ?? preset?.align ?? "center",
      ...(Object.keys(style).length ? { style } : {}),
    };
    const id = newClipId(cur, op.id);
    const init: ClipInit = { ...(id ? { id } : {}), track: track.id, start, in: 0, out: dur, media: null, generator: gen, ...(op.name ? { name: op.name } : {}) };
    const { next, edit } = apply(cur, addClips(cur, [init], { ...editOpts(ctx), mode: "overwrite" }), `Couldn't add the title on ${track.name}.`);
    const nid = edit.select?.clips?.[0] ?? id ?? "";
    const where = track.name === "Titles" || added ? "" : ` on ${track.name}`;
    const kind = op.preset === "lower_third" ? "lower third" : op.preset === "caption" ? "caption" : "title";
    return { next, summary: `added ${kind} “${truncate(op.text, 60)}” at ${atLabel(start, fps)} for ${durLabel(dur, fps)}${where}${added}`, clips: [nid], frame: start };
  },

  trim(doc, op, ctx) {
    const fps = doc.fps;
    const c0 = findClip(doc, op.clip, ctx, "clip");
    unlocked(doc, c0, ctx.media);
    const opts = { ...editOpts(ctx), ripple: !!op.ripple };
    let cur = doc;
    let asked = false;
    let wantEnd: number | null = null;
    const step = (edge: "start" | "end", frame: number) => {
      asked = true;
      if (edge === "end") wantEnd = frame;
      const e = trimClip(cur, c0.id, edge, frame, opts);
      if (e) cur = applyEdit(cur, e);
    };
    if (op.to !== undefined && op.by !== undefined) throw new OpFail("Give to or by, not both.");
    if (op.edge !== undefined || op.to !== undefined || op.by !== undefined) {
      if (op.edge === undefined) throw new OpFail(`trim with ${op.to !== undefined ? "to" : "by"} needs edge ("start" or "end").`);
      if (op.to === undefined && op.by === undefined) throw new OpFail("trim with an edge needs to (a frame) or by (a signed offset).");
      const c = clipById(cur, c0.id)!;
      const target = op.to !== undefined ? point(doc, op.to, ctx, "to", c.track) : (op.edge === "start" ? c.start : clipEnd(c)) + frames(doc, op.by!, "by", true);
      step(op.edge, Math.max(0, target));
    }
    if (op.duration !== undefined) {
      const d = frames(doc, op.duration, "duration");
      if (d < 1) throw new OpFail("duration must be at least 1 frame.");
      step("end", clipById(cur, c0.id)!.start + d);
    }
    if (op.in !== undefined) {
      const c = clipById(cur, c0.id)!;
      step("start", c.start + Math.round((frames(doc, op.in, "in") - c.in) / (c.speed || 1)));
    }
    if (op.out !== undefined) {
      const c = clipById(cur, c0.id)!;
      step("end", c.start + Math.round((frames(doc, op.out, "out") - c.in) / (c.speed || 1)));
    }
    if (!asked) throw new OpFail("trim needs edge + to (or by), duration, in or out.");
    const a = c0;
    const b = clipById(cur, c0.id);
    if (!b) throw new OpFail(`Trimming ${clipLabel(c0, ctx.media)} would remove it; use delete instead.`);
    if (cur === doc) return { next: doc, summary: `left ${clipLabel(a, ctx.media)} as it was (already there, or held by its neighbours or the media's length)`, clips: [a.id], frame: a.start, named: [a.id] };
    const label = clipLabel(b, ctx.media);
    const headMoved = b.start !== a.start || b.in !== a.in;
    const tailMoved = clipEnd(b) !== clipEnd(a) || b.out !== a.out;
    let summary: string;
    if (headMoved && !tailMoved) summary = `trimmed the head of ${label} (now ${atLabel(b.start, fps)}–${atLabel(clipEnd(b), fps)}, ${durLabel(clipDuration(b), fps)})`;
    else if (!headMoved) summary = `trimmed ${label} to ${durLabel(clipDuration(b), fps)} (ends at ${atLabel(clipEnd(b), fps)})`;
    else summary = `trimmed ${label} to ${atLabel(b.start, fps)}–${atLabel(clipEnd(b), fps)} (${durLabel(clipDuration(b), fps)})`;
    if (wantEnd !== null && !op.ripple && clipEnd(b) !== wantEnd) summary += ` (asked for ${atLabel(wantEnd, fps)}; held by the next clip or the media's length)`;
    return { next: cur, summary, clips: [b.id], frame: tailMoved ? clipEnd(b) : b.start, named: [b.id] };
  },

  move(doc, op, ctx) {
    const fps = doc.fps;
    const list = findClips(doc, op.clips, ctx, "clips");
    for (const c of list) unlocked(doc, c, ctx.media);
    if (op.start !== undefined && op.by !== undefined) throw new OpFail("Give start or by, not both.");
    if (op.track !== undefined && op.track_shift !== undefined) throw new OpFail("Give track or track_shift, not both.");
    const named = list.map((c) => c.id);
    const first = [...list].sort((x, y) => x.start - y.start)[0];
    const src = doc.tracks.find((t) => t.id === first.track)!;
    let shift = 0;
    let target: Track | null = null;
    let shortShift = "";
    if (op.track) {
      target = findTrack(doc, op.track, ctx, "track");
      trackUnlocked(target);
      if (isVisualTrack(src) !== isVisualTrack(target)) throw new OpFail(`Can't move ${clipLabel(first, ctx.media)} from ${src.kind} track ${src.name} to ${target.kind} track ${target.name}.`);
      const cls = doc.tracks.filter((t) => isVisualTrack(t) === isVisualTrack(src));
      shift = cls.findIndex((t) => t.id === target!.id) - cls.findIndex((t) => t.id === src.id);
    } else if (op.track_shift) {
      // on screen, visual tracks stack upward (doc index up = screen up), audio downward (the controller's shiftTracks)
      const visual = list.every((c) => isVisualTrack(doc.tracks.find((t) => t.id === c.track) ?? { kind: "video" }));
      const want = visual ? op.track_shift : -op.track_shift;
      shift = clampedShift(doc, list, want);
      if (shift !== want) shortShift = shift ? ` (only ${plural(Math.abs(shift), "track")} ${op.track_shift > 0 ? "up" : "down"}: no more ${visual ? "picture" : "audio"} tracks)` : "";
      if (!shift) {
        if (op.start === undefined && op.by === undefined) throw new OpFail(`There is no ${visual ? "picture" : "audio"} track ${op.track_shift > 0 ? "above" : "below"} ${listLabel(list.map((c) => clipLabel(c, ctx.media)))} to move to.`);
      }
    }
    let delta = 0;
    if (op.start !== undefined) delta = point(doc, op.start, ctx, "start", target?.id ?? first.track) - first.start;
    else if (op.by !== undefined) delta = frames(doc, op.by, "by", true);
    if (!delta && !shift) return { next: doc, summary: `left ${listLabel(list.map((c) => clipLabel(c, ctx.media)))} where ${list.length === 1 ? "it was" : "they were"}`, clips: named, frame: first.start, named };
    const e = moveClips(doc, named, delta, shift, { ...editOpts(ctx), magnetic: !!op.magnetic });
    if (!e) {
      const lockedTarget = doc.tracks.filter((t) => isVisualTrack(t) === isVisualTrack(src)).find((t, i, arr) => t.locked && list.some((c) => arr.findIndex((x) => x.id === c.track) + shift === i));
      throw new OpFail(lockedTarget ? `Couldn't move: the target track ${lockedTarget.name} is locked.` : `Couldn't move ${listLabel(list.map((c) => clipLabel(c, ctx.media)))} (already at the start of the timeline).`);
    }
    const next = applyEdit(doc, e);
    const moved = list.map((c) => clipById(next, c.id)!).filter(Boolean);
    const f = [...moved].sort((x, y) => x.start - y.start)[0];
    const onTrack = f.track !== first.track ? ` on ${trackNameOf(next, f.track)}` : "";
    const summary =
      moved.length === 1
        ? `moved ${clipLabel(f, ctx.media)} to ${atLabel(f.start, fps)}${onTrack}${shortShift}`
        : f.start === first.start
          ? `moved ${listLabel(moved.map((c) => clipLabel(c, ctx.media)))}${onTrack || " to another track"}${shortShift}`
          : `moved ${listLabel(moved.map((c) => clipLabel(c, ctx.media)))} ${f.start - first.start >= 0 ? "later" : "earlier"} by ${durLabel(Math.abs(f.start - first.start), fps)}${onTrack}${shortShift}`;
    return { next, summary, clips: moved.map((c) => c.id), frame: f.start, named, shiftSaid: !!op.magnetic };
  },

  split(doc, op, ctx) {
    const fps = doc.fps;
    const at = point(doc, op.at, ctx, "at");
    const ids = op.clips ? findClips(doc, op.clips, ctx, "clips").map((c) => c.id) : undefined;
    const trackIds = op.tracks?.map((r, i) => findTrack(doc, r, ctx, `tracks[${i}]`).id);
    const e = splitClips(doc, at, { ids, trackIds });
    if (!e || !e.ops.length) throw new OpFail(`Nothing to split at ${atLabel(at, fps)}: no unlocked clip runs across that frame${ids ? " among the given clips" : ""} (frames inside a transition can't be split).`);
    const next = applyEdit(doc, e);
    const created = e.select?.clips ?? [];
    const kept = doc.clips.filter((c) => (!ids || ids.includes(c.id)) && c.start < at && at < clipEnd(c) && clipById(next, c.id) && clipEnd(clipById(next, c.id)!) !== clipEnd(c));
    const labels = kept.map((c) => clipLabel(c, ctx.media));
    return { next, summary: `split ${listLabel(labels.length ? labels : [`${created.length} clips`])} at ${atLabel(at, fps)}`, clips: [...kept.map((c) => c.id), ...created], frame: at, named: kept.map((c) => c.id) };
  },

  delete(doc, op, ctx) {
    const list = findClips(doc, op.clips, ctx, "clips");
    for (const c of list) unlocked(doc, c, ctx.media);
    const ids = list.map((c) => c.id);
    const e = op.ripple ? rippleDelete(doc, ids, editOpts(ctx)) : removeClips(doc, ids);
    const { next } = apply(doc, e, "Nothing to delete.");
    const labels = listLabel(list.map((c) => clipLabel(c, ctx.media)));
    return { next, summary: op.ripple ? `deleted ${labels} and closed the gap` : `deleted ${labels}`, clips: [], frame: Math.min(...list.map((c) => c.start)), named: ids, shiftSaid: !!op.ripple };
  },

  delete_range(doc, op, ctx) {
    const fps = doc.fps;
    const a = point(doc, op.start, ctx, "start");
    const b = point(doc, op.end, ctx, "end");
    if (b <= a) throw new OpFail(`end (${atLabel(b, fps)}) must be after start (${atLabel(a, fps)}).`);
    const tracks = op.tracks?.map((r, i) => findTrack(doc, r, ctx, `tracks[${i}]`));
    for (const t of tracks ?? []) trackUnlocked(t);
    const e = deleteRange(doc, a, b, { ripple: !!op.ripple, trackIds: tracks?.map((t) => t.id) });
    if (!e || !e.ops.length) return { next: doc, summary: `found nothing to remove between ${atLabel(a, fps)} and ${atLabel(b, fps)}`, frame: a };
    const where = tracks ? ` on ${tracks.map((t) => t.name).join(", ")}` : "";
    return {
      next: applyEdit(doc, e),
      summary: op.ripple ? `removed ${atLabel(a, fps)}–${atLabel(b, fps)} (${durLabel(b - a, fps)})${where} and closed the gap` : `cleared ${atLabel(a, fps)}–${atLabel(b, fps)} (${durLabel(b - a, fps)})${where}`,
      frame: a,
      shiftSaid: !!op.ripple,
    };
  },

  set_clip(doc, op, ctx) {
    const fps = doc.fps;
    const list = findClips(doc, op.clips, ctx, "clips");
    for (const c of list) unlocked(doc, c, ctx.media);
    const ids = list.map((c) => c.id);
    const steps: ((d: CutDoc) => Edit | null)[] = [];
    const said: string[] = [];
    if (op.ripple !== undefined && op.speed === undefined) throw new OpFail("ripple only goes with speed (it says whether later clips follow the new length).");
    if (op.speed !== undefined) {
      const ripple = op.ripple ?? true;
      steps.push((d) => setSpeed(d, ids, op.speed!, { ...editOpts(ctx), ripple }));
      said.push(`speed ${op.speed}×${ripple ? "" : " (later clips stay put)"}`);
    }
    const patch: Partial<Clip> = {};
    if (op.volume !== undefined) {
      patch.volume = op.volume;
      said.push(`volume ${pct(op.volume)}`);
    }
    if (op.opacity !== undefined) {
      patch.opacity = op.opacity;
      said.push(`opacity ${pct(op.opacity)}`);
    }
    if (op.fit !== undefined) {
      patch.fit = op.fit;
      said.push(`fit ${op.fit}`);
    }
    if (op.fade_in !== undefined) {
      patch.fade_in = frames(doc, op.fade_in, "fade_in");
      said.push(`fade-in ${durLabel(patch.fade_in, fps)}`);
    }
    if (op.fade_out !== undefined) {
      patch.fade_out = frames(doc, op.fade_out, "fade_out");
      said.push(`fade-out ${durLabel(patch.fade_out, fps)}`);
    }
    if (op.name !== undefined) {
      patch.name = op.name;
      said.push(`name “${op.name}”`);
    }
    if (op.color !== undefined) {
      patch.color = op.color;
      said.push(op.color ? `label color ${op.color}` : "no label color");
    }
    if (Object.keys(patch).length) steps.push((d) => setClips(d, ids, patch, "Change clip"));
    if (op.solid !== undefined) {
      for (const c of list) if (c.media !== null || (c.generator as { kind?: string } | null)?.kind !== "solid") throw new OpFail(`${clipLabel(c, ctx.media)} is not a solid color clip; solid only applies to those (color is the timeline label).`);
      for (const c of list) steps.push((d) => setClips(d, [c.id], { generator: { ...(clipById(d, c.id)!.generator as object), kind: "solid", color: op.solid! } }, "Change color"));
      said.push(`fill ${op.solid}`);
    }
    if (op.backing !== undefined && op.style?.bg !== undefined) throw new OpFail("Give backing or style.bg, not both.");
    const titleKeys = (["text", "subtitle", "align", "style", "backing"] as const).filter((k) => op[k] !== undefined);
    if (titleKeys.length) {
      for (const c of list) {
        const g = c.generator as TitleGenerator | null;
        if (c.media !== null || g?.kind !== "title") throw new OpFail(`${clipLabel(c, ctx.media)} is not a title clip; ${titleKeys.join(", ")} only apply to titles.`);
      }
      for (const c of list) {
        steps.push((d) => {
          const cur = clipById(d, c.id)!;
          const g = cur.generator as TitleGenerator;
          const style = op.style !== undefined || op.backing !== undefined ? mergeStyle(g.style, { ...(op.style ?? {}), ...(op.backing !== undefined ? { bg: op.backing ? TITLE_BACKING : null } : {}) }) : g.style;
          const gen: TitleGenerator = { ...g, ...(op.text !== undefined ? { text: op.text } : {}), ...(op.align !== undefined ? { align: op.align } : {}) };
          if (op.subtitle !== undefined) {
            if (op.subtitle) gen.subtitle = op.subtitle;
            else delete gen.subtitle;
          }
          if (style && Object.keys(style).length) gen.style = style;
          else delete gen.style;
          return setClips(d, [c.id], { generator: gen }, "Edit title");
        });
      }
      if (op.text !== undefined) said.push(`text “${truncate(op.text, 40)}”`);
      if (op.subtitle !== undefined) said.push(op.subtitle ? `subtitle “${truncate(op.subtitle, 40)}”` : "no subtitle");
      if (op.align !== undefined) said.push(`align ${op.align}`);
      if (op.style !== undefined) said.push(op.style.bg === null && Object.keys(op.style).length === 1 ? "no backing box" : "title style");
      if (op.backing !== undefined) said.push(op.backing ? "a backing box" : "no backing box");
    }
    if (!steps.length) throw new OpFail("set_clip needs at least one property to change.");
    const e = chain(doc, "clip.set", "Change clip", "changed a clip", steps);
    const labels = listLabel(list.map((c) => clipLabel(c, ctx.media)));
    if (!e) return { next: doc, summary: `left ${labels} as ${list.length === 1 ? "it was" : "they were"} (already ${said.join(", ")})`, clips: ids, frame: list[0].start, named: ids };
    return { next: applyEdit(doc, e), summary: `set ${labels} to ${said.join(", ")}`, clips: ids, frame: list[0].start, named: ids, shiftSaid: op.speed !== undefined };
  },

  duplicate(doc, op, ctx) {
    const fps = doc.fps;
    const list = findClips(doc, op.clips, ctx, "clips");
    if (op.ids && op.ids.length > list.length) throw new OpFail(`ids has ${op.ids.length} ids for ${plural(list.length, "clip")}; give at most one per clip.`);
    if (op.ids && new Set(op.ids).size !== op.ids.length) throw new OpFail("ids repeats an id.");
    for (const id of op.ids ?? []) newClipId(doc, id);
    const s0 = Math.min(...list.map((c) => c.start));
    const at = op.at !== undefined ? point(doc, op.at, ctx, "at", op.track ? findTrack(doc, op.track, ctx, "track").id : list[0].track) : Math.max(...list.map((c) => clipEnd(c)));
    // track shift within the clips' class (the paste rule): the earliest clip lands on `track`
    const trackOf = (c: Clip) => doc.tracks.find((t) => t.id === c.track)!;
    let shift = 0;
    let target: Track | null = null;
    if (op.track) {
      target = findTrack(doc, op.track, ctx, "track");
      const visual = isVisualTrack(target);
      const odd = list.find((c) => isVisualTrack(trackOf(c)) !== visual);
      if (odd) throw new OpFail(`${clipLabel(odd, ctx.media)} is on ${trackOf(odd).kind} track ${trackOf(odd).name}; copies onto ${target.kind} track ${target.name} must come from ${visual ? "picture" : "audio"} tracks.`);
      const cls = doc.tracks.filter((t) => isVisualTrack(t) === visual);
      const firstClip = [...list].sort((x, y) => x.start - y.start || cls.findIndex((t) => t.id === x.track) - cls.findIndex((t) => t.id === y.track))[0];
      shift = cls.findIndex((t) => t.id === target!.id) - cls.findIndex((t) => t.id === firstClip.track);
    }
    const inits: ClipInit[] = list.map((c, i) => {
      const t = trackOf(c);
      const arr = doc.tracks.filter((x) => isVisualTrack(x) === isVisualTrack(t));
      const nt = arr[Math.max(0, Math.min(arr.length - 1, arr.findIndex((x) => x.id === t.id) + shift))];
      const { id: _id, ...rest } = c;
      void _id;
      return { ...rest, ...(op.ids?.[i] ? { id: op.ids[i] } : {}), track: nt.id, start: at + (c.start - s0) };
    });
    const lockedTo = inits.map((x) => doc.tracks.find((t) => t.id === x.track)!).find((t) => t.locked);
    if (lockedTo) throw new OpFail(`Track ${lockedTo.name} is locked; unlock it first (set_track locked: false).`);
    const e = addClips(doc, inits, { ...editOpts(ctx), mode: "overwrite" });
    const { next, edit } = apply(doc, e && { ...e, kind: "clip.duplicate", label: `Duplicate ${plural(inits.length, "clip")}`, summary: `duplicated ${inits.length === 1 ? "a clip" : `${inits.length} clips`}` }, "Couldn't duplicate those clips.");
    const created = (edit.select?.clips ?? []).filter((id) => clipById(next, id));
    if (!created.length) throw new OpFail("Couldn't duplicate those clips.");
    const where = target && target.id !== list[0].track ? ` on ${target.name}` : "";
    return {
      next,
      summary: `duplicated ${listLabel(list.map((c) => clipLabel(c, ctx.media)))} to ${atLabel(at, fps)}${where}`,
      clips: created,
      frame: at,
      named: list.map((c) => c.id),
    };
  },

  roll(doc, op, ctx) {
    const fps = doc.fps;
    const b = findClip(doc, op.clip, ctx, "clip");
    unlocked(doc, b, ctx.media);
    const onTrack = trackClips(doc, b.track);
    const a = onTrack[onTrack.findIndex((c) => c.id === b.id) - 1];
    const tn = trackNameOf(doc, b.track);
    if (!a) throw new OpFail(`${clipLabel(b, ctx.media)} is the first clip on ${tn}: there is no edit point before it to roll.`, { hint: "roll takes the clip AFTER the edit point" });
    if (b.transition_in) throw new OpFail(`${clipLabel(a, ctx.media)} and ${clipLabel(b, ctx.media)} have a transition between them; change its length with transition, or remove it first (remove_transition).`);
    if (clipEnd(a) !== b.start)
      throw new OpFail(`${clipLabel(a, ctx.media)} and ${clipLabel(b, ctx.media)} don't touch (${atLabel(clipEnd(a), fps)} vs ${atLabel(b.start, fps)}): a roll moves the cut between two touching clips. Use trim instead.`);
    if ((op.to === undefined) === (op.by === undefined)) throw new OpFail("roll needs to (the new frame of the edit point) or by (a signed offset), one of them.");
    const cut = b.start;
    const want = op.to !== undefined ? point(doc, op.to, ctx, "to", b.track) : cut + frames(doc, op.by!, "by", true);
    const lo = a.start + 1;
    const hi = clipEnd(b) - 1;
    const opts: EditOptions = { media: mediaLookup(ctx) };
    const build = (f: number) =>
      chain(doc, "clip.roll", "Roll edit", "rolled an edit", f > cut ? [(d) => trimClip(d, b.id, "start", f, opts), (d) => trimClip(d, a.id, "end", f, opts)] : [(d) => trimClip(d, a.id, "end", f, opts), (d) => trimClip(d, b.id, "start", f, opts)]);
    let f = Math.max(lo, Math.min(hi, want));
    if (f === cut) return { next: doc, summary: `left the edit between ${clipLabel(a, ctx.media)} and ${clipLabel(b, ctx.media)} at ${atLabel(cut, fps)}${want !== cut ? " (the clips are too short to roll it)" : ""}`, clips: [a.id, b.id], frame: cut, named: [a.id, b.id] };
    let e = build(f);
    let next = e ? applyEdit(doc, e) : doc;
    // a trim held by the media's length leaves a gap or an overlap: roll only as far as both can go
    const reached = (d: CutDoc) => (f > cut ? clipEnd(clipById(d, a.id)!) : clipById(d, b.id)!.start);
    const r = e ? reached(next) : cut;
    if (r !== f) {
      f = r;
      e = f === cut ? null : build(f);
      next = e ? applyEdit(doc, e) : doc;
    }
    if (!e || clipEnd(clipById(next, a.id)!) !== clipById(next, b.id)!.start) throw new OpFail(`Couldn't roll the edit between ${clipLabel(a, ctx.media)} and ${clipLabel(b, ctx.media)}: ${want > cut ? clipLabel(a, ctx.media) : clipLabel(b, ctx.media)} has no more media on that side.`);
    const held = f !== want ? ` (asked for ${atLabel(want, fps)}; ${f === lo || f === hi ? "each clip keeps at least a frame" : "held by the media's length"})` : "";
    return { next, summary: `rolled the edit between ${clipLabel(a, ctx.media)} and ${clipLabel(b, ctx.media)} to ${atLabel(f, fps)}${held}`, clips: [a.id, b.id], frame: f, named: [a.id, b.id] };
  },

  transition(doc, op, ctx) {
    const fps = doc.fps;
    let inc: Clip;
    if (op.clip && op.after) throw new OpFail("Give clip (the incoming clip) or after (the outgoing clip), not both.");
    if (op.clip) inc = findClip(doc, op.clip, ctx, "clip");
    else if (op.after) {
      const out = findClip(doc, op.after, ctx, "after");
      const list = trackClips(doc, out.track);
      const nx = list[list.findIndex((c) => c.id === out.id) + 1];
      if (!nx) throw new OpFail(`${clipLabel(out, ctx.media)} is the last clip on its track: nothing to transition into.`);
      inc = nx;
    } else throw new OpFail("transition needs clip (the incoming clip) or after (the outgoing clip).");
    unlocked(doc, inc, ctx.media);
    const list = trackClips(doc, inc.track);
    const prev = list[list.findIndex((c) => c.id === inc.id) - 1];
    const trackName = trackNameOf(doc, inc.track);
    if (!prev) throw new OpFail(`${clipLabel(inc, ctx.media)} is the first clip on ${trackName}: there is nothing to transition from.`);
    if (clipEnd(prev) < inc.start)
      throw new OpFail(
        `There is a ${durLabel(inc.start - clipEnd(prev), fps)} gap between ${clipLabel(prev, ctx.media)} and ${clipLabel(inc, ctx.media)} on ${trackName}; a transition needs the clips to touch (move ${clipLabel(inc, ctx.media)} to ${atLabel(clipEnd(prev), fps)} first, e.g. move with start ${clipEnd(prev)}).`,
      );
    const want = op.duration !== undefined ? frames(doc, op.duration, "duration") : Math.round(fps);
    if (want < 1) throw new OpFail("duration must be at least 1 frame.");
    const e = setTransition(doc, inc.id, { kind: op.kind, frames: want }, editOpts(ctx));
    if (!e) throw new OpFail(`Couldn't add a transition between ${clipLabel(prev, ctx.media)} and ${clipLabel(inc, ctx.media)}: the clips are too short for one.`);
    const next = applyEdit(doc, e);
    const got = clipById(next, inc.id)?.transition_in?.frames ?? want;
    const noun = op.kind === "dip_black" ? "dip to black" : "crossfade";
    const note = got < want ? ` (the clips only allow ${durLabel(got, fps)})` : "";
    return { next, summary: `added a ${durLabel(got, fps)} ${noun} between ${clipLabel(prev, ctx.media)} and ${clipLabel(inc, ctx.media)}${note}`, clips: [prev.id, inc.id], frame: clipById(next, inc.id)?.start ?? inc.start, named: [prev.id, inc.id] };
  },

  remove_transition(doc, op, ctx) {
    const c = findClip(doc, op.clip, ctx, "clip");
    unlocked(doc, c, ctx.media);
    if (!c.transition_in) return { next: doc, summary: `found no transition into ${clipLabel(c, ctx.media)}`, clips: [c.id], frame: c.start, named: [c.id] };
    const { next } = apply(doc, setTransition(doc, c.id, null, editOpts(ctx)), "Couldn't remove the transition.");
    return { next, summary: `removed the transition into ${clipLabel(c, ctx.media)}`, clips: [c.id], frame: c.start, named: [c.id] };
  },

  // ------------------------------------------------------------ tracks

  add_track(doc, op) {
    const { next } = apply(doc, addTrack(doc, op.kind, op.name ? { name: op.name } : {}), "Couldn't add the track.");
    const t = next.tracks.find((x) => !doc.tracks.some((o) => o.id === x.id))!;
    return { next, summary: `added ${op.kind} track ${t.name}` };
  },

  set_track(doc, op, ctx) {
    const t = findTrack(doc, op.track, ctx, "track");
    const patch: Partial<Pick<Track, "name" | "muted" | "hidden" | "locked">> = {};
    const said: string[] = [];
    if (op.name !== undefined && op.name !== t.name) {
      if (doc.tracks.some((x) => x.id !== t.id && norm(x.name) === norm(op.name!))) throw new OpFail(`There is already a track named ${op.name}; track names must stay unique so refs find one.`);
      patch.name = op.name;
      said.push(`renamed track ${t.name} to “${op.name}”`);
    }
    if (op.muted !== undefined && op.muted !== t.muted) {
      patch.muted = op.muted;
      said.push(`${op.muted ? "muted" : "unmuted"} track ${t.name}`);
    }
    if (op.hidden !== undefined && op.hidden !== t.hidden) {
      patch.hidden = op.hidden;
      said.push(`${op.hidden ? "hid" : "showed"} track ${t.name}`);
    }
    if (op.locked !== undefined && op.locked !== t.locked) {
      patch.locked = op.locked;
      said.push(`${op.locked ? "locked" : "unlocked"} track ${t.name}`);
    }
    if (!said.length) return { next: doc, summary: `left track ${t.name} as it was` };
    const { next } = apply(doc, setTrack(doc, t.id, patch), `Couldn't change track ${t.name}.`);
    return { next, summary: joinPhrases(said) };
  },

  remove_track(doc, op, ctx) {
    const t = findTrack(doc, op.track, ctx, "track");
    const clips = doc.clips.filter((c) => c.track === t.id);
    if (clips.length && !op.with_clips) throw new OpFail(`Track ${t.name} still has ${plural(clips.length, "clip")}; delete or move them first, or pass with_clips: true to delete them with the track.`);
    trackUnlocked(t);
    const { next } = apply(doc, removeTrack(doc, t.id), `Couldn't remove track ${t.name}.`);
    return {
      next,
      summary: clips.length ? `removed track ${t.name} and its ${clips.length === 1 ? `clip ${clipLabel(clips[0], ctx.media)}` : `${clips.length} clips`}` : `removed the empty track ${t.name}`,
      named: clips.map((c) => c.id),
      frame: clips.length ? Math.min(...clips.map((c) => c.start)) : null,
    };
  },

  move_track(doc, op, ctx) {
    const t = findTrack(doc, op.track, ctx, "track");
    const given = [op.to !== undefined, op.above !== undefined, op.below !== undefined].filter(Boolean).length;
    if (given !== 1) throw new OpFail("move_track needs exactly one of to (a 1-based position), above or below (a track).");
    const n = doc.tracks.length;
    const from = doc.tracks.findIndex((x) => x.id === t.id);
    let to: number;
    let where: string;
    if (op.to !== undefined) {
      if (op.to > n) throw new OpFail(`to: there ${n === 1 ? "is 1 track" : `are ${n} tracks`}; positions run 1-${n} (1 = the bottom of the picture stack).`);
      to = op.to - 1;
      where = `to position ${op.to}`;
    } else {
      const ref = (op.above ?? op.below)!;
      const o = findTrack(doc, ref, ctx, op.above !== undefined ? "above" : "below");
      if (o.id === t.id) throw new OpFail(`A track can't move ${op.above !== undefined ? "above" : "below"} itself.`);
      const j = doc.tracks.findIndex((x) => x.id === o.id);
      // on screen, picture tracks stack upward (later in the list = higher), audio tracks downward
      const after = (op.above !== undefined) === isVisualTrack(o);
      const slot = after ? j + 1 : j;
      to = from < slot ? slot - 1 : slot;
      where = `${op.above !== undefined ? "above" : "below"} ${o.name}`;
    }
    if (to === from) return { next: doc, summary: `left track ${t.name} where it was (already ${where})` };
    const { next } = apply(doc, moveTrack(doc, t.id, to), `Couldn't move track ${t.name}.`);
    // picture tracks stay before audio tracks (the timeline draws them in two groups)
    const firstAudio = next.tracks.findIndex((x) => !isVisualTrack(x));
    const groupedBefore = doc.tracks.every((x, i) => isVisualTrack(x) || doc.tracks.slice(i).every((y) => !isVisualTrack(y)));
    if (groupedBefore && firstAudio >= 0 && next.tracks.slice(firstAudio).some(isVisualTrack)) {
      const vis = doc.tracks.filter(isVisualTrack).length;
      throw new OpFail(
        isVisualTrack(t)
          ? `Track ${t.name} is a picture track: it stays among the picture tracks (positions 1-${vis}).`
          : `Track ${t.name} is an audio track: it stays among the audio tracks (positions ${vis + 1}-${n}).`,
      );
    }
    return { next, summary: `moved track ${t.name} ${where}` };
  },

  // ------------------------------------------------------------ story

  add_scene(doc, op, ctx) {
    const fps = doc.fps;
    const a = point(doc, op.start, ctx, "start");
    const b = point(doc, op.end, ctx, "end");
    if (b <= a) throw new OpFail(`end (${atLabel(b, fps)}) must be after start (${atLabel(a, fps)}).`);
    const { next, edit } = apply(doc, createScene(doc, a, b, { ...(op.name ? { name: op.name } : {}), ...(op.color ? { color: op.color } : {}) }), "Couldn't create the scene.");
    const s = next.scenes.find((x) => x.id === edit.select?.scenes?.[0]);
    const got = s && (s.start !== a || s.end !== b) ? ` (fitted between its neighbours: ${atLabel(s.start, fps)}–${atLabel(s.end, fps)})` : "";
    return { next, summary: `marked scene “${s?.name ?? op.name ?? "Scene"}” over ${atLabel(a, fps)}–${atLabel(b, fps)}${got}`, frame: s?.start ?? a };
  },

  split_scene(doc, op, ctx) {
    const fps = doc.fps;
    const f = point(doc, op.at, ctx, "at");
    const s = sceneAt(doc, f);
    if (s) {
      if (f === s.start) return { next: doc, summary: `found a scene boundary at ${atLabel(f, fps)} already (scene “${s.name}” starts there)`, frame: f };
      const { next, edit } = apply(doc, splitScene(doc, s.id, f), `Couldn't split scene “${s.name}” at ${atLabel(f, fps)}.`);
      const ns = next.scenes.find((x) => x.id === edit.select?.scenes?.[0]);
      return { next, summary: `split scene “${s.name}” at ${atLabel(f, fps)}${ns ? ` (the second half is “${ns.name}”)` : ""}`, frame: f };
    }
    if (op.add_if_none === false) {
      throw new CapabilityError("not_found", `No scene covers ${atLabel(f, fps)}.`, { hint: "Pass add_if_none: true (the default) to add one there, or add_scene with start and end.", details: { kind: "scene", ref: atLabel(f, fps), nearest: [], field: "at" } });
    }
    const order = sceneOrder(doc);
    const prevEnd = order.filter((x) => x.end <= f).reduce((m, x) => Math.max(m, x.end), 0);
    const nextStart = order.filter((x) => x.start > f).reduce((m, x) => Math.min(m, x.start), Infinity);
    const end = Number.isFinite(nextStart) ? nextStart : Math.max(contentEnd(doc), f + fps * 5);
    const { next, edit } = apply(doc, createScene(doc, prevEnd, Math.round(end)), `Couldn't add a scene at ${atLabel(f, fps)}.`);
    const ns = next.scenes.find((x) => x.id === edit.select?.scenes?.[0]);
    return { next, summary: `added scene “${ns?.name ?? "Scene"}” over ${atLabel(ns?.start ?? prevEnd, fps)}–${atLabel(ns?.end ?? end, fps)} (no scene covered ${atLabel(f, fps)})`, frame: ns?.start ?? prevEnd };
  },

  set_scene(doc, op, ctx) {
    const fps = doc.fps;
    const s = findScene(doc, op.scene, ctx, "scene");
    const steps: ((d: CutDoc) => Edit | null)[] = [];
    const said: string[] = [];
    const patch: Partial<Pick<Scene, "name" | "color" | "notes">> = {};
    if (op.roll !== undefined && op.start === undefined && op.end === undefined) throw new OpFail("roll only goes with start or end (it says whether a neighbour sharing that boundary moves too).");
    if (op.name !== undefined) {
      patch.name = op.name;
      said.push(`renamed scene “${s.name}” to “${op.name}”`);
    }
    if (op.color !== undefined) {
      patch.color = op.color;
      said.push(`recolored scene “${op.name ?? s.name}”`);
    }
    if (op.notes !== undefined) {
      patch.notes = op.notes;
      said.push(`updated the notes of scene “${op.name ?? s.name}”`);
    }
    if (Object.keys(patch).length) steps.push((d) => setScene(d, s.id, patch));
    let a = s.start;
    let b = s.end;
    if (op.start !== undefined || op.end !== undefined) {
      if (op.start !== undefined) a = point(doc, op.start, ctx, "start");
      if (op.end !== undefined) b = point(doc, op.end, ctx, "end");
      if (b <= a) throw new OpFail(`A scene's end must be after its start (${atLabel(a, fps)}–${atLabel(b, fps)}).`);
      if (op.roll) {
        // edge by edge, like the edge drag; the order keeps the scene at least a frame long
        const edges: ["start" | "end", number][] = [];
        if (op.start !== undefined) edges.push(["start", a]);
        if (op.end !== undefined) edges.push(["end", b]);
        if (a >= s.end) edges.reverse();
        for (const [edge, f] of edges) steps.push((d) => moveSceneEdge(d, s.id, edge, f, { roll: true }));
      } else steps.push((d) => setSceneRange(d, s.id, a, b));
      said.push(`set scene “${op.name ?? s.name}” to ${atLabel(a, fps)}–${atLabel(b, fps)}${op.roll ? " (its neighbours follow)" : ""}`);
    }
    if (!steps.length) throw new OpFail("set_scene needs something to change.");
    const e = chain(doc, "scene.set", "Edit scene", "edited a scene", steps);
    if (!e) {
      const held = (op.start !== undefined || op.end !== undefined) && (a !== s.start || b !== s.end) ? ` (held at ${atLabel(s.start, fps)}–${atLabel(s.end, fps)} by its neighbours${op.roll ? "" : "; roll: true moves them too"})` : "";
      return { next: doc, summary: `left scene “${s.name}” as it was${held}`, frame: s.start };
    }
    const next = applyEdit(doc, e);
    const ns = next.scenes.find((x) => x.id === s.id);
    if (ns && (op.start !== undefined || op.end !== undefined) && (ns.start !== a || ns.end !== b)) said.push(`(held at ${atLabel(ns.start, fps)}–${atLabel(ns.end, fps)} by its neighbours${op.roll ? "" : "; roll: true moves them too"})`);
    return { next, summary: joinPhrases(said), frame: ns?.start ?? s.start };
  },

  delete_scenes(doc, op, ctx) {
    const list = resolveScenes(doc, op.scenes, refs(ctx, "scenes"));
    const { next } = apply(doc, deleteScenes(doc, list.map((s) => s.id)), "Nothing to delete.");
    return { next, summary: `deleted ${list.length === 1 ? `scene “${list[0].name}”` : `${list.length} scenes`} (the clips stay)`, frame: list[0].start };
  },

  scenes_from_clips(doc, op, ctx) {
    const track = op.track ? findTrack(doc, op.track, ctx, "track") : undefined;
    const named = op.name_from_clips ?? true;
    const nameOf = (c: Clip): string | undefined => {
      if (c.name?.trim()) return c.name.trim();
      const g = c.generator as { kind?: string; text?: unknown } | null;
      if (g?.kind === "title" && typeof g.text === "string" && g.text.trim()) return truncate(g.text.trim(), 60);
      const m = c.media ? ctx.media.get(c.media) : undefined;
      return m?.name ? stripExt(m.name) : undefined;
    };
    const { next, edit } = apply(
      doc,
      autoScenes(doc, { trackId: track?.id, replace: !!op.replace, ...(named ? { nameOf } : { plainNames: true }) }),
      "No new scenes: the track has no clips, or scenes already cover them (use replace: true).",
    );
    return { next, summary: edit.summary + (op.replace ? " (replacing the old scenes)" : "") + (named ? "" : ", named Scene 1, Scene 2, …") };
  },

  reorder_scene(doc, op, ctx) {
    const fps = doc.fps;
    const s = findScene(doc, op.scene, ctx, "scene");
    const before = op.before !== undefined ? findScene(doc, op.before, ctx, "before") : null;
    if (before?.id === s.id) throw new OpFail("A scene can't move before itself.");
    const order = sceneOrder(doc);
    const i = order.findIndex((x) => x.id === s.id);
    const inPlace = before ? order[i + 1]?.id === before.id && before.start === s.end : i === order.length - 1;
    if (inPlace) return { next: doc, summary: `left scene “${s.name}” where it was (already ${before ? `before “${before.name}”` : "the last scene"})`, frame: s.start };
    const e = reorderScene(doc, s.id, before?.id ?? null);
    if (!e) throw new OpFail(`Couldn't move scene “${s.name}”: a locked track has clips in the way, or a clip too short to cut sits on a boundary.`, { hint: "unlock the track (set_track locked: false) or move the clips first" });
    const next = applyEdit(doc, e);
    const ns = next.scenes.find((x) => x.id === s.id);
    return { next, summary: `moved scene “${s.name}” ${before ? `before “${before.name}”` : "to the end"} (now ${atLabel(ns?.start ?? 0, fps)}–${atLabel(ns?.end ?? 0, fps)}, with its clips and markers)`, frame: ns?.start ?? null };
  },

  group_chapter(doc, op, ctx) {
    const list = resolveScenes(doc, op.scenes, refs(ctx, "scenes"));
    const { next, edit } = apply(doc, groupChapter(doc, list.map((s) => s.id), { ...(op.name ? { name: op.name } : {}), ...(op.color ? { color: op.color } : {}) }), "Couldn't group those scenes.");
    return { next, summary: edit.summary, frame: Math.min(...list.map((s) => s.start)) };
  },

  set_chapter(doc, op, ctx) {
    const ch = findChapter(doc, op.chapter, ctx, "chapter");
    const patch: Partial<Pick<Chapter, "name" | "color" | "notes">> = {};
    if (op.name !== undefined) patch.name = op.name;
    if (op.color !== undefined) patch.color = op.color;
    if (op.notes !== undefined) patch.notes = op.notes;
    if (!Object.keys(patch).length) throw new OpFail("set_chapter needs something to change.");
    const e = setChapter(doc, ch.id, patch);
    if (!e || !e.ops.length) return { next: doc, summary: `left chapter “${ch.name}” as it was` };
    return { next: applyEdit(doc, e), summary: e.summary };
  },

  ungroup_chapter(doc, op, ctx) {
    const list = resolveChapters(doc, op.chapters, refs(ctx, "chapters"));
    const { next, edit } = apply(doc, ungroupChapter(doc, list.map((c) => c.id)), "Nothing to ungroup.");
    return { next, summary: `${edit.summary} (the scenes stay)` };
  },

  reorder_chapter(doc, op, ctx) {
    const ch = findChapter(doc, op.chapter, ctx, "chapter");
    const before = op.before !== undefined ? findChapter(doc, op.before, ctx, "before") : null;
    if (before?.id === ch.id) throw new OpFail("A chapter can't move before itself.");
    const range = (c: Chapter) => {
      const ss = c.scenes.map((id) => doc.scenes.find((x) => x.id === id)).filter((x): x is Scene => !!x);
      return ss.length ? { start: Math.min(...ss.map((x) => x.start)), end: Math.max(...ss.map((x) => x.end)) } : null;
    };
    const r = range(ch);
    if (!r) throw new OpFail(`Chapter “${ch.name}” has no scenes to move.`);
    const others = doc.chapters.filter((c) => c.id !== ch.id).map((c) => ({ c, r: range(c) })).filter((x) => x.r).sort((x, y) => x.r!.start - y.r!.start);
    const nextCh = others.find((x) => x.r!.start >= r.end);
    const inPlace = before ? nextCh?.c.id === before.id && nextCh.r!.start === r.end : !nextCh;
    if (inPlace) return { next: doc, summary: `left chapter “${ch.name}” where it was (already ${before ? `before “${before.name}”` : "the last chapter"})`, frame: r.start };
    if (before && !range(before)) throw new OpFail(`Chapter “${before.name}” has no scenes; there is no place before it.`);
    const e = reorderChapter(doc, ch.id, before?.id ?? null);
    if (!e) throw new OpFail(`Couldn't move chapter “${ch.name}”: a locked track has clips in the way, or a clip too short to cut sits on a boundary.`, { hint: "unlock the track (set_track locked: false) or move the clips first" });
    const next = applyEdit(doc, e);
    const nr = next.chapters.find((c) => c.id === ch.id);
    const start = nr ? Math.min(...nr.scenes.map((id) => next.scenes.find((x) => x.id === id)?.start ?? Infinity)) : r.start;
    return { next, summary: `moved chapter “${ch.name}” ${before ? `before “${before.name}”` : "to the end"} (now from ${atLabel(start, doc.fps)}, with its scenes, clips and markers)`, frame: Number.isFinite(start) ? start : null };
  },

  move_range(doc, op, ctx) {
    const fps = doc.fps;
    const a = point(doc, op.start, ctx, "start");
    const b = point(doc, op.end, ctx, "end");
    if (b <= a) throw new OpFail(`end (${atLabel(b, fps)}) must be after start (${atLabel(a, fps)}).`);
    const to = point(doc, op.to, ctx, "to");
    if (to === a || to === b) return { next: doc, summary: `left ${atLabel(a, fps)}–${atLabel(b, fps)} where it was (to is its own ${to === a ? "start" : "end"})`, frame: a };
    if (to > a && to < b) throw new OpFail(`to (${atLabel(to, fps)}) is inside the section ${atLabel(a, fps)}–${atLabel(b, fps)}; give a frame before ${atLabel(a, fps)} or after ${atLabel(b, fps)}.`);
    const e = moveRange(doc, a, b, to);
    if (!e) throw new OpFail(`Couldn't move ${atLabel(a, fps)}–${atLabel(b, fps)}: a locked track has clips in that stretch, or a clip too short to cut sits on a boundary.`, { hint: "unlock the track (set_track locked: false) or pick boundaries on cuts" });
    const lands = to < a ? to : to - (b - a);
    // clips across the section's edges (or the target) are cut there: say so once, not as "also trimmed"
    const lo = Math.min(a, to);
    const hi = Math.max(b, to);
    const touched = doc.clips.filter((c) => c.start < hi && clipEnd(c) > lo);
    const cut = touched.filter((c) => [a, b, to].some((x) => c.start < x && x < clipEnd(c)));
    const cutSaid = cut.length ? ` (cutting ${listLabel(cut.map((c) => clipLabel(c, ctx.media)))} at its edges)` : "";
    return { next: applyEdit(doc, e), summary: `moved ${atLabel(a, fps)}–${atLabel(b, fps)} (${durLabel(b - a, fps)}) to ${atLabel(lands, fps)}${cutSaid}`, frame: lands, named: touched.map((c) => c.id), shiftSaid: true };
  },

  // ------------------------------------------------------------ markers

  add_marker(doc, op, ctx) {
    const fps = doc.fps;
    const f = point(doc, op.at, ctx, "at");
    const { next } = apply(doc, addMarker(doc, f, { ...(op.name ? { name: op.name } : {}), ...(op.color ? { color: op.color } : {}) }), "Couldn't add the marker.");
    const m = next.markers.find((x) => !doc.markers.some((o) => o.id === x.id));
    return { next, summary: `added marker “${m?.name ?? op.name ?? "Marker"}” at ${atLabel(f, fps)}`, frame: f };
  },

  set_marker(doc, op, ctx) {
    const fps = doc.fps;
    const m = findMarker(doc, op.marker, ctx, "marker");
    const patch: Partial<Pick<Marker, "frame" | "name" | "color">> = {};
    if (op.at !== undefined) patch.frame = point(doc, op.at, ctx, "at");
    if (op.name !== undefined) patch.name = op.name;
    if (op.color !== undefined) patch.color = op.color;
    if (!Object.keys(patch).length) throw new OpFail("set_marker needs something to change.");
    const e = setMarker(doc, m.id, patch);
    if (!e || !e.ops.length) return { next: doc, summary: `left marker “${m.name}” as it was`, frame: m.frame };
    const parts: string[] = [];
    if (patch.frame !== undefined && patch.frame !== m.frame) parts.push(`moved marker “${m.name}” to ${atLabel(patch.frame, fps)}`);
    if (patch.name !== undefined && patch.name !== m.name) parts.push(`renamed marker “${m.name}” to “${patch.name}”`);
    if (patch.color !== undefined && patch.color !== m.color) parts.push(patch.color ? `recolored marker “${patch.name ?? m.name}”` : `cleared the color of marker “${patch.name ?? m.name}”`);
    return { next: applyEdit(doc, e), summary: joinPhrases(parts) || `left marker “${m.name}” as it was`, frame: patch.frame ?? m.frame };
  },

  delete_markers(doc, op, ctx) {
    const list = resolveMarkers(doc, op.markers, refs(ctx, "markers"));
    const { next } = apply(doc, removeMarkers(doc, list.map((m) => m.id)), "Nothing to delete.");
    return { next, summary: `deleted ${list.length === 1 ? `marker “${list[0].name}”` : `${list.length} markers`}` };
  },

  // ------------------------------------------------------------ sequence

  set_sequence(doc, op) {
    const patch: Record<string, unknown> = {};
    const said: string[] = [];
    if (op.fps !== undefined && op.fps !== doc.fps) {
      if (doc.clips.length) throw new OpFail(`fps can only change while the cut has no clips (every edit is in frames at the sequence fps; it is ${doc.fps} fps).`);
      patch.fps = op.fps;
      said.push(`${op.fps} fps`);
    }
    if (op.width !== undefined || op.height !== undefined) {
      const w = op.width ?? doc.width;
      const h = op.height ?? doc.height;
      if (w % 2 || h % 2) throw new OpFail(`Width and height must be even (video encoders need it): ${w}×${h}.`);
      if (w !== doc.width) patch.width = w;
      if (h !== doc.height) patch.height = h;
      if (w !== doc.width || h !== doc.height) said.push(`${w}×${h}`);
    }
    if (op.background !== undefined && op.background !== doc.background) {
      patch.background = op.background;
      said.push(`background ${op.background}`);
    }
    if (!said.length) return { next: doc, summary: "left the sequence settings as they were" };
    const { next } = apply(doc, setDocProps(doc, patch), "Couldn't change the sequence settings.");
    return { next, summary: `set the sequence to ${said.join(", ")}` };
  },
};

// ---------------------------------------------------------------- side effects

/** what an op did to clips it did not name: "also trimmed “C”", "shifted 2 later clips" */
function sideEffects(before: CutDoc, after: CutDoc, own: Set<string>, media: ReadonlyMap<string, CutMedia>, shiftSaid = false): string {
  const removed: string[] = [];
  const trimmed: string[] = [];
  let shifted = 0;
  const after1 = new Map(after.clips.map((c) => [c.id, c] as const));
  for (const a of before.clips) {
    if (own.has(a.id)) continue;
    const b = after1.get(a.id);
    if (!b) {
      removed.push(clipLabel(a, media));
      continue;
    }
    if (b.in !== a.in || b.out !== a.out || b.speed !== a.speed) trimmed.push(clipLabel(a, media));
    else if (b.start !== a.start || b.track !== a.track) shifted++;
  }
  const parts: string[] = [];
  if (removed.length) parts.push(`removed ${listLabel(removed)}`);
  if (trimmed.length) parts.push(`trimmed ${listLabel(trimmed)}`);
  if (shifted && !shiftSaid) parts.push(`shifted ${shifted} other clip${shifted === 1 ? "" : "s"}`);
  return parts.length ? ` (also ${joinPhrases(parts)})` : "";
}

// ---------------------------------------------------------------- the batch

/**
 * Apply a batch of ops to `base` (pure). Atomic: the first failing op, or a result the model's
 * validator rejects, fails the whole batch with structured errors.
 */
export function applyBatch(base: CutDoc, rawOps: unknown, ctx: OpsContext): BatchResult {
  const parsed = parseOps(rawOps);
  if (!parsed.ok) return parsed;
  const start = normalizeDoc(base);
  let doc = start;
  const results: OpResult[] = [];
  for (let i = 0; i < parsed.ops.length; i++) {
    const op = parsed.ops[i];
    const before = doc;
    let step: Step;
    try {
      step = (HANDLERS[op.op] as Handler<OpName>)(doc, op as never, ctx);
    } catch (err) {
      return { ok: false, errors: [opError(i, op.op, err)] };
    }
    const own = new Set([...(step.clips ?? []), ...(step.named ?? [])]);
    const changed = step.next !== before;
    const effects = changed ? sideEffects(before, step.next, own, ctx.media, step.shiftSaid) : "";
    doc = step.next;
    results.push({ index: i, op: op.op, summary: step.summary + effects, clips: (step.clips ?? []).filter((id) => doc.clips.some((c) => c.id === id)), frame: step.frame ?? null, changed });
  }
  const v = validateDoc(doc);
  if (!v.ok) {
    return { ok: false, errors: [{ index: null, op: null, message: `The result would break the timeline rules: ${describeErrors(v, 4)}` }, ...v.errors.slice(0, 6).map((e) => ({ index: null, op: null, path: e.path, message: e.message }))] };
  }
  if (subFrameClips(doc) > subFrameClips(start)) return { ok: false, errors: [{ index: null, op: null, message: "The result would leave a clip shorter than one frame; trim less." }] };
  const changedAny = results.some((r) => r.changed);
  const clips = [...new Set(results.flatMap((r) => r.clips))];
  return {
    ok: true,
    doc,
    results,
    summary: joinPhrases(results.filter((r) => r.changed).map((r) => r.summary)) || joinPhrases(results.map((r) => r.summary)),
    clips,
    frame: results.find((r) => r.frame !== null)?.frame ?? null,
    changed: changedAny,
  };
}

/** "Added title “Hello” at 0:00 for 2 s; added a 1 s dip to black between “A” and “B”" */
export function resultsText(results: OpResult[]): string {
  return results.map((r) => capitalize(r.summary)).join("; ");
}

export { OpFail };
