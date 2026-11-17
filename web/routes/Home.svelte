<script lang="ts">
  /**
   * Home: your cuts / shared with you / everyone's, as cards (name, length, who is on it, when it
   * changed), and New cut. Collaborator avatars come from each cut's member list, fetched for the
   * cards that have more than the owner (the list row only carries the owner and a count).
   */
  import { onMount } from "svelte";
  import { colorFor, renderUrls, type CutScope, type CutSummary, type Member } from "../../shared/protocol";
  import AppHeader from "../components/AppHeader.svelte";
  import NewCutDialog from "../components/NewCutDialog.svelte";
  import PersonAvatar from "../components/PersonAvatar.svelte";
  import BayIcon from "../cut/bay/BayIcon.svelte";
  import { api, ApiFailure, withAs } from "../lib/api";
  import { ago, clockDuration } from "../lib/format";
  import { meStore } from "../lib/me.svelte";

  const SCOPES: { id: CutScope; label: string; empty: string }[] = [
    { id: "mine", label: "Your cuts", empty: "You haven't made a cut yet." },
    { id: "shared", label: "Shared with you", empty: "Nobody has shared a cut with you yet." },
    { id: "all", label: "Everyone", empty: "There are no cuts yet." },
  ];
  const SCOPE_KEY = "ocl.home.scope";

  let scope = $state<CutScope>(readScope());
  let cuts = $state<CutSummary[] | null>(null);
  let error = $state("");
  let showNew = $state(false);
  let members = $state<Record<string, Member[]>>({});
  let now = $state(Date.now());

  function readScope(): CutScope {
    try {
      const s = localStorage.getItem(SCOPE_KEY);
      if (s === "mine" || s === "shared" || s === "all") return s;
    } catch {
      /* private mode */
    }
    return "mine";
  }

  let seq = 0;
  async function load() {
    const n = ++seq;
    error = "";
    try {
      const list = await api("GET /api/cuts", { query: { scope } });
      if (n !== seq) return;
      cuts = list;
      void loadMembers(list);
    } catch (e) {
      if (n !== seq) return;
      cuts = cuts ?? [];
      error = e instanceof ApiFailure ? e.detail : "Couldn't load the cuts. Check your connection.";
    }
  }

  /** the member lists of shared cards, four at a time, first 40 cards */
  async function loadMembers(list: CutSummary[]) {
    const todo = list.filter((c) => (c.member_count ?? 1) > 1 && !members[c.id]).slice(0, 40);
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const c = todo[i++];
        try {
          const ms = await api("GET /api/cuts/:id/members", { params: { id: c.id } });
          members = { ...members, [c.id]: ms };
        } catch {
          /* the card keeps the owner and the count */
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }

  onMount(() => {
    void meStore.load();
    void load();
    const t = setInterval(() => (now = Date.now()), 30_000);
    const vis = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", vis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", vis);
    };
  });

  function setScope(s: CutScope) {
    if (s === scope) return;
    scope = s;
    cuts = null;
    try {
      localStorage.setItem(SCOPE_KEY, s);
    } catch {
      /* private mode */
    }
    void load();
  }

  const scopeInfo = $derived(SCOPES.find((s) => s.id === scope)!);

  function people(c: CutSummary): { email: string; name: string; picture: string | null }[] {
    const list = members[c.id];
    if (list?.length) return list;
    return [c.owner];
  }

  /** the card's picture: the server's poster, else a frame of the cut a little way in */
  function posterOf(c: CutSummary): string | null {
    if (c.poster_url) return withAs(c.poster_url);
    if (!c.duration_frames || !c.fps) return null;
    const f = Math.min(c.duration_frames - 1, Math.round(Math.min(c.duration_frames * 0.15, c.fps * 3)));
    return withAs(`${renderUrls.frame(c.id, Math.max(0, f), 480)}&v=${encodeURIComponent(c.updated_at)}`);
  }

  const ROLE: Record<string, string> = { owner: "Owner", editor: "Can edit", viewer: "Can view" };
</script>

<div class="page">
  <AppHeader />
  <main class="page-inner">
    <div class="head">
      <h1 class="page-title">Cuts</h1>
      <span class="spacer"></span>
      <button class="btn primary" onclick={() => (showNew = true)}><BayIcon name="plus" size={15} />New cut</button>
    </div>

    <div class="scopes seg" role="group" aria-label="Which cuts">
      {#each SCOPES as s (s.id)}
        <button aria-pressed={scope === s.id} onclick={() => setScope(s.id)}>{s.label}</button>
      {/each}
    </div>

    {#if error}<p class="note err" role="alert">{error}</p>{/if}

    {#if cuts === null}
      <ul class="grid" aria-busy="true" aria-label="Loading cuts">
        {#each [0, 1, 2, 3] as i (i)}<li class="card skel"><div class="poster"></div><div class="meta"><span class="bar w60"></span><span class="bar w40"></span></div></li>{/each}
      </ul>
    {:else if cuts.length === 0 && !error}
      <div class="empty">
        <p>{scopeInfo.empty}</p>
        {#if scope !== "shared"}<button class="btn" onclick={() => (showNew = true)}><BayIcon name="plus" size={14} />New cut</button>{/if}
      </div>
    {:else}
      <ul class="grid" aria-label={scopeInfo.label}>
        {#each cuts as c (c.id)}
          {@const ppl = people(c)}
          {@const len = clockDuration(c.duration_frames, c.fps)}
          <li class="card">
            <a href="/c/{c.id}" class="hit" aria-label="Open {c.name}"></a>
            <div class="poster">
              {#if posterOf(c)}
                <img src={posterOf(c)} alt="" loading="lazy" onerror={(e) => ((e.currentTarget as HTMLImageElement).style.display = "none")} />
              {:else}
                <span class="lanes" aria-hidden="true"><i style:width="46%"></i><i style:width="28%" style:margin-left="50%"></i><i style:width="70%" style:margin-left="8%"></i></span>
              {/if}
              {#if len && c.duration_frames}<span class="len num">{len}</span>{/if}
            </div>
            <div class="meta">
              <div class="row1">
                <h2 class="name" title={c.name}>{c.name}</h2>
                {#if c.role !== "owner"}<span class="role">{ROLE[c.role] ?? c.role}</span>{/if}
              </div>
              <div class="row2">
                <span class="stack" aria-label="{ppl.length} {ppl.length === 1 ? 'person' : 'people'}">
                  {#each ppl.slice(0, 4) as p (p.email)}
                    <PersonAvatar email={p.email} name={p.name} picture={p.picture} color={colorFor(p.email)} size={22} ring={false} />
                  {/each}
                  {#if (c.member_count ?? ppl.length) > Math.min(ppl.length, 4)}<span class="more">+{(c.member_count ?? ppl.length) - Math.min(ppl.length, 4)}</span>{/if}
                </span>
                <span class="when" title={new Date(c.updated_at).toLocaleString()}>Edited {ago(c.updated_at, now)}</span>
              </div>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </main>
</div>

{#if showNew}<NewCutDialog onclose={() => (showNew = false)} />{/if}

<style>
  .head {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 18px;
  }
  .scopes {
    margin-bottom: 22px;
    width: max-content;
    max-width: 100%;
  }
  .grid {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
    gap: 18px;
  }
  .card {
    position: relative;
    border-radius: var(--r-md);
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--line-strong);
    overflow: hidden;
    transition:
      box-shadow 140ms var(--ease),
      transform 140ms var(--ease);
  }
  .card:not(.skel):hover {
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.22);
  }
  .card:has(.hit:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .hit {
    position: absolute;
    inset: 0;
    z-index: 2;
    border-radius: inherit;
  }
  .hit:focus-visible {
    outline: none;
  }
  .poster {
    position: relative;
    aspect-ratio: 16 / 9;
    background: var(--bg-sunken);
    display: grid;
    place-items: center;
    overflow: hidden;
  }
  .poster img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: #000;
  }
  .lanes {
    width: 64%;
    display: grid;
    gap: 6px;
    opacity: 0.55;
  }
  .lanes i {
    display: block;
    height: 9px;
    border-radius: 3px;
    background: #2b3a57;
  }
  .lanes i:nth-child(2) {
    background: #2a4a3e;
  }
  .lanes i:nth-child(3) {
    background: #2a2f38;
  }
  .len {
    position: absolute;
    right: 8px;
    bottom: 8px;
    padding: 2px 6px;
    border-radius: 5px;
    background: rgba(8, 9, 12, 0.78);
    color: var(--text);
    font-size: var(--t-xs);
    font-weight: 600;
  }
  .meta {
    display: grid;
    gap: 10px;
    padding: 12px 14px 14px;
  }
  .row1,
  .row2 {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .name {
    flex: 1;
    min-width: 0;
    font-size: var(--t-md);
    font-weight: 600;
    letter-spacing: -0.005em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .role {
    flex: none;
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .stack {
    display: inline-flex;
    align-items: center;
  }
  .stack > :global(.pa) {
    box-shadow: 0 0 0 2px var(--surface);
  }
  .stack > :global(.pa + .pa) {
    margin-left: -6px;
  }
  .more {
    margin-left: 6px;
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .when {
    margin-left: auto;
    font-size: var(--t-xs);
    color: var(--text-3);
    white-space: nowrap;
  }
  .empty {
    display: grid;
    justify-items: start;
    gap: 12px;
    padding: 28px 2px;
    color: var(--text-2);
  }
  .skel .poster {
    background: var(--raised);
  }
  .skel .bar {
    display: block;
    height: 10px;
    border-radius: 4px;
    background: var(--raised-2);
  }
  .w60 {
    width: 60%;
  }
  .w40 {
    width: 40%;
  }
  @media (prefers-reduced-motion: no-preference) {
    .skel {
      animation: pulse 1.4s ease-in-out infinite;
    }
    @keyframes pulse {
      50% {
        opacity: 0.55;
      }
    }
  }
  @media (max-width: 640px) {
    .page-inner {
      padding: 20px 16px 48px;
    }
  }
</style>
