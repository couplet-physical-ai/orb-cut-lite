/**
 * Measured loudness of media (FIXES item 5): the renderer's `levels` command (ffmpeg ebur128 +
 * volumedetect on the file; nothing held in memory) gives `{lufs, peak_db, mean_db}`, stored in
 * `media.audio_levels` (migrations/0007) and shown as `audio_levels` in media_get / media_list /
 * the REST `Media`. New uploads are measured while they are processed (queue.ts, with the peaks);
 * media processed before 0007 (or whose measurement failed once) are measured in the background:
 * `backfillLevels()` runs after the media worker starts and whenever media are listed, one file at
 * a time, each id at most once per server process. Measurement failures are logged, never fatal:
 * the row keeps `audio_levels` null and add_clip `target_lufs` says it can't use it.
 */
import type { AudioLevels } from "../../shared/model/types";
import { dbConfigured, query } from "../db";
import { CliError, runCli, type LevelsResult } from "../render/cli";
import { stepTimeoutMs } from "./child";
import { localObject } from "./files";
import { mediaKeys, type MediaRow } from "./rows";
import { scratchDir, shortError, storeId } from "./util";
import { rm } from "node:fs/promises";

/** measure one local file (null: it has no audio); throws CliError */
export async function measureLevels(path: string, opts: { seconds?: number | null; signal?: AbortSignal; tmpDir?: string } = {}): Promise<AudioLevels | null> {
  const res = await runCli<LevelsResult>("levels", [path], { signal: opts.signal, timeoutMs: stepTimeoutMs("peaks", opts.seconds ?? null), tmpDir: opts.tmpDir });
  return res.has_audio ? (res.audio_levels ?? { lufs: null, peak_db: null, mean_db: null }) : null;
}

/** ids tried by this process (measured or failed): each at most once */
const tried = new Set<string>();
let running: Promise<void> | null = null;
let again = false;
let paused = false;

/** tests: stop / restart the background measuring */
export function setLevelsBackfillPaused(p: boolean): void {
  paused = p;
}

/** tests: forget which ids were tried */
export function resetLevelsBackfill(): void {
  tried.clear();
}

/** measure every ready media with audio that has no levels yet (this store), in the background; resolves when done */
export function backfillLevels(): Promise<void> {
  if (!dbConfigured() || paused) return Promise.resolve();
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        again = false;
        for (;;) {
          if (paused) return;
          const skip = [...tried];
          const rows = await query<MediaRow>(
            `select * from media where store = $1 and status = 'ready' and has_audio and kind <> 'image' and audio_levels is null
                and not (id = any($2::uuid[])) order by created_at limit 1`,
            [storeId(), skip],
          );
          const row = rows[0];
          if (!row) break;
          tried.add(row.id);
          await measureRow(row);
        }
      } while (again);
    } catch (err) {
      console.warn("[media] measuring loudness stopped:", shortError(err));
    } finally {
      running = null;
    }
  })();
  return running;
}

async function measureRow(row: MediaRow): Promise<void> {
  let dir: string | null = null;
  let src: Awaited<ReturnType<typeof localObject>> | null = null;
  try {
    dir = await scratchDir(`levels-${row.id.slice(0, 8)}`);
    src = await localObject(row.original_key ?? mediaKeys.original(row.cut_id, row.id), Number(row.size));
    const levels = await measureLevels(src.path, { seconds: row.duration_seconds !== null ? Number(row.duration_seconds) : null, tmpDir: dir });
    await query("update media set audio_levels = $2 where id = $1 and audio_levels is null", [row.id, JSON.stringify(levels ?? { lufs: null, peak_db: null, mean_db: null })]);
  } catch (err) {
    console.warn(`[media] could not measure the loudness of ${row.id} (${row.name}):`, err instanceof CliError ? err.message : shortError(err));
  } finally {
    src?.release();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
