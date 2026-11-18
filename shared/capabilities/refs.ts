/**
 * How capabilities and edit ops name things. Every ref is a string resolved on the server, in
 * this order: exact id -> exact name (case-insensitive) -> the patterns below. No match is
 * `not_found` with `details.nearest` (closest names/ids); several matches are `ambiguous_ref` with
 * `details.candidates` (ids + labels). Agents name things by id, by name, or by time; they never
 * depend on a selection, but MAY say "@selection" to mean what they (the same person) have
 * selected in the open editor.
 */
import { z } from "zod";

export const CUT_REF_HELP = "its id (UUID), a unique id prefix (8+ characters), its editor URL (…/c/<id>), or its exact name (case-insensitive; must be unique among the cuts you can open)";
export const CLIP_REF_HELP =
  'a clip: its id ("c_…"), its exact name, its title text, or its media\'s name when only one clip uses that media; or "<track>@<time>" (the clip on that track at that time, e.g. "V1@2s"), "<track>#<n>" (the n-th clip on that track, 1-based, in time order, e.g. "V1#3"), or "@selection" (the clips you have selected in the open editor)';
export const TRACK_REF_HELP = 'a track: its id ("t_…"), its name ("V1", "Titles", "A1"; case-insensitive), or "#<n>" (n-th in cut_get order, 1-based)';
export const SCENE_REF_HELP = 'a scene: its id ("s_…"), its exact name, "#<n>" (n-th in time order), "@<time>" (the scene at that time), or "@selection"';
export const CHAPTER_REF_HELP = 'a chapter: its id ("ch_…"), its exact name, "#<n>" (n-th in time order), "@<time>", or "@selection"';
export const MARKER_REF_HELP = 'a marker: its id ("k_…"), its exact name, "#<n>" (n-th in time order), or "@<time>" (the marker on that frame)';
export const MEDIA_REF_HELP = "a media item: its id (UUID), a unique id prefix (8+ characters), or its exact file name with or without the extension (case-insensitive; unique in the cut)";

const ref = (help: string) => z.string().trim().min(1).max(300).describe(help);

/*
 * The schema descriptions are SHORT (tools/list is sent to every MCP host on every connect): the
 * full ref syntax (the *_REF_HELP texts above) is stated once, in REFS_AND_TIMES (time.ts), which
 * cut_edit's description, the docs and the hints carry.
 */
export const CutRef = ref("The cut: id, URL or name.");
export const ClipRef = ref('Which clip: id ("c_…"), name, title text, media name, "V1@2s", "V1#3" or "@selection".');
export const ClipRefs = z.array(ClipRef).min(1).max(200).describe('Clips: each an id, name or clip ref ("V1@2s", "V1#3", "@selection").');
export const TrackRef = ref('Which track: id, name ("V1", "Titles", "A1") or "#n".');
export const SceneRef = ref('Which scene: id, name, "#n", "@<time>" or "@selection".');
export const ChapterRef = ref('Which chapter: id, name, "#n", "@<time>" or "@selection".');
export const MarkerRef = ref('Which marker: id, name, "#n" or "@<time>".');
export const MediaRef = ref("Which media: id, id prefix or file name (a name needs `cut`).");
export const RenderRef = ref("Which render: id or id prefix (render_list).");
export const RunRef = ref("Which agent run: id or id prefix (agent_run_list).");
export const BatchRef = ref('Which edit batch: its batch_id, "last" (your newest edit not undone) or "redo" (your newest undo).');
export const VersionRef = z.union([z.number().int().min(1), z.literal("latest")]).describe('Which version: its number n (version_list) or "latest".');
export const Email = z.string().trim().toLowerCase().email().max(254).describe("an email address at an allowed domain (exowatt.com)");

/** the ref patterns, for resolvers and docs */
export const REF_PATTERNS = {
  trackAt: /^(?<track>.+?)@(?<time>.+)$/,
  trackIndex: /^(?<track>.+?)#(?<n>\d+)$/,
  index: /^#(?<n>\d+)$/,
  at: /^@(?<time>(?!selection$).+)$/,
  selection: /^@selection$/i,
} as const;
