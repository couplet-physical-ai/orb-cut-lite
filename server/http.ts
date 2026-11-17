/**
 * HTTP helpers shared by every route module: JSON errors (`{detail, ...}`, see
 * shared/protocol/common.ts), the 501 stub, body parsing, UUID params.
 */
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ZodType } from "zod";
import { notImplemented, type ApiError } from "../shared/protocol/common";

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

/** JSON body, validated with zod when a schema is given (400 with the first issue otherwise) */
export async function readJson<T>(c: Context, schema?: ZodType<T>): Promise<T> {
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
