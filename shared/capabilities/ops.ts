/**
 * The timeline edit vocabulary of `cut_edit` (MCP), `ocl edit` (CLI) and the in-app agent
 * (server/agent/ops.ts imports and re-exports these schemas): ONE set of ops for all three.
 *
 * - Every op is `core`: server/agent/ops.ts implements all 31 on the model's edit builders
 *   (shared/model/edits.ts), with the shared time grammar (time.ts) and refs (resolve.ts).
 * - A later field that is not implemented yet goes in `pending` and says "(PENDING)" in its
 *   description; a later op starts as `new` (tests/capabilities/parity.test.ts keeps this honest).
 *
 * A batch is atomic: ops apply in order (each sees the previous one's result), the result is
 * validated with the model's rules, any failure writes nothing.
 */
import { z } from "zod";
import { GAIN_DB_MAX, LOUDNESS_LUFS_MAX, LOUDNESS_LUFS_MIN, TRUE_PEAK_MAX, TRUE_PEAK_MIN, VOLUME_MAX } from "../model/loudness";
import { POSITION_PRESETS, TRANSFORM_SCALE_MAX, TRANSFORM_SCALE_MIN } from "../model/transform";
import { SPEED_MAX, SPEED_MIN } from "../model/types";
import { AGENT_LIMITS } from "../protocol/agent";
import { ChapterRef, ClipRef, ClipRefs, MarkerRef, SceneRef, TrackRef } from "./refs";
import { Position, SignedTime, Time } from "./time";

// ---------------------------------------------------------------- pieces

export const Color = z
  .string()
  .trim()
  .regex(/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/, "a hex color like #1E90FF (or #RRGGBBAA with alpha)")
  .describe("a hex color: #RRGGBB, or #RRGGBBAA with alpha");
const Name = z.string().trim().min(1).max(200);
const Notes = z.string().max(5000);
const Fit = z.enum(["contain", "cover", "fill"]).describe('framing: "cover" fills the frame (crops; the editor\'s "Fill"), "contain" fits inside (bars; "Fit"), "fill" stretches ("Stretch")');
const Align = z.enum(["center", "lower_third", "top"]).describe("where the title sits (default center; lower_third has a box)");
const Speed = z.number().min(SPEED_MIN).max(SPEED_MAX);
const Volume = z.number().min(0).max(VOLUME_MAX).describe("linear gain: 1 = unchanged, 0.5 = −6 dB, 0 = silent, up to 16 (+24 dB)");
const GainDb = z.number().min(-120).max(GAIN_DB_MAX).describe("the volume in dB instead (0 = unchanged, -6 = half, up to +24)");
const TargetLufs = z.number().min(-70).max(0).describe("volume to reach this loudness, LUFS (e.g. -16; uses audio_levels)");
/** D1: where a visual layer sits (shared/model/transform.ts) */
const Transform = z
  .strictObject({
    x: z.number().min(0).max(1).optional().describe("centre, fraction of the width (0 left, 1 right; default 0.5)"),
    y: z.number().min(0).max(1).optional().describe("centre, fraction of the height (0 top, 1 bottom; default 0.5)"),
    scale: z.number().min(TRANSFORM_SCALE_MIN).max(TRANSFORM_SCALE_MAX).optional().describe("size, times the fitted size (default 1)"),
  })
  .nullable()
  .describe("centre x/y (0..1) + scale; null = full frame again");
const Placement = z.enum(POSITION_PRESETS).describe("corner, edge or centre for the layer (with margin, scale)");
const Margin = z.number().min(0).max(0.5).describe("with position: edge gap, fraction of the short side (default 0.04)");
const Scale = z.number().min(TRANSFORM_SCALE_MIN).max(TRANSFORM_SCALE_MAX).describe("layer size, times its fitted size (0.15 = a corner logo)");
const Opacity = z.number().min(0).max(1).describe("0 invisible, 1 opaque");
const NewId = z
  .string()
  .regex(/^c_[a-z0-9_]{1,40}$/, "c_ followed by 1-40 lowercase letters, digits or _")
  .describe("optional id for the new clip (c_…), so later ops in the same batch can refer to it");
const TitleStyle = z
  .strictObject({
    color: Color.optional().describe("text color (#RRGGBB)"),
    bg: Color.nullable().optional().describe("background box color; null removes it"),
    size: z.number().min(8).max(400).optional().describe("text size in px at 1080 lines (default 64; the editor's Title preset uses 72, Caption 48)"),
  })
  .describe("title style: text color, background box, size");
const TrackKind = z.enum(["video", "overlay", "audio"]);

/** the editor's title presets (media bin > Titles), for the `title` op's `preset` */
export const TITLE_PRESETS = {
  title: { align: "center", size: 72 },
  lower_third: { align: "lower_third" },
  caption: { align: "top", size: 48 },
} as const;
/** the editor's "Backing" toggle on a title (GeneratorInspector) */
export const TITLE_BACKING = "rgba(0,0,0,0.55)";

// ---------------------------------------------------------------- the ops

export const OP_SCHEMAS = {
  // ------------------------------------------------------------ clips
  add_clip: z
    .strictObject({
      op: z.literal("add_clip"),
      media: z.string().trim().min(1).max(300).optional().describe("the media to place: id, or exact file name (with or without extension); omit for a solid color clip"),
      solid: Color.optional().describe("add a full-frame solid color clip instead of media"),
      track: TrackRef.optional().describe("target track; default the first unlocked video track (audio: the first unlocked audio track)"),
      start: Position.optional().describe('timeline start ("at" works too); default "append" (after the last clip on the target track)'),
      after: ClipRef.optional().describe("start exactly where this clip ends (instead of start)"),
      in: Time.optional().describe("source in point (time into the media); default 0"),
      out: Time.optional().describe("source out point (exclusive); default the media's end"),
      duration: Time.optional().describe("timeline length (instead of out); images and solids default to 5 s"),
      end: Position.optional().describe('timeline end (exclusive) instead of duration, e.g. "end", "clip:Intro:end"'),
      mode: z.enum(["overwrite", "insert"]).optional().describe("overwrite (default) replaces what is under the new clip; insert pushes later clips right (the editor's Insert vs Overwrite)"),
      fit: Fit.optional().describe('framing; default "contain" (letterbox), "cover" fills'),
      volume: Volume.optional(),
      gain_db: GainDb.optional(),
      target_lufs: TargetLufs.optional(),
      opacity: Opacity.optional(),
      transform: Transform.optional(),
      position: Placement.optional(),
      margin: Margin.optional(),
      scale: Scale.optional(),
      speed: Speed.optional().describe("playback speed, 1 = normal (0.25-4)"),
      name: Name.optional().describe("the clip's name on the timeline"),
      id: NewId.optional(),
    })
    .describe('Place media (or a solid color) on a track. Length: ONE of out, duration, end (or ones that agree). position + scale place it (a corner logo: position "top_right", scale 0.15).'),
  title: z
    .strictObject({
      op: z.literal("title"),
      text: z.string().trim().min(1).max(300).describe("the title text"),
      subtitle: z.string().trim().max(300).optional().describe("a second, smaller line"),
      preset: z.enum(["title", "lower_third", "caption"]).optional().describe("the editor's presets (title: center, 72; lower_third: name + role, boxed; caption: top, 48, no box); explicit align/style win"),
      align: Align.optional(),
      style: TitleStyle.optional(),
      backing: z.boolean().optional().describe("the editor's Backing toggle: a translucent dark box behind the text"),
      start: Position.optional().describe('where the title starts ("at" works too; default 0)'),
      duration: Time.optional().describe("how long it shows (default 3 s); or end"),
      end: Position.optional().describe("timeline end (exclusive), instead of duration"),
      track: TrackRef.optional().describe("the overlay track to put it on (default the first overlay track, Titles; one is added when there is none)"),
      placement: z.enum(["stack", "overwrite"]).optional().describe("stack (default): if the track is busy then, a free overlay track; overwrite: replace"),
      transform: Transform.optional(),
      position: Placement.optional(),
      margin: Margin.optional(),
      scale: Scale.optional(),
      name: Name.optional().describe("the clip's name on the timeline"),
      id: NewId.optional(),
    })
    .describe("Add a title clip on an overlay track; position/scale place the text block anywhere. Never replaces another title unless placement is overwrite."),
  trim: z
    .strictObject({
      op: z.literal("trim"),
      clip: ClipRef,
      edge: z.enum(["start", "end"]).optional().describe("which edge to move (with `to` or `by`)"),
      to: Position.optional().describe('timeline frame for that edge ("playhead" is the editor\'s trim to playhead)'),
      by: SignedTime.optional().describe('move that edge by this much: "+12f" later, "-0.5s" earlier'),
      duration: Time.optional().describe("new timeline length (moves the end edge)"),
      in: Time.optional().describe("new source in point (moves the start edge)"),
      out: Time.optional().describe("new source out point (moves the end edge)"),
      ripple: z.boolean().optional().describe("later clips follow the change (closing or opening the gap); default false"),
    })
    .describe("Shorten or lengthen a clip from either edge (ripple trim with ripple: true)."),
  move: z
    .strictObject({
      op: z.literal("move"),
      clips: ClipRefs,
      start: Position.optional().describe('new start of the earliest moved clip ("at" works too)'),
      by: SignedTime.optional().describe('relative move instead of start: "+1f" / "-1f" is the editor\'s nudge'),
      track: TrackRef.optional().describe("move to this track (same kind: visual or audio)"),
      track_shift: z.number().int().min(-20).max(20).optional().describe("move by this many tracks of the same kind instead of track: +1 = the track above on screen, -1 = below (the editor's Move to the track above/below)"),
      magnetic: z.boolean().optional().describe("close the gap left behind and insert at the target (one source track only)"),
    })
    .describe("Move clips in time and/or to another track (also nudge). Without magnetic, clips at the target are overwritten."),
  split: z
    .strictObject({
      op: z.literal("split"),
      at: Position.describe("the frame to cut at"),
      clips: ClipRefs.optional().describe("only these clips; default every unlocked clip under the frame on every track (the editor's Split all tracks)"),
      tracks: z.array(TrackRef).min(1).max(50).optional().describe("only clips on these tracks"),
    })
    .describe("Blade: cut clips in two at a frame."),
  delete: z
    .strictObject({
      op: z.literal("delete"),
      clips: ClipRefs,
      ripple: z.boolean().optional().describe("true: ripple delete (later clips move earlier, closing the gap); false (default): lift (leave a gap)"),
    })
    .describe("Remove clips from the timeline (the media stays in the bin): ripple delete or lift."),
  delete_range: z
    .strictObject({
      op: z.literal("delete_range"),
      start: Position,
      end: Position,
      ripple: z.boolean().optional().describe("close the gap; default false"),
      tracks: z.array(TrackRef).min(1).max(50).optional().describe("only these tracks; default all unlocked tracks"),
    })
    .describe("Clear a time range on the timeline, cutting clips that cross it (the editor's delete with in/out marks)."),
  set_clip: z
    .strictObject({
      op: z.literal("set_clip"),
      clips: ClipRefs,
      speed: Speed.optional().describe("playback speed; the clip's length changes (0.25-4; later clips follow unless ripple: false)"),
      ripple: z.boolean().optional().describe("with speed: later clips follow the length change (default true)"),
      media: z.string().trim().min(1).max(300).optional().describe("swap the media (id or name), keeping place, in point, speed, fades"),
      volume: Volume.optional(),
      gain_db: GainDb.optional(),
      target_lufs: TargetLufs.optional(),
      opacity: Opacity.optional(),
      fit: Fit.optional(),
      transform: Transform.optional(),
      position: Placement.optional(),
      margin: Margin.optional(),
      scale: Scale.optional().describe("layer size, times its fitted size; alone it keeps the clip's centre"),
      fade_in: Time.optional().describe("fade from black/silence over this long at the start (0 removes it)"),
      fade_out: Time.optional().describe("fade out over this long at the end (0 removes it)"),
      name: Name.optional().describe("rename the clip"),
      color: Color.nullable().optional().describe("label color on the timeline; null clears it"),
      solid: Color.optional().describe("solid color clips: the fill color"),
      text: z.string().trim().min(1).max(300).optional().describe("title clips: new text"),
      subtitle: z.string().trim().max(300).optional().describe("title clips: second line (\"\" removes it)"),
      align: Align.optional().describe("title clips: where the title sits (center, lower_third, top)"),
      style: TitleStyle.optional().describe("title clips: merged into the current style"),
      backing: z.boolean().optional().describe("title clips: the Backing toggle"),
    })
    .describe("Change clip properties (media, speed, sound, opacity, fit, placement, fades, name, color, title text/style)."),
  duplicate: z
    .strictObject({
      op: z.literal("duplicate"),
      clips: ClipRefs,
      at: Position.optional().describe("where the copies start (the earliest copy); default right after the last of the clips ends (the editor's Duplicate, ⌘D); a time = copy + paste there"),
      track: TrackRef.optional().describe("put the copies on this track, keeping their relative tracks (the clips' track kind must match); default their own tracks"),
      ids: z.array(NewId).max(200).optional().describe("ids for the copies, in the order of clips"),
    })
    .describe("Copy clips to another time and/or track (copy + paste, duplicate, ⌥-drag). Overwrites what is there, like paste."),
  roll: z
    .strictObject({
      op: z.literal("roll"),
      clip: ClipRef.describe("the clip AFTER the edit point; the clip before it on the same track must touch it"),
      to: Position.optional().describe("new frame of the edit point"),
      by: SignedTime.optional().describe("move the edit point by this much instead"),
    })
    .describe("Roll an edit: move the cut between two touching clips, one gets longer and the other shorter, the total stays (the Trim tool on a cut)."),
  transition: z
    .strictObject({
      op: z.literal("transition"),
      clip: ClipRef.optional().describe("the INCOMING clip (the later one) the transition leads into"),
      after: ClipRef.optional().describe("or: the OUTGOING clip; the transition goes into the next clip on its track"),
      kind: z.enum(["crossfade", "dip_black"]).describe("dissolve, or fade through black"),
      duration: Time.optional().describe("how long the blend lasts (default 1 s; the editor's shortcut uses 0.5 s)"),
      mode: z
        .enum(["overlap", "extend"])
        .optional()
        .describe("overlap: later clips move earlier (lengths kept); extend: handles only, nothing moves"),
    })
    .describe(
      "Add or change a crossfade or dip to black between two touching clips on one track. No mode = the editor's rule, which may LENGTHEN clips: the incoming clip's head handle first, then the outgoing clip's tail handle, then the incoming and later clips on its track move earlier. overlap: lengths kept, the incoming and later clips move earlier (sync_lock: everything). extend: nothing moves, half from each clip's handle (fails, saying what each has, when short).",
    ),
  remove_transition: z
    .strictObject({
      op: z.literal("remove_transition"),
      clip: ClipRef.describe("the incoming clip"),
      mode: z.enum(["overlap", "extend"]).optional().describe("default: as it was made; overlap: slide clips back; extend: give handles back"),
    })
    .describe("Remove the transition into a clip, undoing how it was made."),

  // ------------------------------------------------------------ tracks
  add_track: z.strictObject({ op: z.literal("add_track"), kind: TrackKind.describe("overlay: for titles"), name: Name.optional().describe("the track's name (default the next free one: V2, Titles 2, A2, …)") }).describe("Add a track."),
  set_track: z
    .strictObject({
      op: z.literal("set_track"),
      track: TrackRef,
      name: Name.optional().describe("a new name"),
      muted: z.boolean().optional().describe("mute its audio"),
      hidden: z.boolean().optional().describe("hide its picture"),
      locked: z.boolean().optional().describe("lock it (no edits touch it)"),
    })
    .describe("Rename, mute, hide or lock a track."),
  remove_track: z
    .strictObject({
      op: z.literal("remove_track"),
      track: TrackRef,
      with_clips: z.boolean().optional().describe("also delete its clips (the editor's delete track); default false: refuse while it has clips"),
    })
    .describe("Remove a track (an empty one, or with its clips when with_clips)."),
  move_track: z
    .strictObject({
      op: z.literal("move_track"),
      track: TrackRef,
      to: z.number().int().min(1).optional().describe("new position, 1-based in cut_get order (1 = the bottom of the picture stack)"),
      above: TrackRef.optional().describe("or: just above this track"),
      below: TrackRef.optional().describe("or: just below this track"),
    })
    .describe("Reorder tracks (stacking order of pictures; give exactly one of to, above, below)."),

  // ------------------------------------------------------------ story
  add_scene: z
    .strictObject({ op: z.literal("add_scene"), start: Position, end: Position, name: Name.optional().describe("its name (default Scene N)"), color: Color.optional() })
    .describe("Mark a scene over [start, end) (the editor's New scene from in/out)."),
  split_scene: z
    .strictObject({
      op: z.literal("split_scene"),
      at: Position.describe("the frame where the new scene starts"),
      add_if_none: z.boolean().optional().describe("when no scene covers `at`, add one over that gap (default true, like the editor's S key)"),
    })
    .describe("Split the scene under a frame in two (or add a scene there)."),
  set_scene: z
    .strictObject({
      op: z.literal("set_scene"),
      scene: SceneRef,
      name: Name.optional().describe("a new name"),
      color: Color.optional(),
      notes: Notes.optional().describe("notes shown in the Story panel (free text)"),
      start: Position.optional(),
      end: Position.optional(),
      roll: z.boolean().optional().describe("with start/end: a neighbour scene sharing that boundary moves with it (the editor's edge drag); default false: stop at the neighbour"),
    })
    .describe("Rename, recolor, annotate or re-range a scene."),
  delete_scenes: z.strictObject({ op: z.literal("delete_scenes"), scenes: z.array(SceneRef).min(1).max(200).describe('which scenes (refs: id, name, "#2", "@0:12")') }).describe("Delete scene markings (the clips stay)."),
  scenes_from_clips: z
    .strictObject({
      op: z.literal("scenes_from_clips"),
      track: TrackRef.optional().describe("whose clips become scenes (default the first video track, V1)"),
      replace: z.boolean().optional().describe("replace all existing scenes and chapters"),
      name_from_clips: z.boolean().optional().describe("name each scene after its clip (default true, like the editor)"),
      boundary: z.enum(["start", "middle", "end"]).optional().describe("cut in a transition: start = incoming clip's start, the default; middle; end = outgoing clip's end"),
    })
    .describe("One scene per clip of a track (the editor's Make scenes from the V1 cuts). Boundaries sit on clip starts (see boundary); sync-locked ripples keep them there."),
  reorder_scene: z
    .strictObject({
      op: z.literal("reorder_scene"),
      scene: SceneRef,
      before: SceneRef.optional().describe("put it (its content: clips on every unlocked track, markers) before this scene; omit to move it after the last scene"),
    })
    .describe("Move a scene, with everything in it, to another place in the story (the Story panel's drag)."),
  group_chapter: z
    .strictObject({ op: z.literal("group_chapter"), scenes: z.array(SceneRef).min(1).max(200).describe("the first and last (or all) scenes; every scene between joins"), name: Name.optional().describe("its name (default Chapter N)"), color: Color.optional() })
    .describe("Group consecutive scenes into a chapter."),
  set_chapter: z
    .strictObject({ op: z.literal("set_chapter"), chapter: ChapterRef, name: Name.optional().describe("a new name"), color: Color.optional(), notes: Notes.optional().describe("notes shown in the Story panel (free text)") })
    .describe("Rename, recolor or annotate a chapter."),
  ungroup_chapter: z.strictObject({ op: z.literal("ungroup_chapter"), chapters: z.array(ChapterRef).min(1).max(100).describe("the chapters") }).describe("Remove chapters (their scenes stay)."),
  reorder_chapter: z
    .strictObject({
      op: z.literal("reorder_chapter"),
      chapter: ChapterRef,
      before: ChapterRef.optional().describe("put it (with its scenes and their content) before this chapter; omit to move it to the end"),
    })
    .describe("Move a chapter, with everything in it, to another place (the Story panel's drag)."),
  move_range: z
    .strictObject({
      op: z.literal("move_range"),
      start: Position,
      end: Position,
      to: Position.describe("where it goes, as a frame of the timeline now: the section lands just before what is at `to` (outside (start, end))"),
    })
    .describe("Move a section of the timeline (clips on every unlocked track, scenes, markers) to another place; what lies between closes up behind it."),

  // ------------------------------------------------------------ markers
  add_marker: z.strictObject({ op: z.literal("add_marker"), at: Position, name: Name.optional().describe("its name (default Marker N)"), color: Color.optional() }).describe("Drop a marker at a frame."),
  set_marker: z
    .strictObject({ op: z.literal("set_marker"), marker: MarkerRef, at: Position.optional().describe("move it (nudge: the next frame)"), name: Name.optional().describe("a new name"), color: Color.nullable().optional().describe("null clears it") })
    .describe("Move, rename or recolor a marker."),
  delete_markers: z.strictObject({ op: z.literal("delete_markers"), markers: z.array(MarkerRef).min(1).max(200).describe('which markers (refs: id, name, "#2", "@0:12")') }).describe("Delete markers."),

  // ------------------------------------------------------------ sequence
  set_sequence: z
    .strictObject({
      op: z.literal("set_sequence"),
      fps: z.number().int().min(1).max(240).optional().describe("frame rate"),
      width: z.number().int().min(16).max(8192).optional().describe("frame width (even); the editor's formats: 1920×1080 (16:9), 1080×1920 (9:16), 1080×1080 (1:1)"),
      height: z.number().int().min(16).max(8192).optional().describe("frame height (even)"),
      background: Color.optional().describe("the color behind everything"),
      loudness_lufs: z
        .number()
        .min(LOUDNESS_LUFS_MIN)
        .max(LOUDNESS_LUFS_MAX)
        .nullable()
        .optional()
        .describe("LUFS of exports; null: off"),
      true_peak_db: z
        .number()
        .min(TRUE_PEAK_MIN)
        .max(TRUE_PEAK_MAX)
        .optional()
        .describe("dBTP ceiling, default -1"),
    })
    .describe("Sequence settings: size, background, loudness any time; fps only while the cut has no clips."),
} as const;

export type OpName = keyof typeof OP_SCHEMAS;
export const OP_NAMES = Object.keys(OP_SCHEMAS) as OpName[];
export type EditOp = { [K in OpName]: z.infer<(typeof OP_SCHEMAS)[K]> }[OpName];

const OP_LIST = Object.values(OP_SCHEMAS) as unknown as [z.ZodObject, z.ZodObject, ...z.ZodObject[]];
export const EditOpSchema = z.discriminatedUnion("op", OP_LIST as never).describe("one edit operation; `op` says which") as unknown as z.ZodType<EditOp>;
export const EditOpsSchema = z.array(EditOpSchema).min(1).max(AGENT_LIMITS.maxOpsPerEdit).describe(`the operations, applied in order, all or nothing (1-${AGENT_LIMITS.maxOpsPerEdit})`);

// ---------------------------------------------------------------- status and CLI sugar

export interface OpInfo {
  /** core: server/agent/ops.ts implements it; new: declared, not implemented yet */
  status: "core" | "new";
  /** fields (or "field=value" behaviours) of a core op that are not implemented yet (none today) */
  pending?: string[];
  /** a behaviour change made to an op for parity with the editor */
  change?: string;
  /** the editor actions it covers (web/cut/bay builtin ids, inspector fields, gestures) */
  editor: string[];
  /** `ocl edit <cut> <kebab-name> POSITIONALS… --flags`: which fields are positional */
  positionals: { field: string; label: string; variadic?: boolean; optional?: boolean }[];
  /** extra CLI flag names: { at: "start" } lets `--at 2s` fill `start` */
  flagAliases?: Record<string, string>;
}

export const OP_INFO: Record<OpName, OpInfo> = {
  add_clip: { status: "core", editor: ["edit.insert", "edit.overwrite", "edit.append", "bin drag to timeline", "generator: solid"], positionals: [{ field: "media", label: "MEDIA", optional: true }], flagAliases: { at: "start" } },
  title: { status: "core", editor: ["bin: Titles presets", "generator inspector: text, subtitle, layout, size, color, backing", "clip inspector: Position (preset pad, X, Y, Scale, Reset)"], positionals: [{ field: "text", label: "TEXT" }], flagAliases: { at: "start" } },
  trim: { status: "core", editor: ["clip.trimStart", "clip.trimEnd", "edge drag (select tool)", "ripple trim (trim tool)"], positionals: [{ field: "clip", label: "CLIP" }] },
  move: { status: "core", editor: ["clip drag", "clip.nudge", "clip.nudgeLeft", "clip.nudgeRight", "clip.trackUp", "clip.trackDown", "edit.cut + edit.paste"], positionals: [{ field: "clips", label: "CLIP", variadic: true }], flagAliases: { at: "start" } },
  split: { status: "core", editor: ["clip.split", "clip.splitAll", "blade tool"], positionals: [{ field: "at", label: "TIME" }, { field: "clips", label: "CLIP", variadic: true, optional: true }] },
  delete: { status: "core", editor: ["edit.delete", "edit.rippleDelete", "edit.lift", "edit.cut"], positionals: [{ field: "clips", label: "CLIP", variadic: true }] },
  delete_range: { status: "core", editor: ["edit.delete with in/out marks"], positionals: [{ field: "start", label: "START" }, { field: "end", label: "END" }] },
  set_clip: {
    status: "core",
    editor: ["clip inspector: name, speed, opacity, framing, volume, fades", "clip inspector: Position (preset pad, X, Y, Scale, Reset)", "fade handles", "clip.rename", "clip.setName", "generator inspector: solid color, title fields"],
    positionals: [{ field: "clips", label: "CLIP", variadic: true }],
  },
  duplicate: { status: "core", editor: ["edit.duplicate", "edit.copy + edit.paste", "⌥-drag duplicate"], positionals: [{ field: "clips", label: "CLIP", variadic: true }] },
  roll: { status: "core", editor: ["roll edit (trim tool on a cut)"], positionals: [{ field: "clip", label: "CLIP" }] },
  transition: { status: "core", editor: ["clip.crossfade", "clip.dipBlack", "clip inspector: transition kind and length"], positionals: [{ field: "clip", label: "CLIP", optional: true }] },
  remove_transition: { status: "core", editor: ["clip.removeTransition"], positionals: [{ field: "clip", label: "CLIP" }] },
  add_track: { status: "core", editor: ["track.addVideo", "track.addOverlay", "track.addAudio"], positionals: [{ field: "kind", label: "KIND" }] },
  set_track: { status: "core", editor: ["track header: rename, mute, hide, lock"], positionals: [{ field: "track", label: "TRACK" }] },
  remove_track: { status: "core", editor: ["track header: delete track"], positionals: [{ field: "track", label: "TRACK" }] },
  move_track: { status: "core", editor: ["(model only: moveTrack; the web has no track drag yet)"], positionals: [{ field: "track", label: "TRACK" }] },
  add_scene: { status: "core", editor: ["scene.new"], positionals: [{ field: "start", label: "START" }, { field: "end", label: "END" }] },
  split_scene: { status: "core", editor: ["scene.atPlayhead"], positionals: [{ field: "at", label: "TIME" }] },
  set_scene: { status: "core", editor: ["scene inspector: name, start, end, color, notes", "scene.setName", "scene edge drag"], positionals: [{ field: "scene", label: "SCENE" }] },
  delete_scenes: { status: "core", editor: ["scene inspector: remove scene", "edit.delete on scenes"], positionals: [{ field: "scenes", label: "SCENE", variadic: true }] },
  scenes_from_clips: { status: "core", editor: ["scene.auto"], positionals: [] },
  reorder_scene: { status: "core", editor: ["story panel: drag a scene"], positionals: [{ field: "scene", label: "SCENE" }] },
  group_chapter: { status: "core", editor: ["chapter.group"], positionals: [{ field: "scenes", label: "SCENE", variadic: true }] },
  set_chapter: { status: "core", editor: ["chapter inspector: name, color, notes", "chapter.setName"], positionals: [{ field: "chapter", label: "CHAPTER" }] },
  ungroup_chapter: { status: "core", editor: ["chapter.ungroup", "chapter.ungroupIds", "chapter inspector: ungroup"], positionals: [{ field: "chapters", label: "CHAPTER", variadic: true }] },
  reorder_chapter: { status: "core", editor: ["story panel: drag a chapter"], positionals: [{ field: "chapter", label: "CHAPTER" }] },
  move_range: { status: "core", editor: ["(model: moveRange, what scene/chapter drags do)"], positionals: [{ field: "start", label: "START" }, { field: "end", label: "END" }] },
  add_marker: { status: "core", editor: ["marker.add"], positionals: [{ field: "at", label: "TIME" }] },
  set_marker: { status: "core", editor: ["marker inspector: name, time, color", "marker drag", "marker nudge", "marker.setName"], positionals: [{ field: "marker", label: "MARKER" }] },
  delete_markers: { status: "core", editor: ["marker inspector: remove", "edit.delete on markers"], positionals: [{ field: "markers", label: "MARKER", variadic: true }] },
  set_sequence: {
    status: "core",
    change: "width/height allowed while the cut has clips (the Sequence inspector's Format buttons do it); fps stays empty-cut only",
    editor: ["sequence inspector: format, background"],
    positionals: [],
    flagAliases: { loudness: "loudness_lufs", "true-peak": "true_peak_db" },
  },
};

/**
 * `ocl edit` sugar that is not an op of its own: CLI name -> the op it runs and the fields it
 * presets. Positionals are the target op's.
 */
export const OP_CLI_ALIASES: Record<string, { op: OpName; presets: Record<string, unknown>; summary: string }> = {
  "ripple-delete": { op: "delete", presets: { ripple: true }, summary: "= delete ripple:true: remove clips and close the gap (later clips move earlier)" },
  lift: { op: "delete", presets: { ripple: false }, summary: "= delete ripple:false: remove clips and leave the gap" },
  insert: { op: "add_clip", presets: { mode: "insert" }, summary: "= add_clip mode:insert: place media and push later clips right" },
  overwrite: { op: "add_clip", presets: { mode: "overwrite" }, summary: "= add_clip mode:overwrite: place media over whatever is there" },
  append: { op: "add_clip", presets: { start: "append" }, summary: "= add_clip start:append: place media after the last clip on the track" },
  blade: { op: "split", presets: {}, summary: "= split: cut clips in two at a frame" },
  nudge: { op: "move", presets: {}, summary: '= move: nudge clips by a few frames (--by "+1f" / "-1f")' },
  crossfade: { op: "transition", presets: { kind: "crossfade" }, summary: "= transition kind:crossfade: dissolve into a clip" },
  "dip-black": { op: "transition", presets: { kind: "dip_black" }, summary: "= transition kind:dip_black: fade through black into a clip" },
};

/** what to say when someone asks for an op that does not exist (the "did you mean" of cut_edit) */
export const OP_HINTS: Record<string, string> = {
  ripple_delete: 'use {"op": "delete", "clips": [...], "ripple": true}',
  lift: 'use {"op": "delete", "clips": [...], "ripple": false}',
  extract: 'use {"op": "delete_range", "start": …, "end": …, "ripple": true}',
  insert: 'use {"op": "add_clip", "media": …, "mode": "insert"}',
  overwrite: 'use {"op": "add_clip", "media": …, "mode": "overwrite"}',
  append: 'use {"op": "add_clip", "media": …, "start": "append"}',
  add_media: 'use {"op": "add_clip", "media": …}',
  place: 'use {"op": "add_clip", "media": …}',
  copy: 'use {"op": "duplicate", "clips": [...], "at": …}',
  paste: 'use {"op": "duplicate", "clips": [...], "at": …}',
  nudge: 'use {"op": "move", "clips": [...], "by": "+1f"}',
  blade: 'use {"op": "split", "at": …}',
  razor: 'use {"op": "split", "at": …}',
  cut: 'use {"op": "split", "at": …} to cut a clip in two, or {"op": "delete", …} to remove it',
  crossfade: 'use {"op": "transition", "clip": …, "kind": "crossfade"}',
  dissolve: 'use {"op": "transition", "clip": …, "kind": "crossfade"}',
  dip_to_black: 'use {"op": "transition", "clip": …, "kind": "dip_black"}',
  fade: 'use {"op": "set_clip", "clips": [...], "fade_in": "0.5s"} (or fade_out); between clips: {"op": "transition", …}',
  fade_in: 'use {"op": "set_clip", "clips": [...], "fade_in": …}',
  fade_out: 'use {"op": "set_clip", "clips": [...], "fade_out": …}',
  rename: 'clips: set_clip name; tracks: set_track name; scenes: set_scene; chapters: set_chapter; markers: set_marker; the cut: the cut_update tool; media: the media_update tool',
  add_title: 'use {"op": "title", "text": …}',
  text: 'use {"op": "title", "text": …}',
  caption: 'use {"op": "title", "text": …, "preset": "caption"}',
  lower_third: 'use {"op": "title", "text": …, "subtitle": …, "preset": "lower_third"}',
  add_text: 'use {"op": "title", "text": …}',
  set_title: 'use {"op": "set_clip", "clips": [...], "text": …}',
  solid: 'use {"op": "add_clip", "solid": "#14161B", "duration": "3s"}',
  color: 'a solid clip: {"op": "add_clip", "solid": …}; a clip\'s label: set_clip color; background: set_sequence background',
  speed: 'use {"op": "set_clip", "clips": [...], "speed": 2}',
  volume: 'use {"op": "set_clip", "clips": [...], "volume": 0.5} (or gain_db, target_lufs)',
  gain: 'use {"op": "set_clip", "clips": [...], "gain_db": -6}',
  normalize: 'one clip: {"op": "set_clip", "clips": [...], "target_lufs": -16}; the whole exported mix: {"op": "set_sequence", "loudness_lufs": -14}',
  loudness: 'the whole exported mix: {"op": "set_sequence", "loudness_lufs": -14, "true_peak_db": -1}; one clip: {"op": "set_clip", "clips": [...], "target_lufs": -16}',
  position: 'use {"op": "set_clip", "clips": [...], "position": "top_right", "scale": 0.15} (add_clip and title take them too)',
  transform: 'use {"op": "set_clip", "clips": [...], "transform": {"x": 0.8, "y": 0.2, "scale": 0.3}}',
  scale: 'use {"op": "set_clip", "clips": [...], "scale": 0.5}',
  move_layer: 'use {"op": "set_clip", "clips": [...], "position": "top_left"} (or transform x/y)',
  replace_media: 'use {"op": "set_clip", "clips": [...], "media": …}',
  swap_media: 'use {"op": "set_clip", "clips": [...], "media": …}',
  mute: 'a track: {"op": "set_track", "track": …, "muted": true}; a clip: set_clip volume 0',
  opacity: 'use {"op": "set_clip", "clips": [...], "opacity": 0.5}',
  fit: 'use {"op": "set_clip", "clips": [...], "fit": "cover"}',
  add_chapter: 'use {"op": "group_chapter", "scenes": [...]}',
  marker: 'use {"op": "add_marker", "at": …}',
  resize: 'use {"op": "set_sequence", "width": 1080, "height": 1920}',
  format: 'use {"op": "set_sequence", "width": …, "height": …}',
  background: 'use {"op": "set_sequence", "background": "#000000"}',
  mastering: 'the whole exported mix: {"op": "set_sequence", "loudness_lufs": -14, "true_peak_db": -1}',
  fps: 'use {"op": "set_sequence", "fps": …} (only while the cut has no clips)',
  reorder_track: 'use {"op": "move_track", "track": …, "to": 1}',
  undo: "use the cut_undo tool (ocl undo)",
  slip: "not available in the editor: trim both edges (trim in/out) instead",
  slide: "not available in the editor: move the clip and trim its neighbours",
};
