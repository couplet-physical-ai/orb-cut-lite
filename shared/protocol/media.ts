/**
 * Media: uploads, edit proxies, posters, filmstrip thumbs, waveform peaks.
 *
 * Upload flow (streamed end to end; the CT has 2 GB of RAM, never buffer a whole file):
 *   1. `POST /api/cuts/:id/media {name, size, mime}` -> `{media, upload_url}` (status `uploading`)
 *   2. `PUT <upload_url>` (= `/api/media/:mid/content`) with the raw bytes as the body
 *      (`content-type` = the file's mime) -> `Media` (status `processing`)
 *   3. The server probes it (duration, fps, size, audio), makes a poster, peaks and, for video, a
 *      short-GOP edit proxy (one proxy job at a time). Progress is published live in the cut's
 *      Y.Doc `jobs` map (`JobState`, kind `media`); the media row ends `ready` or `failed`.
 *   4. Every client sees the new media through the `jobs` entry and re-fetches `GET /media`.
 *
 * Playback: the bay plays `proxy_url` when the proxy is ready (frame-accurate scrubbing), else
 * `content_url`. Both answer HTTP Range requests (206, `accept-ranges: bytes`).
 */
import type { CutMedia, MediaKind } from "../model/types";
import type { IsoTime, Uuid } from "./common";

export type MediaStatus = "uploading" | "processing" | "ready" | "failed";
export type ProxyStatus = "none" | "queued" | "processing" | "ready" | "failed";

/** largest upload the server accepts (bytes); 413 above it */
export const MAX_UPLOAD_BYTES = 8 * 1024 ** 3;

/** mime -> media kind (null: not a media type we accept; 415) */
export function mediaKindOf(mime: string, name = ""): MediaKind | null {
  const m = mime.toLowerCase();
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  if (m.startsWith("image/")) return "image";
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (["mp4", "mov", "m4v", "webm", "mkv"].includes(ext)) return "video";
  if (["mp3", "m4a", "wav", "aac", "flac", "ogg"].includes(ext)) return "audio";
  if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) return "image";
  return null;
}

/**
 * A media item of a cut: the model's `CutMedia` (what clips reference by `media` id) plus the
 * server's processing state and URLs. URLs are same-origin paths (`/api/media/...`).
 */
export interface Media extends CutMedia {
  id: Uuid;
  cut_id: Uuid;
  name: string;
  kind: MediaKind;
  mime: string;
  /** bytes of the original */
  size: number;
  sha256?: string;
  status: MediaStatus;
  /** why it failed (status `failed`) */
  error?: string | null;
  /** the edit proxy (video only; `none` for audio/images) */
  proxy_status: ProxyStatus;
  /** the original, streamed with Range (`GET /api/media/:mid/content`) */
  content_url: string;
  /** the short-GOP edit proxy when ready, else null (`GET /api/media/:mid/proxy`) */
  proxy_url: string | null;
  /** jpeg poster when made, else null (`GET /api/media/:mid/poster`) */
  poster_url: string | null;
  /** peaks meta when made, else null (`GET /api/media/:mid/peaks`); null for silent media */
  peaks_url: string | null;
  /** length in frames at `fps` (video/audio); null for stills or before probing */
  duration_frames: number | null;
  /** the media's own frame rate (video) or the cut's fps (audio) */
  fps: number | null;
  width: number | null;
  height: number | null;
  has_audio: boolean | null;
  created_by: string;
  created_at: IsoTime;
  updated_at?: IsoTime;
}

/** `GET /api/cuts/:id/media` -> `Media[]` (by name). */

/** `POST /api/cuts/:id/media` (editor) -> 201 `CreateMediaResponse`. */
export interface CreateMediaRequest {
  name: string;
  /** bytes the PUT will send (413 when over `MAX_UPLOAD_BYTES`) */
  size: number;
  mime: string;
}

export interface CreateMediaResponse {
  media: Media;
  /** where to PUT the raw bytes: `/api/media/:mid/content` */
  upload_url: string;
}

/** `PUT /api/media/:mid/content` (editor; raw streaming body) -> `Media` (status `processing`). */

/** `GET /api/media/:mid` -> `Media`. `DELETE /api/media/:mid` (editor) -> 204 (409 while clips use it unless `?force=1`). */

/**
 * `GET /api/media/:mid/content` and `GET /api/media/:mid/proxy`: the bytes, HTTP Range aware
 * (200 or 206 with `content-range`, `accept-ranges: bytes`, 416 on a bad range).
 * `GET /api/media/:mid/poster` -> image/jpeg.
 */

/** `GET /api/media/:mid/thumb?t=<seconds>&h=<px>` -> image/jpeg, one filmstrip frame (cached server-side). */
export interface ThumbQuery {
  /** source time in seconds (quantized by the server to 1/fps) */
  t: number;
  /** height in px (16..360; width keeps the aspect) */
  h?: number;
}

/**
 * `GET /api/media/:mid/peaks` -> `PeaksMeta`; `GET /api/media/:mid/peaks.bin` ->
 * application/octet-stream: float32 little-endian (low, high) pairs, `per_second` pairs a second
 * (the bay's `BackendPeaks` format, web/cut/lib/preview/thumbs.ts).
 */
export interface PeaksMeta {
  has_audio: boolean;
  /** number of (low, high) pairs in peaks.bin */
  buckets: number;
  /** pairs per second of source audio (aim: 120) */
  per_second: number;
  /** seconds of audio */
  duration: number;
  /** `/api/media/:mid/peaks.bin`, null when `has_audio` is false */
  url: string | null;
}

/** URL builders (same-origin paths) so server and web agree on them. */
export const mediaUrls = {
  content: (mid: string) => `/api/media/${mid}/content`,
  proxy: (mid: string) => `/api/media/${mid}/proxy`,
  poster: (mid: string) => `/api/media/${mid}/poster`,
  thumb: (mid: string, t: number, h?: number) => `/api/media/${mid}/thumb?t=${encodeURIComponent(String(t))}${h ? `&h=${h}` : ""}`,
  peaks: (mid: string) => `/api/media/${mid}/peaks`,
  peaksBin: (mid: string) => `/api/media/${mid}/peaks.bin`,
};
