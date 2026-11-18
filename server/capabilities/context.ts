/**
 * What a capability handler gets besides its validated input: the caller (full server `Caller`),
 * `via` (cli / mcp), the request origin for absolute links, a request id, and `rest()` to call the
 * app's own REST API in-process AS THE SAME CALLER (identical rules: roles, limits, validation).
 *
 * The in-process call does not re-send the caller's credentials: it carries a one-use random
 * token in `x-ocl-internal-caller` that `authMiddleware` (server/auth.ts `internalCaller`) maps
 * back to the already-resolved caller. Tokens live in memory for the duration of one call only,
 * so a request from outside can never present one.
 */
import { randomBytes } from "node:crypto";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { CapabilityError, codeForStatus, ERROR_CODES, REST_CODE_MAP, type ErrorCode } from "../../shared/capabilities/errors";
import type { CapabilityContext } from "../../shared/capabilities/types";
import { registerInternalCaller, type AppEnv, type Caller } from "../auth";

export interface ServerContext extends CapabilityContext {
  /** the full server caller (`ctx.caller` is its public part) */
  who: Caller;
  /** call the app's REST API in-process as the caller; non-2xx -> CapabilityError */
  rest<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T>;
}

export function makeContext(p: { app: Hono<AppEnv>; caller: Caller; via: "mcp" | "cli"; origin: string; requestId: string; signal?: AbortSignal }): ServerContext {
  const { app, caller } = p;
  return {
    caller: { email: caller.email, name: caller.name, picture: caller.picture, auth: caller.auth, keyId: caller.keyId ?? null },
    who: caller,
    via: p.via,
    origin: p.origin,
    requestId: p.requestId,
    signal: p.signal,
    async rest<T>(method: string, path: string, body?: unknown): Promise<T> {
      const token = randomBytes(24).toString("base64url");
      const release = registerInternalCaller(token, caller);
      try {
        const headers = new Headers({ "x-ocl-internal-caller": token });
        if (body !== undefined) headers.set("content-type", "application/json");
        const res = await app.fetch(new Request(new URL(path, "http://in-process.invalid"), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
        if (res.status === 204) return undefined as T;
        const text = await res.text();
        let json: unknown = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        if (!res.ok) throw restError(res.status, json, res.headers.get("retry-after"));
        return json as T;
      } finally {
        release();
      }
    },
  };
}

const KNOWN = new Set(Object.keys(ERROR_CODES));

/** a REST error body `{detail, code, ...extra}` as a CapabilityError */
export function restError(status: number, body: unknown, retryAfter?: string | null): CapabilityError {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const raw = typeof b.code === "string" ? b.code : "";
  const code: ErrorCode = KNOWN.has(raw) ? (raw as ErrorCode) : (REST_CODE_MAP[raw] ?? codeForStatus(status));
  const message = typeof b.detail === "string" && b.detail ? b.detail : (ERROR_CODES[code]?.meaning ?? `HTTP ${status}`);
  const details: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(b)) if (k !== "detail" && k !== "code") details[k] = v;
  if (raw && raw !== code) details.rest_code = raw;
  const ra = retryAfter ? Number.parseInt(retryAfter, 10) : typeof b.retry_after === "number" ? b.retry_after : undefined;
  return new CapabilityError(code, message, { status, ...(Object.keys(details).length ? { details } : {}), ...(ra !== undefined && Number.isFinite(ra) ? { retry_after: ra } : {}) });
}

/**
 * Any thrown value as a CapabilityError: itself, an `apiError` (HTTPException with a JSON body),
 * an error with a numeric `status` (services), or `internal` with the request id.
 */
export async function toCapabilityError(err: unknown, requestId: string): Promise<CapabilityError> {
  if (err instanceof CapabilityError) return err;
  if (err instanceof HTTPException) {
    const res = err.getResponse();
    let body: unknown;
    try {
      body = await res.clone().json();
    } catch {
      body = { detail: err.message };
    }
    return restError(err.status, body, res.headers.get("retry-after"));
  }
  const status = (err as { status?: unknown })?.status;
  const code = (err as { code?: unknown })?.code;
  if (typeof status === "number" && status >= 400 && status < 600) return restError(status, { detail: (err as Error).message, code });
  return new CapabilityError("internal", "Something went wrong on the server.", { details: { request_id: requestId } });
}
