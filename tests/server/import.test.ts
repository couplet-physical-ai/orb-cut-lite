/**
 * Media from a URL and from inline base64 (server/media/import.ts) on a real Postgres, the
 * filesystem store and a real local HTTPS server with a self-signed certificate (made with the
 * `openssl` CLI; the suite skips without it or without DATABASE_URL). DNS is faked
 * (`setLookupForTests`: media.test etc. "resolve" to public addresses) and the test seam
 * (`setImportTlsForTests`) trusts the certificate and connects those vetted addresses to
 * 127.0.0.1:<port>, after every check has passed. What it proves:
 * - a URL import stores the bytes through the upload path (sha256, processing, dedupe), names a
 *   nameless file by its type, sends Host/SNI for the URL's host and connects to the vetted
 *   address only (one DNS lookup per host; DNS answers that change later are never used);
 * - redirects are followed by hand, at most 5, each re-checked: a redirect to a private, loopback,
 *   metadata, mapped-IPv6, http, other-port or credentialed URL is refused and never requested;
 * - refusals before anything is stored: viewer / stranger, bad URLs, a host with any non-public
 *   answer, an unknown host, a non-media mime; 429 busy with Retry-After when the slots are full;
 * - caps and failures: content-length over the cap (before reading), a body growing past it, a
 *   truncated body, compressed bodies, empty files, HTTP errors, web pages, the idle and total
 *   timeouts, a certificate for another host; each marks the media failed with a reason that never
 *   carries the remote's body, and gives its upload slot back;
 * - inline bytes: strict base64, at most 6 MiB decoded (413 too_large, details.max), a name that
 *   says the type, dedupe, editor only.
 * With python + ffmpeg, one real video goes all the way to `ready`.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HTTPException } from "hono/http-exception";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CapabilityError } from "../../shared/capabilities/errors";
import { MEDIA_LIMITS } from "../../shared/capabilities/media";
import type { Cut } from "../../shared/protocol";
import { findTools, makeVideo } from "../fixtures/media/make";
import { budget } from "../time";

const DB = !!process.env.DATABASE_URL;
const OPENSSL = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
const RUN = DB && OPENSSL;
const tools = RUN ? findTools() : null;
const work = RUN ? mkdtempSync(join(tmpdir(), "ocl-import-")) : join(tmpdir(), "ocl-import-unused");
if (RUN) {
  process.env.STORAGE_DIR = join(work, "storage");
  process.env.WORK_DIR = join(work, "work");
}
if (tools) process.env.OCL_PYTHON = tools.python;

const pattern = (n: number, seed: number) => Buffer.from(Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 17 + (i >> 8)) % 251));
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

interface Failure {
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
  retryAfter?: string | number | null;
}

/** what a refused call threw: a CapabilityError or an apiError */
async function failure(p: Promise<unknown>): Promise<Failure> {
  try {
    await p;
  } catch (err) {
    if (err instanceof CapabilityError) return { status: err.body.status, code: err.body.code, message: err.message, details: err.body.details, retryAfter: err.body.retry_after };
    if (err instanceof HTTPException) {
      const res = err.getResponse();
      const b = (await res.json()) as { code: string; detail: string };
      return { status: res.status, code: b.code, message: b.detail, retryAfter: res.headers.get("retry-after") };
    }
    throw err;
  }
  throw new Error("expected a refusal");
}

describe.skipIf(!RUN)("media import (Postgres + local HTTPS)", () => {
  const tag = `i${Date.now().toString(36)}`;
  const alice = { email: `alice.${tag}@exowatt.com`, name: "Alice" };
  const vic = { email: `vic.${tag}@exowatt.com`, name: "Vic" };
  const sam = { email: `sam.${tag}@exowatt.com`, name: "Sam" };
  let cut = "";
  let app: { request: (path: string, init?: RequestInit) => Response | Promise<Response> };
  let imp: typeof import("../../server/media/import");
  let ssrf: typeof import("../../server/media/ssrf");
  let upload: typeof import("../../server/media/upload");
  let queue: typeof import("../../server/media/queue");
  let db: typeof import("../../server/db");
  let collab: typeof import("../../server/collab");
  let server: https.Server;
  let cert = "";
  let realVideo: Buffer | null = null;
  /** "<host header><path>" of every request the HTTPS server got */
  const hits: string[] = [];
  /** DNS lookups made (host names) */
  const lookups: string[] = [];
  const defaults = { maxBytes: 0, timeoutMs: 0, idleMs: 0, maxRedirects: 0 };

  const A = pattern(3000, 1);
  const files: Record<string, { body: Buffer; type: string }> = {
    "/clip.mp4": { body: A, type: "video/mp4" },
    "/clip-again.mp4": { body: A, type: "video/mp4" },
    "/still": { body: pattern(500, 2), type: "image/png" },
    "/octet.mp4": { body: pattern(700, 3), type: "application/octet-stream" },
    "/octet": { body: pattern(700, 4), type: "application/octet-stream" },
    "/clip-hop.mp4": { body: pattern(900, 5), type: "video/mp4" },
    "/clip-rel.mp4": { body: pattern(901, 6), type: "video/mp4" },
    "/song.mp3": { body: pattern(800, 7), type: "audio/mpeg; charset=binary" },
    "/rebind.mp4": { body: pattern(950, 8), type: "video/mp4" },
    "/literal.mp4": { body: pattern(960, 9), type: "video/mp4" },
    "/four.mp4": { body: pattern(4000, 10), type: "video/mp4" },
  };
  const redirects: Record<string, [number, string | null]> = {
    "/r/hop": [302, "https://hop.test/clip-hop.mp4"],
    "/r/relative": [301, "/clip-rel.mp4"],
    "/r/private": [302, "https://internal.test/x.mp4"],
    "/r/loopback": [307, "https://127.0.0.1/x.mp4"],
    "/r/metadata": [302, "https://169.254.169.254/latest/meta-data/"],
    "/r/mapped": [308, "https://[::ffff:a9fe:a9fe]/latest/meta-data/"],
    "/r/http": [302, "http://media.test/clip.mp4"],
    "/r/port": [302, "https://media.test:8443/clip.mp4"],
    "/r/creds": [302, "https://user:pw@media.test/clip.mp4"],
    "/r/mixed": [302, "https://mixed.test/x.mp4"],
    "/r/loop": [302, "/r/loop"],
    "/r/none": [302, null],
  };

  function handle(req: IncomingMessage, res: ServerResponse) {
    const path = (req.url ?? "/").split("?")[0];
    hits.push(`${req.headers.host}${path}`);
    const file = files[path];
    if (file) {
      res.writeHead(200, { "content-type": file.type, "content-length": file.body.length });
      return res.end(file.body);
    }
    const r = redirects[path];
    if (r) {
      res.writeHead(r[0], r[1] ? { location: r[1] } : {});
      return res.end("SECRET-REDIRECT-BODY");
    }
    switch (path) {
      case "/real.mp4":
        res.writeHead(200, { "content-type": "video/mp4", "content-length": realVideo!.length });
        return res.end(realVideo);
      case "/page.mp4":
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end("<html>SECRET-PAGE</html>");
      case "/big.mp4": {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": 5000 });
        return res.end(pattern(5000, 11));
      }
      case "/chunked.mp4": {
        res.writeHead(200, { "content-type": "video/mp4" });
        for (let i = 0; i < 5; i++) res.write(pattern(1000, 12 + i));
        return res.end();
      }
      case "/short.mp4": {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": 1000 });
        res.write(pattern(400, 13));
        setTimeout(() => res.socket?.destroy(), 50);
        return;
      }
      case "/stall.mp4": {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": 1000 });
        res.write(pattern(100, 14));
        return; // and nothing more
      }
      case "/trickle.mp4": {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": 100_000 });
        const t = setInterval(() => (res.destroyed ? clearInterval(t) : res.write(pattern(10, 15))), 40);
        res.on("close", () => clearInterval(t));
        return;
      }
      case "/nohead":
        return; // never answers
      case "/gz.mp4":
        res.writeHead(200, { "content-type": "video/mp4", "content-encoding": "gzip", "content-length": 10 });
        return res.end(pattern(10, 16));
      case "/empty.mp4":
        res.writeHead(200, { "content-type": "video/mp4", "content-length": 0 });
        return res.end();
      case "/boom.mp4":
        res.writeHead(500, { "content-type": "text/plain" });
        return res.end("SECRET-500 stack trace at /srv/app.js:12");
      default:
        res.writeHead(404, { "content-type": "text/plain" });
        return res.end("SECRET-404");
    }
  }

  beforeAll(async () => {
    // a certificate for the test hosts (and one public IP literal); never for wrong.test
    const key = join(work, "key.pem");
    const crt = join(work, "cert.pem");
    const made = spawnSync(
      "openssl",
      ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=media.test", "-addext", "subjectAltName=DNS:media.test,DNS:hop.test,DNS:rebind.test,IP:93.184.216.34", "-days", "2", "-keyout", key, "-out", crt],
      { stdio: "ignore" },
    );
    expect(made.status).toBe(0);
    cert = readFileSync(crt, "utf8");
    server = https.createServer({ key: readFileSync(key), cert }, handle);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    const { createApp } = await import("../../server/app");
    app = createApp();
    imp = await import("../../server/media/import");
    ssrf = await import("../../server/media/ssrf");
    upload = await import("../../server/media/upload");
    queue = await import("../../server/media/queue");
    db = await import("../../server/db");
    collab = await import("../../server/collab");
    Object.assign(defaults, imp.importLimits);

    // DNS: the test hosts "resolve" to public addresses the seam then connects to 127.0.0.1
    let rebindCalls = 0;
    ssrf.setLookupForTests(async (host) => {
      lookups.push(host);
      switch (host) {
        case "media.test":
          return [{ address: "93.184.216.34", family: 4 }];
        case "hop.test":
          return [{ address: "93.184.216.35", family: 4 }];
        case "wrong.test":
          return [{ address: "93.184.216.36", family: 4 }];
        case "rebind.test":
          // public when checked, loopback for anyone who asks again
          return rebindCalls++ === 0 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }];
        case "internal.test":
          return [{ address: "10.0.0.5", family: 4 }];
        case "mixed.test":
          return [
            { address: "93.184.216.34", family: 4 },
            { address: "127.0.0.1", family: 4 },
          ];
        default:
          throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
      }
    });
    imp.setImportTlsForTests({ ca: cert, port, connectTo: { "93.184.216.34": "127.0.0.1", "93.184.216.35": "127.0.0.1", "93.184.216.36": "127.0.0.1" } });

    // junk bytes are never processed (a real video is, in its own test)
    await queue.mediaIdle();
    queue.setMediaWorkerPaused(true);
    cut = await createCut("Imports — test");
    // only its members: vic views, sam has no access
    expect((await call(`/api/cuts/${cut}`, { method: "PATCH", json: { general_access: "none" } })).status).toBe(200);
    await setMember(vic.email, "viewer");
    if (tools) realVideo = readFileSync(makeVideo(tools, join(work, "real.mp4"), { seconds: 1 }));
  }, 60_000);

  afterEach(() => {
    if (imp) Object.assign(imp.importLimits, defaults);
    if (upload) upload.mediaLimits.uploadSlots = Math.max(upload.mediaLimits.uploadSlots, 1);
  });

  afterAll(async () => {
    await imp?.importsIdle();
    imp?.setImportTlsForTests(null);
    ssrf?.setLookupForTests(null);
    if (db && cut) await db.query("delete from media where cut_id = $1", [cut]).catch(() => {});
    if (queue) {
      queue.setMediaWorkerPaused(false);
      await Promise.race([queue.mediaIdle(), new Promise((r) => setTimeout(r, 10_000))]);
    }
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
    await collab?.closeCollab();
    await db?.closeDb();
    rmSync(work, { recursive: true, force: true });
  }, 60_000);

  const call = async <T = unknown>(path: string, init: { method?: string; as?: string; json?: unknown } = {}) => {
    const headers: Record<string, string> = { "x-dev-user": init.as ?? alice.email };
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    }
    const r = await app.request(path, { method: init.method ?? "GET", headers, body });
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : null) as T };
  };
  async function createCut(name: string): Promise<string> {
    const r = await call<Cut>("/api/cuts", { method: "POST", json: { name } });
    expect(r.status).toBe(201);
    return r.body.id;
  }
  async function setMember(email: string, role: "editor" | "viewer") {
    expect((await call(`/api/cuts/${cut}/members`, { method: "PUT", json: { email, role } })).status).toBe(200);
  }
  const mediaCount = async () => Number((await db.query<{ n: number }>("select count(*)::int as n from media where cut_id = $1", [cut]))[0].n);
  const row = async (id: string) => (await db.query<{ status: string; error: string | null; name: string; mime: string; kind: string; size: string; sha256: string | null }>("select * from media where id = $1", [id]))[0];

  /** start a URL import as alice and wait for its outcome */
  async function importUrl(url: string, extra: { name?: string; mime?: string } = {}) {
    const declared = await imp.startUrlImport(cut, alice, { url, ...extra });
    expect(declared.status).toBe("uploading");
    const result = await imp.waitImport(declared.id, budget(15_000));
    expect(result, `import of ${url} never finished`).not.toBeNull();
    return { declared, result: result!, row: await row(declared.id) };
  }

  /** a URL import that fails: its error, after checking the row is failed and no slot is held */
  async function importFails(url: string, extra: { name?: string; mime?: string } = {}) {
    const { declared, result, row: r } = await importUrl(url, extra);
    expect(result.media, url).toBeNull();
    expect(result.error, url).not.toBeNull();
    expect(r.status, url).toBe("failed");
    expect(r.error?.startsWith("Import failed: "), url).toBe(true);
    for (const secret of ["SECRET-", "stack trace", "127.0.0.1", "93.184.216"]) {
      expect(r.error, url).not.toContain(secret);
      expect(result.error!.message, url).not.toContain(secret);
    }
    expect(upload.uploadsInFlight(), url).toEqual({ uploads: 0, bytes: 0 });
    expect(imp.importResult(declared.id)).toEqual(result);
    return result.error!;
  }

  it("imports a URL through the upload path: bytes, sha256, name, Host/SNI, one DNS lookup, dedupe", async () => {
    hits.length = 0;
    lookups.length = 0;
    const { declared, result, row: r } = await importUrl("https://media.test/clip.mp4?sig=abc");
    expect(declared).toMatchObject({ name: "clip.mp4", kind: "video", mime: "video/mp4", created_by: alice.email });
    expect(result.error).toBeNull();
    expect(result.deduped).toBe(false);
    expect(result.media).toMatchObject({ id: declared.id, status: "processing", size: 3000, name: "clip.mp4", kind: "video" });
    expect(r).toMatchObject({ status: "processing", sha256: sha(A), mime: "video/mp4" });
    expect(Number(r.size)).toBe(3000);
    expect(hits).toEqual(["media.test/clip.mp4"]);
    expect(lookups).toEqual(["media.test"]);
    expect(upload.uploadsInFlight()).toEqual({ uploads: 0, bytes: 0 });

    // the same bytes again (another URL): the existing media, the new row gone
    const again = await importUrl("https://media.test/clip-again.mp4");
    expect(again.result.deduped).toBe(true);
    expect(again.result.media?.id).toBe(declared.id);
    expect(await row(again.declared.id)).toBeUndefined();
  });

  it("names a nameless file by its type, trusts the extension over application/octet-stream, honours name and mime", async () => {
    const still = await importUrl("https://media.test/still");
    expect(still.result.media).toMatchObject({ name: "still.png", kind: "image", mime: "image/png", size: 500 });
    const octet = await importUrl("https://media.test/octet.mp4");
    expect(octet.result.media).toMatchObject({ name: "octet.mp4", kind: "video", mime: "video/mp4" });
    const song = await importUrl("https://media.test/song.mp3", { name: "Theme song" });
    expect(song.result.media).toMatchObject({ name: "Theme song", kind: "audio", mime: "audio/mpeg" });
    // the caller's mime wins over a useless answer
    const forced = await importUrl("https://media.test/octet", { mime: "video/quicktime", name: "take 3.mov" });
    expect(forced.result.media).toMatchObject({ name: "take 3.mov", kind: "video", mime: "video/quicktime" });
  });

  it("follows redirects by hand: each hop resolved and checked again; relative locations work", async () => {
    hits.length = 0;
    lookups.length = 0;
    const hop = await importUrl("https://media.test/r/hop");
    // unnamed: named after the last hop
    expect(hop.result.media).toMatchObject({ name: "clip-hop.mp4", size: 900 });
    expect(hits).toEqual(["media.test/r/hop", "hop.test/clip-hop.mp4"]);
    expect(lookups).toEqual(["media.test", "hop.test"]);
    const rel = await importUrl("https://media.test/r/relative");
    expect(rel.result.media?.size).toBe(901);
  });

  it("refuses redirects to private, loopback, metadata, mapped, http, other-port, credentialed and mixed-DNS URLs, never requesting them", async () => {
    for (const [path, reason] of [
      ["/r/private", "private"],
      ["/r/loopback", "loopback"],
      ["/r/metadata", "metadata"],
      ["/r/mapped", "metadata"],
      ["/r/http", "scheme"],
      ["/r/port", "port"],
      ["/r/creds", "credentials"],
      ["/r/mixed", "loopback"],
    ] as const) {
      hits.length = 0;
      const err = await importFails(`https://media.test${path}`);
      expect([err.code, err.status], path).toEqual(["url_not_allowed", 400]);
      expect(err.details?.reason, path).toBe(reason);
      expect(hits, path).toEqual([`media.test${path}`]);
    }
  });

  it("at most 5 redirects; a redirect without a location fails", async () => {
    hits.length = 0;
    const loop = await importFails("https://media.test/r/loop");
    expect([loop.code, loop.details?.reason]).toEqual(["fetch_failed", "too_many_redirects"]);
    expect(hits.length).toBe(6);
    const none = await importFails("https://media.test/r/none");
    expect([none.code, none.details?.reason]).toEqual(["fetch_failed", "bad_redirect"]);
  });

  it("connects to the vetted address only: DNS that changes after the check is never asked again", async () => {
    lookups.length = 0;
    const r = await importUrl("https://rebind.test/rebind.mp4");
    expect(r.result.error).toBeNull();
    expect(r.result.media?.size).toBe(950);
    expect(lookups).toEqual(["rebind.test"]);
  });

  it("checks the certificate for the URL's host: another host's certificate fails; an IP literal needs its own IP SAN", async () => {
    const wrong = await importFails("https://wrong.test/clip.mp4");
    expect([wrong.code, wrong.details?.reason]).toEqual(["fetch_failed", "tls"]);
    const literal = await importUrl("https://93.184.216.34/literal.mp4");
    expect(literal.result.error).toBeNull();
    expect(literal.result.media?.size).toBe(960);
  });

  it("refuses before storing anything: roles, bad URLs, non-public or unknown hosts, a non-media mime", async () => {
    const before = await mediaCount();
    expect((await failure(imp.startUrlImport(cut, vic, { url: "https://media.test/clip.mp4" }))).status).toBe(403);
    expect((await failure(imp.startUrlImport(cut, sam, { url: "https://media.test/clip.mp4" }))).status).toBe(404);
    for (const [url, reason] of [
      ["http://media.test/clip.mp4", "scheme"],
      ["https://media.test:8443/clip.mp4", "port"],
      ["https://u:p@media.test/clip.mp4", "credentials"],
      ["https://127.0.0.1/clip.mp4", "loopback"],
      ["https://[fd00:ec2::254]/latest/meta-data/", "metadata"],
      ["https://internal.test/clip.mp4", "private"],
      ["https://mixed.test/clip.mp4", "loopback"],
      ["file:///etc/passwd", "scheme"],
      [`https://media.test/${"x".repeat(4100)}`, "too_long"],
    ] as const) {
      const f = await failure(imp.startUrlImport(cut, alice, { url }));
      expect([f.code, f.status, f.details?.reason], url).toEqual(["url_not_allowed", 400, reason]);
      expect(f.message).not.toContain("10.0.0.5");
    }
    const unknown = await failure(imp.startUrlImport(cut, alice, { url: "https://nowhere.test/clip.mp4" }));
    expect([unknown.code, unknown.status, unknown.details?.reason]).toEqual(["fetch_failed", 502, "dns_not_found"]);
    const page = await failure(imp.startUrlImport(cut, alice, { url: "https://media.test/clip.mp4", mime: "text/html" }));
    expect([page.code, page.status]).toEqual(["unsupported_media_type", 415]);
    expect(await mediaCount()).toBe(before);
    expect(upload.uploadsInFlight()).toEqual({ uploads: 0, bytes: 0 });
  });

  it("caps: a content-length over the cap is refused before reading; a body growing past it is cut off", async () => {
    imp.importLimits.maxBytes = 4000;
    const big = await importFails("https://media.test/big.mp4");
    expect([big.code, big.status, big.details?.max]).toEqual(["too_large", 413, 4000]);
    const chunked = await importFails("https://media.test/chunked.mp4");
    expect([chunked.code, chunked.details?.max]).toEqual(["too_large", 4000]);
    // exactly the cap is fine
    const four = await importUrl("https://media.test/four.mp4");
    expect(four.result.media?.size).toBe(4000);
  });

  it("failures mark the media failed with a reason, never the remote's body", async () => {
    for (const [path, code, reason] of [
      ["/missing.mp4", "fetch_failed", "http_status"],
      ["/boom.mp4", "fetch_failed", "http_status"],
      ["/short.mp4", "fetch_failed", "truncated"],
      ["/gz.mp4", "fetch_failed", "encoded"],
      ["/empty.mp4", "fetch_failed", "empty"],
      ["/page.mp4", "unsupported_media_type", undefined],
      ["/octet", "unsupported_media_type", undefined],
    ] as const) {
      const err = await importFails(`https://media.test${path}`);
      expect(err.code, path).toBe(code);
      if (reason) expect(err.details?.reason, path).toBe(reason);
    }
  });

  it("the idle and total timeouts stop an import and give its slot back", async () => {
    imp.importLimits.idleMs = 400;
    const stall = await importFails("https://media.test/stall.mp4");
    expect([stall.code, stall.details?.reason]).toEqual(["fetch_failed", "idle_timeout"]);
    const noHead = await importFails("https://media.test/nohead");
    expect([noHead.code, noHead.details?.reason]).toEqual(["fetch_failed", "idle_timeout"]);
    imp.importLimits.idleMs = 10_000;
    imp.importLimits.timeoutMs = 700;
    const t0 = Date.now();
    const trickle = await importFails("https://media.test/trickle.mp4");
    expect([trickle.code, trickle.details?.reason]).toEqual(["fetch_failed", "timeout"]);
    expect(Date.now() - t0).toBeLessThan(budget(5000));
  });

  it("429 busy (Retry-After) when every upload slot is taken, an import holding one; the slot comes back", async () => {
    upload.mediaLimits.uploadSlots = 0;
    const busy = await failure(imp.startUrlImport(cut, alice, { url: "https://media.test/clip.mp4" }));
    expect([busy.status, busy.code, busy.retryAfter]).toEqual([429, "busy", "5"]);
    const inline = await failure(imp.importInline(cut, alice, { name: "dot.png", data: pattern(30, 20).toString("base64") }));
    expect([inline.status, inline.code]).toEqual([429, "busy"]);
    upload.mediaLimits.uploadSlots = 1;
    imp.importLimits.idleMs = 1500;
    const holding = await imp.startUrlImport(cut, alice, { url: "https://media.test/stall.mp4" });
    expect(upload.uploadsInFlight().uploads).toBe(1);
    expect((await failure(imp.startUrlImport(cut, alice, { url: "https://media.test/clip.mp4" }))).code).toBe("busy");
    const done = await imp.waitImport(holding.id, budget(15_000));
    expect(done?.error?.code).toBe("fetch_failed");
    expect(upload.uploadsInFlight()).toEqual({ uploads: 0, bytes: 0 });
  });

  it("inline base64: stored through the upload path, whitespace allowed, dedupe", async () => {
    const bytes = pattern(1234, 30);
    const b64 = bytes.toString("base64");
    const wrapped = b64.replace(/.{76}/g, "$&\n");
    const first = await imp.importInline(cut, alice, { name: "logo.png", data: wrapped });
    expect(first.deduped).toBe(false);
    expect(first.media).toMatchObject({ name: "logo.png", kind: "image", mime: "image/png", size: 1234, status: "processing" });
    expect((await row(first.media.id)).sha256).toBe(sha(bytes));
    const again = await imp.importInline(cut, alice, { name: "logo-copy.png", data: b64 });
    expect(again.deduped).toBe(true);
    expect(again.media.id).toBe(first.media.id);
    // a mime makes up for a name without an extension
    const byMime = await imp.importInline(cut, alice, { name: "sting", data: pattern(99, 31).toString("base64"), mime: "audio/wav" });
    expect(byMime.media).toMatchObject({ kind: "audio", mime: "audio/wav" });
    expect(upload.uploadsInFlight()).toEqual({ uploads: 0, bytes: 0 });
  });

  it("inline base64: strict alphabet and padding, 6 MiB decoded at most, a name saying the type, editors only", async () => {
    const before = await mediaCount();
    const ok = pattern(30, 40).toString("base64");
    for (const data of ["", "   ", "abc", "ab$d", "ab-_", "A===", "AB=C", `data:image/png;base64,${ok}`, `${ok}=`]) {
      const f = await failure(imp.importInline(cut, alice, { name: "x.png", data }));
      expect([f.code, f.status], JSON.stringify(data.slice(0, 30))).toEqual(["invalid_input", 400]);
    }
    expect((await failure(imp.importInline(cut, alice, { name: "", data: ok }))).code).toBe("invalid_input");
    expect((await failure(imp.importInline(cut, alice, { name: "notes.txt", data: ok }))).code).toBe("unsupported_media_type");
    expect((await failure(imp.importInline(cut, alice, { name: "x.png", data: ok, mime: "text/html" }))).code).toBe("unsupported_media_type");
    expect((await failure(imp.importInline(cut, vic, { name: "x.png", data: ok }))).status).toBe(403);
    expect((await failure(imp.importInline(cut, sam, { name: "x.png", data: ok }))).status).toBe(404);
    const max = MEDIA_LIMITS.maxInlineBytes;
    const over = await failure(imp.importInline(cut, alice, { name: "big.png", data: Buffer.alloc(max + 1, 7).toString("base64") }));
    expect([over.code, over.status, over.details?.max]).toEqual(["too_large", 413, max]);
    expect(await mediaCount()).toBe(before);
    // exactly the limit is fine
    const atMax = await imp.importInline(cut, alice, { name: "max.png", data: Buffer.alloc(max, 9).toString("base64") });
    expect(atMax.media.size).toBe(max);
  });

  it.skipIf(!tools)(
    "a real video imported from a URL becomes ready",
    async () => {
      const { declared, result } = await importUrl("https://media.test/real.mp4");
      expect(result.media?.status).toBe("processing");
      // the junk media of the other tests are never processed
      await db.query("delete from media where cut_id = $1 and id <> $2 and status = 'processing'", [cut, declared.id]);
      queue.setMediaWorkerPaused(false);
      queue.kickMedia();
      const t0 = Date.now();
      for (;;) {
        const r = await row(declared.id);
        if (r.status === "ready") break;
        if (r.status === "failed" || Date.now() - t0 > budget(30_000)) throw new Error(`the imported video did not get ready: ${JSON.stringify(r)}`);
        await new Promise((res) => setTimeout(res, 100));
      }
      const got = await call<{ status: string; kind: string; duration_frames: number }>(`/api/media/${declared.id}`);
      expect(got.status).toBe(200);
      expect(got.body).toMatchObject({ status: "ready", kind: "video" });
      expect(got.body.duration_frames).toBeGreaterThan(0);
    },
    budget(60_000),
  );
});
