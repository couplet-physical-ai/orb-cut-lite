/**
 * Uploads: `POST /api/cuts/:id/media` declares the file (type and size checked, free disk checked),
 * `PUT /api/media/:mid/content` streams the request body straight into storage while hashing
 * (sha256) and counting it; nothing is buffered beyond the stream's own chunks. Then the row goes
 * `processing` and the queue takes it, unless the same bytes are already in the cut (same sha256):
 * then this upload is dropped and the existing media is answered (dedupe).
 *
 * At most MEDIA_UPLOAD_SLOTS (default 4) bodies stream at once (each may hold a multipart part in
 * memory with S3); one more is refused at once with 429 `busy` (Retry-After) rather than queued.
 * The bytes declared by uploads in flight count against the free-disk check (507).
 *
 * Signed transfer PUTs (server/transfer.ts) call `receiveUpload`; URL imports and inline bytes
 * (server/media/import.ts) take a slot with `takeUploadSlot` and stream through `receiveStream`:
 * the same disk check, hashing, dedupe and queue.
 */
import { createHash } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { mediaKindOf, MAX_UPLOAD_BYTES, type Media } from "../../shared/protocol/media";
import { config } from "../config";
import { dbConfigured, maybeOne, query } from "../db";
import { apiError } from "../http";
import { storage } from "../storage";
import { publishJob } from "./jobs";
import { kickMedia } from "./queue";
import { mediaKeys, toMedia, type MediaRow } from "./rows";
import { envInt, freeBytes } from "./util";

/** limits (tests lower them) */
export const mediaLimits = {
  maxUploadBytes: MAX_UPLOAD_BYTES,
  /** uploads streaming at once (MEDIA_UPLOAD_SLOTS, default 4); one more gets 429 busy */
  uploadSlots: envInt("MEDIA_UPLOAD_SLOTS", 4),
  /** keep at least this much disk free after an upload and its processing (MEDIA_MIN_FREE_BYTES, default 1 GiB) */
  minFreeBytes: envInt("MEDIA_MIN_FREE_BYTES", 1024 ** 3),
};

/** types a browser only ever plays or shows; anything else is stored as an opaque download */
const PLAYABLE = /^(video|audio|image)\/[a-z0-9][a-z0-9.+-]{0,100}$/;
const EXT_MIME: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

/** the content-type the bytes are stored and served with */
export function servedMime(mime: string, name: string): string {
  const m = (mime || "").split(";")[0].trim().toLowerCase();
  if (PLAYABLE.test(m) && !m.includes("xml") && !m.includes("html") && !m.includes("svg")) return m;
  return EXT_MIME[name.toLowerCase().split(".").pop() ?? ""] ?? "application/octet-stream";
}

export interface DeclaredUpload {
  name: string;
  size: number;
  mime: string;
}

/** a declared file name as it is stored (control characters and slashes become spaces; at most 255) */
export function cleanUploadName(raw: string): string {
  return raw.trim().replace(/[\u0000-\u001f\u007f/\\]+/g, " ").trim().slice(0, 255) || "untitled";
}

/** check a declared upload (415, 413, 507) and insert its row; returns the new row */
export async function declareUpload(cutId: string, email: string, store: string, d: DeclaredUpload): Promise<MediaRow> {
  const name = cleanUploadName(d.name);
  const kind = mediaKindOf(d.mime || "", name);
  if (!kind) throw apiError(415, `${name} is not a video, audio or image file this editor can use.`, { code: "unsupported_type" });
  if (d.size > mediaLimits.maxUploadBytes) {
    throw apiError(413, `${name} is too large (the limit is ${Math.floor(mediaLimits.maxUploadBytes / 1024 ** 3)} GB).`, { code: "too_large", limit: mediaLimits.maxUploadBytes });
  }
  await requireDisk(d.size);
  const mime = servedMime(d.mime, name);
  const row = await maybeOne<MediaRow>(
    `insert into media (cut_id, name, kind, mime, size, status, created_by, store) values ($1, $2, $3, $4, $5, 'uploading', $6, $7) returning *`,
    [cutId, name, kind, mime, d.size, email, store],
  );
  return row!;
}

/** uploads streaming now, and the bytes they declared (not yet on disk: counted as used) */
const inflight = { uploads: 0, bytes: 0 };
/** media ids whose bytes are streaming in on this server now (one upload per placeholder at a time) */
const streaming = new Set<string>();

/** the media's bytes are being received right now (on this server) */
export function isStreaming(mediaId: string): boolean {
  return streaming.has(mediaId);
}

/**
 * Placeholders declared through MCP / the CLI (FIXES item 15) live for the upload URL's lifetime
 * plus this grace without bytes arriving; then `expirePlaceholders` removes them.
 */
export const PLACEHOLDER_GRACE_SECONDS = 3600;

/** the pending placeholder `email` declared in `cutId` for this name + size (newest), or null */
export async function pendingUpload(cutId: string, email: string, name: string, size: number): Promise<MediaRow | null> {
  return maybeOne<MediaRow>(
    `select * from media where cut_id = $1 and lower(created_by) = lower($2) and name = $3 and size = $4 and status = 'uploading'
      order by created_at desc limit 1`,
    [cutId, email, cleanUploadName(name), size],
  );
}

/** a placeholder declared through MCP / the CLI expires `seconds` (+ the grace) from now (pushed on by a re-declare) */
export async function setPlaceholderExpiry(mediaId: string, seconds: number): Promise<void> {
  await query(`update media set upload_expires_at = now() + make_interval(secs => $2), updated_at = now() where id = $1 and status = 'uploading'`, [mediaId, seconds + PLACEHOLDER_GRACE_SECONDS]);
}

/**
 * Remove expired placeholders (`uploading`, `upload_expires_at` passed, no bytes for 10 min, not
 * streaming here, not used by a clip of the live doc). `cutId`: only that cut's. Returns the ids
 * removed. Never throws (logged).
 */
export async function expirePlaceholders(cutId?: string): Promise<string[]> {
  if (!dbConfigured()) return [];
  const gone: string[] = [];
  try {
    const rows = await query<MediaRow>(
      `select * from media where status = 'uploading' and upload_expires_at is not null and upload_expires_at < now()
          and updated_at < now() - interval '10 minutes' ${cutId ? "and cut_id = $1" : ""} order by upload_expires_at limit 200`,
      cutId ? [cutId] : [],
    );
    for (const row of rows) {
      if (streaming.has(row.id)) continue;
      const used = await placeholderInUse(row.cut_id, row.id);
      if (used) continue;
      const del = await maybeOne<{ id: string }>(`delete from media where id = $1 and status = 'uploading' and upload_expires_at < now() returning id`, [row.id]);
      if (!del) continue;
      gone.push(row.id);
      await storage().delete(row.original_key ?? mediaKeys.original(row.cut_id, row.id)).catch(() => {});
      void publishJob(row.cut_id, { id: row.id, kind: "media", label: `Expired (never uploaded) · ${row.name}`, done: 0, total: 0, state: "cancelled" }, true);
    }
  } catch (err) {
    console.warn("[media] expiring upload placeholders failed:", (err as Error).message);
  }
  return gone;
}

/** a clip of the cut's live doc uses this media (then its placeholder is kept); collab is loaded lazily (no import cycle) */
async function clipUsesMedia(cutId: string, mediaId: string): Promise<boolean> {
  const { readCutDoc } = await import("../collab");
  const doc = await readCutDoc(cutId);
  return doc.clips.some((c) => c.media === mediaId);
}
let placeholderInUse = clipUsesMedia;

/** tests: replace the "used by a clip" check */
export function setPlaceholderInUseForTests(fn: ((cutId: string, mediaId: string) => Promise<boolean>) | null): void {
  placeholderInUse = fn ?? clipUsesMedia;
}

let sweeper: NodeJS.Timeout | null = null;
/** expire placeholders now and every 10 minutes (unref'd; idempotent) */
export function startPlaceholderSweeper(): void {
  if (sweeper || !dbConfigured()) return;
  void expirePlaceholders();
  sweeper = setInterval(() => void expirePlaceholders(), 10 * 60_000);
  sweeper.unref();
}

/** tests: uploads streaming now and their declared bytes */
export function uploadsInFlight(): { uploads: number; bytes: number } {
  return { ...inflight };
}

/** refuse (507) when the work disk (and the filesystem store) cannot take `size` more bytes, the uploads in flight and the reserve */
async function requireDisk(size: number): Promise<void> {
  const need = size + inflight.bytes + mediaLimits.minFreeBytes;
  const dirs = [config.workDir, ...(storage().kind === "fs" ? [config.storageDir] : [])];
  for (const dir of dirs) {
    const free = await freeBytes(dir);
    if (free !== null && free < need) {
      throw apiError(507, "The server is short of disk space for this file right now. Try a smaller file, or try again later.", { code: "insufficient_storage", free, need });
    }
  }
}

const PG_UNIQUE = "23505";

/**
 * Take an upload slot now, without awaiting (429 `busy` + Retry-After when all
 * MEDIA_UPLOAD_SLOTS are taken); the returned function gives it back (calling it again is a no-op).
 * URL imports and inline bytes (server/media/import.ts) hold one like an upload does.
 */
export function takeUploadSlot(): () => void {
  if (inflight.uploads >= mediaLimits.uploadSlots) {
    throw new HTTPException(429, {
      message: "busy",
      res: new Response(JSON.stringify({ detail: `The server is taking ${mediaLimits.uploadSlots} uploads right now. Try again in a few seconds.`, code: "busy" }), {
        status: 429,
        headers: { "content-type": "application/json; charset=utf-8", "retry-after": "5" },
      }),
    });
  }
  inflight.uploads++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    inflight.uploads--;
  };
}

/** stream the request body into storage; the row becomes `processing` (or the deduped media is returned) */
export async function receiveUpload(row: MediaRow, req: Request): Promise<Media> {
  if (row.status !== "uploading") throw apiError(409, "This media is already uploaded.", { code: "already_uploaded" });
  if (streaming.has(row.id)) throw apiError(409, `“${row.name}” is being uploaded right now; wait for that upload to finish (media_get shows it).`, { code: "conflict" });
  const declared = Number(row.size);
  const len = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(len) && len > declared) throw apiError(413, `The body is ${len} bytes; ${declared} were declared.`, { code: "too_large" });
  if (!req.body) throw apiError(400, "Send the file's bytes as the request body.", { code: "no_body" });
  // take the slot before any await, so concurrent requests cannot all pass the check
  const release = takeUploadSlot();
  try {
    return await receiveStream(row, { open: () => Readable.fromWeb(req.body as unknown as WebReadableStream<Uint8Array>), declared });
  } finally {
    release();
  }
}

/** bytes for `receiveStream` */
export interface StreamSource {
  /** the bytes; called once, after the disk check passed */
  open: () => Readable;
  /** the most bytes it may have: checked against the free disk (507), counted in flight, a hard cap while streaming (413) */
  declared: number;
  /** the job label's verb: "Uploading" (default), "Importing" */
  verb?: string;
  /** the job's total bytes when it is not `declared` (0: unknown) */
  total?: number;
}

/**
 * With an upload slot held (`takeUploadSlot`): check the disk for `src.declared` bytes (507), count
 * them in flight, and stream `src.open()` into storage exactly like an upload body (sha256, at most
 * `declared` bytes, dedupe, then `processing` and the queue). `row` must be `uploading`.
 */
export async function receiveStream(row: MediaRow, src: StreamSource): Promise<Media> {
  let counted = 0;
  if (streaming.has(row.id)) throw apiError(409, `“${row.name}” is being uploaded right now.`, { code: "conflict" });
  streaming.add(row.id);
  try {
    await requireDisk(src.declared);
    inflight.bytes += src.declared;
    counted = src.declared;
    return await streamUpload(row, src.open(), src.declared, src.verb ?? "Uploading", src.total ?? src.declared);
  } finally {
    inflight.bytes -= counted;
    streaming.delete(row.id);
  }
}

async function streamUpload(row: MediaRow, src: Readable, declared: number, verb: string, total: number): Promise<Media> {
  const key = mediaKeys.original(row.cut_id, row.id);
  const hash = createHash("sha256");
  let bytes = 0;
  let lastReport = 0;
  let lastTouch = Date.now();
  const job = { id: row.id, kind: "media" as const, label: `${verb} · ${row.name}`, total, unit: "bytes" as const, by: row.created_by };
  void publishJob(row.cut_id, { ...job, done: 0, state: "running" }, true);
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > declared) return cb(apiError(413, `The upload is larger than the ${declared} bytes declared.`, { code: "too_large" }));
      hash.update(chunk);
      const now = Date.now();
      if (now - lastReport > 1000) {
        lastReport = now;
        void publishJob(row.cut_id, { ...job, done: bytes, state: "running" });
      }
      if (now - lastTouch > 60_000) {
        // bytes are arriving: the placeholder is not abandoned (expirePlaceholders skips rows touched in the last 10 min)
        lastTouch = now;
        void query("update media set updated_at = now() where id = $1 and status = 'uploading'", [row.id]).catch(() => {});
      }
      cb(null, chunk);
    },
  });
  src.on("error", (err) => meter.destroy(err));
  // putStream attaches its pipeline only after an await (mkdir): an error before that must not be
  // an unhandled 'error' event (a crash); the pipeline still sees the errored stream and rejects
  meter.on("error", () => {});
  const body = src.pipe(meter);
  try {
    await storage().putStream(key, body, { contentType: row.mime });
  } catch (err) {
    src.destroy();
    await storage().delete(key).catch(() => {});
    void publishJob(row.cut_id, { ...job, done: bytes, state: "failed", error: "upload interrupted" }, true);
    if ((err as { status?: number }).status) throw err;
    throw apiError(400, `The upload was interrupted (${(err as Error).message}).`, { code: "upload_interrupted" });
  }
  if (bytes === 0) {
    await storage().delete(key).catch(() => {});
    void publishJob(row.cut_id, { ...job, done: 0, state: "failed", error: "empty file" }, true);
    throw apiError(400, "The file is empty.", { code: "empty" });
  }
  const sha256 = hash.digest("hex");
  let updated: MediaRow | null;
  try {
    updated = await maybeOne<MediaRow>(
      `update media set status = 'processing', size = $2, sha256 = $3, original_key = $4, error = null,
              queued_at = now(), attempts = 0, updated_at = now()
        where id = $1 and status = 'uploading' returning *`,
      [row.id, bytes, sha256, key],
    );
  } catch (err) {
    if ((err as { code?: string }).code !== PG_UNIQUE) throw err;
    // the same bytes are already in this cut: keep that one
    const existing = await maybeOne<MediaRow>("select * from media where cut_id = $1 and sha256 = $2 and status in ('processing', 'ready') order by created_at limit 1", [row.cut_id, sha256]);
    await storage().delete(key).catch(() => {});
    await query("delete from media where id = $1", [row.id]);
    await publishJob(row.cut_id, { ...job, label: `Already in the cut · ${row.name}`, done: bytes, state: "cancelled" }, true);
    if (!existing) throw apiError(409, "This file was just uploaded by someone else; refresh the media list.", { code: "conflict" });
    return toMedia(existing);
  }
  if (!updated) {
    await storage().delete(key).catch(() => {});
    throw apiError(409, "This media was removed or uploaded meanwhile.", { code: "conflict" });
  }
  await publishJob(row.cut_id, { ...job, label: `Queued · ${row.name}`, done: 0, total: 0, unit: null, state: "queued" }, true);
  kickMedia();
  return toMedia(updated);
}
