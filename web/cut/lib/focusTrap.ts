/**
 * `use:trapFocus` for dialogs, sheets and popovers: Tab and Shift+Tab cycle through the node's
 * focusable elements (never out of it), Escape calls `onEscape`, and when the node goes away focus
 * returns to whatever had it when the node appeared (the button that opened it).
 *
 * ```svelte
 * <div role="dialog" tabindex="-1" use:trapFocus={{ onEscape: close }}>…</div>
 * ```
 */
export interface TrapOptions {
  /** Escape pressed inside (and not already handled): close the dialog */
  onEscape?: () => void;
  /** what to focus first: an element, a selector inside the node, or (default) the first focusable */
  initial?: HTMLElement | string | null;
  /** give focus back to the opener on destroy (default true) */
  restore?: boolean;
  /** pull focus that lands outside back in (default true; false for non-modal popovers) */
  contain?: boolean;
}

export const FOCUSABLE = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "audio[controls]",
  "video[controls]",
  "[contenteditable]:not([contenteditable=false])",
  "[tabindex]",
].join(",");

interface FocusCandidate {
  tabIndex: number;
  hidden?: boolean;
  getAttribute?(name: string): string | null;
  getClientRects?(): { length: number };
}

/** an element Tab can reach (not tabindex=-1, not hidden, laid out) */
export function tabbable(el: FocusCandidate): boolean {
  if (el.tabIndex < 0 || el.hidden) return false;
  if (el.getAttribute?.("aria-hidden") === "true") return false;
  if (el.getClientRects && el.getClientRects().length === 0) return false;
  return true;
}

/**
 * Where Tab (or Shift+Tab) goes from `active` among `items`, wrapping around: -1 when there is
 * nothing to go to (focus stays put). `active` outside the list goes to the first (last) item.
 */
export function cycleIndex(count: number, active: number, backwards: boolean): number {
  if (count <= 0) return -1;
  if (active < 0 || active >= count) return backwards ? count - 1 : 0;
  return backwards ? (active - 1 + count) % count : (active + 1) % count;
}

export function trapFocus(node: HTMLElement, opts: TrapOptions = {}) {
  let o = opts;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const items = () => [...node.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(tabbable);

  const start = () => {
    if (node.contains(document.activeElement)) return;
    const want = typeof o.initial === "string" ? node.querySelector<HTMLElement>(o.initial) : o.initial;
    const el = want ?? items()[0] ?? node;
    if (el === node && node.tabIndex < 0 && !node.hasAttribute("tabindex")) node.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
  };
  queueMicrotask(start);

  const key = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (e.key === "Escape" && o.onEscape) {
      e.preventDefault();
      e.stopPropagation();
      o.onEscape();
      return;
    }
    if (e.key !== "Tab" || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const list = items();
    const i = cycleIndex(list.length, list.indexOf(document.activeElement as HTMLElement), e.shiftKey);
    (i < 0 ? node : list[i]).focus();
  };
  // focus that lands outside (a click on the scrim, a programmatic focus) comes back in
  const focusin = (e: FocusEvent) => {
    const t = e.target as Node | null;
    if (o.contain !== false && t && !node.contains(t) && node.isConnected) start();
  };
  node.addEventListener("keydown", key, true);
  document.addEventListener("focusin", focusin);
  return {
    update(next: TrapOptions = {}) {
      o = next;
    },
    destroy() {
      node.removeEventListener("keydown", key, true);
      document.removeEventListener("focusin", focusin);
      if (o.restore === false || !opener?.isConnected) return;
      const a = document.activeElement;
      // only when focus would otherwise be lost (inside the closing node, or on the body)
      if (!a || a === document.body || node.contains(a)) opener.focus({ preventScroll: true });
    },
  };
}
