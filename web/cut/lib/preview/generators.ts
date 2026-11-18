/**
 * Generator registry: clips with `media: null` draw a generator (`clip.generator.kind`). Built in:
 * `title` and `solid` (the contract's kinds). A feature adds a kind with `registerGenerator`; the
 * bay then offers it in the media bin's Generators section and the inspector. Neither renderer
 * draws a kind outside `RENDERED_GENERATORS` (model/resolve.ts) and orb/cut/render.py: such clips
 * are saved as they are but show nothing, in the preview and in `orb cut render` alike.
 *
 * Rendering is DOM inside the preview stage, laid out in doc pixels (the stage is doc.width x
 * doc.height, scaled to fit). The CLI renderer follows the same layout rules (README).
 */
import type { Generator, SolidGenerator, TitleGenerator } from "../../../../shared/model/types";

export interface GeneratorContext {
  width: number;
  height: number;
}

export interface GeneratorDef<G extends Generator = Generator> {
  kind: string;
  label: string;
  /** a short description for the bin */
  hint?: string;
  /** default seconds on the timeline */
  seconds?: number;
  /** which tracks it suits: "overlay" (default for titles) or "video" (solids, backgrounds) */
  track?: "overlay" | "video";
  defaults(): G;
  /** the clip's name on the timeline */
  name(g: G): string;
  /** draw into `el` (an absolutely positioned full-frame box in doc pixels); called again on change */
  render(el: HTMLElement, g: G, ctx: GeneratorContext): void;
  /** swatch for the timeline clip body */
  swatch?(g: G): string;
}

const registry = new Map<string, GeneratorDef>();

export function registerGenerator<G extends Generator>(def: GeneratorDef<G>): () => void {
  registry.set(def.kind, def as unknown as GeneratorDef);
  return () => {
    if (registry.get(def.kind) === (def as unknown as GeneratorDef)) registry.delete(def.kind);
  };
}

export function generatorDef(kind: string | undefined | null): GeneratorDef | undefined {
  return kind ? registry.get(kind) : undefined;
}

export function generatorDefs(): GeneratorDef[] {
  return [...registry.values()];
}

/** the default text size, in doc pixels at 1080 lines (scaled by doc.height / 1080) */
export const TITLE_SIZE = 64;

/**
 * Title layout (the CLI renderer uses the same numbers):
 * - size = (style.size ?? 64) * height / 1080 px; subtitle at 0.5 x size, 0.35 x size below.
 * - center: both lines centred horizontally and the block centred vertically.
 * - top: centred horizontally, block top at 10% of the height.
 * - lower_third: left aligned at x = 6% of the width, block bottom at 82% of the height, on a
 *   `style.bg` box (default rgba(0,0,0,0.5)) padded 0.35 x size.
 * - color = style.color ?? #ffffff; centre/top titles get a soft shadow, no box unless style.bg.
 * - font: Inter, title weight 650, subtitle 500 (the renderer: Inter Display SemiBold / Medium, renderer/fonts).
 */
function renderTitle(el: HTMLElement, g: TitleGenerator, ctx: GeneratorContext) {
  const k = ctx.height / 1080;
  const size = (Number(g.style?.size) || TITLE_SIZE) * k;
  const color = (g.style?.color as string) || "#ffffff";
  const align = g.align ?? "center";
  const bg = (g.style?.bg as string) || (align === "lower_third" ? "rgba(0,0,0,0.5)" : "");
  el.replaceChildren();
  const box = document.createElement("div");
  const title = document.createElement("div");
  title.textContent = g.text ?? "";
  const s = box.style;
  s.position = "absolute";
  s.display = "flex";
  s.flexDirection = "column";
  s.gap = `${0.35 * size}px`;
  s.color = color;
  // cut-lite: Inter first (self-hosted, web/app.css), the face exports draw with (renderer/fonts), so a
  // title looks the same in the preview on every OS and in the MP4 (upstream: the system UI font first)
  s.fontFamily = '"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", system-ui, sans-serif';
  s.lineHeight = "1.08";
  s.whiteSpace = "pre-wrap";
  s.boxSizing = "border-box";
  title.style.fontSize = `${size}px`;
  title.style.fontWeight = "650";
  title.style.letterSpacing = "-0.01em";
  if (bg) {
    s.background = bg;
    s.padding = `${0.35 * size}px ${0.55 * size}px`;
    s.borderRadius = `${0.12 * size}px`;
  } else s.textShadow = `0 ${0.04 * size}px ${0.25 * size}px rgba(0,0,0,0.55)`;
  if (align === "lower_third") {
    s.left = `${0.06 * ctx.width}px`;
    s.bottom = `${0.18 * ctx.height}px`;
    s.maxWidth = `${0.7 * ctx.width}px`;
    s.textAlign = "left";
  } else {
    s.left = "50%";
    s.transform = align === "top" ? "translateX(-50%)" : "translate(-50%, -50%)";
    s.top = align === "top" ? `${0.1 * ctx.height}px` : "50%";
    s.maxWidth = `${0.86 * ctx.width}px`;
    s.textAlign = "center";
    s.alignItems = "center";
  }
  box.append(title);
  if (g.subtitle) {
    const sub = document.createElement("div");
    sub.textContent = g.subtitle;
    sub.style.fontSize = `${0.5 * size}px`;
    sub.style.fontWeight = "500";
    sub.style.opacity = "0.86";
    box.append(sub);
  }
  el.append(box);
}

registerGenerator<TitleGenerator>({
  kind: "title",
  label: "Title",
  hint: "Text over the picture",
  seconds: 4,
  track: "overlay",
  defaults: () => ({ kind: "title", text: "Title", subtitle: "", align: "center", style: {} }),
  name: (g) => g.text?.split("\n")[0]?.slice(0, 40) || "Title",
  render: renderTitle,
  swatch: () => "#3a3f4b",
});

registerGenerator<SolidGenerator>({
  kind: "solid",
  label: "Solid color",
  hint: "A full-frame color",
  seconds: 3,
  track: "video",
  defaults: () => ({ kind: "solid", color: "#14161b" }),
  name: (g) => `Solid ${g.color}`,
  render(el, g) {
    el.replaceChildren();
    el.style.background = g.color || "#000";
  },
  swatch: (g) => g.color || "#000",
});

/** extra presets shown in the bin (each makes a title with these fields) */
export const TITLE_PRESETS: { id: string; label: string; generator: TitleGenerator }[] = [
  { id: "title", label: "Title", generator: { kind: "title", text: "Title", subtitle: "", align: "center", style: { size: 72 } } },
  { id: "lower_third", label: "Lower third", generator: { kind: "title", text: "Name Surname", subtitle: "Role", align: "lower_third", style: {} } },
  { id: "top", label: "Caption", generator: { kind: "title", text: "Caption", align: "top", style: { size: 48 } } },
];
