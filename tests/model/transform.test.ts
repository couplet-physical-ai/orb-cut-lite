/**
 * Clip transform (FIXES D1): the model rule, what resolveFrame hands the preview, the title layout
 * the preview draws (the same as the renderer's: renderer/tests/fixtures/title-layouts.json is
 * titles.py `layout()` measured by Pillow), and the position presets that build on it.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildIndex, resolveFrame, validateDoc, type ClipTransform } from "../../shared/model";
import { clampTransform, layerSize, presetTransform, pyRound, titleBlockSize, titleLayout, titleTextWidth } from "../../shared/model/transform";
import { clip, doc, lookup, media } from "./helpers";

type Case = {
  name: string;
  width: number;
  height: number;
  generator: { kind: "title"; text?: string; subtitle?: string; align?: string; style?: Record<string, unknown> };
  transform: [number, number, number] | null;
  layout: null | { box: [number, number, number, number]; radius: number; lines: { text: string; role: string; font_px: number; top: number; height: number; width: number }[] };
};
const FIXTURE = JSON.parse(readFileSync(new URL("../../renderer/tests/fixtures/title-layouts.json", import.meta.url), "utf8")) as { cases: Case[] };

const tf = (t: [number, number, number] | null): ClipTransform | null => (t ? { x: t[0], y: t[1], scale: t[2] } : null);

describe("validateDoc: clip.transform", () => {
  const withTf = (transform: unknown) => doc([clip({ id: "c_a", start: 0, transform: transform as ClipTransform })]);
  it("accepts none, null, partial and full transforms (other keys kept)", () => {
    for (const t of [undefined, null, {}, { x: 0, y: 1 }, { scale: 0.05 }, { scale: 4 }, { x: 0.9, y: 0.1, scale: 0.15, rotation: 0 }]) expect(validateDoc(withTf(t)).ok, JSON.stringify(t)).toBe(true);
  });
  it.each([
    [[0.5, 0.5], "transform must be an object"],
    ["center", "transform must be an object"],
    [{ x: 1.2 }, "transform.x must be a number from 0 to 1"],
    [{ y: -0.1 }, "transform.y must be a number from 0 to 1"],
    [{ x: "0.5" }, "transform.x must be a number from 0 to 1"],
    [{ scale: 0.01 }, "transform.scale must be between 0.05 and 4"],
    [{ scale: 5 }, "transform.scale must be between 0.05 and 4"],
    [{ scale: Number.NaN }, "transform.scale must be between 0.05 and 4"],
  ])("rejects %j", (t, msg) => {
    const r = validateDoc(withTf(t));
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.message).join(" | ")).toContain(msg);
    expect(r.errors[0].path).toMatch(/^clips\[0\]\.transform/);
  });
});

describe("resolveFrame: Draw.transform", () => {
  const M = lookup([media("m_a")]);
  it("is null without a transform (the full-frame layout) and the clamped transform with one", () => {
    const d = doc([
      clip({ id: "c_a", start: 0 }),
      clip({ id: "c_b", start: 0, track: "t_v2", transform: { x: 0.9, y: 0.1, scale: 0.15 } }),
      clip({ id: "c_t", start: 0, track: "t_o1", media: null, generator: { kind: "title", text: "Hi" }, transform: { scale: 2 } as ClipTransform }),
      clip({ id: "c_n", start: 30, transform: null }),
    ]);
    const draws = resolveFrame(buildIndex(d), 5, M).layers.flatMap((l) => l.draws);
    expect(Object.fromEntries(draws.map((x) => [x.clipId, x.transform]))).toEqual({ c_a: null, c_b: { x: 0.9, y: 0.1, scale: 0.15 }, c_t: { x: 0.5, y: 0.5, scale: 2 } });
    expect(resolveFrame(buildIndex(d), 35, M).layers.flatMap((l) => l.draws)[0].transform).toBeNull();
  });
});

describe("title layout: the renderer's, number for number", () => {
  it("has the fixture (scripts/title-metrics.py)", () => expect(FIXTURE.cases.length).toBeGreaterThan(40));
  it.each(FIXTURE.cases.map((c) => [c.name, c] as const))("%s", (_n, c) => {
    const got = titleLayout(c.generator, c.width, c.height, tf(c.transform));
    if (!c.layout) return expect(got).toBeNull();
    expect(got).not.toBeNull();
    const [x, y, w, h] = c.layout.box;
    // the block: Pillow measures each glyph to 1/64 px, the table to the unit; round(width) may flip
    expect(Math.abs(got!.box.x - x)).toBeLessThanOrEqual(1);
    expect(got!.box.y).toBe(y);
    expect(Math.abs(got!.box.w - w)).toBeLessThanOrEqual(1);
    expect(got!.box.h).toBe(h);
    expect(got!.radius).toBe(c.layout.radius);
    expect(got!.lines.map((l) => [l.text, l.role, l.top, l.height])).toEqual(c.layout.lines.map((l) => [l.text, l.role, l.top, l.height]));
    got!.lines.forEach((l, i) => {
      expect(l.fontSize).toBeCloseTo(c.layout!.lines[i].font_px, 3);
      expect(Math.abs(l.width - c.layout!.lines[i].width)).toBeLessThanOrEqual(l.text.length / 64 + 0.01);
    });
  });

  it("measures with kerning and treats accented letters as their base for kerning", () => {
    expect(titleTextWidth("AV", "title", 2048)).toBe(2615); // A 1420 + V 1409 - 214
    expect(titleTextWidth("A", "title", 2048) + titleTextWidth("V", "title", 2048)).toBe(2829);
    expect(titleTextWidth("ÀV", "title", 2048)).toBe(2615);
    expect(titleTextWidth("", "subtitle", 64)).toBe(0);
  });

  it("rounds like Python (half to even)", () => {
    expect([0.5, 1.5, 2.5, -0.5, 75 * 0.22, 2.4, 2.6].map(pyRound)).toEqual([0, 2, 2, 0, 16, 2, 3]);
  });

  it("is null for an empty title and gives the block size at scale 1", () => {
    expect(titleLayout({ text: "", subtitle: "" }, 1920, 1080)).toBeNull();
    expect(titleBlockSize({ text: "" }, 1920, 1080)).toEqual({ w: 0, h: 0 });
    const lt = FIXTURE.cases.find((c) => c.name === "1920x1080 #2")!;
    expect(titleBlockSize(lt.generator, 1920, 1080)).toEqual({ w: lt.layout!.box[2], h: lt.layout!.box[3] });
  });

  it("a lower third's box holds both lines (name and role), in any frame shape", () => {
    for (const [W, H] of [
      [1920, 1080],
      [1080, 1080],
      [1080, 1920],
    ]) {
      const l = titleLayout({ text: "Ada Park", subtitle: "Site Lead", align: "lower_third", style: {} }, W, H)!;
      const last = l.lines[l.lines.length - 1];
      expect(l.lines.map((x) => x.role)).toEqual(["title", "subtitle"]);
      expect(l.lines[0].top).toBeGreaterThan(l.box.y);
      expect(last.top + last.height).toBeLessThan(l.box.y + l.box.h);
      expect(l.box.y + l.box.h).toBe(pyRound(H * 0.86));
      expect(l.box.x).toBe(pyRound(W * 0.06));
      for (const x of l.lines) expect(x.x + x.width).toBeLessThan(l.box.x + l.box.w);
    }
  });

  it("with a transform: the block centred at (x, y), everything `scale` times, the same lines", () => {
    const g = { text: "A long title that has to wrap onto a second line here", subtitle: "and a role", style: { size: 96 } };
    const a = titleLayout(g, 1920, 1080)!;
    const b = titleLayout(g, 1920, 1080, { x: 0.25, y: 0.75, scale: 0.5 })!;
    expect(b.lines.map((l) => l.text)).toEqual(a.lines.map((l) => l.text));
    expect(Math.abs(b.box.w - a.box.w / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(b.box.h - a.box.h / 2)).toBeLessThanOrEqual(2);
    expect(Math.abs(b.box.x + b.box.w / 2 - 480)).toBeLessThanOrEqual(1);
    expect(Math.abs(b.box.y + b.box.h / 2 - 810)).toBeLessThanOrEqual(1);
  });
});

describe("position presets with the real layer sizes", () => {
  const D = { width: 1920, height: 1080 };
  it("a 512 x 512 logo at top_right, 15 %: its corner at the 4 % margin", () => {
    const size = layerSize(D, { fit: "contain", generator: null }, { width: 512, height: 512 })!;
    expect(size).toEqual({ w: 1080, h: 1080 });
    const t = presetTransform("top_right", { doc: D, size, scale: 0.15 });
    const m = 0.04 * 1080;
    expect(t.scale).toBe(0.15);
    expect(t.x * 1920 + (1080 * 0.15) / 2).toBeCloseTo(1920 - m, 0);
    expect(t.y * 1080 - (1080 * 0.15) / 2).toBeCloseTo(m, 0);
  });

  it("a title at top_left: the block's corner lands on the margin in the renderer's layout", () => {
    const gen = { kind: "title" as const, text: "Edit Drills", subtitle: "Orb Cut Lite", align: "center" as const, style: { size: 72 } };
    for (const scale of [1, 0.6]) {
      const size = layerSize(D, { fit: "contain", generator: gen });
      const t = presetTransform("top_left", { doc: D, size, scale });
      const l = titleLayout(gen, 1920, 1080, t)!;
      expect(Math.abs(l.box.x - 43.2)).toBeLessThanOrEqual(2);
      expect(Math.abs(l.box.y - 43.2)).toBeLessThanOrEqual(2);
    }
  });

  it("clamps and rounds", () => {
    expect(clampTransform({ x: 2, y: -1, scale: 9 })).toEqual({ x: 1, y: 0, scale: 4 });
    expect(clampTransform(null)).toEqual({ x: 0.5, y: 0.5, scale: 1 });
    expect(clampTransform({ x: 0.123456 })).toEqual({ x: 0.1235, y: 0.5, scale: 1 });
  });
});
