/**
 * Media end to end on a real Postgres and the filesystem store: declare + streamed upload (50 MB
 * without buffering), dedupe, 413/415/507, processing to ready (probe, poster, peaks, proxy),
 * Range, thumbs, peaks, delete-in-use, the auth matrix and the live `jobs` signal. Skipped without
 * DATABASE_URL; the processing parts skip without python >= 3.11 or ffmpeg
 * (tests/fixtures/media/make.ts). Native Postgres only.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import { runInNewContext } from "node:vm";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { emptyDoc, makeClip } from "../../shared/model/doc";
import type { CreateMediaResponse, Cut, Media, PeaksMeta } from "../../shared/protocol";
import { countFrames, findTools, jpegSize, keyframes, makeAudio, makeImage, makeVideo, readBytes } from "../fixtures/media/make";
import { budget } from "../time";

const DB = !!process.env.DATABASE_URL;
const tools = findTools();
// a scratch tree only when the suite runs (a skipped suite runs no afterAll to remove it)
const work = DB ? mkdtempSync(join(tmpdir(), "ocl-media-test-")) : join(tmpdir(), "ocl-media-test-unused");
if (DB) {
  process.env.STORAGE_DIR = join(work, "storage");
  process.env.WORK_DIR = join(work, "work");
}
if (tools) process.env.OCL_PYTHON = tools.python;

describe.skipIf(!DB)("media api (Postgres)", () => {
  let base = "";
  let server: Server;
  const tag = `m${Date.now().toString(36)}`;
  const alice = `alice.${tag}@exowatt.com`;
  const vic = `vic.${tag}@exowatt.com`;
  const stranger = `sam.${tag}@exowatt.com`;
  const timings: Record<string, number> = {};
  let fixtures: { video: string; audio: string; image: string } | null = null;
  let collab: typeof import("../../server/collab");
  let db: typeof import("../../server/db");
  let upload: typeof import("../../server/media/upload");

  beforeAll(async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    const { createApp } = await import("../../server/app");
    collab = await import("../../server/collab");
    db = await import("../../server/db");
    upload = await import("../../server/media/upload");
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve()) as Server;
    });
    server.on("upgrade", (req, socket, head) => (collab.isCollabUpgrade(req) ? void collab.handleCollabUpgrade(req, socket, head) : socket.destroy()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (tools) {
      fixtures = {
        video: makeVideo(tools, join(work, "clip.mp4"), { seconds: 2 }),
        audio: makeAudio(tools, join(work, "tone.wav"), 2),
        image: makeImage(tools, join(work, "still.png"), "blue"),
      };
    }
  }, 60_000);

  afterAll(async () => {
    const { mediaIdle } = await import("../../server/media/queue");
    await Promise.race([mediaIdle(), new Promise((r) => setTimeout(r, 20_000))]);
    // guarded: a failed beforeAll is the error to report, not a TypeError here
    await collab?.closeCollab();
    if (server) await new Promise<void>((r) => server.close(() => r()));
    await db?.closeDb();
    rmSync(work, { recursive: true, force: true });
    if (Object.keys(timings).length) console.info("[media timings ms]", JSON.stringify(timings));
  }, 60_000);

  const api = async <T = unknown>(path: string, init: RequestInit & { as?: string; json?: unknown } = {}) => {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
    if (init.as) headers["x-dev-user"] = init.as;
    let body = init.body;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    }
    const r = await fetch(base + path, { ...init, headers, body });
    const buf = Buffer.from(await r.arrayBuffer());
    let json: T | null = null;
    if ((r.headers.get("content-type") ?? "").includes("json") && buf.length) json = JSON.parse(buf.toString("utf8")) as T;
    return { status: r.status, body: json as T, buf, headers: r.headers };
  };

  const createCut = async (as = alice, name = "Media test") => {
    const r = await api<Cut>("/api/cuts", { method: "POST", as, json: { name } });
    expect(r.status).toBe(201);
    return r.body.id;
  };

  const declare = (cutId: string, name: string, size: number, mime: string, as = alice) => api<CreateMediaResponse>(`/api/cuts/${cutId}/media`, { method: "POST", as, json: { name, size, mime } });

  const uploadBytes = async (cutId: string, name: string, bytes: Buffer, mime: string, as = alice) => {
    const d = await declare(cutId, name, bytes.length, mime, as);
    expect(d.status).toBe(201);
    const put = await api<Media>(d.body.upload_url, { method: "PUT", as, body: new Uint8Array(bytes), headers: { "content-type": mime } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    return { declared: d.body.media, media: put.body };
  };

  const waitFor = async (mid: string, done: (m: Media) => boolean, ms = 60_000): Promise<Media> => {
    const t0 = Date.now();
    for (;;) {
      const r = await api<Media>(`/api/media/${mid}`, { as: alice });
      if (r.status === 200 && done(r.body)) return r.body;
      if (Date.now() - t0 > budget(ms)) throw new Error(`media ${mid} never got there: ${JSON.stringify(r.body)}`);
      await new Promise((res) => setTimeout(res, 100));
    }
  };

  it("declares uploads: 415 unknown type, 413 too large, 507 short of disk, 400 bad body", async () => {
    const cut = await createCut();
    expect((await declare(cut, "notes.txt", 10, "text/plain")).status).toBe(415);
    expect((await declare(cut, "doc.pdf", 10, "application/pdf")).status).toBe(415);
    // a known extension makes up for a generic mime
    const byExt = await declare(cut, "clip.mov", 10, "application/octet-stream");
    expect(byExt.status).toBe(201);
    expect(byExt.body.media).toMatchObject({ kind: "video", mime: "video/quicktime", status: "uploading", proxy_status: "none", proxy_url: null, poster_url: null });
    expect(byExt.body.upload_url).toBe(`/api/media/${byExt.body.media.id}/content`);
    const big = await declare(cut, "huge.mp4", 9 * 1024 ** 3, "video/mp4");
    expect(big.status).toBe(413);
    expect((big.body as unknown as { code: string }).code).toBe("too_large");
    const before = upload.mediaLimits.minFreeBytes;
    upload.mediaLimits.minFreeBytes = 1024 ** 5; // a petabyte "reserve": no disk has that
    try {
      const short = await declare(cut, "clip.mp4", 1000, "video/mp4");
      expect(short.status).toBe(507);
      expect((short.body as unknown as { code: string }).code).toBe("insufficient_storage");
    } finally {
      upload.mediaLimits.minFreeBytes = before;
    }
    expect((await declare(cut, "", 10, "video/mp4")).status).toBe(400);
    expect((await declare(cut, "x.mp4", 0, "video/mp4")).status).toBe(400);
  });

  it("streams a 50 MB upload to storage without buffering it (sha256 + size)", async () => {
    const cut = await createCut();
    const size = Number(process.env.OCL_TEST_UPLOAD_MB || 50) * 1024 * 1024;
    const d = await declare(cut, "big.mp4", size, "video/mp4");
    expect(d.status).toBe(201);
    // the client runs in its own process, like a browser: generate the body on the fly (1 MiB
    // chunks), hash it as it goes, PUT it, print a "progress" line every 2 MiB handed to fetch,
    // then {status, body, sha256}. Only the server is measured here (an in-process undici client
    // buffers ahead of the socket on Node 22/24 and would be counted as server memory).
    const client = `
      const { createHash } = require("node:crypto");
      const size = ${size};
      const hash = createHash("sha256");
      let sent = 0;
      const chunk = Buffer.alloc(1024 * 1024);
      const body = new ReadableStream({
        pull(ctl) {
          if (sent >= size) return ctl.close();
          for (let i = 0; i < chunk.length; i += 4) chunk.writeUInt32LE((sent + i) * 2654435761 >>> 0, i);
          const out = new Uint8Array(chunk);
          hash.update(out);
          sent += out.length;
          ctl.enqueue(out);
          if (sent % (2 * 1024 * 1024) === 0) process.stdout.write("progress\\n");
        },
      });
      fetch(${JSON.stringify(base + d.body.upload_url)}, { method: "PUT", headers: { "x-dev-user": ${JSON.stringify(alice)}, "content-type": "video/mp4", "content-length": String(size) }, body, duplex: "half" })
        .then(async (r) => process.stdout.write(JSON.stringify({ status: r.status, body: await r.json(), sha256: hash.digest("hex") }) + "\\n"))
        .catch((e) => { process.stderr.write(String(e)); process.exit(1); });
    `;
    // measure live memory, not garbage: a full GC before every sample, one sample per 2 MiB the
    // client sends (~25 for 50 MB, whatever the box's speed). The server runs on this very thread:
    // sampling on a timer instead (a full GC every 10 ms) starved it on a loaded CI runner, where
    // one GC took longer than the period: every write round trip of the upload then paid a full
    // GC, 50 MB took 68 s, the test timed out and its timer slowed every test after it.
    v8.setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    gc();
    const rss0 = process.memoryUsage().rss;
    let peak = rss0;
    let samples = 0;
    let gcMs = 0;
    const sample = () => {
      const g0 = performance.now();
      gc();
      peak = Math.max(peak, process.memoryUsage().rss);
      gcMs += performance.now() - g0;
      samples++;
    };
    let uploader: ReturnType<typeof spawn> | null = null;
    // a failure or a timeout must not leave the client streaming into the next tests
    onTestFinished(() => {
      if (uploader && uploader.exitCode === null && uploader.signalCode === null) uploader.kill("SIGKILL");
    });
    const t0 = Date.now();
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", client], { stdio: ["ignore", "pipe", "pipe"] });
      uploader = child;
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (b: Buffer) => {
        stdout += b;
        if (b.includes("progress\n")) sample();
      });
      child.stderr.on("data", (b) => (stderr += b));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(stdout.split("\n").filter((l) => l && l !== "progress").pop() ?? "") : reject(new Error(`upload client exited ${code}: ${stderr}`))));
    });
    timings.upload_50mb = Date.now() - t0;
    sample(); // one last look, with the body in
    timings.upload_gc_samples = samples;
    timings.upload_gc_ms = Math.round(gcMs);
    const res = JSON.parse(out) as { status: number; body: Media; sha256: string };
    const m = res.body;
    expect(res.status, JSON.stringify(m)).toBe(200);
    expect(m.size).toBe(size);
    expect(m.sha256).toBe(res.sha256);
    expect(m.status).toBe("processing");
    const growth = peak - rss0;
    timings.upload_rss_growth_mb = Math.round(growth / 1024 / 1024);
    // the server streams: chunks in flight, not the file
    expect(growth).toBeLessThan(40 * 1024 * 1024);
    const stored = join(process.env.STORAGE_DIR!, "media", cut, m.id, "original");
    expect(existsSync(stored)).toBe(true);
    // the junk is not a media file: processing fails with a reason
    if (tools) {
      const failed = await waitFor(m.id, (x) => x.status !== "processing");
      expect(failed.status).toBe("failed");
      expect(failed.error).toMatch(/can't be read/);
    }
  });

  it("refuses more bytes than declared (413) and keeps the row uploading", async () => {
    const cut = await createCut();
    const d = await declare(cut, "short.mp4", 10, "video/mp4");
    const r = await api(d.body.upload_url, { method: "PUT", as: alice, body: new Uint8Array(100), headers: { "content-type": "video/mp4" } });
    expect(r.status).toBe(413);
    expect((await api<Media>(`/api/media/${d.body.media.id}`, { as: alice })).body.status).toBe("uploading");
    const empty = await declare(cut, "empty.mp4", 10, "video/mp4");
    expect((await api(empty.body.upload_url, { method: "PUT", as: alice, body: new Uint8Array(0), headers: { "content-type": "video/mp4" } })).status).toBe(400);
  });

  it("dedupes the same bytes in one cut, not across cuts", async () => {
    const cut = await createCut();
    const bytes = Buffer.from(`not really a video ${tag}`.repeat(100));
    // hold the queue so the junk stays `processing` (a failed media is not a dedupe target)
    const { setMediaWorkerPaused } = await import("../../server/media/queue");
    const { mediaIdle } = await import("../../server/media/queue");
    await mediaIdle();
    setMediaWorkerPaused(true);
    let first, second;
    try {
      first = await uploadBytes(cut, "a.mp4", bytes, "video/mp4");
      second = await uploadBytes(cut, "b.mp4", bytes, "video/mp4");
    } finally {
      setMediaWorkerPaused(false);
    }
    expect(second.media.id).toBe(first.media.id);
    const list = await api<Media[]>(`/api/cuts/${cut}/media`, { as: alice });
    expect(list.body.map((m) => m.id)).toEqual([first.media.id]);
    // the dropped upload's row and bytes are gone
    expect((await api(`/api/media/${second.declared.id}`, { as: alice })).status).toBe(404);
    expect(existsSync(join(process.env.STORAGE_DIR!, "media", cut, second.declared.id, "original"))).toBe(false);
    const other = await createCut();
    const third = await uploadBytes(other, "a.mp4", bytes, "video/mp4");
    expect(third.media.id).not.toBe(first.media.id);
    // re-PUT of an uploaded media is a conflict
    expect((await api(`/api/media/${first.media.id}/content`, { method: "PUT", as: alice, body: new Uint8Array(bytes) })).status).toBe(409);
  });

  it("serves content with HTTP Range (206, 416, HEAD)", async () => {
    const cut = await createCut();
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
    const { media } = await uploadBytes(cut, "range.mp4", bytes, "video/mp4");
    const full = await api(`/api/media/${media.id}/content`, { as: alice });
    expect(full.status).toBe(200);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("content-type")).toBe("video/mp4");
    expect(full.headers.get("cache-control")).toContain("immutable");
    expect(Buffer.compare(full.buf, bytes)).toBe(0);
    const part = await api(`/api/media/${media.id}/content`, { as: alice, headers: { range: "bytes=10-19" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 10-19/1000");
    expect(Buffer.compare(part.buf, bytes.subarray(10, 20))).toBe(0);
    const tail = await api(`/api/media/${media.id}/content`, { as: alice, headers: { range: "bytes=-5" } });
    expect(tail.status).toBe(206);
    expect([...tail.buf]).toEqual([...bytes.subarray(995)]);
    const bad = await api(`/api/media/${media.id}/content`, { as: alice, headers: { range: "bytes=5000-6000" } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get("content-range")).toBe("bytes */1000");
    const head = await fetch(`${base}/api/media/${media.id}/content`, { method: "HEAD", headers: { "x-dev-user": alice } });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("1000");
    // not uploaded yet: 404; no proxy/poster/peaks for it
    const d = await declare(cut, "later.mp4", 10, "video/mp4");
    expect((await api(`/api/media/${d.body.media.id}/content`, { as: alice })).status).toBe(404);
    expect((await api(`/api/media/${media.id}/proxy`, { as: alice })).status).toBe(404);
  });

  it.skipIf(!tools)("processes a video: probe, poster, peaks, then a short-GOP proxy; live jobs signal", async () => {
    const cut = await createCut();
    const t0 = Date.now();
    const { media } = await uploadBytes(cut, "clip.mp4", readBytes(fixtures!.video), "video/mp4");
    const ready = await waitFor(media.id, (m) => m.status !== "processing");
    timings.video_ready = Date.now() - t0;
    expect(ready).toMatchObject({ status: "ready", kind: "video", duration_frames: 60, fps: 30, width: 320, height: 180, has_audio: true, error: null });
    expect(ready.poster_url).toBe(`/api/media/${media.id}/poster`);
    expect(ready.peaks_url).toBe(`/api/media/${media.id}/peaks`);
    const done = await waitFor(media.id, (m) => m.proxy_status === "ready" || m.proxy_status === "failed");
    timings.video_proxy = Date.now() - t0;
    expect(done.proxy_status).toBe("ready");
    expect(done.proxy_url).toBe(`/api/media/${media.id}/proxy`);

    const poster = await api(ready.poster_url!, { as: alice });
    expect(poster.status).toBe(200);
    expect(poster.headers.get("content-type")).toBe("image/jpeg");
    expect(poster.buf.length).toBeLessThanOrEqual(96 * 1024);
    expect(jpegSize(poster.buf).width).toBe(320);

    const peaks = await api<PeaksMeta>(ready.peaks_url!, { as: alice });
    expect(peaks.body).toMatchObject({ has_audio: true, per_second: 120, url: `/api/media/${media.id}/peaks.bin` });
    expect(Math.abs(peaks.body.buckets - 240)).toBeLessThanOrEqual(3);
    expect(peaks.body.duration).toBeCloseTo(2, 1);
    const bin = await api(peaks.body.url!, { as: alice });
    expect(bin.headers.get("content-type")).toBe("application/octet-stream");
    expect(bin.buf.length).toBe(peaks.body.buckets * 8);
    const f = new Float32Array(bin.buf.buffer, bin.buf.byteOffset, bin.buf.length / 4);
    const hi = Math.max(...f.filter((_, i) => i % 2 === 1));
    const lo = Math.min(...f.filter((_, i) => i % 2 === 0));
    expect(hi).toBeGreaterThan(0.05); // lavfi sine is 1/8 full scale
    expect(hi).toBeLessThanOrEqual(1);
    expect(lo).toBeLessThan(-0.05);

    const proxy = await api(done.proxy_url!, { as: alice, headers: { range: "bytes=0-99" } });
    expect(proxy.status).toBe(206);
    expect(proxy.headers.get("content-type")).toBe("video/mp4");
    const proxyFile = join(work, "proxy.mp4");
    writeFileSync(proxyFile, (await api(done.proxy_url!, { as: alice })).buf);
    expect(countFrames(tools!, proxyFile)).toBe(60);
    expect(keyframes(tools!, proxyFile)).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);

    // the live doc's jobs map ends with this media's job settled (the web's re-fetch signal)
    const y = await collab.readCutYDoc(cut);
    const { readJobs } = await import("../../shared/ydoc");
    const job = readJobs(y).find((j) => j.id === media.id);
    y.destroy();
    expect(job).toMatchObject({ kind: "media", state: "done" });
    expect(job!.label).toMatch(/Proxy ready/);

    // filmstrip thumbs: jpeg at the asked height, cached
    const t1 = Date.now();
    const thumb = await api(`/api/media/${media.id}/thumb?t=1&h=90`, { as: alice });
    timings.thumb_first = Date.now() - t1;
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get("content-type")).toBe("image/jpeg");
    expect(jpegSize(thumb.buf)).toEqual({ width: 160, height: 90 });
    const t2 = Date.now();
    const again = await api(`/api/media/${media.id}/thumb?t=1&h=90`, { as: alice });
    timings.thumb_cached = Date.now() - t2;
    expect(Buffer.compare(again.buf, thumb.buf)).toBe(0);
    expect(jpegSize((await api(`/api/media/${media.id}/thumb?t=99&h=1000`, { as: alice })).buf).height).toBe(360);
    expect((await api(`/api/media/${media.id}/thumb?h=90`, { as: alice })).status).toBe(400);
    expect((await api(`/api/media/${media.id}/thumb?t=-1`, { as: alice })).status).toBe(400);
  });

  it.skipIf(!tools)("processes audio (peaks, no proxy) and images (poster, no peaks)", async () => {
    const cut = await createCut();
    const audio = (await uploadBytes(cut, "tone.wav", readBytes(fixtures!.audio), "audio/wav")).media;
    const image = (await uploadBytes(cut, "still.png", readBytes(fixtures!.image), "image/png")).media;
    const a = await waitFor(audio.id, (m) => m.status !== "processing");
    expect(a).toMatchObject({ status: "ready", kind: "audio", fps: 30, duration_frames: 60, has_audio: true, proxy_status: "none", proxy_url: null, width: null });
    const ap = await api<PeaksMeta>(a.peaks_url!, { as: alice });
    expect(ap.body.has_audio).toBe(true);
    const bin = await api(ap.body.url!, { as: alice });
    const f = new Float32Array(bin.buf.buffer, bin.buf.byteOffset, bin.buf.length / 4);
    // a mono tone at volume 0.5 of lavfi's 1/8 full scale keeps its level (no stereo upmix loss)
    expect(Math.max(...f)).toBeCloseTo(0.0625, 2);
    expect((await api(`/api/media/${a.id}/thumb?t=0`, { as: alice })).status).toBe(404);
    // its loudness is measured while it is processed (FIXES item 5): 1/16 full scale = -24.1 dBFS peak
    expect(a.audio_levels?.peak_db).toBeCloseTo(-24.1, 0);
    expect(a.audio_levels?.mean_db).toBeCloseTo(-27.1, 0);
    expect(a.audio_levels?.lufs).toBeGreaterThan(-35);
    expect(a.audio_levels?.lufs).toBeLessThan(-20);
    // media measured before migrations/0007 (levels null) are measured in the background
    const measured = a.audio_levels;
    await db.query("update media set audio_levels = null where id = $1", [a.id]);
    expect((await api<Media>(`/api/media/${a.id}`, { as: alice })).body.audio_levels).toBeNull();
    const levels = await import("../../server/media/levels");
    levels.resetLevelsBackfill();
    await levels.backfillLevels();
    expect((await api<Media>(`/api/media/${a.id}`, { as: alice })).body.audio_levels).toEqual(measured);

    const i = await waitFor(image.id, (m) => m.status !== "processing");
    expect(i).toMatchObject({ status: "ready", kind: "image", width: 64, height: 48, duration_frames: null, fps: null, has_audio: false, proxy_status: "none", peaks_url: null, audio_levels: null });
    expect(i.poster_url).toBeTruthy();
    const ip = await api<PeaksMeta>(`/api/media/${i.id}/peaks`, { as: alice });
    expect(ip.body).toEqual({ has_audio: false, buckets: 0, per_second: 120, duration: 0, url: null });
    expect((await api(`/api/media/${i.id}/peaks.bin`, { as: alice })).status).toBe(404);
    const thumb = await api(`/api/media/${i.id}/thumb?t=3&h=24`, { as: alice });
    expect(jpegSize(thumb.buf)).toEqual({ width: 32, height: 24 });
  });

  it("deletes: 409 while a clip of the live doc uses it, ?force=1 deletes anyway; files go", async () => {
    const cut = await createCut();
    const used = (await uploadBytes(cut, "used.mp4", Buffer.from(`used ${tag}`), "video/mp4")).media;
    const unused = (await uploadBytes(cut, "unused.mp4", Buffer.from(`unused ${tag}`), "video/mp4")).media;
    const doc = emptyDoc({ clips: [makeClip({ id: "c_used", track: "t_v1", media: used.id, start: 0, in: 0, out: 30 })] });
    await collab.writeCutDoc(cut, doc, { by: alice, name: "Alice", kind: "human" }, "added a clip");
    const conflict = await api<{ code: string; clips: string[] }>(`/api/media/${used.id}`, { method: "DELETE", as: alice });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ code: "in_use", clips: ["c_used"] });
    expect((await api(`/api/media/${unused.id}`, { method: "DELETE", as: alice })).status).toBe(204);
    expect((await api(`/api/media/${unused.id}`, { as: alice })).status).toBe(404);
    expect((await api(`/api/media/${used.id}?force=1`, { method: "DELETE", as: alice })).status).toBe(204);
    expect(existsSync(join(process.env.STORAGE_DIR!, "media", cut, used.id, "original"))).toBe(false);
    expect((await api<Media[]>(`/api/cuts/${cut}/media`, { as: alice })).body).toEqual([]);
    // everyone learns: the removed media's job is cancelled
    const y = await collab.readCutYDoc(cut);
    const { readJobs } = await import("../../shared/ydoc");
    expect(readJobs(y).find((j) => j.id === used.id)).toMatchObject({ state: "cancelled", label: "Removed · used.mp4" });
    y.destroy();
  });

  it("a delete while the worker is claiming that media waits for the job: 'Removed' is the last word", async () => {
    const { mediaIdle, setMediaWorkerPaused } = await import("../../server/media/queue");
    const { readJobs } = await import("../../shared/ydoc");
    await mediaIdle();
    setMediaWorkerPaused(true);
    const cut = await createCut();
    // junk: if its job ran on the deleted row, the probe would fail and publish "Failed"
    const m = (await uploadBytes(cut, "claimed.mp4", Buffer.from(`claimed ${tag}`), "video/mp4")).media;
    // the worker's claim of this row stalls inside the database (a trigger waits for an advisory
    // lock this test holds) while the DELETE comes in. The gate is a transaction-level lock in an
    // open transaction: through a transaction-mode pooler a transaction keeps its server
    // connection, and the lock ends with it (a session lock could land on one backend and its
    // unlock on another)
    const fn = `ocl_test_claim_gate_${tag}`;
    const key = Math.floor(Math.random() * 2 ** 31);
    const gate = await db.getPool().connect();
    let open = false;
    const release = async () => {
      if (open) return;
      open = true;
      await gate.query("COMMIT");
    };
    try {
      await gate.query("BEGIN");
      await gate.query("select pg_advisory_xact_lock($1)", [key]);
      await db.query(`create function ${fn}() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(${key}); return new; end $$`);
      await db.query(`create trigger ${fn} before update on media for each row when (old.owner is null and new.owner is not null and new.id = '${m.id}') execute function ${fn}()`);
      const waiting = async (sql: string) =>
        (await db.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like $1", [sql]))[0].n > 0;
      setMediaWorkerPaused(false);
      for (const t0 = Date.now(); !(await waiting("update media m set owner%")); await new Promise((r) => setTimeout(r, 20)))
        if (Date.now() - t0 > budget(10_000)) throw new Error("the worker never claimed the media");
      const del = api(`/api/media/${m.id}?force=1`, { method: "DELETE", as: alice });
      // let the claim finish once the DELETE is in: blocked on the claimed row (no wait for the
      // job), or after a grace while the server waits for the claim itself
      const t0 = Date.now();
      while (!(await waiting("delete from media where id%")) && Date.now() - t0 < 1000) await new Promise((r) => setTimeout(r, 20));
      await release();
      expect((await del).status).toBe(204);
      await mediaIdle();
      const y = await collab.readCutYDoc(cut);
      expect(readJobs(y).find((j) => j.id === m.id)).toMatchObject({ state: "cancelled", label: "Removed · claimed.mp4" });
      y.destroy();
      expect((await api(`/api/media/${m.id}`, { as: alice })).status).toBe(404);
    } finally {
      // a gate whose COMMIT failed is dropped, never pooled mid-transaction
      gate.release(await release().then(() => undefined, (e: Error) => e));
      setMediaWorkerPaused(false);
      await db.query(`drop trigger if exists ${fn} on media`);
      await db.query(`drop function if exists ${fn}()`);
    }
  });

  it("auth matrix: viewers read, editors write, strangers see nothing", async () => {
    const cut = await createCut(alice, "Private");
    await db.query("update cuts set general_access = 'none' where id = $1", [cut]);
    await db.query("insert into cut_members (cut_id, email, role, added_by) values ($1, $2, 'viewer', $3)", [cut, vic, alice]);
    const { media } = await uploadBytes(cut, "secret.mp4", Buffer.from(`secret ${tag}`), "video/mp4");
    const mid = media.id;
    // unauthenticated
    expect((await api(`/api/cuts/${cut}/media`)).status).toBe(401);
    expect((await api(`/api/media/${mid}/content`)).status).toBe(401);
    // viewer: reads (with the dev ?as= the browser uses for <video>/<img>)
    expect((await api(`/api/cuts/${cut}/media`, { as: vic })).status).toBe(200);
    expect((await api(`/api/media/${mid}`, { as: vic })).status).toBe(200);
    expect((await api(`/api/media/${mid}/content?as=${encodeURIComponent(vic)}`)).status).toBe(200);
    expect((await declare(cut, "v.mp4", 10, "video/mp4", vic)).status).toBe(403);
    expect((await api(`/api/media/${mid}/content`, { method: "PUT", as: vic, body: new Uint8Array(3) })).status).toBe(403);
    expect((await api(`/api/media/${mid}`, { method: "DELETE", as: vic })).status).toBe(403);
    // stranger: 404 everywhere
    for (const p of [`/api/cuts/${cut}/media`, `/api/media/${mid}`, `/api/media/${mid}/content`, `/api/media/${mid}/poster`, `/api/media/${mid}/thumb?t=0`, `/api/media/${mid}/peaks`]) {
      expect((await api(p, { as: stranger })).status, p).toBe(404);
    }
    expect((await declare(cut, "s.mp4", 10, "video/mp4", stranger)).status).toBe(404);
    expect((await api(`/api/media/${mid}`, { method: "DELETE", as: stranger })).status).toBe(404);
    // unknown ids
    expect((await api(`/api/media/00000000-0000-4000-8000-000000000000`, { as: alice })).status).toBe(404);
    expect((await api(`/api/media/not-a-uuid`, { as: alice })).status).toBe(404);
  });

  it("installs the media services for the agent module", async () => {
    const { services } = await import("../../server/services");
    expect(services.available()).toBe(true);
    const cut = await createCut();
    const { media } = await uploadBytes(cut, "svc.mp4", Buffer.from(`svc ${tag}`), "video/mp4");
    expect((await services.listCutMedia(cut)).map((m) => m.id)).toEqual([media.id]);
    expect(await services.getRender("00000000-0000-4000-8000-000000000000")).toBeNull();
    await expect(services.mediaFrameJpeg("00000000-0000-4000-8000-000000000000", 0)).rejects.toMatchObject({ status: 404 });
  });
});
