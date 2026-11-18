/**
 * The media processing queue: ONE job at a time on this server, persistent in the `media` table.
 *
 *   phase 1 (status `processing`): probe -> poster -> peaks + loudness -> row `ready` (or `failed` + error)
 *   phase 2 (video, proxy_status `queued`): the short-GOP edit proxy -> `proxy_status` ready/failed
 *
 * Every phase-1 job runs before any proxy, so new uploads become usable quickly even while a long
 * proxy waits. A worker claims a row with FOR UPDATE SKIP LOCKED and records itself in `owner`
 * (rows of another storage are never taken, see util.storeId). At start, rows whose owner is gone
 * are requeued (3 attempts, then failed). There is no polling: an upload kicks the worker, and the
 * worker keeps going until the queue is empty. Live progress goes to the cut's `jobs` map.
 * Every step has a timeout scaled to the media's length (child.ts `stepTimeoutMs`); a step that
 * runs over is stopped (its whole process group) and the job fails with "took too long". Nothing
 * here may reject unhandled: a job's failure (even of its scratch directory or of the DB) fails
 * that job and the loop goes on.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { POSTER_MAX_BYTES } from "../../shared/protocol/media";
import { readCutDoc } from "../collab";
import { dbConfigured, maybeOne, query } from "../db";
import { storage } from "../storage";
import { CliError, runCli, type ProbeResult, type ProxyDone } from "../render/cli";
import { humanMs, stepTimeoutMs } from "./child";
import { localObject } from "./files";
import { publishJob } from "./jobs";
import type { AudioLevels } from "../../shared/model/types";
import { backfillLevels, measureLevels } from "./levels";
import { startPlaceholderSweeper } from "./upload";
import { computePeaks } from "./peaks";
import { mediaKeys, type MediaRow } from "./rows";
import { ownerGone, scratchDir, shortError, storeId, sweepScratch, WORKER_ID } from "./util";

const MAX_ATTEMPTS = 3;
const HEARTBEAT_MS = 10_000;

interface Running {
  mid: string;
  controller: AbortController;
  done: Promise<void>;
  finish: () => void;
}

/** jobs of this worker, from the moment their row is claimed until the job has stopped */
const running = new Map<string, Running>();
/** the claim in flight; it settles only after a claimed row is in `running` */
let claiming: Promise<unknown> | null = null;
/** rows being removed (`cancelMediaJob`): this worker never claims them again */
const fenced = new Set<string>();
let started = false;
let busy = false;
let again = false;
let idleWaiters: (() => void)[] = [];
let paused = false;

/** tests: hold the queue (jobs stay queued) or let it go again */
export function setMediaWorkerPaused(p: boolean): void {
  paused = p;
  if (!p) kickMedia();
}

/** start the worker (idempotent): recover rows of dead workers, then drain the queue */
export function startMediaWorker(): void {
  if (started || !dbConfigured()) return;
  started = true;
  setImmediate(() => {
    void recover()
      .catch((err) => console.warn("[media] queue recovery failed:", (err as Error).message))
      .then(() => {
        // media processed before loudness was measured (migrations/0007): measured in the background
        void backfillLevels();
        // MCP / CLI upload placeholders that never got their bytes (FIXES item 15)
        startPlaceholderSweeper();
        return loop();
      })
      .catch((err) => console.error("[media] queue stopped:", err));
  });
}

/** there is new work: run it (starts the worker when needed) */
export function kickMedia(): void {
  if (!started) return startMediaWorker();
  loop().catch((err) => console.error("[media] queue stopped:", err));
}

/**
 * The media `mid` is being removed: keep the worker from claiming it again, cancel its job if one
 * runs (or is being claimed right now) and wait for that job to stop, so whatever the job
 * publishes lands before the caller's "Removed". (A claim in flight used to be missed: the job
 * then ran on the deleted row and published "Failed" after "Removed".)
 */
export async function cancelMediaJob(mid: string, waitMs = 15_000): Promise<void> {
  fenced.add(mid);
  setTimeout(() => fenced.delete(mid), 10 * 60_000).unref();
  // a claim in flight may be taking this very row: once it settles, its row is in `running`
  if (claiming) await claiming.catch(() => {});
  const r = running.get(mid);
  if (!r) return;
  r.controller.abort();
  await Promise.race([r.done, new Promise((res) => setTimeout(res, waitMs).unref())]);
}

/** tests: resolves when the worker has nothing left to do */
export function mediaIdle(): Promise<void> {
  if (!busy) return Promise.resolve();
  return new Promise((r) => idleWaiters.push(r));
}

async function recover(): Promise<void> {
  await sweepScratch();
  const store = storeId();
  const rows = await query<{ id: string; owner: string | null; heartbeat_at: Date | null; attempts: number; status: string }>(
    "select id, owner, heartbeat_at, attempts, status from media where store = $1 and owner is not null",
    [store],
  );
  for (const r of rows) {
    if (running.has(r.id) || !ownerGone(r.owner, r.heartbeat_at)) continue;
    if (r.attempts >= MAX_ATTEMPTS) {
      await query(
        `update media set owner = null, updated_at = now(),
            status = case when status = 'processing' then 'failed' else status end,
            error = case when status = 'processing' then 'Processing stopped repeatedly (the server restarted while working on it).' else error end,
            proxy_status = case when proxy_status = 'processing' then 'failed' else proxy_status end,
            proxy_error = case when proxy_status = 'processing' then 'The proxy stopped repeatedly (the server restarted while making it).' else proxy_error end
          where id = $1 and owner = $2`,
        [r.id, r.owner],
      );
    } else {
      await query(`update media set owner = null, proxy_status = case when proxy_status = 'processing' then 'queued' else proxy_status end where id = $1 and owner = $2`, [r.id, r.owner]);
    }
  }
  // uploads cut off by a restart long ago never finish
  await query(
    `update media set status = 'failed', error = 'The upload did not finish. Upload the file again.', updated_at = now()
      where store = $1 and status = 'uploading' and updated_at < now() - interval '6 hours'`,
    [store],
  );
}

async function claim(): Promise<MediaRow | null> {
  const p = claimRow().then((row) => {
    if (row) track(row);
    return row;
  });
  claiming = p;
  try {
    return await p;
  } finally {
    if (claiming === p) claiming = null;
  }
}

/** a claimed row's job: cancellable (and awaited by `cancelMediaJob`) from now on */
function track(row: MediaRow): Running {
  let finish!: () => void;
  const done = new Promise<void>((r) => (finish = r));
  const r: Running = { mid: row.id, controller: new AbortController(), done, finish };
  running.set(row.id, r);
  return r;
}

function claimRow(): Promise<MediaRow | null> {
  return maybeOne<MediaRow>(
    `update media m set owner = $1, heartbeat_at = now(), attempts = m.attempts + 1,
            proxy_status = case when m.status = 'ready' then 'processing' else m.proxy_status end,
            updated_at = now()
      where m.id = (
        select id from media
         where store = $2 and owner is null and (status = 'processing' or (status = 'ready' and proxy_status = 'queued'))
           and not (id = any($3::uuid[]))
         order by (status = 'processing') desc, queued_at nulls last, created_at
         for update skip locked
         limit 1)
      returning m.*`,
    [WORKER_ID, storeId(), [...fenced]],
  );
}

async function loop(): Promise<void> {
  if (paused) return;
  if (busy) {
    again = true;
    return;
  }
  busy = true;
  try {
    do {
      again = false;
      while (!paused) {
        let row: MediaRow | null;
        try {
          row = await claim();
        } catch (err) {
          console.warn("[media] queue:", (err as Error).message);
          break;
        }
        if (!row) break;
        try {
          await runJob(row);
        } catch (err) {
          // runJob handles its own failures; this is the last line so the queue keeps going
          console.error(`[media] job ${row.id}: worker error:`, err);
        }
      }
    } while (again);
  } finally {
    busy = false;
    const w = idleWaiters;
    idleWaiters = [];
    for (const r of w) r();
  }
}

async function runJob(row: MediaRow): Promise<void> {
  const { controller, finish } = running.get(row.id) ?? track(row);
  const beat = setInterval(() => {
    void maybeOne<{ id: string }>("update media set heartbeat_at = now() where id = $1 and owner = $2 returning id", [row.id, WORKER_ID])
      .then((r) => {
        if (!r) controller.abort(); // deleted under us
      })
      .catch(() => {});
  }, HEARTBEAT_MS);
  beat.unref();
  let tmp: string | null = null;
  try {
    // being removed (cancelled between the claim and here): nothing to do, nothing to publish
    if (controller.signal.aborted) return;
    // inside the try: a full or unwritable WORK_DIR (ENOSPC, EACCES) fails this job, not the process
    try {
      tmp = await scratchDir(`media-${row.id.slice(0, 8)}`);
    } catch (err) {
      console.error(`[media] job ${row.id}: no scratch directory:`, err);
      const code = (err as NodeJS.ErrnoException).code ?? "error";
      throw new Error(`The server's work disk is full or not writable right now (${code}). Upload the file again later.`, { cause: err });
    }
    if (row.status === "processing") await processMedia(row, tmp, controller.signal);
    else await makeProxy(row, tmp, controller.signal);
  } catch (err) {
    // never leave a claimable row behind (the loop would take it again at once)
    console.error(`[media] job ${row.id} crashed:`, err);
    if (row.status === "processing") await fail(row, shortError(err)).catch(() => {});
    else await proxyFailed(row, shortError(err)).catch(() => {});
  } finally {
    clearInterval(beat);
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch((err) => console.warn(`[media] job ${row.id}: could not remove its scratch:`, (err as Error).message));
    await query("update media set owner = null, heartbeat_at = null where id = $1 and owner = $2", [row.id, WORKER_ID]).catch(() => {});
    running.delete(row.id);
    finish();
  }
}

/** the claimed row is still there and still this worker's */
async function stillMine(row: MediaRow): Promise<boolean> {
  return !!(await maybeOne<{ id: string }>("select id from media where id = $1 and owner = $2", [row.id, WORKER_ID]));
}

const cancelled = (signal: AbortSignal) => {
  if (signal.aborted) throw new Error("cancelled");
};

// ---------------------------------------------------------------- phase 1: probe, poster, peaks

async function processMedia(row: MediaRow, tmp: string, signal: AbortSignal): Promise<void> {
  const label = (what: string) => `${what} · ${row.name}`;
  const job = { id: row.id, kind: "media" as const, unit: null, by: row.created_by };
  // removed under us (by anything but cancelMediaJob, which waits for the job): no "Processing" after its "Removed"
  if (!(await stillMine(row))) return;
  await publishJob(row.cut_id, { ...job, label: label("Processing"), done: 0, total: 3, state: "running" }, true);
  let src;
  try {
    src = await localObject(row.original_key ?? mediaKeys.original(row.cut_id, row.id), Number(row.size));
  } catch (err) {
    return fail(row, shortError(err));
  }
  try {
    // probe
    let pr: ProbeResult;
    try {
      pr = await runCli<ProbeResult>("probe", [src.path], { signal, timeoutMs: stepTimeoutMs("probe", null), tmpDir: tmp });
    } catch (err) {
      if (signal.aborted) return await fail(row, "cancelled");
      if (err instanceof CliError && err.timeout) return await fail(row, `Reading this file took too long (over ${humanMs(err.opts.timeoutMs ?? 0)}); it was stopped.`);
      return await fail(row, `This file can't be read as video, audio or an image (${shortError(err, 300)}).`);
    }
    cancelled(signal);
    const kind = pr.kind;
    let fps: number | null = kind === "image" ? null : pr.fps;
    let frames: number | null = kind === "image" ? null : pr.duration_frames;
    if (kind === "audio") {
      // audio counts in the cut's frames (shared/protocol/media.ts)
      const docFps = await readCutDoc(row.cut_id)
        .then((d) => (typeof d.fps === "number" && d.fps > 0 ? d.fps : 30))
        .catch(() => 30);
      fps = docFps;
      frames = Math.round((pr.duration_seconds || 0) * docFps);
    }
    await query(
      `update media set kind = $2, duration_frames = $3, fps = $4, width = $5, height = $6, has_audio = $7,
              duration_seconds = $8, codec = $9, probe = $10, updated_at = now() where id = $1`,
      [row.id, kind, frames, fps, pr.width, pr.height, !!pr.has_audio, pr.duration_seconds ?? null, pr.codec, JSON.stringify(pr)],
    );
    await publishJob(row.cut_id, { ...job, label: label("Making a poster"), done: 1, total: 3, state: "running" });

    // poster (best effort)
    let posterKey: string | null = null;
    try {
      const out = join(tmp, "poster.jpg");
      await runCli("poster", [src.path, `--out=${out}`, `--max-bytes=${POSTER_MAX_BYTES}`, "--width=480"], { signal, timeoutMs: stepTimeoutMs("poster", pr.duration_seconds), tmpDir: tmp });
      cancelled(signal);
      posterKey = mediaKeys.poster(row.cut_id, row.id);
      await storage().putFile(posterKey, out, { contentType: "image/jpeg" });
    } catch (err) {
      if (signal.aborted) return;
      posterKey = null;
      console.warn(`[media] no poster for ${row.id} (${row.name}):`, shortError(err));
    }
    await publishJob(row.cut_id, { ...job, label: label("Reading the sound"), done: 2, total: 3, state: "running" });

    // peaks (null for media without sound)
    let peaksKey: string | null = null;
    let peaksMeta: Record<string, unknown> | null = { has_audio: false, buckets: 0, per_second: 120, duration: pr.duration_seconds || 0 };
    if (kind !== "image" && pr.has_audio) {
      try {
        const out = join(tmp, "peaks.bin");
        const p = await computePeaks(src.path, out, { signal, timeoutMs: stepTimeoutMs("peaks", pr.duration_seconds) });
        cancelled(signal);
        peaksKey = mediaKeys.peaks(row.cut_id, row.id);
        await storage().putFile(peaksKey, out, { contentType: "application/octet-stream" });
        peaksMeta = { has_audio: true, ...p };
      } catch (err) {
        if (signal.aborted) return;
        peaksKey = null;
        peaksMeta = null;
        console.warn(`[media] no peaks for ${row.id} (${row.name}):`, shortError(err));
      }
    }
    // loudness (best effort; null: measured later by the backfill, levels.ts)
    let levels: AudioLevels | null = null;
    if (kind !== "image" && pr.has_audio) {
      try {
        levels = (await measureLevels(src.path, { seconds: pr.duration_seconds, signal, tmpDir: tmp })) ?? { lufs: null, peak_db: null, mean_db: null };
      } catch (err) {
        if (signal.aborted) return;
        console.warn(`[media] no loudness for ${row.id} (${row.name}):`, shortError(err));
      }
    }
    cancelled(signal);
    const proxy = kind === "video" ? "queued" : "none";
    const updated = await maybeOne<MediaRow>(
      `update media set status = 'ready', error = null, poster_key = $2, peaks_key = $3, peaks_meta = $4,
              proxy_status = $5, audio_levels = $6, queued_at = now(), updated_at = now()
        where id = $1 and status = 'processing' returning *`,
      [row.id, posterKey, peaksKey, peaksMeta ? JSON.stringify(peaksMeta) : null, proxy, levels ? JSON.stringify(levels) : null],
    );
    if (!updated) return;
    await publishJob(row.cut_id, { ...job, label: label(kind === "video" ? "Ready, proxy next" : "Ready"), done: 3, total: 3, state: "done" });
  } catch (err) {
    if (signal.aborted) return;
    await fail(row, shortError(err));
  } finally {
    src.release();
  }
}

async function fail(row: MediaRow, error: string): Promise<void> {
  if (error === "cancelled") return;
  const failed = await maybeOne<{ id: string }>("update media set status = 'failed', error = $2, updated_at = now() where id = $1 and status = 'processing' returning id", [row.id, error]);
  // removed (or settled) meanwhile: its state is someone else's to publish
  if (!failed) return;
  await publishJob(row.cut_id, { id: row.id, kind: "media", label: `Failed · ${row.name}`, done: 0, total: 0, state: "failed", error, by: row.created_by });
}

// ---------------------------------------------------------------- phase 2: the edit proxy

async function makeProxy(row: MediaRow, tmp: string, signal: AbortSignal): Promise<void> {
  const job = { id: row.id, kind: "media" as const, label: `Making proxy · ${row.name}`, by: row.created_by };
  if (!(await stillMine(row))) return;
  await publishJob(row.cut_id, { ...job, done: 0, total: row.duration_frames ?? 0, unit: "frames", state: "running" }, true);
  let src;
  try {
    src = await localObject(row.original_key ?? mediaKeys.original(row.cut_id, row.id), Number(row.size));
  } catch (err) {
    return proxyFailed(row, shortError(err));
  }
  try {
    const out = join(tmp, "proxy.mp4");
    const seconds = row.duration_seconds !== null ? Number(row.duration_seconds) : row.duration_frames && row.fps ? row.duration_frames / row.fps : null;
    const res = await runCli<ProxyDone>("proxy", [src.path, `--out=${out}`], {
      signal,
      timeoutMs: stepTimeoutMs("proxy", seconds),
      tmpDir: tmp,
      onProgress: (p) => void publishJob(row.cut_id, { ...job, done: p.done, total: p.total, unit: "frames", state: "running" }),
    });
    cancelled(signal);
    const key = mediaKeys.proxy(row.cut_id, row.id);
    await storage().putFile(key, out, { contentType: "video/mp4" });
    if (signal.aborted) {
      await storage().delete(key).catch(() => {});
      return;
    }
    const info = { frames: res.frames, width: res.width, height: res.height, fps: res.fps, fps_fraction: res.fps_fraction, has_audio: res.has_audio, seconds: res.seconds };
    const updated = await maybeOne<{ id: string }>(
      "update media set proxy_status = 'ready', proxy_key = $2, proxy_info = $3, proxy_error = null, updated_at = now() where id = $1 returning id",
      [row.id, key, JSON.stringify(info)],
    );
    if (!updated) {
      await storage().delete(key).catch(() => {});
      return;
    }
    await publishJob(row.cut_id, { ...job, label: `Proxy ready · ${row.name}`, done: res.frames, total: res.frames, unit: "frames", state: "done" });
  } catch (err) {
    if (signal.aborted) return;
    await proxyFailed(row, err instanceof CliError && err.timeout ? `Making the edit proxy took too long (over ${humanMs(err.opts.timeoutMs ?? 0)}); it was stopped.` : shortError(err));
  } finally {
    src.release();
  }
}

async function proxyFailed(row: MediaRow, error: string): Promise<void> {
  const failed = await maybeOne<{ id: string }>("update media set proxy_status = 'failed', proxy_error = $2, updated_at = now() where id = $1 returning id", [row.id, error]);
  if (!failed) return; // removed meanwhile
  await publishJob(row.cut_id, { id: row.id, kind: "media", label: `Proxy failed · ${row.name}`, done: 0, total: 0, state: "failed", error, by: row.created_by });
}
