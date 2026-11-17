<script lang="ts">
  /** The shell: one route at a time (web/lib/router.svelte.ts). */
  import { router } from "./lib/router.svelte";
  import Editor from "./routes/Editor.svelte";
  import Home from "./routes/Home.svelte";
  import Keys from "./routes/Keys.svelte";
  import Watch from "./routes/Watch.svelte";
</script>

<svelte:document onclick={router.link} />

{#if router.route.name === "home"}
  <Home />
{:else if router.route.name === "editor"}
  {#key router.route.id}
    <Editor id={router.route.id} />
  {/key}
{:else if router.route.name === "watch"}
  <Watch rid={router.route.rid} />
{:else if router.route.name === "keys"}
  <Keys />
{:else}
  <div class="page">
    <div class="error-box">
      <h2>Nothing here</h2>
      <p class="muted">No page at <code>{router.route.path}</code>. <a href="/">Go to your cuts</a>.</p>
    </div>
  </div>
{/if}
