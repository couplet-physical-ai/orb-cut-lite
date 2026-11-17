<script lang="ts">
  import type { Snippet } from "svelte";
  let { label, children, hint }: { label: string; children: Snippet; hint?: string } = $props();
</script>

<div class="row" title={hint}>
  <span class="lb">{label}</span>
  <div class="ct">{@render children()}</div>
</div>

<style>
  .row {
    display: grid;
    grid-template-columns: 76px 1fr;
    align-items: center;
    gap: 8px;
    min-height: 28px;
  }
  .lb {
    font-size: var(--t-sm);
    color: var(--text-2);
  }
  .ct {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .ct :global(.seg) {
    width: 100%;
  }
  .ct :global(.seg button) {
    flex: 1;
  }
</style>
