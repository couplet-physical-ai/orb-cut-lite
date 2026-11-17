<script lang="ts">
  import { fly } from "svelte/transition";
  import Avatar from "../components/Avatar.svelte";
  import BayIcon from "./BayIcon.svelte";
  import type { BayController } from "./controller.svelte";

  let { ctl }: { ctl: BayController } = $props();
  const reduce = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
</script>

<div class="toasts" role="status" aria-live="polite">
  {#each ctl.toasts as t (t.id)}
    <div class="toast" data-tone={t.tone} transition:fly={{ y: reduce ? 0 : 10, duration: reduce ? 0 : 180 }}>
      {#if t.who}
        <Avatar email={t.who.email} name={t.who.name} size={20} title="" />
      {:else if t.tone === "warn" || t.tone === "error"}
        <span class="ic"><BayIcon name="alert" size={14} /></span>
      {:else if t.tone === "ok"}
        <span class="ic ok"><BayIcon name="check" size={14} /></span>
      {/if}
      <span class="tx">{t.text}</span>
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
    max-width: 560px;
    min-height: 38px;
    padding: 6px 6px 6px 12px;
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
  .tx {
    min-width: 0;
    line-height: 1.35;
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
