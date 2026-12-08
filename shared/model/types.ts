/**
 * Orb Cut timeline document `orb-cut/1` and the cloud objects around it, exactly as the shared
 * contract defines them (~/src/orb-cut-CONTRACT.md). The cloud stores this JSON, Studio edits it,
 * the `orb cut render` CLI renders it.
 *
 * Every timeline position is an integer frame at `doc.fps`. Unknown keys anywhere are preserved:
 * the model never rebuilds an entity from its known fields, it spreads (`{...clip, start}`), so a
 * key written by a newer client survives a round trip through this one. `ext` is free-form.
 */

export const SCHEMA = "orb-cut/1" as const;
export const RENDER_SCHEMA = "orb-cut-render/1" as const;

export type TrackKind = "video" | "overlay" | "audio";
export type Fit = "contain" | "cover" | "fill";
export type TransitionKind = "crossfade" | "dip_black";
export type TitleAlign = "center" | "lower_third" | "top";

export interface Track {
  id: string;
  kind: TrackKind;
  name: string;
  muted: boolean;
  locked: boolean;
  hidden: boolean;
  ext?: Record<string, unknown>;
}

export interface Transition {
  kind: TransitionKind;
  /** the incoming clip starts `frames` before the previous clip on the track ends */
  frames: number;
  /** how the overlap was made (cut-lite; absent on transitions made before or by other apps) */
  made?: TransitionMade;
}

/**
 * How a transition's overlap was made (cut-lite, optional), in timeline frames: `head` = the
 * incoming clip's head handle it used (the clip starts earlier: it got longer), `tail` = the
 * outgoing clip's tail handle (it runs longer), `slide` = how far the incoming clip and every later
 * clip on its track moved earlier (lengths kept; `sync`: the other tracks, scenes and markers moved
 * too). Removing or shortening the transition gives exactly that back (shared/model/edits.ts
 * setTransition). The parts may add up to less than `frames` (a transition made before this
 * existed, or by another app): the rest comes off the incoming clip's head, the old rule.
 */
export interface TransitionMade {
  head: number;
  tail: number;
  slide: number;
  sync?: boolean;
}

export interface TitleStyle {
  color?: string;
  bg?: string;
  size?: number;
  [key: string]: unknown;
}

export interface TitleGenerator {
  kind: "title";
  text: string;
  subtitle?: string;
  align?: TitleAlign;
  style?: TitleStyle;
}

export interface SolidGenerator {
  kind: "solid";
  color: string;
}

/** title and solid are the contract's kinds; other kinds are features registered later */
export type Generator = TitleGenerator | SolidGenerator | { kind: string; [key: string]: unknown };

/**
 * Where a visual layer sits and how big it is (cut-lite; optional, absent = today's full-frame
 * layout). `x`/`y`: where the layer's CENTRE sits, as a fraction of the frame (0..1, default
 * 0.5/0.5); `scale`: a multiplier of the fitted size (0.05..4, default 1). The layer is the media
 * fitted by `fit` (contain: the letterboxed picture; cover/fill: the full frame), a solid's full
 * frame, or a title's text block (with a transform the block is centred at x/y and scaled; `align`
 * still picks its look). Renderers: shared/model/resolve.ts (preview) and renderer/cutrender.
 */
export interface ClipTransform {
  x: number;
  y: number;
  scale: number;
}

export interface Clip {
  id: string;
  track: string;
  /** cloud media id; null only for generated clips (title/solid) on overlay/video tracks */
  media: string | null;
  /** timeline frame where the clip begins */
  start: number;
  /** SOURCE range in frames at doc.fps, out exclusive */
  in: number;
  out: number;
  /** 0.25..4; timeline duration = round((out - in) / speed) */
  speed: number;
  volume: number;
  opacity: number;
  fit: Fit;
  transition_in: Transition | null;
  fade_in: number;
  fade_out: number;
  generator: Generator | null;
  /** position + scale of the layer (cut-lite); absent/null = full frame as before */
  transform?: ClipTransform | null;
  name?: string;
  color?: string | null;
  ext?: Record<string, unknown>;
}

export interface Scene {
  id: string;
  name: string;
  /** [start, end) in timeline frames */
  start: number;
  end: number;
  color: string;
  notes?: string;
}

export interface Chapter {
  id: string;
  name: string;
  /** ids of scenes that are consecutive in scene order */
  scenes: string[];
  color: string;
  notes?: string;
}

export interface Marker {
  id: string;
  frame: number;
  name: string;
  color?: string | null;
}

export interface CutDoc {
  schema: typeof SCHEMA;
  fps: number;
  width: number;
  height: number;
  sample_rate: number;
  background: string;
  /** order = stacking: index 0 is the BOTTOM video layer; audio tracks mix */
  tracks: Track[];
  clips: Clip[];
  scenes: Scene[];
  chapters: Chapter[];
  markers: Marker[];
  /** the master-bus loudness target (cut-lite; absent/null = off: the mix is exported as it is) */
  loudness?: SequenceLoudness | null;
  ext?: Record<string, unknown>;
}

/**
 * Master-bus loudness (cut-lite): an export masters its whole mix (after every clip is mixed) to
 * `lufs` integrated loudness (EBU R128) with its true peak at or below `true_peak_db` (dBTP,
 * default -1), measured on the encoded file. Bounds: shared/model/loudness.ts (LOUDNESS_*);
 * the renderer: renderer/cutrender/master.py.
 */
export interface SequenceLoudness {
  lufs: number;
  true_peak_db?: number;
  [key: string]: unknown;
}

/** the entity collections of a doc, addressable by the op log */
export type Collection = "tracks" | "clips" | "scenes" | "chapters" | "markers";
export type EntityOf<C extends Collection> = CutDoc[C][number];
export type Entity = Track | Clip | Scene | Chapter | Marker;

// ---------------------------------------------------------------- cloud objects

export type MediaKind = "video" | "image" | "audio";
export type MediaStatus = "uploading" | "ready" | "failed" | (string & {});

/** free JSON describing where the media came from */
export type MediaSource =
  | { type: "orb-render"; orb?: string; path?: string; provenance?: unknown; [key: string]: unknown }
  | { type: "file"; path?: string; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

/** a media item of a cut (cloud `media` object); only id/name/kind are guaranteed */
export interface CutMedia {
  id: string;
  name: string;
  kind: MediaKind;
  mime?: string;
  size?: number;
  sha256?: string;
  status?: MediaStatus | string;
  duration_frames?: number | null;
  fps?: number | null;
  width?: number | null;
  height?: number | null;
  has_audio?: boolean | null;
  /** measured loudness of the media's audio (cut-lite; null: no audio or not measured yet) */
  audio_levels?: AudioLevels | null;
  source?: MediaSource | Record<string, unknown> | null;
  created_by?: string | null;
  created_at?: string | null;
  content_url?: string | null;
  poster_url?: string | null;
  [k: string]: unknown;
}

/**
 * Measured loudness (cut-lite): `lufs` integrated loudness (EBU R128, LUFS), `peak_db` sample
 * peak in dBFS, `mean_db` mean volume in dB (ffmpeg volumedetect). null = could not be measured
 * (silence gives lufs null / -inf). `true_peak_db` (0.4.1+) the true peak in dBTP.
 */
export interface AudioLevels {
  lufs: number | null;
  peak_db: number | null;
  mean_db: number | null;
  /** true peak in dBTP (ebur128 peak=true); absent on levels measured before 0.4.1 */
  true_peak_db?: number | null;
}

export interface ManifestScene {
  id: string;
  name: string;
  start: number;
  end: number;
  color: string;
}

export interface ManifestChapter {
  id: string;
  name: string;
  start: number;
  end: number;
  scenes: string[];
  color: string;
}

/** `orb-cut-render/1`: written by the CLI next to the mp4 (`<name>.cut.json`) and stored with a render */
export interface RenderManifest {
  schema: typeof RENDER_SCHEMA;
  cut: string;
  doc_version: number;
  fps: number;
  width: number;
  height: number;
  duration_frames: number;
  scenes: ManifestScene[];
  chapters: ManifestChapter[];
  markers: { id: string; frame: number; name: string }[];
}

// ---------------------------------------------------------------- defaults

// Orb Cut Lite: no orange in the palettes (brand orange is the logo's only). Upstream had a muted
// orange `#E8915B` second in SCENE_COLORS (now lime `#A3C95E`) and the brand `#FF7212` first in
// CHAPTER_COLORS (dropped; slate `#8F9BB3` added last). Docs that already carry the old colours
// keep them: a colour is plain data, nothing looks it up in these lists.
export const SCENE_COLORS = ["#5B8DEF", "#A3C95E", "#5BBE8A", "#C77DDB", "#E3C65B", "#5BC4C9", "#E06C8C", "#8F9BB3"] as const;
export const CHAPTER_COLORS = ["#6E8BFF", "#3FBF9A", "#D46BE0", "#F2C14E", "#4DB6E8", "#8F9BB3"] as const;
export const SPEED_MIN = 0.25;
export const SPEED_MAX = 4;

/** clip defaults for every optional field; spread a partial over this to make a full clip */
export const CLIP_DEFAULTS: Omit<Clip, "id" | "track" | "media" | "start" | "in" | "out"> = {
  speed: 1,
  volume: 1,
  opacity: 1,
  fit: "contain",
  transition_in: null,
  fade_in: 0,
  fade_out: 0,
  generator: null,
};

/** frames this clip covers on the timeline */
export function clipDuration(c: Pick<Clip, "in" | "out" | "speed">): number {
  const speed = c.speed || 1;
  return Math.max(0, Math.round((c.out - c.in) / speed));
}

/** first timeline frame after the clip (exclusive end) */
export function clipEnd(c: Pick<Clip, "start" | "in" | "out" | "speed">): number {
  return c.start + clipDuration(c);
}

export function isVisualTrack(t: Pick<Track, "kind">): boolean {
  return t.kind === "video" || t.kind === "overlay";
}
