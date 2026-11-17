<script lang="ts">
  /** /w/:rid: watch a finished render (the media-render and web waves flesh this out). */
  import { onMount } from "svelte";
  import type { Render } from "../../shared/protocol";
  import { api, ApiFailure, withAs } from "../lib/api";

  let { rid }: { rid: string } = $props();
  let render = $state<Render | null>(null);
  let error = $state("");

  onMount(async () => {
    try {
      render = await api("GET /api/renders/:rid", { params: { rid } });
    } catch (e) {
      error = e instanceof ApiFailure ? (e.notImplemented ? "Renders are not available yet." : e.detail) : String(e);
    }
  });
</script>

<div class="page">
  <header class="topbar"><a class="brand" href="/">Orb Cut Lite</a></header>
  <div class="page-inner">
    {#if error}
      <div class="error-box" role="alert"><h2>Can't show this render</h2><p class="muted">{error}</p></div>
    {:else if !render}
      <p class="muted">Loading…</p>
    {:else if render.status === "ready" && render.content_url}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video class="player" src={withAs(render.content_url)} controls playsinline></video>
      {#if render.download_url}<p><a href={withAs(render.download_url)} download>Download MP4</a></p>{/if}
    {:else}
      <p class="muted">This render is {render.status}.</p>
    {/if}
  </div>
</div>

<style>
  .player {
    width: 100%;
    max-height: 70vh;
    background: #000;
    border-radius: var(--r-md);
    margin-bottom: 12px;
  }
</style>
