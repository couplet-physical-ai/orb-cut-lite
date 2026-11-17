import { describe, expect, it } from "vitest";
import { shortcut } from "../../web/cut/lib/shortcuts";

const k = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = { metaKey: true }) =>
  shortcut({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods });

describe("app shortcuts", () => {
  it("maps Cmd-1..4, Cmd-J, Cmd-comma and Cmd-S", () => {
    expect([k("1"), k("2"), k("3"), k("4")]).toEqual([1, 2, 3, 4]);
    expect(k("j")).toBe("drawer");
    expect(k(",")).toBe("settings");
    expect(k("s")).toBe("save");
    expect(k("j", { ctrlKey: true })).toBe("drawer");
  });
  it("still works with Caps Lock on (the key arrives upper-case without Shift)", () => {
    // Repro: with Caps Lock, Cmd-J reported e.key "J" and the log never opened.
    expect(k("J")).toBe("drawer");
    expect(k("S")).toBe("save");
  });
  it("leaves unmodified, shifted and Option chords alone", () => {
    expect(k("j", {})).toBeNull();
    expect(k("5")).toBeNull();
    expect(k("J", { metaKey: true, shiftKey: true })).toBeNull();
    expect(k("1", { metaKey: true, altKey: true })).toBeNull();
    expect(k("ArrowLeft")).toBeNull();
  });
});
