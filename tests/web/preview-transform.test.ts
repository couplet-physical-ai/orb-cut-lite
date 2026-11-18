// @vitest-environment happy-dom
/**
 * The preview draws clip transforms and titles where the export does (FIXES D1, item 3): the engine
 * scales/moves pooled layer elements (and clears it again), titles lay out with the renderer's own
 * layout (shared/model/transform.ts titleLayout = renderer/cutrender/titles.py layout).
 */
import { describe, expect, it } from "vitest";
import { emptyDoc, type Clip, type CutDoc, type CutMedia } from "../../shared/model";
import { titleLayout } from "../../shared/model/transform";
import { generatorDef, layerTransformCss, PreviewEngine } from "../../web/cut/lib/preview";

const px = (v: string) => Number(v.replace("px", ""));

function renderTitle(g: Record<string, unknown>, width: number, height: number, transform: { x: number; y: number; scale: number } | null = null) {
  const el = document.createElement("div");
  generatorDef("title")!.render(el, { kind: "title", ...g } as never, { width, height, transform });
  return el.firstElementChild as HTMLElement | null;
}

describe("titles: the export's layout in the DOM", () => {
  it("draws the block and every line where titleLayout (the renderer) puts them", () => {
    for (const [W, H] of [
      [1920, 1080],
      [1080, 1080],
    ]) {
      const g = { text: "Ada Park", subtitle: "Site Lead", align: "lower_third", style: {} };
      const block = renderTitle(g, W, H)!;
      const lay = titleLayout(g, W, H)!;
      expect([px(block.style.left), px(block.style.top), px(block.style.width), px(block.style.height)]).toEqual([lay.box.x, lay.box.y, lay.box.w, lay.box.h]);
      expect(block.style.background).toContain("rgba(0, 0, 0, 0.5)"); // the lower third's default box
      const lines = [...block.children] as HTMLElement[];
      expect(lines.map((l) => l.textContent)).toEqual(["Ada Park", "Site Lead"]);
      lines.forEach((l, i) => {
        expect(px(l.style.top) + lay.box.y).toBe(lay.lines[i].top);
        expect(px(l.style.lineHeight)).toBe(lay.lines[i].height);
        expect(px(l.style.fontSize)).toBeCloseTo(lay.lines[i].fontSize, 5);
        expect(px(l.style.left) + lay.box.x).toBe(lay.lines[i].x);
      });
      // both lines inside the box (FIXES item 3: the role line never outside it)
      const last = lines[1];
      expect(px(last.style.top) + px(last.style.height)).toBeLessThan(lay.box.h);
    }
  });

  it("uses the static faces' design: Inter 600 / 500, optical size 32, no letter spacing, no browser wrap", () => {
    const block = renderTitle({ text: "A long title that has to wrap onto a second line, and maybe a third", subtitle: "Role", align: "center", style: { size: 96 } }, 1920, 1080)!;
    expect(block.style.fontFamily.split(",")[0].replace(/"/g, "").trim()).toBe("Inter");
    expect(block.style.fontVariationSettings).toContain("opsz");
    expect(block.style.whiteSpace).toBe("pre");
    const lines = [...block.children] as HTMLElement[];
    expect(lines.length).toBeGreaterThan(2); // the layout wrapped it
    expect(lines.filter((l) => l.dataset.role === "title").every((l) => l.style.fontWeight === "600")).toBe(true);
    expect(lines.find((l) => l.dataset.role === "subtitle")!.style.fontWeight).toBe("500");
    expect(lines.find((l) => l.dataset.role === "subtitle")!.style.opacity).toBe("0.85");
    expect(lines.every((l) => l.style.textAlign === "center" && l.style.textShadow)).toBe(true); // no box: a shadow
    expect(block.style.background).toBe("");
  });

  it("with a transform: the block centred at (x, y), scaled", () => {
    const g = { text: "Edit Drills", subtitle: "Orb Cut Lite", align: "center", style: { size: 72 } };
    const full = titleLayout(g, 1920, 1080)!;
    const block = renderTitle(g, 1920, 1080, { x: 0.25, y: 0.2, scale: 0.5 })!;
    const [l, t, w, h] = [px(block.style.left), px(block.style.top), px(block.style.width), px(block.style.height)];
    expect(Math.abs(l + w / 2 - 480)).toBeLessThanOrEqual(1);
    expect(Math.abs(t + h / 2 - 216)).toBeLessThanOrEqual(1);
    expect(Math.abs(w - full.box.w / 2)).toBeLessThanOrEqual(2);
  });

  it("an empty title draws nothing", () => {
    expect(renderTitle({ text: "", subtitle: "" }, 1920, 1080)).toBeNull();
  });
});

describe("layerTransformCss", () => {
  it("is empty without a transform and moves the centre / scales with one", () => {
    expect(layerTransformCss(null, 1920, 1080)).toBe("");
    expect(layerTransformCss({ x: 0.5, y: 0.5, scale: 1 }, 1920, 1080)).toBe("translate(0px, 0px) scale(1)");
    expect(layerTransformCss({ x: 0.9, y: 0.1, scale: 0.15 }, 1920, 1080)).toBe("translate(768px, -432px) scale(0.15)");
  });
});

describe("PreviewEngine: transforms on pooled elements", () => {
  const media: CutMedia = { id: "m_logo", name: "logo.png", kind: "image", mime: "image/png", size: 1, sha256: "0".repeat(64), status: "ready", duration_frames: null, fps: null, width: 512, height: 512, has_audio: false, source: null };
  const clipOf = (p: Partial<Clip> & Pick<Clip, "id" | "start">): Clip => ({ track: "t_v2", media: "m_logo", in: 0, out: 30, speed: 1, volume: 1, opacity: 1, fit: "contain", transition_in: null, fade_in: 0, fade_out: 0, generator: null, ...p }) as Clip;

  function engineWith(doc: CutDoc) {
    const host = document.createElement("div");
    document.body.append(host);
    const e = new PreviewEngine({ urlFor: () => "blob:logo", mediaOf: (id) => (id === "m_logo" ? media : undefined) });
    e.attach(host);
    e.setDoc(doc);
    return { e, host };
  }
  const visible = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("img, div")].filter((x) => x.style.visibility === "visible");

  it("sets the CSS transform on images and solids, lets titles place themselves, and clears it on reuse", () => {
    const doc = emptyDoc({
      clips: [
        clipOf({ id: "c_logo", start: 0, transform: { x: 0.9, y: 0.1, scale: 0.15 } }),
        clipOf({ id: "c_solid", start: 0, track: "t_v1", media: null, generator: { kind: "solid", color: "#ff0000" }, transform: { x: 0.25, y: 0.75, scale: 0.5 } }),
        clipOf({ id: "c_title", start: 0, track: "t_o1", media: null, generator: { kind: "title", text: "Hi", align: "center", style: {} }, transform: { x: 0.2, y: 0.2, scale: 1 } }),
        clipOf({ id: "c_logo2", start: 30 }),
      ],
    });
    const { e, host } = engineWith(doc);
    e.seek(5);
    const img = host.querySelector("img")!;
    expect(img.style.transform).toBe("translate(768px, -432px) scale(0.15)");
    const vis = visible(host);
    const solid = vis.find((x) => x.style.background.includes("255, 0, 0") || x.style.background === "#ff0000")!;
    expect(solid.style.transform).toBe("translate(-480px, 270px) scale(0.5)");
    const title = vis.find((x) => x.textContent === "Hi" && x.parentElement?.parentElement?.style.visibility !== "visible")!;
    expect(title).toBeTruthy();
    // the title's slot element stays full frame; its block sits at the transform
    const slot = [...host.querySelectorAll<HTMLElement>("div")].find((x) => x.style.visibility === "visible" && x.textContent === "Hi" && x.style.inset === "0")!;
    expect(slot.style.transform).toBe("");
    const block = slot.firstElementChild as HTMLElement;
    expect(Math.abs(px(block.style.left) + px(block.style.width) / 2 - 384)).toBeLessThanOrEqual(1);
    // frame 35: the same media on a clip without a transform (a pooled element): full frame
    e.seek(35);
    const shown = [...host.querySelectorAll("img")].filter((x) => x.style.visibility === "visible");
    expect(shown.length).toBe(1);
    expect(shown[0].style.transform).toBe("");
    e.destroy();
  });

  it("redraws a title when only its transform changes", () => {
    const title = (x: number) => clipOf({ id: "c_t", start: 0, track: "t_o1", media: null, generator: { kind: "title", text: "Move me", align: "center", style: {} }, transform: { x, y: 0.5, scale: 1 } });
    const { e, host } = engineWith(emptyDoc({ clips: [title(0.25)] }));
    e.seek(1);
    const blockLeft = () => {
      const slot = [...host.querySelectorAll<HTMLElement>("div")].find((x) => x.style.visibility === "visible" && x.textContent === "Move me" && x.style.inset === "0")!;
      const b = slot.firstElementChild as HTMLElement;
      return px(b.style.left) + px(b.style.width) / 2;
    };
    expect(Math.abs(blockLeft() - 480)).toBeLessThanOrEqual(1);
    e.setDoc(emptyDoc({ clips: [title(0.75)] }));
    e.seek(1);
    expect(Math.abs(blockLeft() - 1440)).toBeLessThanOrEqual(1);
    e.destroy();
  });
});
