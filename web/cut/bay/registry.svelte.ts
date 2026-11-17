/**
 * The bay's extension points. Everything built in (tools, commands, shortcuts, inspector
 * sections) registers through these same functions (builtins.ts), so a feature adds itself the
 * same way: import the registry and call `register*` at module load (or at runtime: the bay
 * re-reads the registries reactively). Every `register*` returns an unregister function.
 *
 * See src/lib/cut/README.md for a walkthrough.
 */
import type { Component } from "svelte";
import type { Clip, Track } from "../../../shared/model/types";
import type { BayController } from "./controller.svelte";

let rev = $state(0);
/** reactive: bumps whenever a registry changes */
export function registryRev(): number {
  return rev;
}
const bump = () => rev++;

// ---------------------------------------------------------------- commands

export interface CommandDef {
  id: string;
  title: string;
  /** palette section: "Edit", "Clip", "Playback", "Marks", "Story", "View", "Track", … */
  group?: string;
  keywords?: string;
  run(ctl: BayController, args?: unknown): unknown;
  /** false greys it out in the palette and makes its shortcut do nothing */
  enabled?(ctl: BayController): boolean;
  /** for toggles: shown as a check in the palette */
  checked?(ctl: BayController): boolean;
  /** hide from the palette (shortcut-only helpers) */
  hidden?: boolean;
  /** works on a read-only cut (playback, navigation, view) */
  readonly?: boolean;
}

const commands = new Map<string, CommandDef>();

export function registerCommand(def: CommandDef): () => void {
  commands.set(def.id, def);
  bump();
  return () => {
    if (commands.get(def.id) === def) commands.delete(def.id), bump();
  };
}

export function command(id: string): CommandDef | undefined {
  return commands.get(id);
}

export function allCommands(): CommandDef[] {
  void rev;
  return [...commands.values()];
}

// ---------------------------------------------------------------- shortcuts

export interface ShortcutDef {
  /** "mod+shift+z", "space", "alt+left", "shift+delete", "," … (mod = ⌘ on macOS, Ctrl elsewhere) */
  keys: string | string[];
  command: string;
  args?: unknown;
  /** only when this holds (e.g. something is selected) */
  when?(ctl: BayController): boolean;
  /** fire on auto-repeat too (arrows, nudge) */
  repeat?: boolean;
}

const shortcuts: ShortcutDef[] = [];

export function registerShortcut(def: ShortcutDef): () => void {
  shortcuts.unshift(def); // later registrations win
  bump();
  return () => {
    const i = shortcuts.indexOf(def);
    if (i >= 0) shortcuts.splice(i, 1), bump();
  };
}

export function allShortcuts(): ShortcutDef[] {
  void rev;
  return shortcuts;
}

const CODE_KEYS: Record<string, string> = {
  Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Equal: "=", Minus: "-", BracketLeft: "[", BracketRight: "]", Semicolon: ";", Quote: "'", Backquote: "`",
  NumpadAdd: "=", NumpadSubtract: "-",
};
const KEY_NAMES: Record<string, string> = { " ": "space", arrowleft: "left", arrowright: "right", arrowup: "up", arrowdown: "down", escape: "esc", del: "delete" };

/** normalize a key event to "mod+alt+shift+key" (letters by character, punctuation by position) */
export function eventKeys(e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): string {
  let k = e.key.length === 1 && /[a-z]/i.test(e.key) ? e.key.toLowerCase() : CODE_KEYS[e.code] ?? (/^Digit\d$/.test(e.code) ? e.code.slice(5) : /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : e.key.toLowerCase());
  k = KEY_NAMES[k] ?? k;
  const mods = [e.metaKey || e.ctrlKey ? "mod" : "", e.altKey ? "alt" : "", e.shiftKey ? "shift" : ""].filter(Boolean);
  return [...mods, k].join("+");
}

/** canonical form of a shortcut string (modifier order mod, alt, shift) */
export function normalizeKeys(s: string): string {
  const parts = s.toLowerCase().split("+").map((p) => p.trim());
  let key = parts.pop()!;
  if (key === "") {
    key = "+"; // "mod++"
    parts.pop();
  }
  const mods = new Set(parts.map((p) => (p === "cmd" || p === "ctrl" || p === "meta" ? "mod" : p === "option" || p === "opt" ? "alt" : p)));
  return [mods.has("mod") ? "mod" : "", mods.has("alt") ? "alt" : "", mods.has("shift") ? "shift" : "", KEY_NAMES[key] ?? key].filter(Boolean).join("+");
}

export function matchShortcut(ctl: BayController, e: KeyboardEvent): ShortcutDef | null {
  const k = eventKeys(e);
  for (const s of shortcuts) {
    const list = Array.isArray(s.keys) ? s.keys : [s.keys];
    if (!list.some((x) => normalizeKeys(x) === k)) continue;
    if (e.repeat && !s.repeat) return s; // swallow, don't fire
    if (s.when && !s.when(ctl)) continue;
    return s;
  }
  return null;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const GLYPH: Record<string, string> = { mod: isMac ? "⌘" : "Ctrl+", alt: isMac ? "⌥" : "Alt+", shift: isMac ? "⇧" : "Shift+", left: "←", right: "→", up: "↑", down: "↓", space: "Space", esc: "Esc", backspace: "⌫", delete: "⌦", enter: "↩", home: "Home", end: "End" };

/** a lone modifier for prose: "⌘" / "Ctrl" */
export function modLabel(m: "mod" | "alt" | "shift"): string {
  return GLYPH[m].replace(/\+$/, "");
}

/** "mod+shift+z" → "⇧⌘Z" (macOS order) */
export function keyLabel(keys: string): string {
  const parts = normalizeKeys(keys).split("+");
  const key = parts.pop()!;
  const order = isMac ? ["alt", "shift", "mod"] : ["mod", "alt", "shift"];
  const mods = order.filter((m) => parts.includes(m)).map((m) => GLYPH[m]).join("");
  return mods + (GLYPH[key] ?? (key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1)));
}

/** the label ("⇧⌘Z") of the shortcut bound to a command, for menus, tooltips and the palette */
export function shortcutFor(commandId: string, args?: unknown): string | null {
  void rev;
  // front first: the binding that wins when keys collide
  const s = shortcuts.find((x) => x.command === commandId && (args === undefined || JSON.stringify(x.args) === JSON.stringify(args)));
  if (!s) return null;
  return keyLabel(Array.isArray(s.keys) ? s.keys[0] : s.keys);
}

// ---------------------------------------------------------------- tools

/** what is under the pointer in the timeline */
export interface TimelineHit {
  /** timeline frame under the pointer (rounded) and its exact value */
  frame: number;
  exact: number;
  /** frame snapped to nearby targets when snapping is on */
  snapped: number;
  area: "ruler" | "chapters" | "scenes" | "track" | "empty";
  track: Track | null;
  clip: Clip | null;
  /** pointer within the trim zone of a clip edge */
  edge: "start" | "end" | null;
  /** the scene/chapter/marker under the pointer (lanes) */
  sceneId: string | null;
  chapterId: string | null;
  markerId: string | null;
  /** scene edge under the pointer */
  sceneEdge: "start" | "end" | null;
  x: number;
  y: number;
}

/** an in-progress pointer gesture; the timeline routes pointer events to it until up/cancel */
export interface DragSession {
  move(hit: TimelineHit, e: PointerEvent): void;
  up(hit: TimelineHit, e: PointerEvent): void;
  cancel(): void;
  /** cursor while dragging */
  cursor?: string;
}

export interface ToolDef {
  id: string;
  label: string;
  /** single-key shortcut that selects the tool */
  key?: string;
  /** SVG path data (24x24 viewBox, stroked) or the name of a built-in bay icon */
  icon: string;
  hint?: string;
  /** cursor over clips/lanes for this tool */
  cursor?(hit: TimelineHit, ctl: BayController): string | null;
  /** pointer down in the timeline: return a drag session, or null to do nothing */
  down?(ctl: BayController, hit: TimelineHit, e: PointerEvent): DragSession | null;
  /** a guide line to draw at this frame while hovering (blade) */
  guide?(ctl: BayController, hit: TimelineHit, e: PointerEvent | null): number | null;
  /** usable on a read-only cut */
  readonly?: boolean;
}

const tools = new Map<string, ToolDef>();

export function registerTool(def: ToolDef): () => void {
  tools.set(def.id, def);
  bump();
  return () => {
    if (tools.get(def.id) === def) tools.delete(def.id), bump();
  };
}

export function tool(id: string): ToolDef | undefined {
  return tools.get(id);
}

export function allTools(): ToolDef[] {
  void rev;
  return [...tools.values()];
}

// ---------------------------------------------------------------- inspectors

export interface InspectorDef {
  id: string;
  title: string | ((ctl: BayController) => string);
  /** lower first */
  order?: number;
  /** show this section for the current selection */
  applies(ctl: BayController): boolean;
  component: Component<{ ctl: BayController }>;
}

const inspectors = new Map<string, InspectorDef>();

export function registerInspector(def: InspectorDef): () => void {
  inspectors.set(def.id, def);
  bump();
  return () => {
    if (inspectors.get(def.id) === def) inspectors.delete(def.id), bump();
  };
}

export function allInspectors(): InspectorDef[] {
  void rev;
  return [...inspectors.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}
