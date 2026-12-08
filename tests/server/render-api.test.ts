/**
 * Renders and frames end to end on a real Postgres with a store that has NO local paths (like S3:
 * every media file goes through the capped local media cache): a 2-second lavfi cut rendered to a
 * playable MP4 with live progress, download with the cut's name, cancel mid-render (no partial
 * file anywhere), restart recovery, the frame endpoint's colours (live doc, proposed doc via the
 * services), validation and the auth matrix. Skipped without DATABASE_URL; the rendering parts
 * skip without python >= 3.11 or ffmpeg. Native Postgres only.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { emptyDoc, makeClip } from "../../shared/model/doc";
import type { CutDoc } from "../../shared/model/types";
import type { CreateMediaResponse, Cut, JobState, Media, Render } from "../../shared/protocol";
import { averageColor, countFrames, findTools, jpegSize, makeVideo, readBytes } from "../fixtures/media/make";
import { budget } from "../time";

const DB = !!process.env.DATABASE_URL;
const tools = findTools();
// a scratch tree only when the suite runs (a skipped suite runs no afterAll to remove it)
const work = DB ? mkdtempSync(join(tmpdir(), "ocl-render-test-")) : join(tmpdir(), "ocl-render-test-unused");
if (DB) {
  process.env.STORAGE_DIR = join(work, "storage");
  process.env.WORK_DIR = join(work, "work");
}
process.env.MEDIA_CACHE_BYTES = String(64 * 1024 * 1024);
if (tools) process.env.OCL_PYTHON = tools.python;

describe.skipIf(!DB)("renders + frames (Postgres, S3-like store)", () => {
  let base = "";
  let server: Server;
  const tag = `r${Date.now().toString(36)}`;
  const alice = `alice.${tag}@exowatt.com`;
  const vic = `vic.${tag}@exowatt.com`;
  const stranger = `sam.${tag}@exowatt.com`;
  const timings: Record<string, number> = {};
  let collab: typeof import("../../server/collab");
  let db: typeof import("../../server/db");
  let red: Media | null = null;
  let cutId = "";

  beforeAll(async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    // a store without localPath: media reaches ffmpeg through the local media cache, as with S3
    const storage = await import("../../server/storage");
    const fs = new storage.FsStorage(process.env.STORAGE_DIR!);
    storage.setStorageForTests({
      kind: "fs",
      putStream: (k, b, o) => fs.putStream(k, b, o),
      putFile: (k, p, o) => fs.putFile(k, p, o),
      getStream: (k) => fs.getStream(k),
      toFile: (k, p) => fs.toFile(k, p),
      getRange: (k, r, o) => fs.getRange(k, r, o),
      head: (k) => fs.head(k),
      exists: (k) => fs.exists(k),
      delete: (k) => fs.delete(k),
    });
    const { createApp } = await import("../../server/app");
    collab = await import("../../server/collab");
    db = await import("../../server/db");
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve()) as Server;
    });
    server.on("upgrade", (req, socket, head) => (collab.isCollabUpgrade(req) ? void collab.handleCollabUpgrade(req, socket, head) : socket.destroy()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cutId = await createCut("Launch film: v2 — final");
    if (tools) {
      const file = makeVideo(tools, join(work, "red.mp4"), { source: "color=c=red", seconds: 2 });
      red = await uploadFile(cutId, "red.mp4", readBytes(file));
      red = await waitMedia(red.id, (m) => m.status === "ready" && m.proxy_status === "ready");
    }
  }, 120_000);

  afterAll(async () => {
    const { renderIdle } = await import("../../server/render/queue");
    const { mediaIdle } = await import("../../server/media/queue");
    await Promise.race([Promise.all([renderIdle(), mediaIdle()]), new Promise((r) => setTimeout(r, 30_000))]);
    // guarded: a failed beforeAll is the error to report, not a TypeError here
    await collab?.closeCollab();
    if (server) await new Promise<void>((r) => server.close(() => r()));
    await db?.closeDb();
    (await import("../../server/storage")).setStorageForTests(null);
    rmSync(work, { recursive: true, force: true });
    if (Object.keys(timings).length) console.info("[render timings ms]", JSON.stringify(timings));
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

  async function createCut(name: string, as = alice): Promise<string> {
    const r = await api<Cut>("/api/cuts", { method: "POST", as, json: { name } });
    expect(r.status).toBe(201);
    return r.body.id;
  }

  async function uploadFile(cut: string, name: string, bytes: Buffer): Promise<Media> {
    const d = await api<CreateMediaResponse>(`/api/cuts/${cut}/media`, { method: "POST", as: alice, json: { name, size: bytes.length, mime: "video/mp4" } });
    expect(d.status).toBe(201);
    const put = await api<Media>(d.body.upload_url, { method: "PUT", as: alice, body: new Uint8Array(bytes), headers: { "content-type": "video/mp4" } });
    expect(put.status).toBe(200);
    return put.body;
  }

  async function waitMedia(mid: string, ok: (m: Media) => boolean): Promise<Media> {
    const t0 = Date.now();
    for (;;) {
      const r = await api<Media>(`/api/media/${mid}`, { as: alice });
      if (ok(r.body)) return r.body;
      if (r.body.status === "failed" || r.body.proxy_status === "failed") throw new Error(`media failed: ${JSON.stringify(r.body)}`);
      if (Date.now() - t0 > budget(90_000)) throw new Error(`media never got ready: ${JSON.stringify(r.body)}`);
      await new Promise((res) => setTimeout(res, 100));
    }
  }

  async function waitRender(rid: string, ok: (r: Render) => boolean, ms = 120_000): Promise<Render> {
    const t0 = Date.now();
    for (;;) {
      const r = await api<Render>(`/api/renders/${rid}`, { as: alice });
      if (ok(r.body)) return r.body;
      if (Date.now() - t0 > budget(ms)) throw new Error(`render never got there: ${JSON.stringify(r.body)}`);
      await new Promise((res) => setTimeout(res, 50));
    }
  }

  const small = (clips: CutDoc["clips"], over: Partial<CutDoc> = {}): CutDoc => emptyDoc({ width: 320, height: 180, clips, ...over });
  const setDoc = (cut: string, doc: CutDoc) => collab.writeCutDoc(cut, doc, { by: alice, name: "Alice", kind: "human" }, "set the doc");

  /** a live client on the cut's Y.Doc, collecting every state of one job */
  function watchJobs(cut: string): { states: JobState[]; close: () => void; synced: Promise<void> } {
    const doc = new Y.Doc();
    const states: JobState[] = [];
    const provider = new HocuspocusProvider({ url: `${base.replace("http", "ws")}/collab?as=${encodeURIComponent(alice)}`, name: `cut:${cut}`, document: doc, WebSocketPolyfill: WebSocket } as never);
    const jobs = doc.getMap("jobs");
    jobs.observe((e) => {
      for (const k of e.keysChanged) {
        const v = jobs.get(k) as JobState | undefined;
        if (v) states.push({ ...v });
      }
    });
    const synced = new Promise<void>((resolve) => provider.on("synced", () => resolve()));
    return { states, synced, close: () => (provider.destroy(), doc.destroy()) };
  }

  it.skipIf(!tools)("renders a 2-second cut end to end: live progress, playable MP4, download name, Range", async () => {
    await setDoc(cutId, small([makeClip({ id: "c_red", track: "t_v1", media: red!.id, start: 0, in: 0, out: 60 })]));
    const watch = watchJobs(cutId);
    await watch.synced;
    const t0 = Date.now();
    const created = await api<Render>(`/api/cuts/${cutId}/renders`, { method: "POST", as: alice, json: { preset: "final" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ status: "queued", preset: "final", content_url: null, watch_url: `/w/${created.body.id}`, by: { email: alice } });
    const rid = created.body.id;
    const done = await waitRender(rid, (r) => r.status === "ready" || r.status === "failed");
    timings.render_2s_final = Date.now() - t0;
    expect(done.status, done.error ?? "").toBe("ready");
    expect(done).toMatchObject({ duration_frames: 60, fps: 30, width: 320, height: 180, content_url: `/api/renders/${rid}/content`, download_url: `/api/renders/${rid}/content?download=1` });
    expect(done.size).toBeGreaterThan(1000);
    expect(done.manifest).toMatchObject({ schema: "orb-cut-render/1", cut: cutId, duration_frames: 60 });
    expect(done.progress).toMatchObject({ label: "Uploading" });
    // the live doc carried the progress to a connected client
    await new Promise((r) => setTimeout(r, 300));
    watch.close();
    const mine = watch.states.filter((s) => s.id === rid);
    expect(mine[0].state).toBe("queued");
    expect(mine.some((s) => s.state === "running" && /Rendering final · \d of \d · Rendering/.test(s.label))).toBe(true);
    expect(mine.at(-1)).toMatchObject({ state: "done", kind: "render", done: 60, total: 60 });

    const file = join(work, "out.mp4");
    const full = await api(done.content_url!, { as: alice });
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("video/mp4");
    writeFileSync(file, full.buf);
    expect(countFrames(tools!, file)).toBe(60);
    const dl = await api(done.download_url!, { as: alice, headers: { range: "bytes=0-9" } });
    expect(dl.status).toBe(206);
    // a non-Latin-1 cut name (em dash) still downloads: ASCII fallback + the UTF-8 name
    expect(dl.headers.get("content-disposition")).toBe(`attachment; filename="Launch film v2 _ final.mp4"; filename*=UTF-8''Launch%20film%20v2%20%E2%80%94%20final.mp4`);
    expect(dl.buf.length).toBe(10);
    const list = await api<Render[]>(`/api/cuts/${cutId}/renders`, { as: alice });
    expect(list.body[0].id).toBe(rid);
    // the work dir is gone; the media came through the capped cache
    expect(readdirSync(join(process.env.WORK_DIR!, "tmp")).filter((n) => n.includes(rid))).toEqual([]);
    expect(readdirSync(join(process.env.WORK_DIR!, "cache", "media")).some((n) => n.includes(red!.id))).toBe(true);
  });

  it.skipIf(!tools)("incremental export: a re-export renders only the chunks a change touched and says how many frames it reused", async () => {
    vi.stubEnv("RENDER_CACHE_BYTES", String(2 ** 31)); // on, whatever the environment running the tests says
    const cut = await createCut("Incremental");
    // red media, then blue with a 10-frame box: chunks [0,60) [60,75) [75,90) (the 5 frames after the box join it)
    const doc = (box: string) =>
      small([
        makeClip({ id: "c_red", track: "t_v1", media: red!.id, start: 0, in: 0, out: 60 }),
        makeClip({ id: "c_sol", track: "t_v1", start: 60, in: 0, out: 30, generator: { kind: "solid", color: "#0000ff" } }),
        makeClip({ id: "c_box", track: "t_o1", start: 75, in: 0, out: 10, generator: { kind: "solid", color: box } }),
      ]);
    // red is in the first cut's bin; this cut needs its own copy
    const mine = await uploadFile(cut, "red.mp4", readBytes(join(work, "red.mp4")));
    await waitMedia(mine.id, (m) => m.status === "ready");
    const withMine = (box: string) => {
      const d = doc(box);
      d.clips[0]!.media = mine.id;
      return d;
    };
    const exportIt = async () => {
      const created = await api<Render>(`/api/cuts/${cut}/renders`, { method: "POST", as: alice, json: { preset: "final" } });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const done = await waitRender(created.body.id, (r) => r.status === "ready" || r.status === "failed");
      expect(done.status, done.error ?? "").toBe("ready");
      expect(done.duration_frames).toBe(90);
      const file = join(work, `incr-${done.id}.mp4`);
      writeFileSync(file, (await api(done.content_url!, { as: alice })).buf);
      expect(countFrames(tools!, file)).toBe(90);
      return done;
    };
    await setDoc(cut, withMine("#00ff00"));
    const first = await exportIt();
    expect(first.reused_frames).toBe(0);
    const chunks = join(process.env.WORK_DIR!, "cache", "renders", cut);
    expect(readdirSync(chunks).filter((n) => n.endsWith(".mp4")).length).toBe(3);
    expect((await exportIt()).reused_frames).toBe(90);
    await setDoc(cut, withMine("#ff00ff"));
    const changed = await exportIt();
    expect(changed.reused_frames).toBe(75); // only the box's chunk was rendered again
    // the MCP / CLI answer says so
    const { renderOut } = await import("../../server/capabilities/out");
    expect(renderOut(changed, base).reused_frames).toBe(75);
  }, 180_000);
  afterEach(() => vi.unstubAllEnvs());

  it.skipIf(!tools)("cancel mid-render: SIGTERM, status cancelled, no partial file anywhere", async () => {
    const cut = await createCut("Long one");
    const file = makeVideo(tools!, join(work, "long.mp4"), { seconds: 2, width: 640, height: 360 });
    const m = await uploadFile(cut, "long.mp4", readBytes(file));
    await waitMedia(m.id, (x) => x.status === "ready");
    // 60 s of 1080p at the final preset: long enough to cancel in the middle
    const clips = Array.from({ length: 30 }, (_, i) => makeClip({ id: `c_${i}`, track: "t_v1", media: m.id, start: i * 60, in: 0, out: 60 }));
    await setDoc(cut, emptyDoc({ clips }));
    const created = await api<Render>(`/api/cuts/${cut}/renders`, { method: "POST", as: alice, json: { preset: "final" } });
    const rid = created.body.id;
    const running = await waitRender(rid, (r) => r.status !== "queued" && !!r.progress && r.progress.label === "Rendering" && r.progress.done > 0, 120_000);
    expect(running.status).toBe("rendering");
    const pid = (await db.query<{ pid: number }>("select pid from renders where id = $1", [rid]))[0].pid;
    expect(pid).toBeGreaterThan(0);
    const t0 = Date.now();
    const cancel = await api<Render>(`/api/renders/${rid}/cancel`, { method: "POST", as: alice });
    timings.cancel = Date.now() - t0;
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe("cancelled");
    expect(cancel.body.content_url).toBeNull();
    expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(join(process.env.STORAGE_DIR!, "renders", cut, `${rid}.mp4`))).toBe(false);
    expect(readdirSync(join(process.env.WORK_DIR!, "tmp")).filter((n) => n.includes(rid))).toEqual([]);
    expect((await api(`/api/renders/${rid}/content`, { as: alice })).status).toBe(404);
    // cancelling again is a no-op; a queued render cancels at once
    expect((await api<Render>(`/api/renders/${rid}/cancel`, { method: "POST", as: alice })).body.status).toBe("cancelled");
  }, 180_000);

  it.skipIf(!tools)("draws timeline frames: live doc colours, generators, a proposed doc, cache, bounds", async () => {
    const doc = small([
      makeClip({ id: "c_red", track: "t_v1", media: red!.id, start: 0, in: 0, out: 60 }),
      makeClip({ id: "c_blue", track: "t_v1", start: 60, in: 0, out: 30, generator: { kind: "solid", color: "#0000ff" } }),
    ]);
    await setDoc(cutId, doc);
    const t0 = Date.now();
    const f10 = await api(`/api/cuts/${cutId}/frame?f=10&w=160`, { as: alice });
    timings.frame_first = Date.now() - t0;
    expect(f10.status, f10.buf.toString()).toBe(200);
    expect(f10.headers.get("content-type")).toBe("image/jpeg");
    expect(jpegSize(f10.buf)).toEqual({ width: 160, height: 90 });
    const [r, g, b] = averageColor(tools!, f10.buf, work);
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(60);
    expect(b).toBeLessThan(60);
    const t1 = Date.now();
    const cached = await api(`/api/cuts/${cutId}/frame?f=10&w=160`, { as: alice });
    timings.frame_cached = Date.now() - t1;
    expect(Buffer.compare(cached.buf, f10.buf)).toBe(0);
    const f70 = await api(`/api/cuts/${cutId}/frame?f=70&w=64`, { as: alice });
    const blue = averageColor(tools!, f70.buf, work);
    expect(blue[2]).toBeGreaterThan(200);
    expect(blue[0]).toBeLessThan(60);
    // past the end: the background; w defaults to 640
    const past = await api(`/api/cuts/${cutId}/frame?f=500`, { as: alice });
    expect(jpegSize(past.buf)).toEqual({ width: 640, height: 360 });
    expect(averageColor(tools!, past.buf, work)[0]).toBeLessThan(30);
    expect((await api(`/api/cuts/${cutId}/frame`, { as: alice })).status).toBe(400);
    expect((await api(`/api/cuts/${cutId}/frame?f=1.5`, { as: alice })).status).toBe(400);
    // the agent draws a proposed doc (green) without touching the live one
    const { services } = await import("../../server/services");
    const proposed = small([makeClip({ id: "c_g", track: "t_v1", start: 0, in: 0, out: 30, generator: { kind: "solid", color: "#00ff00" } })]);
    const green = await services.renderFrameJpeg(cutId, 5, { width: 96, doc: proposed as unknown as Record<string, unknown> });
    expect(jpegSize(green).width).toBe(96);
    const gc = averageColor(tools!, green, work);
    expect(gc[1]).toBeGreaterThan(200);
    expect(gc[0]).toBeLessThan(60);
    // one media frame, by width
    const mf = await services.mediaFrameJpeg(red!.id, 0.5, { width: 128 });
    expect(jpegSize(mf)).toEqual({ width: 128, height: 72 });
    expect(averageColor(tools!, mf, work)[0]).toBeGreaterThan(200);
  });

  it.skipIf(!tools)("services.startRender / getRender queue and report like the API", async () => {
    const { services } = await import("../../server/services");
    await setDoc(cutId, small([makeClip({ id: "c_red", track: "t_v1", media: red!.id, start: 0, in: 0, out: 30 })]));
    const r = await services.startRender(cutId, alice, { preset: "preview", start: 5, end: 20 });
    expect(r).toMatchObject({ status: "queued", start: 5, end: 20, preset: "preview" });
    const done = await waitRender(r.id, (x) => x.status === "ready" || x.status === "failed");
    expect(done.status, done.error ?? "").toBe("ready");
    expect(done.duration_frames).toBe(15);
    expect((await services.getRender(r.id))?.status).toBe("ready");
  });

  it.skipIf(!tools)("partial exports (chapter, start/end; preview and final) only need the media inside their range; the mix's loudness is measured", async () => {
    // red media 0-30 (Act 1), a blue solid 30-60 (Act 2): the server fetches no media for Act 2
    const doc = small(
      [
        makeClip({ id: "c_red", track: "t_v1", media: red!.id, start: 0, in: 0, out: 30 }),
        makeClip({ id: "c_blue", track: "t_v1", start: 30, in: 0, out: 30, generator: { kind: "solid", color: "#0000ff" } }),
      ],
      {
        scenes: [
          { id: "s1", name: "Red", start: 0, end: 30, color: "#5B8DEF" },
          { id: "s2", name: "Blue", start: 30, end: 60, color: "#A3C95E" },
        ],
        chapters: [
          { id: "ch1", name: "Act 1", scenes: ["s1"], color: "#6E8BFF" },
          { id: "ch2", name: "Act 2", scenes: ["s2"], color: "#3FBF9A" },
        ],
      },
    );
    await setDoc(cutId, doc);
    const asks = [
      { preset: "final", chapter: "ch2" },
      { preset: "preview", chapter: "ch2" },
      { preset: "final", start: 30, end: 60 },
      { preset: "preview", start: 35, end: 60 },
      { preset: "master", start: 30, end: 60 },
    ];
    for (const ask of asks) {
      const created = await api<Render>(`/api/cuts/${cutId}/renders`, { method: "POST", as: alice, json: ask });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const done = await waitRender(created.body.id, (r) => r.status === "ready" || r.status === "failed");
      expect(done.status, `${JSON.stringify(ask)}: ${done.error ?? ""}`).toBe("ready");
      expect(done.duration_frames).toBe(ask.chapter ? 30 : 60 - ask.start!);
      const file = join(work, `partial-${done.id}.mp4`);
      writeFileSync(file, (await api(done.content_url!, { as: alice })).buf);
      expect(countFrames(tools!, file)).toBe(done.duration_frames);
      // nothing in range makes a sound: the mix is silent (no measurable loudness), but it was measured
      expect(done.audio_levels).toMatchObject({ lufs: null });
    }
    // the chapter WITH the media renders too (the media is fetched), and its mix is measured
    const act1 = await api<Render>(`/api/cuts/${cutId}/renders`, { method: "POST", as: alice, json: { preset: "preview", chapter: "ch1" } });
    const done1 = await waitRender(act1.body.id, (r) => r.status === "ready" || r.status === "failed");
    expect(done1.status, done1.error ?? "").toBe("ready");
    expect(done1.duration_frames).toBe(30);
    expect(Object.keys(done1.audio_levels ?? {}).sort()).toEqual(["lufs", "mean_db", "peak_db", "true_peak_db"]);
  }, 180_000);

  it("validates: empty timeline 422, unknown chapter 400, bad range 400, media not ready 409", async () => {
    const cut = await createCut("Empty");
    const empty = await api<{ code: string }>(`/api/cuts/${cut}/renders`, { method: "POST", as: alice, json: { preset: "final" } });
    expect(empty.status).toBe(422);
    expect(empty.body.code).toBe("empty_range");
    await setDoc(cut, small([makeClip({ id: "c_t", track: "t_v1", start: 0, in: 0, out: 30, generator: { kind: "solid", color: "#ff0000" } })]));
    expect((await api(`/api/cuts/${cut}/renders`, { method: "POST", as: alice, json: { preset: "final", chapter: "ch_nope" } })).status).toBe(400);
    expect((await api(`/api/cuts/${cut}/renders`, { method: "POST", as: alice, json: { preset: "final", start: 20, end: 10 } })).status).toBe(400);
    expect((await api(`/api/cuts/${cut}/renders`, { method: "POST", as: alice, json: { preset: "huge" } })).status).toBe(400);
    expect((await api(`/api/cuts/${cut}/renders`, { method: "POST", as: alice, json: { preset: "final", start: 40 } })).status).toBe(422);
    // a clip on media that is still uploading
    const d = await api<CreateMediaResponse>(`/api/cuts/${cut}/media`, { method: "POST", as: alice, json: { name: "x.mp4", size: 10, mime: "video/mp4" } });
    await setDoc(cut, small([makeClip({ id: "c_m", track: "t_v1", media: d.body.media.id, start: 0, in: 0, out: 30 })]));
    const notReady = await api<{ code: string; detail: string }>(`/api/cuts/${cut}/renders`, { method: "POST", as: alice, json: { preset: "final" } });
    expect(notReady.status).toBe(409);
    expect(notReady.body.code).toBe("media_not_ready");
    // the message names the media (id) and the clips that use it
    expect(notReady.body.detail).toContain(`“x.mp4” (${d.body.media.id}) is uploading, used by clip c_m`);
    const frame = await api<{ code: string }>(`/api/cuts/${cut}/frame?f=1`, { as: alice });
    expect(frame.status).toBe(409);
  });

  it("restart recovery: a dead worker's render is requeued once, then failed; queued ones cancel at once", async () => {
    const cut = await createCut("Recovery");
    const { cancelRender, recoverRenders, renderIdle, setRenderWorkerPaused } = await import("../../server/render/queue");
    const store = (await import("../../server/media/util")).storeId();
    const insert = async (status: string, attempts: number, inStore: string) =>
      (
        await db.query<{ id: string }>(
          `insert into renders (cut_id, preset, status, doc, created_by, store, owner, heartbeat_at, attempts)
           values ($1, 'final', $2, '{}'::jsonb, $3, $4, 'gone-host:1:x', now() - interval '1 hour', $5) returning id`,
          [cut, status, alice, inStore, attempts],
        )
      )[0].id;
    // rows of another store are not ours: untouched by recovery
    const foreign = await insert("rendering", 0, `${store}:other`);
    const dead1 = await insert("rendering", 1, store);
    const dead2 = await insert("uploading", 2, store);
    // hold the render queue so the requeued row stays observable
    await renderIdle();
    setRenderWorkerPaused(true);
    await recoverRenders();
    const rows = await db.query<{ id: string; status: string; error: string | null }>("select id, status, error from renders where id = any($1::uuid[])", [[foreign, dead1, dead2]]);
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by[foreign].status).toBe("rendering");
    expect(by[dead1].status).toBe("queued");
    expect(by[dead2]).toMatchObject({ status: "failed", error: "The server restarted during this render; start it again." });
    const c = await cancelRender(dead1);
    expect(c?.status).toBe("cancelled");
    setRenderWorkerPaused(false);
    await db.query("delete from renders where id = $1", [foreign]);
  });

  it("auth matrix: viewers read, editors write, strangers see nothing", async () => {
    const cut = await createCut("Private renders");
    await setDoc(cut, small([makeClip({ id: "c_t", track: "t_v1", start: 0, in: 0, out: 15, generator: { kind: "solid", color: "#ff0000" } })]));
    const r = await api<Render>(`/api/cuts/${cut}/renders`, { method: "POST", as: alice, json: { preset: "preview" } });
    expect(r.status).toBe(201);
    await db.query("update cuts set general_access = 'none' where id = $1", [cut]);
    await db.query("insert into cut_members (cut_id, email, role, added_by) values ($1, $2, 'viewer', $3)", [cut, vic, alice]);
    expect((await api(`/api/cuts/${cut}/renders`)).status).toBe(401);
    expect((await api(`/api/cuts/${cut}/renders`, { as: vic })).status).toBe(200);
    expect((await api(`/api/renders/${r.body.id}`, { as: vic })).status).toBe(200);
    expect((await api(`/api/cuts/${cut}/renders`, { method: "POST", as: vic, json: { preset: "final" } })).status).toBe(403);
    expect((await api(`/api/renders/${r.body.id}/cancel`, { method: "POST", as: vic })).status).toBe(403);
    for (const p of [`/api/cuts/${cut}/renders`, `/api/renders/${r.body.id}`, `/api/renders/${r.body.id}/content`, `/api/cuts/${cut}/frame?f=0`]) {
      expect((await api(p, { as: stranger })).status, p).toBe(404);
    }
    expect((await api(`/api/renders/${r.body.id}/cancel`, { method: "POST", as: stranger })).status).toBe(404);
    expect((await api(`/api/renders/00000000-0000-4000-8000-000000000000`, { as: alice })).status).toBe(404);
    if (tools) {
      const done = await waitRender(r.body.id, (x) => x.status === "ready" || x.status === "failed");
      expect(done.status, done.error ?? "").toBe("ready");
      expect((await api(done.content_url!, { as: vic })).status).toBe(200);
      expect((await api(`/api/cuts/${cut}/frame?f=0&w=64&as=${encodeURIComponent(vic)}`)).status).toBe(200);
    }
  });
});
