/**
 * Typed client for the HTTP API (shared/protocol `ApiEndpoints`).
 *
 *   const cut = await api("GET /api/cuts/:id", { params: { id } });
 *   const created = await api("POST /api/cuts", { body: { name } });
 *
 * Local dev: open the app with `?as=<email>` to act as that person (the server honours it only
 * outside production). The choice is kept per tab (sessionStorage) and sent as `x-dev-user` on
 * API calls and as `?as=` on URLs the browser fetches by itself (media, WebSocket).
 */
import { apiPath, errorDetail, type Endpoint, type QueryOf, type ReqOf, type ResOf } from "../../shared/protocol";

const AS_KEY = "ocl.devAs";

function readDevAs(): string | null {
  if (typeof location === "undefined") return null;
  const q = new URLSearchParams(location.search).get("as");
  try {
    if (q) sessionStorage.setItem(AS_KEY, q);
    return q || sessionStorage.getItem(AS_KEY);
  } catch {
    return q;
  }
}

/** the dev identity of this tab (`?as=`), or null */
export const devAs: string | null = readDevAs();

/** add `?as=` to a same-origin URL the browser loads by itself (video src, img src, ws) */
export function withAs(url: string): string {
  if (!devAs || !url) return url;
  const u = new URL(url, location.origin);
  if (u.origin !== location.origin) return url;
  u.searchParams.set("as", devAs);
  return /^[a-z]+:/i.test(url) ? u.toString() : `${u.pathname}${u.search}${u.hash}`;
}

/** ws(s)://<host><path>, with the dev identity */
export function wsUrl(path: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${withAs(path)}`;
}

/** headers every API call carries */
export function apiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return devAs ? { "x-dev-user": devAs, ...extra } : extra;
}

/** a non-2xx answer: `status` and the server's `{detail, code}` */
export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
    readonly code: string | null = null,
  ) {
    super(detail);
  }
  get notImplemented(): boolean {
    return this.status === 501;
  }
}

export interface CallOptions<K extends Endpoint> {
  params?: Record<string, string | number>;
  query?: QueryOf<K> extends never ? undefined : Partial<Record<keyof QueryOf<K>, string | number | undefined>>;
  body?: ReqOf<K> extends never ? undefined : ReqOf<K>;
  signal?: AbortSignal;
}

/** call one endpoint; resolves to its typed response, rejects with `ApiFailure` */
export async function api<K extends Endpoint>(endpoint: K, opts: CallOptions<K> = {}): Promise<ResOf<K>> {
  const method = endpoint.slice(0, endpoint.indexOf(" "));
  let url = apiPath(endpoint, opts.params ?? {});
  if (opts.query) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) if (v !== undefined && v !== null) q.set(k, String(v));
    const s = q.toString();
    if (s) url += `?${s}`;
  }
  const hasBody = opts.body !== undefined;
  const res = await fetch(url, {
    method,
    headers: apiHeaders(hasBody ? { "content-type": "application/json" } : {}),
    body: hasBody ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
    credentials: "same-origin",
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const code = body && typeof body === "object" && typeof (body as { code?: unknown }).code === "string" ? (body as { code: string }).code : null;
    throw new ApiFailure(res.status, errorDetail(body, `${res.status} ${res.statusText}`), code);
  }
  return body as ResOf<K>;
}
