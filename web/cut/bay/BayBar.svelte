<script lang="ts">
  /**
   * The bay's slim top bar: undo/redo, presence, palette and help. Save state and running jobs
   * live in the workspace header (one place for them, A3 §2.3); only "View only" shows here.
   */
  import { firstName } from "../lib/api";
  import Avatar from "../components/Avatar.svelte";
  import BayIcon from "./BayIcon.svelte";
  import type { BayController } from "./controller.svelte";
  import { keyLabel, shortcutFor } from "./registry.svelte";

  let { ctl }: { ctl: BayController } = $props();

  const k = (id: string) => {
    const s = shortcutFor(id);
    return s ? ` (${s})` : "";
  };
  const shown = $derived(ctl.presence.slice(0, 4));
</script>

<div class="bb">
  <div class="grp">
    <button class="b" disabled={!ctl.undoLabel || !ctl.canEdit} onclick={() => ctl.run("edit.undo")} title={ctl.undoLabel ? `Undo ${ctl.undoLabel.toLowerCase()}${k("edit.undo")}` : "Nothing to undo"} aria-label="Undo">
      <BayIcon name="undo" size={15} />
    </button>
    <button class="b" disabled={!ctl.redoLabel || !ctl.canEdit} onclick={() => ctl.run("edit.redo")} title={ctl.redoLabel ? `Redo ${ctl.redoLabel.toLowerCase()}${k("edit.redo")}` : "Nothing to redo"} aria-label="Redo">
      <BayIcon name="redo" size={15} />
    </button>
  </div>
  {#if !ctl.canEdit}
    <span class="ro" title="You can watch and comment; editing needs an editor role"><BayIcon name="eye" size={14} />View only</span>
  {/if}
  <span class="grow"></span>
  {#if shown.length}
    <div class="people" aria-label="Also here">
      {#each shown as p (p.email)}
        <button
          class="chip"
          style:--pc={p.color || "#9aa6b8"}
          title="{p.name || p.email}{p.frame != null ? ' · click to jump to their playhead' : ''}"
          onclick={() => p.frame != null && (ctl.seek(p.frame), ctl.revealFrame?.(p.frame, "center"))}
        >
          <Avatar email={p.email} name={p.name} picture={p.picture} size={22} title="" />
          <span class="pn">{p.name?.split(/\s+/)[0] || firstName(ctl.session, p.email)}</span>
        </button>
      {/each}
      {#if ctl.presence.length > shown.length}<span class="more">+{ctl.presence.length - shown.length}</span>{/if}
    </div>
  {/if}
  <button class="b wide" onclick={() => (ctl.paletteOpen = true)} title="Every command{k('view.palette')}">
    <BayIcon name="command" size={14} /><span>Commands</span><kbd class="kbd">{shortcutFor("view.palette") ?? keyLabel("mod+k")}</kbd>
  </button>
  <button class="b" onclick={() => (ctl.helpOpen = true)} title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts"><BayIcon name="keyboard" size={15} /></button>
</div>

<style>
  .bb {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 40px;
    padding: 0 10px;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
  }
  .grp {
    display: flex;
    gap: 1px;
  }
  .b {
    height: 28px;
    min-width: 28px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 0 6px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
    font: inherit;
    font-size: var(--t-sm);
  }
  .b:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
  }
  .b:disabled {
    opacity: 0.35;
  }
  .b.wide {
    padding: 0 6px 0 8px;
  }
  .b .kbd {
    margin-left: 2px;
  }
  .ro {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--t-sm);
    color: var(--text-3);
    white-space: nowrap;
  }
  .grow {
    flex: 1;
  }
  .people {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-right: 6px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 9px 0 3px;
    border-radius: 14px;
    border: 1px solid color-mix(in srgb, var(--pc) 45%, transparent);
    background: color-mix(in srgb, var(--pc) 10%, transparent);
    color: var(--text);
    font: inherit;
    font-size: var(--t-xs);
    font-weight: 600;
  }
  .chip:hover {
    background: color-mix(in srgb, var(--pc) 18%, transparent);
  }
  .more {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
</style>
