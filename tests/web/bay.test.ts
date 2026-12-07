/**
 * The editing bay's non-visual core: the registries (commands, shortcuts, key handling) and the
 * controller driving a MockCutSession (undo/redo, autosave debounce + summaries, read-only,
 * remote changes, rebase). The DOM parts are checked in the dev harness (bay/DevHarness.svelte).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBuiltins } from "../../web/cut/bay/builtins";
import { BayController } from "../../web/cut/bay/controller.svelte";
import { command, eventKeys, keyLabel, matchShortcut, normalizeKeys, registerCommand, registerShortcut, shortcutFor } from "../../web/cut/bay/registry.svelte";
import { deltaLabel } from "../../web/cut/bay/tools";
import { MockCutSession, fixtureDoc } from "../../web/cut/lib/mock";
import { applyEdit, moveClips, normalizeDoc, setScene, validateDoc, type CutDoc } from "../../shared/model";

const key = (k: string, code: string, mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {}) =>
  ({ key: k, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, ...mods }) as KeyboardEvent;

beforeAll(() => registerBuiltins());

describe("registry: keys", () => {
  it("normalizes shortcut strings (mod/alt/shift order, aliases)", () => {
    expect(normalizeKeys("Shift+Cmd+Z")).toBe("mod+shift+z");
    expect(normalizeKeys("ctrl+option+left")).toBe("mod+alt+left");
    expect(normalizeKeys("mod++")).toBe("mod++");
  });
  it("reads events by code so layouts and Shift don't change the key", () => {
    expect(eventKeys(key("Z", "KeyZ", { ctrlKey: true, shiftKey: true }))).toBe("mod+shift+z");
    expect(eventKeys(key("?", "Slash", { shiftKey: true }))).toBe("shift+/");
    expect(eventKeys(key(" ", "Space"))).toBe("space");
    expect(eventKeys(key("ArrowLeft", "ArrowLeft", { altKey: true }))).toBe("alt+left");
  });
  it("labels keys for people", () => {
    expect(keyLabel("mod+b")).toMatch(/^(⌘B|Ctrl\+B)$/);
    expect(keyLabel("shift+left")).toMatch(/^(⇧←|Shift\+←)$/);
  });
  it("later registrations win, and disposing restores the earlier binding", () => {
    const ctl = new BayController(new MockCutSession({ latency: 1 }));
    const offC = registerCommand({ id: "test.x", title: "Test X", group: "Test", readonly: true, run: () => {} });
    const blade = matchShortcut(ctl, key("b", "KeyB"));
    expect(blade).toMatchObject({ command: "tool.use", args: "blade" });
    const offS = registerShortcut({ keys: "b", command: "test.x" });
    expect(matchShortcut(ctl, key("b", "KeyB"))?.command).toBe("test.x");
    expect(shortcutFor("test.x")).toBe("B");
    offS();
    offC();
    expect(matchShortcut(ctl, key("b", "KeyB"))).toBe(blade);
    expect(command("test.x")).toBeUndefined();
    ctl.destroy();
  });
  it("leaves the app's own shortcuts alone (⌘1-4, ⌘J, ⌘,)", () => {
    const ctl = new BayController(new MockCutSession({ latency: 1 }));
    for (const [k, code] of [["1", "Digit1"], ["4", "Digit4"], ["j", "KeyJ"], [",", "Comma"]]) expect(matchShortcut(ctl, key(k, code, { ctrlKey: true }))).toBeNull();
    ctl.destroy();
  });
  it("drag readouts are short", () => {
    expect(deltaLabel(12, 30)).toBe("+12f");
    expect(deltaLabel(-119, 30)).toBe("−3s 29f");
    expect(deltaLabel(30 * 64, 30)).toBe("+1m 04s");
  });
});

describe("BayController + MockCutSession", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("commits edits as undo steps and autosaves once, 800 ms after the last edit, with a summary", async () => {
    const s = new MockCutSession({ latency: 10 });
    const ctl = new BayController(s);
    const start = ctl.doc.clips.find((c) => c.id === "c_plan00001")!.start;
    expect(ctl.commit(moveClips(ctl.doc, ["c_plan00001"], 15))).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(ctl.commit(moveClips(ctl.doc, ["c_plan00001"], 15))).toBe(true);
    expect(ctl.dirty).toBe(true);
    await vi.advanceTimersByTimeAsync(700);
    expect(s.saves).toEqual([]); // still within the debounce of the second edit
    await vi.advanceTimersByTimeAsync(200);
    expect(ctl.dirty).toBe(false);
    expect(s.saves).toHaveLength(1);
    expect(s.saves[0].summary).toMatch(/moved/);
    expect(normalizeDoc(s.doc!).clips.find((c) => c.id === "c_plan00001")!.start).toBe(start + 30);

    expect(ctl.undoLabel).toBeTruthy();
    ctl.undo();
    expect(ctl.doc.clips.find((c) => c.id === "c_plan00001")!.start).toBe(start + 15);
    expect(ctl.toasts.at(-1)?.text).toMatch(/^Undid: /);
    ctl.redo();
    ctl.undo();
    expect(ctl.toasts.filter((t) => t.key === "history")).toHaveLength(1); // one keyed toast, replaced
    const handed = ctl.flush(); // ⌘S hands it over at once
    await vi.advanceTimersByTimeAsync(50);
    await handed;
    expect(s.saves).toHaveLength(2);
    expect(validateDoc(normalizeDoc(s.doc!)).errors).toEqual([]);
    ctl.destroy();
  });

  it("keeps a doc editable that breaks Studio's own three-at-once rule (the cloud allows it), as long as an edit adds no problem", () => {
    const base = normalizeDoc(fixtureDoc());
    const v1 = base.tracks.find((t) => t.kind === "video")!.id;
    const media = base.clips.find((c) => c.media)!.media;
    const mk = (id: string, start: number, out: number, tr?: number) => ({ id, track: v1, media, start, in: 0, out, ...(tr ? { transition_in: { kind: "crossfade", frames: tr } } : {}) });
    // A [0,100), B [80,150) crossfading in, C [90,200) crossfading in over B while A still plays
    const clips = [...base.clips.filter((c) => c.track !== v1), mk("c_aaaaaaaa", 0, 100), mk("c_bbbbbbbb", 80, 70, 20), mk("c_cccccccc", 90, 110, 60)];
    const doc = { ...base, clips } as unknown as CutDoc;
    expect(validateDoc(doc).ok).toBe(false);
    const ctl = new BayController(new MockCutSession({ latency: 1, doc: doc as never }));
    const sid = ctl.doc.scenes[0]?.id;
    expect(sid).toBeTruthy();
    expect(ctl.commit(setScene(ctl.doc, sid!, { name: "Renamed" }))).toBe(true);
    expect(ctl.doc.scenes[0].name).toBe("Renamed");
    ctl.destroy();
  });

  it("runs commands through the registry; edits are refused when the cut is view-only", () => {
    const ro = new BayController(new MockCutSession({ canEdit: false }));
    const before = ro.doc;
    ro.seek(400);
    ro.run("clip.splitAll");
    expect(ro.doc).toBe(before);
    expect(ro.toasts.at(-1)?.text).toBe("This cut is view-only.");
    ro.run("view.help"); // view commands still work
    expect(ro.helpOpen).toBe(true);
    ro.destroy();

    const ctl = new BayController(new MockCutSession({ latency: 1 }));
    const n = ctl.doc.clips.length;
    ctl.seek(400);
    ctl.run("clip.splitAll");
    expect(ctl.doc.clips.length).toBeGreaterThan(n);
    expect(ctl.undoLabel).toMatch(/^Split/);
    ctl.destroy();
  });

  it("adopts a collaborator's change, toasts what they did and flashes the clips", () => {
    const s = new MockCutSession({ latency: 1 });
    const ctl = new BayController(s);
    s.simulateRemote((d) => applyEdit(d as unknown as CutDoc, moveClips(d as unknown as CutDoc, ["c_plan00001", "c_phone0001"], 6)!) as never, "maya.ortiz@exowatt.com", null);
    ctl.onRemote();
    expect(ctl.doc.clips.find((c) => c.id === "c_plan00001")!.start).toBe(normalizeDoc(s.doc!).clips.find((c) => c.id === "c_plan00001")!.start);
    const t = ctl.toasts.at(-1)!;
    expect(t.tone).toBe("remote");
    expect(t.text).toBe("Maya moved 2 clips");
    expect(t.action?.label).toBe("Show");
    expect([...ctl.flash].sort()).toEqual(["c_phone0001", "c_plan00001"]);
    ctl.onRemote(); // same signal: nothing new
    expect(ctl.toasts.filter((x) => x.tone === "remote")).toHaveLength(1);
    ctl.destroy();
  });

  it("a write by a person's agent (its key's tag) while that agent is here is the agent's, mine included", () => {
    const s = new MockCutSession({ latency: 1 });
    const ctl = new BayController(s);
    const mine = { email: "felipe@exowatt.com#agent:k1", name: "Felipe's agent · phi on my laptop", picture: null, frame: 120, selection: [], at: Date.now() - 5000, color: "#8C93F8", kind: "agent" as const, tag: "FA agent" };
    // my other agent (another key) read the cut more recently: the write is still k1's
    const other = { ...mine, email: "felipe@exowatt.com#agent:k2", name: "Felipe's agent · Claude Code", color: "#EC8DCF", at: Date.now() };
    s.presence = [mine, other];
    const remote = (name: string, summary: string, agentKey: string | null) => {
      s.simulateRemote((d) => applyEdit(d as unknown as CutDoc, setScene(d as unknown as CutDoc, "s_arrival01", { name })!) as never, "felipe@exowatt.com", summary);
      s.remoteChanges = { ...s.remoteChanges, agentKey };
      ctl.onRemote();
    };
    remote("Landing", "renamed a scene (via MCP)", "k1");
    expect(ctl.toasts.at(-1)!).toMatchObject({ tone: "remote", text: "Felipe's agent renamed a scene", whoLabel: "Felipe's agent", color: "#8C93F8", agent: true });
    // my own write in another tab (no key tag): no toast for me (as before)
    const before = ctl.toasts.length;
    remote("Arrival", "renamed a scene", null);
    expect(ctl.toasts.length).toBe(before);
    ctl.destroy();
  });

  it("prefers the session's summary, and merges edits it hasn't handed over yet", () => {
    const s = new MockCutSession({ latency: 1 });
    const ctl = new BayController(s);
    expect(ctl.commit(moveClips(ctl.doc, ["c_plan00001"], 30))).toBe(true); // pending (debounced)
    s.simulateRemote((d) => applyEdit(d as unknown as CutDoc, setScene(d as unknown as CutDoc, "s_arrival01", { name: "Landing" })!) as never, "tom.chen@exowatt.com", "renamed a scene");
    ctl.onRemote();
    expect(ctl.doc.scenes.find((x) => x.id === "s_arrival01")!.name).toBe("Landing");
    expect(ctl.doc.clips.find((c) => c.id === "c_plan00001")!.start).toBe(630);
    expect(ctl.dirty).toBe(true); // ours still goes out
    expect(ctl.toasts.at(-1)?.text).toMatch(/ renamed a scene$/);
    ctl.destroy();
  });

  it("rebase (the session's 409 hook) is a valid three-way merge", () => {
    const ctl = new BayController(new MockCutSession({ latency: 1 }));
    const base = ctl.doc;
    const local = applyEdit(base, moveClips(base, ["c_plan00001"], 30)!);
    const remote = applyEdit(base, setScene(base, "s_arrival01", { name: "Landing" })!);
    const merged = normalizeDoc(ctl.rebase({ base: base as never, local: local as never, remote: remote as never }));
    expect(validateDoc(merged).errors).toEqual([]);
    expect(merged.scenes[0].name).toBe("Landing");
    expect(merged.clips.find((c) => c.id === "c_plan00001")!.start).toBe(630);
    ctl.destroy();
  });
});
