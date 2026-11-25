/**
 * Child processes of the media and render workers (ffmpeg, ffprobe, the Python renderer):
 *
 * - **Environment allowlist** (`childEnv`): a child sees PATH, HOME, the locale, TMPDIR, PYTHONPATH,
 *   ORB_FFMPEG / ORB_FFPROBE, ORB_RENDER_MEMORY_MB and the font/library lookup variables; never the
 *   server's secrets (ANTHROPIC_*, LLM_*, S3_*, DATABASE_URL, EXOWATT_*, ...). TMPDIR is always under WORK_DIR (a
 *   job's scratch directory, else `WORK_DIR/pytmp/<pid>`), so nothing lands in the system temp dir.
 * - **Process groups** (`spawnChild`): every child leads its own process group (`detached`), and
 *   when it exits the whole group is SIGKILLed, so an ffmpeg the renderer started cannot outlive it
 *   (a cancel, a timeout, an OOM kill). Groups still alive when this process exits are killed too.
 * - **Timeouts** (`stepTimeoutMs`): each step's limit scales with the media's length (env knobs
 *   MEDIA_TIMEOUT_FACTOR, MEDIA_TIMEOUT_MIN_MS, MEDIA_TIMEOUT_MAX_MS).
 */
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { envNum, processTmpDir } from "./util";

/** the only variables a child process inherits (when set) */
export const CHILD_ENV_ALLOW: readonly string[] = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "PYTHONPATH",
  "ORB_FFMPEG",
  "ORB_FFPROBE",
  // the renderer's memory budget for one render (MB; renderer/README.md, Memory)
  "ORB_RENDER_MEMORY_MB",
  // fonts for the renderer's titles (ORB_TITLE_FONT_DIR: another Inter dir than renderer/fonts; fontconfig
  // for ffmpeg drawtext) and shared libraries of a non-system ffmpeg
  "ORB_TITLE_FONT_DIR",
  "FONTCONFIG_FILE",
  "FONTCONFIG_PATH",
  "LD_LIBRARY_PATH",
];

/** the environment of a child: the allowlisted variables, TMPDIR under WORK_DIR, then `extra` */
export function childEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of CHILD_ENV_ALLOW) {
    const v = process.env[k];
    if (v !== undefined && v !== "") env[k] = v;
  }
  env.TMPDIR = processTmpDir();
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

// ---------------------------------------------------------------- process groups

const liveGroups = new Set<number>();
let exitHook = false;

/** SIGKILL (or `sig`) every process in the group led by `pid`; quiet when it is gone */
export function killGroup(pid: number | undefined, sig: NodeJS.Signals = "SIGKILL"): void {
  if (!pid) return;
  try {
    process.kill(-pid, sig);
  } catch {
    /* the group is gone (never fall back to the bare pid: once its leader is reaped it may be reused) */
  }
}

/** tests: pids of children whose groups are still tracked */
export function liveChildGroups(): number[] {
  return [...liveGroups];
}

/**
 * spawn `cmd` as the leader of a new process group with the allowlisted environment (`env`
 * defaults to `childEnv()`). When it exits, every process left in its group is SIGKILLed.
 */
export function spawnChild(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string; stdio?: StdioOptions } = {}): ChildProcess {
  const child = spawn(cmd, args, { env: opts.env ?? childEnv(), cwd: opts.cwd, stdio: opts.stdio ?? ["ignore", "pipe", "pipe"], detached: true });
  const pid = child.pid;
  if (pid) {
    liveGroups.add(pid);
    if (!exitHook) {
      exitHook = true;
      // a server that exits (shutdown, crash) takes its children along: they are not in its group
      process.once("exit", () => {
        for (const g of liveGroups) killGroup(g);
      });
    }
    child.once("exit", () => {
      killGroup(pid);
      liveGroups.delete(pid);
    });
  }
  return child;
}

// ---------------------------------------------------------------- timeouts

export type Step = "probe" | "poster" | "peaks" | "proxy" | "render";

/** per step: share of (media seconds x MEDIA_TIMEOUT_FACTOR) and the floor (ms) */
const STEPS: Record<Step, { weight: number; floor: number }> = {
  probe: { weight: 0, floor: 120_000 }, // length unknown yet
  poster: { weight: 0.1, floor: 120_000 },
  peaks: { weight: 0.25, floor: 120_000 },
  proxy: { weight: 1, floor: 5 * 60_000 },
  render: { weight: 2, floor: 10 * 60_000 },
};

/**
 * How long `step` may take on `seconds` of media: seconds x MEDIA_TIMEOUT_FACTOR (default 4) x the
 * step's share (render 2, proxy 1, peaks 1/4, poster 1/10, probe 0), at least the step's floor
 * (2-10 min; MEDIA_TIMEOUT_MIN_MS replaces every floor), at most MEDIA_TIMEOUT_MAX_MS (12 h).
 */
export function stepTimeoutMs(step: Step, seconds: number | null | undefined): number {
  const s = STEPS[step];
  const factor = envNum("MEDIA_TIMEOUT_FACTOR", 4);
  const floor = envNum("MEDIA_TIMEOUT_MIN_MS", s.floor);
  const ceiling = envNum("MEDIA_TIMEOUT_MAX_MS", 12 * 3_600_000);
  const secs = Number(seconds);
  const scaled = Number.isFinite(secs) && secs > 0 ? secs * 1000 * factor * s.weight : 0;
  return Math.max(1, Math.round(Math.min(ceiling, Math.max(floor, scaled))));
}

/** "2 min", "45 s", "3 h" */
export function humanMs(ms: number): string {
  if (ms >= 2 * 3_600_000) return `${Math.round(ms / 3_600_000)} h`;
  if (ms >= 2 * 60_000) return `${Math.round(ms / 60_000)} min`;
  if (ms >= 1000) return `${Math.round(ms / 1000)} s`;
  return `${ms} ms`;
}
