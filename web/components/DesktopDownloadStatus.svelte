<script lang="ts">
  /**
   * One download into ~/Downloads inside Orb Cut Lite for Mac (web/lib/desktop.svelte.ts):
   * progress while it runs, "Saved to Downloads" + Reveal in Finder when done, the error + Retry
   * when it failed.
   */
  import ProgressBar from "../cut/components/ProgressBar.svelte";
  import type { DesktopDownloadHandle } from "../lib/desktop.svelte";
  import { bytes } from "../lib/format";

  let { handle, onretry }: { handle: DesktopDownloadHandle; onretry: () => void } = $props();

  let revealError = $state<string | null>(null);

  const pct = $derived(handle.fraction === null ? null : Math.floor(handle.fraction * 100));
  const line = $derived(
    handle.state === "starting"
      ? "Starting the download…"
      : pct !== null
        ? `Downloading ${pct}%`
        : handle.received > 0
          ? `Downloading ${bytes(handle.received)}`
          : "Downloading…",
  );

  async function reveal() {
    revealError = null;
    try {
      await handle.reveal();
    } catch (e) {
      revealError = e instanceof Error ? e.message : "Couldn't show the file in Finder.";
    }
  }
</script>

<div class="dl" aria-live="polite">
  {#if handle.busy}
    <span class="txt">{line}</span>
    <ProgressBar class="dlbar" value={handle.fraction} height={3} label="Download progress" valueText={line} />
  {:else if handle.state === "done"}
    <span class="txt">Saved to Downloads<span class="faint"> · {handle.fileName}</span></span>
    <button class="qbtn sm" onclick={reveal}>Reveal in Finder</button>
    {#if revealError}<span class="txt bad">{revealError}</span>{/if}
  {:else}
    <span class="txt bad">{handle.error || "The download failed."}</span>
    <button class="qbtn sm" onclick={onretry}>Retry</button>
  {/if}
</div>

<style>
  .dl {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    min-width: 0;
    font-size: var(--t-xs);
    color: var(--text-2);
  }
  .dl :global(.dlbar) {
    flex: 1 1 100%;
  }
  .txt {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bad {
    color: #f3b3aa;
  }
  .qbtn.sm {
    height: 24px;
    padding: 0 8px;
    font-size: var(--t-xs);
  }
</style>
