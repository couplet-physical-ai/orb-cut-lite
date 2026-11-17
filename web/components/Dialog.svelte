<script lang="ts">
  /**
   * A modal on the native <dialog> (focus trap, Escape and the backdrop close it). Mount it when it
   * should show; `onclose` runs once it closed (Escape, backdrop, the x, or `close()` from a child).
   */
  import { onMount, type Snippet } from "svelte";
  import BayIcon from "../cut/bay/BayIcon.svelte";

  let {
    title,
    subtitle,
    width = 560,
    onclose,
    children,
    footer,
  }: { title: string; subtitle?: string; width?: number; onclose: () => void; children: Snippet; footer?: Snippet<[() => void]> } = $props();

  let el: HTMLDialogElement | undefined = $state();
  const uid = `dlg-${Math.random().toString(36).slice(2, 9)}`;

  onMount(() => {
    el?.showModal();
    // start on the dialog itself (not on the close button) unless a field asks for focus
    if (el && !el.querySelector("[autofocus]")) el.focus();
    return () => el?.close();
  });

  function close() {
    el?.close();
  }

  function backdrop(e: MouseEvent) {
    // a click on the dialog box itself (not its content) is a click on the backdrop
    if (e.target === el) close();
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<dialog class="dlg" tabindex="-1" bind:this={el} style:width="min({width}px, calc(100vw - 32px))" aria-labelledby={uid} onclose={onclose} onclick={backdrop}>
  <header class="dlg-head">
    <div class="ttl">
      <h2 id={uid}>{title}</h2>
      {#if subtitle}<p class="sub">{subtitle}</p>{/if}
    </div>
    <span class="spacer"></span>
    <button class="qbtn icon" onclick={close} aria-label="Close"><BayIcon name="x" size={15} /></button>
  </header>
  <div class="dlg-body">
    {@render children()}
  </div>
  {#if footer}
    <footer class="dlg-foot">{@render footer(close)}</footer>
  {/if}
</dialog>

<style>
  .ttl {
    min-width: 0;
  }
  h2 {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sub {
    margin-top: 2px;
    color: var(--text-3);
    font-size: var(--t-sm);
  }
</style>
