import { describe, expect, it } from "vitest";
import { render } from "svelte/server";
import ProgressBar, { defaultValueText, fractionFor, ringGeometry, segmentsFor, toneColor } from "../../web/cut/components/ProgressBar.svelte";
import StatusLine, { actionOf, autoGlyph, baseTone } from "../../web/cut/components/StatusLine.svelte";

describe("ProgressBar helpers", () => {
  it("fractionFor: value wins, else progress, else indeterminate", () => {
    expect(fractionFor(0.4, { done: 1, total: 10 })).toBe(0.4);
    expect(fractionFor(undefined, { done: 1, total: 4 })).toBe(0.25);
    expect(fractionFor(null, { done: 5, total: null })).toBeNull();
    expect(fractionFor(undefined, { done: 5, total: 0 })).toBeNull();
    expect(fractionFor(2, null)).toBe(1);
    expect(fractionFor(-1, null)).toBe(0);
  });
  it("segmentsFor: done / current / future", () => {
    expect(segmentsFor(2, 4, 0.3)).toEqual([
      { state: "done", fill: 1 },
      { state: "current", fill: 0.3 },
      { state: "future", fill: 0 },
      { state: "future", fill: 0 },
    ]);
    expect(segmentsFor(9, 4, null).map((s) => s.state)).toEqual(["done", "done", "done", "current"]);
    expect(segmentsFor(0, 3, 0)[0].state).toBe("current");
  });
  it("tones and value text", () => {
    expect(toneColor("working")).toBe("var(--accent)");
    expect(toneColor("error")).toBe("var(--danger)");
    expect(toneColor("degraded")).toBe("var(--warn)");
    expect(toneColor("ok")).toBe("var(--done)");
    expect(defaultValueText("stepped", 0.3, 2, 4)).toBe("Step 2 of 4 · 30%");
    expect(defaultValueText("linear", null, 1, 4)).toBeUndefined();
    expect(ringGeometry(14).r).toBeGreaterThan(4);
  });
});

describe("ProgressBar render", () => {
  it("linear determinate is a labelled progressbar", () => {
    const { body } = render(ProgressBar, { props: { progress: { done: 30, total: 100, unit: "permille" }, label: "Publishing" } });
    expect(body).toContain('role="progressbar"');
    expect(body).toContain('aria-valuenow="30"');
    expect(body).toContain('aria-label="Publishing"');
    expect(body).toContain("scaleX(0.3)");
  });
  it("indeterminate ring spins (and is hidden when decorative)", () => {
    const { body } = render(ProgressBar, { props: { variant: "ring", decorative: true } });
    expect(body).toContain("spin");
    expect(body).toContain('aria-hidden="true"');
    expect(body).not.toContain("progressbar");
  });
  it("stepped draws N segments with names", () => {
    const { body } = render(ProgressBar, { props: { variant: "stepped", step: 2, steps: 4, value: 0.5, labels: ["Getting media", "Rendering", "Mixing audio", "Uploading"], label: "Publishing" } });
    expect(body.match(/class="seg /g)?.length).toBe(4);
    expect(body).toContain("Rendering");
    expect(body).toContain('aria-valuetext="Step 2 of 4 · 50%"');
  });
});

describe("StatusLine", () => {
  it("maps tones and glyphs", () => {
    expect(baseTone("ready")).toBe("ok");
    expect(baseTone("blocked")).toBe("error");
    expect(baseTone("degraded")).toBe("warn");
    expect(baseTone(undefined)).toBe("off");
    expect(autoGlyph("working")).toBe("ring");
    expect(autoGlyph("error")).toBe("dot");
    expect(actionOf(null)).toBeNull();
  });
  it("renders a readiness item with its action", () => {
    const run = () => {};
    const { body } = render(StatusLine, { props: { item: { id: "media", tone: "error", title: "Media on this computer", status: "1 file didn't download", action: { label: "Retry", run }, blocks: [], degrades: ["edit"] } } });
    expect(body).toContain("Media on this computer");
    expect(body).toContain("1 file didn't download");
    expect(body).toContain(">Retry<");
    expect(body).toContain('data-tone="error"');
  });
  it("a disabled action keeps focus (aria-disabled) and shows its reason inline", () => {
    const { body } = render(StatusLine, { props: { tone: "blocked", text: "Can't go live", action: { label: "Play", run: () => {}, disabled: true, reason: "reconnecting" } } });
    expect(body).toContain('aria-disabled="true"');
    expect(body).not.toMatch(/<button[^>]*\sdisabled/);
    expect(body).toContain("reconnecting");
  });
  it("draws a bar from progress when asked", () => {
    const { body } = render(StatusLine, { props: { tone: "working", text: "Downloading", progress: { done: 1, total: 4, unit: "files" }, bar: true } });
    expect(body).toContain('role="progressbar"');
    expect(body).toContain("scaleX(0.25)");
  });
});

describe("ProgressBar appear delay", () => {
  it("only an indeterminate mark waits before it shows", () => {
    expect(render(ProgressBar, { props: { variant: "ring", value: 0.5 } }).body).not.toMatch(/class="[^"]*\blate\b/);
    expect(render(ProgressBar, { props: { variant: "ring", delay: 0 } }).body).not.toMatch(/class="[^"]*\blate\b/);
    expect(render(ProgressBar, { props: { variant: "ring" } }).body).toMatch(/class="[^"]*\blate\b/);
  });
});
