/**
 * Shared shapes used by every API area. Pure types + tiny helpers (no DOM, no Node).
 *
 * Conventions for the whole HTTP API (`/api/*`):
 * - JSON in and out (`content-type: application/json`) unless an endpoint says otherwise
 *   (media content/proxy/poster/thumb/peaks.bin, render content, timeline frames are binary).
 * - Timestamps are ISO-8601 strings in UTC (`2026-11-17T17:21:00.000Z`).
 * - Every timeline position is an integer frame at the cut doc's fps (the orb-cut/1 rule).
 * - Errors: a non-2xx status with an `ApiError` body (`{detail, ...}`):
 *   400 bad input, 401 not signed in, 403 role too low, 404 unknown / not visible to the caller,
 *   409 conflict, 413 too large, 416 bad Range, 422 invalid cut doc (`errors` lists the validator's
 *   findings), 501 not implemented yet (wave-2 stubs), 503 a dependency is down.
 * - Auth: platform SSO headers (browser), `Authorization: Bearer ocl_…` (personal API key), or in
 *   local dev (`NODE_ENV != production`) `?as=<email>` / `x-dev-user: <email>` / `DEV_USER_EMAIL`.
 */

/** Error body of every non-2xx JSON response. */
export interface ApiError {
  /** human-readable, safe to show */
  detail: string;
  /** stable machine code when the caller may branch on it, e.g. `not_implemented`, `invalid_doc` */
  code?: string;
  /** validator findings for 422 (see shared/model `ValidationError`) */
  errors?: { path: string; message: string }[];
  [key: string]: unknown;
}

/** A person as the API shows them (users table; Google profile when known). */
export interface Person {
  email: string;
  /** display name; falls back to the email's local part */
  name: string;
  picture: string | null;
}

/** ISO-8601 timestamp string (UTC). */
export type IsoTime = string;

/** UUID string (cuts, media, renders, agent runs, keys). */
export type Uuid = string;

/** The `ApiError` for a 501 stub (wave-2 modules replace these). */
export function notImplemented(what: string): ApiError {
  return { detail: `${what} is not implemented yet.`, code: "not_implemented" };
}

/** `{detail}` from an unknown error body (web: show it in a toast). */
export function errorDetail(body: unknown, fallback = "Something went wrong."): string {
  if (body && typeof body === "object" && typeof (body as ApiError).detail === "string") return (body as ApiError).detail;
  return fallback;
}

/** "maya.ortiz@exowatt.com" -> "Maya Ortiz" (display fallback when no profile name is known). */
export function nameFromEmail(email: string): string {
  const local = (email.split("@")[0] || email).replace(/[._-]+/g, " ").trim();
  return local.replace(/\b\w/g, (c) => c.toUpperCase()) || email;
}
