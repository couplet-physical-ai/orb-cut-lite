<script lang="ts">
  import { trapFocus } from "../lib/focusTrap";
  import type { BayController } from "./controller.svelte";
  import { allCommands, allShortcuts, command, keyLabel, modLabel, registryRev } from "./registry.svelte";

  let { ctl }: { ctl: BayController } = $props();

  const groups = $derived.by(() => {
    void registryRev();
    const seen = new Set<string>();
    const by = new Map<string, { title: string; keys: string[] }[]>();
    for (const s of allShortcuts()) {
      const c = command(s.command);
      if (!c) continue;
      const title = c.id === "tool.use" ? `${String(s.args).replace(/^./, (x) => x.toUpperCase())} tool` : c.id === "play.shuttle" ? ["Play backward / faster", "Pause", "Play forward / faster"][Number(s.args) + 1] : c.id === "play.step" ? (Number(s.args) < 0 ? `Back ${Math.abs(Number(s.args))} frame${Math.abs(Number(s.args)) === 1 ? "" : "s"}` : `Forward ${s.args} frame${s.args === 1 ? "" : "s"}`) : c.id === "clip.nudge" ? `Nudge ${Number(s.args) < 0 ? "left" : "right"} ${Math.abs(Number(s.args))}f` : c.title;
      const keys = (Array.isArray(s.keys) ? s.keys : [s.keys]).map(keyLabel);
      const id = `${title}|${keys.join()}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const g = c.id === "tool.use" ? "Tools" : (c.group ?? "Other");
      if (!by.has(g)) by.set(g, []);
      by.get(g)!.push({ title, keys });
    }
    void allCommands();
    const order = ["Playback", "Marks", "Edit", "Clip", "Story", "Tools", "View", "Track"];
    return [...by.entries()].sort((a, b) => (order.indexOf(a[0]) + 99) % 99 - (order.indexOf(b[0]) + 99) % 99);
  });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<div class="scrim" role="presentation" onclick={() => (ctl.helpOpen = false)}>
  <div class="sheet" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" tabindex="-1" onclick={(e) => e.stopPropagation()} use:trapFocus={{ onEscape: () => (ctl.helpOpen = false) }}>
    <header>
      <h2>Keyboard shortcuts</h2>
      <p class="muted">Hold <kbd class="kbd">{modLabel("shift")}</kbd> while dragging to bypass snapping, <kbd class="kbd">{modLabel("mod")}</kbd> to flip ripple, <kbd class="kbd">{modLabel("alt")}</kbd> to duplicate. Hold <kbd class="kbd">K</kbd> with <kbd class="kbd">J</kbd>/<kbd class="kbd">L</kbd> to jog a frame.</p>
      <button class="btn icon sm quiet" onclick={() => (ctl.helpOpen = false)} aria-label="Close">✕</button>
    </header>
    <div class="cols">
      {#each groups as [g, rows] (g)}
        <section>
          <h3 class="eyebrow">{g}</h3>
          <dl>
            {#each rows as r (r.title + r.keys.join())}
              <div><dt>{r.title}</dt><dd>{#each r.keys as k, i (k)}{#if i}<span class="or">or</span>{/if}<kbd class="kbd">{k}</kbd>{/each}</dd></div>
            {/each}
          </dl>
        </section>
      {/each}
    </div>
  </div>
</div>

<style>
  .scrim {
    position: absolute;
    inset: 0;
    z-index: 50;
    display: grid;
    place-items: center;
    background: rgba(5, 6, 8, 0.5);
  }
  .sheet {
    width: min(1040px, calc(100% - 48px));
    max-height: calc(100% - 64px);
    overflow-y: auto;
    padding: 20px 24px 24px;
    border-radius: var(--r-lg);
    border: 1px solid var(--line-strong);
    background: var(--raised);
    box-shadow: var(--shadow-pop);
    outline: none;
  }
  header {
    position: relative;
    margin-bottom: 14px;
    padding-right: 40px;
  }
  header button {
    position: absolute;
    right: 0;
    top: 0;
  }
  h2 {
    margin: 0 0 4px;
    font-family: var(--font-display);
    font-size: var(--t-lg);
  }
  header p {
    margin: 0;
    font-size: var(--t-sm);
  }
  .cols {
    columns: 3 280px;
    column-gap: 28px;
  }
  section {
    break-inside: avoid;
    margin-bottom: 16px;
  }
  .eyebrow {
    margin: 0 0 6px;
  }
  dl {
    margin: 0;
  }
  dl div {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    min-height: 26px;
    border-bottom: 1px solid var(--line);
  }
  dt {
    font-size: var(--t-sm);
    color: var(--text-2);
  }
  dd {
    margin: 0;
    display: flex;
    gap: 4px;
    align-items: center;
    flex: none;
  }
  .or {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
</style>
