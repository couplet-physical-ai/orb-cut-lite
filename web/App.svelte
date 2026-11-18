<script lang="ts">
  /** The shell: one route at a time (web/lib/router.svelte.ts). */
  import AppHeader from "./components/AppHeader.svelte";
  import { desktop } from "./lib/desktop.svelte";
  import { router } from "./lib/router.svelte";
  import DesktopConnect from "./routes/DesktopConnect.svelte";
  import Editor from "./routes/Editor.svelte";
  import Home from "./routes/Home.svelte";
  import Keys from "./routes/Keys.svelte";
  import Watch from "./routes/Watch.svelte";

  // inside Orb Cut Lite for Mac? (asks only on 127.0.0.1; silent on the web)
  void desktop.load();

  $effect(() => {
    if (router.route.name === "home") document.title = "Orb Cut Lite";
  });
</script>

<svelte:document onclick={router.link} />

{#if router.route.name === "home"}
  <Home />
{:else if router.route.name === "editor"}
  {#key router.route.id}
    <Editor id={router.route.id} />
  {/key}
{:else if router.route.name === "watch"}
  {#key router.route.rid}
    <Watch rid={router.route.rid} />
  {/key}
{:else if router.route.name === "keys"}
  <Keys />
{:else if router.route.name === "desktopConnect"}
  <DesktopConnect />
{:else}
  <div class="page">
    <AppHeader />
    <div class="error-box">
      <h2>Nothing here</h2>
      <p class="muted">There's no page at <code>{router.route.path}</code>. <a href="/">Go to your cuts</a>.</p>
    </div>
  </div>
{/if}
