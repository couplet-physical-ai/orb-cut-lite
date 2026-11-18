<script lang="ts">
  /**
   * /w/:rid: watch a finished export. A clean player, the chapters from its manifest (click to
   * jump), and Download (into ~/Downloads through the app inside Orb Cut Lite for Mac). Shows the
   * progress while it is still rendering.
   */
  import { onMount } from "svelte";
  import type { Render } from "../../shared/protocol";
  import AppHeader from "../components/AppHeader.svelte";
  import CopyButton from "../components/CopyButton.svelte";
  import DesktopDownloadStatus from "../components/DesktopDownloadStatus.svelte";
  import ProgressBar from "../cut/components/ProgressBar.svelte";
  import BayIcon from "../cut/bay/BayIcon.svelte";
  import { api, ApiFailure, withAs } from "../lib/api";
  import { desktop, exportFileName, type DesktopDownloadHandle } from "../lib/desktop.svelte";
  import { bytes, clockDuration, stamp } from "../lib/format";
  import { renderDone, renderFraction, renderLine } from "../lib/status";

  let { rid }: { rid: string } = $props();
  let render = $state<Render | null>(null);
  let cutName = $state<string | null>(null);
  let error = $state<{ title: string; detail: string } | null>(null);
  let video: HTMLVideoElement | undefined = $state();
  let t = $state(0);

  async function load() {
    try {
      render = await api("GET /api/renders/:rid", { params: { rid } });
      error = null;
      if (cutName === null) {
        api("GET /api/cuts/:id", { params: { id: render.cut_id } })
          .then((c) => (cutName = c.name))
          .catch(() => (cutName = ""));
      }
    } catch (e) {
      const f = e instanceof ApiFailure ? e : null;
      error = f?.notImplemented
        ? { title: "Watching isn't available yet", detail: "Exports aren't ready on this server yet." }
        : f?.status === 404 || f?.status === 403
          ? { title: "This export isn't available", detail: "It was deleted, or its cut isn't shared with you." }
          : { title: "Couldn't load the export", detail: f?.detail ?? "Check your connection and try again." };
    }
  }

  onMount(() => {
    void load();
    return () => dl?.stop();
  });

  /** the Mac app's download of this export (desktop mode only) */
  let dl = $state<DesktopDownloadHandle | null>(null);

  function desktopDownload() {
    if (!render?.download_url || dl?.busy) return;
    dl?.stop();
    dl = desktop.download(render.download_url, exportFileName(cutName));
  }

  function onDownloadClick(e: MouseEvent) {
    if (!desktop.isDesktop) return; // the web: the browser downloads the link
    e.preventDefault();
    desktopDownload();
  }
  // still rendering: check again now and then
  $effect(() => {
    if (!render || renderDone(render)) return;
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  });
  $effect(() => {
    const n = cutName;
    document.title = n ? `${n} · Orb Cut Lite` : "Watch · Orb Cut Lite";
  });

  const manifest = $derived(render?.manifest ?? null);
  const fps = $derived(manifest?.fps ?? render?.fps ?? 30);
  const chapters = $derived(manifest?.chapters ?? []);
  const scenes = $derived(manifest?.scenes ?? []);
  /** chapters when there are any, else scenes, as the jump list */
  const marks = $derived(chapters.length ? chapters : scenes);
  const here = $derived.by(() => {
    const f = t * fps;
    let id: string | null = null;
    for (const c of marks) if (f >= c.start - 0.5 && f < c.end) id = c.id;
    return id;
  });

  function jump(start: number) {
    if (!video) return;
    video.currentTime = start / fps + 0.001;
    void video.play().catch(() => {});
  }
  const aspect = $derived(render?.width && render?.height ? `${render.width} / ${render.height}` : "16 / 9");
  const watchLink = $derived(typeof location === "undefined" ? "" : `${location.origin}/w/${rid}`);
</script>

<div class="page">
  <AppHeader />
  <main class="wrap">
    {#if error}
      <div class="error-box" role="alert">
        <h2>{error.title}</h2>
        <p class="muted">{error.detail}</p>
      </div>
    {:else if !render}
      <div class="stage skel" style:aspect-ratio="16 / 9"></div>
    {:else}
      <div class="layout" class:solo={!marks.length}>
        <div class="main">
          {#if render.status === "ready" && render.content_url}
            <div class="stage" style:aspect-ratio={aspect}>
              <!-- svelte-ignore a11y_media_has_caption -->
              <video bind:this={video} src={withAs(render.content_url)} controls playsinline preload="metadata" ontimeupdate={() => (t = video?.currentTime ?? 0)}></video>
            </div>
          {:else}
            {@const f = renderFraction(render)}
            <div class="stage pending" style:aspect-ratio={aspect}>
              <div class="pend">
                {#if render.status === "failed" || render.status === "cancelled"}
                  <p>{renderLine(render)}</p>
                {:else}
                  <p>{renderLine(render)}{f !== null ? ` · ${Math.floor(f * 100)}%` : ""}</p>
                  <ProgressBar value={f} height={4} label="Export progress" />
                  <p class="faint small">This page updates when it's ready.</p>
                {/if}
              </div>
            </div>
          {/if}

          <div class="meta">
            <div class="title">
              <h1>{cutName || "Export"}</h1>
              <p class="sub">
                {render.preset === "final" ? "Final" : "Preview"}
                {#if render.chapter && chapters.length === 1}· {chapters[0].name}{/if}
                {#if render.duration_frames && render.fps}· {clockDuration(render.duration_frames, render.fps)}{/if}
                {#if render.width && render.height}· {render.width}×{render.height}{/if}
                {#if render.size}· {bytes(render.size)}{/if}
                · {render.by.name}, {stamp(render.finished_at ?? render.created_at)}
              </p>
            </div>
            <div class="acts">
              {#if cutName}<a class="btn sm ghost" href="/c/{render.cut_id}">Open the cut</a>{/if}
              <CopyButton text={watchLink} label="Copy link" />
              {#if render.download_url}<a class="btn sm primary" href={withAs(render.download_url)} download onclick={onDownloadClick}><BayIcon name="import" size={14} />Download</a>{/if}
            </div>
          </div>
          {#if dl}<div class="dlrow"><DesktopDownloadStatus handle={dl} onretry={desktopDownload} /></div>{/if}
        </div>

        {#if marks.length}
          <aside class="chapters" aria-label={chapters.length ? "Chapters" : "Scenes"}>
            <h2>{chapters.length ? "Chapters" : "Scenes"}</h2>
            <ol>
              {#each marks as c, i (c.id)}
                <li>
                  <button class:here={here === c.id} onclick={() => jump(c.start)} disabled={render.status !== "ready"}>
                    <span class="no num">{i + 1}</span>
                    <span class="sw" style:background={c.color} aria-hidden="true"></span>
                    <span class="cn">{c.name}</span>
                    <span class="ct num">{clockDuration(c.start, fps)}</span>
                  </button>
                </li>
              {/each}
            </ol>
          </aside>
        {/if}
      </div>
    {/if}
  </main>
</div>

<style>
  .wrap {
    max-width: 1280px;
    margin: 0 auto;
    padding: 28px 28px 64px;
  }
  .layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 280px;
    gap: 24px;
    align-items: start;
  }
  .layout.solo {
    grid-template-columns: minmax(0, 1fr);
    max-width: 1080px;
    margin: 0 auto;
  }
  .stage {
    width: 100%;
    max-height: calc(100vh - 220px);
    background: #000;
    border-radius: var(--r-md);
    overflow: hidden;
    display: grid;
    place-items: center;
  }
  .stage video {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: contain;
    background: #000;
  }
  .stage.skel {
    background: var(--raised);
  }
  .stage.pending {
    background: var(--bg-sunken);
    box-shadow: inset 0 0 0 1px var(--line-strong);
  }
  .pend {
    width: min(360px, 80%);
    display: grid;
    gap: 10px;
    text-align: center;
    color: var(--text-2);
  }
  .small {
    font-size: var(--t-sm);
  }
  .meta {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    margin-top: 16px;
    flex-wrap: wrap;
  }
  .title {
    flex: 1;
    min-width: 240px;
  }
  h1 {
    font-size: var(--t-xl);
    font-weight: 650;
    letter-spacing: -0.015em;
    overflow-wrap: anywhere;
  }
  .sub {
    margin-top: 4px;
    font-size: var(--t-sm);
    color: var(--text-3);
  }
  .acts {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .acts .btn {
    gap: 6px;
    text-decoration: none;
  }
  .dlrow {
    margin: 10px 0 0 auto;
    max-width: 420px;
  }
  .chapters {
    border-radius: var(--r-md);
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--line);
    padding: 12px 8px 10px;
    max-height: calc(100vh - 140px);
    overflow-y: auto;
  }
  .chapters h2 {
    font-size: var(--t-sm);
    font-weight: 600;
    color: var(--text-2);
    padding: 0 8px 8px;
  }
  ol {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 1px;
  }
  ol button {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 8px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--t-base);
    text-align: left;
  }
  ol button:hover:not(:disabled) {
    background: var(--hover);
  }
  ol button.here {
    background: var(--raised-2);
  }
  .no {
    width: 16px;
    color: var(--text-3);
    font-size: var(--t-xs);
    text-align: right;
  }
  .sw {
    width: 8px;
    height: 8px;
    border-radius: 2px;
    flex: none;
  }
  .cn {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ct {
    color: var(--text-3);
    font-size: var(--t-xs);
  }
  @media (max-width: 900px) {
    .layout {
      grid-template-columns: minmax(0, 1fr);
    }
    .wrap {
      padding: 16px 14px 48px;
    }
  }
</style>
