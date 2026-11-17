<script lang="ts">
  import { setDocProps } from "../../../../shared/model";
  import { durationLabel } from "../../../../shared/model/time";
  import type { BayController } from "../controller.svelte";
  import { shortcutFor } from "../registry.svelte";
  import Row from "./Row.svelte";

  let { ctl }: { ctl: BayController } = $props();

  const d = $derived(ctl.doc);
  const ro = $derived(!ctl.canEdit);
  const n = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;
  const stats = $derived({
    clips: d.clips.length,
    scenes: d.scenes.length,
    chapters: d.chapters.length,
    markers: d.markers.length,
    media: new Set(d.clips.map((c) => c.media).filter(Boolean)).size,
  });
  const FORMATS = [
    { w: 1920, h: 1080, label: "16:9" },
    { w: 1080, h: 1920, label: "9:16" },
    { w: 1080, h: 1080, label: "1:1" },
  ];
</script>

<div class="grid">
  <dl class="facts">
    <div><dt>Length</dt><dd>{durationLabel(ctl.duration, ctl.fps)}</dd></div>
    <div><dt>Frame rate</dt><dd>{d.fps} fps</dd></div>
    <div><dt>Frame size</dt><dd>{d.width}×{d.height}</dd></div>
    <div><dt>Audio</dt><dd>{(d.sample_rate / 1000).toFixed(1)} kHz</dd></div>
  </dl>
  <Row label="Format">
    <div class="seg" role="group" aria-label="Frame size">
      {#each FORMATS as f (f.label)}
        <button aria-pressed={d.width === f.w && d.height === f.h} disabled={ro} onclick={() => ctl.commit(setDocProps(ctl.doc, { width: f.w, height: f.h }))}>{f.label}</button>
      {/each}
    </div>
  </Row>
  <Row label="Background">
    <input type="color" class="color" value={d.background || "#000000"} disabled={ro} oninput={(e) => ctl.commit(setDocProps(ctl.doc, { background: (e.currentTarget as HTMLInputElement).value }))} aria-label="Background color" />
    <span class="mono">{d.background}</span>
  </Row>
  <p class="sum">
    {#if stats.clips}
      {[n(stats.clips, "clip") + ` from ${n(stats.media, "source")}`, stats.scenes && n(stats.scenes, "scene"), stats.chapters && n(stats.chapters, "chapter"), stats.markers && n(stats.markers, "marker")].filter(Boolean).join(" · ")}
    {:else}
      Nothing on the timeline yet.
    {/if}
  </p>
  <p class="faint tip">Select a clip, scene, chapter or marker to edit it. Press <kbd class="kbd">{shortcutFor("view.help") ?? "?"}</kbd> for shortcuts, <kbd class="kbd">{shortcutFor("view.palette") ?? "⌘K"}</kbd> for every command.</p>
</div>

<style>
  .grid {
    display: grid;
    gap: 10px;
  }
  .facts {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px 12px;
    margin: 0;
    padding: 10px;
    border-radius: 8px;
    background: var(--bg-sunken);
    border: 1px solid var(--line);
  }
  .facts dt {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .facts dd {
    margin: 1px 0 0;
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--text);
  }
  .color {
    width: 28px;
    height: 24px;
    padding: 0;
    border: 0;
    background: none;
  }
  .mono {
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--text-2);
  }
  .sum {
    margin: 0;
    font-size: var(--t-sm);
    color: var(--text-2);
    line-height: 1.5;
  }
  .tip {
    margin: 0;
    font-size: var(--t-sm);
    line-height: 1.6;
  }
</style>
