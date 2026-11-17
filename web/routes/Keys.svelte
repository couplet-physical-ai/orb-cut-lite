<script lang="ts">
  /** /settings/keys: personal API keys for /mcp and scripts (the agent-mcp and web waves flesh this out). */
  import { onMount } from "svelte";
  import type { ApiKey } from "../../shared/protocol";
  import { api, ApiFailure } from "../lib/api";

  let keys = $state<ApiKey[] | null>(null);
  let error = $state("");

  onMount(async () => {
    try {
      keys = await api("GET /api/keys");
    } catch (e) {
      error = e instanceof ApiFailure ? (e.notImplemented ? "Personal API keys are not available yet." : e.detail) : String(e);
    }
  });
</script>

<div class="page">
  <header class="topbar"><a class="brand" href="/">Orb Cut Lite</a></header>
  <div class="page-inner">
    <h1 class="title">API keys</h1>
    <p class="muted intro">Keys let phi, Claude Code and scripts use Orb Cut Lite as you (<code>Authorization: Bearer ocl_…</code>, and the <code>/mcp</code> endpoint).</p>
    {#if error}
      <p class="muted">{error}</p>
    {:else if !keys}
      <p class="muted">Loading…</p>
    {:else if !keys.length}
      <p class="muted">No keys yet.</p>
    {:else}
      <ul>
        {#each keys as k (k.id)}<li><code>{k.prefix}…</code> {k.name}{k.revoked_at ? " (revoked)" : ""}</li>{/each}
      </ul>
    {/if}
  </div>
</div>

<style>
  .title {
    font-size: var(--t-2xl);
    margin-bottom: 8px;
  }
  .intro {
    margin-bottom: 20px;
    max-width: 64ch;
  }
</style>
