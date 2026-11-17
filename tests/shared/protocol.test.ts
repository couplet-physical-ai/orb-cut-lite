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
import { AGENT_COLOR } from "../../shared/protocol/agent";
import { CHAPTER_COLORS, SCENE_COLORS } from "../../shared/model/types";
import { emptyDoc, normalizeDoc } from "../../shared/model/doc";
import { validateDoc } from "../../shared/model/validate";

/** hue in degrees (0..360) and saturation (0..1) of `#rrggbb` */
function hsl(hex: string): { h: number; s: number } {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (!d) return { h: 0, s: 0 };
  const l = (max + min) / 2;
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return { h: h < 0 ? h + 360 : h, s };
}
/** orange: a saturated hue between red and yellow (15..40 degrees) */
const isOrange = (hex: string) => {
  const { h, s } = hsl(hex);
  return s > 0.35 && h >= 15 && h <= 40;
};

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

  it("palettes: no orange anywhere, the agent's violet is nobody else's, people's colours are distinct", () => {
    for (const c of [...PRESENCE_COLORS, ...SCENE_COLORS, ...CHAPTER_COLORS, AGENT_COLOR]) expect(isOrange(c), c).toBe(false);
    expect(isOrange("#FF7212") && isOrange("#E8915B")).toBe(true);
    const lower = PRESENCE_COLORS.map((c) => c.toLowerCase());
    expect(lower).not.toContain(AGENT_COLOR.toLowerCase());
    expect(new Set(lower).size).toBe(lower.length);
    // no person's hue within 25 degrees of the agent's violet
    const agent = hsl(AGENT_COLOR).h;
    for (const c of PRESENCE_COLORS) {
      const { h, s } = hsl(c);
      if (s < 0.15) continue;
      const dist = Math.min(Math.abs(h - agent), 360 - Math.abs(h - agent));
      expect(dist, c).toBeGreaterThan(25);
    }
    expect(new Set(SCENE_COLORS).size).toBe(SCENE_COLORS.length);
    expect(new Set(CHAPTER_COLORS).size).toBe(CHAPTER_COLORS.length);
  });

  it("docs that already carry the old orange chapter/scene colours stay valid", () => {
    const d = emptyDoc();
    const doc = normalizeDoc({
      ...d,
      scenes: [{ id: "s_1", name: "Intro", start: 0, end: 30, color: "#E8915B" }],
      chapters: [{ id: "ch_1", name: "Act 1", scenes: ["s_1"], color: "#FF7212" }],
    });
    expect(validateDoc(doc).ok).toBe(true);
    expect(doc.chapters[0].color).toBe("#FF7212");
    // a chapter without a colour gets the first palette colour, not orange
    const bare = normalizeDoc({ ...d, scenes: [{ id: "s_1", name: "Intro", start: 0, end: 30 }], chapters: [{ id: "ch_1", scenes: ["s_1"] }] });
    expect(bare.chapters[0].color).toBe(CHAPTER_COLORS[0]);
    expect(isOrange(bare.chapters[0].color)).toBe(false);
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
