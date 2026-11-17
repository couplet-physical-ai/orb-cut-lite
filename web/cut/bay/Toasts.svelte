<script lang="ts">
  import { fly } from "svelte/transition";
  import Avatar from "../components/Avatar.svelte";
  import BayIcon from "./BayIcon.svelte";
  import type { BayController } from "./controller.svelte";

  let { ctl }: { ctl: BayController } = $props();
  const reduce = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Orb Cut Lite: a remote toast reads "<b>Bob</b> trimmed Intro": the writer's name leads, in
  // their colour, with their avatar (or the agent mark) ringed in it.
  function rest(text: string, lead: string | undefined): string {
    return lead && text.startsWith(lead) ? text.slice(lead.length) : text;
  }
</script>

<div class="toasts" role="status" aria-live="polite">
  {#each ctl.toasts as t (t.id)}
    <div class="toast" data-tone={t.tone} style:--pc={t.color ?? undefined} transition:fly={{ y: reduce ? 0 : 10, duration: reduce ? 0 : 180 }}>
      {#if t.agent}
        <span class="agent" aria-hidden="true"><BayIcon name="sparkle" size={12} /></span>
      {:else if t.who}
        <span class="av" class:ringed={!!t.color}><Avatar email={t.who.email} name={t.who.name} size={20} title="" /></span>
      {:else if t.tone === "warn" || t.tone === "error"}
        <span class="ic"><BayIcon name="alert" size={14} /></span>
      {:else if t.tone === "ok"}
        <span class="ic ok"><BayIcon name="check" size={14} /></span>
      {/if}
      <span class="tx">
        {#if t.whoLabel && t.text.startsWith(t.whoLabel)}<b class="who">{t.whoLabel}</b>{rest(t.text, t.whoLabel)}{:else}{t.text}{/if}
      </span>
      {#if t.action}
        <button class="act" onclick={() => (t.action!.run(), ctl.dismiss(t.id))}>{t.action.label}</button>
      {/if}
      <button class="x" onclick={() => ctl.dismiss(t.id)} aria-label="Dismiss"><BayIcon name="x" size={12} /></button>
    </div>
  {/each}
</div>

<style>
  .toasts {
    position: absolute;
    left: 50%;
    bottom: 16px;
    transform: translateX(-50%);
    z-index: 40;
    display: grid;
    gap: 6px;
    justify-items: center;
    pointer-events: none;
  }
  .toast {
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: min(560px, calc(100vw - 48px));
    min-height: 38px;
    padding: 6px 6px 6px 10px;
    border-radius: 10px;
    border: 1px solid var(--line-strong);
    background: rgba(28, 31, 38, 0.97);
    box-shadow: var(--shadow-pop);
    font-size: var(--t-sm);
    color: var(--text);
  }
  .toast[data-tone="warn"] .ic {
    color: var(--warn);
  }
  .toast[data-tone="error"] .ic {
    color: var(--danger);
  }
  .ic {
    display: grid;
  }
  .ic.ok {
    color: var(--done);
  }
  .av {
    display: inline-grid;
    border-radius: 50%;
  }
  .av.ringed {
    box-shadow: 0 0 0 1.5px var(--pc);
  }
  .agent {
    width: 20px;
    height: 20px;
    flex: none;
    display: grid;
    place-items: center;
    border-radius: 50%;
    color: var(--pc, var(--text));
    background: color-mix(in srgb, var(--pc, #9aa6b8) 18%, transparent);
    box-shadow: 0 0 0 1.5px var(--pc, #9aa6b8);
  }
  .tx {
    min-width: 0;
    line-height: 1.35;
    color: var(--text-2);
  }
  .toast:not([data-tone="remote"]) .tx {
    color: var(--text);
  }
  .who {
    font-weight: 600;
    color: var(--text);
  }
  .act {
    height: 26px;
    padding: 0 10px;
    border: 0;
    border-radius: 6px;
    background: var(--raised-3);
    color: var(--text);
    font: inherit;
    font-weight: 600;
    font-size: var(--t-sm);
  }
  .act:hover {
    background: var(--hover);
  }
  .x {
    width: 24px;
    height: 24px;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-3);
  }
  .x:hover {
    color: var(--text);
    background: var(--hover);
  }
</style>
