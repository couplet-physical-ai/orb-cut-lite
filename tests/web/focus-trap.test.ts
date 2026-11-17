import { describe, expect, it } from "vitest";
import { cycleIndex, tabbable } from "../../web/cut/lib/focusTrap";

describe("focus trap (cut dialogs and sheets)", () => {
  it("Tab cycles forward and wraps from the last to the first", () => {
    expect(cycleIndex(3, 0, false)).toBe(1);
    expect(cycleIndex(3, 2, false)).toBe(0);
  });
  it("Shift+Tab cycles backward and wraps from the first to the last", () => {
    expect(cycleIndex(3, 1, true)).toBe(0);
    expect(cycleIndex(3, 0, true)).toBe(2);
  });
  it("focus outside the list enters at the first (Shift+Tab: last) element", () => {
    expect(cycleIndex(3, -1, false)).toBe(0);
    expect(cycleIndex(3, -1, true)).toBe(2);
  });
  it("one element keeps focus; none leaves it on the dialog", () => {
    expect(cycleIndex(1, 0, false)).toBe(0);
    expect(cycleIndex(1, 0, true)).toBe(0);
    expect(cycleIndex(0, -1, false)).toBe(-1);
  });
  it("skips tabindex=-1, hidden, aria-hidden and unrendered elements", () => {
    const el = (p: { tabIndex?: number; hidden?: boolean; aria?: string; rects?: number }) => ({
      tabIndex: p.tabIndex ?? 0,
      hidden: p.hidden ?? false,
      getAttribute: (n: string) => (n === "aria-hidden" ? (p.aria ?? null) : null),
      getClientRects: () => ({ length: p.rects ?? 1 }),
    });
    expect(tabbable(el({}))).toBe(true);
    expect(tabbable(el({ tabIndex: -1 }))).toBe(false);
    expect(tabbable(el({ hidden: true }))).toBe(false);
    expect(tabbable(el({ aria: "true" }))).toBe(false);
    expect(tabbable(el({ rects: 0 }))).toBe(false);
  });
});
