/**
 * Local files for ffmpeg and the renderer. The filesystem store hands out its own paths (nothing is
 * copied); with S3 the object is pulled into a capped local cache under WORK_DIR (LRU by size,
 * MEDIA_CACHE_BYTES, default 4 GB; files in use are never evicted). See server/workdir.ts.
 */
import { stat } from "node:fs/promises";
import { apiError } from "../http";
import { storage } from "../storage";
import { MEDIA_CACHE_DEFAULT_BYTES, THUMB_CACHE_DEFAULT_BYTES, workPaths } from "../workdir";
import { FileCache, type CachedFile } from "./filecache";
import { envInt } from "./util";

let media: FileCache | null = null;
let thumbs: FileCache | null = null;

/** pulled media objects (S3 only) */
export function mediaCache(): FileCache {
  media ??= new FileCache(workPaths().mediaCache, envInt("MEDIA_CACHE_BYTES", MEDIA_CACHE_DEFAULT_BYTES));
  return media;
}

/** generated filmstrip thumbs / media frames */
export function thumbCache(): FileCache {
  thumbs ??= new FileCache(workPaths().thumbCache, envInt("THUMB_CACHE_BYTES", THUMB_CACHE_DEFAULT_BYTES));
  return thumbs;
}

/** tests: use other caches (null: the defaults again) */
export function setCachesForTests(opts: { media?: FileCache | null; thumbs?: FileCache | null }): void {
  if (opts.media !== undefined) media = opts.media;
  if (opts.thumbs !== undefined) thumbs = opts.thumbs;
}

const noop = () => {};

/** a local path for a stored object (pinned until release); 404 when the object is missing */
export async function localObject(key: string, sizeHint = 0): Promise<CachedFile> {
  const store = storage();
  if (store.localPath) {
    const path = store.localPath(key);
    try {
      const s = await stat(path);
      return { path, size: s.size, release: noop };
    } catch {
      throw apiError(404, "The media file is missing from storage.", { code: "missing_file" });
    }
  }
  return mediaCache().acquire(
    key,
    async (tmp) => {
      if (!(await store.toFile(key, tmp))) throw apiError(404, "The media file is missing from storage.", { code: "missing_file" });
    },
    sizeHint,
  );
}
