<script lang="ts">
  /**
   * Export: a preset (Preview 960 px / Final full size / Master: full size, upload quality), what to render (whole cut, a chapter, or
   * the in/out range), Start; live progress for everyone (the Y.Doc `jobs` entry of the render,
   * else the render row), and the cut's past renders with Download and Copy watch link. Inside
   * Orb Cut Lite for Mac, Download saves into ~/Downloads through the app, with progress.
   */
  import { onMount } from "svelte";
  import { chapterRange } from "../../shared/model";
  import { timecode } from "../../shared/model/time";
  import type { CutDoc } from "../../shared/model/types";
  import type { Render, RenderPreset } from "../../shared/protocol";
  import DesktopDownloadStatus from "../components/DesktopDownloadStatus.svelte";
  import Dialog from "../components/Dialog.svelte";
  import PersonAvatar from "../components/PersonAvatar.svelte";
  import ProgressBar from "../cut/components/ProgressBar.svelte";
  import BayIcon from "../cut/bay/BayIcon.svelte";
  import type { BayController } from "../cut/bay/controller.svelte";
  import { api, ApiFailure, withAs } from "../lib/api";
  import { desktop, exportFileName, type DesktopDownloadHandle } from "../lib/desktop.svelte";
  import { ago, bytes, clockDuration, presetLabel } from "../lib/format";
  import type { YjsCutSession } from "../lib/session.svelte";
  import { renderDone, renderFraction, renderLine, reusedLine } from "../lib/status";
  import { colorFor } from "../../shared/protocol";

  let { session, ctl, onclose }: { session: YjsCutSession; ctl: BayController | null; onclose: () => void } = $props();

  const doc = $derived((ctl?.doc ?? session.doc) as CutDoc | null);
  const fps = $derived(doc?.fps ?? 30);
  const marks = $derived(ctl?.marks ?? { in: null, out: null });
  const hasRange = $derived(marks.in !== null && marks.out !== null && marks.out > marks.in);
  const chapters = $derived(doc?.chapters ?? []);

  let preset = $state<RenderPreset>("preview");
  let what = $state<"whole" | "chapter" | "range">("whole");
  let chapter = $state<string>("");
  let renders = $state<Render[] | null>(null);
  let unavailable = $state<string | null>(null);
  let error = $state<string | null>(null);
  let starting = $state(false);
  let copied = $state<string | null>(null);
  let now = $state(Date.now());

  $effect(() => {
    if (!chapter && chapters.length) chapter = chapters[0].id;
  });
  $effect(() => {
    if (what === "range" && !hasRange) what = "whole";
  });

  let seq = 0;
  async function load() {
    const n = ++seq;
    try {
      const list = await api("GET /api/cuts/:id/renders", { params: { id: session.cutId } });
      if (n !== seq) return;
      renders = list;
      unavailable = null;
    } catch (err) {
      if (n !== seq) return;
      renders = renders ?? [];
      unavailable = err instanceof ApiFailure && err.notImplemented ? "Exporting isn't available yet." : "Couldn't load the exports. Check your connection.";
    }
  }

  onMount(() => {
    void load();
    const t = setInterval(() => (now = Date.now()), 15_000);
    return () => {
      clearInterval(t);
      for (const d of Object.values(downloads)) d.stop();
    };
  });

  /** Mac app downloads by render id (the app keeps downloading when the dialog closes) */
  let downloads = $state<Record<string, DesktopDownloadHandle>>({});

  function desktopDownload(r: Render) {
    if (!r.download_url) return;
    const cur = downloads[r.id];
    if (cur?.busy) return;
    cur?.stop();
    downloads[r.id] = desktop.download(r.download_url, exportFileName(session.cut?.name));
  }

  function onDownloadClick(e: MouseEvent, r: Render) {
    if (!desktop.isDesktop) return; // the web: the browser downloads the link
    e.preventDefault();
    desktopDownload(r);
  }

  const jobs = $derived(new Map(session.jobStates.filter((j) => j.kind === "render").map((j) => [j.id, j])));
  const renderJobsKey = $derived([...jobs.values()].map((j) => `${j.id}:${j.state}`).join(","));
  // a render job appeared or finished: re-read the list
  $effect(() => {
    void renderJobsKey;
    void load();
  });
  const active = $derived((renders ?? []).filter((r) => !renderDone(r)));
  const past = $derived((renders ?? []).filter((r) => renderDone(r)));
  // while one runs, re-read the rows now and then (progress when the jobs map is quiet)
  $effect(() => {
    if (!active.length) return;
    const t = setInterval(() => void load(), 2500);
    return () => clearInterval(t);
  });

  async function start() {
    if (starting || !session.canEdit) return;
    starting = true;
    error = null;
    const body: { preset: RenderPreset; chapter?: string; start?: number; end?: number } = { preset };
    if (what === "chapter" && chapter) body.chapter = chapter;
    if (what === "range" && hasRange) {
      body.start = marks.in!;
      body.end = marks.out!;
    }
    try {
      const r = await api("POST /api/cuts/:id/renders", { params: { id: session.cutId }, body });
      renders = [r, ...(renders ?? []).filter((x) => x.id !== r.id)];
    } catch (err) {
      if (err instanceof ApiFailure && err.notImplemented) unavailable = "Exporting isn't available yet.";
      else error = err instanceof ApiFailure ? err.detail : "Couldn't start the export. Check your connection.";
    } finally {
      starting = false;
    }
  }

  async function cancel(r: Render) {
    try {
      const x = await api("POST /api/renders/:rid/cancel", { params: { rid: r.id } });
      renders = (renders ?? []).map((y) => (y.id === x.id ? x : y));
    } catch (err) {
      error = err instanceof ApiFailure ? err.detail : "Couldn't cancel.";
    }
  }

  async function copyWatch(r: Render) {
    const url = `${location.origin}${r.watch_url || `/w/${r.id}`}`;
    try {
      await navigator.clipboard.writeText(url);
      copied = r.id;
      setTimeout(() => copied === r.id && (copied = null), 1600);
    } catch {
      error = `Watch link: ${url}`;
    }
  }

  function rangeLabel(r: Pick<Render, "chapter" | "start" | "end">): string {
    if (r.chapter) {
      const ch = chapters.find((c) => c.id === r.chapter);
      return ch ? `Chapter: ${ch.name}` : "A chapter";
    }
    if (r.start != null && r.end != null) return `${timecode(r.start, fps)} to ${timecode(r.end, fps)}`;
    return "Whole cut";
  }

  const chapterLen = (id: string) => {
    const ch = doc?.chapters.find((c) => c.id === id);
    if (!doc || !ch) return "";
    const r = chapterRange(doc, ch);
    return r ? clockDuration(r.end - r.start, fps) : "";
  };
  const finalSize = $derived(doc ? `${doc.width}×${doc.height}` : "Full size");
  const previewSize = $derived(doc ? `960×${Math.round((960 * doc.height) / doc.width / 2) * 2}` : "960 px wide");
</script>

<Dialog title="Export" subtitle={session.cut?.name} width={600} {onclose}>
  {#if session.canEdit}
    <fieldset>
      <legend class="section-label">Quality</legend>
      <div class="options cols-3">
        <label class="opt">
          <input type="radio" name="preset" value="preview" bind:group={preset} />
          <b>Preview</b>
          <small>{previewSize} · fast, for review</small>
        </label>
        <label class="opt">
          <input type="radio" name="preset" value="final" bind:group={preset} />
          <b>Final</b>
          <small>{finalSize} · full quality</small>
        </label>
        <label class="opt" title="For uploading to X or YouTube: the most bits and the slowest export">
          <input type="radio" name="preset" value="master" bind:group={preset} />
          <b>Master</b>
          <small>{finalSize} · upload quality, slowest</small>
        </label>
      </div>
    </fieldset>

    <fieldset>
      <legend class="section-label">What</legend>
      <div class="options cols-3">
        <label class="opt">
          <input type="radio" name="what" value="whole" bind:group={what} />
          <b>Whole cut</b>
          <small>{ctl ? clockDuration(ctl.duration, fps) : ""}</small>
        </label>
        <label class="opt">
          <input type="radio" name="what" value="chapter" bind:group={what} disabled={!chapters.length} />
          <b>A chapter</b>
          <small>{chapters.length ? `${chapters.length} in this cut` : "No chapters yet"}</small>
        </label>
        <label class="opt" title={hasRange ? "" : "Set an in point (I) and an out point (O) on the timeline first"}>
          <input type="radio" name="what" value="range" bind:group={what} disabled={!hasRange} />
          <b>In to out</b>
          <small>{hasRange ? clockDuration(marks.out! - marks.in!, fps) : "Mark in and out first"}</small>
        </label>
      </div>
      {#if what === "chapter" && chapters.length}
        <select class="input chsel" bind:value={chapter} aria-label="Chapter">
          {#each chapters as c (c.id)}<option value={c.id}>{c.name}{chapterLen(c.id) ? ` · ${chapterLen(c.id)}` : ""}</option>{/each}
        </select>
      {/if}
    </fieldset>
  {:else}
    <p class="note">Exporting needs editor access. You can watch and download the cut's exports below.</p>
  {/if}

  {#if unavailable}<p class="note">{unavailable}</p>{/if}
  {#if error}<p class="note err" role="alert">{error}</p>{/if}

  {#if active.length}
    <section aria-label="Exporting now">
      <h3 class="section-label">Exporting now</h3>
      <ul class="list">
        {#each active as r (r.id)}
          {@const j = jobs.get(r.id)}
          {@const f = renderFraction(r, j)}
          <li class="live">
            <div class="l1">
              <b>{presetLabel(r.preset)}</b>
              <span class="faint">{rangeLabel(r)}</span>
              <span class="spacer"></span>
              <span class="pct num">{f === null ? "" : `${Math.floor(f * 100)}%`}</span>
              {#if session.canEdit}<button class="qbtn sm" onclick={() => cancel(r)}>Cancel</button>{/if}
            </div>
            <ProgressBar value={f} height={4} label="Export progress" valueText={renderLine(r, j)} />
            <span class="l3">{renderLine(r, j)} · started by {r.by.name.split(" ")[0]}</span>
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  <section aria-label="Past exports">
    <h3 class="section-label">Exports</h3>
    {#if renders === null}
      <p class="faint small">Loading…</p>
    {:else if !past.length}
      <p class="faint small">{unavailable ? "" : "Nothing exported yet."}</p>
    {:else}
      <ul class="list">
        {#each past as r (r.id)}
          <li class="row">
            <PersonAvatar email={r.by.email} name={r.by.name} picture={r.by.picture} color={colorFor(r.by.email)} size={26} ring={false} />
            <div class="info">
              <span class="l1">
                <b>{presetLabel(r.preset)}</b>
                <span class="faint">{[rangeLabel(r), reusedLine(r)].filter(Boolean).join(" · ")}</span>
              </span>
              <span class="l2">
                {#if r.status === "ready"}
                  {[clockDuration(r.duration_frames, r.fps), r.width && r.height ? `${r.width}×${r.height}` : null, bytes(r.size)].filter(Boolean).join(" · ")}
                {:else}
                  <span class:bad={r.status === "failed"}>{renderLine(r)}</span>
                {/if}
                <span class="faint"> · {r.by.name.split(" ")[0]}, {ago(r.finished_at ?? r.created_at, now)}</span>
              </span>
              {#if downloads[r.id]}<DesktopDownloadStatus handle={downloads[r.id]} onretry={() => desktopDownload(r)} />{/if}
            </div>
            {#if r.status === "ready"}
              <div class="acts">
                <a class="qbtn sm" href={r.watch_url || `/w/${r.id}`} target="_blank" rel="noopener">Watch</a>
                <button class="qbtn sm" onclick={() => copyWatch(r)}>{copied === r.id ? "Copied" : "Copy link"}</button>
                {#if r.download_url}<a class="qbtn sm icon" href={withAs(r.download_url)} download title="Download the mp4" aria-label="Download" onclick={(e) => onDownloadClick(e, r)}><BayIcon name="import" size={14} /></a>{/if}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  {#snippet footer(close)}
    <span class="faint small">{session.canEdit ? "Everyone in the cut sees the progress." : ""}</span>
    <span class="spacer"></span>
    <button class="btn ghost" onclick={close}>Close</button>
    {#if session.canEdit}
      <button class="btn primary" onclick={start} disabled={starting || !!unavailable || (what === "chapter" && !chapter)}>{starting ? "Starting…" : "Export"}</button>
    {/if}
  {/snippet}
</Dialog>

<style>
  fieldset {
    border: 0;
    padding: 0;
    margin: 0;
    min-width: 0;
    display: grid;
    gap: 8px;
  }
  .chsel {
    width: 100%;
  }
  .small {
    font-size: var(--t-sm);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 2px;
  }
  .live {
    display: grid;
    gap: 7px;
    padding: 10px 12px;
    border-radius: 9px;
    background: var(--bg-sunken);
  }
  .l1 {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    font-size: var(--t-base);
  }
  .l1 b {
    font-weight: 600;
  }
  .l1 .faint {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pct {
    font-size: var(--t-sm);
    color: var(--text-2);
  }
  .l3 {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 11px;
    padding: 8px 4px;
    border-bottom: 1px solid var(--line);
  }
  .row:last-child {
    border-bottom: 0;
  }
  .info {
    flex: 1;
    min-width: 0;
    display: grid;
    gap: 2px;
  }
  .l2 {
    font-size: var(--t-xs);
    color: var(--text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bad {
    color: #f3b3aa;
  }
  .acts {
    display: flex;
    gap: 2px;
    flex: none;
  }
  .qbtn.sm {
    height: 28px;
    padding: 0 9px;
    font-size: var(--t-sm);
    text-decoration: none;
  }
  .qbtn.sm.icon {
    width: 28px;
    padding: 0;
  }
</style>
