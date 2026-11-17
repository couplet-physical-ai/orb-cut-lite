/**
 * The security review's media/render findings end to end on a real Postgres and the filesystem
 * store (skipped without DATABASE_URL; the parts that run the renderer skip without python >= 3.11
 * or ffmpeg). Native Postgres only.
 *  - M7: a 5th concurrent upload gets 429 `busy`; declared bytes in flight count in the disk check;
 *  - M5: a failed render whose settle hits a DB failure, and a media job whose scratch directory
 *    cannot be made, do not crash the process and the queues go on;
 *  - L4: tiny timeout knobs make probe and render fail cleanly ("took too long"), the queues go on;
 *  - L3: a cut named "-rf" (and a chapter "-rf") renders;
 *  - L11: a frame the renderer fails on answers a generic 500; its stderr goes to the server log.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { emptyDoc, makeClip } from "../../shared/model/doc";
import type { CutDoc } from "../../shared/model/types";
import type { CreateMediaResponse, Cut, Media, Render } from "../../shared/protocol";
import { findTools, makeVideo, readBytes } from "../fixtures/media/make";
import { budget } from "../time";

const DB = !!process.env.DATABASE_URL;
const tools = findTools();
const work = DB ? mkdtempSync(join(tmpdir(), "ocl-sec-media-")) : join(tmpdir(), "ocl-sec-media-unused");
if (DB) {
  process.env.STORAGE_DIR = join(work, "storage");
  process.env.WORK_DIR = join(work, "work");
}
if (tools) process.env.OCL_PYTHON = tools.python;

describe.skipIf(!DB)("media/render robustness (Postgres)", () => {
  let base = "";
  let server: Server;
  const tag = `s${Date.now().toString(36)}`;
  const alice = `alice.${tag}@exowatt.com`;
  let collab: typeof import("../../server/collab");
  let db: typeof import("../../server/db");
  let upload: typeof import("../../server/media/upload");
  const unhandled: unknown[] = [];
  const onUnhandled = (r: unknown) => unhandled.push(r);

  beforeAll(async () => {
    process.on("unhandledRejection", onUnhandled);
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
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    const { renderIdle } = await import("../../server/render/queue");
    const { mediaIdle } = await import("../../server/media/queue");
    await Promise.race([Promise.all([renderIdle(), mediaIdle()]), new Promise((r) => setTimeout(r, 30_000))]);
    process.off("unhandledRejection", onUnhandled);
    // guarded: a failed beforeAll is the error to report, not a TypeError here
    await collab?.closeCollab();
    if (server) await new Promise<void>((r) => server.close(() => r()));
    await db?.closeDb();
    rmSync(work, { recursive: true, force: true });
  }, 60_000);

  const api = async <T = unknown>(path: string, init: RequestInit & { as?: string; json?: unknown } = {}) => {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
    headers["x-dev-user"] = init.as ?? alice;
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

  const createCut = async (name = "Robustness") => {
    const r = await api<Cut>("/api/cuts", { method: "POST", json: { name } });
    expect(r.status).toBe(201);
    return r.body.id;
  };
  const declare = (cut: string, name: string, size: number) => api<CreateMediaResponse>(`/api/cuts/${cut}/media`, { method: "POST", json: { name, size, mime: "video/mp4" } });
  const uploadFile = async (cut: string, name: string, bytes: Buffer): Promise<Media> => {
    const d = await declare(cut, name, bytes.length);
    expect(d.status).toBe(201);
    const put = await api<Media>(d.body.upload_url, { method: "PUT", body: new Uint8Array(bytes), headers: { "content-type": "video/mp4" } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    return put.body;
  };
  const waitMedia = async (mid: string, ok: (m: Media) => boolean, ms = 60_000): Promise<Media> => {
    const t0 = Date.now();
    for (;;) {
      const r = await api<Media>(`/api/media/${mid}`);
      if (ok(r.body)) return r.body;
      if (Date.now() - t0 > budget(ms)) throw new Error(`media never got there: ${JSON.stringify(r.body)}`);
      await new Promise((res) => setTimeout(res, 50));
    }
  };
  const waitRender = async (rid: string, ok: (r: Render) => boolean, ms = 60_000): Promise<Render> => {
    const t0 = Date.now();
    for (;;) {
      const r = await api<Render>(`/api/renders/${rid}`);
      if (ok(r.body)) return r.body;
      if (Date.now() - t0 > budget(ms)) throw new Error(`render never got there: ${JSON.stringify(r.body)}`);
      await new Promise((res) => setTimeout(res, 50));
    }
  };
  const settled = (r: Render) => r.status === "ready" || r.status === "failed" || r.status === "cancelled";
  const small = (clips: CutDoc["clips"], over: Partial<CutDoc> = {}): CutDoc => emptyDoc({ width: 320, height: 180, clips, ...over });
  const setDoc = (cut: string, doc: CutDoc) => collab.writeCutDoc(cut, doc, { by: alice, name: "Alice", kind: "human" }, "set the doc");
  // the smallest real video (no sound, so no peaks step): what these tests need is a job, not pixels
  const tinyVideo = (name: string, color: string) => readBytes(makeVideo(tools!, join(work, name), { seconds: 0.5, width: 64, height: 36, audio: false, source: `color=c=${color}` }));
  const solid = (id: string, frames: number, color = "#ff0000") => makeClip({ id, track: "t_v1", start: 0, in: 0, out: frames, generator: { kind: "solid", color } });
  const idle = async () => {
    const { renderIdle } = await import("../../server/render/queue");
    const { mediaIdle } = await import("../../server/media/queue");
    await Promise.all([renderIdle(), mediaIdle()]);
  };

  it("M7: a 5th concurrent upload gets 429 busy; bytes in flight count against the free disk", async () => {
    const { freeBytes } = await import("../../server/media/util");
    const { setMediaWorkerPaused } = await import("../../server/media/queue");
    const cut = await createCut("Uploads");
    // the uploads are junk bytes: processing them (a probe each, ~15 s for five on a loaded CI box)
    // is not what this test is about. Hold the media queue and drop this cut's rows afterwards.
    await idle();
    setMediaWorkerPaused(true);
    onTestFinished(async () => {
      await db.query("delete from media where cut_id = $1", [cut]);
      setMediaWorkerPaused(false);
    });
    const GiB = 1024 ** 3;
    const free = (await freeBytes(process.env.WORK_DIR!)) ?? 0;
    const diskCheck = free > 6 * GiB;
    const sizes = [diskCheck ? GiB : 4096, 4096, 4096, 4096];
    const held = await Promise.all(sizes.map((size, i) => declare(cut, `held-${i}.mp4`, size)));
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const puts = held.map((d, i) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controllers[i] = c;
          c.enqueue(new Uint8Array(1024).fill(i + 1));
        },
      });
      return fetch(base + d.body.upload_url, { method: "PUT", body, duplex: "half", headers: { "x-dev-user": alice, "content-type": "video/mp4" } } as RequestInit)
        .then((r) => r.status)
        .catch(() => -1);
    });
    // release the held uploads whatever happens, so a failure never leaks slots into later tests
    let released = false;
    try {
      // the slot is taken synchronously but the declared bytes only after the disk check's await:
      // wait for both, or an upload can be seen holding a slot with its bytes not yet counted
      const sum = sizes.reduce((a, b) => a + b, 0);
      const t0 = Date.now();
      for (;;) {
        const now = upload.uploadsInFlight();
        if (now.uploads === 4 && now.bytes === sum) break;
        if (Date.now() - t0 > budget(10_000)) throw new Error(`in flight ${JSON.stringify(now)}, expected 4 uploads and ${sum} bytes`);
        await new Promise((r) => setTimeout(r, 10));
      }

      // the 5th: refused at once, before its body is read
      const fifth = await declare(cut, "fifth.mp4", 10);
      const busy = await api<{ code: string; detail: string }>(fifth.body.upload_url, { method: "PUT", body: new Uint8Array(10), headers: { "content-type": "video/mp4" } });
      expect(busy.status).toBe(429);
      expect(busy.body.code).toBe("busy");
      expect(busy.headers.get("retry-after")).toBe("5");

      // a reserve that fits the disk only without the 1 GiB in flight
      const keep = upload.mediaLimits.minFreeBytes;
      if (diskCheck) {
        upload.mediaLimits.minFreeBytes = free - GiB / 2;
        try {
          const short = await declare(cut, "short.mp4", 1000);
          expect(short.status).toBe(507);
        } finally {
          upload.mediaLimits.minFreeBytes = keep;
        }
      }

      // let them go: the big one is cut off, the small ones finish
      controllers[0].error(new Error("client went away"));
      for (let i = 1; i < 4; i++) {
        controllers[i].enqueue(new Uint8Array(4096 - 1024).fill(i + 1));
        controllers[i].close();
      }
      released = true;
      const statuses = await Promise.all(puts);
      expect(statuses.slice(1)).toEqual([200, 200, 200]);
      const t1 = Date.now();
      while (upload.uploadsInFlight().uploads > 0) {
        if (Date.now() - t1 > budget(10_000)) throw new Error("uploads never finished");
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(upload.uploadsInFlight()).toEqual({ uploads: 0, bytes: 0 });
      // a slot is free again
      expect((await api(fifth.body.upload_url, { method: "PUT", body: new Uint8Array(10).fill(9), headers: { "content-type": "video/mp4" } })).status).toBe(200);
      if (diskCheck) {
        upload.mediaLimits.minFreeBytes = free - GiB / 2;
        try {
          expect((await declare(cut, "fits.mp4", 1000)).status).toBe(201);
        } finally {
          upload.mediaLimits.minFreeBytes = keep;
        }
      }
    } finally {
      if (!released) {
        for (const c of controllers) {
          try {
            c?.close();
          } catch {
            // already errored or closed
          }
        }
        await Promise.all(puts);
      }
    }
  });

  it("M5: a render whose settle hits a DB failure does not crash; the render queue goes on", async () => {
    const { setRenderSettleRetryMs, setRenderWorkerPaused } = await import("../../server/render/queue");
    const { storeId } = await import("../../server/media/util");
    const cutA = await createCut("Settle fails");
    const cutB = await createCut("Next in line");
    // a ready media row (no file needed: it is made not-ready before the worker gets to it)
    const m = (
      await db.query<{ id: string }>(
        `insert into media (cut_id, name, kind, mime, size, status, created_by, store, duration_frames, fps, width, height, has_audio)
         values ($1, 'gone.mp4', 'video', 'video/mp4', 10, 'ready', $2, $3, 30, 30, 320, 180, false) returning id`,
        [cutA, alice, storeId()],
      )
    )[0].id;
    await setDoc(cutA, small([makeClip({ id: "c_m", track: "t_v1", media: m, start: 0, in: 0, out: 30 })]));
    await setDoc(cutB, small([solid("c_b", 10)]));
    const fn = `ocl_test_settle_${tag}`;
    await db.query(`create function ${fn}() returns trigger language plpgsql as $$ begin raise exception 'forced settle failure (test)'; end $$`);
    await db.query(`create trigger ${fn} before update on renders for each row when (new.cut_id = '${cutA}' and new.status in ('failed', 'cancelled')) execute function ${fn}()`);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    setRenderSettleRetryMs(5);
    try {
      await idle();
      setRenderWorkerPaused(true);
      const a = await api<Render>(`/api/cuts/${cutA}/renders`, { method: "POST", json: { preset: "preview" } });
      expect(a.status, JSON.stringify(a.body)).toBe(201);
      const b = await api<Render>(`/api/cuts/${cutB}/renders`, { method: "POST", json: { preset: "preview" } });
      expect(b.status).toBe(201);
      await db.query("update media set status = 'processing' where id = $1", [m]);
      setRenderWorkerPaused(false);
      if (tools) {
        const done = await waitRender(b.body.id, settled);
        expect(done.status, done.error ?? "").toBe("ready");
      }
      await idle();
      // A could not be recorded as failed (restart recovery finishes it); nothing escaped
      expect((await db.query<{ status: string }>("select status from renders where id = $1", [a.body.id]))[0].status).toBe("rendering");
      expect(errors.mock.calls.some((c) => String(c[0]).includes(`${a.body.id}: could not record it as failed`))).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      errors.mockRestore();
      setRenderSettleRetryMs(500);
      setRenderWorkerPaused(false);
      await db.query(`drop trigger if exists ${fn} on renders`);
      await db.query(`drop function if exists ${fn}()`);
      await db.query("delete from renders where cut_id = $1", [cutA]);
    }
  });

  it.skipIf(!tools)("M5: a media job whose scratch directory cannot be made fails cleanly; the next one is ready", async () => {
    await idle();
    const cut = await createCut("No scratch");
    const tmp = join(process.env.WORK_DIR!, "tmp");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // like ENOSPC/EACCES, mkdir fails: a regular file where the scratch root must be (EEXIST). Not
    // a chmod: CI runs as root, and root writes into a 0500 directory.
    rmSync(tmp, { recursive: true, force: true });
    writeFileSync(tmp, "not a directory\n");
    let failed: Media;
    try {
      const m = await uploadFile(cut, "a.mp4", tinyVideo("a.mp4", "red"));
      failed = await waitMedia(m.id, (x) => x.status !== "processing");
      await idle();
    } finally {
      rmSync(tmp, { force: true });
      mkdirSync(tmp, { recursive: true });
      errors.mockRestore();
    }
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/work disk is full or not writable right now \(EEXIST\)/);
    expect(failed.error).not.toContain(tmp);
    const ok = await uploadFile(cut, "b.mp4", tinyVideo("b.mp4", "green"));
    expect((await waitMedia(ok.id, (x) => x.status !== "processing")).status).toBe("ready");
    expect(unhandled).toEqual([]);
  });

  it.skipIf(!tools)("L4: tiny timeout knobs stop probe and render cleanly; the queues go on", async () => {
    const { liveChildGroups } = await import("../../server/media/child");
    await idle();
    const cut = await createCut("Timeouts");
    process.env.MEDIA_TIMEOUT_MIN_MS = "1";
    process.env.MEDIA_TIMEOUT_FACTOR = "0.000001";
    try {
      const m = await uploadFile(cut, "slow.mp4", tinyVideo("slow.mp4", "blue"));
      const failed = await waitMedia(m.id, (x) => x.status !== "processing");
      expect(failed.status).toBe("failed");
      expect(failed.error).toMatch(/^Reading this file took too long \(over 1 ms\)/);
      await setDoc(cut, small([solid("c_t", 10)]));
      const r = await api<Render>(`/api/cuts/${cut}/renders`, { method: "POST", json: { preset: "preview" } });
      const timedOut = await waitRender(r.body.id, settled);
      expect(timedOut.status).toBe("failed");
      expect(timedOut.error).toMatch(/^The render took too long \(over 1 ms\)/);
      await idle();
      expect(liveChildGroups()).toEqual([]);
    } finally {
      delete process.env.MEDIA_TIMEOUT_MIN_MS;
      delete process.env.MEDIA_TIMEOUT_FACTOR;
    }
    const r2 = await api<Render>(`/api/cuts/${cut}/renders`, { method: "POST", json: { preset: "preview" } });
    expect((await waitRender(r2.body.id, settled)).status).toBe("ready");
    const m2 = await uploadFile(cut, "fine.mp4", tinyVideo("fine.mp4", "yellow"));
    expect((await waitMedia(m2.id, (x) => x.status !== "processing")).status).toBe("ready");
  });

  it.skipIf(!tools)("L3: a cut named '-rf' renders (whole, and its chapter '-rf'), titled '-rf'", async () => {
    const cut = await createCut("-rf");
    await setDoc(
      cut,
      small([solid("c_1", 30)], {
        scenes: [{ id: "s_1", name: "One", start: 0, end: 12, color: "#5B8DEF" }],
        chapters: [{ id: "-rf", name: "--help", scenes: ["s_1"], color: "#5B8DEF" }],
      }),
    );
    const whole = await api<Render>(`/api/cuts/${cut}/renders`, { method: "POST", json: { preset: "preview" } });
    expect(whole.status).toBe(201);
    const chapter = await api<Render>(`/api/cuts/${cut}/renders`, { method: "POST", json: { preset: "preview", chapter: "-rf" } });
    expect(chapter.status, JSON.stringify(chapter.body)).toBe(201);
    const w = await waitRender(whole.body.id, settled);
    expect(w.status, w.error ?? "").toBe("ready");
    expect(w.duration_frames).toBe(30);
    const c = await waitRender(chapter.body.id, settled);
    expect(c.status, c.error ?? "").toBe("ready");
    expect(c.duration_frames).toBe(12);
    const file = join(process.env.STORAGE_DIR!, "renders", cut, `${w.id}.mp4`);
    const probe = spawnSync(tools!.ffprobe, ["-v", "error", "-show_entries", "format_tags=title", "-of", "default=nw=1:nk=1", file], { encoding: "utf8" });
    expect(probe.stdout.trim()).toBe("-rf");
  });

  it("L11: a frame the renderer fails on is a generic 500; the renderer's stderr goes to the server log", async () => {
    await idle();
    const cut = await createCut("Frame fails");
    await setDoc(cut, small([solid("c_f", 30, "#00ff00")]));
    const fake = join(work, "crash-python");
    writeFileSync(fake, `#!/bin/sh\necho "Traceback (most recent call last): /srv/secret/renderer/path.py line 1" >&2\nexit 1\n`);
    chmodSync(fake, 0o755);
    const keep = process.env.OCL_PYTHON;
    process.env.OCL_PYTHON = fake;
    const warns = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const r = await api<{ detail: string; code: string }>(`/api/cuts/${cut}/frame?f=3&w=111`);
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ detail: "Frame 3 could not be drawn.", code: "render_failed" });
      expect(r.buf.toString("utf8")).not.toContain("/srv/secret");
      expect(warns.mock.calls.some((c) => c.join(" ").includes("/srv/secret/renderer/path.py"))).toBe(true);
    } finally {
      warns.mockRestore();
      if (keep === undefined) delete process.env.OCL_PYTHON;
      else process.env.OCL_PYTHON = keep;
    }
  });
});
