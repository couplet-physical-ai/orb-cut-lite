<script lang="ts">
  /**
   * /settings/keys: personal API keys (create, see the secret once, revoke), how to connect phi
   * or Claude Code to /mcp with one, and how to install the `ocl` command line that signs in with one.
   * Inside Orb Cut Lite for Mac every call is the Mac's own key, which can't make or revoke keys:
   * the page lists them, marks the Mac's, and sends you to the browser to manage them.
   */
  import { onMount } from "svelte";
  import type { ApiKey, CreateApiKeyResponse } from "../../shared/protocol";
  import AppHeader from "../components/AppHeader.svelte";
  import CopyButton from "../components/CopyButton.svelte";
  import { api, ApiFailure } from "../lib/api";
  import { desktop } from "../lib/desktop.svelte";
  import { ago, stamp } from "../lib/format";
  import { mcpSnippets, MCP_URL } from "../lib/mcp-snippets";

  let keys = $state<ApiKey[] | null>(null);
  let unavailable = $state<string | null>(null);
  let error = $state<string | null>(null);
  let name = $state("");
  let creating = $state(false);
  let created = $state<CreateApiKeyResponse | null>(null);
  let revoking = $state<string | null>(null);
  let confirmRevoke = $state<string | null>(null);
  let tab = $state<"phi" | "claude" | "json">("phi");

  async function load() {
    try {
      keys = await api("GET /api/keys");
      unavailable = null;
    } catch (e) {
      keys = keys ?? [];
      unavailable = e instanceof ApiFailure && e.notImplemented ? "Personal keys aren't available yet." : "Couldn't load your keys. Check your connection.";
    }
  }

  onMount(() => {
    document.title = "Keys · Orb Cut Lite";
    void load();
  });

  async function create(e: SubmitEvent) {
    e.preventDefault();
    if (creating) return;
    creating = true;
    error = null;
    try {
      const r = await api("POST /api/keys", { body: { name: name.trim() || "My key" } });
      created = r;
      name = "";
      keys = [r.key, ...(keys ?? []).filter((k) => k.id !== r.key.id)];
    } catch (err) {
      if (err instanceof ApiFailure && err.notImplemented) unavailable = "Personal keys aren't available yet.";
      else error = err instanceof ApiFailure ? err.detail : "Couldn't create the key.";
    } finally {
      creating = false;
    }
  }

  async function revoke(k: ApiKey) {
    revoking = k.id;
    error = null;
    try {
      await api("DELETE /api/keys/:id", { params: { id: k.id } });
      if (created?.key.id === k.id) created = null;
      confirmRevoke = null;
      await load();
    } catch (err) {
      error = err instanceof ApiFailure ? err.detail : "Couldn't revoke the key.";
    } finally {
      revoking = null;
    }
  }

  const snippets = $derived(mcpSnippets(created?.secret));
  const snippet = $derived(snippets.find((s) => s.id === tab) ?? snippets[0]);
  const live = $derived((keys ?? []).filter((k) => !k.revoked_at));
  const revoked = $derived((keys ?? []).filter((k) => k.revoked_at));
  // the installer is served by this server (public: /install.sh), so a local `ocl serve` shows its own;
  // in the Mac app the page's origin is the app's loopback, so use the server it talks to
  const installCmd = $derived(`curl -fsSL ${desktop.info?.server ?? location.origin}/install.sh | sh`);
  const installSteps = $derived(`${installCmd}\nocl login`);
  /** the name of the key this Mac signs in with (desktop mode) */
  const macKey = $derived(desktop.info?.account?.key_name || null);
  const MAC_APP_URL = "https://orb-cut-lite.docs.exowatt.com/desktop/";

  function openKeysInBrowser() {
    if (desktop.info) void desktop.openExternal(`${desktop.info.server}/settings/keys`);
  }
</script>

<div class="page">
  <AppHeader />
  <main class="page-inner narrow">
    <h1 class="page-title">Personal keys</h1>
    <p class="intro">
      A key lets phi, Claude Code or a script use Orb Cut Lite as you, with your access to each cut. Send it as
      <code>Authorization: Bearer ocl_…</code>. Treat it like a password: it works until you revoke it.
    </p>

    {#if unavailable}<p class="note">{unavailable}</p>{/if}
    {#if error}<p class="note err" role="alert">{error}</p>{/if}

    {#if created}
      <section class="secret" aria-label="Your new key">
        <div class="s1">
          <b>Copy “{created.key.name}” now.</b>
          <span class="muted">You won't be able to see it again.</span>
        </div>
        <div class="s2">
          <input class="input mono" readonly value={created.secret} aria-label="The new key" onfocus={(e) => (e.currentTarget as HTMLInputElement).select()} />
          <CopyButton text={created.secret} small={false} />
        </div>
        <button class="btn ghost sm done" onclick={() => (created = null)}>I've saved it</button>
      </section>
    {/if}

    {#if desktop.info}
      <section class="mac" aria-label="Keys on this Mac">
        <p>
          This Mac signs in with its own key{macKey ? ` (${macKey})` : ""}. Keys are created and revoked in the browser.
        </p>
        <button class="btn sm" onclick={openKeysInBrowser}>Open Keys in the browser</button>
      </section>
    {:else}
      <section class="block" aria-labelledby="new-key">
        <h2 id="new-key" class="h2">New key</h2>
        <form class="create" onsubmit={create}>
          <input class="input" bind:value={name} placeholder="What it's for, e.g. phi on my laptop" maxlength="80" aria-label="Key name" disabled={!!unavailable} />
          <button class="btn primary" disabled={creating || !!unavailable}>{creating ? "Creating…" : "Create key"}</button>
        </form>
      </section>
    {/if}

    <section class="block" aria-labelledby="your-keys">
      <h2 id="your-keys" class="h2">Your keys</h2>
      {#if keys === null}
        <p class="faint small">Loading…</p>
      {:else if !live.length}
        <p class="faint small">{unavailable ? "" : "No keys yet."}</p>
      {:else}
        <ul class="keys">
          {#each live as k (k.id)}
            {@const mine = !!macKey && k.name === macKey}
            <li class:mine>
              <div class="kinfo">
                <span class="k1"><b>{k.name}</b><code>{k.prefix}…</code>{#if mine}<span class="tag">This Mac</span>{/if}</span>
                <span class="k2">Created {stamp(k.created_at)} · {k.last_used_at ? `last used ${ago(k.last_used_at)}` : "never used"}</span>
              </div>
              {#if desktop.info}
                <!-- keys are revoked in the browser -->
              {:else if confirmRevoke === k.id}
                <span class="rq">Revoke it? Anything using it stops working.</span>
                <button class="btn sm ghost" onclick={() => (confirmRevoke = null)}>Cancel</button>
                <button class="btn sm danger" onclick={() => revoke(k)} disabled={revoking === k.id}>{revoking === k.id ? "Revoking…" : "Revoke"}</button>
              {:else}
                <button class="btn sm ghost" onclick={() => (confirmRevoke = k.id)}>Revoke</button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      {#if revoked.length}
        <details class="old">
          <summary>{revoked.length} revoked</summary>
          <ul class="keys">
            {#each revoked as k (k.id)}
              <li class="gone">
                <div class="kinfo">
                  <span class="k1"><b>{k.name}</b><code>{k.prefix}…</code></span>
                  <span class="k2">Revoked {stamp(k.revoked_at)}</span>
                </div>
              </li>
            {/each}
          </ul>
        </details>
      {/if}
    </section>

    <section class="block" aria-labelledby="connect">
      <h2 id="connect" class="h2">Connect an agent</h2>
      <p class="muted small">
        Orb Cut Lite speaks MCP at <code>{MCP_URL}</code>. Your agent gets the same tools as the Agent panel: read cuts, look at frames,
        edit the timeline, export.{created ? " The commands below include your new key." : ""}
      </p>
      <div class="seg tabs" role="group" aria-label="Agent">
        {#each snippets as s (s.id)}
          <button aria-pressed={tab === s.id} onclick={() => (tab = s.id)}>{s.label}</button>
        {/each}
      </div>
      <div class="code">
        <pre><code>{snippet.code}</code></pre>
        <span class="cc"><CopyButton text={snippet.code} /></span>
      </div>
      <p class="faint small">{snippet.note}</p>
    </section>

    <section class="block" aria-labelledby="cli">
      <h2 id="cli" class="h2">Command line</h2>
      <p class="muted small">
        <code>ocl</code> signs in with a key from this page, then lists cuts, uploads, edits, asks the agent and exports from your terminal.
        <code>ocl serve</code> runs the whole editor on your own machine.
      </p>
      <div class="code">
        <pre><code>{installSteps}</code></pre>
        <span class="cc"><CopyButton text={installCmd} /></span>
      </div>
      <p class="faint small">
        On a Mac with Homebrew it installs the <code>orb-cut-lite</code> formula and needs <code>gh</code> signed in (the release is private).
        Elsewhere it unpacks into <code>~/.local</code>. <code>ocl mcp</code> prints the agent setup above with your key.
      </p>
    </section>

    {#if !desktop.info}
      <section class="getmac" aria-label="Orb Cut Lite for Mac">
        <span class="muted">Orb Cut Lite for Mac: the editor as a Mac app, signed in from this browser.</span>
        <a href={MAC_APP_URL} target="_blank" rel="noopener">Get the Mac app</a>
      </section>
    {/if}
  </main>
</div>

<style>
  .intro {
    margin: 8px 0 24px;
    color: var(--text-2);
    line-height: 1.55;
    max-width: 66ch;
  }
  code {
    font-family: var(--font-mono);
    font-size: 0.92em;
  }
  .intro code,
  .muted code {
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--raised-2);
    color: var(--text);
  }
  .block {
    margin-top: 30px;
    display: grid;
    gap: 10px;
  }
  .h2 {
    font-size: var(--t-lg);
    font-weight: 620;
    letter-spacing: -0.01em;
  }
  .small {
    font-size: var(--t-sm);
    line-height: 1.5;
  }
  .create {
    display: flex;
    gap: 8px;
  }
  .create .input {
    flex: 1;
    min-width: 0;
  }
  .secret {
    display: grid;
    gap: 10px;
    padding: 14px 16px;
    border-radius: var(--r-md);
    background: var(--raised);
    box-shadow: inset 0 0 0 1px var(--line-strong);
  }
  .s1 {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 10px;
    align-items: baseline;
  }
  .s2 {
    display: flex;
    gap: 8px;
  }
  .s2 .input {
    flex: 1;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: var(--t-sm);
  }
  .done {
    justify-self: start;
  }
  .keys {
    list-style: none;
    margin: 0;
    padding: 0;
    border-radius: var(--r-md);
    box-shadow: inset 0 0 0 1px var(--line-strong);
    overflow: hidden;
  }
  .keys li {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 11px 12px 11px 14px;
    border-top: 1px solid var(--line);
  }
  .keys li:first-child {
    border-top: 0;
  }
  .kinfo {
    flex: 1;
    min-width: 0;
    display: grid;
    gap: 2px;
  }
  .k1 {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
  }
  .k1 b {
    font-weight: 560;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .k1 code {
    color: var(--text-3);
    font-size: var(--t-xs);
  }
  .k2 {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .mac {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px 14px;
    margin-top: 6px;
    padding: 12px 14px;
    border-radius: var(--r-md);
    background: var(--raised);
    color: var(--text-2);
    font-size: var(--t-sm);
    line-height: 1.5;
  }
  .mac p {
    flex: 1;
    min-width: 240px;
  }
  .keys li.mine {
    background: var(--raised);
  }
  .tag {
    flex: none;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--raised-2);
    color: var(--text-2);
    font-size: var(--t-xs);
    font-weight: 550;
  }
  .getmac {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px 12px;
    margin-top: 40px;
    padding-top: 16px;
    border-top: 1px solid var(--line);
    font-size: var(--t-sm);
  }
  .getmac a {
    color: var(--text);
  }
  .rq {
    font-size: var(--t-sm);
    color: var(--text-2);
  }
  .gone {
    opacity: 0.7;
  }
  .old summary {
    cursor: default;
    font-size: var(--t-sm);
    color: var(--text-3);
    padding: 4px 0 8px;
  }
  .tabs {
    width: max-content;
    max-width: 100%;
  }
  .code {
    position: relative;
    border-radius: var(--r-md);
    background: var(--bg-sunken);
    box-shadow: inset 0 0 0 1px var(--line-strong);
  }
  pre {
    margin: 0;
    padding: 14px 16px;
    padding-right: 104px;
    font-family: var(--font-mono);
    font-size: 12.5px;
    line-height: 1.6;
    color: var(--text);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .cc {
    position: absolute;
    top: 8px;
    right: 8px;
  }
  @media (max-width: 640px) {
    .page-inner {
      padding: 20px 16px 48px;
    }
    .create {
      flex-direction: column;
    }
  }
</style>
