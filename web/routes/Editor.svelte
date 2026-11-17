<script lang="ts">
  /**
   * /c/:id: the vendored edit bay on the cut's live Y.Doc (YjsCutSession). The bay mounts once
   * the first sync delivered the doc. `window.ocl = { session }` for QA / agents driving the page
   * (the bay's controller is `window.__orbCutBay`).
   */
  import { onMount } from "svelte";
  import Avatar from "../cut/components/Avatar.svelte";
  import EditBay from "../cut/bay/EditBay.svelte";
  import { api, ApiFailure } from "../lib/api";
  import { YjsCutSession } from "../lib/session.svelte";

  let { id }: { id: string } = $props();

  let session = $state<YjsCutSession | null>(null);
  let error = $state<{ title: string; detail: string } | null>(null);

  onMount(() => {
    let s: YjsCutSession | null = null;
    let cancelled = false;
    (async () => {
      try {
        const [me, cut] = await Promise.all([api("GET /api/me"), api("GET /api/cuts/:id", { params: { id } })]);
        if (cancelled) return;
        s = new YjsCutSession({ cut, me });
        session = s;
        (window as unknown as { ocl?: unknown }).ocl = { session: s };
      } catch (e) {
        const f = e instanceof ApiFailure ? e : null;
        error = f?.status === 404 ? { title: "No such cut", detail: "It was deleted, or it isn't shared with you." } : { title: "Couldn't open the cut", detail: f?.detail ?? String(e) };
      }
    })();
    return () => {
      cancelled = true;
      s?.destroy();
      if ((window as unknown as { ocl?: { session?: unknown } }).ocl?.session === s) delete (window as unknown as { ocl?: unknown }).ocl;
    };
  });

  $effect(() => {
    const name = session?.cut?.name;
    document.title = name ? `${name} · Orb Cut Lite` : "Orb Cut Lite";
  });

  const statusText = $derived.by(() => {
    const st = session?.status;
    return st === "ready" ? "Live" : st === "denied" ? "No access" : st === "offline" ? "Offline" : st === "reconnecting" ? "Reconnecting…" : "Connecting…";
  });
  const people = $derived.by(() => {
    if (!session) return [];
    void session.presence; // re-read when awareness changes
    const seen = new Set<string>();
    return session.participants.filter((p) => !seen.has(p.user.email) && seen.add(p.user.email));
  });
</script>

<div class="editor">
  <header class="topbar">
    <a class="brand" href="/" title="All cuts">Orb Cut Lite</a>
    <span class="sep">/</span>
    <span class="cut-name">{session?.cut?.name ?? ""}</span>
    {#if session && !session.canEdit && session.synced}<span class="badge">View only</span>{/if}
    <span class="spacer"></span>
    <span class="people" aria-label="In this cut now">
      {#each people as p (p.user.email)}
        <span class="person" style:--c={p.user.color}><Avatar email={p.user.email} name={p.user.name} picture={p.user.picture} size={24} title="{p.user.name}{p.user.email === session?.me?.email ? ' (you)' : ''}" /></span>
      {/each}
    </span>
    <span class="status" data-status={session?.status ?? "connecting"}><span class="dot"></span>{statusText}</span>
  </header>

  {#if error}
    <div class="error-box" role="alert">
      <h2>{error.title}</h2>
      <p class="muted">{error.detail} <a href="/">Back to your cuts</a></p>
    </div>
  {:else if session?.status === "denied"}
    <div class="error-box" role="alert">
      <h2>No access</h2>
      <p class="muted">{session.saveError} <a href="/">Back to your cuts</a></p>
    </div>
  {:else if session && session.synced && session.doc}
    <div class="bay-host"><EditBay {session} /></div>
  {:else}
    <p class="loading muted">Opening the cut…</p>
  {/if}
</div>

<style>
  .editor {
    height: 100%;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
  }
  .bay-host {
    min-height: 0;
    display: grid;
  }
  .sep {
    color: var(--text-3);
  }
  .cut-name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 40vw;
  }
  .badge {
    font-size: var(--t-xs);
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--raised-2);
    color: var(--text-2);
  }
  .spacer {
    flex: 1;
  }
  .people {
    display: flex;
    gap: 4px;
  }
  .person {
    display: inline-grid;
    border-radius: 50%;
    box-shadow: 0 0 0 2px var(--c);
  }
  .status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--t-sm);
    color: var(--text-2);
    min-width: 92px;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--text-3);
  }
  .status[data-status="ready"] .dot {
    background: #5bbe8a;
  }
  .status[data-status="offline"] .dot,
  .status[data-status="denied"] .dot {
    background: var(--danger);
  }
  .loading {
    padding: 32px;
  }
</style>
