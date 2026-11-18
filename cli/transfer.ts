/**
 * Bytes over signed transfer URLs (CONTRACT §6): uploads stream a file with its exact
 * content-length (node:http(s), backpressure through pipeline; never read into memory) and retry
 * `busy` (429) after its Retry-After; downloads stream into `<dest>.part` and rename it into place
 * (or write to stdout). Signed URLs carry their own authority: no Authorization header is sent,
 * only `x-ocl-client`. URLs are never printed (they are bearer secrets for a few minutes).
 */
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream/promises";
import { Transform, type Writable } from "node:stream";
import { CLIENT_HEADER, CliError, errorFromBody, networkError } from "./http";

export interface TransferInfo {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  max_bytes?: number | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** how long to wait before retrying a busy answer (Retry-After seconds, capped) */
function retryAfterMs(res: IncomingMessage, body: unknown): number {
  const header = res.headers["retry-after"];
  const h = header === undefined || header === "" ? Number.NaN : Number(header);
  const b = (body as { error?: { retry_after?: unknown }; retry_after?: unknown } | null) ?? null;
  const raw = b?.error?.retry_after ?? b?.retry_after;
  const fromBody = raw === undefined || raw === null ? Number.NaN : Number(raw);
  const s = Number.isFinite(h) && h >= 0 ? h : Number.isFinite(fromBody) && fromBody >= 0 ? fromBody : 2;
  return Math.min(60, s) * 1000;
}

export interface UploadOptions {
  onProgress?: (sent: number, total: number) => void;
  /** retries of a `busy` answer (default 5) */
  retries?: number;
  /** tests shorten the waits */
  retryDelayMs?: (ms: number) => number;
}

/** PUT a file to a signed upload URL; resolves with the JSON answer (`{media}`) */
export async function putFile<T>(t: TransferInfo, file: string, contentType: string, opts: UploadOptions = {}): Promise<T> {
  const size = (await stat(file)).size;
  if (typeof t.max_bytes === "number" && size > t.max_bytes) throw new CliError(`${file} is ${size} bytes but the upload URL takes at most ${t.max_bytes}.`, { code: "too_large", details: { max: t.max_bytes } });
  const retries = opts.retries ?? 5;
  for (let attempt = 0; ; attempt++) {
    const r = await putOnce(t, file, size, contentType, opts.onProgress);
    if (r.kind === "ok") return r.body as T;
    if (r.kind === "busy" && attempt < retries) {
      await sleep(opts.retryDelayMs ? opts.retryDelayMs(r.waitMs) : r.waitMs);
      continue;
    }
    throw r.error;
  }
}

type PutResult = { kind: "ok"; body: unknown } | { kind: "busy"; waitMs: number; error: CliError } | { kind: "error"; error: CliError };

function putOnce(t: TransferInfo, file: string, size: number, contentType: string, onProgress?: (sent: number, total: number) => void): Promise<PutResult> {
  const url = new URL(t.url);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const headers: Record<string, string> = { ...CLIENT_HEADER, ...(t.headers ?? {}), "content-type": t.headers?.["content-type"] ?? contentType, "content-length": String(size), accept: "application/json" };
  return new Promise<PutResult>((resolve) => {
    let settled = false;
    const settle = (r: PutResult) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    const req = send(url, { method: t.method ?? "PUT", headers }, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("error", (err) => settle({ kind: "error", error: networkError(url.origin, err) }));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const status = res.statusCode ?? 0;
        let body: unknown = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {}
        if (status >= 200 && status < 300) return settle({ kind: "ok", body });
        const error = errorFromBody(url.origin, status, body, true);
        if (status === 429 || error.code === "busy") return settle({ kind: "busy", waitMs: retryAfterMs(res, body), error });
        settle({ kind: "error", error });
      });
    });
    req.on("error", (err) => settle({ kind: "error", error: networkError(url.origin, err) }));
    let sent = 0;
    const count = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        sent += chunk.length;
        onProgress?.(sent, size);
        cb(null, chunk);
      },
    });
    pipeline(createReadStream(file), count, req).catch((err: Error) => {
      // the server may answer (413, 429) before reading everything: that answer wins
      setTimeout(() => settle({ kind: "error", error: err instanceof CliError ? err : new CliError(`Upload of ${file} failed: ${err.message}`, { code: "unavailable" }) }), 200);
    });
  });
}

export interface DownloadOptions {
  onProgress?: (done: number, total: number) => void;
  /** write here instead of a file (`-o -`) */
  stream?: Writable;
}

/**
 * GET a signed download URL into `dest` (through `dest.part`, renamed when complete) or a stream.
 * Returns the bytes written.
 */
export async function downloadTo(url: string, dest: string | null, fetchImpl: typeof fetch, opts: DownloadOptions = {}): Promise<number> {
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: { ...CLIENT_HEADER } });
  } catch (err) {
    throw networkError(new URL(url).origin, err);
  }
  if (!res.ok || !res.body) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {}
    throw errorFromBody(new URL(url).origin, res.status, body, true);
  }
  const total = Number(res.headers.get("content-length") ?? 0) || 0;
  let done = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      done += chunk.length;
      opts.onProgress?.(done, total);
      cb(null, chunk);
    },
  });
  const { Readable } = await import("node:stream");
  const source = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>);
  if (!dest) {
    if (!opts.stream) throw new CliError("Nowhere to write the download.", { code: "internal" });
    await pipeline(source, count, opts.stream, { end: false });
    return done;
  }
  const part = `${dest}.part`;
  try {
    await pipeline(source, count, createWriteStream(part));
    await rename(part, dest);
  } catch (err) {
    await rm(part, { force: true });
    throw err instanceof CliError ? err : new CliError(`Download to ${dest} failed: ${(err as Error).message}`, { code: "unavailable" });
  }
  return done;
}

/** refuse to overwrite an existing file unless --force */
export function checkTarget(path: string, force: boolean): void {
  if (!force && existsSync(path)) throw new CliError(`${path} exists; pass --force to overwrite it, or -o to pick another name.`, { code: "invalid_input", exit: 2, hint: "Pass --force (-f) to overwrite, or -o FILE." });
}
