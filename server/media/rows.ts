/**
 * The `media` table (migrations/0003_media.sql) <-> the API's `Media` (shared/protocol/media.ts),
 * plus access checks for routes that name a media id.
 */
import type { Role } from "../../shared/protocol/cuts";
import { mediaUrls, type Media, type MediaStatus, type PeaksMeta, type ProxyStatus } from "../../shared/protocol/media";
import type { AudioLevels, MediaKind } from "../../shared/model/types";
import { requireCutRole, type CutRow } from "../access";
import { iso, maybeOne, query } from "../db";
import { apiError } from "../http";

export interface MediaRow {
  id: string;
  cut_id: string;
  name: string;
  kind: MediaKind;
  mime: string;
  size: string | number;
  sha256: string | null;
  status: MediaStatus;
  error: string | null;
  proxy_status: ProxyStatus;
  proxy_error: string | null;
  original_key: string | null;
  proxy_key: string | null;
  poster_key: string | null;
  peaks_key: string | null;
  peaks_meta: Omit<PeaksMeta, "url"> | null;
  duration_frames: number | null;
  fps: number | null;
  width: number | null;
  height: number | null;
  has_audio: boolean | null;
  /** measured loudness (migrations/0007; null: not measured yet, or no audio) */
  audio_levels?: AudioLevels | null;
  duration_seconds: number | null;
  codec: string | null;
  probe: Record<string, unknown> | null;
  proxy_info: Record<string, unknown> | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  store: string;
  queued_at: Date | null;
  owner: string | null;
  heartbeat_at: Date | null;
  attempts: number;
}

/** storage keys of a media item's files */
export const mediaKeys = {
  dir: (cutId: string, mid: string) => `media/${cutId}/${mid}`,
  original: (cutId: string, mid: string) => `media/${cutId}/${mid}/original`,
  proxy: (cutId: string, mid: string) => `media/${cutId}/${mid}/proxy.mp4`,
  poster: (cutId: string, mid: string) => `media/${cutId}/${mid}/poster.jpg`,
  peaks: (cutId: string, mid: string) => `media/${cutId}/${mid}/peaks.bin`,
};

export function toMedia(r: MediaRow): Media {
  return {
    id: r.id,
    cut_id: r.cut_id,
    name: r.name,
    kind: r.kind,
    mime: r.mime,
    size: Number(r.size),
    ...(r.sha256 ? { sha256: r.sha256 } : {}),
    status: r.status,
    error: r.error,
    proxy_status: r.proxy_status,
    proxy_error: r.proxy_error,
    content_url: mediaUrls.content(r.id),
    proxy_url: r.proxy_status === "ready" && r.proxy_key ? mediaUrls.proxy(r.id) : null,
    poster_url: r.poster_key ? mediaUrls.poster(r.id) : null,
    peaks_url: r.peaks_key && r.peaks_meta?.has_audio ? mediaUrls.peaks(r.id) : null,
    duration_frames: r.duration_frames,
    fps: r.fps,
    width: r.width,
    height: r.height,
    has_audio: r.has_audio,
    audio_levels: r.has_audio ? (r.audio_levels ?? null) : null,
    duration_seconds: r.duration_seconds,
    created_by: r.created_by,
    created_at: iso(r.created_at)!,
    updated_at: iso(r.updated_at)!,
  };
}

export async function getMediaRow(mid: string): Promise<MediaRow | null> {
  return maybeOne<MediaRow>("select * from media where id = $1", [mid]);
}

/** the cut's media, by name */
export async function listMediaRows(cutId: string): Promise<MediaRow[]> {
  return query<MediaRow>("select * from media where cut_id = $1 order by lower(name), created_at, id", [cutId]);
}

/** the media and its cut when `email` has at least `min` on the cut (404 when invisible, 403 when too low) */
export async function requireMediaRole(mid: string, email: string, min: Role): Promise<{ media: MediaRow; cut: CutRow; role: Role }> {
  const media = await getMediaRow(mid);
  if (!media) throw apiError(404, "No such media.", { code: "not_found" });
  try {
    const { cut, role } = await requireCutRole(media.cut_id, email, min);
    return { media, cut, role };
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 404) throw apiError(404, "No such media.", { code: "not_found" });
    throw err;
  }
}
