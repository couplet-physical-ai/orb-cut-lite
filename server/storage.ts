/**
 * Object storage for media originals, proxies, posters, thumbs, peaks and renders.
 * S3/MinIO when S3_ENDPOINT_URL + S3_BUCKET + credentials are set (the platform injects them),
 * else the filesystem under STORAGE_DIR (local dev). Everything streams: the CT has 2 GB of RAM,
 * so a whole file is never buffered.
 *
 * Keys are slash-separated relative paths (`media/<cut>/<mid>/original`); `..`, absolute paths
 * and empty segments are rejected.
 *
 *   await storage().putStream(key, req.body, { contentType });
 *   return serveObject(key, c.req.raw, { contentType: "video/mp4" });  // 200/206/404/416 Response
 */
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { config, storageKind } from "./config";

export interface ObjectInfo {
  size: number;
  contentType: string | null;
  etag: string | null;
  lastModified: Date | null;
}

export interface PutOptions {
  contentType?: string;
  /** known length (lets S3 skip multipart for small bodies); optional */
  contentLength?: number;
}

export interface RangeOptions {
  /** content-type to answer with when the store has none */
  contentType?: string;
  /** `content-disposition: attachment; filename=...` */
  downloadName?: string;
  /** cache-control (default: private, max-age=0, must-revalidate) */
  cacheControl?: string;
}

/** the requested range is outside the object (answer 416) */
export interface RangeUnsatisfiable {
  status: 416;
  size: number;
}

export interface RangeResult {
  status: 200 | 206;
  /** the bytes (a Node stream; `Readable.toWeb` it for a fetch Response) */
  stream: Readable;
  headers: Record<string, string>;
  /** total object size */
  size: number;
  start: number;
  /** inclusive */
  end: number;
}

export type Body = Readable | WebReadableStream<Uint8Array> | ReadableStream<Uint8Array> | Uint8Array | string;

export interface Storage {
  readonly kind: "s3" | "fs";
  putStream(key: string, body: Body, opts?: PutOptions): Promise<{ size: number }>;
  /** copy a local file in */
  putFile(key: string, path: string, opts?: PutOptions): Promise<{ size: number }>;
  /** the whole object as a stream (null when missing) */
  getStream(key: string): Promise<Readable | null>;
  /** copy an object to a local file (for ffmpeg); false when missing */
  toFile(key: string, path: string): Promise<boolean>;
  /** HTTP Range read: null when missing, `{status: 416}` for a range outside the object */
  getRange(key: string, range?: string | null, opts?: RangeOptions): Promise<RangeResult | RangeUnsatisfiable | null>;
  head(key: string): Promise<ObjectInfo | null>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** filesystem backend only: the local path of a key (lets ffmpeg read it in place) */
  localPath?(key: string): string;
}

// ---------------------------------------------------------------- shared helpers

export function checkKey(key: string): string {
  if (!key || key.startsWith("/") || key.includes("\\") || key.split("/").some((s) => !s || s === "." || s === "..")) throw new Error(`invalid storage key: ${JSON.stringify(key)}`);
  return key;
}

/** `bytes=a-b` (first range only) against `size` -> [start, end] inclusive, null = whole, "unsatisfiable" */
export function parseRange(header: string | null | undefined, size: number): { start: number; end: number } | null | "unsatisfiable" {
  if (!header) return null;
  const m = /^bytes=\s*(\d*)\s*-\s*(\d*)\s*(?:,.*)?$/i.exec(header.trim());
  if (!m) return null; // malformed: ignore it, send everything (RFC 9110 allows that)
  const [, a, b] = m;
  if (a === "" && b === "") return null;
  let start: number;
  let end: number;
  if (a === "") {
    const n = Number(b);
    if (n === 0) return "unsatisfiable";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

function rangeHeaders(info: ObjectInfo, start: number, end: number, partial: boolean, opts: RangeOptions): Record<string, string> {
  const h: Record<string, string> = {
    "content-type": info.contentType || opts.contentType || "application/octet-stream",
    "content-length": String(end - start + 1),
    "accept-ranges": "bytes",
    "cache-control": opts.cacheControl ?? "private, max-age=0, must-revalidate",
  };
  if (partial) h["content-range"] = `bytes ${start}-${end}/${info.size}`;
  if (info.etag) h.etag = info.etag;
  if (info.lastModified) h["last-modified"] = info.lastModified.toUTCString();
  if (opts.downloadName) h["content-disposition"] = contentDisposition("attachment", opts.downloadName);
  return h;
}

/**
 * A `content-disposition` value for any file name. Header values must be Latin-1 (fetch's
 * `Headers` throws on anything else: a cut named "Launch — v2" broke downloads), so the plain
 * `filename=` is an ASCII fallback (other characters become `_`) and RFC 5987 `filename*` carries
 * the real UTF-8 name, which every current browser prefers.
 */
export function contentDisposition(kind: "attachment" | "inline", name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const star = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${star}`;
}

function toNodeReadable(body: Body): Readable {
  if (body instanceof Readable) return body;
  if (typeof body === "string" || body instanceof Uint8Array) return Readable.from([typeof body === "string" ? Buffer.from(body) : body]);
  return Readable.fromWeb(body as WebReadableStream<Uint8Array>);
}

/** an empty stream for zero-length objects */
const emptyStream = () => Readable.from([]);

// ---------------------------------------------------------------- filesystem

export class FsStorage implements Storage {
  readonly kind = "fs" as const;
  constructor(readonly root: string) {}

  localPath(key: string): string {
    const p = resolve(this.root, checkKey(key));
    if (!p.startsWith(resolve(this.root) + sep)) throw new Error(`invalid storage key: ${key}`);
    return p;
  }

  private metaPath(key: string): string {
    return `${this.localPath(key)}.__type`;
  }

  async putStream(key: string, body: Body, opts: PutOptions = {}): Promise<{ size: number }> {
    const p = this.localPath(key);
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.__tmp-${process.pid}-${Date.now().toString(36)}`;
    try {
      await pipeline(toNodeReadable(body), createWriteStream(tmp));
      await rename(tmp, p);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    if (opts.contentType) await writeFile(this.metaPath(key), opts.contentType);
    return { size: (await stat(p)).size };
  }

  async putFile(key: string, path: string, opts: PutOptions = {}): Promise<{ size: number }> {
    return this.putStream(key, createReadStream(path), opts);
  }

  async head(key: string): Promise<ObjectInfo | null> {
    try {
      const s = await stat(this.localPath(key));
      if (!s.isFile()) return null;
      let contentType: string | null = null;
      try {
        contentType = (await readFile(this.metaPath(key), "utf8")).trim() || null;
      } catch {
        /* no sidecar */
      }
      return { size: s.size, contentType, etag: `"${s.size.toString(16)}-${Math.floor(s.mtimeMs).toString(16)}"`, lastModified: s.mtime };
    } catch {
      return null;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.head(key)) !== null;
  }

  async getStream(key: string): Promise<Readable | null> {
    const info = await this.head(key);
    return info ? (info.size ? createReadStream(this.localPath(key)) : emptyStream()) : null;
  }

  async toFile(key: string, path: string): Promise<boolean> {
    const s = await this.getStream(key);
    if (!s) return false;
    await mkdir(dirname(path), { recursive: true });
    await pipeline(s, createWriteStream(path));
    return true;
  }

  async getRange(key: string, range?: string | null, opts: RangeOptions = {}): Promise<RangeResult | RangeUnsatisfiable | null> {
    const info = await this.head(key);
    if (!info) return null;
    const r = parseRange(range, info.size);
    if (r === "unsatisfiable") return { status: 416, size: info.size };
    const start = r?.start ?? 0;
    const end = r?.end ?? info.size - 1;
    const stream = info.size === 0 ? emptyStream() : createReadStream(this.localPath(key), { start, end });
    return { status: r ? 206 : 200, stream, headers: rangeHeaders(info, start, Math.max(end, start - 1), !!r, opts), size: info.size, start, end };
  }

  async delete(key: string): Promise<void> {
    await rm(this.localPath(key), { force: true });
    await rm(this.metaPath(key), { force: true });
  }
}

// ---------------------------------------------------------------- S3 / MinIO

export class S3Storage implements Storage {
  readonly kind = "s3" as const;
  readonly client: S3Client;
  constructor(
    readonly bucket: string,
    opts: { endpoint: string; region: string; accessKeyId: string; secretAccessKey: string },
  ) {
    this.client = new S3Client({
      endpoint: opts.endpoint,
      region: opts.region,
      forcePathStyle: true,
      credentials: { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey },
    });
  }

  async putStream(key: string, body: Body, opts: PutOptions = {}): Promise<{ size: number }> {
    let size = 0;
    const counted = toNodeReadable(body);
    counted.on("data", (chunk: Buffer) => (size += chunk.length));
    const up = new Upload({
      client: this.client,
      params: { Bucket: this.bucket, Key: checkKey(key), Body: counted, ContentType: opts.contentType, ContentLength: opts.contentLength },
      queueSize: 2,
      partSize: 8 * 1024 * 1024,
    });
    await up.done();
    return { size };
  }

  async putFile(key: string, path: string, opts: PutOptions = {}): Promise<{ size: number }> {
    const s = await stat(path);
    return this.putStream(key, createReadStream(path), { ...opts, contentLength: s.size });
  }

  async head(key: string): Promise<ObjectInfo | null> {
    try {
      const r = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: checkKey(key) }));
      return { size: Number(r.ContentLength ?? 0), contentType: r.ContentType ?? null, etag: r.ETag ?? null, lastModified: r.LastModified ?? null };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.head(key)) !== null;
  }

  async getStream(key: string): Promise<Readable | null> {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: checkKey(key) }));
      return (r.Body as Readable | undefined) ?? emptyStream();
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async toFile(key: string, path: string): Promise<boolean> {
    const s = await this.getStream(key);
    if (!s) return false;
    await mkdir(dirname(path), { recursive: true });
    await pipeline(s, createWriteStream(path));
    return true;
  }

  async getRange(key: string, range?: string | null, opts: RangeOptions = {}): Promise<RangeResult | RangeUnsatisfiable | null> {
    const info = await this.head(key);
    if (!info) return null;
    const r = parseRange(range, info.size);
    if (r === "unsatisfiable") return { status: 416, size: info.size };
    const start = r?.start ?? 0;
    const end = r?.end ?? info.size - 1;
    let stream: Readable;
    if (info.size === 0) stream = emptyStream();
    else {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: checkKey(key), Range: r ? `bytes=${start}-${end}` : undefined }));
      stream = (res.Body as Readable | undefined) ?? emptyStream();
    }
    return { status: r ? 206 : 200, stream, headers: rangeHeaders(info, start, Math.max(end, start - 1), !!r, opts), size: info.size, start, end };
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: checkKey(key) }));
  }
}

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

// ---------------------------------------------------------------- the process-wide store

let instance: Storage | null = null;

/** the configured store (S3 when S3_* is set, else STORAGE_DIR) */
export function storage(): Storage {
  if (!instance) {
    const s = config.s3;
    instance =
      storageKind() === "s3"
        ? new S3Storage(s.bucket, { endpoint: s.endpoint, region: s.region, accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey })
        : new FsStorage(config.storageDir);
  }
  return instance;
}

/** tests: use another store (null resets to the configured one) */
export function setStorageForTests(s: Storage | null): void {
  instance = s;
}

/** a fetch Response for a range read (Hono handlers return it directly) */
export function rangeResponse(r: RangeResult, method = "GET"): Response {
  if (method === "HEAD") {
    r.stream.destroy();
    return new Response(null, { status: r.status, headers: r.headers });
  }
  return new Response(Readable.toWeb(r.stream) as unknown as ReadableStream<Uint8Array>, { status: r.status, headers: r.headers });
}

/**
 * Serve a stored object for a request, Range-aware: 200/206 with the bytes, 416 for a bad
 * range, 404 (JSON `{detail}`) when missing. HEAD gets headers only.
 */
export async function serveObject(key: string, req: Request, opts: RangeOptions = {}, store: Storage = storage()): Promise<Response> {
  const r = await store.getRange(key, req.headers.get("range"), opts);
  if (!r) return new Response(JSON.stringify({ detail: "Not found.", code: "not_found" }), { status: 404, headers: { "content-type": "application/json; charset=utf-8" } });
  if (r.status === 416) return new Response(null, { status: 416, headers: { "content-range": `bytes */${r.size}`, "accept-ranges": "bytes" } });
  return rangeResponse(r, req.method);
}
