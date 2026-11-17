/** App-wide shortcuts. Matched on the character, case-insensitively: Caps Lock must not disable them. */
export type Shortcut = 1 | 2 | 3 | 4 | "drawer" | "settings" | "save";

export function shortcut(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">): Shortcut | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return null;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (key >= "1" && key <= "4") return Number(key) as 1 | 2 | 3 | 4;
  if (key === "j") return "drawer";
  if (key === ",") return "settings";
  if (key === "s") return "save";
  return null;
}

/** Inside an Orb Cut workspace ⌘1/⌘2/⌘3 pick its tabs (Edit, Present, Live) instead of the orb steps; ⌘4 does nothing there. */
export const CUT_TABS = ["edit", "present", "live"] as const;
export type CutTabKey = (typeof CUT_TABS)[number];

export function cutTabFor(s: Shortcut | null): CutTabKey | null {
  return typeof s === "number" && s >= 1 && s <= 3 ? CUT_TABS[s - 1] : null;
}

/** Whether a key event belongs to a text field (live keys like Space and arrows must not steal it). */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as (HTMLElement & { isContentEditable?: boolean }) | null;
  if (!el || typeof el !== "object" || !("tagName" in el)) return false;
  const tag = String(el.tagName).toLowerCase();
  if (tag === "textarea" || tag === "select" || el.isContentEditable) return true;
  if (tag !== "input") return false;
  const type = String((el as HTMLInputElement).type || "text").toLowerCase();
  return !["checkbox", "radio", "button", "range", "submit", "reset", "color"].includes(type);
}

/** Whether a key moves the focused native slider (`<input type="range">`): the editor's arrow keys must leave it alone. */
export function isSliderKey(target: EventTarget | null, key: string): boolean {
  const el = target as HTMLInputElement | null;
  if (!el || typeof el !== "object" || !("tagName" in el)) return false;
  if (String(el.tagName).toLowerCase() !== "input" || String(el.type).toLowerCase() !== "range") return false;
  return ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(key);
}

/**
 * ⌘⇧A (Ctrl+Shift+A elsewhere) inside a cut: open or close the readiness popover ("Activity",
 * A3 §3.6). Matched on the character so Caps Lock doesn't matter. Kept apart from `shortcut()` so
 * App's ⌘1–4 handling never sees it.
 */
export function activityKey(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">): boolean {
  return (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "a";
}

/** The window event that toggles the readiness popover (the Edit bay's palette command fires it). */
export const ACTIVITY_EVENT = "orb:cut-activity";

/** Live-play keys (no ⌘): Space play/pause, ←/→ scene, ⇧←/⇧→ chapter, B blackout, H hold/continue at a chapter end. */
export type LiveKey = "toggle" | "prev_scene" | "next_scene" | "prev_chapter" | "next_chapter" | "blackout" | "end_toggle";

export function liveKey(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">): LiveKey | null {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  if (e.key === " " || e.key === "Spacebar") return e.shiftKey ? null : "toggle";
  if (e.key === "ArrowLeft") return e.shiftKey ? "prev_chapter" : "prev_scene";
  if (e.key === "ArrowRight") return e.shiftKey ? "next_chapter" : "next_scene";
  if (!e.shiftKey && (e.key === "b" || e.key === "B")) return "blackout";
  // H: at a chapter end, Hold ⇄ Continue (the stage's end_action; LiveView sends set_end_action)
  if (!e.shiftKey && (e.key === "h" || e.key === "H")) return "end_toggle";
  return null;
}

/** The live command for `end_toggle`: Hold (end_action "pause") ⇄ Continue ("next_chapter"). */
export function endToggleCommand(current: "pause" | "next_chapter" | null | undefined): { op: "set_end_action"; end_action: "pause" | "next_chapter" } {
  return { op: "set_end_action", end_action: (current ?? "pause") === "pause" ? "next_chapter" : "pause" };
}
