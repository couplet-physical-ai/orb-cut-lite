/**
 * HTTP helpers shared by every route module: JSON errors (`{detail, ...}`, see
 * shared/protocol/common.ts), the 501 stub, body parsing, UUID params, and the browser
 * same-origin rule (CSRF / cross-site WebSocket guard).
 *
 * Same-origin rule (`crossSiteReason`, applied by server/app.ts to every non-GET/HEAD/OPTIONS
 * request under /api and /mcp, and by server/collab.ts to /collab upgrades):
 * - `Sec-Fetch-Site` present and not `same-origin` / `none` -> refused (`same-site` siblings such
 *   as x.apps.exowatt.com included);
 * - `Origin` present and not one of: the request's own Host (or X-Forwarded-Host), a name in
 *   EXOWATT_APP_HOSTNAMES, APP_BASE_URL's host, or (dev identities only) a loopback origin when
 *   the request itself is for a loopback host (the Vite dev server) -> refused (`null` too);
 * - neither header (CLI, MCP clients, curl with an `ocl_` key or a Google bearer; Node's fetch
 *   sends `Sec-Fetch-Mode: cors` but neither of these) -> allowed. Only Origin and Sec-Fetch-Site
 *   count; Sec-Fetch-Mode / Sec-Fetch-Dest are never looked at.
 */
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ZodType } from "zod";
import { notImplemented, type ApiError } from "../shared/protocol/common";
import { config } from "./config";

/** an HTTPException whose response is `{detail, ...extra}` JSON; `throw apiError(404, "No such cut.")` */
export function apiError(status: ContentfulStatusCode, detail: string, extra: Omit<ApiError, "detail"> = {}): HTTPException {
  const body: ApiError = { detail, ...extra };
  return new HTTPException(status, {
    message: detail,
    res: new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } }),
  });
}

/** the wave-2 stub: 501 `{detail, code: "not_implemented"}` */
export function stub(what: string) {
  return (c: Context) => c.json(notImplemented(what), 501);
}

/** true for `application/json` (any parameters, any case) and `application/<x>+json` */
export function isJsonContentType(value: string | null | undefined): boolean {
  const type = (value ?? "").split(";")[0].trim().toLowerCase();
  return type === "application/json" || /^application\/[\w.+-]+\+json$/.test(type);
}

/**
 * 415 unless the request says its body is JSON. A JSON body sent as `text/plain` (or a form) is
 * what a cross-site page can send without a CORS preflight, so it is never accepted.
 */
export function requireJsonBody(c: Context): void {
  if (!isJsonContentType(c.req.header("content-type")))
    throw apiError(415, "Send the request body as JSON with the header content-type: application/json.", { code: "unsupported_media_type" });
}

/** JSON body (415 unless `content-type: application/json`), validated with zod when a schema is given (400 with the first issue otherwise) */
export async function readJson<T>(c: Context, schema?: ZodType<T>): Promise<T> {
  requireJsonBody(c);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw apiError(400, "The request body must be JSON.", { code: "bad_json" });
  }
  if (!schema) return body as T;
  const r = schema.safeParse(body);
  if (!r.success) {
    const issue = r.error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw apiError(400, `${where}${issue?.message ?? "invalid request"}`, { code: "bad_request" });
  }
  return r.data;
}

// ---------------------------------------------------------------- same-origin rule

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** "Host:port" -> lowercase, without a default port (:80 / :443) */
function normHost(h: string): string {
  return h.trim().toLowerCase().replace(/:(80|443)$/, "");
}

function hostnameOf(host: string): string {
  const h = normHost(host);
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.replace(/:\d+$/, "");
}

/**
 * May a browser page at `origin` call us? `host`: the request's Host (and X-Forwarded-Host when
 * the edge sets it). No Origin at all is allowed (non-browser clients); `null` and anything
 * unparsable are refused.
 */
export function originAllowed(origin: string | null | undefined, host: string | readonly (string | null | undefined)[] | null | undefined): boolean {
  if (origin === undefined || origin === null || origin === "") return true;
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  if (o.protocol !== "https:" && o.protocol !== "http:") return false;
  const oHost = normHost(o.host);
  const oName = hostnameOf(o.host);
  const list: readonly (string | null | undefined)[] = Array.isArray(host) ? host : [host as string | null | undefined];
  const hosts = list.filter((h): h is string => typeof h === "string" && !!h.trim()).flatMap((h) => h.split(",").map(normHost));
  if (hosts.includes(oHost)) return true;
  for (const name of (process.env.EXOWATT_APP_HOSTNAMES ?? "").split(",")) {
    const n = normHost(name);
    if (n && (n === oHost || n === oName)) return true;
  }
  const base = config.baseUrl || (process.env.APP_BASE_URL ?? "").trim();
  if (base) {
    try {
      if (normHost(new URL(base).host) === oHost) return true;
    } catch {
      /* a malformed APP_BASE_URL allows nothing extra */
    }
  }
  // local dev (dev identities only): the Vite dev server (another loopback port) proxies to us
  if (config.devAuth && LOOPBACK.has(oName) && hosts.some((h) => LOOPBACK.has(hostnameOf(h)))) return true;
  return false;
}

/**
 * Why a browser request must be refused as cross-site, or null when it may go on. Reads only
 * `Sec-Fetch-Site` and `Origin` (see the header).
 */
export function crossSiteReason(get: (name: string) => string | null | undefined): string | null {
  const site = (get("sec-fetch-site") ?? "").trim().toLowerCase();
  if (site && site !== "same-origin" && site !== "none") return `sec-fetch-site ${site}`;
  const origin = get("origin");
  if (!originAllowed(origin, [get("host"), get("x-forwarded-host")])) return `origin ${String(origin).slice(0, 200)}`;
  return null;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** 403 `cross_site` for a state-changing request from another site (server/app.ts mounts it on /api/* and /mcp) */
export const sameOriginOnly: MiddlewareHandler = async (c, next) => {
  if (!SAFE_METHODS.has(c.req.method)) {
    const why = crossSiteReason((n) => c.req.header(n));
    if (why) {
      const body: ApiError = { detail: "Cross-site requests are not allowed: open Orb Cut Lite itself, or call the API without a browser.", code: "cross_site" };
      return c.json(body, 403);
    }
  }
  await next();
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: string | undefined | null): v is string {
  return !!v && UUID.test(v);
}

/** a `:param` that must be a UUID (404 otherwise: an id that cannot exist is simply not found) */
export function uuidParam(c: Context, name: string, what = "item"): string {
  const v = c.req.param(name);
  if (!isUuid(v)) throw apiError(404, `No such ${what}.`, { code: "not_found" });
  return v.toLowerCase();
}
