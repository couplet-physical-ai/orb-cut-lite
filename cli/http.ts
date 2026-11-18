/**
 * HTTP for the CLI: JSON calls (fetch) with the CLI's headers (`x-ocl-client: ocl/<version>`, the
 * caller's auth), and the error model every command shares. A failure is a `CliError`: a message
 * fit for the terminal plus the registry's error body (code, hint, details), so `--json` prints
 * `{"error": {…}}` and the exit code follows the code (shared/capabilities/errors.ts). Network
 * failures and the SSO edge answering instead of the app come with a next step.
 */
import { ERROR_CODES, EXIT_CODES, REST_CODE_MAP, codeForStatus, exitCodeFor, type ErrorCode } from "../shared/capabilities/errors";
import type { CapabilityErrorBody } from "../shared/capabilities/types";
import type { HintScope } from "./hints";
import { isLoopback } from "./config";
import { VERSION } from "./version";

/** `x-ocl-client`: the server records `via: cli` for requests that carry it */
export const CLIENT_HEADER = { "x-ocl-client": `ocl/${VERSION}` } as const;

export interface CliErrorOptions {
  code?: ErrorCode;
  /** the process exit code (default: from the code) */
  exit?: number;
  hint?: string;
  details?: Record<string, unknown>;
  status?: number;
  retry_after?: number;
}

const CODE_FOR_EXIT: Record<number, ErrorCode> = { 1: "internal", 2: "invalid_input", 3: "not_found", 4: "unauthenticated", 5: "conflict", 6: "too_large", 7: "unavailable" };

/** an error with a message fit for the terminal; `exit` is the process exit code, `code` the registry's error code */
export class CliError extends Error {
  readonly code: ErrorCode;
  readonly exit: number;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;
  readonly status: number;
  readonly retryAfter?: number;
  /** the server said it (an MCP tool error): its wording is rewritten for the command line */
  fromServer = false;
  /** what the error is about (the command/op), for that rewording */
  scope?: HintScope;

  constructor(message: string, opts: CliErrorOptions | number = {}) {
    super(message);
    const o: CliErrorOptions = typeof opts === "number" ? { exit: opts, code: CODE_FOR_EXIT[opts] } : opts;
    this.code = o.code ?? (o.exit !== undefined ? (CODE_FOR_EXIT[o.exit] ?? "internal") : "internal");
    this.exit = o.exit ?? exitCodeFor(this.code);
    this.hint = o.hint;
    this.details = o.details;
    this.status = o.status ?? (ERROR_CODES[this.code]?.status ?? 500);
    this.retryAfter = o.retry_after;
  }

  /** the registry's error body (`--json` prints `{"error": body}`) */
  body(): CapabilityErrorBody {
    return {
      code: this.code,
      message: this.message,
      status: this.status,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.details ? { details: this.details } : {}),
      ...(this.retryAfter !== undefined ? { retry_after: this.retryAfter } : {}),
    };
  }

  /** from a server's `{error: {...}}` (MCP structuredContent, transfer answers) */
  static fromBody(b: Partial<CapabilityErrorBody> & { message?: string }, fallback = "The server refused the request."): CliError {
    const raw = typeof b.code === "string" ? b.code : "internal";
    const outer = (raw in ERROR_CODES ? raw : (REST_CODE_MAP[raw] ?? (typeof b.status === "number" ? codeForStatus(b.status) : "internal"))) as ErrorCode;
    const code = innermostCode(outer, b.details);
    return new CliError(typeof b.message === "string" && b.message ? b.message : fallback, {
      code,
      exit: exitCodeFor(code),
      ...(typeof b.hint === "string" && b.hint ? { hint: b.hint } : {}),
      ...(b.details && typeof b.details === "object" ? { details: b.details as Record<string, unknown> } : {}),
      ...(typeof b.status === "number" && code === outer ? { status: b.status } : {}),
      ...(typeof b.retry_after === "number" ? { retry_after: b.retry_after } : {}),
    });
  }
}

/**
 * The code that says what really went wrong: a batch refused for one reason (every op error with
 * the same specific code: bad_time, not_found, ambiguous_ref, …) has that code, so the same
 * mistake exits the same way from `ocl frame 1.5` and `ocl edit split 1.5`.
 */
export function innermostCode(code: ErrorCode, details: unknown): ErrorCode {
  const errors = (details as { errors?: unknown } | undefined)?.errors;
  if (!Array.isArray(errors) || !errors.length) return code;
  const inner = new Set(errors.map((e) => (e && typeof e === "object" ? (e as { code?: unknown }).code : undefined)));
  if (inner.size !== 1) return code;
  const only = [...inner][0];
  return typeof only === "string" && only in ERROR_CODES && only !== code ? (only as ErrorCode) : code;
}

/** the command line is wrong (exit 2) */
export class UsageError extends CliError {
  constructor(message: string, hint?: string, details?: Record<string, unknown>) {
    super(message, { code: "invalid_input", exit: EXIT_CODES.usage, ...(hint ? { hint } : {}), ...(details ? { details } : {}) });
  }
}

/** an HTTP error answer from the app's REST/MCP endpoints */
export class ApiError extends CliError {
  constructor(
    readonly httpStatus: number,
    readonly detail: string,
    readonly restCode: string | null,
    readonly responseBody: unknown,
    message = detail,
    opts: CliErrorOptions = {},
  ) {
    const code = (restCode && restCode in ERROR_CODES ? restCode : restCode && REST_CODE_MAP[restCode] ? REST_CODE_MAP[restCode] : codeForStatus(httpStatus)) as ErrorCode;
    super(message, { code, status: httpStatus || undefined, ...opts });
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
  /** called with every response's headers (the registry version notice reads them) */
  onResponse?: (headers: Headers) => void;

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

  /** every request's headers: the client marker and the caller's auth */
  headers(extra: Record<string, string> = {}): Record<string, string> {
    return { "user-agent": `orb-cut-lite-cli/${VERSION}`, ...CLIENT_HEADER, ...this.auth, ...extra };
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
    this.onResponse?.(res.headers);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") ?? "";
      throw ssoError(this.base, this.signedIn, loc, res.status);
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
      if (/^\s*</.test(text)) throw ssoError(this.base, this.signedIn, "", res.status);
      throw new CliError(`Unexpected answer from ${this.base}${path} (${type || "no content type"}).`, { code: "internal" });
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CliError(`The server sent invalid JSON for ${method} ${path}.`, { code: "internal" });
    }
  }

  get<T>(path: string, query?: RequestOptions["query"]): Promise<T> {
    return this.json<T>("GET", path, { query });
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.json<T>("POST", path, { body: body ?? {} });
  }
}

// ---------------------------------------------------------------- errors

export function hostOf(base: string): string {
  try {
    return new URL(base).host;
  } catch {
    return base;
  }
}

/** the server can't be reached: exit 7 (retry later) with what to check */
export function networkError(base: string, err: unknown): CliError {
  const e = err as { code?: string; cause?: { code?: string; message?: string }; message?: string };
  const code = e?.cause?.code ?? e?.code ?? "";
  const host = hostOf(base);
  const fail = (message: string, hint?: string) => new CliError(message, { code: "unavailable", exit: EXIT_CODES.retry, status: 0, details: { reason: "network", ...(code ? { error: code } : {}) }, ...(hint ? { hint } : {}) });
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    if (/\.exowatt\.com$/i.test(host.replace(/:\d+$/, ""))) return fail(`Can't reach ${host}: it is only reachable on the Exowatt network (office or VPN).`, "Connect to the VPN, or point at another server with --url / OCL_URL.");
    return fail(`Can't resolve ${host} (${code}).`, "Check the server URL (--url / OCL_URL).");
  }
  if (code === "ECONNREFUSED") {
    if (isLoopback(base)) return fail(`Nothing is listening at ${base}. Start a local editor with \`ocl serve\`, or drop --url to use ${hostOf("https://orb-cut-lite.apps.exowatt.com")}.`);
    return fail(`${host} refused the connection.`, "Retry in a minute; check the server URL (--url / OCL_URL).");
  }
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return fail(`Timed out connecting to ${host}.`, "Retry; check that you are on the network.");
  if (code.startsWith("ERR_TLS") || code.includes("CERT")) return fail(`TLS error talking to ${host} (${code}).`);
  return fail(`Can't reach ${host}: ${e?.cause?.message ?? e?.message ?? String(err)}`);
}

/**
 * The platform's sign-in page answered instead of the app. Without credentials: not signed in
 * (exit 4). With a key: the edge did not pass it through (exit 7, like the network: off the
 * network/VPN, a proxy, or a key the edge refuses).
 */
export function ssoError(base: string, signedIn: boolean, location: string, status: number): CliError {
  const sso = /oauth2|accounts\.google|sign_in|login/i.test(location);
  if (!signedIn) {
    return new CliError(`Not signed in to ${hostOf(base)}: the Exowatt sign-in page answered.`, { code: "unauthenticated", exit: EXIT_CODES.denied, status: status || 401, hint: `Run \`ocl login\` (a personal key from ${base}/settings/keys), or set OCL_KEY.`, details: { reason: "sso_edge" } });
  }
  return new CliError(`The Exowatt sign-in page answered instead of Orb Cut Lite: ${hostOf(base)} did not let your key through${sso || !location ? "" : ` (redirect to ${location})`}.`, {
    code: "unavailable",
    exit: EXIT_CODES.retry,
    status: status || 401,
    hint: `Check you are on the Exowatt network (office or VPN); check the key with \`ocl whoami\`, or make a new one at ${base}/settings/keys and run \`ocl login\` (or set OCL_KEY).`,
    details: { reason: "sso_edge" },
  });
}

async function apiError(base: string, res: Response, signedIn: boolean): Promise<CliError> {
  let body: unknown = null;
  const text = await res.text().catch(() => "");
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  if (body === null && /^\s*</.test(text) && (res.status === 401 || res.status === 403)) return ssoError(base, signedIn, "", res.status);
  return errorFromBody(base, res.status, body, signedIn);
}

/** an error answer (REST `{detail, code}` or the registry's `{error: {…}}`) as a CliError */
export function errorFromBody(base: string, status: number, body: unknown, signedIn: boolean): CliError {
  const b = (body && typeof body === "object" ? body : {}) as { detail?: unknown; code?: unknown; error?: unknown; hint?: unknown };
  if (b.error && typeof b.error === "object") return CliError.fromBody({ status, ...(b.error as Partial<CapabilityErrorBody>) });
  const detail = typeof b.detail === "string" ? b.detail : `HTTP ${status}`;
  const code = typeof b.code === "string" ? b.code : null;
  const retry = typeof (b as { retry_after?: unknown }).retry_after === "number" ? ((b as { retry_after: number }).retry_after as number) : undefined;
  if (status === 401) {
    const msg = signedIn ? `${hostOf(base)} did not accept your credentials (${detail}).` : `Not signed in to ${hostOf(base)}.`;
    const hint = signedIn ? "If the key was revoked, make a new one and run `ocl login` again (or set OCL_KEY)." : `Run \`ocl login\` (a personal key from ${base}/settings/keys), or set OCL_KEY.`;
    return new ApiError(status, detail, code ?? "unauthenticated", body, msg, { hint });
  }
  return new ApiError(status, detail, code, body, detail, { ...(typeof b.hint === "string" ? { hint: b.hint } : {}), ...(retry !== undefined ? { retry_after: retry } : {}) });
}
