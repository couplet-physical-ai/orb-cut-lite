/**
 * Child processes of the media/render workers (security review L2, L4, L7, M5-adjacent), with
 * stand-in tools (shell scripts as the renderer and an env-dumping ffmpeg wrapper), so nothing
 * here needs Postgres:
 *  - L7: a child sees only the allowlisted environment (no ANTHROPIC_*, LLM_*, S3_*, DATABASE_URL,
 *    EXOWATT_*), TMPDIR under WORK_DIR;
 *  - L2: cancel / timeout / an ignored SIGTERM never leave a grandchild alive (process groups);
 *  - L4: timeouts scale with the media length within their floors/ceilings, a tiny one fires.
 */
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findTools, makeAudio, makeVideo } from "../fixtures/media/make";

// the real tools first (findTools reads ORB_FFMPEG), then the stand-ins
const tools = findTools();
const work = mkdtempSync(join(tmpdir(), "ocl-sec-child-"));
process.env.WORK_DIR = join(work, "work");
const bin = join(work, "bin");
const SECRETS = {
  ANTHROPIC_API_KEY: "sk-ant-test",
  LLM_API_KEY: "llm-test",
  S3_SECRET_ACCESS_KEY: "s3-test",
  DATABASE_URL_SHADOW: "x",
  EXOWATT_APP_TOKEN: "exo-test",
  AWS_SECRET_ACCESS_KEY: "aws-test",
  OPENAI_API_KEY: "oa-test",
  BINGO_API_KEY: "bingo-test",
};
const SECRET_NAME = /^(ANTHROPIC_|LLM_|S3_|DATABASE_URL|EXOWATT_|AWS_|OPENAI_|BINGO_|OCL_)/;

function script(name: string, body: string): string {
  const p = join(bin, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

function readEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

async function until(ok: () => boolean, ms = 5000): Promise<boolean> {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

/** pids our tests started (only these are ever killed here) */
const started: number[] = [];

afterAll(() => {
  for (const pid of started) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone, as it should be */
    }
  }
  rmSync(work, { recursive: true, force: true });
});

describe("media/render child processes", () => {
  it("L7: the renderer sees only the allowlisted environment; TMPDIR is under WORK_DIR", async () => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(bin, { recursive: true });
    const dump = join(work, "renderer-env.txt");
    process.env.OCL_PYTHON = script("fake-env-python", `env > "${dump}"\necho '{"ok":true}'`);
    const saved = { ...process.env };
    Object.assign(process.env, SECRETS, { DATABASE_URL: "postgresql://secret@db/x", ORB_FFPROBE: "/opt/ffprobe" });
    try {
      const { runCli } = await import("../../server/render/cli");
      const { CHILD_ENV_ALLOW } = await import("../../server/media/child");
      const jobTmp = join(work, "job-tmp");
      expect(await runCli("probe", ["x"], { tmpDir: jobTmp })).toEqual({ ok: true });
      const env = readEnv(dump);
      const names = Object.keys(env);
      expect(names.filter((n) => SECRET_NAME.test(n))).toEqual([]);
      // only the allowlist, plus what the shell itself adds (PWD, SHLVL, _) and PYTHONUNBUFFERED
      const extra = names.filter((n) => !CHILD_ENV_ALLOW.includes(n) && !["PWD", "OLDPWD", "SHLVL", "_", "PYTHONUNBUFFERED", "__CF_USER_TEXT_ENCODING"].includes(n));
      expect(extra).toEqual([]);
      expect(env.TMPDIR).toBe(jobTmp);
      expect(existsSync(jobTmp)).toBe(true);
      expect(env.PYTHONPATH.split(":")[0]).toMatch(/renderer$/);
      expect(env.ORB_FFPROBE).toBe("/opt/ffprobe");
      expect(env.PATH).toBe(process.env.PATH);
      // without a job directory: WORK_DIR/pytmp/<pid>
      await runCli("probe", ["x"]);
      expect(readEnv(dump).TMPDIR).toBe(join(process.env.WORK_DIR!, "pytmp", String(process.pid)));
    } finally {
      for (const k of [...Object.keys(SECRETS), "DATABASE_URL", "ORB_FFPROBE"]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it.skipIf(!tools)("L7: ffmpeg and ffprobe (thumbs, peaks) see only the allowlisted environment", async () => {
    const dumps = join(work, "ff-env");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dumps, { recursive: true });
    script("ffmpeg", `env > "${dumps}/ffmpeg.$$"\nexec "${tools!.ffmpeg}" "$@"`);
    script("ffprobe", `env > "${dumps}/ffprobe.$$"\nexec "${tools!.ffprobe}" "$@"`);
    process.env.ORB_FFMPEG = join(bin, "ffmpeg");
    Object.assign(process.env, SECRETS);
    try {
      const { grabFrame } = await import("../../server/media/grab");
      const { computePeaks } = await import("../../server/media/peaks");
      const video = makeVideo(tools!, join(work, "v.mp4"), { seconds: 1 });
      const audio = makeAudio(tools!, join(work, "a.wav"), 1);
      await grabFrame(video, join(work, "f.jpg"), { seconds: 0.5, height: 90 });
      const p = await computePeaks(audio, join(work, "p.bin"));
      expect(p.buckets).toBe(120);
      const files = readdirSync(dumps);
      expect(files.some((f) => f.startsWith("ffmpeg."))).toBe(true);
      expect(files.some((f) => f.startsWith("ffprobe."))).toBe(true);
      for (const f of files) {
        const env = readEnv(join(dumps, f));
        expect(Object.keys(env).filter((n) => SECRET_NAME.test(n)), f).toEqual([]);
        expect(env.TMPDIR, f).toBe(join(process.env.WORK_DIR!, "pytmp", String(process.pid)));
      }
    } finally {
      for (const k of Object.keys(SECRETS)) delete process.env[k];
    }
  });

  it("L2: cancel kills the renderer's whole process group (no grandchild survives)", async () => {
    const { runCli, CliError } = await import("../../server/render/cli");
    const gcFile = join(work, "gc-cancel.pid");
    process.env.OCL_PYTHON = script("fake-hang-python", `sleep 300 &\necho $! > "${gcFile}"\necho '{"event":"progress","label":"x","done":0,"total":1,"unit":"frames","step":1,"steps":1}'\nwait`);
    const ac = new AbortController();
    let leader = 0;
    let progressed!: () => void;
    const progress = new Promise<void>((r) => (progressed = r));
    const run = runCli("render", [], { signal: ac.signal, onSpawn: (p) => (leader = p), onProgress: () => progressed() });
    await progress;
    const gc = Number(readFileSync(gcFile, "utf8").trim());
    started.push(leader, gc);
    expect(alive(gc)).toBe(true);
    ac.abort();
    const err = await run.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as InstanceType<typeof CliError>).cancelled).toBe(true);
    expect(await until(() => !alive(gc))).toBe(true);
    expect(alive(leader)).toBe(false);
  });

  it("L2/L4: a timeout kills the group; a renderer ignoring SIGTERM is SIGKILLed with its children", async () => {
    const { runCli, CliError } = await import("../../server/render/cli");
    const { liveChildGroups } = await import("../../server/media/child");
    const gcFile = join(work, "gc-timeout.pid");
    process.env.OCL_PYTHON = script("fake-stubborn-python", `trap '' TERM\nsleep 300 &\necho $! > "${gcFile}"\nwait`);
    let leader = 0;
    const t0 = Date.now();
    const err = await runCli("proxy", [], { timeoutMs: 300, killAfterMs: 300, onSpawn: (p) => (leader = p) }).catch((e: unknown) => e);
    const gc = Number(readFileSync(gcFile, "utf8").trim());
    started.push(leader, gc);
    expect(err).toBeInstanceOf(CliError);
    expect((err as InstanceType<typeof CliError>).timeout).toBe(true);
    expect((err as Error).message).toMatch(/took too long \(proxy, over 300 ms\)/);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(await until(() => !alive(gc))).toBe(true);
    expect(liveChildGroups()).not.toContain(leader);
  });

  it("L2: a renderer that dies (an OOM kill) takes its children along", async () => {
    const { runCli } = await import("../../server/render/cli");
    const gcFile = join(work, "gc-oom.pid");
    process.env.OCL_PYTHON = script("fake-oom-python", `sleep 300 &\necho $! > "${gcFile}"\necho '{"event":"progress","label":"x","done":0,"total":1,"unit":"frames","step":1,"steps":1}'\nwait`);
    let leader = 0;
    let progressed!: () => void;
    const progress = new Promise<void>((r) => (progressed = r));
    const run = runCli("render", [], { onSpawn: (p) => (leader = p), onProgress: () => progressed() }).catch((e: unknown) => e);
    await progress;
    const gc = Number(readFileSync(gcFile, "utf8").trim());
    started.push(leader, gc);
    process.kill(leader, "SIGKILL");
    const err = (await run) as Error;
    expect(err.message).toMatch(/the renderer failed \(render, exit SIGKILL\)/);
    expect(await until(() => !alive(gc))).toBe(true);
  });

  it("L11: a renderer crash's stderr stays out of the error message", async () => {
    const { runCli } = await import("../../server/render/cli");
    process.env.OCL_PYTHON = script("fake-crash-python", `echo "Traceback: /very/secret/path/of/the/server" >&2\nexit 1`);
    const err = (await runCli("frame", []).catch((e: unknown) => e)) as Error & { opts: { stderr?: string } };
    expect(err.message).toBe("the renderer failed (frame, exit 1)");
    expect(err.opts.stderr).toContain("/very/secret/path");
  });

  it("L4: step timeouts scale with the media length between floors and ceilings (env knobs)", async () => {
    const { stepTimeoutMs } = await import("../../server/media/child");
    const keep = { f: process.env.MEDIA_TIMEOUT_FACTOR, min: process.env.MEDIA_TIMEOUT_MIN_MS, max: process.env.MEDIA_TIMEOUT_MAX_MS };
    delete process.env.MEDIA_TIMEOUT_FACTOR;
    delete process.env.MEDIA_TIMEOUT_MIN_MS;
    delete process.env.MEDIA_TIMEOUT_MAX_MS;
    try {
      expect(stepTimeoutMs("probe", 3600)).toBe(120_000);
      expect(stepTimeoutMs("proxy", 10)).toBe(5 * 60_000); // floor
      expect(stepTimeoutMs("proxy", 3600)).toBe(4 * 3600_000); // 4x an hour
      expect(stepTimeoutMs("render", 600)).toBe(80 * 60_000); // 2 x 4 x 10 min
      expect(stepTimeoutMs("peaks", 7200)).toBe(7200_000); // 1/4 x 4 x 2 h
      expect(stepTimeoutMs("render", 100 * 3600)).toBe(12 * 3600_000); // ceiling
      expect(stepTimeoutMs("proxy", null)).toBe(5 * 60_000); // unknown length: the floor
      // a render's work: its length x its pixel rate over 1080p30 x its preset's cost
      const { renderWorkSeconds } = await import("../../server/render/queue");
      const hd30 = { fps: 30, width: 1920, height: 1080 };
      const uhd60 = { fps: 60, width: 3840, height: 2160 };
      expect(renderWorkSeconds(900, hd30, "final")).toBe(30);
      expect(renderWorkSeconds(900, { ...hd30, width: 1280, height: 720 }, "preview")).toBe(30); // never less than its length
      expect(renderWorkSeconds(1891, uhd60, "final")).toBeCloseTo((1891 / 60) * 8);
      expect(renderWorkSeconds(1891, uhd60, "master")).toBeCloseTo((1891 / 60) * 8 * 2.5);
      expect(stepTimeoutMs("render", renderWorkSeconds(1891, uhd60, "master"))).toBe(Math.round((1891 / 60) * 8 * 2.5 * 8000));
      expect(stepTimeoutMs("render", renderWorkSeconds(60, hd30, "final"))).toBe(10 * 60_000); // the floor, as before
      process.env.MEDIA_TIMEOUT_FACTOR = "1";
      process.env.MEDIA_TIMEOUT_MIN_MS = "1000";
      process.env.MEDIA_TIMEOUT_MAX_MS = "60000";
      expect(stepTimeoutMs("probe", 3600)).toBe(1000);
      expect(stepTimeoutMs("proxy", 30)).toBe(30_000);
      expect(stepTimeoutMs("proxy", 3600)).toBe(60_000);
      process.env.MEDIA_TIMEOUT_FACTOR = "nonsense";
      delete process.env.MEDIA_TIMEOUT_MAX_MS;
      expect(stepTimeoutMs("proxy", 30)).toBe(120_000);
    } finally {
      for (const [k, v] of [["MEDIA_TIMEOUT_FACTOR", keep.f], ["MEDIA_TIMEOUT_MIN_MS", keep.min], ["MEDIA_TIMEOUT_MAX_MS", keep.max]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("L3: user values (title, chapter) use the --opt=value form", async () => {
    const { renderArgs } = await import("../../server/render/queue");
    const args = renderArgs({ docPath: "/d.json", mediaPath: "/m.json", outPath: "/o.mp4", manPath: "/o.cut.json", preset: "final", cutId: "c1", title: "-rf", chapter: "--help", planEnd: 10, docVersion: 3 });
    expect(args).toContain("--title=-rf");
    expect(args).toContain("--chapter=--help");
    expect(args).toContain("--doc-version=3");
    expect(args.every((a) => a.startsWith("--") && a.includes("="))).toBe(true);
    const ranged = renderArgs({ docPath: "/d", mediaPath: "/m", outPath: "/o", manPath: "/c", preset: "preview", cutId: "c", title: "x", start: 5, end: null, planEnd: 20 });
    expect(ranged).toEqual(expect.arrayContaining(["--start=5", "--end=20"]));
  });

  it("the boot sweep wipes the pytmp of dead processes, never this one's", async () => {
    const { mkdirSync } = await import("node:fs");
    const { spawnSync } = await import("node:child_process");
    const { pyTmpRoot, sweepScratch } = await import("../../server/media/util");
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!;
    const stale = join(pyTmpRoot(), String(dead));
    mkdirSync(join(stale, "orb-cut-render-x"), { recursive: true });
    const mine = join(pyTmpRoot(), String(process.pid));
    await sweepScratch();
    expect(existsSync(stale)).toBe(false);
    // ours (made by an earlier test of this file) stays
    expect(existsSync(mine)).toBe(true);
  });
});
