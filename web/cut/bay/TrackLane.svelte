<script lang="ts">
  import { onMount } from "svelte";
  import { clipDuration, clipEnd, type Clip, type Track } from "../../../shared/model/types";
  import { durationLabel } from "../../../shared/model/time";
  import { clipStateSuffix, pendingOf, type PendingInfo } from "../lib/preview/pending";
  import type { BayController } from "./controller.svelte";
  import { paintLane, sizeCanvas, type PaintClip, CLIP_PAD_Y, LABEL_H } from "./paint";
  import { selectionColors } from "../../lib/presence";

  let { ctl, track, height }: { ctl: BayController; track: Track; height: number } = $props();

  let canvas: HTMLCanvasElement | undefined = $state();
  let cacheRev = $state(0);
  onMount(() => ctl.cache.subscribe(() => cacheRev++));

  const clips = $derived(ctl.view.clips.filter((c) => c.track === track.id).sort((a, b) => a.start - b.start));
  const paintClips: PaintClip[] = $derived.by(() => {
    const out: PaintClip[] = [];
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i];
      const nx = clips[i + 1];
      const end = clipEnd(c);
      const drawEnd = nx && nx.transition_in && nx.start < end ? nx.start : end;
      const media = c.media ? ctl.mediaById.get(c.media) : undefined;
      out.push({ clip: c, drawEnd, missing: !!c.media && !media, color: ctl.clipColor(c, track), media });
    }
    return out;
  });
  /** where each clip's media download is (only the ones not on this computer) */
  const pending = $derived.by(() => {
    const m = new Map<string, { p: PendingInfo; suffix: string }>();
    for (const c of clips) {
      if (!c.media || !ctl.mediaById.has(c.media)) continue;
      const st = ctl.mediaState(c.media);
      const p = pendingOf(st);
      if (p) m.set(c.id, { p, suffix: clipStateSuffix(st) });
    }
    return m;
  });
  // Orb Cut Lite: clips the others have selected, outlined in their colour
  const peerSel = $derived(selectionColors(ctl.presence));
  const margin = $derived(200 / ctl.zoom);
  const f0 = $derived(ctl.scrollPx / ctl.zoom - margin);
  const f1 = $derived((ctl.scrollPx + ctl.laneWidth) / ctl.zoom + margin);
  const visible = $derived(paintClips.filter((p) => p.drawEnd > f0 && p.clip.start < f1));

  $effect(() => {
    if (!canvas) return;
    void cacheRev;
    // a file landing (or its stream appearing) brings its filmstrip/waveform: repaint
    void ctl.mediaRev;
    const ctx = sizeCanvas(canvas, ctl.laneWidth, height);
    if (!ctx) return;
    paintLane(ctx, { zoom: ctl.zoom, scrollPx: ctl.scrollPx, width: ctl.laneWidth, height, fps: ctl.fps }, visible, {
      thumbs: ctl.showThumbs,
      waveforms: ctl.showWaveforms,
      track,
      cache: ctl.cache,
    });
  });

  function label(c: Clip): string {
    if (c.name) return c.name;
    if (c.generator) return String((c.generator as { text?: string }).text || c.generator.kind);
    return (c.media && ctl.mediaById.get(c.media)?.name) || "Clip";
  }

  /** the incoming clip of a transition: its overlap with the previous clip */
  function transitionSpan(c: Clip): { a: number; b: number } | null {
    if (!c.transition_in) return null;
    const prev = clips.find((p) => p.id !== c.id && p.start < c.start && clipEnd(p) > c.start);
    if (!prev) return null;
    return { a: c.start, b: clipEnd(prev) };
  }

  let renameValue = $state("");
  function startRename(node: HTMLInputElement, c: Clip) {
    renameValue = label(c);
    queueMicrotask(() => {
      node.focus();
      node.select();
    });
  }
  function finishRename(c: Clip, save: boolean) {
    if (save && renameValue.trim() && renameValue.trim() !== c.name) ctl.run("clip.setName", { id: c.id, name: renameValue.trim() });
    ctl.renaming = null;
  }
</script>

<div class="lane" class:locked={track.locked} class:hidden={track.hidden || track.muted} data-lanes data-track={track.id} style:height="{height}px">
  <canvas bind:this={canvas} aria-hidden="true"></canvas>
  <div class="clips" style:transform="translateX({-ctl.scrollPx}px)">
    {#each visible as pc (pc.clip.id)}
      {@const c = pc.clip}
      {@const w = (pc.drawEnd - c.start) * ctl.zoom}
      {@const sel = ctl.selClips.has(c.id)}
      {@const tr = transitionSpan(c)}
      {@const pd = pending.get(c.id)}
      {@const ps = sel ? undefined : peerSel.get(c.id)}
      <div
        class="clip"
        class:sel
        class:peer-sel={!!ps}
        style:--ps={ps?.color}
        style:--fc={ctl.flashColor ?? undefined}
        class:flash={ctl.flash.has(c.id)}
        class:missing={pc.missing}
        class:narrow={w < 26}
        style:left="{c.start * ctl.zoom}px"
        style:width="{Math.max(2, w)}px"
        style:--c={pc.color}
        data-clip={c.id}
        data-media-state={pd?.p.retrying ? "retrying" : pd?.p.kind}
        title="{label(c)} · {durationLabel(clipDuration(c), ctl.fps)}{pc.missing ? ' · media removed' : (pd?.suffix ?? '')}{ps ? ` · selected by ${ps.names.join(', ')}` : ''}"
      >
        {#if ctl.renaming?.kind === "clip" && ctl.renaming.id === c.id}
          <input
            class="rename"
            bind:value={renameValue}
            use:startRename={c}
            onpointerdown={(e) => e.stopPropagation()}
            onkeydown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") finishRename(c, true);
              else if (e.key === "Escape") finishRename(c, false);
            }}
            onblur={() => finishRename(c, true)}
            aria-label="Clip name"
          />
        {:else if w > 22}
          <span class="name" style:height="{LABEL_H}px">
            {#if pc.missing}<span class="off">Missing</span>{/if}
            <span class="t">{label(c)}</span>
            {#if c.speed !== 1}<span class="badge">{Math.round(c.speed * 100)}%</span>{/if}
            {#if w > 140}<span class="dur">{durationLabel(clipDuration(c), ctl.fps)}</span>{/if}
          </span>
        {/if}
        {#if pd && (pd.p.kind === "downloading" || pd.p.kind === "queued" || pd.p.kind === "failed")}
          <!-- the download, along the clip's bottom edge: accent fill, dashed while waiting, danger when it failed
               (warn while its next try is scheduled: it heals by itself, R2 MINOR-4) -->
          <span class="dl" data-state={pd.p.retrying ? "retrying" : pd.p.kind} aria-hidden="true">
            {#if pd.p.kind === "downloading"}<span class="fill" class:unknown={pd.p.fraction === null} style:width="{((pd.p.fraction ?? 1) * 100).toFixed(1)}%"></span>{/if}
          </span>
        {/if}
        {#if sel && ctl.canEdit && !track.locked && w > 34}
          <span class="fade in" data-fade="in" data-clip={c.id} style:left="{Math.min(c.fade_in * ctl.zoom, w - 8)}px" title="Fade in: drag"></span>
          <span class="fade out" data-fade="out" data-clip={c.id} style:right="{Math.min(c.fade_out * ctl.zoom, w - 8)}px" title="Fade out: drag"></span>
        {/if}
      </div>
      {#if tr}
        <div
          class="tr"
          class:sel
          style:left="{tr.a * ctl.zoom}px"
          style:width="{Math.max(6, (tr.b - tr.a) * ctl.zoom)}px"
          style:top="{CLIP_PAD_Y + LABEL_H}px"
          data-clip={c.id}
          data-transition={c.id}
          title="{c.transition_in?.kind === 'dip_black' ? 'Dip to black' : 'Crossfade'} · {c.transition_in?.frames}f"
        >
          <svg viewBox="0 0 10 10" preserveAspectRatio="none" aria-hidden="true"><path d="M0 0 L10 10 M0 10 L10 0" /></svg>
        </div>
      {/if}
    {/each}
  </div>
</div>

<style>
  .lane {
    position: relative;
    overflow: hidden;
    border-bottom: 1px solid var(--line);
    background: rgba(255, 255, 255, 0.012);
  }
  .lane.locked {
    background: repeating-linear-gradient(135deg, rgba(255, 255, 255, 0.02) 0 8px, transparent 8px 16px);
  }
  .lane.locked .clips,
  .lane.hidden .clips,
  .lane.hidden canvas,
  .lane.locked canvas {
    opacity: 0.5;
  }
  canvas {
    position: absolute;
    left: 0;
    top: 0;
    pointer-events: none;
  }
  .clips {
    position: absolute;
    inset: 0;
    will-change: transform;
  }
  .clip {
    position: absolute;
    top: 3px;
    bottom: 3px;
    border-radius: 5px;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--c) 60%, rgba(255, 255, 255, 0.25));
    overflow: hidden;
    contain: layout paint;
  }
  .clip.sel {
    box-shadow:
      inset 0 0 0 1.5px #fff,
      0 0 0 1px rgba(0, 0, 0, 0.6);
    z-index: 2;
  }
  /* Orb Cut Lite: someone else's selection, in their colour */
  .clip.peer-sel {
    box-shadow:
      inset 0 0 0 1.5px var(--ps),
      0 0 0 1px rgba(0, 0, 0, 0.5);
    z-index: 1;
  }
  /* Orb Cut Lite: a remote edit flashes in the writer's colour (else the calm indicator blue), no glow */
  .clip.flash {
    animation: flash 1.4s var(--ease);
  }
  @keyframes flash {
    0%,
    40% {
      box-shadow: inset 0 0 0 2px var(--fc, var(--indicate, #7aa2f7));
      background-color: color-mix(in srgb, var(--fc, #7aa2f7) 18%, transparent);
    }
  }
  .clip.missing {
    box-shadow: inset 0 0 0 1px rgba(255, 90, 72, 0.55);
  }
  .clip.sel.missing {
    box-shadow: inset 0 0 0 1.5px #fff;
  }
  .name {
    position: absolute;
    left: 0;
    right: 0;
    top: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 7px;
    font-size: 11px;
    font-weight: 550;
    color: rgba(255, 255, 255, 0.92);
    white-space: nowrap;
    text-shadow: 0 1px 1px rgba(0, 0, 0, 0.45);
    pointer-events: none;
  }
  .name .t {
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .name .dur {
    margin-left: auto;
    font-variant-numeric: tabular-nums;
    color: rgba(255, 255, 255, 0.6);
    font-weight: 500;
  }
  .badge,
  .off {
    flex: none;
    font-size: 9.5px;
    font-weight: 650;
    padding: 0 4px;
    border-radius: 3px;
    line-height: 13px;
    background: rgba(0, 0, 0, 0.35);
    color: #fff;
  }
  .off {
    background: rgba(255, 90, 72, 0.85);
  }
  /* the media's download along the clip's bottom edge (A3 §2.2) */
  .dl {
    position: absolute;
    left: 1px;
    right: 1px;
    bottom: 1px;
    height: 2px;
    border-radius: 1px;
    background: rgba(0, 0, 0, 0.45);
    pointer-events: none;
    overflow: hidden;
  }
  .dl[data-state="queued"] {
    background: repeating-linear-gradient(90deg, rgba(255, 255, 255, 0.5) 0 4px, transparent 4px 8px);
  }
  .dl[data-state="failed"] {
    background: var(--danger);
  }
  .dl[data-state="retrying"] {
    background: var(--warn);
  }
  .dl .fill {
    display: block;
    height: 100%;
    background: var(--accent);
    transition: width 200ms linear;
  }
  .dl .fill.unknown {
    opacity: 0.5;
  }
  .clip[data-media-state="failed"] {
    box-shadow: inset 0 0 0 1px rgba(255, 90, 72, 0.55);
  }
  .clip[data-media-state="retrying"] {
    box-shadow: inset 0 0 0 1px rgba(229, 193, 107, 0.5); /* Orb Cut Lite: --warn gold (was peach) */
  }
  .clip.sel[data-media-state="failed"],
  .clip.sel[data-media-state="retrying"] {
    box-shadow: inset 0 0 0 1.5px #fff;
  }
  @media (prefers-reduced-motion: reduce) {
    .dl .fill {
      transition: none;
    }
  }
  .fade {
    position: absolute;
    top: 1px;
    width: 9px;
    height: 9px;
    margin-left: -4px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 0 0 1.5px rgba(0, 0, 0, 0.55);
    cursor: ew-resize;
    z-index: 3;
  }
  .fade.out {
    margin-left: 0;
    margin-right: -4px;
  }
  .tr {
    position: absolute;
    bottom: 3px;
    border-radius: 3px;
    background: rgba(15, 17, 21, 0.72);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.4);
    z-index: 3;
    overflow: hidden;
  }
  .tr.sel {
    box-shadow: inset 0 0 0 1.5px #fff;
  }
  .tr svg {
    width: 100%;
    height: 100%;
    display: block;
  }
  .tr path {
    stroke: rgba(255, 255, 255, 0.55);
    stroke-width: 0.6;
    vector-effect: non-scaling-stroke;
    fill: none;
  }
  .rename {
    position: absolute;
    left: 3px;
    top: 1px;
    width: calc(100% - 6px);
    min-width: 120px;
    height: 16px;
    font: inherit;
    font-size: 11px;
    border: 0;
    border-radius: 3px;
    padding: 0 4px;
    background: var(--bg-sunken);
    color: var(--text);
    outline: 1.5px solid var(--accent);
    z-index: 5;
  }
</style>
