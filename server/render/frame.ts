/**
 * Timeline frames: `GET /api/cuts/:id/frame?f=&w=` and `services.renderFrameJpeg`. The renderer's
 * `frame` command composites frame `f` exactly as an export would, from the media's PROXY files
 * when ready (small, keyframe every 5 frames: fast) else the originals. Results are cached in a
 * small in-memory LRU keyed by a hash of what draws that frame (doc size/fps/background, the
 * covering clips and their tracks, which files) + f + w; at most 2 are drawn at once; the
 * renderer gets 5 s.
 */
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeDoc } from "../../shared/model/doc";
import { clipEnd, type CutDoc } from "../../shared/model/types";
import { readCutDoc } from "../collab";
import { query } from "../db";
import { apiError } from "../http";
import type { CachedFile } from "../media/filecache";
import { localObject } from "../media/files";
import { mediaKeys, type MediaRow } from "../media/rows";
import { BufferLru, Limiter, scratchDir, Singleflight } from "../media/util";
import { CliError, runCli } from "./cli";

const limiter = new Limiter(2);
const cache = new BufferLru(96, 32 * 1024 * 1024);
const flights = new Singleflight<Buffer>();
export const FRAME_TIMEOUT_MS = 5_000;

export const FRAME_WIDTH = { min: 64, max: 1920, default: 640 } as const;

export function clampWidth(w: number | undefined): number {
  const v = w === undefined || !Number.isFinite(w) ? FRAME_WIDTH.default : Math.round(w);
  return Math.max(FRAME_WIDTH.min, Math.min(FRAME_WIDTH.max, v));
}

/** tests: forget cached frames */
export function clearFrameCache(): void {
  cache.clear();
}

export interface FrameRequest {
  width?: number;
  doc?: Record<string, unknown>;
}

/** the composited timeline frame `f` of a cut (or of `opts.doc`) as a JPEG */
export async function renderFrameJpeg(cutId: string, f: number, opts: FrameRequest = {}): Promise<Buffer> {
  if (!Number.isInteger(f) || f < 0) throw apiError(400, "f must be a whole frame (>= 0).", { code: "bad_request" });
  const width = clampWidth(opts.width);
  const doc: CutDoc = opts.doc ? normalizeDoc(opts.doc) : await readCutDoc(cutId);
  const hidden = new Set(doc.tracks.filter((t) => t.hidden).map((t) => t.id));
  const covering = doc.clips.filter((c) => !hidden.has(c.track) && c.start <= f && f < clipEnd(c));
  const ids = [...new Set(covering.map((c) => c.media).filter((m): m is string => !!m))];
  const rows = ids.length ? await query<MediaRow>("select * from media where cut_id = $1 and id::text = any($2::text[])", [cutId, ids]) : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) throw apiError(422, `Frame ${f} uses media that is not in this cut (${missing.join(", ")}).`, { code: "media_missing", media: missing });
  const notReady = rows.filter((r) => r.status !== "ready");
  if (notReady.length) throw apiError(409, `Frame ${f} uses media that is still processing: ${notReady.map((r) => r.name).join(", ")}.`, { code: "media_not_ready", media: notReady.map((r) => r.id) });

  const sources = rows.map((m) => {
    const proxy = m.proxy_status === "ready" && !!m.proxy_key;
    return { m, proxy, key: proxy ? m.proxy_key! : (m.original_key ?? mediaKeys.original(m.cut_id, m.id)) };
  });
  // layering is the tracks' order (index 0 = bottom)
  const trackIndex = new Map(doc.tracks.map((t, i) => [t.id, i]));
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        fps: doc.fps,
        width: doc.width,
        height: doc.height,
        background: doc.background,
        tracks: [...new Set(covering.map((c) => c.track))].map((id) => [trackIndex.get(id), doc.tracks.find((t) => t.id === id)]),
        clips: covering,
        media: sources.map((s) => [s.m.id, s.key]),
      }),
    )
    .digest("hex")
    .slice(0, 32);
  const cacheKey = `${hash}:${f}:${width}`;
  const hit = cache.get(cacheKey);
  if (hit) return hit;
  return flights.do(cacheKey, () =>
    limiter.run(async () => {
      const again = cache.get(cacheKey);
      if (again) return again;
      const pins: CachedFile[] = [];
      const dir = await scratchDir("frame");
      try {
        const table: Record<string, { path: string; kind: string; has_audio: boolean | null }> = {};
        for (const s of sources) {
          const file = await localObject(s.key, s.proxy ? 0 : Number(s.m.size));
          pins.push(file);
          table[s.m.id] = { path: file.path, kind: s.m.kind, has_audio: s.m.has_audio };
        }
        const docPath = join(dir, "doc.json");
        const mediaPath = join(dir, "media.json");
        const out = join(dir, "frame.jpg");
        await writeFile(docPath, JSON.stringify(doc));
        await writeFile(mediaPath, JSON.stringify(table));
        try {
          await runCli("frame", ["--doc", docPath, "--media", mediaPath, "--frame", String(f), "--out", out, "--width", String(width), "--quality", "4"], { timeoutMs: FRAME_TIMEOUT_MS, tmpDir: dir });
        } catch (err) {
          if (err instanceof CliError && err.timeout) throw apiError(503, `Drawing frame ${f} took too long; try again.`, { code: "frame_timeout" });
          if (err instanceof CliError && err.opts.problems?.length) {
            throw apiError(422, "The doc is not a valid orb-cut/1 document.", { code: "invalid_doc", errors: err.opts.problems.slice(0, 50).map((p) => ({ path: p.split(":")[0] ?? "", message: p })) });
          }
          // the renderer's message and stderr (paths, tracebacks) go to the server log only
          const stderr = err instanceof CliError ? (err.opts.stderr ?? "").trim().slice(-2000) : "";
          console.warn(`[frame] cut ${cutId} frame ${f} failed: ${(err as Error).message}${stderr ? `\n${stderr}` : ""}`);
          throw apiError(500, `Frame ${f} could not be drawn.`, { code: "render_failed" });
        }
        const buf = await readFile(out);
        cache.set(cacheKey, buf);
        return buf;
      } finally {
        for (const p of pins) p.release();
        await rm(dir, { recursive: true, force: true }).catch((err) => console.warn("[frame] could not remove its scratch:", (err as Error).message));
      }
    }),
  );
}
