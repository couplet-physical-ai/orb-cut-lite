/**
 * The `renders` table (migrations/0003_media.sql) <-> the API's `Render` (shared/protocol/renders.ts).
 */
import type { AudioLevels, RenderManifest } from "../../shared/model/types";
import { nameFromEmail } from "../../shared/protocol/common";
import { renderUrls, type Render, type RenderPreset, type RenderProgress, type RenderStatus } from "../../shared/protocol/renders";
import { iso, maybeOne, query } from "../db";

export interface RenderRow {
  id: string;
  cut_id: string;
  preset: RenderPreset;
  status: RenderStatus;
  progress: RenderProgress | null;
  chapter: string | null;
  start_frame: number | null;
  end_frame: number | null;
  /** only when selected (the worker); API reads leave the snapshot out */
  doc?: Record<string, unknown>;
  doc_version: number | null;
  error: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  storage_key: string | null;
  manifest_key: string | null;
  manifest: RenderManifest | null;
  size: string | number | null;
  duration_frames: number | null;
  fps: number | null;
  width: number | null;
  height: number | null;
  /** the mix's measured loudness (migrations/0007) */
  audio_levels: AudioLevels | null;
  /** frames taken from the chunk cache instead of rendered again (migrations/0011; null before it, or not finished) */
  reused_frames: number | null;
  store: string;
  owner: string | null;
  pid: number | null;
  heartbeat_at: Date | null;
  attempts: number;
  cancel_requested: boolean;
  /** joined from users */
  by_name?: string | null;
  by_picture?: string | null;
}

export const renderKeys = {
  mp4: (cutId: string, rid: string) => `renders/${cutId}/${rid}.mp4`,
  manifest: (cutId: string, rid: string) => `renders/${cutId}/${rid}.cut.json`,
};

const COLUMNS = ["id", "cut_id", "preset", "status", "progress", "chapter", "start_frame", "end_frame", "doc_version", "error", "created_by", "created_at", "updated_at", "started_at", "finished_at", "storage_key", "manifest_key", "manifest", "size", "duration_frames", "fps", "width", "height", "audio_levels", "reused_frames", "store", "owner", "pid", "heartbeat_at", "attempts", "cancel_requested"];
/** every column but the doc snapshot (up to 4 MiB each), with the creator's profile */
const SELECT = `select ${COLUMNS.map((c) => `r.${c}`).join(", ")}, u.name as by_name, u.picture as by_picture from renders r left join users u on u.email = r.created_by`;

export function toRender(r: RenderRow): Render {
  const ready = r.status === "ready" && !!r.storage_key;
  return {
    id: r.id,
    cut_id: r.cut_id,
    preset: r.preset,
    status: r.status,
    progress: r.progress,
    chapter: r.chapter,
    start: r.start_frame,
    end: r.end_frame,
    doc_version: r.doc_version,
    error: r.error,
    by: { email: r.created_by, name: r.by_name?.trim() || nameFromEmail(r.created_by), picture: r.by_picture ?? null },
    created_at: iso(r.created_at)!,
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
    size: r.size === null ? null : Number(r.size),
    duration_frames: r.duration_frames,
    fps: r.fps,
    width: r.width,
    height: r.height,
    audio_levels: r.audio_levels ?? null,
    reused_frames: r.reused_frames ?? null,
    content_url: ready ? renderUrls.content(r.id) : null,
    download_url: ready ? renderUrls.download(r.id) : null,
    watch_url: renderUrls.watch(r.id),
    manifest: ready ? r.manifest : null,
  };
}

export async function getRenderRow(rid: string): Promise<RenderRow | null> {
  return maybeOne<RenderRow>(`${SELECT} where r.id = $1`, [rid]);
}

export async function listRenderRows(cutId: string, limit = 100): Promise<RenderRow[]> {
  return query<RenderRow>(`${SELECT} where r.cut_id = $1 order by r.created_at desc, r.id limit $2`, [cutId, limit]);
}
