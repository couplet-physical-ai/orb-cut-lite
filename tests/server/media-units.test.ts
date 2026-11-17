/**
 * Units of the media/render module that need no database: the LRU file cache (pins, eviction,
 * re-index on start), the buffer LRU, the limiter, upload type rules, thumb frame quantizing,
 * render planning (range + the media it uses), the media-jobs signature, the renderer CLI runner
 * (cancel, timeout, errors) and waveform peaks (ffmpeg; skipped without it).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { emptyDoc, makeClip } from "../../shared/model/doc";
import { mediaJobsSignature, mediaKindOf } from "../../shared/protocol/media";
import { findTools, makeAudio, makeVideo } from "../fixtures/media/make";

const tools = findTools();
const work = mkdtempSync(join(tmpdir(), "ocl-media-units-"));
process.env.WORK_DIR = join(work, "work");
if (tools) process.env.OCL_PYTHON = tools.python;

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("FileCache", () => {
  it("keeps files under the cap by least-recent use and never evicts pinned files", async () => {
    const { FileCache } = await import("../../server/media/filecache");
    const dir = join(work, "fc1");
    const cache = new FileCache(dir, 250);
    const make = (n: number) => async (tmp: string) => writeFileSync(tmp, Buffer.alloc(n, 1));
    const a = await cache.acquire("media/a", make(100), 100);
    const b = await cache.acquire("media/b", make(100), 100);
    b.release();
    expect(cache.bytes).toBe(200);
    // c needs room: b (unpinned, least recent) goes; a is pinned and stays
    const c = await cache.acquire("media/c", make(100), 100);
    expect(existsSync(a.path)).toBe(true);
    expect(existsSync(b.path)).toBe(false);
    expect(cache.bytes).toBe(200);
    a.release();
    c.release();
    // a hit does not call make, and refreshes recency
    let made = 0;
    const again = await cache.acquire("media/a", async (tmp) => {
      made++;
      writeFileSync(tmp, "x");
    });
    expect(made).toBe(0);
    expect(readFileSync(again.path).length).toBe(100);
    again.release();
    // concurrent callers share one make
    let calls = 0;
    const slow = async (tmp: string) => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      writeFileSync(tmp, Buffer.alloc(10));
    };
    const [x, y] = await Promise.all([cache.acquire("media/d", slow, 10), cache.acquire("media/d", slow, 10)]);
    expect(calls).toBe(1);
    expect(x.path).toBe(y.path);
    x.release();
    y.release();
    // a failed make leaves nothing behind
    await expect(cache.acquire("media/e", async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await cache.peek("media/e")).toBeNull();
    // a fresh instance re-indexes the directory
    const reopened = new FileCache(dir, 250);
    const hit = await reopened.peek("media/a");
    expect(hit?.size).toBe(100);
    hit?.release();
    await reopened.dropPrefix("media/");
    expect(reopened.count).toBe(0);
  });
});

describe("small pieces", () => {
  it("BufferLru caps entries and bytes", async () => {
    const { BufferLru } = await import("../../server/media/util");
    const lru = new BufferLru(2, 100);
    lru.set("a", Buffer.alloc(10));
    lru.set("b", Buffer.alloc(10));
    lru.get("a");
    lru.set("c", Buffer.alloc(10));
    expect(lru.get("b")).toBeUndefined();
    expect(lru.get("a")).toBeDefined();
    lru.set("big", Buffer.alloc(90)); // 110 bytes: the least recent (c; a was just read) goes
    expect(lru.size).toBe(2);
    expect(lru.get("c")).toBeUndefined();
    expect(lru.get("a")).toBeDefined();
    lru.set("huge", Buffer.alloc(1000));
    expect(lru.get("huge")).toBeUndefined();
  });

  it("sweeps scratch directories of processes that are gone, never a live one's", async () => {
    const { scratchDir, scratchRoot, sweepScratch } = await import("../../server/media/util");
    const { spawnSync } = await import("node:child_process");
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid!;
    const mine = await scratchDir("live");
    const { mkdirSync } = await import("node:fs");
    const stale = join(scratchRoot(), `${dead}-render-x`);
    mkdirSync(join(stale, "sub"), { recursive: true });
    await sweepScratch();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(mine)).toBe(true);
  });

  it("Limiter runs at most n at once", async () => {
    const { Limiter } = await import("../../server/media/util");
    const lim = new Limiter(2);
    let active = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        lim.run(async () => {
          active++;
          max = Math.max(max, active);
          await new Promise((r) => setTimeout(r, 10));
          active--;
        }),
      ),
    );
    expect(max).toBe(2);
  });

  it("upload types: kind by mime or extension, served types are safe", async () => {
    const { servedMime } = await import("../../server/media/upload");
    expect(mediaKindOf("video/mp4")).toBe("video");
    expect(mediaKindOf("application/octet-stream", "a.MOV")).toBe("video");
    expect(mediaKindOf("text/html", "x.html")).toBeNull();
    expect(servedMime("video/mp4", "a.mp4")).toBe("video/mp4");
    expect(servedMime("image/svg+xml", "a.svg")).toBe("application/octet-stream");
    expect(servedMime("text/html", "a.png")).toBe("image/png");
    expect(servedMime("", "a.wav")).toBe("audio/wav");
  });

  it("media jobs signature changes with any media job's id or state only", () => {
    const a = mediaJobsSignature([
      { id: "m1", kind: "media", state: "running" },
      { id: "r1", kind: "render", state: "running" },
    ]);
    expect(a).toBe("m1:running");
    expect(mediaJobsSignature([{ id: "m1", kind: "media", state: "done" }])).not.toBe(a);
    expect(mediaJobsSignature([{ id: "r1", kind: "render", state: "done" }, { id: "m1", kind: "media", state: "running" }])).toBe(a);
  });

  it("thumbs: times quantize to the media's frames and clamp to it", async () => {
    const { clampHeight, frameAt } = await import("../../server/media/thumbs");
    expect(frameAt({ fps: 30, duration_frames: 60, kind: "video" }, 1)).toEqual({ frame: 30, fps: 30 });
    expect(frameAt({ fps: 30, duration_frames: 60, kind: "video" }, 1.016)).toEqual({ frame: 30, fps: 30 });
    expect(frameAt({ fps: 30, duration_frames: 60, kind: "video" }, 99)).toEqual({ frame: 59, fps: 30 });
    expect(frameAt({ fps: null, duration_frames: null, kind: "image" }, 5).frame).toBe(0);
    expect(clampHeight(undefined)).toBe(90);
    expect(clampHeight(4)).toBe(16);
    expect(clampHeight(5000)).toBe(360);
  });

  it("plans a render: whole sequence, a range, a chapter; only the media the range uses", async () => {
    const { planRender } = await import("../../server/render/queue");
    const doc = emptyDoc({
      clips: [
        makeClip({ id: "c1", track: "t_v1", media: "m_a", start: 0, in: 0, out: 30 }),
        makeClip({ id: "c2", track: "t_v1", media: "m_b", start: 30, in: 0, out: 30 }),
        makeClip({ id: "c3", track: "t_v2", media: "m_hidden", start: 0, in: 0, out: 90 }),
      ],
      tracks: [...emptyDoc().tracks.map((t) => (t.id === "t_v2" ? { ...t, hidden: true } : t))],
      scenes: [{ id: "s1", name: "B", start: 30, end: 60, color: "#fff" }],
      chapters: [{ id: "ch1", name: "One", scenes: ["s1"], color: "#fff" }],
    });
    expect(planRender(doc, {})).toMatchObject({ start: 0, end: 60, media: ["m_a", "m_b"] });
    expect(planRender(doc, { start: 0, end: 30 }).media).toEqual(["m_a"]);
    expect(planRender(doc, { start: 10, end: 1000 })).toMatchObject({ start: 10, end: 60 });
    expect(planRender(doc, { chapter: "ch1" })).toMatchObject({ start: 30, end: 60, media: ["m_b"] });
    expect(() => planRender(doc, { chapter: "nope" })).toThrow();
    expect(() => planRender(emptyDoc(), {})).toThrow(/nothing to render/);
  });
});

describe.skipIf(!tools)("renderer CLI runner and peaks (python + ffmpeg)", () => {
  it("runs a command, reports errors with the renderer's message, cancels and times out", async () => {
    const { runCli, CliError } = await import("../../server/render/cli");
    const video = makeVideo(tools!, join(work, "v.mp4"), { seconds: 1 });
    const probe = await runCli<{ kind: string; duration_frames: number; fps: number }>("probe", [video]);
    expect(probe).toMatchObject({ kind: "video", duration_frames: 30, fps: 30 });
    const bad = join(work, "bad.bin");
    writeFileSync(bad, "nope");
    await expect(runCli("probe", [bad])).rejects.toBeInstanceOf(CliError);
    const docPath = join(work, "doc.json");
    writeFileSync(docPath, JSON.stringify({ schema: "orb-cut/1", fps: 0 }));
    const err = await runCli("check", ["--doc", docPath]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    // cancel: a long render stops at once with `cancelled`
    const long = join(work, "long.json");
    writeFileSync(long, JSON.stringify(emptyDoc({ clips: [makeClip({ id: "g", track: "t_v1", start: 0, in: 0, out: 30 * 120, generator: { kind: "solid", color: "#336699" } })] })));
    const ctl = new AbortController();
    const out = join(work, "long.mp4");
    let progressed = false;
    const p = runCli("render", ["--doc", long, "--out", out, "--preset", "final"], {
      signal: ctl.signal,
      onProgress: (ev) => {
        if (ev.label === "Rendering" && ev.done > 0 && !progressed) {
          progressed = true;
          ctl.abort();
        }
      },
    });
    const cancelled = await p.catch((e: unknown) => e);
    expect(cancelled).toBeInstanceOf(CliError);
    expect((cancelled as InstanceType<typeof CliError>).cancelled).toBe(true);
    expect(existsSync(out)).toBe(false);
    const timedOut = await runCli("render", ["--doc", long, "--out", out, "--preset", "final"], { timeoutMs: 300 }).catch((e: unknown) => e);
    expect((timedOut as InstanceType<typeof CliError>).timeout).toBe(true);
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  it("computes peaks: 120 pairs a second, min/max of the samples, mono keeps its level", async () => {
    const { computePeaks } = await import("../../server/media/peaks");
    const wav = makeAudio(tools!, join(work, "tone.wav"), 3);
    const out = join(work, "peaks.bin");
    const r = await computePeaks(wav, out);
    expect(r.per_second).toBe(120);
    expect(r.buckets).toBe(360);
    expect(r.duration).toBeCloseTo(3, 2);
    const buf = readFileSync(out);
    expect(buf.length).toBe(360 * 8);
    const f = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
    for (let i = 0; i < f.length; i += 2) expect(f[i]).toBeLessThanOrEqual(f[i + 1]);
    expect(Math.max(...f)).toBeCloseTo(0.0625, 2);
    expect(Math.min(...f)).toBeCloseTo(-0.0625, 2);
    // no audio stream: an error, not an empty file
    const silent = makeVideo(tools!, join(work, "silent.mp4"), { seconds: 1, audio: false });
    await expect(computePeaks(silent, join(work, "none.bin"))).rejects.toThrow();
  });
});
