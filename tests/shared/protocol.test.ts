import { describe, expect, it } from "vitest";
import {
  apiPath,
  colorFor,
  cutDocName,
  ENDPOINTS,
  looksLikeApiKey,
  mediaKindOf,
  nameFromEmail,
  normalizeAwareness,
  parseCutDocName,
  PRESENCE_COLORS,
  roleCanEdit,
  roleFromGeneralAccess,
} from "../../shared/protocol";

describe("protocol", () => {
  it("lists every endpoint once", () => {
    expect(new Set(ENDPOINTS).size).toBe(ENDPOINTS.length);
    expect(ENDPOINTS.length).toBeGreaterThanOrEqual(39);
  });

  it("fills path params", () => {
    expect(apiPath("GET /api/cuts/:id/versions/:n", { id: "abc", n: 3 })).toBe("/api/cuts/abc/versions/3");
    expect(apiPath("DELETE /api/cuts/:id/members/:email", { id: "c", email: "a@exowatt.com" })).toBe("/api/cuts/c/members/a%40exowatt.com");
    expect(() => apiPath("GET /api/cuts/:id", {})).toThrow(/missing :id/);
  });

  it("names cut documents", () => {
    const id = "7936d686-9ed7-47a3-9138-d2b7381766db";
    expect(parseCutDocName(cutDocName(id))).toBe(id);
    expect(parseCutDocName("cut:nope")).toBeNull();
    expect(parseCutDocName(`doc:${id}`)).toBeNull();
  });

  it("normalizes awareness states and gives stable colours", () => {
    expect(normalizeAwareness({})).toBeNull();
    const s = normalizeAwareness({ user: { email: "maya@exowatt.com" }, frame: 12.6, selection: ["c_a", 3] });
    expect(s).toMatchObject({ user: { email: "maya@exowatt.com", name: "maya", kind: "human" }, frame: 13, selection: ["c_a"], playing: false, view: "edit" });
    expect(colorFor("maya@exowatt.com")).toBe(colorFor("maya@exowatt.com"));
    expect(PRESENCE_COLORS).toContain(colorFor("x@exowatt.com"));
    expect(PRESENCE_COLORS.map((c) => c.toLowerCase())).not.toContain("#ff7212");
  });

  it("roles, media kinds, keys, names", () => {
    expect(roleCanEdit("editor")).toBe(true);
    expect(roleCanEdit("viewer")).toBe(false);
    expect(roleFromGeneralAccess("none")).toBeNull();
    expect(mediaKindOf("video/mp4")).toBe("video");
    expect(mediaKindOf("", "score.m4a")).toBe("audio");
    expect(mediaKindOf("application/pdf", "x.pdf")).toBeNull();
    expect(looksLikeApiKey(`ocl_${"a".repeat(32)}`)).toBe(true);
    expect(looksLikeApiKey("eyJhbGciOi")).toBe(false);
    expect(nameFromEmail("maya.ortiz@exowatt.com")).toBe("Maya Ortiz");
  });
});
