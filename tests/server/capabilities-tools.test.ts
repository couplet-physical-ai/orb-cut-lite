/**
 * Every capability through /mcp with dev identities on a real server (Postgres, the live /collab
 * layer, the real media and render services, a scratch storage dir): cuts, documents (dry run,
 * base_version conflict, undo of a document write), presence and the "playhead" / "@selection"
 * refs from the caller's own open editor, versions, activity, chat, sharing, people, media
 * (signed upload through PUT, inline import, rename, signed download with Range, frames, force
 * delete + undo), renders (export, signed download), storyboards, keys. The media/render parts
 * skip without ffmpeg / python >= 3.11 (like render-api.test.ts). Skipped without DATABASE_URL.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emptyDoc, makeClip } from "../../shared/model/doc";
import { normalizeDoc, type CutDoc } from "../../shared/model";
import { findTools, makeImage, readBytes } from "../fixtures/media/make";
import { budget } from "../time";
import { openClient, startServer, waitFor, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;
const tools = findTools();
const work = DB ? mkdtempSync(join(tmpdir(), "ocl-cap-test-")) : join(tmpdir(), "ocl-cap-test-unused");
if (DB) {
  process.env.STORAGE_DIR = join(work, "storage");
  process.env.WORK_DIR = join(work, "work");
}
if (tools) process.env.OCL_PYTHON = tools.python;

type Json = any;

describe.skipIf(!DB)("capabilities over /mcp (Postgres, live server)", () => {
  let srv: TestServer;
  const tag = `c${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const ada = `ada.${tag}@exowatt.com`;
  const bob = `bob.${tag}@exowatt.com`;
  const cleo = `cleo.${tag}@exowatt.com`;
  let cutId = "";

  beforeAll(async () => {
    srv = await startServer();
  }, 60_000);

  afterAll(async () => {
    const { renderIdle } = await import("../../server/render/queue");
    const { mediaIdle } = await import("../../server/media/queue");
    await Promise.race([Promise.all([renderIdle(), mediaIdle()]), new Promise((r) => setTimeout(r, 30_000))]);
    await srv?.close();
    rmSync(work, { recursive: true, force: true });
  }, 60_000);

  let id = 1;
  const call = async (as: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<{ data: Json; error: Json; text: string; images: Json[] }> => {
    const r = await fetch(`${srv.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-dev-user": as, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(r.status).toBe(200);
    const j = (await r.json()) as Json;
    expect(j.error, JSON.stringify(j.error)).toBeUndefined();
    const res = j.result;
    return { data: res.isError ? null : res.structuredContent, error: res.isError ? res.structuredContent.error : null, text: res.content[0].text, images: res.content.slice(1) };
  };
  const ok = async (as: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const r = await call(as, name, args, headers);
    expect(r.error, `${name}: ${JSON.stringify(r.error)}`).toBeNull();
    return r;
  };

  it("cuts: create with a format, list with a cursor, rename, read the summary, archive", async () => {
    const made = await ok(ada, "cut_create", { name: `Teaser ${tag}`, format: "1080x1920", fps: 24, description: "vertical" });
    expect(made.data.cut).toMatchObject({ name: `Teaser ${tag}`, role: "owner", width: 1080, height: 1920, fps: 24, can_edit: true, url: expect.stringContaining("/c/") });
    cutId = made.data.cut.id;
    // new cuts are open to everyone at Exowatt for editing by default: close this one
    await ok(ada, "share_set", { cut: cutId, general_access: "none" });
    const odd = await call(ada, "cut_create", { name: "odd", width: 1081, height: 1920 });
    expect(odd.error).toMatchObject({ code: "invalid_input" });
    const second = await ok(ada, "cut_create", { name: `Other ${tag}` });
    const p1 = await ok(ada, "cut_list", { scope: "mine", query: tag, limit: 1 });
    expect(p1.data.cuts).toHaveLength(1);
    expect(p1.data.next_cursor).toEqual(expect.any(String));
    const p2 = await ok(ada, "cut_list", { scope: "mine", query: tag, limit: 1, cursor: p1.data.next_cursor });
    expect(p2.data.cuts[0].id).not.toBe(p1.data.cuts[0].id);
    expect((await call(ada, "cut_list", { cursor: "garbage!" })).error.code).toBe("invalid_input");
    const renamed = await ok(ada, "cut_update", { cut: second.data.cut.id.slice(0, 8), name: `Renamed ${tag}` });
    expect(renamed.data.cut.name).toBe(`Renamed ${tag}`);
    const summary = await ok(ada, "cut_get", { cut: `Renamed ${tag}`, detail: "summary" });
    expect(summary.data).toMatchObject({ clips: [], tracks: expect.arrayContaining([expect.objectContaining({ id: "t_v1", index: 1 })]) });
    // the other cut keeps the default general access (edit): bob may edit it, but only the owner archives
    expect((await call(bob, "cut_delete", { cut: second.data.cut.id })).error).toMatchObject({ code: "forbidden", details: { role: "editor", need: "owner" } });
    const gone = await ok(ada, "cut_delete", { cut: second.data.cut.id });
    expect(gone.data).toMatchObject({ id: second.data.cut.id, archived_at: expect.any(String) });
    expect((await call(ada, "cut_get", { cut: second.data.cut.id })).error.code).toBe("not_found");
  });

  it("sharing and people: add by email, general access, viewers can't share, leave", async () => {
    expect((await call(bob, "share_get", { cut: cutId })).error.code).toBe("not_found");
    const set = await ok(ada, "share_set", { cut: cutId, emails: [bob], role: "editor", general_access: "view" });
    expect(set.data).toMatchObject({ general_access: "view", your_role: "owner", url: expect.stringContaining(cutId) });
    expect(set.data.members.map((m: Json) => [m.email, m.role])).toEqual([
      [ada, "owner"],
      [bob, "editor"],
    ]);
    const asBob = await ok(bob, "share_get", { cut: cutId });
    expect(asBob.data.your_role).toBe("editor");
    expect((await call(cleo, "share_set", { cut: cutId, emails: [cleo] })).error).toMatchObject({ code: "forbidden", details: { role: "viewer", need: "editor" } });
    expect((await call(bob, "share_set", { cut: cutId, general_access: "edit" })).error.code).toBe("forbidden");
    await ok(ada, "share_set", { cut: cutId, people: [{ email: cleo, role: "viewer" }] });
    const left = await ok(cleo, "share_remove", { cut: cutId, emails: [cleo] });
    expect(left.data.members.map((m: Json) => m.email)).not.toContain(cleo);
    const people = await ok(ada, "people_search", { query: `bob.${tag}` });
    expect(people.data.people.map((p: Json) => p.email)).toContain(bob);
    const who = await ok(bob, "whoami", {});
    expect(who.data).toMatchObject({ email: bob, auth: "dev", server: { dev: true } });
  });

  it("documents: get, put with dry run and base_version, undo a document write", async () => {
    const d0 = await ok(ada, "cut_doc_get", { cut: cutId });
    const doc = normalizeDoc(d0.data.doc as CutDoc);
    const next: CutDoc = { ...doc, clips: [makeClip({ id: "c_red", track: "t_v1", start: 0, in: 0, out: 48, media: null, generator: { kind: "solid", color: "#C0392B" }, name: "Red" }), makeClip({ id: "c_blue", track: "t_v1", start: 48, in: 0, out: 48, media: null, generator: { kind: "solid", color: "#2E86C1" }, name: "Blue" })] };
    const dry = await ok(ada, "cut_doc_put", { cut: cutId, doc: next, base_version: d0.data.version, dry_run: true });
    expect(dry.data).toMatchObject({ written: false, dry_run: true });
    expect(dry.data.change).toMatch(/2 clips|added/);
    const stale = await call(ada, "cut_doc_put", { cut: cutId, doc: next, base_version: d0.data.version + 50 });
    expect(stale.error).toMatchObject({ code: "conflict", details: { version: expect.any(Number) } });
    const put = await ok(ada, "cut_doc_put", { cut: cutId, doc: next, base_version: d0.data.version, summary: "laid out two solids" });
    expect(put.data).toMatchObject({ written: true, batch_id: expect.any(String), version: expect.any(Number) });
    const broken = await call(ada, "cut_doc_put", { cut: cutId, doc: { schema: "nope" } });
    expect(broken.error.code).toBe("invalid_doc");
    // undo the document write by its batch id, then redo it
    await ok(ada, "cut_undo", { cut: cutId, batch: put.data.batch_id });
    expect((await ok(ada, "cut_get", { cut: cutId })).data.clips).toHaveLength(0);
    await ok(ada, "cut_undo", { cut: cutId, batch: "redo" });
    expect((await ok(ada, "cut_get", { cut: cutId })).data.clips.map((c: Json) => c.id)).toEqual(["c_red", "c_blue"]);
  });

  it("presence: your open editor's playhead and selection are what \"playhead\" and \"@selection\" mean", async () => {
    const none = await call(ada, "cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: "playhead" }] });
    // one reason: the batch error keeps the op's own code
    expect(none.error.code).toBe("not_in_cut");
    expect(JSON.stringify(none.error)).toMatch(/not_in_cut|not in the cut|open/i);
    const client = openClient(srv.base, ada, cutId);
    try {
      await client.synced;
      client.present({ frame: 30, selection: ["c_blue"], at: Date.now() });
      const who = await waitFor(async () => {
        const r = await ok(bob, "cut_presence", { cut: cutId });
        return r.data.people.find((p: Json) => p.email === ada) ? r : null;
      }, 4000, "ada's presence");
      expect(who.data.people.find((p: Json) => p.email === ada)).toMatchObject({ kind: "human", me: false, frame: 30, tc: "0:01;06", selection: ["c_blue"] });
      expect((await ok(ada, "cut_presence", { cut: cutId })).data.people.find((p: Json) => p.email === ada).me).toBe(true);
      const e = await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: "playhead", name: `Here ${tag}` }, { op: "set_clip", clips: ["@selection"], opacity: 0.5 }] });
      expect(e.data.written).toBe(true);
      const got = await ok(ada, "cut_get", { cut: cutId });
      expect(got.data.markers.find((m: Json) => m.name === `Here ${tag}`)).toMatchObject({ frame: 30 });
      expect(got.data.clips.find((c: Json) => c.id === "c_blue").opacity).toBe(0.5);
      // bob has no editor open: his "playhead" is unknown
      const bobs = await call(bob, "cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: "playhead" }] });
      expect(bobs.error.code).toBe("not_in_cut");
    } finally {
      client.destroy();
    }
  });

  it("versions, activity and chat: save, list, get with since, restore (dry run, then for real, undoable)", async () => {
    // (a read such as cut_get pins the live doc as a version, so the save comes right after the edit)
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "delete", clips: ["Red"] }] });
    const saved = await ok(bob, "version_save", { cut: cutId, summary: `checkpoint ${tag}` });
    expect(saved.data).toMatchObject({ created: true, version: { summary: `checkpoint ${tag}`, by: { email: bob } } });
    const again = await ok(bob, "version_save", { cut: cutId, summary: "same again" });
    // D5: a save with a name always leaves a version with that name (same timeline as the one before)
    expect(again.data).toMatchObject({ created: true, same_as: saved.data.version.n, version: { n: saved.data.version.n + 1, summary: "same again" } });
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: "1s", name: `After ${tag}` }] });
    const v = await ok(ada, "version_get", { cut: cutId, version: saved.data.version.n, include_doc: true });
    expect(v.data).toMatchObject({ counts: { clips: 1 }, doc: { schema: expect.any(String) } });
    expect(v.data.since).toMatch(/marker/);
    const list = await ok(ada, "version_list", { cut: cutId, limit: 2 });
    expect(list.data.versions[0].n).toBeGreaterThanOrEqual(saved.data.version.n);
    const dry = await ok(ada, "version_restore", { cut: cutId, version: saved.data.version.n, dry_run: true });
    expect(dry.data).toMatchObject({ written: false, dry_run: true, restored: saved.data.version.n });
    const markers = async () => (await ok(ada, "cut_get", { cut: cutId })).data.markers.map((m: Json) => m.name);
    expect(await markers()).toContain(`After ${tag}`);
    const restored = await ok(ada, "version_restore", { cut: cutId, version: saved.data.version.n });
    expect(restored.data).toMatchObject({ written: true, batch_id: expect.any(String) });
    expect(await markers()).not.toContain(`After ${tag}`);
    expect((await call(cleo, "version_restore", { cut: cutId, version: "latest" })).error.code).toBe("forbidden");
    const act = await ok(ada, "cut_activity", { cut: cutId, limit: 3 });
    expect(act.data.entries[0]).toMatchObject({ summary: expect.stringMatching(/^restored version/), batch_id: restored.data.batch_id });
    // and the restore is undoable like any other write
    await ok(ada, "cut_undo", { cut: cutId, batch: restored.data.batch_id });
    expect(await markers()).toContain(`After ${tag}`);
    const newer = await ok(ada, "cut_activity", { cut: cutId, since: act.data.entries[1].id });
    expect(newer.data.entries.map((e: Json) => e.summary)).toEqual([expect.stringMatching(/^undid/), act.data.entries[0].summary]);
    const { appendChat } = await import("../../server/collab");
    const m = await appendChat(cutId, { role: "user", by: ada, name: "Ada", text: "hello agent", run_id: null, status: "done" });
    const chat = await ok(bob, "chat_list", { cut: cutId });
    expect(chat.data.messages.at(-1)).toMatchObject({ id: m.id, text: "hello agent", role: "user" });
    expect((await ok(bob, "chat_list", { cut: cutId, since: m.id })).data.messages).toHaveLength(0);
    // a title's generator comes back from the versions table (jsonb) with its keys reordered:
    // restoring the version the cut already is changes nothing and records nothing
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "title", text: "Hi", subtitle: "there", preset: "lower_third", start: 0, id: "c_lt" }] });
    const pinned = await ok(ada, "version_save", { cut: cutId, summary: `title ${tag}` });
    const same = await ok(ada, "version_restore", { cut: cutId, version: pinned.data.version.n });
    expect(same.data).toMatchObject({ written: false, batch_id: null, change: expect.stringMatching(/^nothing/) });
    expect((await ok(ada, "version_get", { cut: cutId, version: pinned.data.version.n })).data.since).toBe("");
    await ok(ada, "cut_edit", { cut: cutId, ops: [{ op: "delete", clips: ["c_lt"] }] });
  });

  it("keys: list and revoke by name from a signed-in session", async () => {
    const r = await fetch(`${srv.base}/api/keys`, { method: "POST", headers: { "x-dev-user": bob, "content-type": "application/json" }, body: JSON.stringify({ name: `laptop ${tag}` }) });
    expect(r.status).toBe(201);
    const list = await ok(bob, "key_list", {});
    expect(list.data.keys[0]).toMatchObject({ name: `laptop ${tag}`, revoked_at: null });
    expect(JSON.stringify(list.data)).not.toMatch(/ocl_[A-Za-z0-9]{30,}/);
    const rv = await ok(bob, "key_revoke", { key: `laptop ${tag}` });
    expect(rv.data.key.revoked_at).toEqual(expect.any(String));
    expect((await call(bob, "key_revoke", { key: "no such key" })).error.code).toBe("not_found");
  });

  it("media: url imports refuse private and non-https URLs before fetching anything", async () => {
    for (const url of ["http://example.com/a.mp4", "https://127.0.0.1/a.mp4", "https://169.254.169.254/latest/meta-data", "https://[::1]/a.png", "https://example.com:8443/a.mp4"]) {
      const r = await call(ada, "media_import", { cut: cutId, url });
      expect(r.error?.code, url).toBe("url_not_allowed");
    }
    expect((await call(cleo, "media_import", { cut: cutId, url: "https://example.com/a.mp4" })).error.code).toBe("forbidden");
    expect((await call(ada, "media_import", { cut: cutId })).error.code).toBe("invalid_input");
  });

  it.skipIf(!tools)(
    "media: signed upload (PUT once, no auth), inline import, rename, signed download with Range, frames, force delete + undo",
    async () => {
      const png = readBytes(makeImage(tools!, join(work, "blue.png"), "blue", 64, 48));
      const up = await ok(bob, "media_upload", { cut: cutId, name: "blue.png", size: png.length, mime: "image/png" });
      expect(up.data.upload).toMatchObject({ method: "PUT", headers: { "content-type": "image/png" }, max_bytes: png.length, url: expect.stringContaining("/transfer/upload/") });
      expect(up.data.upload.curl).toContain("curl");
      const put = await fetch(up.data.upload.url, { method: "PUT", headers: up.data.upload.headers, body: new Uint8Array(png) });
      expect(put.status).toBe(200);
      expect((await fetch(up.data.upload.url, { method: "PUT", headers: up.data.upload.headers, body: new Uint8Array(png) })).status).toBeGreaterThanOrEqual(400);
      const ready = await ok(bob, "media_get", { media: up.data.media.id, wait_seconds: Math.min(120, Math.round(budget(60_000) / 1000)), poster: true });
      expect(ready.data).toMatchObject({ done: true, media: { status: "ready", kind: "image", width: 64, height: 48 } });
      // a viewer may not mint an upload
      expect((await call(cleo, "media_upload", { cut: cutId, name: "x.png", size: 10, mime: "image/png" })).error.code).toBe("forbidden");

      const red = readBytes(makeImage(tools!, join(work, "red.png"), "red", 32, 32));
      const inl = await ok(bob, "media_import", { cut: cutId, name: "red.png", data: red.toString("base64"), wait_seconds: 60 });
      expect(inl.data).toMatchObject({ deduped: false, media: { name: "red.png", kind: "image" } });
      const dup = await ok(bob, "media_import", { cut: cutId, name: "red-again.png", data: red.toString("base64") });
      expect(dup.data).toMatchObject({ deduped: true, media: { id: inl.data.media.id } });

      const ren = await ok(ada, "media_update", { cut: cutId, media: "blue", name: "sky.png" });
      expect(ren.data.media.name).toBe("sky.png");
      const listed = await ok(cleo, "media_list", { cut: cutId, kind: "image", query: "sky" });
      expect(listed.data.media.map((m: Json) => m.id)).toEqual([up.data.media.id]);

      const dl = await ok(cleo, "media_download", { cut: cutId, media: "sky.png" });
      expect(dl.data).toMatchObject({ name: "sky.png", mime: "image/png", download: { method: "GET" } });
      const got = await fetch(dl.data.download.url);
      expect(got.status).toBe(200);
      expect(Buffer.from(await got.arrayBuffer()).equals(png)).toBe(true);
      const part = await fetch(dl.data.download.url, { headers: { range: "bytes=0-9" } });
      expect(part.status).toBe(206);
      expect(Buffer.from(await part.arrayBuffer())).toHaveLength(10);

      const frames = await ok(bob, "media_frame", { cut: cutId, media: up.data.media.id, at: ["0s"], width: 64 });
      expect(frames.data.frames).toHaveLength(1);
      expect(frames.images[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });

      // put it on the timeline, then delete it: in_use, dry run, force (clips go), undo (clips come back)
      await ok(bob, "cut_edit", { cut: cutId, ops: [{ op: "add_clip", media: "sky.png", track: "V2", start: 0, duration: "1s", id: "c_sky" }] });
      expect((await call(bob, "media_delete", { cut: cutId, media: "sky.png" })).error).toMatchObject({ code: "in_use", details: { clips: ["c_sky"] } });
      expect((await ok(bob, "media_delete", { cut: cutId, media: "sky.png", force: true, dry_run: true })).data).toMatchObject({ deleted: false, clips_removed: ["c_sky"] });
      const del = await ok(bob, "media_delete", { cut: cutId, media: "sky.png", force: true });
      expect(del.data).toMatchObject({ deleted: true, clips_removed: ["c_sky"], batch_id: expect.any(String) });
      expect((await ok(bob, "cut_get", { cut: cutId })).data.clips.map((c: Json) => c.id)).not.toContain("c_sky");
      await ok(bob, "cut_undo", { cut: cutId, batch: del.data.batch_id });
      expect((await ok(bob, "cut_get", { cut: cutId })).data.clips.map((c: Json) => c.id)).toContain("c_sky");
      await ok(bob, "cut_edit", { cut: cutId, ops: [{ op: "delete", clips: ["c_sky"] }] });
    },
    180_000,
  );

  it.skipIf(!tools)(
    "renders and storyboards: export with wait, signed download, list, get, cancel a finished one; a labelled storyboard per clip",
    async () => {
      // a small 320x180 cut keeps the export fast
      const small = await ok(ada, "cut_create", { name: `Small ${tag}`, width: 320, height: 180, fps: 24 });
      const sid = small.data.cut.id;
      const d = emptyDoc({ width: 320, height: 180, fps: 24, clips: [makeClip({ id: "c_r", track: "t_v1", start: 0, in: 0, out: 24, media: null, generator: { kind: "solid", color: "#C0392B" }, name: "Red" }), makeClip({ id: "c_g", track: "t_v1", start: 24, in: 0, out: 24, media: null, generator: { kind: "solid", color: "#27AE60" }, name: "Green" })] });
      await ok(ada, "cut_doc_put", { cut: sid, doc: d });
      const board = await ok(ada, "cut_storyboard", { cut: sid, per: "clip", cell_width: 160 });
      expect(board.data).toMatchObject({ columns: expect.any(Number), mime: "image/jpeg", cells: [expect.objectContaining({ frame: 12, error: null }), expect.objectContaining({ frame: 36, error: null })] });
      expect(board.data.cells[0].label).toMatch(/Red/);
      expect(board.images[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
      expect((await call(ada, "cut_storyboard", { cut: sid, count: 4, per: "clip" })).error.code).toBe("invalid_input");

      const r = await ok(ada, "render_create", { cut: sid, preset: "preview", wait_seconds: 120 });
      expect(r.data.render).toMatchObject({ status: "ready", done: true, watch_url: expect.stringContaining("/w/") });
      const dl = await ok(cleo, "render_download", { render: r.data.render.id.slice(0, 8) });
      expect(dl.data).toMatchObject({ name: `Small ${tag}.mp4`, download: { method: "GET" } });
      const res = await fetch(dl.data.download.url, { method: "HEAD" });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toMatch(/attachment/);
      expect(Number(res.headers.get("content-length"))).toBe(r.data.render.size);
      expect((await ok(ada, "render_list", { cut: sid })).data.renders[0].id).toBe(r.data.render.id);
      expect((await ok(ada, "render_get", { render: r.data.render.id })).data.render.status).toBe("ready");
      expect((await ok(ada, "render_cancel", { render: r.data.render.id })).data.render.status).toBe("ready");
      expect((await call(ada, "render_create", { cut: sid, start: "1s", end: "0:01" })).error.code).toBe("empty_range");
    },
    240_000,
  );
});
