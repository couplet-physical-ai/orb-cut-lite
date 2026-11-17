/**
 * HTTP for the CLI: JSON calls (fetch), streamed uploads (node:http, real backpressure and a
 * content-length), streamed downloads to a temp file renamed into place. Errors become `CliError`s
 * with a next step: not signed in, the SSO edge answering instead of the app, off the network, …
 */
import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isLoopback } from "./config";

/** an error with a message fit for the terminal; `exit` is the process exit code */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exit = 1,
  ) {
    super(message);
  }
}

export class UsageError extends CliError {
  constructor(message: string) {
    super(message, 2);
  }
}

export class ApiError extends CliError {
  constructor(
    readonly status: number,
    readonly detail: string,
    readonly code: string | null,
    readonly body: unknown,
    message = detail,
  ) {
    super(message);
  }
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

type FetchLike = typeof fetch;

export class Api {
  constructor(
    readonly base: string,
    private readonly auth: Record<string, string>,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  get signedIn(): boolean {
    return Object.keys(this.auth).length > 0;
  }

  url(path: string, query?: RequestOptions["query"]): string {
    const u = new URL(path, `${this.base}/`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
    return u.toString();
  }

  headers(extra: Record<string, string> = {}): Record<string, string> {
    return { "user-agent": "orb-cut-lite-cli", ...this.auth, ...extra };
  }

  /** a raw response (2xx only; anything else throws an ApiError) */
  async fetch(method: string, path: string, opts: RequestOptions = {}): Promise<Response> {
    const url = this.url(path, opts.query);
    const headers = this.headers(opts.headers);
    let body: string | undefined;
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers["content-type"] = "application/json";
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method, headers, body, redirect: "manual", signal: opts.signal });
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      throw networkError(this.base, err);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") ?? "";
      throw new ApiError(res.status, "redirect", "sso", null, ssoMessage(this.base, this.signedIn, loc));
    }
    if (!res.ok) throw await apiError(this.base, res, this.signedIn);
    return res;
  }

  /** a JSON call: the parsed body (null for 204) */
  async json<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const res = await this.fetch(method, path, { ...opts, headers: { accept: "application/json", ...opts.headers } });
    if (res.status === 204) return null as T;
    const text = await res.text();
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("json")) {
      if (/^\s*</.test(text)) throw new CliError(ssoMessage(this.base, this.signedIn, ""));
      throw new CliError(`Unexpected answer from ${this.base}${path} (${type || "no content type"}).`);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CliError(`The server sent invalid JSON for ${method} ${path}.`);
    }
  }

  get<T>(path: string, query?: RequestOptions["query"]): Promise<T> {
    return this.json<T>("GET", path, { query });
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.json<T>("POST", path, { body: body ?? {} });
  }

  /**
   * PUT a file's bytes, streamed (never buffered) with a content-length. `onProgress(sent)` is
   * called as chunks leave. Resolves with the JSON answer.
   */
  async putFile<T>(path: string, file: string, size: number, contentType: string, onProgress?: (sent: number) => void): Promise<T> {
    const url = new URL(this.url(path));
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const headers = this.headers({ "content-type": contentType, "content-length": String(size), accept: "application/json" });
    return new Promise<T>((resolve, reject) => {
      const req = send(url, { method: "PUT", headers }, (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) return reject(new ApiError(status, "redirect", "sso", null, ssoMessage(this.base, this.signedIn, String(res.headers.location ?? ""))));
          let body: unknown = null;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {}
          if (status < 200 || status >= 300) return reject(errorFromBody(this.base, status, body, this.signedIn));
          resolve(body as T);
        });
      });
      req.on("error", (err) => reject(networkError(this.base, err)));
      let sent = 0;
      const count = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          sent += chunk.length;
          onProgress?.(sent);
          cb(null, chunk);
        },
      });
      pipeline(createReadStream(file), count, req).catch((err: Error) => {
        req.destroy();
        reject(err instanceof CliError ? err : new CliError(`Upload of ${file} failed: ${err.message}`));
      });
    });
  }

  /**
   * GET binary content into `dest` (streamed through `dest.part`, renamed when complete).
   * Returns the bytes written.
   */
  async download(path: string, dest: string, onProgress?: (done: number, total: number) => void, query?: RequestOptions["query"]): Promise<number> {
    const res = await this.fetch("GET", path, { query });
    if (!res.body) throw new CliError(`Empty answer for ${path}.`);
    const total = Number(res.headers.get("content-length") ?? 0) || 0;
    let done = 0;
    const count = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        done += chunk.length;
        onProgress?.(done, total);
        cb(null, chunk);
      },
    });
    const part = `${dest}.part`;
    try {
      await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>), count, createWriteStream(part));
      await rename(part, dest);
    } catch (err) {
      await rm(part, { force: true });
      throw err instanceof CliError ? err : new CliError(`Download to ${dest} failed: ${(err as Error).message}`);
    }
    return done;
  }
}

// ---------------------------------------------------------------- errors

function hostOf(base: string): string {
  try {
    return new URL(base).host;
  } catch {
    return base;
  }
}

export function networkError(base: string, err: unknown): CliError {
  const e = err as { code?: string; cause?: { code?: string; message?: string }; message?: string };
  const code = e?.cause?.code ?? e?.code ?? "";
  const host = hostOf(base);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    if (/\.exowatt\.com$/i.test(host.replace(/:\d+$/, ""))) return new CliError(`Can't reach ${host}: it is only reachable on the Exowatt network (office or VPN).`);
    return new CliError(`Can't resolve ${host} (${code}).`);
  }
  if (code === "ECONNREFUSED") {
    if (isLoopback(base)) return new CliError(`Nothing is listening at ${base}. Start a local editor with \`ocl serve\`, or drop --url to use ${hostOf("https://orb-cut-lite.apps.exowatt.com")}.`);
    return new CliError(`${host} refused the connection.`);
  }
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return new CliError(`Timed out connecting to ${host}.`);
  if (code.startsWith("ERR_TLS") || code.includes("CERT")) return new CliError(`TLS error talking to ${host} (${code}).`);
  return new CliError(`Can't reach ${host}: ${e?.cause?.message ?? e?.message ?? String(err)}`);
}

function ssoMessage(base: string, signedIn: boolean, location: string): string {
  const sso = /oauth2|accounts\.google|sign_in|login/i.test(location);
  if (signedIn) return `The Exowatt sign-in page answered instead of Orb Cut Lite: ${hostOf(base)} did not accept your key${sso ? "" : ` (redirect to ${location || "?"})`}. Check it with \`ocl whoami\`, or create a new one with \`ocl login\`.`;
  return `Not signed in to ${hostOf(base)}: run \`ocl login\` (it asks for a personal key from ${base}/settings/keys).`;
}

async function apiError(base: string, res: Response, signedIn: boolean): Promise<ApiError> {
  let body: unknown = null;
  const text = await res.text().catch(() => "");
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  return errorFromBody(base, res.status, body, signedIn);
}

function errorFromBody(base: string, status: number, body: unknown, signedIn: boolean): ApiError {
  const b = (body && typeof body === "object" ? body : {}) as { detail?: unknown; code?: unknown };
  const detail = typeof b.detail === "string" ? b.detail : `HTTP ${status}`;
  const code = typeof b.code === "string" ? b.code : null;
  if (status === 401) {
    const msg = signedIn
      ? `${hostOf(base)} did not accept your credentials (${detail}). If the key was revoked, run \`ocl login\` again.`
      : `Not signed in to ${hostOf(base)}: run \`ocl login\` (it asks for a personal key from ${base}/settings/keys).`;
    return new ApiError(status, detail, code, body, msg);
  }
  return new ApiError(status, detail, code, body, detail);
}
