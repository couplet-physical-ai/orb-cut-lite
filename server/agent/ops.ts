/**
 * The edit operations the agent (and MCP `cut_edit`) may use: a small, typed, validated set of
 * operations mapped onto the shared model's edit builders (shared/model/edits.ts), the very
 * functions the human edit bay uses. Nothing here writes JSON by hand: every op builds an `Edit`
 * with the model, applies it, and describes precisely what happened.
 *
 * A batch is atomic: ops apply in order (each sees what the previous left), then the result is
 * validated with the model's validator; any failure returns structured errors and nothing is
 * written. `applyBatch` is pure; server/agent/edit.ts writes a successful batch in one
 * transaction on the live Y.Doc.
 *
 * Times are integer frames at the doc's fps or strings ("2s", "2.5s", "48f", "00:00:02:00").
 * References accept ids (`c_…`, `t_v1`, `s_…`) or exact names.
 */
import { z } from "zod";
import { clipById, normalizeDoc, sequenceDuration, trackClips } from "../../shared/model/doc";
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
  removeClips,
  removeMarkers,
  removeTrack,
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
  srcFrames,
  trimClip,
  ungroupChapter,
  type ClipInit,
  type MediaLookup,
} from "../../shared/model/edits";
import { applyEdit, type Edit } from "../../shared/model/ops";
import {
  clipDuration,
  clipEnd,
  isVisualTrack,
  SPEED_MAX,
  SPEED_MIN,
  type Chapter,
  type Clip,
  type CutDoc,
  type CutMedia,
  type Marker,
  type Scene,
  type TitleGenerator,
  type Track,
} from "../../shared/model/types";
import { describeErrors, subFrameClips, validateDoc } from "../../shared/model/validate";
import { AGENT_LIMITS } from "../../shared/protocol/agent";
import { atLabel, capitalize, clipLabel, durLabel, joinPhrases, listLabel, OpFail, pct, TIME_HELP, toFrames, truncate, type TimeInput } from "./format";

// ---------------------------------------------------------------- schema

const Time = z.union([z.number().int(), z.string().trim().min(1).max(40)]).describe(`A time: ${TIME_HELP}.`);
const SignedTime = z.union([z.number().int(), z.string().trim().min(1).max(41)]).describe(`A signed offset: ${TIME_HELP}, with "-" for earlier ("-0.5s", -12).`);
const Position = z
  .union([z.number().int(), z.string().trim().min(1).max(40)])
  .describe(`Where on the timeline: ${TIME_HELP}; or "append" (after the last clip on the target track), "end" (the end of the sequence) or "playhead" (the asker's playhead).`);
const Ref = (what: string) => z.string().trim().min(1).max(200).describe(`${what} id or exact name`);
const ClipRef = Ref("clip (c_…)");
const ClipRefs = z.array(ClipRef).min(1).max(200).describe("clip ids (c_…) or exact names");
const TrackRef = Ref("track (t_v1 … or V1, Titles, A1)");
const SceneRef = Ref("scene (s_…)");
const ChapterRef = Ref("chapter (ch_…)");
const MarkerRef = Ref("marker (k_…)");
const Color = z.string().trim().regex(/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/, "a hex color like #1E90FF");
const Name = z.string().trim().min(1).max(200);
const Fit = z.enum(["contain", "cover", "fill"]);
const NewId = z
  .string()
  .regex(/^c_[a-z0-9_]{1,40}$/, "c_ followed by 1-40 lowercase letters, digits or _")
  .describe("optional id for the new clip (c_…), so later ops in the same batch can refer to it");
const TitleStyle = z.strictObject({ color: Color.optional(), bg: Color.optional(), size: z.number().min(8).max(400).optional() }).describe("text color, background box color, size in px at the sequence height");
const Align = z.enum(["center", "lower_third", "top"]);

export const OP_SCHEMAS = {
  add_clip: z
    .strictObject({
      op: z.literal("add_clip"),
      media: Ref("media").optional().describe("media id (or exact name) from get_media; omit for a solid color clip"),
      solid: Color.optional().describe("add a solid color clip instead of media"),
      track: TrackRef.optional().describe("target track; default V1 for video/images, the first audio track for audio"),
      start: Position.optional().describe('timeline start; default "append"'),
      after: ClipRef.optional().describe("start exactly where this clip ends (instead of start)"),
      in: Time.optional().describe("source in point (time into the media); default 0"),
      out: Time.optional().describe("source out point (exclusive); default the media's end"),
      duration: Time.optional().describe("timeline length (instead of out); images and solids default to 5 s"),
      mode: z.enum(["overwrite", "insert"]).optional().describe("overwrite (default) replaces what is under the new clip; insert pushes later clips right"),
      fit: Fit.optional(),
      volume: z.number().min(0).max(4).optional().describe("1 = unchanged, 0.5 = half"),
      opacity: z.number().min(0).max(1).optional(),
      speed: z.number().min(SPEED_MIN).max(SPEED_MAX).optional(),
      name: Name.optional(),
      id: NewId.optional(),
    })
    .describe("Place a media item (or a solid color) on a track."),
  title: z
    .strictObject({
      op: z.literal("title"),
      text: z.string().trim().min(1).max(300),
      subtitle: z.string().trim().max(300).optional(),
      align: Align.optional().describe("center (default), lower_third or top"),
      style: TitleStyle.optional(),
      start: Position.optional().describe("default 0"),
      duration: Time.optional().describe("default 3 s"),
      end: Time.optional().describe("timeline end (exclusive), instead of duration"),
      track: TrackRef.optional().describe("default the first overlay (Titles) track"),
      name: Name.optional(),
      id: NewId.optional(),
    })
    .describe("Add a text title clip on an overlay track."),
  trim: z
    .strictObject({
      op: z.literal("trim"),
      clip: ClipRef,
      edge: z.enum(["start", "end"]).optional().describe("which edge to move to `to`"),
      to: Time.optional().describe("timeline frame for that edge"),
      duration: Time.optional().describe("new timeline length (moves the end edge)"),
      in: Time.optional().describe("new source in point (moves the start edge)"),
      out: Time.optional().describe("new source out point (moves the end edge)"),
      ripple: z.boolean().optional().describe("later clips follow the change (closing or opening the gap); default false"),
    })
    .describe("Shorten or lengthen a clip from either edge."),
  move: z
    .strictObject({
      op: z.literal("move"),
      clips: ClipRefs,
      start: Position.optional().describe("new start of the earliest moved clip"),
      by: SignedTime.optional().describe("relative move instead of start"),
      track: TrackRef.optional().describe("move to this track (same kind: visual or audio)"),
      magnetic: z.boolean().optional().describe("close the gap left behind and insert at the target (one source track only)"),
    })
    .describe("Move clips in time and/or to another track. Without magnetic, clips at the target are overwritten."),
  split: z
    .strictObject({
      op: z.literal("split"),
      at: Time,
      clips: ClipRefs.optional().describe("only these clips; default every clip under the frame"),
      tracks: z.array(TrackRef).min(1).max(50).optional().describe("only clips on these tracks"),
    })
    .describe("Blade: cut clips in two at a frame."),
  delete: z
    .strictObject({
      op: z.literal("delete"),
      clips: ClipRefs,
      ripple: z.boolean().optional().describe("close the gaps they leave (later clips move earlier); default false"),
    })
    .describe("Remove clips from the timeline (the media stays in the bin)."),
  delete_range: z
    .strictObject({
      op: z.literal("delete_range"),
      start: Time,
      end: Time,
      ripple: z.boolean().optional().describe("close the gap; default false"),
      tracks: z.array(TrackRef).min(1).max(50).optional().describe("only these tracks; default all unlocked tracks"),
    })
    .describe("Clear a time range on the timeline, cutting clips that cross it."),
  set_clip: z
    .strictObject({
      op: z.literal("set_clip"),
      clips: ClipRefs,
      speed: z.number().min(SPEED_MIN).max(SPEED_MAX).optional().describe("playback speed; the clip's length changes (later clips follow)"),
      volume: z.number().min(0).max(4).optional(),
      opacity: z.number().min(0).max(1).optional(),
      fit: Fit.optional(),
      fade_in: Time.optional(),
      fade_out: Time.optional(),
      name: Name.optional(),
      color: Color.nullable().optional().describe("label color on the timeline"),
      text: z.string().trim().min(1).max(300).optional().describe("title clips: new text"),
      subtitle: z.string().trim().max(300).optional().describe("title clips"),
      align: Align.optional().describe("title clips"),
      style: TitleStyle.optional().describe("title clips"),
    })
    .describe("Change clip properties."),
  transition: z
    .strictObject({
      op: z.literal("transition"),
      clip: ClipRef.optional().describe("the INCOMING clip (the later one) the transition leads into"),
      after: ClipRef.optional().describe("or: the OUTGOING clip; the transition goes into the next clip on its track"),
      kind: z.enum(["crossfade", "dip_black"]),
      duration: Time.optional().describe("default 1 s"),
    })
    .describe("Crossfade or dip to black between two touching clips on one track."),
  remove_transition: z.strictObject({ op: z.literal("remove_transition"), clip: ClipRef.describe("the incoming clip") }).describe("Remove the transition into a clip."),
  add_track: z.strictObject({ op: z.literal("add_track"), kind: z.enum(["video", "overlay", "audio"]), name: Name.optional() }).describe("Add a track."),
  set_track: z
    .strictObject({ op: z.literal("set_track"), track: TrackRef, name: Name.optional(), muted: z.boolean().optional(), hidden: z.boolean().optional(), locked: z.boolean().optional() })
    .describe("Rename, mute, hide or lock a track."),
  remove_track: z.strictObject({ op: z.literal("remove_track"), track: TrackRef }).describe("Remove an EMPTY track."),
  add_scene: z.strictObject({ op: z.literal("add_scene"), start: Time, end: Time, name: Name.optional(), color: Color.optional() }).describe("Mark a scene over [start, end)."),
  set_scene: z
    .strictObject({ op: z.literal("set_scene"), scene: SceneRef, name: Name.optional(), color: Color.optional(), notes: z.string().max(5000).optional(), start: Time.optional(), end: Time.optional() })
    .describe("Rename, recolor, annotate or re-range a scene."),
  delete_scenes: z.strictObject({ op: z.literal("delete_scenes"), scenes: z.array(SceneRef).min(1).max(200) }).describe("Delete scene markings (the clips stay)."),
  scenes_from_clips: z
    .strictObject({ op: z.literal("scenes_from_clips"), track: TrackRef.optional(), replace: z.boolean().optional().describe("replace all existing scenes and chapters") })
    .describe("One scene per clip of a track."),
  group_chapter: z.strictObject({ op: z.literal("group_chapter"), scenes: z.array(SceneRef).min(1).max(200), name: Name.optional(), color: Color.optional() }).describe("Group consecutive scenes into a chapter."),
  set_chapter: z.strictObject({ op: z.literal("set_chapter"), chapter: ChapterRef, name: Name.optional(), color: Color.optional(), notes: z.string().max(5000).optional() }).describe("Rename, recolor or annotate a chapter."),
  ungroup_chapter: z.strictObject({ op: z.literal("ungroup_chapter"), chapters: z.array(ChapterRef).min(1).max(100) }).describe("Remove chapters (their scenes stay)."),
  add_marker: z.strictObject({ op: z.literal("add_marker"), at: Time, name: Name.optional(), color: Color.optional() }).describe("Drop a marker at a frame."),
  set_marker: z.strictObject({ op: z.literal("set_marker"), marker: MarkerRef, at: Time.optional(), name: Name.optional(), color: Color.nullable().optional() }).describe("Move or rename a marker."),
  delete_markers: z.strictObject({ op: z.literal("delete_markers"), markers: z.array(MarkerRef).min(1).max(200) }).describe("Delete markers."),
  set_sequence: z
    .strictObject({
      op: z.literal("set_sequence"),
      fps: z.number().int().min(1).max(240).optional().describe("only while the cut has no clips"),
      width: z.number().int().min(16).max(8192).optional().describe("only while the cut has no clips"),
      height: z.number().int().min(16).max(8192).optional().describe("only while the cut has no clips"),
      background: Color.optional(),
    })
    .describe("Sequence settings: background any time; fps and size only while the cut has no clips."),
} as const;

export type OpName = keyof typeof OP_SCHEMAS;
export const OP_NAMES = Object.keys(OP_SCHEMAS) as OpName[];

const OP_LIST = Object.values(OP_SCHEMAS) as unknown as [z.ZodObject, z.ZodObject, ...z.ZodObject[]];
export const EditOpSchema = z.discriminatedUnion("op", OP_LIST as never) as unknown as z.ZodType<EditOp>;
export const EditOpsSchema = z.array(EditOpSchema).min(1).max(AGENT_LIMITS.maxOpsPerEdit);

export type EditOp = { [K in OpName]: z.infer<(typeof OP_SCHEMAS)[K]> }[OpName];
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
  /** the asker's playhead, when they are in the cut */
  playhead?: number | null;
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
  path?: string;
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

/** validate raw ops (zod): structured errors with the op index and the field path */
export function parseOps(raw: unknown): { ok: true; ops: EditOp[] } | { ok: false; errors: OpError[] } {
  if (!Array.isArray(raw)) return { ok: false, errors: [{ index: null, op: null, message: "ops must be a list of operations." }] };
  if (raw.length === 0) return { ok: false, errors: [{ index: null, op: null, message: "ops is empty." }] };
  if (raw.length > AGENT_LIMITS.maxOpsPerEdit) return { ok: false, errors: [{ index: null, op: null, message: `At most ${AGENT_LIMITS.maxOpsPerEdit} ops per batch.` }] };
  const errors: OpError[] = [];
  const ops: EditOp[] = [];
  raw.forEach((o, i) => {
    const name = o && typeof o === "object" ? (o as { op?: unknown }).op : undefined;
    const schema = typeof name === "string" ? OP_SCHEMAS[name as OpName] : undefined;
    if (!schema) {
      errors.push({ index: i, op: typeof name === "string" ? name : null, message: `Unknown op ${JSON.stringify(name)}; one of: ${OP_NAMES.join(", ")}.` });
      return;
    }
    const r = schema.safeParse(o);
    if (!r.success) {
      for (const issue of r.error.issues.slice(0, 4)) {
        const path = issue.path.map(String).join(".");
        errors.push({ index: i, op: name as string, path: path || undefined, message: `${path ? `${path}: ` : ""}${issue.message}` });
      }
      return;
    }
    ops.push(r.data as EditOp);
  });
  return errors.length ? { ok: false, errors } : { ok: true, ops };
}

/** one line per error for the model / an MCP caller */
export function formatErrors(errors: OpError[]): string {
  return errors.map((e) => `${e.index !== null ? `op ${e.index}${e.op ? ` (${e.op})` : ""}: ` : ""}${e.message}`).join("\n");
}

// ---------------------------------------------------------------- lookups

const norm = (s: string) => s.trim().toLowerCase();

function byRef<T extends { id: string; name?: string }>(list: readonly T[], ref: string, what: string, hint: string): T {
  const exact = list.find((x) => x.id === ref);
  if (exact) return exact;
  const named = list.filter((x) => typeof x.name === "string" && norm(x.name) === norm(ref));
  if (named.length === 1) return named[0];
  if (named.length > 1) throw new OpFail(`${what} "${ref}" is ambiguous (${named.length} have that name: ${named.map((x) => x.id).join(", ")}); use the id.`);
  throw new OpFail(`No ${what} "${ref}" in the cut (${hint}).`);
}

const findClip = (doc: CutDoc, ref: string): Clip => byRef(doc.clips, ref, "clip", "get_timeline lists the clip ids");
const findTrack = (doc: CutDoc, ref: string): Track => byRef(doc.tracks, ref, "track", `tracks: ${doc.tracks.map((t) => `${t.id} ${t.name}`).join(", ")}`);
const findScene = (doc: CutDoc, ref: string): Scene => byRef(doc.scenes, ref, "scene", "get_timeline lists the scenes");
const findChapter = (doc: CutDoc, ref: string): Chapter => byRef(doc.chapters, ref, "chapter", "get_timeline lists the chapters");
const findMarker = (doc: CutDoc, ref: string): Marker => byRef(doc.markers, ref, "marker", "get_timeline lists the markers");

function findMedia(ctx: OpsContext, ref: string): CutMedia | undefined {
  const m = ctx.media.get(ref);
  if (m) return m;
  const named = [...ctx.media.values()].filter((x) => norm(x.name) === norm(ref));
  if (named.length > 1) throw new OpFail(`Media "${ref}" is ambiguous (${named.length} items have that name); use the id.`);
  return named[0];
}

function unlocked(doc: CutDoc, c: Clip): void {
  const t = doc.tracks.find((x) => x.id === c.track);
  if (t?.locked) throw new OpFail(`${clipLabel(c)} is on locked track ${t.name}; unlock it first (set_track locked: false).`);
}

function trackUnlocked(t: Track): void {
  if (t.locked) throw new OpFail(`Track ${t.name} is locked; unlock it first (set_track locked: false).`);
}

const mediaLookup =
  (ctx: OpsContext): MediaLookup =>
  (id: string) =>
    ctx.media.get(id);

function trackEnd(doc: CutDoc, trackId: string): number {
  let end = 0;
  for (const c of doc.clips) if (c.track === trackId) end = Math.max(end, clipEnd(c));
  return end;
}

/** a timeline position: a time, or "append" / "end" / "playhead" */
function position(doc: CutDoc, v: TimeInput, trackId: string | null, ctx: OpsContext, what: string): number {
  if (typeof v === "string") {
    const s = norm(v);
    if (s === "append") return trackId ? trackEnd(doc, trackId) : sequenceDuration(doc);
    if (s === "end") return sequenceDuration(doc);
    if (s === "playhead") {
      if (typeof ctx.playhead !== "number") throw new OpFail(`${what}: "playhead" is unknown (the asker is not in the cut right now); give a time.`);
      return Math.max(0, Math.round(ctx.playhead));
    }
  }
  return toFrames(v, doc.fps, what);
}

function newClipId(doc: CutDoc, id: string | undefined): string | undefined {
  if (id && doc.clips.some((c) => c.id === id)) throw new OpFail(`A clip with id ${id} already exists.`);
  return id;
}

function apply(doc: CutDoc, edit: Edit | null, fail: string): { next: CutDoc; edit: Edit } {
  if (!edit) throw new OpFail(fail);
  return { next: applyEdit(doc, edit), edit };
}

// ---------------------------------------------------------------- the ops

interface Step {
  next: CutDoc;
  summary: string;
  clips?: string[];
  frame?: number | null;
  /** the summary already says later clips moved ("closed the gap") */
  shiftSaid?: boolean;
}

type Handler<K extends OpName> = (doc: CutDoc, op: OpOf<K>, ctx: OpsContext) => Step;

const HANDLERS: { [K in OpName]: Handler<K> } = {
  add_clip(doc, op, ctx) {
    const fps = doc.fps;
    if (!op.media === !op.solid) throw new OpFail("add_clip needs exactly one of media (a media id) or solid (a color).");
    let m: CutMedia | undefined;
    if (op.media) {
      m = findMedia(ctx, op.media);
      if (!m && ctx.mediaKnown) throw new OpFail(`No media "${op.media}" in this cut (get_media lists the media ids).`);
      if (m?.status === "failed") throw new OpFail(`Media ${m.name} failed to process; it can't be used.`);
    }
    const kind = op.solid ? "solid" : (m?.kind ?? "video");
    let track: Track;
    if (op.track) track = findTrack(doc, op.track);
    else {
      const t = kind === "audio" ? doc.tracks.find((x) => x.kind === "audio" && !x.locked) : doc.tracks.find((x) => x.kind === "video" && !x.locked) ?? doc.tracks.find((x) => isVisualTrack(x) && !x.locked);
      if (!t) throw new OpFail(`There is no unlocked ${kind === "audio" ? "audio" : "video"} track; add one first (add_track).`);
      track = t;
    }
    trackUnlocked(track);
    if (kind === "audio" && isVisualTrack(track)) throw new OpFail(`${m?.name ?? "This media"} is audio: put it on an audio track (${doc.tracks.filter((t) => t.kind === "audio").map((t) => t.name).join(", ") || "add one"}).`);
    if ((kind === "image" || kind === "solid") && track.kind === "audio") throw new OpFail(`Track ${track.name} is an audio track; ${kind === "solid" ? "solid colors" : "images"} go on a video or overlay track.`);
    const speed = op.speed ?? 1;
    const inF = op.in !== undefined ? toFrames(op.in, fps, "in") : 0;
    const mediaId = m?.id ?? op.media ?? null;
    const limit = mediaId ? sourceLimit(doc, { media: mediaId }, mediaLookup(ctx)) : null;
    if (limit !== null && inF >= limit) throw new OpFail(`in (${atLabel(inF, fps)}) is at or past the end of ${m?.name ?? "the media"} (${durLabel(limit, fps)} long).`);
    let out: number;
    let note = "";
    if (op.out !== undefined && op.duration !== undefined) throw new OpFail("Give out or duration, not both.");
    if (op.out !== undefined) out = toFrames(op.out, fps, "out");
    else if (op.duration !== undefined) {
      const d = toFrames(op.duration, fps, "duration");
      if (d < 1) throw new OpFail("duration must be at least 1 frame.");
      out = inF + srcFrames(d, speed);
    } else if (limit !== null) out = limit;
    else if (kind === "image" || kind === "solid") out = inF + srcFrames(5 * Math.round(fps), speed);
    else throw new OpFail(`The length of ${m?.name ?? op.media} is not known yet; give out or duration.`);
    if (limit !== null && out > limit) {
      note = ` (the media is only ${durLabel(limit - inF, fps)} long from that in point)`;
      out = limit;
    }
    if (out <= inF) throw new OpFail(`out (${out}) must be after in (${inF}).`);
    const start = op.after ? clipEnd(findClip(doc, op.after)) : position(doc, op.start ?? "append", track.id, ctx, "start");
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
    const { next, edit } = apply(doc, addClips(doc, [init], { mode, media: mediaLookup(ctx) }), `Couldn't add the clip on ${track.name}.`);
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
    if (op.track) track = findTrack(cur, op.track);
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
    const start = position(cur, op.start ?? 0, track.id, ctx, "start");
    if (op.end !== undefined && op.duration !== undefined) throw new OpFail("Give duration or end, not both.");
    const dur = op.end !== undefined ? toFrames(op.end, fps, "end") - start : op.duration !== undefined ? toFrames(op.duration, fps, "duration") : 3 * Math.round(fps);
    if (dur < 1) throw new OpFail(`The title must last at least 1 frame (end must be after start ${atLabel(start, fps)}).`);
    const gen: TitleGenerator = { kind: "title", text: op.text, ...(op.subtitle ? { subtitle: op.subtitle } : {}), align: op.align ?? "center", ...(op.style ? { style: op.style } : {}) };
    const id = newClipId(cur, op.id);
    const init: ClipInit = { ...(id ? { id } : {}), track: track.id, start, in: 0, out: dur, media: null, generator: gen, ...(op.name ? { name: op.name } : {}) };
    const { next, edit } = apply(cur, addClips(cur, [init], { mode: "overwrite", media: mediaLookup(ctx) }), `Couldn't add the title on ${track.name}.`);
    const nid = edit.select?.clips?.[0] ?? id ?? "";
    const where = track.name === "Titles" || added ? "" : ` on ${track.name}`;
    return { next, summary: `added title “${truncate(op.text, 60)}” at ${atLabel(start, fps)} for ${durLabel(dur, fps)}${where}${added}`, clips: [nid], frame: start };
  },

  trim(doc, op, ctx) {
    const fps = doc.fps;
    const c0 = findClip(doc, op.clip);
    unlocked(doc, c0);
    const opts = { ripple: !!op.ripple, media: mediaLookup(ctx) };
    let cur = doc;
    let asked = false;
    let wantEnd: number | null = null;
    const step = (edge: "start" | "end", frame: number) => {
      asked = true;
      if (edge === "end") wantEnd = frame;
      const e = trimClip(cur, c0.id, edge, frame, opts);
      if (e) cur = applyEdit(cur, e);
    };
    if (op.edge !== undefined || op.to !== undefined) {
      if (op.edge === undefined || op.to === undefined) throw new OpFail("trim with an edge needs both edge and to.");
      step(op.edge, toFrames(op.to, fps, "to"));
    }
    if (op.duration !== undefined) {
      const d = toFrames(op.duration, fps, "duration");
      if (d < 1) throw new OpFail("duration must be at least 1 frame.");
      step("end", clipById(cur, c0.id)!.start + d);
    }
    if (op.in !== undefined) {
      const c = clipById(cur, c0.id)!;
      step("start", c.start + Math.round((toFrames(op.in, fps, "in") - c.in) / (c.speed || 1)));
    }
    if (op.out !== undefined) {
      const c = clipById(cur, c0.id)!;
      step("end", c.start + Math.round((toFrames(op.out, fps, "out") - c.in) / (c.speed || 1)));
    }
    if (!asked) throw new OpFail("trim needs edge + to, duration, in or out.");
    const a = c0;
    const b = clipById(cur, c0.id);
    if (!b) throw new OpFail(`Trimming ${clipLabel(c0, ctx.media)} would remove it; use delete instead.`);
    if (cur === doc) return { next: doc, summary: `left ${clipLabel(a, ctx.media)} as it was (already there, or held by its neighbours or the media's length)`, clips: [a.id], frame: a.start };
    const label = clipLabel(b, ctx.media);
    const headMoved = b.start !== a.start || b.in !== a.in;
    const tailMoved = clipEnd(b) !== clipEnd(a) || b.out !== a.out;
    let summary: string;
    if (headMoved && !tailMoved) summary = `trimmed the head of ${label} (now ${atLabel(b.start, fps)}–${atLabel(clipEnd(b), fps)}, ${durLabel(clipDuration(b), fps)})`;
    else if (!headMoved) summary = `trimmed ${label} to ${durLabel(clipDuration(b), fps)} (ends at ${atLabel(clipEnd(b), fps)})`;
    else summary = `trimmed ${label} to ${atLabel(b.start, fps)}–${atLabel(clipEnd(b), fps)} (${durLabel(clipDuration(b), fps)})`;
    if (wantEnd !== null && !op.ripple && clipEnd(b) !== wantEnd) summary += ` (asked for ${atLabel(wantEnd, fps)}; held by the next clip or the media's length)`;
    return { next: cur, summary, clips: [b.id], frame: tailMoved ? clipEnd(b) : b.start };
  },

  move(doc, op, ctx) {
    const fps = doc.fps;
    const list = [...new Set(op.clips.map((r) => findClip(doc, r)))];
    for (const c of list) unlocked(doc, c);
    if (op.start !== undefined && op.by !== undefined) throw new OpFail("Give start or by, not both.");
    const first = [...list].sort((x, y) => x.start - y.start)[0];
    let shift = 0;
    let target: Track | null = null;
    if (op.track) {
      target = findTrack(doc, op.track);
      trackUnlocked(target);
      const src = doc.tracks.find((t) => t.id === first.track)!;
      if (isVisualTrack(src) !== isVisualTrack(target)) throw new OpFail(`Can't move ${clipLabel(first, ctx.media)} from ${src.kind} track ${src.name} to ${target.kind} track ${target.name}.`);
      const cls = doc.tracks.filter((t) => isVisualTrack(t) === isVisualTrack(src));
      shift = cls.findIndex((t) => t.id === target!.id) - cls.findIndex((t) => t.id === src.id);
    }
    let delta = 0;
    if (op.start !== undefined) delta = position(doc, op.start, target?.id ?? first.track, ctx, "start") - first.start;
    else if (op.by !== undefined) delta = toFrames(op.by, fps, "by", { signed: true });
    if (!delta && !shift) return { next: doc, summary: `left ${listLabel(list.map((c) => clipLabel(c, ctx.media)))} where ${list.length === 1 ? "it was" : "they were"}`, clips: list.map((c) => c.id), frame: first.start };
    const { next } = apply(doc, moveClips(doc, list.map((c) => c.id), delta, shift, { magnetic: !!op.magnetic, media: mediaLookup(ctx) }), "Couldn't move: the target track is locked.");
    const moved = list.map((c) => clipById(next, c.id)!).filter(Boolean);
    const f = [...moved].sort((x, y) => x.start - y.start)[0];
    const trackName = next.tracks.find((t) => t.id === f.track)?.name ?? f.track;
    const onTrack = f.track !== first.track ? ` on ${trackName}` : "";
    const summary =
      moved.length === 1
        ? `moved ${clipLabel(f, ctx.media)} to ${atLabel(f.start, fps)}${onTrack}`
        : `moved ${listLabel(moved.map((c) => clipLabel(c, ctx.media)))} ${f.start - first.start >= 0 ? "later" : "earlier"} by ${durLabel(Math.abs(f.start - first.start), fps)}${onTrack}`;
    return { next, summary, clips: moved.map((c) => c.id), frame: f.start };
  },

  split(doc, op, ctx) {
    const fps = doc.fps;
    const at = toFrames(op.at, fps, "at");
    const ids = op.clips?.map((r) => findClip(doc, r).id);
    const trackIds = op.tracks?.map((r) => findTrack(doc, r).id);
    const e = splitClips(doc, at, { ids, trackIds });
    if (!e) throw new OpFail(`Nothing to split at ${atLabel(at, fps)}: no unlocked clip runs across that frame${ids ? " among the given clips" : ""} (frames inside a transition can't be split).`);
    const next = applyEdit(doc, e);
    const created = e.select?.clips ?? [];
    const kept = doc.clips.filter((c) => (!ids || ids.includes(c.id)) && c.start < at && at < clipEnd(c) && clipById(next, c.id) && clipEnd(clipById(next, c.id)!) !== clipEnd(c));
    const labels = kept.map((c) => clipLabel(c, ctx.media));
    return { next, summary: `split ${listLabel(labels.length ? labels : [`${created.length} clips`])} at ${atLabel(at, fps)}`, clips: [...kept.map((c) => c.id), ...created], frame: at };
  },

  delete(doc, op, ctx) {
    const list = [...new Set(op.clips.map((r) => findClip(doc, r)))];
    for (const c of list) unlocked(doc, c);
    const e = op.ripple ? rippleDelete(doc, list.map((c) => c.id), { media: mediaLookup(ctx) }) : removeClips(doc, list.map((c) => c.id));
    const { next } = apply(doc, e, "Nothing to delete.");
    const labels = listLabel(list.map((c) => clipLabel(c, ctx.media)));
    return { next, summary: op.ripple ? `deleted ${labels} and closed the gap` : `deleted ${labels}`, clips: [], frame: Math.min(...list.map((c) => c.start)), shiftSaid: !!op.ripple };
  },

  delete_range(doc, op) {
    const fps = doc.fps;
    const a = toFrames(op.start, fps, "start");
    const b = toFrames(op.end, fps, "end");
    if (b <= a) throw new OpFail(`end (${atLabel(b, fps)}) must be after start (${atLabel(a, fps)}).`);
    const tracks = op.tracks?.map((r) => findTrack(doc, r));
    for (const t of tracks ?? []) trackUnlocked(t);
    const e = deleteRange(doc, a, b, { ripple: !!op.ripple, trackIds: tracks?.map((t) => t.id) });
    if (!e) return { next: doc, summary: `found nothing to remove between ${atLabel(a, fps)} and ${atLabel(b, fps)}`, frame: a };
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
    const list = [...new Set(op.clips.map((r) => findClip(doc, r)))];
    for (const c of list) unlocked(doc, c);
    const ids = list.map((c) => c.id);
    const steps: ((d: CutDoc) => Edit | null)[] = [];
    const said: string[] = [];
    if (op.speed !== undefined) {
      steps.push((d) => setSpeed(d, ids, op.speed!, { ripple: true, media: mediaLookup(ctx) }));
      said.push(`speed ${op.speed}×`);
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
      patch.fade_in = toFrames(op.fade_in, fps, "fade_in");
      said.push(`fade-in ${durLabel(patch.fade_in, fps)}`);
    }
    if (op.fade_out !== undefined) {
      patch.fade_out = toFrames(op.fade_out, fps, "fade_out");
      said.push(`fade-out ${durLabel(patch.fade_out, fps)}`);
    }
    if (op.name !== undefined) {
      patch.name = op.name;
      said.push(`name “${op.name}”`);
    }
    if (op.color !== undefined) {
      patch.color = op.color;
      said.push(op.color ? `color ${op.color}` : "no color");
    }
    if (Object.keys(patch).length) steps.push((d) => setClips(d, ids, patch, "Change clip"));
    const titleKeys = (["text", "subtitle", "align", "style"] as const).filter((k) => op[k] !== undefined);
    if (titleKeys.length) {
      for (const c of list) {
        const g = c.generator as TitleGenerator | null;
        if (c.media !== null || g?.kind !== "title") throw new OpFail(`${clipLabel(c, ctx.media)} is not a title clip; text, subtitle, align and style only apply to titles.`);
      }
      for (const c of list) {
        steps.push((d) => {
          const cur = clipById(d, c.id)!;
          const g = cur.generator as TitleGenerator;
          const gen: TitleGenerator = { ...g, ...(op.text !== undefined ? { text: op.text } : {}), ...(op.subtitle !== undefined ? { subtitle: op.subtitle } : {}), ...(op.align !== undefined ? { align: op.align } : {}), ...(op.style !== undefined ? { style: { ...(g.style ?? {}), ...op.style } } : {}) };
          return setClips(d, [c.id], { generator: gen }, "Edit title");
        });
      }
      if (op.text !== undefined) said.push(`text “${truncate(op.text, 40)}”`);
      if (op.subtitle !== undefined) said.push(`subtitle “${truncate(op.subtitle, 40)}”`);
      if (op.align !== undefined) said.push(`align ${op.align}`);
      if (op.style !== undefined) said.push("title style");
    }
    if (!steps.length) throw new OpFail("set_clip needs at least one property to change.");
    const e = chain(doc, "clip.set", "Change clip", "changed a clip", steps);
    const labels = listLabel(list.map((c) => clipLabel(c, ctx.media)));
    if (!e) return { next: doc, summary: `left ${labels} as ${list.length === 1 ? "it was" : "they were"} (already ${said.join(", ")})`, clips: ids, frame: list[0].start };
    return { next: applyEdit(doc, e), summary: `set ${labels} to ${said.join(", ")}`, clips: ids, frame: list[0].start, shiftSaid: op.speed !== undefined };
  },

  transition(doc, op, ctx) {
    const fps = doc.fps;
    let inc: Clip;
    if (op.clip && op.after) throw new OpFail("Give clip (the incoming clip) or after (the outgoing clip), not both.");
    if (op.clip) inc = findClip(doc, op.clip);
    else if (op.after) {
      const out = findClip(doc, op.after);
      const list = trackClips(doc, out.track);
      const nx = list[list.findIndex((c) => c.id === out.id) + 1];
      if (!nx) throw new OpFail(`${clipLabel(out, ctx.media)} is the last clip on its track: nothing to transition into.`);
      inc = nx;
    } else throw new OpFail("transition needs clip (the incoming clip) or after (the outgoing clip).");
    unlocked(doc, inc);
    const list = trackClips(doc, inc.track);
    const prev = list[list.findIndex((c) => c.id === inc.id) - 1];
    const trackName = doc.tracks.find((t) => t.id === inc.track)?.name ?? inc.track;
    if (!prev) throw new OpFail(`${clipLabel(inc, ctx.media)} is the first clip on ${trackName}: there is nothing to transition from.`);
    if (clipEnd(prev) < inc.start)
      throw new OpFail(
        `There is a ${durLabel(inc.start - clipEnd(prev), fps)} gap between ${clipLabel(prev, ctx.media)} and ${clipLabel(inc, ctx.media)} on ${trackName}; a transition needs the clips to touch (move ${clipLabel(inc, ctx.media)} to ${atLabel(clipEnd(prev), fps)} first, e.g. move with start ${clipEnd(prev)}).`,
      );
    const want = op.duration !== undefined ? toFrames(op.duration, fps, "duration") : Math.round(fps);
    if (want < 1) throw new OpFail("duration must be at least 1 frame.");
    const e = setTransition(doc, inc.id, { kind: op.kind, frames: want }, { media: mediaLookup(ctx) });
    if (!e) throw new OpFail(`Couldn't add a transition between ${clipLabel(prev, ctx.media)} and ${clipLabel(inc, ctx.media)}: the clips are too short for one.`);
    const next = applyEdit(doc, e);
    const got = clipById(next, inc.id)?.transition_in?.frames ?? want;
    const noun = op.kind === "dip_black" ? "dip to black" : "crossfade";
    const note = got < want ? ` (the clips only allow ${durLabel(got, fps)})` : "";
    return { next, summary: `added a ${durLabel(got, fps)} ${noun} between ${clipLabel(prev, ctx.media)} and ${clipLabel(inc, ctx.media)}${note}`, clips: [prev.id, inc.id], frame: clipById(next, inc.id)?.start ?? inc.start };
  },

  remove_transition(doc, op, ctx) {
    const c = findClip(doc, op.clip);
    unlocked(doc, c);
    if (!c.transition_in) return { next: doc, summary: `found no transition into ${clipLabel(c, ctx.media)}`, clips: [c.id], frame: c.start };
    const { next } = apply(doc, setTransition(doc, c.id, null), "Couldn't remove the transition.");
    return { next, summary: `removed the transition into ${clipLabel(c, ctx.media)}`, clips: [c.id], frame: c.start };
  },

  add_track(doc, op) {
    const { next, edit } = apply(doc, addTrack(doc, op.kind, op.name ? { name: op.name } : {}), "Couldn't add the track.");
    void edit;
    const t = next.tracks.find((x) => !doc.tracks.some((o) => o.id === x.id))!;
    return { next, summary: `added ${op.kind} track ${t.name}` };
  },

  set_track(doc, op) {
    const t = findTrack(doc, op.track);
    const patch: Partial<Pick<Track, "name" | "muted" | "hidden" | "locked">> = {};
    const said: string[] = [];
    if (op.name !== undefined && op.name !== t.name) {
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

  remove_track(doc, op) {
    const t = findTrack(doc, op.track);
    const n = doc.clips.filter((c) => c.track === t.id).length;
    if (n) throw new OpFail(`Track ${t.name} still has ${n} clip${n === 1 ? "" : "s"}; delete or move them first.`);
    trackUnlocked(t);
    const { next } = apply(doc, removeTrack(doc, t.id), `Couldn't remove track ${t.name}.`);
    return { next, summary: `removed the empty track ${t.name}` };
  },

  add_scene(doc, op) {
    const fps = doc.fps;
    const a = toFrames(op.start, fps, "start");
    const b = toFrames(op.end, fps, "end");
    if (b <= a) throw new OpFail(`end (${atLabel(b, fps)}) must be after start (${atLabel(a, fps)}).`);
    const { next, edit } = apply(doc, createScene(doc, a, b, { ...(op.name ? { name: op.name } : {}), ...(op.color ? { color: op.color } : {}) }), "Couldn't create the scene.");
    const s = next.scenes.find((x) => x.id === edit.select?.scenes?.[0]);
    return { next, summary: `marked scene “${s?.name ?? op.name ?? "Scene"}” over ${atLabel(a, fps)}–${atLabel(b, fps)}`, frame: a };
  },

  set_scene(doc, op) {
    const fps = doc.fps;
    const s = findScene(doc, op.scene);
    const steps: ((d: CutDoc) => Edit | null)[] = [];
    const said: string[] = [];
    const patch: Partial<Pick<Scene, "name" | "color" | "notes">> = {};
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
    if (op.start !== undefined || op.end !== undefined) {
      const a = op.start !== undefined ? toFrames(op.start, fps, "start") : s.start;
      const b = op.end !== undefined ? toFrames(op.end, fps, "end") : s.end;
      if (b <= a) throw new OpFail("A scene's end must be after its start.");
      steps.push((d) => setSceneRange(d, s.id, a, b));
      said.push(`set scene “${op.name ?? s.name}” to ${atLabel(a, fps)}–${atLabel(b, fps)}`);
    }
    if (!steps.length) throw new OpFail("set_scene needs something to change.");
    const e = chain(doc, "scene.set", "Edit scene", "edited a scene", steps);
    if (!e) return { next: doc, summary: `left scene “${s.name}” as it was`, frame: s.start };
    const next = applyEdit(doc, e);
    const ns = next.scenes.find((x) => x.id === s.id);
    if (ns && (op.start !== undefined || op.end !== undefined) && (ns.start !== (op.start !== undefined ? toFrames(op.start, fps, "start") : s.start) || ns.end !== (op.end !== undefined ? toFrames(op.end, fps, "end") : s.end)))
      said.push(`(held by its neighbours at ${atLabel(ns.start, fps)}–${atLabel(ns.end, fps)})`);
    return { next, summary: joinPhrases(said), frame: ns?.start ?? s.start };
  },

  delete_scenes(doc, op) {
    const list = [...new Set(op.scenes.map((r) => findScene(doc, r)))];
    const { next } = apply(doc, deleteScenes(doc, list.map((s) => s.id)), "Nothing to delete.");
    return { next, summary: `deleted ${list.length === 1 ? `scene “${list[0].name}”` : `${list.length} scenes`} (the clips stay)`, frame: list[0].start };
  },

  scenes_from_clips(doc, op) {
    const track = op.track ? findTrack(doc, op.track) : undefined;
    const { next, edit } = apply(doc, autoScenes(doc, { trackId: track?.id, replace: !!op.replace }), "No new scenes: the track has no clips, or scenes already cover them (use replace: true).");
    return { next, summary: edit.summary + (op.replace ? " (replacing the old scenes)" : "") };
  },

  group_chapter(doc, op) {
    const list = op.scenes.map((r) => findScene(doc, r));
    const { next, edit } = apply(doc, groupChapter(doc, list.map((s) => s.id), { ...(op.name ? { name: op.name } : {}), ...(op.color ? { color: op.color } : {}) }), "Couldn't group those scenes.");
    return { next, summary: edit.summary, frame: Math.min(...list.map((s) => s.start)) };
  },

  set_chapter(doc, op) {
    const ch = findChapter(doc, op.chapter);
    const patch: Partial<Pick<Chapter, "name" | "color" | "notes">> = {};
    if (op.name !== undefined) patch.name = op.name;
    if (op.color !== undefined) patch.color = op.color;
    if (op.notes !== undefined) patch.notes = op.notes;
    if (!Object.keys(patch).length) throw new OpFail("set_chapter needs something to change.");
    const e = setChapter(doc, ch.id, patch);
    if (!e) return { next: doc, summary: `left chapter “${ch.name}” as it was` };
    return { next: applyEdit(doc, e), summary: e.summary };
  },

  ungroup_chapter(doc, op) {
    const list = [...new Set(op.chapters.map((r) => findChapter(doc, r)))];
    const { next, edit } = apply(doc, ungroupChapter(doc, list.map((c) => c.id)), "Nothing to ungroup.");
    return { next, summary: `${edit.summary} (the scenes stay)` };
  },

  add_marker(doc, op) {
    const fps = doc.fps;
    const f = toFrames(op.at, fps, "at");
    const { next, edit } = apply(doc, addMarker(doc, f, { ...(op.name ? { name: op.name } : {}), ...(op.color ? { color: op.color } : {}) }), "Couldn't add the marker.");
    void edit;
    const m = next.markers.find((x) => !doc.markers.some((o) => o.id === x.id));
    return { next, summary: `added marker “${m?.name ?? op.name ?? "Marker"}” at ${atLabel(f, fps)}`, frame: f };
  },

  set_marker(doc, op) {
    const fps = doc.fps;
    const m = findMarker(doc, op.marker);
    const patch: Partial<Pick<Marker, "frame" | "name" | "color">> = {};
    if (op.at !== undefined) patch.frame = toFrames(op.at, fps, "at");
    if (op.name !== undefined) patch.name = op.name;
    if (op.color !== undefined) patch.color = op.color;
    if (!Object.keys(patch).length) throw new OpFail("set_marker needs something to change.");
    const e = setMarker(doc, m.id, patch);
    if (!e) return { next: doc, summary: `left marker “${m.name}” as it was`, frame: m.frame };
    const parts: string[] = [];
    if (patch.frame !== undefined) parts.push(`moved marker “${m.name}” to ${atLabel(patch.frame, fps)}`);
    if (patch.name !== undefined) parts.push(`renamed marker “${m.name}” to “${patch.name}”`);
    if (patch.color !== undefined) parts.push(`recolored marker “${patch.name ?? m.name}”`);
    return { next: applyEdit(doc, e), summary: joinPhrases(parts), frame: patch.frame ?? m.frame };
  },

  delete_markers(doc, op) {
    const list = [...new Set(op.markers.map((r) => findMarker(doc, r)))];
    const { next } = apply(doc, removeMarkers(doc, list.map((m) => m.id)), "Nothing to delete.");
    return { next, summary: `deleted ${list.length === 1 ? `marker “${list[0].name}”` : `${list.length} markers`}` };
  },

  set_sequence(doc, op) {
    const patch: Record<string, unknown> = {};
    const said: string[] = [];
    if (op.fps !== undefined || op.width !== undefined || op.height !== undefined) {
      if (doc.clips.length) throw new OpFail("fps and size can only change while the cut has no clips (every edit is in frames at the sequence fps).");
      if (op.fps !== undefined && op.fps !== doc.fps) {
        patch.fps = op.fps;
        said.push(`${op.fps} fps`);
      }
      if (op.width !== undefined || op.height !== undefined) {
        const w = op.width ?? doc.width;
        const h = op.height ?? doc.height;
        if (w % 2 || h % 2) throw new OpFail("Width and height must be even (video encoders need it).");
        if (w !== doc.width) patch.width = w;
        if (h !== doc.height) patch.height = h;
        if (w !== doc.width || h !== doc.height) said.push(`${w}×${h}`);
      }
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
      if (err instanceof OpFail) return { ok: false, errors: [{ index: i, op: op.op, message: err.message }] };
      return { ok: false, errors: [{ index: i, op: op.op, message: `Unexpected error: ${(err as Error).message}` }] };
    }
    const own = new Set([...(step.clips ?? []), ...namedClips(op)]);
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

/** clip refs an op names explicitly (their changes are the op itself, not side effects) */
function namedClips(op: EditOp): string[] {
  const o = op as Record<string, unknown>;
  const out: string[] = [];
  for (const k of ["clip", "after"]) if (typeof o[k] === "string") out.push(o[k] as string);
  if (Array.isArray(o.clips)) out.push(...(o.clips as string[]));
  return out;
}

/** "Added title “Hello” at 0:00 for 2 s; added a 1 s dip to black between “A” and “B”" */
export function resultsText(results: OpResult[]): string {
  return results.map((r) => capitalize(r.summary)).join("; ");
}

export { OpFail };
