<script lang="ts">
  /** The Exowatt mark + "Orb Cut Lite", linking home. The mark is the only orange in the app. */
  import mark from "../assets/brand/icon-color.png";

  let { compact = false, size = 22 }: { compact?: boolean; size?: number } = $props();
</script>

<a class="brand" href="/" aria-label="Orb Cut Lite, your cuts">
  <img src={mark} alt="" width={size} height={size} />
  {#if !compact}<span class="name">Orb Cut Lite</span>{/if}
</a>

<style>
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 9px;
    height: 32px;
    padding: 0 6px 0 2px;
    border-radius: 8px;
    color: var(--text);
    text-decoration: none;
    white-space: nowrap;
  }
  .brand:hover {
    background: var(--hover);
  }
  img {
    display: block;
    flex: none;
  }
  .name {
    font-size: var(--t-md);
    font-weight: 640;
    letter-spacing: -0.01em;
  }
</style>
