/**
 * Renders (export) and timeline frames.
 *
 * `POST /api/cuts/:id/renders` queues a frame-exact MP4 of the live doc (snapshotted at queue
 * time) rendered by the vendored orb renderer (renderer/, python + ffmpeg). One render runs at a
 * time; the rest wait `queued`. Progress is published live in the cut's Y.Doc `jobs` map
 * (`JobState` kind `render`, id = render id) so every collaborator sees it; the row in `renders`
 * is the durable record. A ready render streams from `content_url` (Range) and has a watch page
 * at `/w/:rid` in the SPA.
 */
import type { AudioLevels, RenderManifest } from "../model/types";
import type { IsoTime, Person, Uuid } from "./common";

/** preview: at most 960 wide, fast; final: full size, x264 medium CRF 20; master: full size, an upload master
 * for X / YouTube (x264 slow CRF 15, a much higher bitrate cap, AAC 320k). renderer/README.md has the details. */
export type RenderPreset = "preview" | "final" | "master";
export const RENDER_PRESETS: readonly RenderPreset[] = ["preview", "final", "master"];
export type RenderStatus = "queued" | "rendering" | "uploading" | "ready" | "failed" | "cancelled";
export type ProgressUnit = "frames" | "bytes" | "files" | "permille";

export const RENDER_DONE: readonly RenderStatus[] = ["ready", "failed", "cancelled"];

/** Where a running render is (the bay's ProgressInfo shape). */
export interface RenderProgress {
  /** 1-based step of `steps` ("Rendering segments" 2 of 4) */
  step: number;
  steps: number;
  label: string;
  done: number;
  /** 0 = unknown */
  total: number;
  unit: ProgressUnit;
}

/** `POST /api/cuts/:id/renders` (editor) -> 201 `Render`. Range defaults to the whole sequence. */
export interface CreateRenderRequest {
  preset: RenderPreset;
  /** render just this chapter (id) */
  chapter?: string;
  /** frame range [start, end) on the timeline (ignored when `chapter` is given) */
  start?: number;
  end?: number;
}

export interface Render {
  id: Uuid;
  cut_id: Uuid;
  preset: RenderPreset;
  status: RenderStatus;
  /** null until it starts */
  progress: RenderProgress | null;
  chapter: string | null;
  start: number | null;
  end: number | null;
  /** the version snapshotted for this render (cut_versions.n), when known */
  doc_version: number | null;
  error: string | null;
  by: Person;
  created_at: IsoTime;
  started_at: IsoTime | null;
  finished_at: IsoTime | null;
  /** bytes of the mp4 when ready */
  size: number | null;
  duration_frames: number | null;
  fps: number | null;
  width: number | null;
  height: number | null;
  /** the mix's measured loudness (cut-lite: integrated LUFS, peak and mean dB of the MP4's audio) when ready */
  audio_levels?: AudioLevels | null;
  /**
   * cut-lite (incremental export): of `duration_frames`, how many came from the cut's chunk cache (unchanged
   * since an earlier export) instead of being rendered again; null until it is ready (and for older renders)
   */
  reused_frames?: number | null;
  /** `/api/renders/:rid/content` when ready, else null */
  content_url: string | null;
  /** `/api/renders/:rid/content?download=1` (content-disposition: attachment) when ready */
  download_url: string | null;
  /** SPA watch page `/w/:rid` */
  watch_url: string;
  /** the `orb-cut-render/1` manifest (scenes/chapters/markers in the output) when ready */
  manifest?: RenderManifest | null;
}

/** `GET /api/cuts/:id/renders` -> `Render[]` (newest first). `GET /api/renders/:rid` -> `Render`. */

/** `POST /api/renders/:rid/cancel` (editor) -> `Render` (status `cancelled`, or unchanged when already done). */

/** `GET /api/renders/:rid/content[?download=1]` -> video/mp4 with Range support. */

/**
 * `GET /api/cuts/:id/frame?f=<frame>&w=<px>` -> image/jpeg: the composited timeline frame `f`
 * of the live doc (what the export would show), `w` px wide (64..1920, default 640). Used by the
 * agent to "look" and by list posters.
 */
export interface FrameQuery {
  f: number;
  w?: number;
}

export const renderUrls = {
  content: (rid: string) => `/api/renders/${rid}/content`,
  download: (rid: string) => `/api/renders/${rid}/content?download=1`,
  watch: (rid: string) => `/w/${rid}`,
  frame: (cutId: string, f: number, w?: number) => `/api/cuts/${cutId}/frame?f=${f}${w ? `&w=${w}` : ""}`,
};
