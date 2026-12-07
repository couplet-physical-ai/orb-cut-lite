<script lang="ts">
  /**
   * A person (or the agent) as a round avatar. `color` (their presence colour) tints the initials
   * and draws a ring, so the same colour reads on the timeline, the toasts and the top bar.
   * `badge`: someone's agent (MCP / the CLI): its owner's face with the agent mark in a corner.
   */
  import { initials } from "../cut/lib/format";
  import BayIcon from "../cut/bay/BayIcon.svelte";

  let {
    email,
    name = "",
    picture = null,
    color = null,
    size = 26,
    agent = false,
    badge = false,
    ring = true,
    title,
  }: { email: string; name?: string | null; picture?: string | null; color?: string | null; size?: number; agent?: boolean; badge?: boolean; ring?: boolean; title?: string } = $props();

  // the picture that failed to load (a new picture gets its own try; initials meanwhile)
  let broken = $state<string | null>(null);
  const c = $derived(color || "#8F9BB3");
  const alt = $derived(title === "" ? "" : name || email);
</script>

{#snippet face()}
  <span
    class="pa"
    class:ring={ring && !!color}
    class:agent
    style:--c={c}
    style:width="{size}px"
    style:height="{size}px"
    style:font-size="{Math.max(9, Math.round(size * 0.38))}px"
    title={badge ? undefined : (title ?? (agent ? name || "Agent" : name ? `${name} · ${email}` : email))}
    aria-hidden={title === "" ? "true" : undefined}
  >
    {#if agent}
      <BayIcon name="sparkle" size={Math.round(size * 0.52)} />
    {:else if picture && broken !== picture}
      <img src={picture} {alt} referrerpolicy="no-referrer" onerror={() => (broken = picture)} />
    {:else}
      {initials(name, email)}
    {/if}
  </span>
{/snippet}

{#if badge}
  <span class="pa-wrap" style:--c={c} title={title ?? `${name ? `${name}'s agent` : "Agent"} · ${email}`} aria-hidden={title === "" ? "true" : undefined}>
    {@render face()}
    <span class="badge" style:width="{Math.max(11, Math.round(size * 0.46))}px" style:height="{Math.max(11, Math.round(size * 0.46))}px">
      <BayIcon name="sparkle" size={Math.max(8, Math.round(size * 0.32))} />
    </span>
  </span>
{:else}
  {@render face()}
{/if}

<style>
  .pa {
    flex: none;
    position: relative;
    display: inline-grid;
    place-items: center;
    border-radius: 50%;
    overflow: hidden;
    font-weight: 620;
    letter-spacing: 0.01em;
    line-height: 1;
    color: color-mix(in srgb, var(--c) 72%, white);
    background: color-mix(in srgb, var(--c) 22%, #15171c);
    user-select: none;
  }
  .pa.ring {
    box-shadow:
      0 0 0 1.5px var(--c),
      0 0 0 3px var(--ring-gap, var(--surface));
  }
  .pa.agent {
    color: var(--c);
  }
  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .pa-wrap {
    flex: none;
    position: relative;
    display: inline-grid;
  }
  .badge {
    position: absolute;
    right: -3px;
    bottom: -3px;
    display: grid;
    place-items: center;
    border-radius: 50%;
    background: var(--c);
    color: #0f1115;
    box-shadow: 0 0 0 1.5px var(--ring-gap, var(--surface));
  }
</style>
