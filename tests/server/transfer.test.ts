/**
 * Signed transfer URLs (server/transfer.ts) end to end on a real Postgres and the filesystem store,
 * through a real socket and with NO session: the token is the only credential. Skipped without
 * DATABASE_URL. Native Postgres only. What it proves:
 * - sign/verify: a round trip; any altered byte, another key, a rotated key, a malformed or
 *   non-canonical token is `bad_signature`; past `exp` is `expired`; lifetimes are clamped to
 *   3600 s (PUT) / 900 s (GET); the secret lives in `app_secrets`;
 * - a URL never grants more than its minter has, now: a viewer can neither mint nor use an upload
 *   URL (also after being demoted), a removed member's URL dies at once, a revoked key's URL dies,
 *   a key of someone else cannot be named, an object outside the cut cannot be signed;
 * - one method, one object: a GET URL cannot PUT and the reverse;
 * - upload: once (a second PUT is 409), content-type must match, content-length required and at
 *   most `n` (413), the upload path's 429 busy + Retry-After;
 * - download: 200 / 206 / 416 / HEAD, attachment with the real (non-Latin-1) name, no-store,
 *   no-referrer, sandbox; renders by the cut's name;
 * - logs carry `tokenTag`, never the token.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { HTTPException } from "hono/http-exception";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { CreateMediaResponse, Cut, Media } from "../../shared/protocol";

const DB = !!process.env.DATABASE_URL;
const work = DB ? mkdtempSync(join(tmpdir(), "ocl-transfer-")) : join(tmpdir(), "ocl-transfer-unused");
if (DB) {
  process.env.STORAGE_DIR = join(work, "storage");
  process.env.WORK_DIR = join(work, "work");
}

/** the status and `{detail, code}` an apiError carries */
async function refusal(p: Promise<unknown>): Promise<{ status: number; code: string; detail: string }> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(HTTPException);
    const res = (err as HTTPException).getResponse();
    const body = (await res.json()) as { code: string; detail: string };
    return { status: res.status, code: body.code, detail: body.detail };
  }
  throw new Error("expected a refusal");
}

describe.skipIf(!DB)("signed transfer URLs (Postgres)", () => {
  let base = "";
  let server: Server;
  const tag = `t${Date.now().toString(36)}`;
  const alice = `alice.${tag}@exowatt.com`; // owner
  const eve = `eve.${tag}@exowatt.com`; // editor
  const vic = `vic.${tag}@exowatt.com`; // viewer
  const sam = `sam.${tag}@exowatt.com`; // nobody
  let cut = "";
  let other = "";
  let collab: typeof import("../../server/collab");
  let db: typeof import("../../server/db");
  let transfer: typeof import("../../server/transfer");
  let upload: typeof import("../../server/media/upload");

  beforeAll(async () => {
    vi.stubEnv("OCL_TRANSFER_SECRET", "");
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    const { createApp } = await import("../../server/app");
    collab = await import("../../server/collab");
    db = await import("../../server/db");
    transfer = await import("../../server/transfer");
    upload = await import("../../server/media/upload");
    transfer.setTransferSecretForTests(null);
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve()) as Server;
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // the uploads here are junk bytes: no processing (a probe each); rows are dropped at the end
    const { mediaIdle, setMediaWorkerPaused } = await import("../../server/media/queue");
    await mediaIdle();
    setMediaWorkerPaused(true);
    cut = await createCut("Transfers — test");
    other = await createCut("Another cut");
    expect((await api(`/api/cuts/${cut}`, { method: "PATCH", json: { general_access: "none" } })).status).toBe(200);
    expect((await api(`/api/cuts/${other}`, { method: "PATCH", json: { general_access: "none" } })).status).toBe(200);
    await setMember(eve, "editor");
    await setMember(vic, "viewer");
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) await db.query("delete from media where cut_id = any($1::uuid[])", [[cut, other].filter(Boolean)]).catch(() => {});
    const q = await import("../../server/media/queue");
    q.setMediaWorkerPaused(false);
    await Promise.race([q.mediaIdle(), new Promise((r) => setTimeout(r, 10_000))]);
    await collab?.closeCollab();
    if (server) await new Promise<void>((r) => server.close(() => r()));
    await db?.closeDb();
    rmSync(work, { recursive: true, force: true });
  }, 60_000);

  const api = async <T = unknown>(path: string, init: RequestInit & { as?: string | null; json?: unknown } = {}) => {
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
    if (init.as !== null) headers["x-dev-user"] = init.as ?? alice;
    let body = init.body;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    }
    const r = await fetch(path.startsWith("http") ? path : base + path, { ...init, headers, body });
    const buf = Buffer.from(await r.arrayBuffer());
    let json: T | null = null;
    if ((r.headers.get("content-type") ?? "").includes("json") && buf.length) json = JSON.parse(buf.toString("utf8")) as T;
    return { status: r.status, body: json as T, buf, headers: r.headers };
  };
  /** a request with no credentials at all: what curl does with a signed URL */
  const bare = <T = unknown>(url: string, init: RequestInit = {}) => api<T>(url, { ...init, as: null });

  async function createCut(name: string): Promise<string> {
    const r = await api<Cut>("/api/cuts", { method: "POST", json: { name } });
    expect(r.status).toBe(201);
    return r.body.id;
  }
  async function setMember(email: string, role: "editor" | "viewer") {
    const r = await api(`/api/cuts/${cut}/members`, { method: "PUT", json: { email, role } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
  async function removeMember(email: string) {
    expect((await api(`/api/cuts/${cut}/members/${encodeURIComponent(email)}`, { method: "DELETE" })).status).toBe(204);
  }
  async function declare(name: string, size: number, mime = "video/mp4", as = eve, inCut = cut): Promise<Media> {
    const r = await api<CreateMediaResponse>(`/api/cuts/${inCut}/media`, { method: "POST", as, json: { name, size, mime } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.media;
  }
  const mintPut = (m: Media, sub = eve, extra: Partial<import("../../server/transfer").TransferClaims> = {}, ttl = transfer.TRANSFER_TTL.upload, inCut = cut) =>
    transfer.mintTransfer({ m: "PUT", o: "media", id: m.id, c: inCut, sub, ...extra }, ttl, base, m.name);
  const mintGet = (id: string, sub = vic, extra: Partial<import("../../server/transfer").TransferClaims> = {}, name = "file.mp4") =>
    transfer.mintTransfer({ m: "GET", o: "media", id, c: cut, sub, ...extra }, transfer.TRANSFER_TTL.download, base, name);
  const tokenOf = (url: string) => url.split("/transfer/")[1].split("/")[1];
  const put = (url: string, bytes: Uint8Array, contentType = "video/mp4") => bare<{ media: Media; code?: string; detail?: string }>(url, { method: "PUT", body: bytes, headers: { "content-type": contentType } });
  const pattern = (n: number, seed = 7) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) % 251);
  /** an uploaded media (status processing, junk bytes) */
  async function uploaded(name: string, bytes: Uint8Array): Promise<Media> {
    const m = await declare(name, bytes.length);
    const out = await mintPut(m);
    const r = await put(out.url, bytes);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.media;
  }

  it("sign/verify: round trip, clamped lifetimes, and any change or other key is bad_signature", async () => {
    const m = await declare("roundtrip.mp4", 100);
    const out = await mintPut(m, eve, {}, 86_400);
    expect(out.method).toBe("PUT");
    expect(out.url.startsWith(`${base}/transfer/upload/`)).toBe(true);
    expect(out.headers).toEqual({ "content-type": "video/mp4" });
    expect(out.max_bytes).toBe(100);
    expect(out.curl).toBe(`curl -fT roundtrip.mp4 -H 'content-type: video/mp4' ${out.url}`);
    const exp = Date.parse(out.expires_at);
    expect(exp - Date.now()).toBeLessThanOrEqual(3600 * 1000);
    expect(exp - Date.now()).toBeGreaterThan(3500 * 1000);
    const token = tokenOf(out.url);
    const claims = await transfer.verifyTransfer(token);
    expect(claims).toMatchObject({ v: 1, m: "PUT", o: "media", id: m.id, c: cut, sub: eve, n: 100, ct: "video/mp4" });
    expect(Buffer.from(token.split(".")[0], "base64url").length).toBeLessThanOrEqual(512);

    // downloads live 900 s at most
    const shown = await uploaded("clamp.mp4", pattern(10));
    const g = await transfer.mintTransfer({ m: "GET", o: "media", id: shown.id, c: cut, sub: vic }, 86_400, base, "clamp.mp4");
    expect(Date.parse(g.expires_at) - Date.now()).toBeLessThanOrEqual(900 * 1000);
    expect(g.headers).toEqual({});
    expect(g.max_bytes).toBeNull();

    // every single-character change of the token is refused
    const [payload, sig] = token.split(".");
    const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
    for (const i of [0, Math.floor(payload.length / 2), payload.length - 1]) expect((await refusal(transfer.verifyTransfer(`${flip(payload, i)}.${sig}`))).code).toBe("bad_signature");
    for (const i of [0, 20, sig.length - 2]) expect((await refusal(transfer.verifyTransfer(`${payload}.${flip(sig, i)}`))).code).toBe("bad_signature");
    // a non-canonical spelling of the same signature bytes (the last character's spare bits)
    const last = sig[sig.length - 1];
    const alias = "AEIMQUYcgkosw048".includes(last) ? String.fromCharCode(last.charCodeAt(0) + 1) : null;
    if (alias) expect((await refusal(transfer.verifyTransfer(`${payload}.${sig.slice(0, -1)}${alias}`))).code).toBe("bad_signature");
    // another token's payload with this signature; claims edited and re-encoded
    const other = tokenOf((await mintPut(await declare("other.mp4", 100))).url);
    expect((await refusal(transfer.verifyTransfer(`${other.split(".")[0]}.${sig}`))).code).toBe("bad_signature");
    const edited = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), n: 10 ** 9 })).toString("base64url");
    expect((await refusal(transfer.verifyTransfer(`${edited}.${sig}`))).code).toBe("bad_signature");
    // malformed
    for (const bad of ["", "x", ".", `${payload}.`, `.${sig}`, `${payload}.${sig}.${sig}`, `${payload}!.${sig}`, `${"A".repeat(5000)}.${sig}`]) {
      const r = await refusal(transfer.verifyTransfer(bad));
      expect([r.status, r.code], bad.slice(0, 20)).toEqual([403, "bad_signature"]);
    }

    // past exp: expired (only for a genuine token)
    const e = await refusal(transfer.verifyTransfer(token, exp + 1));
    expect([e.status, e.code]).toEqual([403, "expired"]);
    expect((await refusal(transfer.verifyTransfer(`${flip(payload, 3)}.${sig}`, exp + 1))).code).toBe("bad_signature");

    // another key: everything outstanding is refused
    transfer.setTransferSecretForTests(Buffer.alloc(32, 7));
    try {
      expect((await refusal(transfer.verifyTransfer(token))).code).toBe("bad_signature");
    } finally {
      transfer.setTransferSecretForTests(null);
    }
    expect((await transfer.verifyTransfer(token)).id).toBe(m.id);
  });

  it("the secret is 32 random bytes in app_secrets; rotating it (a new kid) kills outstanding URLs", async () => {
    const row = (await db.query<{ kid: number; secret: Buffer }>("select kid, secret from app_secrets where name = 'transfer'"))[0];
    expect(row.secret.length).toBe(32);
    const token = tokenOf((await mintPut(await declare("rotate.mp4", 10))).url);
    expect((await transfer.verifyTransfer(token)).k).toBe(row.kid);
    const { randomBytes } = await import("node:crypto");
    await db.query("update app_secrets set kid = kid + 1, secret = $1 where name = 'transfer'", [randomBytes(32)]);
    transfer.setTransferSecretForTests(null); // drops the cache, as the 60 s refresh would
    expect((await refusal(transfer.verifyTransfer(token))).code).toBe("bad_signature");
    // and new URLs work with the new key
    const fresh = tokenOf((await mintPut(await declare("rotated.mp4", 10))).url);
    expect((await transfer.verifyTransfer(fresh)).k).toBe(row.kid + 1);
  });

  it("PUT uploads once with no session; content-type must match; content-length required, at most n", async () => {
    const bytes = pattern(1000);
    const m = await declare("once.mp4", bytes.length);
    const out = await mintPut(m);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    onTestFinished(() => info.mockRestore());

    const wrongType = await put(out.url, bytes, "video/quicktime");
    expect([wrongType.status, wrongType.body.code]).toEqual([415, "unsupported_media_type"]);
    const tooBig = await put(out.url, pattern(1001));
    expect([tooBig.status, tooBig.body.code]).toEqual([413, "too_large"]);
    expect((tooBig.body as unknown as { max: number }).max).toBe(1000);
    const chunked = await bare<{ code: string }>(out.url, {
      method: "PUT",
      body: new ReadableStream({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      }),
      headers: { "content-type": "video/mp4" },
      duplex: "half",
    } as RequestInit);
    expect([chunked.status, chunked.body.code]).toEqual([411, "length_required"]);

    const ok = await put(out.url, bytes, "video/mp4; codecs=avc1");
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.media.id).toBe(m.id);
    expect(ok.body.media.status).toBe("processing");
    expect(ok.body.media.size).toBe(1000);
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
    expect(ok.headers.get("referrer-policy")).toBe("no-referrer");

    // the same URL again: the media is no longer uploading
    const again = await put(out.url, bytes);
    expect([again.status, again.body.code]).toEqual([409, "already_uploaded"]);
    // and minting another upload URL for it is refused too
    expect((await refusal(mintPut(m))).code).toBe("already_uploaded");

    // the log names the token by its tag, never the token
    const token = tokenOf(out.url);
    const logged = info.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain(transfer.tokenTag(token));
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(token.split(".")[1]);
    expect(transfer.tokenTag(token)).toMatch(/^[0-9a-f]{12}$/);
  });

  it("a viewer can neither mint nor use an upload URL; an editor demoted to viewer loses theirs at once", async () => {
    const m = await declare("viewer.mp4", 10);
    const minted = await refusal(mintPut(m, vic));
    expect([minted.status, minted.code]).toEqual([403, "forbidden"]);
    expect((await refusal(mintPut(m, sam))).code).toBe("not_found");

    const out = await mintPut(m, eve);
    await setMember(eve, "viewer");
    try {
      const r = await put(out.url, pattern(10));
      expect([r.status, r.body.code]).toEqual([403, "forbidden"]);
    } finally {
      await setMember(eve, "editor");
    }
    expect((await put(out.url, pattern(10))).status).toBe(200);
  });

  it("a removed member's download URL dies at once (and comes back only with access)", async () => {
    const m = await uploaded("removed.mp4", pattern(64));
    const out = await mintGet(m.id, vic);
    expect((await bare(out.url)).status).toBe(200);
    await removeMember(vic);
    try {
      const r = await bare<{ code: string }>(out.url);
      expect([r.status, r.body.code]).toEqual([404, "not_found"]);
      expect((await refusal(mintGet(m.id, vic))).code).toBe("not_found");
    } finally {
      await setMember(vic, "viewer");
    }
    expect((await bare(out.url)).status).toBe(200);
  });

  it("a URL minted with a personal key dies when the key is revoked; another person's key cannot be named", async () => {
    const m = await uploaded("keyed.mp4", pattern(64));
    const k = await api<{ key: { id: string } }>("/api/keys", { method: "POST", as: eve, json: { name: "transfer test" } });
    expect(k.status).toBe(201);
    const keyId = k.body.key.id;
    const out = await mintGet(m.id, eve, { ak: keyId });
    await expect(transfer.verifyTransfer(tokenOf(out.url))).resolves.toMatchObject({ ak: keyId });
    expect((await bare(out.url)).status).toBe(200);
    // someone else's key
    expect((await refusal(mintGet(m.id, vic, { ak: keyId }))).code).toBe("forbidden");
    expect((await api(`/api/keys/${keyId}`, { method: "DELETE", as: eve })).status).toBe(204);
    const r = await bare<{ code: string }>(out.url);
    expect([r.status, r.body.code]).toEqual([403, "forbidden"]);
    expect((await refusal(mintGet(m.id, eve, { ak: keyId }))).code).toBe("forbidden");
    // an upload URL made with it dies the same way
    const d = await declare("keyed-up.mp4", 10);
    await db.query("update api_keys set revoked_at = null where id = $1", [keyId]);
    const up = await mintPut(d, eve, { ak: keyId });
    await db.query("update api_keys set revoked_at = now() where id = $1", [keyId]);
    expect((await put(up.url, pattern(10))).status).toBe(403);
  });

  it("one method and one object: a GET URL cannot PUT, a PUT URL cannot GET, objects outside the cut cannot be signed", async () => {
    const m = await uploaded("method.mp4", pattern(32));
    const get = await mintGet(m.id, eve);
    const asPut = await put(`${base}/transfer/upload/${tokenOf(get.url)}`, pattern(32));
    expect([asPut.status, asPut.body.code]).toEqual([403, "bad_signature"]);
    const d = await declare("method-up.mp4", 10);
    const up = await mintPut(d);
    const asGet = await bare<{ code: string }>(`${base}/transfer/download/${tokenOf(up.url)}/x.mp4`);
    expect([asGet.status, asGet.body.code]).toEqual([403, "bad_signature"]);
    // the media is not in that cut / does not exist
    expect((await refusal(transfer.mintTransfer({ m: "GET", o: "media", id: m.id, c: other, sub: alice }, 900, base, "x"))).code).toBe("not_found");
    expect((await refusal(transfer.mintTransfer({ m: "GET", o: "media", id: "00000000-0000-4000-8000-000000000000", c: cut, sub: alice }, 900, base, "x"))).code).toBe("not_found");
    expect((await refusal(transfer.mintTransfer({ m: "GET", o: "render", id: m.id, c: cut, sub: alice }, 900, base, "x"))).code).toBe("not_found");
    // nonsense claims
    expect((await refusal(transfer.mintTransfer({ m: "PUT", o: "render", id: m.id, c: cut, sub: alice }, 900, base, "x"))).status).toBe(400);
    expect((await refusal(transfer.mintTransfer({ m: "PUT", o: "media", id: d.id, c: cut, sub: eve, part: "proxy" }, 900, base, "x"))).status).toBe(400);
    expect((await refusal(transfer.mintTransfer({ m: "PUT", o: "media", id: d.id, c: cut, sub: eve, n: 11 }, 900, base, "x"))).status).toBe(400);
    // not uploaded yet: nothing to download
    expect((await refusal(mintGet(d.id, eve))).code).toBe("not_uploaded");
    // a smaller n holds: the URL takes at most n bytes
    const small = await mintPut(d, eve, { n: 5 });
    expect(small.max_bytes).toBe(5);
    expect((await put(small.url, pattern(10))).status).toBe(413);
    expect((await put(small.url, pattern(5))).status).toBe(200);
  });

  it("download: Range 206/416, HEAD, attachment with the real name, no-store, no-referrer, sandbox", async () => {
    const bytes = pattern(2000, 3);
    const name = "Launch — b-roll “final”.mp4";
    const m = await uploaded(name, bytes);
    const out = await mintGet(m.id, vic, {}, name);
    expect(out.url).toContain(`/transfer/download/${tokenOf(out.url)}/${encodeURIComponent(name)}`);
    expect(out.curl).toBe(`curl -fo '${name}' ${out.url}`);

    const full = await bare(out.url);
    expect(full.status).toBe(200);
    expect(Buffer.compare(full.buf, Buffer.from(bytes))).toBe(0);
    expect(full.headers.get("content-type")).toBe("video/mp4");
    const disposition = full.headers.get("content-disposition") ?? "";
    expect(disposition.startsWith("attachment;")).toBe(true);
    expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent(name)}`);
    expect(full.headers.get("cache-control")).toBe("private, no-store");
    expect(full.headers.get("referrer-policy")).toBe("no-referrer");
    expect(full.headers.get("content-security-policy")).toBe("sandbox");
    expect(full.headers.get("x-content-type-options")).toBe("nosniff");

    // the path's name is cosmetic: the real one comes from the media
    const renamed = await bare(out.url.replace(/[^/]+$/, "whatever.bin"));
    expect(renamed.headers.get("content-disposition")).toBe(disposition);

    const part = await bare(out.url, { headers: { range: "bytes=10-19" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 10-19/2000");
    expect(Buffer.compare(part.buf, Buffer.from(bytes.slice(10, 20)))).toBe(0);
    const tail = await bare(out.url, { headers: { range: "bytes=-5" } });
    expect([tail.status, tail.buf.length]).toEqual([206, 5]);
    const outside = await bare(out.url, { headers: { range: "bytes=5000-" } });
    expect(outside.status).toBe(416);
    expect(outside.headers.get("content-range")).toBe("bytes */2000");
    const head = await bare(out.url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("2000");
    expect(head.buf.length).toBe(0);
    // usable any number of times until exp
    expect((await bare(out.url)).status).toBe(200);

    // posters and proxies only when they exist
    expect((await refusal(mintGet(m.id, vic, { part: "proxy" }))).code).toBe("not_found");
    expect((await refusal(mintGet(m.id, vic, { part: "poster" }))).code).toBe("not_found");
  });

  it("an expired URL is 403 expired over HTTP; a bad token is 403 bad_signature (never 401); unknown paths 404", async () => {
    const m = await uploaded("expiring.mp4", pattern(16));
    const out = await transfer.mintTransfer({ m: "GET", o: "media", id: m.id, c: cut, sub: vic }, 1, base, "e.mp4");
    await new Promise((r) => setTimeout(r, 1100));
    const r = await bare<{ code: string; detail: string }>(out.url);
    expect([r.status, r.body.code]).toEqual([403, "expired"]);
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    const bad = await bare<{ code: string }>(`${base}/transfer/download/abc.def/x.mp4`);
    expect([bad.status, bad.body.code]).toEqual([403, "bad_signature"]);
    const badPut = await put(`${base}/transfer/upload/abc.def`, pattern(4));
    expect([badPut.status, badPut.body.code]).toEqual([403, "bad_signature"]);
    expect((await bare(`${base}/transfer/nothing`)).status).toBe(404);
    expect((await bare(`${base}/transfer/download/${tokenOf(out.url)}`)).status).toBe(404);
  });

  it("renders download by the cut's name, only when ready; a render URL cannot upload", async () => {
    const { storage } = await import("../../server/storage");
    const bytes = pattern(300, 11);
    const rows = await db.query<{ id: string }>(
      `insert into renders (cut_id, preset, status, doc, created_by, store) values ($1, 'preview', 'ready', '{}'::jsonb, $2, '') returning id`,
      [cut, alice],
    );
    const rid = rows[0].id;
    const key = `renders/${cut}/${rid}.mp4`;
    await storage().putStream(key, Buffer.from(bytes), { contentType: "video/mp4" });
    await db.query("update renders set storage_key = $2, size = $3 where id = $1", [rid, key, bytes.length]);
    const out = await transfer.mintTransfer({ m: "GET", o: "render", id: rid, c: cut, sub: vic }, 900, base, "Transfers — test.mp4");
    const r = await bare(out.url);
    expect(r.status).toBe(200);
    expect(Buffer.compare(r.buf, Buffer.from(bytes))).toBe(0);
    expect(r.headers.get("content-disposition")).toContain(`filename*=UTF-8''${encodeURIComponent("Transfers — test.mp4")}`);
    expect((await bare(`${base}/transfer/upload/${tokenOf(out.url)}`, { method: "PUT", body: pattern(3), headers: { "content-type": "video/mp4" } })).status).toBe(403);
    // not ready any more (a re-render in flight): the URL stops working
    await db.query("update renders set status = 'rendering' where id = $1", [rid]);
    expect((await bare(out.url)).status).toBe(404);
    expect((await refusal(transfer.mintTransfer({ m: "GET", o: "render", id: rid, c: cut, sub: vic }, 900, base, "x"))).code).toBe("not_ready");
    await db.query("delete from renders where id = $1", [rid]);
  });

  it("a PUT when every upload slot is taken is 429 busy with Retry-After; the URL still works after", async () => {
    const m = await declare("busy.mp4", 8);
    const out = await mintPut(m);
    const keep = upload.mediaLimits.uploadSlots;
    upload.mediaLimits.uploadSlots = 0;
    try {
      const r = await put(out.url, pattern(8));
      expect([r.status, r.body.code]).toEqual([429, "busy"]);
      expect(r.headers.get("retry-after")).toBe("5");
    } finally {
      upload.mediaLimits.uploadSlots = keep;
    }
    expect((await put(out.url, pattern(8))).status).toBe(200);
    expect(upload.uploadsInFlight()).toEqual({ uploads: 0, bytes: 0 });
  });

  it("same bytes already in the cut: the PUT answers the existing media (dedupe through the upload path)", async () => {
    const bytes = pattern(500, 99);
    const first = await uploaded("dup-a.mp4", bytes);
    const d = await declare("dup-b.mp4", bytes.length);
    const r = await put((await mintPut(d)).url, bytes);
    expect(r.status).toBe(200);
    expect(r.body.media.id).toBe(first.id);
    expect((await db.query("select id from media where id = $1", [d.id])).length).toBe(0);
  });
});
