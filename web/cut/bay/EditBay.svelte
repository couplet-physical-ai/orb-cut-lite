<script lang="ts">
  /**
   * Orb Cut's editing bay: media bin / story | viewer | inspector over a multi-track timeline.
   * Mount it with any `CutSession` (the workspace store, or `MockCutSession` in the harness):
   *
   *   <EditBay session={store} />
   *
   * State and editing live in `BayController`; tools, commands, shortcuts and inspector sections
   * come from the registries (see src/lib/cut/README.md).
   */
  import { onMount, untrack } from "svelte";
  import type { CutSession } from "../lib/api";
  import { isSliderKey, isTyping, shortcut } from "../lib/shortcuts";
  import BayBar from "./BayBar.svelte";
  import BayIcon from "./BayIcon.svelte";
  import { registerBuiltins } from "./builtins";
  import CommandPalette from "./CommandPalette.svelte";
  import { BayController } from "./controller.svelte";
  import Inspector from "./Inspector.svelte";
  import MediaBin from "./MediaBin.svelte";
  import { matchShortcut } from "./registry.svelte";
  import ShortcutHelp from "./ShortcutHelp.svelte";
  import StoryPanel from "./StoryPanel.svelte";
  import Timeline from "./Timeline.svelte";
  import Toasts from "./Toasts.svelte";
  import Viewer from "./Viewer.svelte";

  // Orb Cut Lite: `chrome={false}` hides the bay's own top bar (the host page draws one with the
  // same actions), `onReady(ctl)` hands the controller to the host page.
  let { session, chrome = true, onReady }: { session: CutSession; chrome?: boolean; onReady?: (ctl: BayController) => void } = $props();

  registerBuiltins();
  const ctl = untrack(() => new BayController(session));
  untrack(() => onReady?.(ctl));
  // the controller is reachable from the console / QA scripts. Orb Cut Lite: in every build, not only dev (QA scripts, the live two-user check, agents driving the page)
  (globalThis as { __orbCutBay?: BayController }).__orbCutBay = ctl;

  let root: HTMLDivElement | undefined = $state();
  let timeline: ReturnType<typeof Timeline> | undefined = $state();

  // ---------------------------------------------------------------- layout (persisted)

  const LAYOUT_KEY = "orb.cut.bay.layout";
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(LAYOUT_KEY) || "{}") as Partial<{ left: number; right: number; tl: number }>;
    } catch {
      return {};
    }
  })();
  let left = $state(saved.left ?? 300);
  let right = $state(saved.right ?? 300);
  /** timeline share of the bay's height */
  let tl = $state(saved.tl ?? 0.46);
  let bayH = $state(800);
  let bayW = $state(1400);
  $effect(() => {
    const v = JSON.stringify({ left, right, tl });
    try {
      localStorage.setItem(LAYOUT_KEY, v);
    } catch {
      /* private mode */
    }
  });
  const leftW = $derived(Math.min(left, Math.max(220, bayW * 0.3)));
  const rightW = $derived(Math.min(right, Math.max(240, bayW * 0.3)));

  function splitter(kind: "left" | "right" | "tl") {
    return (e: PointerEvent) => {
      if (e.button !== 0) return;
      const el = e.currentTarget as HTMLElement;
      el.setPointerCapture(e.pointerId);
      const x0 = e.clientX;
      const y0 = e.clientY;
      const l0 = left;
      const r0 = right;
      const t0 = tl;
      const mv = (ev: PointerEvent) => {
        if (kind === "left") left = Math.max(220, Math.min(520, l0 + ev.clientX - x0));
        else if (kind === "right") right = Math.max(240, Math.min(520, r0 - (ev.clientX - x0)));
        else tl = Math.max(0.22, Math.min(0.75, t0 - (ev.clientY - y0) / Math.max(1, bayH)));
      };
      const fin = () => {
        el.removeEventListener("pointermove", mv);
        el.removeEventListener("pointerup", fin);
        el.removeEventListener("pointercancel", fin);
      };
      el.addEventListener("pointermove", mv);
      el.addEventListener("pointerup", fin);
      el.addEventListener("pointercancel", fin);
    };
  }

  // ---------------------------------------------------------------- session wiring

  onMount(() => {
    session.setRebase?.(ctl.rebase);
    session.setEditorFlush?.(() => ctl.flush());
    const ro = new ResizeObserver(() => {
      if (!root) return;
      bayH = root.clientHeight;
      bayW = root.clientWidth;
    });
    if (root) ro.observe(root);

    // keys: capture on document so we hand our pending edits over before the workspace's ⌘S
    const down = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !root?.isConnected) return;
      if (document.querySelector("dialog[open]")) return;
      const app = shortcut(e);
      if (app === "save") {
        void ctl.flush(); // the workspace's handler then flushes the session
        return;
      }
      if (app) return; // ⌘1-4, ⌘J, ⌘, belong to the app
      if (isTyping(e.target) || isSliderKey(e.target, e.key)) return;
      const t = e.target as Node | null;
      // Orb Cut Lite: the host page's bar (`data-bay-keys`) counts as the bay for shortcuts
      const ours = !t || t === document.body || t === document.documentElement || root.contains(t) || !!(t as Element).closest?.("[data-bay-keys]");
      if (!ours) return;
      if (ctl.paletteOpen) return; // the palette's input handles its own keys
      if (ctl.helpOpen && (e.key === "Escape" || e.key === "?")) {
        e.preventDefault();
        ctl.helpOpen = false;
        return;
      }
      if (e.key === "Escape" && timeline?.cancelDrag()) {
        e.preventDefault();
        return;
      }
      if (e.key.toLowerCase() === "k" && !e.metaKey && !e.ctrlKey && !e.altKey) ctl.setKHeld(true);
      const s = matchShortcut(ctl, e);
      if (!s) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat && !s.repeat) return;
      ctl.run(s.command, s.args);
    };
    const up = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "k") ctl.setKHeld(false);
    };
    const blur = () => ctl.setKHeld(false);
    document.addEventListener("keydown", down, true);
    document.addEventListener("keyup", up, true);
    window.addEventListener("blur", blur);
    return () => {
      ro.disconnect();
      document.removeEventListener("keydown", down, true);
      document.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", blur);
      session.setRebase?.(null);
      session.setEditorFlush?.(null);
      ctl.engine?.pause();
      ctl.destroy();
    };
  });

  // the doc arrives after mount (fresh store), then remote changes keep coming
  $effect(() => {
    void session.doc;
    untrack(() => ctl.adoptInitial());
  });
  $effect(() => {
    void session.remoteChanges?.n;
    untrack(() => ctl.onRemote());
  });

  // tell the others where we are (throttled by the session; we only send on change)
  let lastPresence = "";
  $effect(() => {
    const p = { frame: ctl.frame, selection: ctl.sel.clips };
    const key = `${p.frame}|${p.selection.join()}`;
    if (!session.setPresence || key === lastPresence) return;
    const t = setTimeout(() => {
      lastPresence = key;
      session.setPresence?.(p);
    }, ctl.playing ? 1000 : 250);
    return () => clearTimeout(t);
  });

  function focusBay(e: PointerEvent) {
    const t = e.target as HTMLElement;
    if (t.closest("input, textarea, select, [contenteditable]")) return;
    if (document.activeElement && document.activeElement !== root && !root?.contains(document.activeElement)) root?.focus({ preventScroll: true });
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="bay"
  class:bare={!chrome}
  class:readonly={!ctl.canEdit}
  bind:this={root}
  tabindex="-1"
  onpointerdowncapture={focusBay}
  style:--left="{leftW}px"
  style:--right="{rightW}px"
  style:--tl="{Math.round(tl * 1000) / 10}%"
>
  {#if chrome}<BayBar {ctl} />{/if}
  <div class="top">
    <aside class="left" aria-label="Media and story">
      <div class="tabs seg" role="group" aria-label="Left panel">
        <button aria-pressed={ctl.leftTab === "media"} onclick={() => (ctl.leftTab = "media")}>Media</button>
        <button aria-pressed={ctl.leftTab === "story"} onclick={() => (ctl.leftTab = "story")}>Story</button>
      </div>
      <div class="pane">
        {#if ctl.leftTab === "media"}<MediaBin {ctl} />{:else}<StoryPanel {ctl} />{/if}
      </div>
    </aside>
    <div class="split v" role="separator" aria-orientation="vertical" aria-label="Resize the left panel" onpointerdown={splitter("left")}></div>
    <Viewer {ctl} />
    <div class="split v" role="separator" aria-orientation="vertical" aria-label="Resize the inspector" onpointerdown={splitter("right")}></div>
    <div class="right"><Inspector {ctl} /></div>
  </div>
  <div class="split h" role="separator" aria-orientation="horizontal" aria-label="Resize the timeline" onpointerdown={splitter("tl")}></div>
  <div class="bottom"><Timeline {ctl} bind:this={timeline} /></div>

  {#if ctl.binDrag && !ctl.binDrag.overTimeline}
    <div class="drag-chip" style:left="{ctl.binDrag.x - (root?.getBoundingClientRect().left ?? 0) + 12}px" style:top="{ctl.binDrag.y - (root?.getBoundingClientRect().top ?? 0) + 12}px">
      <BayIcon name={ctl.binDrag.generator ? "type" : "film"} size={13} />{ctl.binDrag.label}
    </div>
  {/if}
  {#if ctl.paletteOpen}<CommandPalette {ctl} />{/if}
  {#if ctl.helpOpen}<ShortcutHelp {ctl} />{/if}
  <Toasts {ctl} />
</div>

<style>
  .bay {
    position: relative;
    height: 100%;
    min-height: 0;
    min-width: 0;
    display: grid;
    grid-template-rows: auto minmax(160px, 1fr) 5px minmax(180px, var(--tl));
    background: var(--bg);
    color: var(--text);
    overflow: hidden;
    outline: none;
  }
  .bay.bare {
    grid-template-rows: minmax(160px, 1fr) 5px minmax(180px, var(--tl));
  }
  .top {
    min-height: 0;
    display: grid;
    grid-template-columns: var(--left) 5px minmax(320px, 1fr) 5px var(--right);
  }
  .left,
  .right {
    min-height: 0;
    min-width: 0;
    background: var(--surface);
  }
  .left {
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    /* Orb Cut Lite: the panes never grow past the column (the bin's tools row did, by 17 px) */
    grid-template-columns: minmax(0, 1fr);
  }
  .tabs {
    margin: 10px 10px 0;
    display: flex;
  }
  .tabs button {
    flex: 1;
  }
  .pane {
    min-height: 0;
    min-width: 0;
  }
  .split {
    position: relative;
    background: var(--line);
    z-index: 2;
  }
  .split::after {
    content: "";
    position: absolute;
    inset: 0;
    transition: background 120ms var(--ease);
  }
  .split:hover::after {
    background: var(--accent-line);
  }
  .split.v {
    cursor: col-resize;
  }
  .split.h {
    cursor: row-resize;
  }
  .split.v::before,
  .split.h::before {
    content: "";
    position: absolute;
    inset: -3px 0;
  }
  .split.v::before {
    inset: 0 -3px;
  }
  .bottom {
    min-height: 0;
  }
  .drag-chip {
    position: absolute;
    z-index: 45;
    pointer-events: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 7px;
    background: var(--raised-2);
    border: 1px solid var(--line-strong);
    box-shadow: var(--shadow-pop);
    font-size: var(--t-sm);
    color: var(--text);
    white-space: nowrap;
  }
</style>
