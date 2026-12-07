/**
 * The chunk cache of incremental export (renderer/README.md, "Incremental export"): the renderer encodes
 * the picture in chunks and keeps each in `WORK_DIR/cache/renders/<cutId>/<key>.mp4` (`--chunk-cache`);
 * a re-export reuses every chunk whose content key did not change and renders only the rest.
 *
 * Bounded: LRU by bytes over every cut, RENDER_CACHE_BYTES (default 2 GiB; `0` turns the cache off,
 * every export then renders everything). The renderer touches (mtime) each chunk it reuses, so the
 * oldest mtime goes first. Pruned when the render worker starts and after every render; a `.part` older
 * than an hour (left by a killed renderer) goes too, and an empty cut directory. The cache is only an
 * optimisation: a missing or damaged chunk is rendered again.
 */
import { readdir, rmdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { workPaths } from "../workdir";

/** default cap of the chunk cache (bytes) */
export const RENDER_CACHE_DEFAULT_BYTES = 2 * 1024 ** 3;
/** a `.part` this old is a dead renderer's */
const PART_STALE_MS = 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** RENDER_CACHE_BYTES: the cap in bytes, or 0 (off) */
export function renderCacheCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.RENDER_CACHE_BYTES?.trim();
  if (raw === undefined || raw === "") return RENDER_CACHE_DEFAULT_BYTES;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : RENDER_CACHE_DEFAULT_BYTES;
}

/** the cut's chunk directory (the renderer creates it), or null when the cache is off */
export function renderCacheDir(cutId: string, root: string = workPaths().renderCache): string | null {
  if (!UUID.test(cutId) || renderCacheCap() === 0) return null;
  return join(root, cutId.toLowerCase());
}

export interface PruneResult {
  /** chunks kept, and their bytes */
  files: number;
  bytes: number;
  /** chunks (and stale .part files) removed */
  removed: number;
}

interface Entry {
  path: string;
  size: number;
  mtime: number;
}

/** drop the oldest chunks until the cache holds at most `cap` bytes (and stale .part files, empty dirs) */
export async function pruneRenderCache(cap: number = renderCacheCap(), root: string = workPaths().renderCache, now = Date.now()): Promise<PruneResult> {
  const entries: Entry[] = [];
  let removed = 0;
  let cuts: string[];
  try {
    cuts = await readdir(root);
  } catch {
    return { files: 0, bytes: 0, removed: 0 };
  }
  for (const cut of cuts) {
    const dir = join(root, cut);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue; // not a directory
    }
    for (const name of names) {
      const path = join(dir, name);
      const s = await stat(path).catch(() => null);
      if (!s?.isFile()) continue;
      if (name.endsWith(".part")) {
        if (now - s.mtimeMs > PART_STALE_MS && (await unlink(path).then(() => true, () => false))) removed++;
        continue;
      }
      if (name.endsWith(".mp4")) entries.push({ path, size: s.size, mtime: s.mtimeMs });
    }
  }
  entries.sort((a, b) => a.mtime - b.mtime);
  let bytes = entries.reduce((n, e) => n + e.size, 0);
  let files = entries.length;
  for (const e of entries) {
    if (bytes <= cap) break;
    // gone counts only when it is (one this process can't delete stays counted; the scan goes on)
    const gone = await unlink(e.path).then(
      () => true,
      (err: NodeJS.ErrnoException) => err.code === "ENOENT",
    );
    if (!gone) continue;
    removed++;
    files--;
    bytes -= e.size;
  }
  for (const cut of cuts) await rmdir(join(root, cut)).catch(() => {}); // only the empty ones go
  return { files, bytes, removed };
}
