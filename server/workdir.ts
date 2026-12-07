/**
 * WORK_DIR: local scratch for media and render jobs. Production default `/var/tmp/orb-cut-lite`
 * (not /tmp: it survives a reboot's tmpfs and is not shared with the platform's own temp files);
 * dev/tests default `$TMPDIR/orb-cut-lite`. Everything under it is bounded:
 *
 *   tmp/            per-job scratch dirs (`<pid>-<what>-*`), removed when the job ends; dirs left by
 *                   a dead process are swept when the media/render workers start
 *   cache/media/    S3 objects pulled for ffmpeg/the renderer: LRU, MEDIA_CACHE_BYTES (default 4 GB)
 *   cache/thumbs/   generated filmstrip thumbs: LRU, THUMB_CACHE_BYTES (default 256 MB)
 *   cache/renders/  incremental export: each cut's encoded chunks (`<cutId>/<key>.mp4`), reused by its
 *                   next export: LRU, RENDER_CACHE_BYTES (default 2 GB; server/render/chunks.ts)
 *
 * The CT has a 16 GB disk shared with the app and node_modules, so 4 GB + 256 MB + 2 GB + one job's
 * scratch is the ceiling; uploads also refuse (507) when less than MEDIA_MIN_FREE_BYTES would stay
 * free. `ensureWorkDirs()` creates the tree at startup and fails fast when it is not writable.
 */
import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config";

/** default cap of the pulled-media cache (bytes) */
export const MEDIA_CACHE_DEFAULT_BYTES = 4 * 1024 ** 3;
/** default cap of the filmstrip thumb cache (bytes) */
export const THUMB_CACHE_DEFAULT_BYTES = 256 * 1024 ** 2;

export interface WorkPaths {
  root: string;
  tmp: string;
  mediaCache: string;
  thumbCache: string;
  /** incremental export's chunk cache (server/render/chunks.ts) */
  renderCache: string;
}

export function workPaths(root: string = config.workDir): WorkPaths {
  return { root, tmp: join(root, "tmp"), mediaCache: join(root, "cache", "media"), thumbCache: join(root, "cache", "thumbs"), renderCache: join(root, "cache", "renders") };
}

/** create WORK_DIR and its subdirectories; throws a clear error when it cannot be written */
export async function ensureWorkDirs(root: string = config.workDir): Promise<WorkPaths> {
  const p = workPaths(root);
  try {
    for (const d of [p.root, p.tmp, p.mediaCache, p.thumbCache, p.renderCache]) await mkdir(d, { recursive: true });
    await access(p.root, constants.W_OK);
  } catch (err) {
    throw new Error(`WORK_DIR ${root} is not usable (${(err as Error).message}); set WORK_DIR to a writable directory`, { cause: err });
  }
  return p;
}
