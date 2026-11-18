/**
 * Generator registry: clips with `media: null` draw a generator (`clip.generator.kind`). Built in:
 * `title` and `solid` (the contract's kinds). A feature adds a kind with `registerGenerator`; the
 * bay then offers it in the media bin's Generators section and the inspector. Neither renderer
 * draws a kind outside `RENDERED_GENERATORS` (model/resolve.ts) and orb/cut/render.py: such clips
 * are saved as they are but show nothing, in the preview and in `orb cut render` alike.
 *
 * Rendering is DOM inside the preview stage, laid out in doc pixels (the stage is doc.width x
 * doc.height, scaled to fit). Titles are laid out by shared/model/transform.ts `titleLayout`, the
 * export renderer's own layout (renderer/cutrender/titles.py), so both put every line in the same place.
 */
import { titleLayout } from "../../../../shared/model/transform";
import type { ClipTransform, Generator, SolidGenerator, TitleGenerator } from "../../../../shared/model/types";

export interface GeneratorContext {
  width: number;
  height: number;
  /**
   * the clip's transform (cut-lite), null/absent: none. A generator that places itself (titles) draws
   * it; for the others the engine scales and moves the layer element (`placesItself`).
   */
  transform?: ClipTransform | null;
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
  /** cut-lite: render() places the layer by ctx.transform itself (the engine leaves the element full frame) */
  placesItself?: boolean;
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
/** the title's text shadow when it has no box: 0 0.04em 0.25em rgba(0,0,0,.55) (titles.py SHADOW_ALPHA, blur sigma 0.125em) */
const SHADOW_ALPHA = 0.55;

/**
 * Title layout: exactly the export's (renderer/cutrender/titles.py `layout`, the same function in
 * shared/model/transform.ts `titleLayout`): the same wrap (by the bundled fonts' metrics), line
 * heights (1.18 x size, subtitle 0.65 x size), gap (0.22 x size), padding (0.5 x size across,
 * 0.32 x size down), box radius (0.16 x size) and placement (centre; top at 8 %; lower third's
 * bottom-left at 6 % / 86 %), or the block centred at the clip's transform and scaled by it.
 * - size = (style.size ?? 64) * height / 1080 px (at least 8); subtitle half of it.
 * - color = style.color ?? #ffffff (subtitle at 85 %); a box when style.bg says so, and by default
 *   rgba(0,0,0,.5) for a lower third; centre/top titles without a box get a soft shadow.
 * - font: Inter at the static faces' design (renderer/fonts: Inter Display SemiBold 600 for the title,
 *   Medium 500 for the subtitle): weight 600/500, optical size 32 at every size, no letter spacing.
 * Each line is its own absolutely placed box (the browser never wraps: the layout's lines are the
 * export's lines); text sits on the line's centre, as Pillow's "lm" anchor puts it.
 */
function renderTitle(el: HTMLElement, g: TitleGenerator, ctx: GeneratorContext) {
  el.replaceChildren();
  const lay = titleLayout(g, ctx.width, ctx.height, ctx.transform ?? null);
  if (!lay) return;
  const color = (g.style?.color as string) || "#ffffff";
  const ownBg = g.style?.bg as string | undefined;
  const bg = ownBg || (lay.align === "lower_third" ? "rgba(0,0,0,0.5)" : "");
  const block = document.createElement("div");
  const s = block.style;
  s.position = "absolute";
  s.left = `${lay.box.x}px`;
  s.top = `${lay.box.y}px`;
  s.width = `${lay.box.w}px`;
  s.height = `${lay.box.h}px`;
  s.color = color;
  // cut-lite: Inter (self-hosted, web/app.css), the face exports draw with (renderer/fonts)
  s.fontFamily = '"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", system-ui, sans-serif';
  s.fontVariationSettings = '"opsz" 32';
  s.fontKerning = "normal";
  s.letterSpacing = "0";
  s.whiteSpace = "pre";
  if (bg) {
    s.background = bg;
    s.borderRadius = `${lay.radius}px`;
  }
  const shadow = !bg && lay.align !== "lower_third";
  for (const l of lay.lines) {
    const line = document.createElement("div");
    const ls = line.style;
    ls.position = "absolute";
    ls.top = `${l.top - lay.box.y}px`;
    ls.height = `${l.height}px`;
    ls.lineHeight = `${l.height}px`;
    ls.fontSize = `${l.fontSize}px`;
    ls.fontWeight = l.role === "title" ? "600" : "500";
    if (l.centred) {
      ls.left = "0";
      ls.width = "100%";
      ls.textAlign = "center";
    } else {
      ls.left = `${l.x - lay.box.x}px`;
      ls.textAlign = "left";
    }
    if (l.role === "subtitle") ls.opacity = "0.85";
    if (shadow) ls.textShadow = `0 ${0.04 * lay.size}px ${0.25 * lay.size}px rgba(0,0,0,${SHADOW_ALPHA})`;
    line.dataset.role = l.role;
    line.textContent = l.text;
    block.append(line);
  }
  el.append(block);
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
  placesItself: true,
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
