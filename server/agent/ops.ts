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
import { createHash } from "node:crypto";
import { z } from "zod";
import { opFieldList } from "../../shared/capabilities/catalogue";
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
  didYouMean,
  type RefContext,
} from "../../shared/capabilities/resolve";
import { parseTime, timeLabel } from "../../shared/capabilities/time";
import { changeReport, type Change } from "../../shared/model/changes";
import { gainDbToVolume, loudnessLabel, sequenceLoudness, TRUE_PEAK_DEFAULT, volumeForTarget, volumeToGainDb } from "../../shared/model/loudness";
import { clampTransform, IDENTITY_TRANSFORM, layerSize, presetTransform, titleLayout, type PositionPreset } from "../../shared/model/transform";
import { clipById, contentEnd, normalizeDoc, sceneAt, sceneOrder, trackClips } from "../../shared/model/doc";
import {
  addClips,
  addMarker,
  addTrack,
  autoScenes,
  autoScenesTrack,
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
  setClipMedia,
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
  transitionMade,
  transitionPartner,
  transitionRoom,
  trimClip,
  ungroupChapter,
  type ClipInit,
  type EditOptions,
  type MediaLookup,
} from "../../shared/model/edits";
import { setIdRandom } from "../../shared/model/ids";
import { applyEdit, type Edit } from "../../shared/model/ops";
import { clipDuration, clipEnd, isVisualTrack, type Chapter, type Clip, type ClipTransform, type CutDoc, type CutMedia, type Marker, type Scene, type TitleGenerator, type TitleStyle, type Track } from "../../shared/model/types";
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
  /**
   * POLISH 3: seed of the ids the batch makes (tracks, clips without an id, scenes, chapters,
   * markers): the same seed and the same ops on the same doc make the same ids, so a dry run's ids
   * are the write's. undefined: random ids.
   */
  idSeed?: string;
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
  /** every clip, track, scene, chapter and marker this op touched, before -> after (shared/model/changes.ts) */
  changes?: Change[];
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

/** ops whose `start` the CLI also calls `--at`: JSON ops accept `at` for it too */
const AT_ALIAS = new Set<string>(["add_clip", "title", "move"]);

/** `{"at": x}` -> `{"start": x}` on the ops of AT_ALIAS (an error when both are given) */
function atAlias(i: number, name: string, o: unknown): { o: unknown } | { error: OpError } {
  if (!AT_ALIAS.has(name) || !o || typeof o !== "object" || !Object.hasOwn(o, "at")) return { o };
  const { at, ...rest } = o as Record<string, unknown>;
  if (rest.start !== undefined && JSON.stringify(rest.start) !== JSON.stringify(at)) return { error: { index: i, op: name, path: "at", message: `${name}: "at" is another name for "start" and the two disagree; give one of them.` } };
  return { o: { ...rest, start: at } };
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
    const aliased = atAlias(i, name as string, o);
    if ("error" in aliased) {
      errors.push(aliased.error);
      return;
    }
    const r = schema.safeParse(aliased.o);
    if (!r.success) {
      for (const issue of r.error.issues.slice(0, 4)) errors.push(issueError(i, name as OpName, aliased.o, schema, issue));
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
      message: `${op} has no field${issue.keys.length === 1 ? "" : "s"} ${issue.keys.map((k) => JSON.stringify(k)).join(", ")}.${near.length ? ` Did you mean ${near.map((x) => JSON.stringify(x)).join(" or ")}?` : ""}`,
      hint: `The fields: ${opFieldList(op)}.`,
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
  // a missing required field or a wrong value: the message says which, the hint lists every field of the op
  const missing = v === undefined && issue.path.length === 1 && issue.code === "invalid_type";
  return { index: i, op, path: path || undefined, message: missing ? `${op} needs ${JSON.stringify(field)}.` : `${path ? `${path}: ` : ""}${issue.message}`, hint: `The fields: ${opFieldList(op)}.` };
}

/** one line per error for the model / an MCP caller: "op #2 (index 1, transition): …" */
export function formatErrors(errors: OpError[]): string {
  return errors
    .map((e) => {
      const where = e.index !== null ? `op #${e.index + 1} (index ${e.index}${e.op ? `, ${e.op}` : ""}): ` : "";
      // the message may already say it (refs: "Did you mean “Intro” (c_a)?")
      const near = e.nearest?.length && !/did you mean/i.test(e.message) ? ` Did you mean ${listLabel(e.nearest.map((x) => JSON.stringify(x)), "", 5).replace(/ and /, " or ")}?` : "";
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
  // an upload still in flight (or abandoned) never makes a name ambiguous
  if (named.length > 1 && named.some((x) => x.status !== "uploading")) named = named.filter((x) => x.status !== "uploading");
  if (named.length > 1) {
    throw new CapabilityError("ambiguous_ref", `Media “${ref}” matches ${named.length} items: ${named.map((x) => `${x.id} “${x.name}”`).join("; ")}. Use the id.`, {
      details: { kind: "media", ref, candidates: named.map((x) => ({ id: x.id, label: `media “${x.name}”` })), field: "media" },
    });
  }
  return named[0];
}

/** a media item the op needs (`field`): not_found with "Did you mean “x.mp4” (id)?" when missing; failed media refused */
function needMedia(ctx: OpsContext, ref: string, field: string): CutMedia | undefined {
  const m = findMedia(ctx, ref);
  if (!m && ctx.mediaKnown) {
    const all = [...ctx.media.values()];
    const near = nearest(ref, all.flatMap((x) => [x.name, stripExt(x.name)]));
    const seen = new Set<string>();
    const cands: { id: string; label: string }[] = [];
    for (const n of near) {
      for (const x of all) {
        if (seen.has(x.id) || (norm(x.name) !== norm(n) && norm(stripExt(x.name)) !== norm(n))) continue;
        seen.add(x.id);
        cands.push({ id: x.id, label: `“${x.name}”` });
      }
    }
    throw new CapabilityError("not_found", `No media “${ref}” in this cut.${didYouMean(cands)}`, {
      hint: "Refer to a media item by its id or its exact file name (media_list shows them; media_get one).",
      details: { kind: "media", ref, nearest: near, ...(cands.length ? { candidates: cands.slice(0, 5) } : {}), field },
    });
  }
  if (m?.status === "failed") throw new OpFail(`Media “${m.name}” (${m.id}) failed to process; it can't be used.`);
  return m;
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

/** a clip named with its id: “sunrise.mp4” (c_sun) */
function idLabel(c: Pick<Clip, "id" | "name" | "media" | "generator">, media?: ReadonlyMap<string, CutMedia> | null): string {
  const l = clipLabel(c, media);
  return !c.id || l === c.id ? l : `${l} (${c.id})`;
}

/** up to `max` clips with ids, then "and N more" */
function idList(list: readonly Clip[], media: ReadonlyMap<string, CutMedia>, max = 6): string {
  const shown = list.slice(0, max).map((c) => idLabel(c, media));
  if (list.length > max) shown.push(`${list.length - max} more`);
  return shown.length <= 1 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

// ---------------------------------------------------------------- lengths (POLISH 2)

/** "7.5 s (was 7 s)"; frames when the seconds would read the same */
function lengthWas(now: number, was: number, fps: number): string {
  const a = durLabel(now, fps);
  const b = durLabel(was, fps);
  return a === b ? `${plural(now, "frame")} (was ${plural(was, "frame")})` : `${a} (was ${b})`;
}

/** “sunrise.mp4” (c_sun) is now 7.5 s (was 7 s) */
function isNow(c: Clip, was: number, fps: number, media: ReadonlyMap<string, CutMedia>): string {
  return `${idLabel(c, media)} is now ${lengthWas(clipDuration(c), was, fps)}`;
}

/**
 * What a transition change did to its two clips (POLISH 2), from `before` to `after`: every length
 * change outright (“sunrise.mp4” (c_sun) is now 7.5 s (was 7 s): 0.5 s of its tail handle), then the
 * incoming clip's move with the clips after it on its track. `lengths`: a clip's length changed.
 */
function pairWords(before: CutDoc, after: CutDoc, p0: Clip, c0: Clip, media: ReadonlyMap<string, CutMedia>): { text: string; lengths: boolean } {
  const fps = after.fps;
  const parts: string[] = [];
  let lengths = false;
  const p1 = clipById(after, p0.id);
  const c1 = clipById(after, c0.id);
  if (p1) {
    const dl = clipDuration(p1) - clipDuration(p0);
    if (dl) {
      lengths = true;
      parts.push(`${isNow(p1, clipDuration(p0), fps, media)}: ${dl > 0 ? `${durLabel(dl, fps)} of its tail handle` : `gave back ${durLabel(-dl, fps)} of its tail`}`);
    }
  }
  if (c1) {
    const dl = clipDuration(c1) - clipDuration(c0);
    if (dl) {
      lengths = true;
      parts.push(`${isNow(c1, clipDuration(c0), fps, media)}: ${dl > 0 ? `it starts ${durLabel(dl, fps)} earlier (its head handle)` : `${durLabel(-dl, fps)} off its head`}`);
    }
    const moved = clipEnd(c1) - clipEnd(c0);
    if (moved) {
      const later = before.clips.filter((o) => o.track === c0.track && o.id !== c0.id && o.start > c0.start && (clipById(after, o.id)?.start ?? o.start) - o.start === moved).length;
      const with_ = later ? ` and ${later === 1 ? "the clip after it" : `the ${later} clips after it`}` : "";
      parts.push(`moved ${idLabel(c1, media)}${with_} ${durLabel(Math.abs(moved), fps)} ${moved < 0 ? "earlier" : "later"}`);
    }
  }
  return { text: parts.join("; "), lengths };
}

// ---------------------------------------------------------------- placement (D1), gain (item 5), framing (item 14)

interface PlaceFields {
  transform?: { x?: number; y?: number; scale?: number } | null;
  position?: PositionPreset;
  margin?: number;
  scale?: number;
}

const placeAsked = (op: PlaceFields) => op.transform !== undefined || op.position !== undefined || op.margin !== undefined || op.scale !== undefined;
const presetWords = (p: PositionPreset) => (p === "center" ? "centred" : p.replace("_", " "));
const num4 = (v: number) => String(Math.round(v * 10000) / 10000);

/** the placement fields are consistent (checked before anything is built) */
function checkPlace(op: PlaceFields): void {
  if (op.transform !== undefined && (op.position !== undefined || op.margin !== undefined || op.scale !== undefined)) throw new OpFail("Give transform, or position / scale / margin, not both.", { hint: 'position: "top_right" with scale 0.15 places a logo; transform {x, y, scale} sets the centre exactly' });
  if (op.margin !== undefined && op.position === undefined) throw new OpFail("margin only goes with position (it is the gap to the frame edges).");
}

/** backing and style.bg together: fine when they agree (true + a colour, false + null); contradictions refused (POLISH 6) */
function checkBacking(op: { backing?: boolean; style?: { bg?: string | null } }): void {
  if (op.backing === undefined || op.style?.bg === undefined) return;
  if (op.backing && op.style.bg === null) throw new OpFail('backing: true and style.bg: null disagree (a box, and no box); give one of them.', { hint: "backing: true is the editor's translucent dark box; style.bg sets its colour" });
  if (!op.backing && op.style.bg !== null) throw new OpFail(`backing: false and style.bg ${JSON.stringify(op.style.bg)} disagree (no box, and a box); give one of them.`, { hint: "style.bg: null (or backing: false) removes the box" });
}

/** does a picture clip (media or solid) of a track below `id`'s run anywhere under [start, start + dur)? */
function overPictures(doc: CutDoc, id: string, start: number, dur: number): boolean {
  const c = clipById(doc, id);
  const at = c ? doc.tracks.findIndex((t) => t.id === c.track) : -1;
  if (at < 0) return false;
  const below = new Set(doc.tracks.slice(0, at).filter((t) => isVisualTrack(t) && !t.hidden).map((t) => t.id));
  return doc.clips.some((o) => below.has(o.track) && (o.media || o.generator?.kind === "solid") && o.start < start + dur && clipEnd(o) > start);
}

/** what placement the fields say, in words ("top right, 15% size") */
function placeSaid(op: PlaceFields, t: ClipTransform | null): string {
  if (!t) return "full frame (no position)";
  if (op.position) return `${presetWords(op.position)}, ${pct(t.scale)} size`;
  if (op.transform) return `centre at x ${num4(t.x)}, y ${num4(t.y)}, ${pct(t.scale)} size`;
  return `${pct(t.scale)} size`;
}

/**
 * The transform the placement fields give `clip` (its fit/generator decide the layer's size):
 * undefined = not asked, null = back to full frame. `keep`: set_clip keeps the clip's centre
 * (scale alone) and size (position alone).
 */
function placeFor(doc: CutDoc, op: PlaceFields, clip: Pick<Clip, "fit" | "generator" | "transform">, media: CutMedia | null | undefined, keep: boolean): ClipTransform | null | undefined {
  if (!placeAsked(op)) return undefined;
  if (op.transform === null) return null;
  const base = keep && clip.transform ? clip.transform : IDENTITY_TRANSFORM;
  if (op.transform) return clampTransform({ ...base, ...op.transform });
  if (op.position) return presetTransform(op.position, { doc, size: layerSize(doc, clip, media), scale: op.scale ?? (keep ? base.scale : 1), ...(op.margin !== undefined ? { margin: op.margin } : {}) });
  return clampTransform({ ...base, scale: op.scale });
}

/** a note when a media's size is unknown, so a position preset treated it as the full frame */
function sizeNote(op: PlaceFields, clip: Pick<Clip, "fit" | "generator">, doc: CutDoc, media: CutMedia | null | undefined): string {
  return op.position && !clip.generator && !layerSize(doc, clip, media) ? " (its picture size isn't known yet, so it was placed as if it filled the frame)" : "";
}

interface GainFields {
  volume?: number;
  gain_db?: number;
  target_lufs?: number;
}

const dbLabel = (db: number) => (Number.isFinite(db) ? `${db > 0 ? "+" : db < 0 ? "−" : ""}${Math.abs(Math.round(db * 10) / 10)} dB` : "silent");

function checkGain(op: GainFields): void {
  const n = [op.volume, op.gain_db, op.target_lufs].filter((x) => x !== undefined).length;
  if (n > 1) throw new OpFail("Give one of volume, gain_db or target_lufs.", { hint: "volume is a linear gain (1 = unchanged), gain_db the same in dB, target_lufs a loudness the server matches from the media's measured audio_levels" });
}

/** does this clip make sound (media with audio)? */
function hasSound(c: Pick<Clip, "media" | "generator">, media: ReadonlyMap<string, CutMedia>): boolean {
  if (c.generator || !c.media) return false;
  const m = media.get(c.media);
  if (!m) return true;
  return m.kind === "audio" || (m.kind === "video" && m.has_audio !== false);
}

/** the volume for `clip` from volume / gain_db / target_lufs (undefined: none asked) and how to say it */
function gainFor(op: GainFields, clip: Pick<Clip, "id" | "name" | "media" | "generator">, media: ReadonlyMap<string, CutMedia>): { volume: number; said: string } | undefined {
  if (op.volume !== undefined) return { volume: op.volume, said: `volume ${pct(op.volume)}` };
  if (op.gain_db !== undefined) {
    const v = Math.round(gainDbToVolume(op.gain_db) * 10000) / 10000;
    return { volume: v, said: `volume ${dbLabel(op.gain_db)} (${num4(v)}×)` };
  }
  if (op.target_lufs === undefined) return undefined;
  const m = clip.media ? media.get(clip.media) : undefined;
  const label = idLabel(clip, media);
  if (!m || !hasSound(clip, media)) throw new OpFail(`${label} has no sound, so it has no loudness to match (target_lufs).`, { hint: "target_lufs works on media clips with audio; use volume or gain_db otherwise" });
  if (!m.audio_levels) throw new OpFail(`The loudness of “${m.name}” (${m.id}) isn't measured yet, so target_lufs can't be matched.`, { hint: "try again in a moment (media_get shows audio_levels once measured), or give gain_db" });
  if (m.audio_levels.lufs === null) throw new OpFail(`“${m.name}” (${m.id}) is silent (below -70 LUFS): no volume reaches ${op.target_lufs} LUFS.`, { hint: "use volume or gain_db" });
  const r = volumeForTarget(op.target_lufs, m.audio_levels.lufs);
  const capped = r.clamped ? ` (capped at 16×: it reaches ${r.reached_lufs} LUFS)` : "";
  return { volume: r.volume, said: `volume ${num4(r.volume)}× (${dbLabel(volumeToGainDb(r.volume))}) for ${op.target_lufs} LUFS (measured ${m.audio_levels.lufs} LUFS)${capped}` };
}

/** “logo.png” (c_logo) has no sound: a note when a volume is set on clips that make none */
function silentNote(list: readonly Clip[], media: ReadonlyMap<string, CutMedia>): string {
  const mute = list.filter((c) => !hasSound(c, media));
  if (!mute.length) return "";
  return ` (note: ${idList(mute, media, 3)} ${mute.length === 1 ? "has" : "have"} no sound; volume does nothing there)`;
}

/** a media clip whose picture shape differs from the frame and is letterboxed by fit contain (no transform) */
function letterboxed(doc: Pick<CutDoc, "width" | "height">, c: Pick<Clip, "media" | "generator" | "fit" | "transform">, media: ReadonlyMap<string, CutMedia>): CutMedia | null {
  if (!c.media || c.generator || (c.fit ?? "contain") !== "contain" || c.transform) return null;
  const m = media.get(c.media);
  if (!m || m.kind === "audio" || !(Number(m.width) > 0 && Number(m.height) > 0)) return null;
  const a = Number(m.width) / Number(m.height);
  const f = doc.width / doc.height;
  return Math.abs(a - f) > 0.01 * f ? m : null;
}

const LETTERBOX_FIX = 'fit "cover" fills the frame';

/**
 * " (its box lies partly over the letterbox black under “hive-set.mp4” (c_hive): …)" when a title's
 * block reaches into the bars of a letterboxed picture under it at its start: a translucent box over
 * black can't be seen there (mcp2's "role line outside the box" in a 1080×1080 cut). "" otherwise.
 */
function titleOverBars(doc: CutDoc, gen: TitleGenerator, transform: ClipTransform | null | undefined, at: number, media: ReadonlyMap<string, CutMedia>): string {
  const box = titleLayout(gen, doc.width, doc.height, transform)?.box;
  if (!box) return "";
  const visual = new Set(doc.tracks.filter((t) => isVisualTrack(t) && !t.hidden).map((t) => t.id));
  for (const c of doc.clips) {
    if (!visual.has(c.track) || c.start > at || clipEnd(c) <= at) continue;
    const m = letterboxed(doc, c, media);
    if (!m) continue;
    const size = layerSize(doc, c, m);
    if (!size) continue;
    const pic = { x: (doc.width - size.w) / 2, y: (doc.height - size.h) / 2, w: size.w, h: size.h };
    const outside = box.x < pic.x - 1 || box.y < pic.y - 1 || box.x + box.w > pic.x + pic.w + 1 || box.y + box.h > pic.y + pic.h + 1;
    if (outside) return ` (its box lies partly over the letterbox black under ${clipLabel(c, media)} (${c.id}), where a see-through box doesn't show: fit "cover" on that clip fills the frame, or move the title with position)`;
  }
  return "";
}

/** " (1920×1080 in a 1080×1920 frame: letterboxed (fit contain); fit "cover" fills the frame)" */
function letterboxNote(doc: CutDoc, c: Clip, media: ReadonlyMap<string, CutMedia>): string {
  const m = letterboxed(doc, c, media);
  return m ? ` (${m.width}×${m.height} in a ${doc.width}×${doc.height} frame: letterboxed (fit contain); ${LETTERBOX_FIX}${m.kind === "image" ? "; position and scale place it" : ""})` : "";
}

/** a duration that may have been written as a position ("end", "clip:Intro:end"): say to use `end` */
function lengthOf(doc: CutDoc, v: TimeInput, what: string, endField = true): number {
  try {
    return frames(doc, v, what);
  } catch (err) {
    if (endField && typeof v === "string" && /^(end|append|start|playhead)\b|^(clip|scene|chapter|marker):/i.test(v.trim())) {
      throw new OpFail(`${what}: “${v}” is a timeline position, not a length; give it as end instead (end: ${JSON.stringify(v)}).`, { code: "bad_time" });
    }
    throw err;
  }
}

// ---------------------------------------------------------------- the ops

interface Step {
  next: CutDoc;
  summary: string;
  clips?: string[];
  frame?: number | null;
  /** clip ids the op names (resolved): their changes are the op itself, not side effects */
  named?: string[];
  /** clips whose new length is the op's purpose or already said in the summary (POLISH 2: any other length change gets a note) */
  sized?: string[];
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
    checkPlace(op);
    checkGain(op);
    const m = op.media ? needMedia(ctx, op.media, "media") : undefined;
    const kind = op.solid ? "solid" : (m?.kind ?? "video");
    if (kind === "audio" && placeAsked(op)) throw new OpFail(`${m?.name ? `“${m.name}”` : "This media"} is audio: position, scale and transform only apply to pictures.`);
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
    // POLISH 6: start and after, or out, duration and end, may come together when they agree
    const afterAt = op.after !== undefined ? clipEnd(findClip(doc, op.after, ctx, "after")) : null;
    const startAt = op.start !== undefined || afterAt === null ? point(doc, op.start ?? "append", ctx, "start", track.id) : null;
    if (afterAt !== null && startAt !== null && afterAt !== startAt)
      throw new OpFail(`start (${atLabel(startAt, fps)}) and after (${atLabel(afterAt, fps)}, where that clip ends) disagree; give one of them.`);
    const start = afterAt ?? startAt!;
    let out: number;
    let note = "";
    const lengths: { field: string; out: number; dur: number }[] = [];
    if (op.out !== undefined) {
      const o = frames(doc, op.out, "out");
      lengths.push({ field: "out", out: o, dur: Math.round((o - inF) / speed) });
    }
    if (op.duration !== undefined) {
      const d = lengthOf(doc, op.duration, "duration");
      if (d < 1) throw new OpFail("duration must be at least 1 frame.");
      lengths.push({ field: "duration", out: inF + srcFrames(d, speed), dur: d });
    }
    if (op.end !== undefined) {
      const e = point(doc, op.end, ctx, "end", track.id);
      if (e <= start) throw new OpFail(`end (${atLabel(e, fps)}) must be after the clip's start (${atLabel(start, fps)}).`);
      lengths.push({ field: "end", out: inF + srcFrames(e - start, speed), dur: e - start });
    }
    if (lengths.length > 1 && lengths.some((l) => l.dur !== lengths[0].dur)) {
      throw new OpFail(`${lengths.map((l) => l.field).join(", ").replace(/, (?=[^,]*$)/, " and ")} disagree: ${lengths.map((l) => `${l.field} makes it ${durLabel(l.dur, fps)}`).join(", ")}. Give one of out, duration or end (or values that agree).`, {
        hint: "out is the SOURCE out point (in + length), duration the timeline length, end the timeline end",
      });
    }
    if (lengths.length) out = lengths[0].out;
    else if (limit !== null) out = limit;
    else if (kind === "image" || kind === "solid") out = inF + srcFrames(5 * Math.round(fps), speed);
    else throw new OpFail(`The length of ${m?.name ?? op.media} is not known yet; give out, duration or end.`);
    if (limit !== null && out > limit) {
      note = ` (the media is only ${durLabel(limit - inF, fps)} long from that in point)`;
      out = limit;
    }
    if (out <= inF) throw new OpFail(`out (${atLabel(out, fps)}) must be after in (${atLabel(inF, fps)}).`);
    const id = newClipId(doc, op.id);
    const fit = op.fit ?? "contain";
    const gen = op.solid ? ({ kind: "solid", color: op.solid } as const) : null;
    const transform = placeFor(doc, op, { fit, generator: gen }, m, false);
    const gain = gainFor(op, { id: id ?? "", name: op.name, media: op.solid ? null : mediaId, generator: gen }, ctx.media);
    const init: ClipInit = {
      ...(id ? { id } : {}),
      track: track.id,
      start,
      in: inF,
      out,
      media: op.solid ? null : mediaId,
      generator: gen,
      speed,
      ...(op.fit ? { fit: op.fit } : {}),
      ...(gain ? { volume: gain.volume } : {}),
      ...(op.opacity !== undefined ? { opacity: op.opacity } : {}),
      ...(transform ? { transform } : {}),
      ...(op.name ? { name: op.name } : {}),
    };
    const mode = op.mode ?? "overwrite";
    const { next, edit } = apply(doc, addClips(doc, [init], { ...editOpts(ctx), mode }), `Couldn't add the clip on ${track.name}.`);
    const nid = edit.select?.clips?.[0] ?? id ?? "";
    const c = clipById(next, nid);
    if (!c) throw new OpFail("Couldn't add the clip (it would be shorter than one frame).");
    const how = [transform ? placeSaid(op, transform) + sizeNote(op, c, doc, m) : "", gain ? gain.said : ""].filter(Boolean);
    return {
      next,
      summary: `${mode === "insert" ? "inserted" : "added"} ${clipLabel(c, ctx.media)} on ${track.name} at ${atLabel(c.start, fps)} (${durLabel(clipDuration(c), fps)})${how.length ? `, ${how.join(", ")}` : ""}${note}${gain ? silentNote([c], ctx.media) : ""}${letterboxNote(next, c, ctx.media)}`,
      clips: [c.id],
      frame: c.start,
    };
  },

  title(doc, op, ctx) {
    const fps = doc.fps;
    checkPlace(op);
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
    const durEnd = op.end !== undefined ? point(cur, op.end, ctx, "end", track.id) - start : null;
    const durGiven = op.duration !== undefined ? lengthOf(cur, op.duration, "duration") : null;
    if (durEnd !== null && durGiven !== null && durEnd !== durGiven) throw new OpFail(`duration (${durLabel(durGiven, fps)}) and end (${atLabel(start + durEnd, fps)}, ${durLabel(Math.max(0, durEnd), fps)} after start) disagree; give one of them.`);
    const dur = durEnd ?? durGiven ?? 3 * Math.round(fps);
    if (dur < 1) throw new OpFail(`The title must last at least 1 frame (end must be after start ${atLabel(start, fps)}).`);
    checkBacking(op);
    const preset = op.preset ? (TITLE_PRESETS[op.preset] as { align: TitleGenerator["align"]; size?: number }) : null;
    const style = mergeStyle(preset?.size ? { size: preset.size } : undefined, { ...(op.style ?? {}), ...(op.backing && op.style?.bg === undefined ? { bg: TITLE_BACKING } : {}) });
    const gen: TitleGenerator = {
      kind: "title",
      text: op.text,
      ...(op.subtitle ? { subtitle: op.subtitle } : {}),
      align: op.align ?? preset?.align ?? "center",
      ...(Object.keys(style).length ? { style } : {}),
    };
    const id = newClipId(cur, op.id);
    // D3: never silently replace what is on the track then: the next free overlay track above it (or a new one)
    let stacked = "";
    if ((op.placement ?? "stack") === "stack") {
      const busy = (d: CutDoc, t: Track) => d.clips.filter((c) => c.track === t.id && c.start < start + dur && clipEnd(c) > start);
      const hits = busy(cur, track);
      if (hits.length) {
        const from = track;
        const above = cur.tracks.slice(cur.tracks.findIndex((t) => t.id === from.id) + 1);
        let free = above.find((t) => t.kind === "overlay" && !t.locked && !busy(cur, t).length);
        let made = "";
        if (!free) {
          const e = addTrack(cur, "overlay");
          if (!e) throw new OpFail("Couldn't add an overlay track for the title.");
          const before = cur;
          cur = applyEdit(cur, e);
          free = cur.tracks.find((t) => !before.tracks.some((o) => o.id === t.id))!;
          made = "a new track ";
        }
        // POLISH 7: say where it went and why; overwrite only as the how-to (it did not happen)
        stacked = ` and went on ${made}${free.name} (${from.name} is busy there with ${idList(hits, ctx.media, 3)}; to replace ${hits.length === 1 ? "it" : "them"} instead, use placement "overwrite")`;
        track = free;
      }
    }
    const transform = placeFor(cur, op, { fit: "contain", generator: gen }, null, false);
    const init: ClipInit = { ...(id ? { id } : {}), track: track.id, start, in: 0, out: dur, media: null, generator: gen, ...(transform ? { transform } : {}), ...(op.name ? { name: op.name } : {}) };
    const { next, edit } = apply(cur, addClips(cur, [init], { ...editOpts(ctx), mode: "overwrite" }), `Couldn't add the title on ${track.name}.`);
    const nid = edit.select?.clips?.[0] ?? id ?? "";
    const where = stacked || (track.name === "Titles" || added ? "" : ` on ${track.name}`);
    const kind = op.preset === "lower_third" ? "lower third" : op.preset === "caption" ? "caption" : "title";
    const placed = transform ? `, ${placeSaid(op, transform)}` : "";
    const bars = titleOverBars(next, gen, transform, start, ctx.media);
    // POLISH 10: a title with no box over pictures says so (the caption preset has none by default)
    const boxless = op.preset === "caption" && !style.bg && op.backing === undefined && op.style?.bg === undefined && overPictures(next, nid, start, dur) ? " (no box behind the text: add backing: true for busy or bright backgrounds)" : "";
    return { next, summary: `added ${kind} “${truncate(op.text, 60)}” at ${atLabel(start, fps)} for ${durLabel(dur, fps)}${placed}${where}${added}${bars}${boxless}`, clips: [nid], frame: start };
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
    if (op.edge !== undefined || op.to !== undefined || op.by !== undefined) {
      if (op.edge === undefined) throw new OpFail(`trim with ${op.to !== undefined ? "to" : "by"} needs edge ("start" or "end").`);
      if (op.to === undefined && op.by === undefined) throw new OpFail("trim with an edge needs to (a frame) or by (a signed offset).");
      const c = clipById(cur, c0.id)!;
      const edgeAt = op.edge === "start" ? c.start : clipEnd(c);
      const toAt = op.to !== undefined ? point(doc, op.to, ctx, "to", c.track) : null;
      const byAt = op.by !== undefined ? edgeAt + frames(doc, op.by, "by", true) : null;
      if (toAt !== null && byAt !== null && toAt !== byAt) throw new OpFail(`to (${atLabel(toAt, fps)}) and by (to ${atLabel(byAt, fps)}) disagree; give one of them.`);
      const target = toAt ?? byAt!;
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
    return { next: cur, summary, clips: [b.id], frame: tailMoved ? clipEnd(b) : b.start, named: [b.id], sized: [b.id] };
  },

  move(doc, op, ctx) {
    const fps = doc.fps;
    const list = findClips(doc, op.clips, ctx, "clips");
    for (const c of list) unlocked(doc, c, ctx.media);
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
    if (op.by !== undefined) {
      const by = frames(doc, op.by, "by", true);
      if (op.start !== undefined && by !== delta) throw new OpFail(`start (${atLabel(first.start + delta, fps)}) and by (to ${atLabel(first.start + by, fps)}) disagree; give one of them.`);
      delta = by;
    }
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
    return { next, summary: `split ${listLabel(labels.length ? labels : [`${created.length} clips`])} at ${atLabel(at, fps)}`, clips: [...kept.map((c) => c.id), ...created], frame: at, named: kept.map((c) => c.id), sized: [...kept.map((c) => c.id), ...created] };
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
    const notes: string[] = [];
    checkPlace(op);
    checkGain(op);
    if (op.ripple !== undefined && op.speed === undefined) throw new OpFail("ripple only goes with speed (it says whether later clips follow the new length).");
    // item 8: swap the media first (later fields see the new media)
    const swap = op.media !== undefined ? needMedia(ctx, op.media, "media") : undefined;
    const mediaOf = (c: Clip): CutMedia | undefined => (swap ? swap : c.media ? ctx.media.get(c.media) : undefined);
    if (op.media !== undefined) {
      const mid = swap?.id ?? op.media;
      for (const c of list) {
        if (c.media === null || c.generator) throw new OpFail(`${idLabel(c, ctx.media)} is a ${(c.generator as { kind?: string } | null)?.kind ?? "generated"} clip, not a media clip; media only swaps the media of media clips.`);
        const t = doc.tracks.find((x) => x.id === c.track);
        if (swap && t && (swap.kind === "audio") === isVisualTrack(t)) throw new OpFail(`“${swap.name}” is ${swap.kind === "audio" ? "audio" : "a picture"}; ${idLabel(c, ctx.media)} is on ${t.kind} track ${t.name}.`);
      }
      for (const c of list) steps.push((d) => setClipMedia(d, c.id, mid, editOpts(ctx)));
      said.push(`media ${swap ? `“${swap.name}”` : mid}`);
    }
    if (op.speed !== undefined) {
      const ripple = op.ripple ?? true;
      steps.push((d) => setSpeed(d, ids, op.speed!, { ...editOpts(ctx), ripple }));
      said.push(`speed ${op.speed}×${ripple ? "" : " (later clips stay put)"}`);
    }
    const patch: Partial<Clip> = {};
    if (op.volume !== undefined || op.gain_db !== undefined) {
      const g = gainFor(op, list[0], ctx.media)!;
      patch.volume = g.volume;
      said.push(g.said);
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
    checkBacking(op);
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
          const style = op.style !== undefined || op.backing !== undefined ? mergeStyle(g.style, { ...(op.style ?? {}), ...(op.backing !== undefined && op.style?.bg === undefined ? { bg: op.backing ? TITLE_BACKING : null } : {}) }) : g.style;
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
      if (op.style !== undefined && !(op.backing !== undefined && Object.keys(op.style).length === 1 && op.style.bg !== undefined)) said.push(op.style.bg === null && Object.keys(op.style).length === 1 ? "no backing box" : "title style");
      if (op.backing !== undefined) said.push(op.backing ? "a backing box" : "no backing box");
    }
    // D1: placement per clip (after fit, media and title changes: they decide the layer's size)
    if (placeAsked(op)) {
      const audio = list.find((c) => !isVisualTrack(doc.tracks.find((t) => t.id === c.track) ?? { kind: "video" }));
      if (audio) throw new OpFail(`${idLabel(audio, ctx.media)} is on an audio track: position, scale and transform only apply to pictures.`);
      for (const c of list) {
        steps.push((d) => {
          const cur = clipById(d, c.id)!;
          return setClips(d, [c.id], { transform: placeFor(d, op, cur, mediaOf(cur), true) ?? undefined }, "Place clip");
        });
      }
      // the words come from the first clip (computed now, the same way)
      const c0 = list[0];
      said.push(placeSaid(op, placeFor(doc, op, { ...c0, ...(op.fit ? { fit: op.fit } : {}) }, mediaOf(c0), true) ?? null));
      const n = sizeNote(op, { ...c0, ...(op.fit ? { fit: op.fit } : {}) }, doc, mediaOf(c0));
      if (n) notes.push(n.trim().replace(/^\(|\)$/g, ""));
    }
    // item 5: a loudness target is per clip (each clip's own media)
    if (op.target_lufs !== undefined) {
      const per = list.map((c) => ({ c, g: gainFor(op, { ...c, media: swap?.id ?? c.media }, ctx.media)! }));
      for (const { c, g } of per) steps.push((d) => setClips(d, [c.id], { volume: g.volume }, "Change volume"));
      said.push(per.length === 1 ? per[0].g.said : `volume for ${op.target_lufs} LUFS (${per.map(({ c, g }) => `${idLabel(c, ctx.media)} ${num4(g.volume)}×`).join(", ")})`);
    }
    if (!steps.length) throw new OpFail("set_clip needs at least one property to change.");
    const e = chain(doc, "clip.set", "Change clip", "changed a clip", steps);
    const labels = listLabel(list.map((c) => clipLabel(c, ctx.media)));
    if (!e) return { next: doc, summary: `left ${labels} as ${list.length === 1 ? "it was" : "they were"} (already ${said.join(", ")})`, clips: ids, frame: list[0].start, named: ids };
    const next = applyEdit(doc, e);
    if (op.volume !== undefined || op.gain_db !== undefined) {
      const s = silentNote(list.map((c) => clipById(next, c.id) ?? c), ctx.media);
      if (s) notes.push(s.trim().replace(/^\(|\)$/g, ""));
    }
    if (op.media !== undefined) {
      // POLISH 5: the clip keeps its name (refs by it keep working); POLISH 2: a length change said outright
      if (op.name === undefined) {
        const named = list.map((c) => ({ c, n: clipById(next, c.id) })).filter((x) => x.n && !x.c.name?.trim() && x.n.name?.trim());
        if (named.length) notes.push(`${named.length === 1 ? `it keeps its name ${clipLabel(named[0].n!, ctx.media)}` : `they keep their names (${named.map((x) => clipLabel(x.n!, ctx.media)).join(", ")})`}, so refs by ${named.length === 1 ? "that name" : "those names"} still work; give name to rename`);
        const back = list.map((c) => ({ c, n: clipById(next, c.id) })).filter((x) => x.n && x.c.name?.trim() && !x.n.name?.trim());
        if (back.length) notes.push(`${idList(back.map((x) => x.n!), ctx.media, 3)} ${back.length === 1 ? "shows its" : "show their"} media's name again`);
      }
      const resized = list.map((c) => ({ c, n: clipById(next, c.id) })).filter((x) => x.n && clipDuration(x.n) !== clipDuration(x.c) && op.speed === undefined);
      if (resized.length) notes.push(`${swap ? `“${swap.name}” is only ${durLabel(sourceLimit(next, { media: swap.id }, mediaLookup(ctx)) ?? 0, fps)} long, so ` : ""}${resized.map((x) => isNow(x.n!, clipDuration(x.c), fps, ctx.media)).join(", ")}`);
    }
    if (op.media !== undefined) {
      const boxed = list.map((c) => clipById(next, c.id)).filter((c): c is Clip => !!c && !!letterboxed(next, c, ctx.media));
      if (boxed.length) {
        const bm = letterboxed(next, boxed[0], ctx.media)!;
        notes.push(`${idList(boxed, ctx.media, 3)}: ${bm.width}×${bm.height} in a ${next.width}×${next.height} frame, letterboxed (fit contain); ${LETTERBOX_FIX}`);
      }
    }
    return { next, summary: `set ${labels} to ${said.join(", ")}${notes.map((n) => ` (${n})`).join("")}`, clips: ids, frame: list[0].start, named: ids, shiftSaid: op.speed !== undefined, ...(op.speed !== undefined || op.media !== undefined ? { sized: ids } : {}) };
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
    // how far it can go: later = a's tail handle (b keeps a frame), earlier = b's head handle (a keeps a frame)
    const still = (c: Clip) => !c.media || ctx.media.get(c.media)?.kind === "image";
    const aLim = sourceLimit(doc, a, mediaLookup(ctx));
    const later = Math.max(0, Math.min(hi - cut, still(a) || aLim === null ? Infinity : Math.floor((aLim - a.out) / (a.speed || 1) + 1e-9)));
    const earlier = Math.max(0, Math.min(cut - lo, still(b) ? Infinity : Math.floor(b.in / (b.speed || 1) + 1e-9)));
    const same = clipLabel(a, ctx.media) === clipLabel(b, ctx.media);
    const la = same ? idLabel(a, ctx.media) : clipLabel(a, ctx.media);
    const lb = same ? idLabel(b, ctx.media) : clipLabel(b, ctx.media);
    const roomErr = () => {
      const why = want > cut ? (later === hi - cut ? `${lb} keeps at least a frame` : `${idLabel(a, ctx.media)} has no more media after its out point`) : earlier === cut - lo ? `${la} keeps at least a frame` : `${idLabel(b, ctx.media)} has no more media before its in point`;
      return new OpFail(`Couldn't roll the edit between ${la} and ${lb} ${want > cut ? "later" : "earlier"}: ${why}. It can roll at most ${plural(later, "frame")} later and ${plural(earlier, "frame")} earlier (now at ${atLabel(cut, fps)}).`, {
        hint: `roll by between "-${earlier}f" and "+${later}f" (to ${atLabel(cut - earlier, fps)}–${atLabel(cut + later, fps)})`,
      });
    };
    let f = Math.max(cut - earlier, Math.min(cut + later, want));
    if (f === cut) {
      if (want !== cut) throw roomErr();
      return { next: doc, summary: `left the edit between ${la} and ${lb} at ${atLabel(cut, fps)}`, clips: [a.id, b.id], frame: cut, named: [a.id, b.id] };
    }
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
    if (!e || clipEnd(clipById(next, a.id)!) !== clipById(next, b.id)!.start) throw roomErr();
    const held = f !== want ? ` (asked for ${atLabel(want, fps)}; ${f === lo || f === hi ? "each clip keeps at least a frame" : `held by the media's length: at most ${plural(later, "frame")} later, ${plural(earlier, "frame")} earlier`})` : "";
    return { next, summary: `rolled the edit between ${la} and ${lb} to ${atLabel(f, fps)}${held}`, clips: [a.id, b.id], frame: f, named: [a.id, b.id], sized: [a.id, b.id] };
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
    const noun = op.kind === "dip_black" ? "dip to black" : "crossfade";
    const e = setTransition(doc, inc.id, { kind: op.kind, frames: want }, { ...editOpts(ctx), ...(op.mode ? { mode: op.mode } : {}) });
    if (!e) {
      const room = op.mode === "extend" ? transitionRoom(doc, inc.id, editOpts(ctx)) : null;
      if (room && room.max >= 1) {
        const need = Math.min(want, room.max) - room.overlap;
        const fits = room.overlap + room.head + room.tail;
        throw new OpFail(
          `Not enough source media for a ${durLabel(Math.min(want, room.max), fps)} ${noun} without moving clips (mode "extend"): ${idLabel(prev, ctx.media)} has ${durLabel(room.tail, fps)} after its out point and ${idLabel(inc, ctx.media)} has ${durLabel(room.head, fps)} before its in point (${durLabel(room.head + room.tail, fps)} together; it needs ${durLabel(need, fps)}${room.overlap ? ` more than the ${durLabel(room.overlap, fps)} they overlap` : ""}).`,
          { hint: `${fits >= 1 ? `a duration of ${fits} frames or less fits; or ` : ""}mode "overlap" moves ${idLabel(inc, ctx.media)} and the clips after it earlier instead (or leave mode out: the editor's rule)` },
        );
      }
      throw new OpFail(`Couldn't add a transition between ${idLabel(prev, ctx.media)} and ${idLabel(inc, ctx.media)}: the clips are too short for one.`);
    }
    const next = applyEdit(doc, e);
    const ia = clipById(next, inc.id)!;
    const got = ia.transition_in?.frames ?? want;
    const had = inc.transition_in ? ` (was ${durLabel(inc.transition_in.frames, fps)})` : "";
    const note = got < want ? ` (the clips only allow ${durLabel(got, fps)})` : "";
    // D2 + POLISH 2: what happened to both clips, with ids; every length change said outright
    const how = pairWords(doc, next, prev, inc, ctx.media);
    const keep = how.lengths && !op.mode ? ' (mode "overlap" keeps every clip\'s length; removing the transition gives this back)' : "";
    return {
      next,
      summary: `${inc.transition_in ? "set" : "added"} a ${durLabel(got, fps)} ${noun}${had} between ${clipLabel(prev, ctx.media)} and ${clipLabel(inc, ctx.media)}${note}${how.text ? `: ${how.text}` : ""}${keep}`,
      clips: [prev.id, inc.id],
      frame: ia.start,
      named: [prev.id, inc.id],
      sized: [prev.id, inc.id],
      shiftSaid: true,
    };
  },

  remove_transition(doc, op, ctx) {
    const fps = doc.fps;
    const c = findClip(doc, op.clip, ctx, "clip");
    unlocked(doc, c, ctx.media);
    if (!c.transition_in) return { next: doc, summary: `found no transition into ${clipLabel(c, ctx.media)}`, clips: [c.id], frame: c.start, named: [c.id] };
    const p = transitionPartner(doc, c);
    const made = transitionMade(c.transition_in);
    const { next } = apply(doc, setTransition(doc, c.id, null, { ...editOpts(ctx), ...(op.mode ? { mode: op.mode } : {}) }), "Couldn't remove the transition.");
    const noun = c.transition_in.kind === "dip_black" ? "dip to black" : "crossfade";
    const how = p ? pairWords(doc, next, p, c, ctx.media) : { text: "", lengths: false };
    const why = op.mode
      ? ` (mode "${op.mode}")`
      : made && made.head + made.tail + made.slide > 0
        ? " (the way it was made)"
        : how.lengths
          ? ' (it has no record of how it was made, so its overlap came off the incoming clip\'s head; mode "overlap" slides the clips later instead and keeps every length)'
          : "";
    const kept = how.text && !how.lengths ? "; every clip keeps its length" : "";
    return {
      next,
      summary: `removed the ${durLabel(c.transition_in.frames, fps)} ${noun} into ${idLabel(c, ctx.media)}${how.text ? `: ${how.text}${kept}` : ""}${why}`,
      clips: [c.id],
      frame: clipById(next, c.id)?.start ?? c.start,
      named: [c.id, ...(p ? [p.id] : [])],
      sized: [c.id, ...(p ? [p.id] : [])],
      shiftSaid: true,
    };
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
      // a clip named after a media file (set_clip media keeps the old file name) reads like an unnamed one: no extension
      if (c.name?.trim()) return [...ctx.media.values()].some((m) => m.name === c.name!.trim()) ? stripExt(c.name.trim()) : c.name.trim();
      const g = c.generator as { kind?: string; text?: unknown } | null;
      if (g?.kind === "title" && typeof g.text === "string" && g.text.trim()) return truncate(g.text.trim(), 60);
      const m = c.media ? ctx.media.get(c.media) : undefined;
      return m?.name ? stripExt(m.name) : undefined;
    };
    const { next, edit } = apply(
      doc,
      autoScenes(doc, { trackId: track?.id, replace: !!op.replace, ...(named ? { nameOf } : { plainNames: true }), ...(op.boundary ? { boundary: op.boundary } : {}) }),
      "No new scenes: the track has no clips, or scenes already cover them (use replace: true).",
    );
    const read = autoScenesTrack(doc, track?.id);
    const fades = read ? trackClips(doc, read.id).filter((c) => c.transition_in).length : 0;
    const where = fades ? ` (at ${fades === 1 ? "the transition" : `the ${fades} transitions`} a scene cuts ${op.boundary === "end" ? "where the outgoing clip ends" : op.boundary === "middle" ? "halfway through the blend" : 'where the incoming clip starts; boundary "end" cuts where the blend is over'})` : "";
    return { next, summary: edit.summary + (op.replace ? " (replacing the old scenes)" : "") + (named ? "" : ", named Scene 1, Scene 2, …") + where };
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
    return { next: applyEdit(doc, e), summary: `moved ${atLabel(a, fps)}–${atLabel(b, fps)} (${durLabel(b - a, fps)}) to ${atLabel(lands, fps)}${cutSaid}`, frame: lands, named: touched.map((c) => c.id), sized: cut.map((c) => c.id), shiftSaid: true };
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

  set_sequence(doc, op, ctx) {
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
    // cut-lite (0.4.1): the master loudness target, `doc.loudness` (null / absent: off)
    const cur = sequenceLoudness(doc);
    let loud: string | null = null;
    if (op.loudness_lufs === null) {
      if (op.true_peak_db !== undefined) throw new OpFail("true_peak_db goes with a loudness target: give loudness_lufs too, or leave true_peak_db out to turn mastering off.");
      if (doc.loudness !== undefined) {
        patch.loudness = undefined;
        loud = "turned the master loudness target off (the mix is exported as it is)";
      }
    } else if (op.loudness_lufs !== undefined || op.true_peak_db !== undefined) {
      if (op.loudness_lufs === undefined && !cur) throw new OpFail(`true_peak_db is the ceiling of a loudness target: give loudness_lufs too (e.g. {"op": "set_sequence", "loudness_lufs": -14, "true_peak_db": ${op.true_peak_db}}).`);
      const want = { lufs: op.loudness_lufs ?? cur!.lufs, true_peak_db: op.true_peak_db ?? cur?.true_peak_db ?? TRUE_PEAK_DEFAULT };
      if (!cur || cur.lufs !== want.lufs || cur.true_peak_db !== want.true_peak_db) {
        patch.loudness = want;
        loud = `set the master loudness to ${loudnessLabel({ loudness: want })} (every export masters its mix to it)`;
      }
    }
    if (!said.length && !loud) return { next: doc, summary: "left the sequence settings as they were" };
    const { next } = apply(doc, setDocProps(doc, patch), "Couldn't change the sequence settings.");
    // item 14: clips the new shape letterboxes (fit contain) that filled the frame before
    const boxed = next.clips.filter((c) => letterboxed(next, c, ctx.media) && !letterboxed(doc, c, ctx.media));
    const box = boxed.length ? ` (${plural(boxed.length, "clip")} ${boxed.length === 1 ? "is" : "are"} letterboxed now (fit contain): ${idList(boxed, ctx.media, 4)}; set_clip ${LETTERBOX_FIX})` : "";
    return { next, summary: joinPhrases([...(said.length ? [`set the sequence to ${said.join(", ")}${box}`] : []), ...(loud ? [loud] : [])]) };
  },
};

// ---------------------------------------------------------------- side effects

/**
 * What an op did to clips it did not name, with ids (item 6): "also trimmed “C” (c_c), split off
 * “A” (c_x) and shifted “D” (c_d)"; transitions retimed or dropped on clips it did not name.
 * `shiftSaid`: the summary already says later clips moved ("closed the gap"): shifts are not repeated.
 */
function sideEffects(before: CutDoc, after: CutDoc, own: Set<string>, media: ReadonlyMap<string, CutMedia>, shiftSaid = false): string {
  const removed: Clip[] = [];
  const trimmed: [Clip, Clip][] = [];
  const shifted: Clip[] = [];
  const retimed: Clip[] = [];
  const dropped: Clip[] = [];
  const after1 = new Map(after.clips.map((c) => [c.id, c] as const));
  const before1 = new Set(before.clips.map((c) => c.id));
  for (const a of before.clips) {
    if (own.has(a.id)) continue;
    const b = after1.get(a.id);
    if (!b) {
      removed.push(a);
      continue;
    }
    if (b.in !== a.in || b.out !== a.out || b.speed !== a.speed) trimmed.push([a, b]);
    else if (b.start !== a.start || b.track !== a.track) shifted.push(a);
    if (a.transition_in && !b.transition_in) dropped.push(a);
    else if (a.transition_in && b.transition_in && a.transition_in.frames !== b.transition_in.frames) retimed.push(b);
  }
  const created = after.clips.filter((c) => !before1.has(c.id) && !own.has(c.id));
  const parts: string[] = [];
  if (removed.length) parts.push(`removed ${idList(removed, media)}`);
  if (trimmed.length) {
    // POLISH 2: a length change of a clip the op did not name, said outright ("to 2 s (was 3 s)")
    const fps = after.fps;
    const shown = trimmed.slice(0, 6).map(([a, b]) => (clipDuration(a) !== clipDuration(b) ? `${idLabel(b, media)} to ${lengthWas(clipDuration(b), clipDuration(a), fps)}` : idLabel(b, media)));
    if (trimmed.length > 6) shown.push(`${trimmed.length - 6} more`);
    parts.push(`trimmed ${shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`}`);
  }
  if (created.length) parts.push(`split off ${idList(created, media)}`);
  if (shifted.length && !shiftSaid) parts.push(`shifted ${idList(shifted, media)}`);
  if (retimed.length) parts.push(`retimed the transition into ${idList(retimed, media)}`);
  if (dropped.length) parts.push(`dropped the transition into ${idList(dropped, media)}`);
  return parts.length ? ` (also ${joinPhrases(parts, 6)})` : "";
}

/**
 * POLISH 2: a clip the op names (or made) whose LENGTH changed without the op being about its length
 * (`sized`): " (note: “sunrise.mp4” (c_sun) is now 7.5 s (was 7 s))". Clips the op did not name are
 * in sideEffects' "also trimmed … to 2 s (was 3 s)".
 */
function lengthNotes(before: CutDoc, after: CutDoc, own: Set<string>, sized: Set<string>, media: ReadonlyMap<string, CutMedia>): string {
  const out: string[] = [];
  for (const id of own) {
    if (sized.has(id)) continue;
    const a = clipById(before, id);
    const b = clipById(after, id);
    if (!a || !b || clipDuration(a) === clipDuration(b)) continue;
    out.push(isNow(b, clipDuration(a), after.fps, media));
  }
  return out.length ? ` (note: ${out.join("; ")})` : "";
}

/**
 * POLISH 9: after the batch, overlays and titles (clips on picture tracks above the base video
 * track) that no op named and that now START over a different shot of the base track than before
 * the batch (a ripple, with or without sync lock, moved the shots or the overlay): "title “Hive
 * install” (c_lt) at 0:12 now starts over “staging-yard.mp4” (c_yard), not “layout-robot.mp4”
 * (c_robot); to keep it on that shot: {"op": "move", …}". Shots added or removed by the batch don't
 * count (placing a clip under a title is the point of that op). At most 3 notes, then "and N more".
 */
function shotNotes(start: CutDoc, final: CutDoc, named: Set<string>, media: ReadonlyMap<string, CutMedia>): string {
  const base = start.tracks.find((t) => t.kind === "video" && start.clips.some((c) => c.track === t.id));
  if (!base || !final.tracks.some((t) => t.id === base.id)) return "";
  const shotAt = (d: CutDoc, f: number) => {
    let best: Clip | null = null;
    for (const c of d.clips) if (c.track === base.id && c.start <= f && clipEnd(c) > f && (!best || c.start > best.start)) best = c;
    return best;
  };
  const baseAt = start.tracks.findIndex((t) => t.id === base.id);
  const above = new Set(start.tracks.filter((t, i) => i > baseAt && isVisualTrack(t)).map((t) => t.id));
  const notes: string[] = [];
  let more = 0;
  for (const o of start.clips) {
    if (!above.has(o.track) || named.has(o.id)) continue;
    const o2 = clipById(final, o.id);
    if (!o2) continue;
    const s1 = shotAt(start, o.start);
    const s2 = shotAt(final, o2.start);
    const s1now = s1 ? clipById(final, s1.id) : null;
    if (!s1 || !s2 || !s1now || s1.id === s2.id || !clipById(start, s2.id)) continue;
    if (notes.length >= 3) {
      more++;
      continue;
    }
    const off = Math.max(0, o.start - s1.start);
    const head = `${idLabel(o2, media)} at ${timeLabel(o2.start, final.fps)} now starts over ${idLabel(s2, media)}, not ${idLabel(s1, media)}`;
    // the same offset into its old shot when that shot is still long enough; else say why there is none
    if (off < clipDuration(s1now)) notes.push(`${head}; to keep it on that shot: {"op": "move", "clips": ["${o.id}"], "start": "clip:${s1.id}:start${off ? ` + ${off}f` : ""}"}`);
    else notes.push(`${head} (that shot is now ${durLabel(clipDuration(s1now), final.fps)}, shorter than where it started in it)`);
  }
  if (more) notes.push(`and ${more} more overlay${more === 1 ? "" : "s"}`);
  return notes.length ? ` (note: ${notes.join("; ")})` : "";
}

/**
 * After the batch: a track it made end earlier, while a clip on another track still runs past
 * that end (cli1/mcp1: the music bed keeps the cut long). One note per such clip, for the last op
 * that moved that track's end.
 */
function pastEndNotes(start: CutDoc, docs: readonly CutDoc[], media: ReadonlyMap<string, CutMedia>): { index: number; note: string }[] {
  const final = docs[docs.length - 1];
  if (!final) return [];
  const out: { index: number; note: string }[] = [];
  const end = (d: CutDoc, tid: string) => d.clips.reduce((m, c) => (c.track === tid ? Math.max(m, clipEnd(c)) : m), 0);
  // the picture's end before: the video track(s) that ended last
  const picture0 = Math.max(0, ...start.tracks.filter((t) => t.kind === "video").map((t) => end(start, t.id)));
  for (const t of final.tracks) {
    if (t.kind !== "video") continue;
    const e0 = end(start, t.id);
    const e1 = end(final, t.id);
    if (!(e1 < e0) || e1 === 0 || e0 !== picture0) continue;
    const last = trackClips(final, t.id).filter((c) => clipEnd(c) === e1).pop();
    // clips left behind: on the same track as before and not ending earlier than before (a music bed)
    const past = final.clips.filter((c) => c.track !== t.id && clipEnd(c) > e1 && start.clips.some((o) => o.id === c.id && o.track === c.track && clipEnd(c) >= clipEnd(o)));
    if (!past.length || !last) continue;
    let at = docs.length - 1;
    while (at > 0 && end(docs[at - 1], t.id) === e1) at--;
    for (const c of past) {
      const tn = final.tracks.find((x) => x.id === c.track)?.name ?? c.track;
      out.push({
        index: at,
        note: ` (note: ${tn} ${idLabel(c, media)} still runs to ${timeLabel(clipEnd(c), final.fps)}, past the new end of ${t.name} at ${timeLabel(e1, final.fps)}; to end it there: {"op": "trim", "clip": "${c.id}", "edge": "end", "to": "clip:${last.id}:end"})`,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- the batch

/**
 * Apply a batch of ops to `base` (pure). Atomic: the first failing op, or a result the model's
 * validator rejects, fails the whole batch with structured errors.
 */
export function applyBatch(base: CutDoc, rawOps: unknown, ctx: OpsContext): BatchResult {
  if (ctx.idSeed === undefined) return applyBatchRaw(base, rawOps, ctx);
  // the model's ids come from one generator: seed it for this (synchronous) batch only
  const prev = setIdRandom(seededStream(ctx.idSeed));
  try {
    return applyBatchRaw(base, rawOps, ctx);
  } finally {
    setIdRandom(prev);
  }
}

/** a deterministic stream of numbers in [0, 1) from a string (sha256 in counter mode) */
function seededStream(seed: string): () => number {
  let n = 0;
  let buf = Buffer.alloc(0);
  let at = 0;
  return () => {
    if (at + 4 > buf.length) {
      buf = createHash("sha256").update(`${seed}#${n++}`).digest();
      at = 0;
    }
    const v = buf.readUInt32BE(at) / 0x1_0000_0000;
    at += 4;
    return v;
  };
}

function applyBatchRaw(base: CutDoc, rawOps: unknown, ctx: OpsContext): BatchResult {
  const parsed = parseOps(rawOps);
  if (!parsed.ok) return parsed;
  const start = normalizeDoc(base);
  let doc = start;
  const results: OpResult[] = [];
  const docs: CutDoc[] = [];
  /** every clip an op of the batch named or made (their moves are the point, not a side effect) */
  const named = new Set<string>();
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
    for (const id of own) named.add(id);
    const effects = changed ? sideEffects(before, step.next, own, ctx.media, step.shiftSaid) + lengthNotes(before, step.next, own, new Set(step.sized ?? []), ctx.media) : "";
    doc = step.next;
    docs.push(doc);
    results.push({
      index: i,
      op: op.op,
      summary: step.summary + effects,
      clips: (step.clips ?? []).filter((id) => doc.clips.some((c) => c.id === id)),
      frame: step.frame ?? null,
      changed,
      changes: changed ? changeReport(before, doc, ctx.media).changes : [],
    });
  }
  for (const n of pastEndNotes(start, docs, ctx.media)) results[n.index].summary += n.note;
  const lastChanged = results.map((r) => r.changed).lastIndexOf(true);
  if (lastChanged >= 0) results[lastChanged].summary += shotNotes(start, doc, named, ctx.media);
  const v = validateDoc(doc);
  if (!v.ok) {
    return { ok: false, errors: [{ index: null, op: null, message: `The result would break the timeline rules: ${describeErrors(v, 4)}` }, ...v.errors.slice(0, 6).map((e) => ({ index: null, op: null, path: e.path, message: e.message }))] };
  }
  if (subFrameClips(doc) > subFrameClips(start)) return { ok: false, errors: [{ index: null, op: null, message: "The result would leave a clip shorter than one frame; trim less." }] };
  const changedAny = results.some((r) => r.changed);
  const clips = [...new Set(results.flatMap((r) => r.clips))];
  // POLISH 4: one changing op says what it did; a batch of several is told from its FINAL changes
  // (an op's own summary describes the timeline right after it, which later ops may have moved)
  const changedOps = results.filter((r) => r.changed);
  const summary = (changedOps.length > 1 ? finalSummary(start, doc, ctx.media) : "") || joinPhrases(changedOps.map((r) => r.summary)) || joinPhrases(results.map((r) => r.summary));
  return {
    ok: true,
    doc,
    results,
    summary,
    clips,
    frame: results.find((r) => r.frame !== null)?.frame ?? null,
    changed: changedAny,
  };
}

/**
 * POLISH 4: a batch in words from its final changes (start -> final), so the answer, the activity
 * feed and the auto version say where things ended up, not where an op left them before a later op
 * moved them: "added “sunrise.mp4” at 0:00 (7 s), “robot.mp4” at 0:06;15 (7 s) and 2 more on V1,
 * added 3 crossfades (0.5 s each), set “music.wav” (fade_out, volume) and added marker “Beat” at
 * 0:20". "" when nothing differs.
 */
export function finalSummary(start: CutDoc, final: CutDoc, media: ReadonlyMap<string, CutMedia>): string {
  const fps = final.fps;
  const all = changeReport(start, final, media).changes;
  if (!all.length) return "";
  const phrases: string[] = [];
  const list = (xs: string[], max = 3) => (xs.length > max ? [...xs.slice(0, max), `${xs.length - max} more`] : xs);
  const join = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
  const of = (kind: string, action?: string) => all.filter((c) => c.kind === kind && (!action || c.action === action));
  const clipAfter = (id: string) => clipById(final, id);
  const clipBefore = (id: string) => clipById(start, id);
  const label = (c: Clip) => clipLabel(c, media);

  if (of("sequence").length) phrases.push("changed the sequence settings");
  const tracks = (action: string) => of("track", action).map((c) => `“${c.name}”`);
  if (tracks("created").length) phrases.push(`added ${tracks("created").length === 1 ? "track" : "tracks"} ${join(list(tracks("created")))}`);
  if (tracks("removed").length) phrases.push(`removed ${tracks("removed").length === 1 ? "track" : "tracks"} ${join(list(tracks("removed")))}`);
  const tChanged = [...of("track", "moved"), ...of("track", "changed")].map((c) => `“${c.name}”`);
  if (tChanged.length) phrases.push(`changed ${tChanged.length === 1 ? "track" : "tracks"} ${join(list(tChanged))}`);

  // new clips, per track (in track order), each at its FINAL place and length
  const created = of("clip", "created").map((c) => clipAfter(c.id)!).filter(Boolean);
  for (const t of final.tracks) {
    const here = created.filter((c) => c.track === t.id).sort((a, b) => a.start - b.start);
    if (!here.length) continue;
    const extra = (c: Clip) => [c.fade_in ? `fade-in ${durLabel(c.fade_in, fps)}` : "", c.fade_out ? `fade-out ${durLabel(c.fade_out, fps)}` : ""].filter(Boolean).map((x) => `, ${x}`).join("");
    phrases.push(`added ${join(list(here.map((c) => `${label(c)} at ${atLabel(c.start, fps)} (${durLabel(clipDuration(c), fps)}${extra(c)})`), 4))} on ${t.name}`);
  }
  // transitions: added / removed / retimed, over every clip (new ones too)
  const added = new Map<string, number[]>();
  const into = new Map<string, Clip>();
  const removed: Clip[] = [];
  const retimed: Clip[] = [];
  for (const c of final.clips) {
    const b = clipBefore(c.id);
    if (c.transition_in && !b?.transition_in) {
      added.set(c.transition_in.kind, [...(added.get(c.transition_in.kind) ?? []), c.transition_in.frames]);
      into.set(c.transition_in.kind, c);
    }
    else if (c.transition_in && b?.transition_in && (b.transition_in.frames !== c.transition_in.frames || b.transition_in.kind !== c.transition_in.kind)) retimed.push(c);
  }
  for (const b of start.clips) if (b.transition_in && clipAfter(b.id) && !clipAfter(b.id)!.transition_in) removed.push(b);
  for (const [kind, fr] of added) {
    const noun = kind === "dip_black" ? ["dip to black", "dips to black"] : ["crossfade", "crossfades"];
    const lo = Math.min(...fr);
    const hi = Math.max(...fr);
    const len = lo === hi ? durLabel(lo, fps) : `${durLabel(lo, fps)} to ${durLabel(hi, fps)}`;
    phrases.push(fr.length === 1 ? `added a ${len} ${noun[0]} into ${label(into.get(kind)!)}` : `added ${fr.length} ${noun[1]} (${len}${lo === hi ? " each" : ""})`);
  }
  if (retimed.length) phrases.push(`changed the transition into ${join(list(retimed.map(label)))}`);
  if (removed.length) phrases.push(`removed the transition into ${join(list(removed.map(label)))}`);
  // clips removed, then the ones that were there before and changed (final place / length)
  const gone = of("clip", "removed").map((c) => clipBefore(c.id)!).filter(Boolean);
  if (gone.length) phrases.push(`removed ${join(list(gone.map(label)))}`);
  const kept = (action: string) => of("clip", action).map((c) => clipAfter(c.id)!).filter(Boolean);
  for (const action of ["trimmed", "extended"] as const) {
    const xs = kept(action);
    if (xs.length) phrases.push(`${action} ${join(list(xs.map((c) => `${label(c)} to ${durLabel(clipDuration(c), fps)}`)))}`);
  }
  const moved = kept("moved");
  if (moved.length) phrases.push(moved.length === 1 ? `moved ${label(moved[0])} to ${atLabel(moved[0].start, fps)}` : `moved ${join(list(moved.map(label)))}`);
  const sped = kept("retimed");
  if (sped.length) phrases.push(`changed the speed of ${join(list(sped.map((c) => `${label(c)} to ${c.speed}×`)))}`);
  // other fields (fades, volume, title text, placement, …) of clips that were there before (a new clip's are part of adding it)
  const fieldsOf = (c: { fields?: { field: string }[] }) => [...new Set((c.fields ?? []).map((f) => f.field.split(".")[0]).filter((f) => f !== "transition_in" && f !== "speed"))];
  const set = of("clip").filter((c) => c.action !== "created" && c.action !== "removed" && fieldsOf(c).length);
  if (set.length) phrases.push(set.length > 3 ? `changed ${set.length} clips (${join(list([...new Set(set.flatMap(fieldsOf))], 4))})` : `changed ${join(set.map((c) => `${label(clipAfter(c.id) ?? clipBefore(c.id)!)} (${fieldsOf(c).join(", ")})`))}`);
  // scenes, chapters, markers
  const story = (kind: "scene" | "chapter" | "marker", one: string, many: string) => {
    const add = of(kind, "created");
    if (add.length) phrases.push(add.length > 3 ? `added ${add.length} ${many}` : `added ${add.length === 1 ? one : many} ${join(add.map((c) => `“${c.name}”${kind === "marker" && c.after ? ` at ${atLabel(c.after.start, fps)}` : ""}`))}`);
    const rm = of(kind, "removed");
    if (rm.length) phrases.push(rm.length > 3 ? `removed ${rm.length} ${many}` : `removed ${rm.length === 1 ? one : many} ${join(rm.map((c) => `“${c.name}”`))}`);
    const ch = of(kind).filter((c) => c.action !== "created" && c.action !== "removed");
    if (ch.length) phrases.push(ch.length > 3 ? `changed ${ch.length} ${many}` : `changed ${ch.length === 1 ? one : many} ${join(ch.map((c) => `“${c.name}”`))}`);
  };
  story("scene", "scene", "scenes");
  story("chapter", "chapter", "chapters");
  story("marker", "marker", "markers");
  const MAX = 8;
  const shown = phrases.length > MAX ? [...phrases.slice(0, MAX - 1), `${phrases.length - (MAX - 1)} more changes (see changes)`] : phrases;
  return join(shown);
}

/** "Added title “Hello” at 0:00 for 2 s; added a 1 s dip to black between “A” and “B”" */
export function resultsText(results: OpResult[]): string {
  return results.map((r) => capitalize(r.summary)).join("; ");
}

export { OpFail };
