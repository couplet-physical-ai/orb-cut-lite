<script lang="ts">
  /**
   * /desktop/connect?state&port&challenge&device: the browser half of the Mac app's sign-in. The
   * signed-in person confirms; Connect makes a one-time code (POST /api/desktop/codes) and sends
   * the browser back to the app's loopback callback, which trades it for a personal key.
   */
  import { onMount } from "svelte";
  import { desktopKeyName } from "../../shared/protocol/desktop";
  import mark from "../assets/brand/icon-color.png";
  import { cancelUrl, connectErrorText, createDesktopCode, isSafeRedirect, parseConnectParams } from "../lib/desktop-connect";
  import { meStore } from "../lib/me.svelte";

  const params = parseConnectParams(typeof location === "undefined" ? "" : location.search);

  let phase = $state<"ready" | "connecting" | "returning" | "cancelled">("ready");
  let error = $state<string | null>(null);

  onMount(() => {
    document.title = "Connect Orb Cut Lite for Mac";
    if (params) void meStore.load();
  });

  const me = $derived(meStore.me);
  const keyCaller = $derived(me?.auth === "key");

  async function connect() {
    if (!params || phase !== "ready") return;
    phase = "connecting";
    error = null;
    try {
      const r = await createDesktopCode(params);
      if (!isSafeRedirect(r?.redirect_url, params.port)) {
        error = "The server answered with an unexpected address. Start again from Orb Cut Lite for Mac.";
        phase = "ready";
        return;
      }
      phase = "returning";
      location.assign(r.redirect_url);
    } catch (err) {
      error = connectErrorText(err);
      phase = "ready";
    }
  }

  function cancel() {
    if (!params) return;
    phase = "cancelled";
    location.assign(cancelUrl(params.port, params.state));
  }
</script>

<div class="page connect">
  <main class="wrap">
    {#if !params}
      <div class="error-box" role="alert">
        <h2>Connect Orb Cut Lite for Mac</h2>
        <p class="muted">This sign-in link is incomplete. Start again from Orb Cut Lite for Mac.</p>
      </div>
    {:else}
      <section class="card" aria-labelledby="connect-title">
        <img class="mark" src={mark} alt="" width="40" height="40" />
        <h1 id="connect-title">Connect Orb Cut Lite for Mac</h1>

        {#if meStore.error && !me}
          <p class="note err" role="alert">Couldn't check who you are: {meStore.error}</p>
        {:else if !me}
          <p class="faint">Loading…</p>
        {:else if keyCaller}
          <p class="note" role="alert">Open this link in your browser, not in the app.</p>
        {:else if phase === "returning"}
          <p class="lead" role="status">Returning to Orb Cut Lite…</p>
          <p class="faint small">You can close this tab once the app says you're signed in.</p>
        {:else if phase === "cancelled"}
          <p class="lead" role="status">Cancelled. You can close this tab.</p>
        {:else}
          <p class="lead">
            Connect Orb Cut Lite for Mac on <span class="device">{params.device}</span> as <b>{me.name}</b>?
          </p>
          <p class="email faint">{me.email}</p>
          <p class="explain muted">
            This creates a personal key named “{desktopKeyName(params.device)}” that stays on that Mac. It acts as you; you can revoke it any time in
            <a href="/settings/keys">Keys</a>.
          </p>
          {#if error}<p class="note err" role="alert">{error}</p>{/if}
          <div class="acts">
            <button class="btn ghost" onclick={cancel} disabled={phase !== "ready"}>Cancel</button>
            <button class="btn primary" onclick={connect} disabled={phase !== "ready"}>{phase === "connecting" ? "Connecting…" : "Connect"}</button>
          </div>
        {/if}
      </section>
    {/if}
  </main>
</div>

<style>
  .wrap {
    min-height: 100%;
    display: grid;
    place-items: center;
    padding: 48px 20px;
  }
  .card {
    width: min(460px, 100%);
    display: grid;
    gap: 12px;
    padding: 28px 28px 24px;
    border-radius: var(--r-lg);
    background: var(--raised);
    box-shadow: inset 0 0 0 1px var(--line-strong);
  }
  .mark {
    display: block;
    margin-bottom: 4px;
  }
  h1 {
    font-size: var(--t-xl);
    font-weight: 650;
    letter-spacing: -0.015em;
  }
  .lead {
    color: var(--text);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .lead b {
    font-weight: 620;
  }
  .email {
    margin-top: -8px;
    font-size: var(--t-sm);
    overflow-wrap: anywhere;
  }
  .explain {
    font-size: var(--t-sm);
    line-height: 1.55;
  }
  .explain a {
    color: var(--text);
  }
  .small {
    font-size: var(--t-sm);
  }
  .acts {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 6px;
  }
</style>
