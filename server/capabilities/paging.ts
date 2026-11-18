/** Opaque cursors for the capped lists (CONTRACT §5.7): base64url of the next offset. */
import { CapabilityError } from "../../shared/capabilities/errors";

export function encodeCursor(offset: number): string {
  return Buffer.from(`o:${offset}`, "utf8").toString("base64url");
}

export function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  const s = Buffer.from(cursor, "base64url").toString("utf8");
  const m = /^o:(\d{1,7})$/.exec(s) ?? /^(\d{1,7})$/.exec(cursor); // v0.1 cursors were plain offsets
  if (!m) throw new CapabilityError("invalid_input", "cursor is not one this server gave out.", { hint: "Pass next_cursor from the previous page exactly, or omit cursor to start over.", details: { errors: [{ path: "cursor", message: "unknown cursor" }] } });
  return Number(m[1]);
}

/** one page of `list` from `cursor`: the items and the next cursor (null at the end) */
export function pageOf<T>(list: readonly T[], cursor: string | undefined, limit: number): { items: T[]; next: string | null } {
  const start = decodeCursor(cursor);
  const items = list.slice(start, start + limit);
  return { items, next: start + limit < list.length ? encodeCursor(start + limit) : null };
}
