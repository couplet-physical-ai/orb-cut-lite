<script lang="ts">
  /**
   * The header of Home, Keys and Watch: the mark and name, then the signed-in person and Keys
   * (and Sign out inside Orb Cut Lite for Mac).
   */
  import type { Snippet } from "svelte";
  import { colorFor } from "../../shared/protocol";
  import { desktop } from "../lib/desktop.svelte";
  import { meStore } from "../lib/me.svelte";
  import { router } from "../lib/router.svelte";
  import BrandMark from "./BrandMark.svelte";
  import Dialog from "./Dialog.svelte";
  import PersonAvatar from "./PersonAvatar.svelte";

  let { children }: { children?: Snippet } = $props();

  $effect(() => {
    void meStore.load();
  });
  const me = $derived(meStore.me);

  let confirmSignOut = $state(false);
  let signingOut = $state(false);
  let signOutError = $state<string | null>(null);

  async function signOut() {
    if (signingOut) return;
    signingOut = true;
    signOutError = null;
    try {
      await desktop.signOut();
    } catch (e) {
      signOutError = e instanceof Error ? e.message : "Couldn't sign out.";
      signingOut = false;
    }
  }
</script>

<header class="hdr">
  <BrandMark />
  {#if children}<div class="mid">{@render children()}</div>{:else}<span class="spacer"></span>{/if}
  <nav class="right" aria-label="Account">
    <a class="qbtn" href="/settings/keys" aria-current={router.route.name === "keys" ? "page" : undefined}>Keys</a>
    {#if me}
      <span class="who" title={me.email}>
        <PersonAvatar email={me.email} name={me.name} picture={me.picture} color={colorFor(me.email)} size={24} title="" />
        <span class="nm">{me.name}</span>
        {#if me.dev}<span class="dev" title="Local development: acting as this person (?as=)">dev</span>{/if}
      </span>
    {/if}
    {#if desktop.info}
      <button class="qbtn" onclick={() => ((signOutError = null), (confirmSignOut = true))}>Sign out</button>
    {/if}
  </nav>
</header>

{#if confirmSignOut}
  <Dialog title="Sign out" width={420} onclose={() => (confirmSignOut = false)}>
    <p class="muted">Sign out of Orb Cut Lite on this Mac? The app forgets its key and revokes it on the server.</p>
    {#if signOutError}<p class="note err" role="alert">{signOutError}</p>{/if}
    {#snippet footer(close)}
      <span class="spacer"></span>
      <button class="btn ghost" onclick={close} disabled={signingOut}>Cancel</button>
      <button class="btn danger" onclick={signOut} disabled={signingOut}>{signingOut ? "Signing out…" : "Sign out"}</button>
    {/snippet}
  </Dialog>
{/if}

<style>
  .hdr {
    position: sticky;
    top: 0;
    z-index: 20;
    height: var(--header-h);
    display: flex;
    align-items: center;
    gap: 16px;
    padding: 0 16px 0 14px;
    background: rgba(15, 17, 21, 0.92);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--line);
  }
  .mid {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
  }
  .right {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .qbtn[aria-current="page"] {
    color: var(--text);
    background: var(--raised-2);
  }
  .who {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 0 4px 0 6px;
    font-size: var(--t-sm);
    color: var(--text-2);
    min-width: 0;
  }
  .who :global(.pa) {
    --ring-gap: var(--bg);
  }
  .nm {
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dev {
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--raised-2);
    color: var(--text-3);
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
  }
  @media (max-width: 640px) {
    .nm {
      display: none;
    }
  }
</style>
