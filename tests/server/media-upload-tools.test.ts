/**
 * media_upload over /mcp (FIXES item 15): re-declaring the same name + size (same person, bytes not
 * sent) answers the pending media with a fresh URL instead of a second placeholder; `files`
 * declares several in one call (one upload each, bad files refused before anything is declared);
 * a placeholder whose bytes never come expires (`upload_expires_at`, pushed on by a re-declare;
 * kept while a clip uses it or bytes are arriving); a second PUT while the first streams is 409.
 * Skipped without DATABASE_URL. Native Postgres only.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;
const work = DB ? mkdtempSync(join(tmpdir(), "ocl-upload-tools-")) : join(tmpdir(), "ocl-upload-tools-unused");
if (DB) {
  process.env.STORAGE_DIR = join(work, "storage");
  process.env.WORK_DIR = join(work, "work");
}

type Json = any;

describe.skipIf(!DB)("media_upload: re-declare, files[], placeholder expiry (Postgres, live server)", () => {
  let srv: TestServer;
  const tag = `u${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const ada = `ada.${tag}@exowatt.com`;
  let cutId = "";
  let db: typeof import("../../server/db");
  let upload: typeof import("../../server/media/upload");

  beforeAll(async () => {
    srv = await startServer();
    db = await import("../../server/db");
    upload = await import("../../server/media/upload");
    // junk bytes here: no processing
    const q = await import("../../server/media/queue");
    await q.mediaIdle();
    q.setMediaWorkerPaused(true);
    const made = await ok(ada, "cut_create", { name: `Uploads ${tag}` });
    cutId = made.data.cut.id;
    await ok(ada, "share_set", { cut: cutId, general_access: "none" });
  }, 60_000);

  afterAll(async () => {
    upload?.setPlaceholderInUseForTests(null);
    if (db && cutId) await db.query("delete from media where cut_id = $1", [cutId]).catch(() => {});
    const q = await import("../../server/media/queue");
    q.setMediaWorkerPaused(false);
    await srv?.close();
    rmSync(work, { recursive: true, force: true });
  }, 60_000);

  let id = 1;
  async function call(as: string, name: string, args: Record<string, unknown>): Promise<{ data: Json; error: Json; text: string }> {
    const r = await fetch(`${srv.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-dev-user": as },
      body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Json;
    expect(j.error, JSON.stringify(j.error)).toBeUndefined();
    const res = j.result;
    return { data: res.isError ? null : res.structuredContent, error: res.isError ? res.structuredContent.error : null, text: res.content[0].text };
  }
  async function ok(as: string, name: string, args: Record<string, unknown>) {
    const r = await call(as, name, args);
    expect(r.error, `${name}: ${JSON.stringify(r.error)}`).toBeNull();
    return r;
  }
  const rows = async (name: string) => db.query<{ id: string; status: string; upload_expires_at: Date | null }>("select id, status, upload_expires_at from media where cut_id = $1 and name = $2 order by created_at", [cutId, name]);

  it("re-declaring the same name + size answers the pending media with a fresh URL (no second placeholder)", async () => {
    const first = await ok(ada, "media_upload", { cut: cutId, name: "sunrise.mp4", size: 1000, mime: "video/mp4" });
    expect(first.data).toMatchObject({ reused: false, media: { name: "sunrise.mp4", status: "uploading" }, uploads: [{ reused: false }] });
    expect(first.text).toMatch(/Placeholders that never get their bytes are removed 2 h after the last declare/);
    const again = await ok(ada, "media_upload", { cut: cutId, name: "sunrise.mp4", size: 1000, mime: "video/mp4" });
    expect(again.data.reused).toBe(true);
    expect(again.data.media.id).toBe(first.data.media.id);
    expect(again.data.upload).toMatchObject({ method: "PUT", max_bytes: 1000 });
    expect(again.text).toContain(`“sunrise.mp4” (${first.data.media.id}) was already declared by you`);
    expect(await rows("sunrise.mp4")).toHaveLength(1);
    // the name still resolves to one media
    expect((await ok(ada, "media_get", { cut: cutId, media: "sunrise.mp4" })).data.media.id).toBe(first.data.media.id);
    // another size, or another person: a new placeholder
    const other = await ok(ada, "media_upload", { cut: cutId, name: "sunrise.mp4", size: 2000, mime: "video/mp4" });
    expect(other.data.reused).toBe(false);
    expect(await rows("sunrise.mp4")).toHaveLength(2);
    // the fresh URL works; once the bytes are in, the same declare makes a new placeholder (not the uploaded one)
    const put = await fetch(again.data.upload.url, { method: "PUT", headers: again.data.upload.headers, body: new Uint8Array(1000).fill(7) });
    expect(put.status).toBe(200);
    const after = await ok(ada, "media_upload", { cut: cutId, name: "sunrise.mp4", size: 1000, mime: "video/mp4" });
    expect(after.data.reused).toBe(false);
    expect(after.data.media.id).not.toBe(first.data.media.id);
  });

  it("files: several uploads in one call, one entry each, in order; a bad file refuses the whole call", async () => {
    const r = await ok(ada, "media_upload", {
      cut: cutId,
      files: [
        { name: "a.mp4", size: 1200 },
        { name: "logo.png", size: 3400, mime: "image/png" },
        { name: "music.wav", size: 5600 },
      ],
    });
    expect(r.data.uploads).toHaveLength(3);
    expect(r.data.uploads.map((u: Json) => [u.media.name, u.media.kind, u.upload.max_bytes, u.upload.headers["content-type"], u.reused])).toEqual([
      ["a.mp4", "video", 1200, "video/mp4", false],
      ["logo.png", "image", 3400, "image/png", false],
      ["music.wav", "audio", 5600, expect.stringMatching(/^audio\//), false],
    ]);
    expect(r.data.media.id).toBe(r.data.uploads[0].media.id);
    expect(r.text).toMatch(/^3 uploads declared in “Uploads .*” \(0 reused\):\n1\. Declared “a\.mp4”/);
    // again: all three reused
    const again = await ok(ada, "media_upload", { cut: cutId, files: [{ name: "a.mp4", size: 1200 }, { name: "logo.png", size: 3400 }, { name: "music.wav", size: 5600 }] });
    expect(again.data.uploads.map((u: Json) => u.reused)).toEqual([true, true, true]);
    expect(again.data.uploads.map((u: Json) => u.media.id)).toEqual(r.data.uploads.map((u: Json) => u.media.id));
    // a bad type anywhere: nothing declared
    const before = (await db.query("select count(*)::int as n from media where cut_id = $1", [cutId]))[0] as { n: number };
    const bad = await call(ada, "media_upload", { cut: cutId, files: [{ name: "b.mp4", size: 10 }, { name: "notes.txt", size: 10 }] });
    expect(bad.error).toMatchObject({ code: "unsupported_media_type" });
    expect(bad.error.details.errors).toEqual([{ path: "files[1]", message: "“notes.txt” is not a video, audio or image file" }]);
    expect(((await db.query("select count(*)::int as n from media where cut_id = $1", [cutId]))[0] as { n: number }).n).toBe(before.n);
    // both forms, or neither: invalid_input
    expect((await call(ada, "media_upload", { cut: cutId, name: "x.mp4", size: 1, files: [{ name: "y.mp4", size: 1 }] })).error.code).toBe("invalid_input");
    expect((await call(ada, "media_upload", { cut: cutId, name: "x.mp4" })).error).toMatchObject({ code: "invalid_input", message: expect.stringContaining("needs size") });
  });

  it("placeholders expire 2 h after the last declare (not while a clip uses them or bytes arrive); expired ones never make a name ambiguous", async () => {
    const m = await ok(ada, "media_upload", { cut: cutId, name: "orphan.mp4", size: 999 });
    const [row] = await rows("orphan.mp4");
    // the expiry: the URL's hour + the hour of grace
    const left = (row.upload_expires_at!.getTime() - Date.now()) / 1000;
    expect(left).toBeGreaterThan(7200 - 60);
    expect(left).toBeLessThanOrEqual(7200 + 5);
    // not expired yet: kept
    expect(await upload.expirePlaceholders(cutId)).toEqual([]);
    // past its expiry but touched recently (bytes arriving): kept
    await db.query("update media set upload_expires_at = now() - interval '1 minute' where id = $1", [m.data.media.id]);
    expect(await upload.expirePlaceholders(cutId)).toEqual([]);
    // abandoned, but a clip uses it: kept
    await db.query("update media set updated_at = now() - interval '3 hours' where id = $1", [m.data.media.id]);
    upload.setPlaceholderInUseForTests(async (_c, mid) => mid === m.data.media.id);
    expect(await upload.expirePlaceholders(cutId)).toEqual([]);
    upload.setPlaceholderInUseForTests(null);
    // abandoned: removed; media_list no longer shows it
    expect(await upload.expirePlaceholders(cutId)).toEqual([m.data.media.id]);
    expect(await rows("orphan.mp4")).toEqual([]);
    const list = await ok(ada, "media_list", { cut: cutId });
    expect(list.data.media.map((x: Json) => x.name)).not.toContain("orphan.mp4");
    // a re-declare pushes the expiry on
    const again = await ok(ada, "media_upload", { cut: cutId, name: "late.mp4", size: 10 });
    await db.query("update media set upload_expires_at = now() + interval '1 minute' where id = $1", [again.data.media.id]);
    await ok(ada, "media_upload", { cut: cutId, name: "late.mp4", size: 10 });
    const [late] = await rows("late.mp4");
    expect((late.upload_expires_at!.getTime() - Date.now()) / 1000).toBeGreaterThan(7000);
    // media_list sweeps the cut lazily
    await db.query("update media set upload_expires_at = now() - interval '1 minute', updated_at = now() - interval '3 hours' where id = $1", [again.data.media.id]);
    expect((await ok(ada, "media_list", { cut: cutId })).data.media.map((x: Json) => x.name)).not.toContain("late.mp4");
    // the browser's own declares (REST) never expire
    const web = await fetch(`${srv.base}/api/cuts/${cutId}/media`, { method: "POST", headers: { "content-type": "application/json", "x-dev-user": ada }, body: JSON.stringify({ name: "web.mp4", size: 10, mime: "video/mp4" }) });
    expect(web.status).toBe(201);
    const [w] = await rows("web.mp4");
    expect(w.upload_expires_at).toBeNull();
  });

  it("a second PUT while the first is streaming is 409; a re-declare during it says the bytes are arriving", async () => {
    const m = await ok(ada, "media_upload", { cut: cutId, name: "slow.mp4", size: 4 * 1024 * 1024 });
    let push: (b: Uint8Array) => void = () => {};
    let end: () => void = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        push = (b) => c.enqueue(b);
        end = () => c.close();
      },
    });
    const first = fetch(m.data.upload.url, { method: "PUT", headers: { ...m.data.upload.headers, "content-length": String(4 * 1024 * 1024) }, body, duplex: "half" } as RequestInit);
    push(new Uint8Array(1024 * 1024));
    const t0 = Date.now();
    while (!upload.isStreaming(m.data.media.id) && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 20));
    expect(upload.isStreaming(m.data.media.id)).toBe(true);
    const re = await ok(ada, "media_upload", { cut: cutId, name: "slow.mp4", size: 4 * 1024 * 1024 });
    expect(re.data.reused).toBe(true);
    expect(re.text).toContain("its bytes are arriving right now");
    const second = await fetch(re.data.upload.url, { method: "PUT", headers: re.data.upload.headers, body: new Uint8Array(10) });
    expect(second.status).toBe(409);
    for (let i = 0; i < 3; i++) push(new Uint8Array(1024 * 1024));
    end();
    expect((await first).status).toBe(200);
    expect(upload.isStreaming(m.data.media.id)).toBe(false);
  });
});
