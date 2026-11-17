<script lang="ts">
  import { initials, personHue } from "../lib/format";

  let { email, name = "", picture = null, size = 24, ring = false, title }: { email: string; name?: string | null; picture?: string | null; size?: number; ring?: boolean; title?: string } = $props();
  let broken = $state(false);
  const hue = $derived(personHue(email));
</script>

<span class="av" class:ring style:width="{size}px" style:height="{size}px" style:font-size="{Math.round(size * 0.4)}px" style:--h={hue} title={title ?? (name ? `${name} · ${email}` : email)} aria-hidden={title === "" ? "true" : undefined}>
  {#if picture && !broken}<img src={picture} alt="" referrerpolicy="no-referrer" onerror={() => (broken = true)} />{:else}{initials(name, email)}{/if}
</span>

<style>
  .av {
    flex: none;
    display: inline-grid;
    place-items: center;
    border-radius: 50%;
    overflow: hidden;
    font-weight: 600;
    letter-spacing: 0.01em;
    color: hsl(var(--h) 70% 82%);
    background: hsl(var(--h) 28% 24%);
    line-height: 1;
  }
  .av.ring {
    box-shadow: 0 0 0 2px var(--surface);
  }
  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
</style>
