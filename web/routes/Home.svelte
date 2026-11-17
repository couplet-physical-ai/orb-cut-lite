<script lang="ts">
  /** Home: the cuts you can open, and New cut. */
  import { onMount } from "svelte";
  import type { CutScope, CutSummary, Me } from "../../shared/protocol";
  import Avatar from "../cut/components/Avatar.svelte";
  import { timeAgo } from "../cut/lib/format";
  import { api, ApiFailure } from "../lib/api";
  import { router } from "../lib/router.svelte";

  let me = $state<Me | null>(null);
  let cuts = $state<CutSummary[] | null>(null);
  let scope = $state<CutScope>("all");
  let error = $state("");
  let creating = $state(false);
  let newName = $state("");
  let showNew = $state(false);
  let nameInput: HTMLInputElement | undefined = $state();

  async function load() {
    error = "";
    try {
      cuts = await api("GET /api/cuts", { query: { scope } });
    } catch (e) {
      error = e instanceof ApiFailure ? e.detail : String(e);
    }
  }

  onMount(async () => {
    try {
      me = await api("GET /api/me");
    } catch (e) {
      error = e instanceof ApiFailure ? e.detail : String(e);
      return;
    }
    await load();
  });

  function setScope(s: CutScope) {
    scope = s;
    cuts = null;
    void load();
  }

  async function create(e: SubmitEvent) {
    e.preventDefault();
    const name = newName.trim() || "Untitled cut";
    creating = true;
    try {
      const cut = await api("POST /api/cuts", { body: { name } });
      router.navigate(`/c/${cut.id}`);
    } catch (err) {
      error = err instanceof ApiFailure ? err.detail : String(err);
    } finally {
      creating = false;
    }
  }

  const duration = (c: CutSummary) => {
    if (!c.duration_frames || !c.fps) return null;
    const s = Math.round(c.duration_frames / c.fps);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };

  $effect(() => {
    if (showNew) nameInput?.focus();
  });
</script>

<div class="page">
  <header class="topbar">
    <a class="brand" href="/">Orb Cut Lite</a>
    <span class="spacer"></span>
    <a class="muted small" href="/settings/keys">API keys</a>
    {#if me}<Avatar email={me.email} name={me.name} picture={me.picture} size={26} />{/if}
  </header>

  <div class="page-inner">
    <div class="head">
      <h1>Cuts</h1>
      <div class="seg" role="group" aria-label="Which cuts">
        <button aria-pressed={scope === "all"} onclick={() => setScope("all")}>All</button>
        <button aria-pressed={scope === "mine"} onclick={() => setScope("mine")}>Mine</button>
        <button aria-pressed={scope === "shared"} onclick={() => setScope("shared")}>Shared with me</button>
      </div>
      <span class="spacer"></span>
      <button class="btn primary" onclick={() => (showNew = !showNew)} disabled={!me}>New cut</button>
    </div>

    {#if showNew}
      <form class="new" onsubmit={create}>
        <input class="input" bind:this={nameInput} bind:value={newName} placeholder="Name of the cut" aria-label="Name of the new cut" maxlength="200" />
        <button class="btn primary" type="submit" disabled={creating}>{creating ? "Creating…" : "Create"}</button>
        <button class="btn ghost" type="button" onclick={() => (showNew = false)}>Cancel</button>
      </form>
    {/if}

    {#if error}
      <p class="err" role="alert">{error}</p>
    {/if}

    {#if cuts === null && !error}
      <p class="muted">Loading…</p>
    {:else if cuts && !cuts.length}
      <p class="muted empty">No cuts here yet. Start one with New cut.</p>
    {:else if cuts}
      <ul class="list" aria-label="Cuts">
        {#each cuts as c (c.id)}
          <li>
            <a class="row" href="/c/{c.id}">
              <span class="name">{c.name}</span>
              <span class="meta muted">
                {#if duration(c)}<span class="mono">{duration(c)}</span> ·{/if}
                {c.role === "owner" ? "Yours" : c.owner.name} · edited {timeAgo(Date.parse(c.updated_at))}
              </span>
              <span class="role">{c.role === "viewer" ? "Can watch" : c.role === "editor" ? "Can edit" : "Owner"}</span>
            </a>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</div>

<style>
  .small {
    font-size: var(--t-sm);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 16px;
    margin-bottom: 18px;
  }
  .head h1 {
    font-size: var(--t-2xl);
  }
  .spacer {
    flex: 1;
  }
  .new {
    display: flex;
    gap: 8px;
    margin-bottom: 18px;
  }
  .new .input {
    flex: 1;
    max-width: 420px;
  }
  .err {
    color: var(--danger);
    margin-bottom: 12px;
  }
  .empty {
    padding: 32px 0;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  .row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 16px;
    padding: 12px 14px;
    border-radius: var(--r-md);
    text-decoration: none;
    color: var(--text);
    background: var(--surface);
  }
  .row:hover {
    background: var(--raised);
  }
  .name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .meta {
    font-size: var(--t-sm);
    white-space: nowrap;
  }
  .role {
    font-size: var(--t-xs);
    color: var(--text-3);
    min-width: 64px;
    text-align: right;
  }
</style>
