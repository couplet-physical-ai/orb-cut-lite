/**
 * Small shared pieces of the media and render workers: a concurrency limiter, an in-memory LRU,
 * the ffmpeg binary, free disk space, this process's worker identity and the storage identity
 * that partitions job rows (see migrations/0003_media.sql).
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, statfs } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { config } from "../config";
import { storage } from "../storage";
import { workPaths } from "../workdir";

// ---------------------------------------------------------------- concurrency

/** at most `n` tasks at once; the rest wait in order */
export class Limiter {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(readonly n: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.n) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  get busy(): number {
    return this.active;
  }
}

/** one in-flight promise per key: concurrent callers for the same key share it */
export class Singleflight<T> {
  private inflight = new Map<string, Promise<T>>();
  do(key: string, fn: () => Promise<T>): Promise<T> {
    const have = this.inflight.get(key);
    if (have) return have;
    const p = fn().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}

/** an in-memory LRU of buffers capped by count and bytes */
export class BufferLru {
  private map = new Map<string, Buffer>();
  private bytes = 0;
  constructor(
    readonly maxEntries: number,
    readonly maxBytes: number,
  ) {}

  get(key: string): Buffer | undefined {
    const v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: string, v: Buffer): void {
    const old = this.map.get(key);
    if (old) {
      this.bytes -= old.length;
      this.map.delete(key);
    }
    if (v.length > this.maxBytes) return;
    this.map.set(key, v);
    this.bytes += v.length;
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const first = this.map.keys().next().value as string;
      this.bytes -= this.map.get(first)!.length;
      this.map.delete(first);
    }
  }

  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }

  get size(): number {
    return this.map.size;
  }
}

// ---------------------------------------------------------------- tools

let ffmpegPath: string | null = null;

/** ffmpeg: ORB_FFMPEG, else `ffmpeg` on PATH, else the usual install places (same order as the renderer) */
export function ffmpegBin(): string {
  if (ffmpegPath) return ffmpegPath;
  const env = process.env.ORB_FFMPEG?.trim();
  if (env) return (ffmpegPath = env);
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, "ffmpeg"))) return (ffmpegPath = join(dir, "ffmpeg"));
  }
  for (const p of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) if (existsSync(p)) return (ffmpegPath = p);
  return (ffmpegPath = "ffmpeg");
}

/** ffprobe beside the ffmpeg in use */
export function ffprobeBin(): string {
  const ff = ffmpegBin();
  return ff.includes("/") ? join(dirname(ff), "ffprobe") : "ffprobe";
}

/** bytes free for this process on the filesystem holding `dir` (created when missing); null when unknown */
export async function freeBytes(dir: string): Promise<number | null> {
  try {
    await mkdir(dir, { recursive: true });
    const s = await statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/** a positive integer from the environment (bytes, counts), else the default */
export function envInt(name: string, dflt: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt;
}

/** a positive number from the environment (fractions allowed), else the default */
export function envNum(name: string, dflt: number): number {
  const raw = process.env[name]?.trim();
  const v = raw ? Number(raw) : NaN;
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

// ---------------------------------------------------------------- scratch directories

/** true when a process with this pid exists (any user) */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** WORK_DIR/tmp: per-job scratch directories, named `<pid>-<what>-<random>` */
export function scratchRoot(): string {
  return workPaths().tmp;
}

/** scratch directory names this process made (a container restarts with the same pid: the rest is a dead boot's) */
const madeHere = new Set<string>();

/** a fresh scratch directory for one job (remove it when the job ends) */
export async function scratchDir(what: string): Promise<string> {
  await mkdir(scratchRoot(), { recursive: true });
  const dir = await mkdtemp(join(scratchRoot(), `${process.pid}-${what}-`));
  madeHere.add(basename(dir));
  return dir;
}

/**
 * WORK_DIR/pytmp: the TMPDIR of child processes (Python's tempfile, ffmpeg) that are not given a
 * job's scratch directory, one directory per server process (`pytmp/<pid>`). Nothing a child
 * writes to a temp file lands in the system temp dir.
 */
export function pyTmpRoot(): string {
  return join(workPaths().root, "pytmp");
}

let pyTmp: string | null = null;

/** this process's `pytmp/<pid>`: created (and wiped: an earlier boot with this pid left it) on first use */
export function processTmpDir(): string {
  if (pyTmp && existsSync(pyTmp)) return pyTmp;
  const dir = join(pyTmpRoot(), String(process.pid));
  if (!pyTmp) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  pyTmp = dir;
  return dir;
}

let swept = false;

/**
 * Once per process (the workers' start): remove scratch directories and `pytmp/<pid>` directories
 * left by processes that are gone (a crash, a kill, an earlier boot of this pid).
 */
export async function sweepScratch(): Promise<void> {
  if (swept) return;
  swept = true;
  const sweep = async (root: string, keep: (name: string, pid: number) => boolean) => {
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      return;
    }
    for (const name of names) {
      const pid = Number(name.split("-")[0]);
      if (keep(name, pid)) continue;
      await rm(join(root, name), { recursive: true, force: true }).catch(() => {});
    }
  };
  await sweep(scratchRoot(), (name, pid) => (pid === process.pid ? madeHere.has(name) : pidAlive(pid)));
  await sweep(pyTmpRoot(), (_name, pid) => (pid === process.pid ? pyTmp !== null : pidAlive(pid)));
}

// ---------------------------------------------------------------- identities

const BOOT = Date.now().toString(36);

/** this process as a job owner: `host:pid:boot` */
export const WORKER_ID = `${hostname()}:${process.pid}:${BOOT}`;

/** the storage this server reads and writes: job rows of another storage are not ours to run */
export function storeId(): string {
  const s = storage();
  if (s.kind === "s3") return `s3:${config.s3.endpoint}/${config.s3.bucket}`;
  return `fs:${config.storageDir}`;
}

/**
 * Whether a job owner recorded in a row is gone: our own boot never is (the caller checks its own
 * running set); another process on this host is gone when its pid is; a process elsewhere is gone
 * when its heartbeat is older than `staleMs`.
 */
export function ownerGone(owner: string | null, heartbeat: Date | null, staleMs = 120_000): boolean {
  if (!owner) return true;
  if (owner === WORKER_ID) return false;
  const [host, pidText] = owner.split(":");
  const stale = !heartbeat || Date.now() - heartbeat.getTime() > staleMs;
  if (host === hostname()) {
    const pid = Number(pidText);
    if (pid === process.pid) return true; // an earlier boot of this pid (a restarted container)
    if (!pidAlive(pid)) return true;
    return stale;
  }
  return stale;
}

/** "Something failed: ..." trimmed to something a toast can show */
export function shortError(err: unknown, max = 500): string {
  const m = err instanceof Error ? err.message : String(err);
  return m.length > max ? `${m.slice(0, max - 1)}…` : m;
}
