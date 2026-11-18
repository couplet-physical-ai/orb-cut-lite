// @vitest-environment happy-dom
/**
 * Export font parity: the preview draws titles in the self-hosted Inter (web/app.css) at the weights
 * the renderer ships as static files (renderer/fonts: Inter Display SemiBold 600 for the title, Medium
 * 500 for the subtitle; the preview pins Inter's display optical size, opsz 32, at every size),
 * and both are in the repo, so an exported title looks like the editor's on every OS.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatorDef } from "../../web/cut/lib/preview/generators";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("title font: preview and export agree", () => {
  it("the preview draws titles in Inter first (600 title, 500 subtitle: the static faces), display optical size", () => {
    const el = document.createElement("div");
    generatorDef("title")!.render(el, { kind: "title", text: "Hello", subtitle: "World", align: "lower_third", style: {} }, { width: 1920, height: 1080 });
    const box = el.firstElementChild as HTMLElement;
    expect(box.style.fontFamily.split(",")[0].trim().replace(/"/g, "")).toBe("Inter");
    expect(box.style.fontVariationSettings.replace(/\s+/g, " ")).toMatch(/"opsz" 32/);
    const [title, sub] = [...box.children] as HTMLElement[];
    expect(title.style.fontWeight).toBe("600");
    expect(sub.style.fontWeight).toBe("500");
  });
  it("Inter is self-hosted for the preview and shipped with the renderer", () => {
    expect(readFileSync(join(repo, "web", "app.css"), "utf8")).toMatch(/font-family: "Inter";\s*src: url\("\.\/assets\/fonts\/InterVariable\.woff2"\)/);
    for (const f of ["InterDisplay-SemiBold.ttf", "InterDisplay-Medium.ttf", "Inter-LICENSE.txt"]) expect(existsSync(join(repo, "renderer", "fonts", f))).toBe(true);
  });
});
