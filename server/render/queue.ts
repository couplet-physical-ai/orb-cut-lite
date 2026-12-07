/**
 * Renders (exports): ONE at a time on this server, persistent in the `renders` table.
 *
 * `startRender` snapshots the live doc into a `queued` row. The worker claims the oldest queued
 * row of its storage (FOR UPDATE SKIP LOCKED), pulls the ORIGINALS of only the media the range
 * uses (S3: into the capped local media cache, pinned while in use), writes doc.json + media.json
 * and runs `python -m cutrender render`; JSON-lines progress goes to `renders.progress` and the
 * cut's `jobs` map (~4/s). The MP4 and its manifest are uploaded, then the row is `ready` (or
 * `failed` with the renderer's message). Cancel = SIGTERM (the renderer removes its partial
 * files; nothing was uploaded yet, or the upload is deleted). At start, rows whose worker is gone
 * are requeued once, then failed ("server restarted"). Incremental export: the renderer keeps the
 * picture's encoded chunks in the cut's chunk cache (./chunks.ts) and renders only the chunks a change
 * touched; the row's `reused_frames` says how many frames came from it. A render may run for
 * stepTimeoutMs("render", renderWorkSeconds(…)) (8x real time at 1080p30 by default, more for a
 * bigger picture or the master preset; 10 min .. 12 h); then it is stopped and failed. Recording the outcome retries a DB blip and never throws: the loop goes on.
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { timeLabel } from "../../shared/capabilities/time";
import { chapterRange, normalizeDoc, sequenceDuration } from "../../shared/model/doc";
import { clipEnd, type CutDoc } from "../../shared/model/types";
import { RENDER_DONE, type CreateRenderRequest, type Render, type RenderProgress, type RenderStatus } from "../../shared/protocol/renders";
import { readCutDoc } from "../collab";
import { dbConfigured, maybeOne, query } from "../db";
import { apiError } from "../http";
import { storage } from "../storage";
import type { CachedFile } from "../media/filecache";
import { localObject } from "../media/files";
import { publishJob } from "../media/jobs";
import { mediaKeys, type MediaRow } from "../media/rows";
import { humanMs, stepTimeoutMs } from "../media/child";
import { ownerGone, scratchDir, shortError, storeId, sweepScratch, WORKER_ID } from "../media/util";
import { pruneRenderCache, renderCacheDir } from "./chunks";
import { CliError, runCli, type CliProgress, type RenderDone } from "./cli";
import { getRenderRow, renderKeys, toRender, type RenderRow } from "./rows";

const HEARTBEAT_MS = 3_000;

/** how much slower than `final` a preset renders, for its timeout (master: x264 slow, 1 thread at 4K on a 2 GB server) */
const PRESET_COST: Record<string, number> = { preview: 1, final: 1, master: 2.5 };

/**
 * The seconds of media a render stands for, for its timeout: its length, times its pixel rate over
 * 1080p30 when that is more (a 4K60 cut decodes, composites and encodes 8x the pixels a second),
 * times its preset's cost (PRESET_COST).
 */
export function renderWorkSeconds(frames: number, doc: { fps: number; width: number; height: number }, preset: string): number {
  const fps = doc.fps > 0 ? doc.fps : 30;
  const pixels = Math.max(1, (Math.max(1, doc.width) * Math.max(1, doc.height) * fps) / (1920 * 1080 * 30));
  return (Math.max(0, frames) / fps) * pixels * (PRESET_COST[preset] ?? 1);
}
const PROGRESS_MS = 250;
const MAX_ATTEMPTS = 2;

interface Running {
  rid: string;
  cutId: string;
  controller: AbortController;
  done: Promise<void>;
}

const running = new Map<string, Running>();
let started = false;
/** recovery and the startup prune: every entry to loop() waits for them, so neither races a render */
let ready: Promise<void> = Promise.resolve();
let busy = false;
let again = false;
let idleWaiters: (() => void)[] = [];
let paused = false;

/** tests: hold the queue (renders stay queued) or let it go again */
export function setRenderWorkerPaused(p: boolean): void {
  paused = p;
  if (!p) kickRender();
}

// ---------------------------------------------------------------- the range and its media

export interface RenderPlan {
  doc: CutDoc;
  start: number;
  end: number;
  /** media ids of clips on visible tracks that overlap the range */
  media: string[];
}

/** what a render of `doc` for `req` covers (400/422 when it covers nothing) */
export function planRender(raw: unknown, req: Pick<CreateRenderRequest, "chapter" | "start" | "end">): RenderPlan {
  const doc = normalizeDoc(raw);
  const total = sequenceDuration(doc);
  let start: number;
  let end: number;
  if (req.chapter) {
    const ch = doc.chapters.find((c) => c.id === req.chapter);
    if (!ch) throw apiError(400, `There is no chapter ${req.chapter} in this cut.`, { code: "bad_request" });
    const r = chapterRange(doc, ch);
    if (!r) throw apiError(422, `Chapter ${ch.name || ch.id} has no scenes to render.`, { code: "empty_range" });
    start = r.start;
    end = Math.min(r.end, total);
  } else {
    start = req.start ?? 0;
    end = Math.min(req.end ?? total, total);
  }
  if (!(end > start)) throw apiError(422, total ? "That range of the timeline has no frames." : "The timeline is empty: there is nothing to render.", { code: "empty_range" });
  const hidden = new Set(doc.tracks.filter((t) => t.hidden).map((t) => t.id));
  const media = new Set<string>();
  for (const c of doc.clips) {
    if (!c.media || hidden.has(c.track)) continue;
    if (c.start < end && clipEnd(c) > start) media.add(c.media);
  }
  return { doc, start, end, media: [...media] };
}

/** “name” (id) of the clips of `plan` that use media `mid` (at most 3 named) */
function clipsUsing(plan: Pick<RenderPlan, "doc" | "start" | "end">, mid: string): string {
  const hidden = new Set(plan.doc.tracks.filter((t) => t.hidden).map((t) => t.id));
  const used = plan.doc.clips.filter((c) => c.media === mid && !hidden.has(c.track) && c.start < plan.end && clipEnd(c) > plan.start);
  const names = used.slice(0, 3).map((c) => (c.name?.trim() ? `“${c.name.trim()}” (${c.id})` : c.id));
  return `clip${used.length === 1 ? "" : "s"} ${names.join(", ")}${used.length > 3 ? ` and ${used.length - 3} more` : ""}`;
}

/** the media rows a render needs; 409/422 when some are missing or not ready (naming the clips that use them) */
async function requireMediaReady(cutId: string, ids: string[], plan?: Pick<RenderPlan, "doc" | "start" | "end">): Promise<MediaRow[]> {
  if (!ids.length) return [];
  const rows = await query<MediaRow>("select * from media where cut_id = $1 and id::text = any($2::text[])", [cutId, ids]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = ids.filter((id) => !byId.has(id));
  const range = plan && (plan.start > 0 || plan.end < sequenceDuration(plan.doc)) ? ` between ${timeLabel(plan.start, plan.doc.fps)} and ${timeLabel(plan.end, plan.doc.fps)}` : "";
  if (missing.length) {
    const what = missing.map((id) => `media ${id}${plan ? ` (used by ${clipsUsing(plan, id)})` : ""}`).join("; ");
    throw apiError(422, `The timeline${range} uses media that is no longer in this cut's bin (deleted): ${what}. Delete those clips or point them at other media (set_clip media).`, { code: "media_missing", media: missing });
  }
  const notReady = rows.filter((r) => r.status !== "ready");
  if (notReady.length) {
    const what = notReady.map((r) => `“${r.name}” (${r.id}) is ${r.status}${r.status === "failed" && r.error ? ` (${r.error})` : ""}${plan ? `, used by ${clipsUsing(plan, r.id)}` : ""}`).join("; ");
    throw apiError(409, `Some media${range} is not ready yet: ${what}.`, { code: "media_not_ready", media: notReady.map((r) => r.id) });
  }
  return rows;
}

// ---------------------------------------------------------------- queueing

/** queue an export of the cut's live doc for `byEmail` (the caller checked the role) */
export async function startRender(cutId: string, byEmail: string, req: CreateRenderRequest): Promise<Render> {
  const raw = await readCutDoc(cutId);
  const plan = planRender(raw, req);
  await requireMediaReady(cutId, plan.media, plan);
  const useRange = !req.chapter && (req.start !== undefined || req.end !== undefined);
  const row = await maybeOne<RenderRow>(
    `insert into renders (cut_id, preset, chapter, start_frame, end_frame, doc, created_by, store)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [cutId, req.preset, req.chapter ?? null, useRange ? plan.start : null, useRange ? plan.end : null, JSON.stringify(raw), byEmail.toLowerCase(), storeId()],
  );
  const full = (await getRenderRow(row!.id))!;
  await publishJob(cutId, { id: full.id, kind: "render", label: `Queued · ${req.preset}`, done: 0, total: 0, unit: null, state: "queued", by: byEmail }, true);
  kickRender();
  return toRender(full);
}

/** start the worker (idempotent): recover rows of dead workers, then drain the queue */
export function startRenderWorker(): void {
  if (started || !dbConfigured()) return;
  started = true;
  ready = new Promise<void>((resolve) => setImmediate(resolve))
    .then(() => recoverRenders())
    .catch((err) => console.warn("[render] queue recovery failed:", (err as Error).message))
    .then(() => pruneChunks());
  kickRender();
}

export function kickRender(): void {
  if (!started) return startRenderWorker();
  ready.then(() => loop()).catch((err) => console.error("[render] queue stopped:", err));
}

/** tests: resolves when the worker has nothing left to do */
export function renderIdle(): Promise<void> {
  if (!busy) return Promise.resolve();
  return new Promise((r) => idleWaiters.push(r));
}

/** cancel a render: a queued one at once, a running one by SIGTERM (waits for it to stop) */
export async function cancelRender(rid: string): Promise<RenderRow | null> {
  const q = await maybeOne<{ cut_id: string; preset: string }>(
    `update renders set status = 'cancelled', cancel_requested = true, finished_at = now(), updated_at = now()
      where id = $1 and status = 'queued' returning cut_id, preset`,
    [rid],
  );
  if (q) {
    await publishJob(q.cut_id, { id: rid, kind: "render", label: `Cancelled · ${q.preset}`, done: 0, total: 0, unit: null, state: "cancelled" }, true);
    return getRenderRow(rid);
  }
  const r = running.get(rid);
  if (r) {
    r.controller.abort();
    await Promise.race([r.done, new Promise((res) => setTimeout(res, 20_000).unref())]);
  } else {
    // running on another server of this database: it sees the flag on its next heartbeat
    await query("update renders set cancel_requested = true, updated_at = now() where id = $1 and status in ('rendering', 'uploading')", [rid]);
  }
  return getRenderRow(rid);
}

/** keep the chunk cache under its cap (never throws: the cache is only an optimisation) */
async function pruneChunks(): Promise<void> {
  try {
    await pruneRenderCache();
  } catch (err) {
    console.warn("[render] chunk cache prune failed:", (err as Error).message);
  }
}

/** requeue (once) or fail renders whose worker is gone; runs when the worker starts */
export async function recoverRenders(): Promise<void> {
  await sweepScratch();
  const rows = await query<{ id: string; cut_id: string; preset: string; owner: string | null; heartbeat_at: Date | null; attempts: number; cancel_requested: boolean }>(
    "select id, cut_id, preset, owner, heartbeat_at, attempts, cancel_requested from renders where store = $1 and status in ('rendering', 'uploading')",
    [storeId()],
  );
  for (const r of rows) {
    if (running.has(r.id) || !ownerGone(r.owner, r.heartbeat_at, 60_000)) continue;
    await storage().delete(renderKeys.mp4(r.cut_id, r.id)).catch(() => {});
    await storage().delete(renderKeys.manifest(r.cut_id, r.id)).catch(() => {});
    if (r.cancel_requested) {
      await settle(r.id, r.owner, "cancelled", null);
      await publishJob(r.cut_id, { id: r.id, kind: "render", label: `Cancelled · ${r.preset}`, done: 0, total: 0, state: "cancelled" }, true);
    } else if (r.attempts < MAX_ATTEMPTS) {
      await query("update renders set status = 'queued', owner = null, pid = null, progress = null, updated_at = now() where id = $1 and owner is not distinct from $2", [r.id, r.owner]);
      await publishJob(r.cut_id, { id: r.id, kind: "render", label: `Queued again · ${r.preset} (the server restarted)`, done: 0, total: 0, state: "queued" }, true);
    } else {
      const error = "The server restarted during this render; start it again.";
      await settle(r.id, r.owner, "failed", error);
      await publishJob(r.cut_id, { id: r.id, kind: "render", label: `Failed · ${r.preset}`, done: 0, total: 0, state: "failed", error }, true);
    }
  }
}

async function settle(rid: string, owner: string | null, status: RenderStatus, error: string | null): Promise<void> {
  await query(
    `update renders set status = $3, error = $4, owner = null, pid = null, finished_at = now(), updated_at = now()
      where id = $1 and owner is not distinct from $2`,
    [rid, owner, status, error],
  );
}

/** settle from the worker: never throws (a DB blip is retried twice, then logged; restart recovery finishes the row) */
async function settleSafely(rid: string, status: RenderStatus, error: string | null): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await settle(rid, WORKER_ID, status, error);
    } catch (err) {
      if (attempt >= 3) {
        console.error(`[render] ${rid}: could not record it as ${status}:`, (err as Error).message);
        return;
      }
      await new Promise((r) => setTimeout(r, settleRetryMs * attempt));
    }
  }
}

let settleRetryMs = 500;

/** tests: how long settle retries wait (ms x attempt) */
export function setRenderSettleRetryMs(ms: number): void {
  settleRetryMs = ms;
}

async function claim(): Promise<RenderRow | null> {
  return maybeOne<RenderRow>(
    `update renders r set status = 'rendering', owner = $1, pid = null, heartbeat_at = now(), started_at = now(),
            attempts = r.attempts + 1, progress = null, error = null, updated_at = now()
      where r.id = (
        select id from renders where store = $2 and status = 'queued' and not cancel_requested
         order by created_at for update skip locked limit 1)
      returning r.*`,
    [WORKER_ID, storeId()],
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
        let row: RenderRow | null;
        try {
          row = await claim();
        } catch (err) {
          console.warn("[render] queue:", (err as Error).message);
          break;
        }
        if (!row) break;
        try {
          await runRender(row);
        } catch (err) {
          // runRender handles its own failures; this is the last line so the queue keeps going
          console.error(`[render] ${row.id}: worker error:`, err);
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

// ---------------------------------------------------------------- one render

async function runRender(row: RenderRow): Promise<void> {
  const controller = new AbortController();
  let finish!: () => void;
  const done = new Promise<void>((r) => (finish = r));
  running.set(row.id, { rid: row.id, cutId: row.cut_id, controller, done });
  let dir: string | null = null;
  const pins: CachedFile[] = [];
  const job = { id: row.id, kind: "render" as const, by: row.created_by };
  let progress: RenderProgress = { step: 1, steps: 1, label: "Preparing", done: 0, total: 0, unit: "files" };
  let lastProgressWrite = 0;
  const writeProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressWrite < PROGRESS_MS) return;
    lastProgressWrite = now;
    void query("update renders set progress = $2, heartbeat_at = now(), updated_at = now() where id = $1 and owner = $3", [row.id, JSON.stringify(progress), WORKER_ID]).catch(() => {});
    const label = `Rendering ${row.preset} · ${progress.step} of ${progress.steps} · ${progress.label}`;
    void publishJob(row.cut_id, { ...job, label, done: progress.done, total: progress.total, unit: progress.unit, state: "running" }, force);
  };
  const beat = setInterval(() => {
    void maybeOne<{ cancel_requested: boolean }>("update renders set heartbeat_at = now() where id = $1 and owner = $2 returning cancel_requested", [row.id, WORKER_ID])
      .then((r) => {
        if (!r || r.cancel_requested) controller.abort();
      })
      .catch(() => {});
  }, HEARTBEAT_MS);
  beat.unref();
  const mp4Key = renderKeys.mp4(row.cut_id, row.id);
  const manifestKey = renderKeys.manifest(row.cut_id, row.id);
  let uploaded = false;
  try {
    writeProgress(true);
    const plan = planRender(row.doc, { chapter: row.chapter ?? undefined, start: row.start_frame ?? undefined, end: row.end_frame ?? undefined });
    const media = await requireMediaReady(row.cut_id, plan.media, plan);
    dir = await scratchDir(`render-${row.id}`);

    // the originals the range uses, local (pinned)
    // sha256: the file's identity in the renderer's chunk keys (a re-upload of other bytes renders again)
    const table: Record<string, { path: string; kind: string; has_audio: boolean | null; name: string; sha256?: string }> = {};
    progress = { step: 1, steps: 2, label: "Fetching media", done: 0, total: media.length, unit: "files" };
    writeProgress(true);
    for (const m of media) {
      if (controller.signal.aborted) throw new CliError("cancelled", { cancelled: true });
      const f = await localObject(m.original_key ?? mediaKeys.original(m.cut_id, m.id), Number(m.size));
      pins.push(f);
      table[m.id] = { path: f.path, kind: m.kind, has_audio: m.has_audio, name: m.name, ...(m.sha256 ? { sha256: m.sha256 } : {}) };
      progress = { ...progress, done: progress.done + 1 };
      writeProgress();
    }
    const docPath = join(dir, "doc.json");
    const mediaPath = join(dir, "media.json");
    const outPath = join(dir, "out.mp4");
    const manPath = join(dir, "out.cut.json");
    await writeFile(docPath, JSON.stringify(row.doc));
    await writeFile(mediaPath, JSON.stringify(table));
    const cut = await maybeOne<{ name: string }>("select name from cuts where id = $1", [row.cut_id]);
    const args = renderArgs({ docPath, mediaPath, outPath, manPath, preset: row.preset, cutId: row.cut_id, title: cut?.name || "Orb Cut", chapter: row.chapter, start: row.start_frame, end: row.end_frame, planEnd: plan.end, docVersion: row.doc_version, chunkCache: renderCacheDir(row.cut_id) });

    let rendererSteps = 1;
    const timeoutMs = stepTimeoutMs("render", renderWorkSeconds(plan.end - plan.start, plan.doc, row.preset));
    const res = await runCli<RenderDone>("render", args, {
      signal: controller.signal,
      timeoutMs,
      tmpDir: dir,
      onSpawn: (pid) => void query("update renders set pid = $2 where id = $1", [row.id, pid]).catch(() => {}),
      onProgress: (p: CliProgress) => {
        rendererSteps = p.steps || 1;
        // our steps: the renderer's (mixing audio?, rendering), then uploading
        progress = { step: p.step ?? 1, steps: rendererSteps + 1, label: p.label, done: p.done, total: p.total, unit: p.unit };
        writeProgress(p.total > 0 && p.done >= p.total);
      },
      onWarning: (m) => console.warn(`[render] ${row.id}: ${m}`),
    });
    if (controller.signal.aborted) throw new CliError("cancelled", { cancelled: true });

    // upload
    await query("update renders set status = 'uploading', updated_at = now() where id = $1 and owner = $2", [row.id, WORKER_ID]);
    progress = { step: rendererSteps + 1, steps: rendererSteps + 1, label: "Uploading", done: 0, total: 0, unit: "bytes" };
    writeProgress(true);
    let manifest: unknown = null;
    try {
      manifest = JSON.parse(await readFile(manPath, "utf8"));
    } catch {
      /* the renderer always writes one; tolerate its absence */
    }
    uploaded = true;
    const put = await storage().putFile(mp4Key, outPath, { contentType: "video/mp4" });
    if (manifest) await storage().putFile(manifestKey, manPath, { contentType: "application/json" });
    if (controller.signal.aborted) throw new CliError("cancelled", { cancelled: true });
    progress = { ...progress, done: put.size, total: put.size };
    const ok = await maybeOne<{ id: string }>(
      `update renders set status = 'ready', storage_key = $2, manifest_key = $3, manifest = $4, size = $5, duration_frames = $6,
              fps = $7, width = $8, height = $9, progress = $10, audio_levels = $12, reused_frames = $13, finished_at = now(), updated_at = now(), owner = null, pid = null
        where id = $1 and owner = $11 returning id`,
      [row.id, mp4Key, manifest ? manifestKey : null, manifest ? JSON.stringify(manifest) : null, put.size, res.frames, res.fps, res.width, res.height, JSON.stringify(progress), WORKER_ID, res.audio_levels ? JSON.stringify(res.audio_levels) : null, typeof res.reused_frames === "number" ? res.reused_frames : null],
    );
    if (!ok) {
      // the row went away (the cut was deleted)
      await deleteOutputs(mp4Key, manifestKey);
      return;
    }
    const reused = typeof res.reused_frames === "number" && res.reused_frames > 0 ? ` · ${res.reused_frames} of ${res.frames} frames reused` : "";
    await publishJob(row.cut_id, { ...job, label: `Rendered · ${row.preset}${reused}`, done: res.frames, total: res.frames, unit: "frames", state: "done" }, true);
  } catch (err) {
    if (uploaded) await deleteOutputs(mp4Key, manifestKey);
    const isCancel = controller.signal.aborted || (err instanceof CliError && err.cancelled);
    if (isCancel) {
      await settleSafely(row.id, "cancelled", null);
      await publishJob(row.cut_id, { ...job, label: `Cancelled · ${row.preset}`, done: progress.done, total: progress.total, unit: progress.unit, state: "cancelled" }, true);
    } else {
      const timedOut = err instanceof CliError && err.timeout;
      const error = timedOut ? `The render took too long (over ${humanMs(err.opts.timeoutMs ?? 0)}) and was stopped.` : err instanceof CliError ? err.message : shortError(err);
      if (!(err instanceof CliError) && !(err as { status?: number }).status) console.error(`[render] ${row.id} failed:`, err);
      await settleSafely(row.id, "failed", error);
      await publishJob(row.cut_id, { ...job, label: `Failed · ${row.preset}`, done: progress.done, total: progress.total, unit: progress.unit, state: "failed", error }, true);
    }
  } finally {
    clearInterval(beat);
    for (const p of pins) p.release();
    if (dir) await rm(dir, { recursive: true, force: true }).catch((err) => console.warn(`[render] ${row.id}: could not remove its scratch:`, (err as Error).message));
    await pruneChunks();
    running.delete(row.id);
    finish();
  }
}

/**
 * The renderer's arguments. Values that come from users (the cut's name, a chapter id) use the
 * `--opt=value` form so a value starting with "-" is never read as an option.
 */
export function renderArgs(a: {
  docPath: string;
  mediaPath: string;
  outPath: string;
  manPath: string;
  preset: string;
  cutId: string;
  title: string;
  chapter?: string | null;
  start?: number | null;
  end?: number | null;
  planEnd: number;
  docVersion?: number | null;
  /** the cut's chunk cache (incremental export), null: off */
  chunkCache?: string | null;
}): string[] {
  const args = [`--doc=${a.docPath}`, `--media=${a.mediaPath}`, `--out=${a.outPath}`, `--manifest=${a.manPath}`, `--preset=${a.preset}`, `--cut-id=${a.cutId}`, `--title=${a.title}`];
  if (a.chapter) args.push(`--chapter=${a.chapter}`);
  else if ((a.start ?? null) !== null || (a.end ?? null) !== null) args.push(`--start=${a.start ?? 0}`, `--end=${a.end ?? a.planEnd}`);
  if (a.docVersion !== null && a.docVersion !== undefined) args.push(`--doc-version=${a.docVersion}`);
  if (a.chunkCache) args.push(`--chunk-cache=${a.chunkCache}`);
  return args;
}

async function deleteOutputs(mp4Key: string, manifestKey: string): Promise<void> {
  await storage().delete(mp4Key).catch(() => {});
  await storage().delete(manifestKey).catch(() => {});
}

export function isDone(status: RenderStatus): boolean {
  return RENDER_DONE.includes(status);
}
