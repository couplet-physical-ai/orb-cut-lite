/**
 * The real renderer and ffmpeg under the security review's media findings (no Postgres needed;
 * skips without python >= 3.11 or ffmpeg):
 *  - M5: peaks of a long silent stream are streamed to the file (right size), and audio past
 *    MEDIA_PEAKS_MAX_SECONDS is refused with ffmpeg killed and no file left;
 *  - L2: a render's temp files land in the job's TMPDIR, never the system temp dir, and a cancel
 *    leaves no process of the renderer's group (its ffmpeg children) alive;
 *  - L3: a title and a chapter starting with "-" reach the renderer as values.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { emptyDoc, makeClip } from "../../shared/model/doc";
import { findTools, makeVideo } from "../fixtures/media/make";

const tools = findTools();
const work = mkdtempSync(join(tmpdir(), "ocl-sec-tools-"));
process.env.WORK_DIR = join(work, "work");
if (tools) process.env.OCL_PYTHON = tools.python;

afterAll(() => rmSync(work, { recursive: true, force: true }));

/**
 * Live (not zombie) processes in the process group `pgid`. Linux: /proc/<pid>/stat (CI's
 * node:22-bookworm-slim image has no `ps`); macOS: ps. Throws when neither can be read.
 */
function groupMembers(pgid: number): { pid: number; comm: string }[] {
  if (process.platform === "linux" && existsSync("/proc/self/stat")) {
    const out: { pid: number; comm: string }[] = [];
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      let stat: string;
      try {
        stat = readFileSync(`/proc/${name}/stat`, "utf8");
      } catch {
        continue; // exited meanwhile
      }
      // "pid (comm) state ppid pgrp ...": comm may hold spaces and parentheses, so split after the last ")"
      const close = stat.lastIndexOf(")");
      const [state, , pgrp] = stat.slice(close + 2).split(" ");
      if (Number(pgrp) === pgid && state !== "Z" && state !== "X") out.push({ pid: Number(name), comm: stat.slice(stat.indexOf("(") + 1, close) });
    }
    return out;
  }
  const r = spawnSync("ps", ["-A", "-o", "pid=,pgid=,stat=,comm="], { encoding: "utf8" });
  if (r.error || r.status !== 0 || typeof r.stdout !== "string") {
    throw new Error(`cannot list processes: no /proc (Linux) and ps failed (${r.error?.message ?? `exit ${r.status}: ${r.stderr}`})`);
  }
  return r.stdout
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 4 && Number(p[1]) === pgid && !p[2].startsWith("Z"))
    .map((p) => ({ pid: Number(p[0]), comm: p.slice(3).join(" ") }));
}

async function until(ok: () => boolean, ms = 10_000): Promise<boolean> {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

const SYSTEM_TEMP = /^(orb-cut-render-|cutrender-|orb-poster-|orb-proxy-)/;
const systemTemp = () => new Set(readdirSync(tmpdir()).filter((n) => SYSTEM_TEMP.test(n)));

describe.skipIf(!tools)("media/render with the real tools", () => {
  it("M5: peaks of 20 minutes of silence stream to the file; past MEDIA_PEAKS_MAX_SECONDS ffmpeg is stopped", async () => {
    const { computePeaks } = await import("../../server/media/peaks");
    const { liveChildGroups } = await import("../../server/media/child");
    const silent = join(work, "silent.wav");
    const gen = spawnSync(tools!.ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "1200", "-c:a", "pcm_u8", silent], { timeout: 120_000 });
    expect(gen.status).toBe(0);
    const out = join(work, "silent.peaks");
    // the buckets go to the file while ffmpeg still decodes (64 KB writes), not all at the end
    let grewEarly = false;
    const watcher = setInterval(() => {
      try {
        if (statSync(out).size > 0 && liveChildGroups().length > 0) grewEarly = true;
      } catch {
        /* not opened yet */
      }
    }, 2);
    const p = await computePeaks(silent, out).finally(() => clearInterval(watcher));
    expect(p.buckets).toBe(1200 * 120);
    expect(p.duration).toBeCloseTo(1200, 0);
    expect(statSync(out).size).toBe(p.buckets * 8);
    expect(grewEarly).toBe(true);

    process.env.MEDIA_PEAKS_MAX_SECONDS = "60";
    try {
      const capped = join(work, "capped.peaks");
      const t0 = Date.now();
      await expect(computePeaks(silent, capped)).rejects.toThrow(/longer than 60 s/);
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(existsSync(capped)).toBe(false);
      expect(await until(() => liveChildGroups().length === 0)).toBe(true);
    } finally {
      delete process.env.MEDIA_PEAKS_MAX_SECONDS;
    }
  }, 120_000);

  it("L2: render temp files stay in the job's TMPDIR; a cancel leaves no ffmpeg of the renderer alive", async () => {
    const { runCli, CliError } = await import("../../server/render/cli");
    const { renderArgs } = await import("../../server/render/queue");
    const video = makeVideo(tools!, join(work, "src.mp4"), { seconds: 2, width: 640, height: 360 });
    const job = join(work, "job-cancel");
    mkdirSync(job, { recursive: true });
    // 60 s of 1080p at the final preset: long enough to cancel in the middle
    const clips = Array.from({ length: 30 }, (_, i) => makeClip({ id: `c_${i}`, track: "t_v1", media: "m1", start: i * 60, in: 0, out: 60 }));
    writeFileSync(join(job, "doc.json"), JSON.stringify(emptyDoc({ clips })));
    writeFileSync(join(job, "media.json"), JSON.stringify({ m1: { path: video, kind: "video", has_audio: true } }));
    const before = systemTemp();
    const ac = new AbortController();
    let leader = 0;
    let rendering = false;
    const args = renderArgs({ docPath: join(job, "doc.json"), mediaPath: join(job, "media.json"), outPath: join(job, "out.mp4"), manPath: join(job, "out.cut.json"), preset: "final", cutId: "c", title: "t", planEnd: 1800 });
    const run = runCli("render", args, {
      signal: ac.signal,
      tmpDir: job,
      onSpawn: (p) => (leader = p),
      onProgress: (p) => {
        if (p.label === "Rendering" && p.done > 0) rendering = true;
      },
    }).catch((e: unknown) => e);
    expect(await until(() => rendering, 60_000)).toBe(true);
    // the renderer's scratch is in the job's directory, with ffmpeg children in its group
    expect(readdirSync(job).some((n) => n.startsWith("orb-cut-render-"))).toBe(true);
    expect(groupMembers(leader).some((m) => /ffmpeg/.test(m.comm))).toBe(true);
    ac.abort();
    const err = await run;
    expect(err).toBeInstanceOf(CliError);
    expect((err as InstanceType<typeof CliError>).cancelled).toBe(true);
    expect(await until(() => groupMembers(leader).length === 0)).toBe(true);
    expect(readdirSync(job).filter((n) => n.startsWith("orb-cut-render-"))).toEqual([]);
    expect([...systemTemp()].filter((n) => !before.has(n))).toEqual([]);
  }, 120_000);

  it("L3: a title and a chapter id starting with '-' are values, not options", async () => {
    const { runCli } = await import("../../server/render/cli");
    const { renderArgs } = await import("../../server/render/queue");
    const job = join(work, "job-dash");
    mkdirSync(job, { recursive: true });
    const doc = emptyDoc({
      width: 320,
      height: 180,
      clips: [makeClip({ id: "c_1", track: "t_v1", start: 0, in: 0, out: 30, generator: { kind: "solid", color: "#ff0000" } })],
      scenes: [{ id: "s_1", name: "One", start: 0, end: 15, color: "#5B8DEF" }],
      chapters: [{ id: "-rf", name: "--help", scenes: ["s_1"], color: "#5B8DEF" }],
    });
    writeFileSync(join(job, "doc.json"), JSON.stringify(doc));
    writeFileSync(join(job, "media.json"), "{}");
    const out = join(job, "out.mp4");
    const args = renderArgs({ docPath: join(job, "doc.json"), mediaPath: join(job, "media.json"), outPath: out, manPath: join(job, "out.cut.json"), preset: "preview", cutId: "c", title: "-rf", chapter: "-rf", planEnd: 30 });
    const res = await runCli<{ frames: number }>("render", args, { tmpDir: job });
    expect(res.frames).toBe(15);
    const probe = spawnSync(tools!.ffprobe, ["-v", "error", "-show_entries", "format_tags=title", "-of", "default=nw=1:nk=1", out], { encoding: "utf8" });
    expect(probe.stdout.trim()).toBe("-rf");
  }, 60_000);
});
