/**
 * How capabilities and edit ops name things. Every ref is a string resolved on the server, in
 * this order: exact id -> exact name (case-insensitive) -> the patterns below. No match is
 * `not_found` with `details.nearest` (closest names/ids); several matches are `ambiguous_ref` with
 * `details.candidates` (ids + labels). Agents name things by id, by name, or by time; they never
 * depend on a selection, but MAY say "@selection" to mean what they (the same person) have
 * selected in the open editor.
 */
import { z } from "zod";

export const CUT_REF_HELP = "the cut: its id (UUID), a unique id prefix (8+ characters), its editor URL (…/c/<id>), or its exact name (case-insensitive; must be unique among the cuts you can open)";
export const CLIP_REF_HELP =
  'a clip: its id ("c_…"), its exact name, its title text, or its media\'s name when only one clip uses that media; or "<track>@<time>" (the clip on that track at that time, e.g. "V1@2s"), "<track>#<n>" (the n-th clip on that track, 1-based, in time order, e.g. "V1#3"), or "@selection" (the clips you have selected in the open editor)';
export const TRACK_REF_HELP = 'a track: its id ("t_…"), its name ("V1", "Titles", "A1"; case-insensitive), or "#<n>" (n-th in cut_get order, 1-based)';
export const SCENE_REF_HELP = 'a scene: its id ("s_…"), its exact name, "#<n>" (n-th in time order), "@<time>" (the scene at that time), or "@selection"';
export const CHAPTER_REF_HELP = 'a chapter: its id ("ch_…"), its exact name, "#<n>" (n-th in time order), "@<time>", or "@selection"';
export const MARKER_REF_HELP = 'a marker: its id ("k_…"), its exact name, "#<n>" (n-th in time order), or "@<time>" (the marker on that frame)';
export const MEDIA_REF_HELP = "a media item: its id (UUID), a unique id prefix (8+ characters), or its exact file name with or without the extension (case-insensitive; unique in the cut)";

const ref = (help: string) => z.string().trim().min(1).max(300).describe(help);

export const CutRef = ref(`Which cut: ${CUT_REF_HELP}. Required by every cut tool (the CLI takes it from \`ocl use\` / OCL_CUT when left out).`);
export const ClipRef = ref(`Which clip: ${CLIP_REF_HELP}.`);
export const ClipRefs = z.array(ClipRef).min(1).max(200).describe(`Clips: each is ${CLIP_REF_HELP}.`);
export const TrackRef = ref(`Which track: ${TRACK_REF_HELP}.`);
export const SceneRef = ref(`Which scene: ${SCENE_REF_HELP}.`);
export const ChapterRef = ref(`Which chapter: ${CHAPTER_REF_HELP}.`);
export const MarkerRef = ref(`Which marker: ${MARKER_REF_HELP}.`);
export const MediaRef = ref(`Which media: ${MEDIA_REF_HELP}. A name needs \`cut\` too; an id does not.`);
export const RenderRef = ref("Which render: its id (UUID) or a unique id prefix (8+ characters), from render_create / render_list.");
export const RunRef = ref("Which agent run: its id (UUID) or a unique id prefix (8+ characters), from agent_ask / agent_run_list.");
export const BatchRef = ref('Which edit batch: its batch_id (from cut_edit, cut_doc_put, cut_undo or cut_activity), or "last" (your newest batch on this cut that is not undone yet).');
export const VersionRef = z
  .union([z.number().int().min(1), z.literal("latest")])
  .describe('Which version: its number n (from version_list), or "latest".');
export const Email = z.string().trim().toLowerCase().email().max(254).describe("an email address at an allowed domain (exowatt.com)");

/** the ref patterns, for resolvers and docs */
export const REF_PATTERNS = {
  trackAt: /^(?<track>.+?)@(?<time>.+)$/,
  trackIndex: /^(?<track>.+?)#(?<n>\d+)$/,
  index: /^#(?<n>\d+)$/,
  at: /^@(?<time>(?!selection$).+)$/,
  selection: /^@selection$/i,
} as const;
