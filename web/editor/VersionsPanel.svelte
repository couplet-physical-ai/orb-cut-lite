<script lang="ts">
  /**
   * The Versions drawer: saved versions (who, when, what), a read-only look at one (its length,
   * contents and what restoring it would change), Restore for editors (confirmed inline); and the
   * Activity feed from the Y.Doc `log` (newest first, people and the agent).
   */
  import { onMount } from "svelte";
  import { describeChange, normalizeDoc, sequenceDuration } from "../../shared/model";
  import type { CutDoc } from "../../shared/model/types";
  import { AGENT_COLOR, AGENT_PERSON, colorFor, type Version, type VersionWithDoc } from "../../shared/protocol";
  import PersonAvatar from "../components/PersonAvatar.svelte";
  import BayIcon from "../cut/bay/BayIcon.svelte";
  import type { BayController } from "../cut/bay/controller.svelte";
  import { activityRows } from "../lib/activity";
  import { api, ApiFailure } from "../lib/api";
  import { ago, clockDuration, frameSpec, stamp } from "../lib/format";
  import type { YjsCutSession } from "../lib/session.svelte";

  let { session, ctl, onclose }: { session: YjsCutSession; ctl: BayController | null; onclose: () => void } = $props();

  const TAB_KEY = "ocl.versions.tab";
  let tab = $state<"versions" | "activity">(readTab());
  let versions = $state<Version[] | null>(null);
  let unavailable = $state<string | null>(null);
  let open = $state<number | null>(null);
  let detail = $state<VersionWithDoc | null>(null);
  let detailError = $state<string | null>(null);
  let confirming = $state<number | null>(null);
  let restoring = $state(false);
  let error = $state<string | null>(null);
  let now = $state(Date.now());

  function readTab(): "versions" | "activity" {
    try {
      return localStorage.getItem(TAB_KEY) === "activity" ? "activity" : "versions";
    } catch {
      return "versions";
    }
  }
  $effect(() => {
    try {
      localStorage.setItem(TAB_KEY, tab);
    } catch {
      /* private mode */
    }
  });

  async function load() {
    try {
      versions = await api("GET /api/cuts/:id/versions", { params: { id: session.cutId } });
      unavailable = null;
    } catch (err) {
      versions = versions ?? [];
      unavailable = err instanceof ApiFailure && err.notImplemented ? "Versions aren't available yet." : "Couldn't load the versions.";
    }
  }

  onMount(() => {
    void load();
    const t = setInterval(() => {
      now = Date.now();
      if (tab === "versions" && document.visibilityState === "visible") void load();
    }, 30_000);
    return () => clearInterval(t);
  });

  async function toggle(v: Version) {
    confirming = null;
    if (open === v.n) {
      open = null;
      return;
    }
    open = v.n;
    detail = null;
    detailError = null;
    try {
      const d = await api("GET /api/cuts/:id/versions/:n", { params: { id: session.cutId, n: v.n } });
      if (open === v.n) detail = d;
    } catch (err) {
      if (open === v.n) detailError = err instanceof ApiFailure ? err.detail : "Couldn't load this version.";
    }
  }

  async function restore(n: number) {
    restoring = true;
    error = null;
    try {
      await api("POST /api/cuts/:id/versions/:n/restore", { params: { id: session.cutId, n } });
      confirming = null;
      open = null;
      ctl?.toast(`Restored version ${n}.`, "ok");
      void load();
    } catch (err) {
      error = err instanceof ApiFailure ? err.detail : "Couldn't restore it.";
    } finally {
      restoring = false;
    }
  }

  const KIND: Record<string, string> = { auto: "Autosave", manual: "Saved", restore: "Restored", import: "Created", save: "Saved", agent: "Agent" };

  const current = $derived(session.doc ? normalizeDoc(session.doc as unknown as CutDoc) : null);
  const facts = $derived.by(() => {
    if (!detail) return null;
    const d = normalizeDoc(detail.doc);
    // what changed since this version (past tense, like the activity feed)
    const change = current ? describeChange(d, current) : "";
    return {
      length: clockDuration(sequenceDuration(d), d.fps) ?? "0:00",
      spec: frameSpec(d.width, d.height, d.fps),
      counts: [`${d.clips.length} ${d.clips.length === 1 ? "clip" : "clips"}`, `${d.scenes.length} ${d.scenes.length === 1 ? "scene" : "scenes"}`, `${d.chapters.length} ${d.chapters.length === 1 ? "chapter" : "chapters"}`].join(" · "),
      change,
    };
  });

  const rows = $derived(activityRows(session.log, { limit: 200 }));
  const capitalize = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
</script>

<section class="vp" aria-label="Versions and activity">
  <header class="ph">
    <div class="seg" role="group" aria-label="Show">
      <button aria-pressed={tab === "versions"} onclick={() => (tab = "versions")}>Versions</button>
      <button aria-pressed={tab === "activity"} onclick={() => (tab = "activity")}>Activity</button>
    </div>
    <span class="spacer"></span>
    <button class="qbtn icon" onclick={onclose} aria-label="Close"><BayIcon name="x" size={15} /></button>
  </header>

  <div class="scroll">
    {#if tab === "versions"}
      {#if unavailable}<p class="note">{unavailable}</p>{/if}
      {#if error}<p class="note err" role="alert">{error}</p>{/if}
      {#if versions === null}
        <p class="empty">Loading…</p>
      {:else if !versions.length && !unavailable}
        <p class="empty">No versions yet. A version is kept every minute or so while people edit, and when the last editor leaves.</p>
      {:else}
        <ol class="vlist">
          {#each versions as v (v.n)}
            <li class:open={open === v.n}>
              <button class="vrow" onclick={() => toggle(v)} aria-expanded={open === v.n}>
                {#if v.by && v.by.email === AGENT_PERSON.email}
                  <PersonAvatar email={v.by.email} name="Agent" color={AGENT_COLOR} agent size={24} ring={false} title="" />
                {:else if v.by}
                  <PersonAvatar email={v.by.email} name={v.by.name} picture={v.by.picture} color={colorFor(v.by.email)} size={24} ring={false} title="" />
                {:else}
                  <span class="sys"><BayIcon name="clock" size={13} /></span>
                {/if}
                <span class="vt">
                  <span class="v1"><b>Version {v.n}</b><span class="kind">{KIND[v.kind ?? ""] ?? ""}</span></span>
                  <span class="v2" title={v.summary}>{v.summary || "No changes noted"}</span>
                  <span class="v3" title={new Date(v.created_at).toLocaleString()}>{v.by ? `${v.by.email === AGENT_PERSON.email ? "Agent" : v.by.name.split(" ")[0]} · ` : ""}{stamp(v.created_at)}</span>
                </span>
              </button>
              {#if open === v.n}
                <div class="vd">
                  {#if detailError}
                    <p class="note err">{detailError}</p>
                  {:else if !facts}
                    <p class="faint small">Loading…</p>
                  {:else}
                    <dl>
                      <dt>Length</dt><dd class="num">{facts.length}</dd>
                      <dt>Format</dt><dd>{facts.spec}</dd>
                      <dt>Contents</dt><dd>{facts.counts}</dd>
                      <dt>Since then</dt><dd>{facts.change ? capitalize(facts.change) : "No changes: it matches the cut now"}</dd>
                    </dl>
                    {#if session.canEdit}
                      {#if confirming === v.n}
                        <div class="confirm" role="alertdialog" aria-label="Restore version {v.n}">
                          <p>Everyone's timeline changes to version {v.n} at once. The restore is saved as a new version.</p>
                          <div class="cb">
                            <button class="btn sm ghost" onclick={() => (confirming = null)}>Cancel</button>
                            <button class="btn sm primary" onclick={() => restore(v.n)} disabled={restoring}>{restoring ? "Restoring…" : `Restore version ${v.n}`}</button>
                          </div>
                        </div>
                      {:else}
                        <button class="btn sm" onclick={() => (confirming = v.n)} disabled={!facts.change}>Restore…</button>
                      {/if}
                    {/if}
                  {/if}
                </div>
              {/if}
            </li>
          {/each}
        </ol>
      {/if}
    {:else}
      {#if !rows.length}
        <p class="empty">Edits show here as people and the agent make them.</p>
      {:else}
        <ol class="alist">
          {#each rows as r (r.id)}
            <li>
              {#if r.kind === "agent"}
                <PersonAvatar email={r.by} name="Agent" color={AGENT_COLOR} agent size={22} ring={false} title="" />
              {:else}
                <PersonAvatar email={r.by} name={r.name} color={session.people.find((p) => p.email === r.by)?.color ?? colorFor(r.by)} size={22} ring={false} title="" />
              {/if}
              <span class="at">
                <span class="a1"><b>{r.kind === "agent" ? "Agent" : r.name.split(" ")[0]}</b>{r.kind === "agent" && r.on_behalf_of ? ` for ${r.on_behalf_of.split("@")[0].split(/[._-]/)[0]}` : ""} {r.summary}{#if r.count > 1}<span class="x"> ×{r.count}</span>{/if}</span>
                <span class="a2" title={new Date(r.at).toLocaleString()}>{ago(r.at, now)}</span>
              </span>
            </li>
          {/each}
        </ol>
      {/if}
    {/if}
  </div>
</section>

<style>
  .vp {
    height: 100%;
    min-height: 0;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    background: var(--surface);
  }
  .ph {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 44px;
    padding: 0 8px 0 12px;
    border-bottom: 1px solid var(--line);
  }
  .seg button {
    min-width: 76px;
  }
  .scroll {
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 10px 10px 18px;
    display: grid;
    align-content: start;
    gap: 8px;
  }
  .empty {
    padding: 8px 6px;
    color: var(--text-3);
    font-size: var(--t-sm);
    line-height: 1.5;
  }
  .small {
    font-size: var(--t-sm);
  }
  ol {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .vlist {
    display: grid;
    gap: 2px;
  }
  .vlist li {
    border-radius: 9px;
  }
  .vlist li.open {
    background: var(--raised);
  }
  .vrow {
    width: 100%;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 9px 8px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
  }
  .vrow:hover {
    background: var(--hover);
  }
  .sys {
    width: 24px;
    height: 24px;
    flex: none;
    display: grid;
    place-items: center;
    border-radius: 50%;
    background: var(--raised-2);
    color: var(--text-3);
  }
  .vt {
    min-width: 0;
    flex: 1;
    display: grid;
    gap: 2px;
  }
  .v1 {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-size: var(--t-base);
  }
  .v1 b {
    font-weight: 600;
  }
  .kind {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .v2 {
    font-size: var(--t-sm);
    color: var(--text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .v3 {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .vd {
    display: grid;
    gap: 10px;
    padding: 2px 10px 12px 42px;
  }
  dl {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 4px 12px;
    margin: 0;
    font-size: var(--t-sm);
  }
  dt {
    color: var(--text-3);
  }
  dd {
    margin: 0;
    color: var(--text-2);
    overflow-wrap: anywhere;
  }
  .vd > .btn {
    justify-self: start;
  }
  .confirm {
    display: grid;
    gap: 10px;
    padding: 10px 11px;
    border-radius: 8px;
    background: var(--raised-2);
    font-size: var(--t-sm);
    color: var(--text-2);
    line-height: 1.45;
  }
  .cb {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }
  .alist {
    display: grid;
    gap: 1px;
  }
  .alist li {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 7px 6px;
  }
  .at {
    min-width: 0;
    display: grid;
    gap: 1px;
  }
  .a1 {
    font-size: var(--t-sm);
    color: var(--text-2);
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  .a1 b {
    color: var(--text);
    font-weight: 600;
  }
  .x {
    color: var(--text-3);
  }
  .a2 {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
</style>
