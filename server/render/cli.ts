/**
 * The renderer CLI (renderer/README.md): `python -m cutrender <command> ...` with
 * PYTHONPATH=rendererDir. stdout is JSON lines (progress / warning events, then one result line);
 * stderr is for humans (kept for logs); exit 0 ok, 1 error event, 2 usage, 130 cancelled.
 * Cancel = SIGTERM (the renderer kills its ffmpeg children and removes partial output), with a
 * SIGKILL of its whole process group if it has not exited 10 s later. The renderer leads its own
 * process group and sees only the allowlisted environment (server/media/child.ts); its TMPDIR is
 * the job's scratch directory (`tmpDir`) or WORK_DIR/pytmp/<pid>. When it exits, whatever is left
 * of its group (an ffmpeg it started) is SIGKILLed.
 */
import { mkdirSync } from "node:fs";
import { delimiter } from "node:path";
import { createInterface } from "node:readline";
import type { AudioLevels } from "../../shared/model/types";
import { config } from "../config";
import { childEnv, humanMs, killGroup, spawnChild } from "../media/child";

export interface CliProgress {
  event: "progress";
  label: string;
  done: number;
  total: number;
  unit: "frames" | "bytes" | "files" | "permille";
  step: number | null;
  steps: number;
}

export interface CliOptions {
  /** cancel: SIGTERM the process */
  signal?: AbortSignal;
  /** SIGTERM after this many ms (the result is a `timeout` CliError) */
  timeoutMs?: number;
  onProgress?: (p: CliProgress) => void;
  onWarning?: (message: string) => void;
  /** called with the child's pid once it started */
  onSpawn?: (pid: number) => void;
  cwd?: string;
  /** the renderer's TMPDIR (a job's scratch directory); default WORK_DIR/pytmp/<pid> */
  tmpDir?: string;
  /** after a cancel/timeout SIGTERM, SIGKILL the group this much later (default 10 s) */
  killAfterMs?: number;
}

export class CliError extends Error {
  constructor(
    message: string,
    readonly opts: { cancelled?: boolean; timeout?: boolean; timeoutMs?: number; problems?: string[]; code?: number | null; stderr?: string } = {},
  ) {
    super(message);
    this.name = "CliError";
  }
  get cancelled(): boolean {
    return !!this.opts.cancelled;
  }
  get timeout(): boolean {
    return !!this.opts.timeout;
  }
}

const KILL_AFTER_MS = 10_000;

/** the python the renderer runs on (OCL_PYTHON, else PYTHON, else python3) */
export function pythonBin(): string {
  return process.env.OCL_PYTHON?.trim() || process.env.PYTHON?.trim() || config.python;
}

/** run one CLI command; resolves with its last JSON line (the result), rejects with a CliError */
export function runCli<T = Record<string, unknown>>(command: string, args: string[], opts: CliOptions = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new CliError("cancelled", { cancelled: true }));
    let env: NodeJS.ProcessEnv;
    try {
      if (opts.tmpDir) mkdirSync(opts.tmpDir, { recursive: true });
      env = childEnv({ PYTHONPATH: [config.rendererDir, process.env.PYTHONPATH].filter(Boolean).join(delimiter), PYTHONUNBUFFERED: "1", ...(opts.tmpDir ? { TMPDIR: opts.tmpDir } : {}) });
    } catch (err) {
      console.error("[renderer] could not prepare its temp directory:", err);
      return reject(new CliError(`could not prepare the renderer's temp directory (${(err as NodeJS.ErrnoException).code ?? "error"})`));
    }
    const child = spawnChild(pythonBin(), ["-m", "cutrender", command, ...args], { env, cwd: opts.cwd });
    let last: Record<string, unknown> | unknown[] | null = null;
    let stderr = "";
    let why: "cancelled" | "timeout" | null = null;
    let killer: NodeJS.Timeout | null = null;
    let settled = false;

    const stop = (reason: "cancelled" | "timeout") => {
      if (why || child.exitCode !== null) return;
      why = reason;
      // the renderer first (it stops its ffmpeg children and removes partial files), then everything
      child.kill("SIGTERM");
      killer = setTimeout(() => killGroup(child.pid), opts.killAfterMs ?? KILL_AFTER_MS);
      killer.unref();
    };
    const onAbort = () => stop("cancelled");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = opts.timeoutMs ? setTimeout(() => stop("timeout"), opts.timeoutMs) : null;
    if (child.pid) opts.onSpawn?.(child.pid);

    createInterface({ input: child.stdout! }).on("line", (line) => {
      const text = line.trim();
      if (!text) return;
      let ev: unknown;
      try {
        ev = JSON.parse(text);
      } catch {
        stderr = `${stderr}${text}\n`.slice(-8192);
        return;
      }
      const e = ev as { event?: string; message?: string };
      if (e && typeof e === "object" && !Array.isArray(e) && e.event === "progress") {
        try {
          opts.onProgress?.(ev as CliProgress);
        } catch (err) {
          console.warn("[renderer] progress handler failed:", (err as Error).message);
        }
      } else if (e && typeof e === "object" && !Array.isArray(e) && e.event === "warning") {
        try {
          opts.onWarning?.(String(e.message ?? ""));
        } catch (err) {
          console.warn("[renderer] warning handler failed:", (err as Error).message);
        }
      } else last = ev as Record<string, unknown>;
    });
    child.stderr!.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-8192);
    });

    const finish = (err: CliError | null, value?: T) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killer) clearTimeout(killer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(value as T);
    };

    child.on("error", (err) => finish(new CliError(`could not start the renderer (${pythonBin()}): ${err.message}`, { stderr })));
    child.on("close", (code, sig) => {
      const lastObj = last && !Array.isArray(last) ? (last as { event?: string; message?: string; cancelled?: boolean; problems?: string[] }) : null;
      if (why === "timeout") return finish(new CliError(`the renderer took too long (${command}, over ${humanMs(opts.timeoutMs ?? 0)})`, { timeout: true, timeoutMs: opts.timeoutMs, code, stderr }));
      if (code === 130 || why === "cancelled" || lastObj?.cancelled) return finish(new CliError("cancelled", { cancelled: true, code, stderr }));
      if (code === 0 && last !== null) return finish(null, last as T);
      if (lastObj?.event === "error") return finish(new CliError(String(lastObj.message ?? "the renderer failed"), { code, problems: lastObj.problems, stderr }));
      // stderr (a traceback, paths) is for the server log, never for the client
      if (stderr.trim()) console.warn(`[renderer] ${command} exited ${code ?? sig}:\n${stderr.trim().slice(-2000)}`);
      finish(new CliError(`the renderer failed (${command}, exit ${code ?? sig})`, { code, stderr }));
    });
  });
}

export interface ProbeResult {
  kind: "video" | "image" | "audio";
  mime: string;
  duration_frames: number;
  fps: number | null;
  width: number | null;
  height: number | null;
  has_audio: boolean;
  has_video: boolean;
  duration_seconds: number;
  codec: string | null;
  format: string | null;
}

export interface ProxyDone {
  event: "done";
  path: string;
  frames: number;
  width: number;
  height: number;
  fps: number;
  fps_fraction: string;
  has_audio: boolean;
  seconds: number;
}

export interface RenderDone {
  event: "done";
  path: string;
  manifest: string;
  frames: number;
  width: number;
  height: number;
  fps: number;
  seconds: number;
  preset: string;
  range: [number, number];
  chapters: number;
  scenes: number;
  /** the mix's measured loudness (null when it could not be measured) */
  audio_levels?: AudioLevels | null;
  /** cut-lite (incremental export): frames rendered now / taken from the chunk cache, and the chunks */
  rendered_frames?: number;
  reused_frames?: number;
  chunks?: number;
  chunks_reused?: number;
}

/** `levels FILE`: the measured loudness of a file's audio */
export interface LevelsResult {
  audio_levels: AudioLevels | null;
  has_audio: boolean;
}

export interface FrameDone {
  event: "done";
  path: string;
  frame: number;
  width: number;
  height: number;
  in_sequence: boolean;
  layers: number;
  seconds: number;
}
