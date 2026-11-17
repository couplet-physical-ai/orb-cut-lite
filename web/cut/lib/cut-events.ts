/**
 * VENDORED (trimmed) from orb app/src/lib/cli/cut-events.ts: only the people/progress types and
 * the two author/time helpers the bay uses. The CLI bridge protocol (`orb cut bridge`) is not part
 * of Orb Cut Lite (the web talks to the server's HTTP API and the collab socket instead).
 */

export type CutRole = "owner" | "editor" | "viewer";

export interface CutPerson {
  email: string;
  name: string;
  picture?: string | null;
  title?: string | null;
  department?: string | null;
}

export interface CutMember extends CutPerson {
  role: CutRole;
  added_by?: string | null;
  added_at?: string | null;
}

export type ProgressUnit = "bytes" | "frames" | "files" | "permille";

/** The email out of an author field: a person object (`{email, …}`, the cloud's `updated_by`/`by`) or a bare email. */
export function personEmail(v: unknown): string | null {
  if (typeof v === "string") return v || null;
  if (isObj(v) && typeof v.email === "string") return v.email || null;
  return null;
}

/** Epoch seconds from a server timestamp (number of seconds, or an ISO string). */
export function epochSeconds(v: number | string | null | undefined): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v > 1e11 ? v / 1000 : v;
  if (typeof v === "string" && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t / 1000 : null;
  }
  return null;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
