/**
 * Pure collab helpers: version keys and summaries (shared/ydoc.ts), awareness sanitizing
 * (shared/protocol/awareness.ts), close codes and limits (shared/protocol/collab.ts).
 */
import { describe, expect, it } from "vitest";
import {
  COLLAB_CLOSE,
  COLLAB_LIMITS,
  SERVER_CLIENT_ID_MIN,
  collabCloseKind,
  colorFor,
  impersonates,
  normalizeAwareness,
  sanitizeClientAwareness,
  type LogEntry,
} from "../../shared/protocol";
import { logSince, stableJson, summarizeLog } from "../../shared/ydoc";

const entry = (id: string, by: string, summary: string, name = by.split("@")[0]): LogEntry => ({ id, by, name, summary, at: 0, kind: "human" });

describe("stableJson", () => {
  it("is the same for the same content whatever the key order, at every depth", () => {
    const a = { b: 1, a: { y: [1, { q: 1, p: 2 }], x: null }, c: "s" };
    const b = { c: "s", a: { x: null, y: [1, { p: 2, q: 1 }] }, b: 1 };
    expect(stableJson(a)).toBe(stableJson(b));
    expect(stableJson(a)).toBe('{"a":{"x":null,"y":[1,{"p":2,"q":1}]},"b":1,"c":"s"}');
  });
  it("tells different content apart (array order matters)", () => {
    expect(stableJson({ a: [1, 2] })).not.toBe(stableJson({ a: [2, 1] }));
    expect(stableJson({ a: 1 })).not.toBe(stableJson({ a: 1, b: undefined, c: 0 }));
    expect(stableJson({ a: 1, b: undefined })).toBe(stableJson({ a: 1 }));
  });
});

describe("logSince", () => {
  const log = [entry("l1", "a@x", "one"), entry("l2", "b@x", "two"), entry("l3", "a@x", "three")];
  it("returns the entries after the given id", () => {
    expect(logSince(log, "l1").map((e) => e.id)).toEqual(["l2", "l3"]);
    expect(logSince(log, "l3")).toEqual([]);
  });
  it("returns everything when there is no id, or it was capped away", () => {
    expect(logSince(log, null)).toHaveLength(3);
    expect(logSince(log, "gone")).toHaveLength(3);
  });
});

describe("summarizeLog", () => {
  it("joins distinct summaries in order and picks the most frequent author", () => {
    const s = summarizeLog([entry("1", "maya@x", "moved C", "Maya"), entry("2", "ben@x", "trimmed Intro", "Ben"), entry("3", "maya@x", "moved C", "Maya"), entry("4", "maya@x", " ", "Maya")]);
    expect(s).toEqual({ summary: "moved C; trimmed Intro", by: { email: "maya@x", name: "Maya" } });
  });
  it("breaks author ties by who wrote last", () => {
    expect(summarizeLog([entry("1", "a@x", "x"), entry("2", "b@x", "y")]).by?.email).toBe("b@x");
    expect(summarizeLog([entry("1", "b@x", "x"), entry("2", "a@x", "y")]).by?.email).toBe("a@x");
  });
  it("truncates long summaries with an ellipsis", () => {
    const many = Array.from({ length: 100 }, (_, i) => entry(String(i), "a@x", `edit number ${i}`));
    const s = summarizeLog(many, 60);
    expect(s.summary.length).toBeLessThanOrEqual(60);
    expect(s.summary.endsWith("…")).toBe(true);
    expect(s.summary.startsWith("edit number 0; edit number 1")).toBe(true);
  });
  it("is empty without entries", () => {
    expect(summarizeLog([])).toEqual({ summary: "", by: null });
  });
});

describe("awareness sanitizing", () => {
  const caller = { email: "Mallory@Exowatt.com", name: "Mallory", picture: null };
  it("rewrites a state claiming someone else, or an agent, to the caller", () => {
    const raw = { user: { email: "alice@exowatt.com", name: "Alice", picture: "p", color: "#000", kind: "agent" }, frame: 12, selection: ["c_a"], run_id: "r1", agent: { owner: "Alice", client: "phi", via: "mcp", key: "k1" } };
    expect(impersonates(raw, caller.email)).toBe(true);
    const out = sanitizeClientAwareness(raw, caller) as Record<string, unknown>;
    expect(out).toEqual({ user: { email: "mallory@exowatt.com", name: "Mallory", picture: null, color: colorFor("mallory@exowatt.com"), kind: "human" }, frame: 12, selection: ["c_a"] });
    expect(normalizeAwareness(out)?.user.email).toBe("mallory@exowatt.com");
    expect(raw.user.email).toBe("alice@exowatt.com"); // input untouched
  });
  it("keeps an honest state's fields and leaves user-less states without a user", () => {
    const honest = { user: { email: "mallory@exowatt.com", name: "M", picture: null, color: "#111", kind: "human" }, frame: 3 };
    expect(impersonates(honest, caller.email)).toBe(false);
    expect((sanitizeClientAwareness(honest, caller) as { frame: number }).frame).toBe(3);
    expect(sanitizeClientAwareness({ frame: 1 }, caller)).toEqual({ frame: 1 });
    expect(sanitizeClientAwareness(null, caller)).toBeNull();
    expect(impersonates({ frame: 1 }, caller.email)).toBe(false);
  });
});

describe("collab limits and close codes", () => {
  it("documents the size caps", () => {
    expect(COLLAB_LIMITS).toEqual({ maxUpdateBytes: 8 * 1024 * 1024, maxDocBytes: 32 * 1024 * 1024 });
  });
  it("maps close codes back to their kind", () => {
    expect(collabCloseKind(COLLAB_CLOSE.revoked.code)).toBe("revoked");
    expect(collabCloseKind(4404)).toBe("archived");
    expect(collabCloseKind(1009)).toBe("updateTooBig");
    expect(collabCloseKind(4413)).toBe("docTooBig");
    expect(collabCloseKind(1000)).toBeNull();
    for (const v of Object.values(COLLAB_CLOSE)) expect(Buffer.byteLength(v.reason)).toBeLessThanOrEqual(123); // WebSocket close reason limit
  });
  it("reserves the top of the clientID space for server participants", () => {
    expect(SERVER_CLIENT_ID_MIN).toBe(0xfff00000);
    expect(SERVER_CLIENT_ID_MIN + 0xfffff).toBeLessThanOrEqual(0xffffffff);
  });
});
