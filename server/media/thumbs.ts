/**
 * Filmstrip thumbs and single media frames: one JPEG of a media item, drawn from its edit proxy
 * when that is ready (keyframe every 5 frames: fast seeks), else from the original; images are
 * scaled. Cached in a capped local LRU directory (thumbCache, THUMB_CACHE_BYTES) by
 * (media, size, frame, source); at most 2 are made at a time.
 */
import { readFile } from "node:fs/promises";
import { THUMB_HEIGHT } from "../../shared/protocol/media";
import { apiError } from "../http";
import type { CachedFile } from "./filecache";
import { localObject, thumbCache } from "./files";
import { grabFrame } from "./grab";
import { mediaKeys, type MediaRow } from "./rows";
import { Limiter } from "./util";

const limiter = new Limiter(2);

/** the source frame for a time: quantized to the media's fps and clamped to its length */
export function frameAt(m: Pick<MediaRow, "fps" | "duration_frames" | "kind">, seconds: number): { frame: number; fps: number } {
  const fps = m.fps && m.fps > 0 ? m.fps : 30;
  if (m.kind === "image") return { frame: 0, fps };
  const last = Math.max(0, (m.duration_frames ?? 1) - 1);
  const f = Math.round((Number.isFinite(seconds) ? Math.max(0, seconds) : 0) * fps);
  return { frame: Math.min(last, f), fps };
}

export function clampHeight(h: number | undefined): number {
  if (h === undefined || !Number.isFinite(h)) return THUMB_HEIGHT.default;
  return Math.max(THUMB_HEIGHT.min, Math.min(THUMB_HEIGHT.max, Math.round(h)));
}

/** a JPEG of media `m` at `seconds`, `size` px high (or wide); pinned file, release it */
export async function mediaJpeg(m: MediaRow, seconds: number, size: { height?: number; width?: number }): Promise<CachedFile> {
  if (m.status !== "ready") throw apiError(409, "This media is still processing.", { code: "not_ready" });
  if (m.kind === "audio") throw apiError(404, "Audio has no picture.", { code: "no_picture" });
  const { frame, fps } = frameAt(m, seconds);
  const useProxy = m.proxy_status === "ready" && !!m.proxy_key;
  const key = useProxy ? m.proxy_key! : (m.original_key ?? mediaKeys.original(m.cut_id, m.id));
  const dim = size.width ? `w${size.width}` : `h${size.height ?? THUMB_HEIGHT.default}`;
  const cacheKey = `${m.id}/${dim}/${frame}${useProxy ? "p" : "o"}.jpg`;
  const hit = await thumbCache().peek(cacheKey);
  if (hit) return hit;
  return thumbCache().acquire(cacheKey, (tmp) =>
    limiter.run(async () => {
      const src = await localObject(key, useProxy ? 0 : Number(m.size));
      try {
        // land on frame k: the first frame at or after (k - 1/4) / fps
        await grabFrame(src.path, tmp, { seconds: Math.max(0, (frame - 0.25) / fps), still: m.kind === "image", height: size.height, width: size.width, timeoutMs: 20_000 });
      } finally {
        src.release();
      }
    }),
  );
}

/** the JPEG bytes (services.mediaFrameJpeg) */
export async function mediaJpegBuffer(m: MediaRow, seconds: number, size: { height?: number; width?: number }): Promise<Buffer> {
  const f = await mediaJpeg(m, seconds, size);
  try {
    return await readFile(f.path);
  } finally {
    f.release();
  }
}
