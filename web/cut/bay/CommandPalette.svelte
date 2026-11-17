<script lang="ts">
  import { trapFocus } from "../lib/focusTrap";
  import { onMount, tick } from "svelte";
  import BayIcon from "./BayIcon.svelte";
  import type { BayController } from "./controller.svelte";
  import { allCommands, registryRev, shortcutFor, type CommandDef } from "./registry.svelte";

  let { ctl }: { ctl: BayController } = $props();

  let q = $state("");
  let active = $state(0);
  let input: HTMLInputElement | undefined = $state();
  let list: HTMLUListElement | undefined = $state();

  onMount(() => {
    input?.focus();
  });

  /** subsequence match score: consecutive and word-start hits score higher; -1 = no match */
  function score(text: string, query: string): number {
    if (!query) return 0;
    const t = text.toLowerCase();
    const qq = query.toLowerCase();
    const i = t.indexOf(qq);
    if (i >= 0) return 100 - i + (i === 0 || t[i - 1] === " " ? 30 : 0);
    let s = 0;
    let p = 0;
    let run = 0;
    for (const ch of qq) {
      const j = t.indexOf(ch, p);
      if (j < 0) return -1;
      run = j === p ? run + 1 : 0;
      s += 1 + run * 2 + (j === 0 || t[j - 1] === " " ? 3 : 0);
      p = j + 1;
    }
    return s;
  }

  const items = $derived.by(() => {
    void registryRev();
    const cmds = allCommands().filter((c) => !c.hidden && (ctl.canEdit || c.readonly || c.id.startsWith("view.") || c.id.startsWith("play.")));
    const query = q.trim();
    const scored = cmds
      .map((c) => ({ c, s: Math.max(score(c.title, query), score(`${c.group ?? ""} ${c.keywords ?? ""}`, query) - 20) }))
      .filter((x) => x.s >= 0);
    if (query) scored.sort((a, b) => b.s - a.s);
    else scored.sort((a, b) => GROUP_ORDER.indexOf(a.c.group ?? "") - GROUP_ORDER.indexOf(b.c.group ?? "") || 0);
    return scored.map((x) => x.c);
  });
  const GROUP_ORDER = ["Edit", "Clip", "Story", "Marks", "Playback", "Track", "View", "Tools", ""];

  $effect(() => {
    void q;
    active = 0;
  });

  const enabled = (c: CommandDef) => !c.enabled || c.enabled(ctl);

  async function runAt(i: number) {
    const c = items[i];
    if (!c || !enabled(c)) return;
    ctl.paletteOpen = false;
    await tick();
    ctl.run(c.id);
  }

  function key(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      active = Math.min(items.length - 1, active + 1);
      scroll();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      active = Math.max(0, active - 1);
      scroll();
    } else if (e.key === "Enter") {
      e.preventDefault();
      void runAt(active);
    } else if (e.key === "Escape" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k")) {
      e.preventDefault();
      ctl.paletteOpen = false;
    }
  }
  function scroll() {
    queueMicrotask(() => list?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" }));
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<div class="scrim" role="presentation" onclick={() => (ctl.paletteOpen = false)}>
  <div class="pal" role="dialog" aria-modal="true" aria-label="Command palette" tabindex="-1" onclick={(e) => e.stopPropagation()} use:trapFocus={{ initial: "input" }}>
    <label class="q">
      <BayIcon name="search" size={15} />
      <input
        bind:this={input}
        bind:value={q}
        onkeydown={key}
        placeholder="Type a command…"
        aria-label="Command"
        aria-controls="cut-palette-list"
        aria-activedescendant={items[active] ? `cut-cmd-${active}` : undefined}
        role="combobox"
        aria-expanded="true"
      />
      <kbd class="kbd">Esc</kbd>
    </label>
    <ul class="list" id="cut-palette-list" role="listbox" bind:this={list}>
      {#each items as c, i (c.id)}
        {@const sc = shortcutFor(c.id)}
        {@const on = enabled(c)}
        <li
          id="cut-cmd-{i}"
          role="option"
          aria-selected={i === active}
          aria-disabled={!on}
          class:active={i === active}
          class:off={!on}
          data-i={i}
          onpointermove={() => (active = i)}
          onclick={() => runAt(i)}
          onkeydown={() => {}}
        >
          <span class="ck">{#if c.checked?.(ctl)}<BayIcon name="check" size={13} />{/if}</span>
          <span class="t">{c.title}</span>
          <span class="g">{c.group}</span>
          {#if sc}<kbd class="kbd">{sc}</kbd>{/if}
        </li>
      {:else}
        <li class="none">No command matches “{q}”.</li>
      {/each}
    </ul>
  </div>
</div>

<style>
  .scrim {
    position: absolute;
    inset: 0;
    z-index: 50;
    display: grid;
    justify-items: center;
    align-items: start;
    padding-top: 12vh;
    background: rgba(5, 6, 8, 0.35);
  }
  .pal {
    width: min(600px, calc(100% - 40px));
    max-height: 60vh;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    border-radius: var(--r-lg);
    border: 1px solid var(--line-strong);
    background: var(--raised);
    box-shadow: var(--shadow-pop);
    overflow: hidden;
    outline: none;
  }
  .q {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 14px;
    height: 48px;
    border-bottom: 1px solid var(--line);
    color: var(--text-3);
  }
  .q input {
    flex: 1;
    min-width: 0;
    border: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--t-md);
    outline: none;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 6px;
    overflow-y: auto;
  }
  li {
    display: flex;
    align-items: center;
    gap: 10px;
    height: 34px;
    padding: 0 10px;
    border-radius: 7px;
    font-size: var(--t-sm);
    color: var(--text);
    cursor: default;
  }
  li.active {
    background: var(--hover);
  }
  li.off {
    color: var(--text-3);
  }
  .ck {
    width: 14px;
    color: var(--accent);
    display: grid;
  }
  .t {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .g {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .none {
    color: var(--text-3);
    justify-content: center;
    height: 60px;
  }
</style>
