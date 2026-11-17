<script lang="ts">
  import { chapterRange, sceneOrder } from "../../../shared/model";
  import { durationLabel } from "../../../shared/model/time";
  import type { BayController } from "./controller.svelte";
  import { alpha } from "./paint";

  let { ctl, chaptersH, scenesH }: { ctl: BayController; chaptersH: number; scenesH: number } = $props();

  const scenes = $derived(sceneOrder(ctl.view));
  const chapters = $derived(
    ctl.view.chapters
      .map((ch) => ({ ch, r: chapterRange(ctl.view, ch) }))
      .filter((x): x is { ch: (typeof x)["ch"]; r: { start: number; end: number } } => !!x.r),
  );
  const f0 = $derived(ctl.scrollPx / ctl.zoom - 50 / ctl.zoom);
  const f1 = $derived((ctl.scrollPx + ctl.laneWidth) / ctl.zoom + 50 / ctl.zoom);

  let value = $state("");
  function focusSelect(node: HTMLInputElement, init: string) {
    value = init;
    queueMicrotask(() => (node.focus(), node.select()));
  }
  function done(kind: "scene" | "chapter", id: string, save: boolean) {
    if (save && value.trim()) ctl.run(kind === "scene" ? "scene.setName" : "chapter.setName", { id, name: value.trim() });
    ctl.renaming = null;
  }
  const keydown = (kind: "scene" | "chapter", id: string) => (e: KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Enter") done(kind, id, true);
    else if (e.key === "Escape") done(kind, id, false);
  };
</script>

<div class="lane chapters" data-lanes data-area="chapters" style:height="{chaptersH}px">
  <div class="inner" style:transform="translateX({-ctl.scrollPx}px)">
    {#each chapters as { ch, r } (ch.id)}
      {#if r.end > f0 && r.start < f1}
        {@const w = (r.end - r.start) * ctl.zoom}
        <div
          class="blk ch"
          class:sel={ctl.selChapters.has(ch.id)}
          style:left="{r.start * ctl.zoom}px"
          style:width="{w}px"
          style:--c={ch.color || "#8F9BB3"}
          style:background={alpha(ch.color || "#8F9BB3", 0.2)}
          data-chapter={ch.id}
          title="{ch.name} · {ch.scenes.length} scene{ch.scenes.length === 1 ? '' : 's'} · {durationLabel(r.end - r.start, ctl.fps)}"
        >
          {#if ctl.renaming?.kind === "chapter" && ctl.renaming.id === ch.id}
            <input class="rn" use:focusSelect={ch.name} bind:value onkeydown={keydown("chapter", ch.id)} onblur={() => done("chapter", ch.id, true)} onpointerdown={(e) => e.stopPropagation()} aria-label="Chapter name" />
          {:else if w > 24}
            <span class="nm">{ch.name}</span>
          {/if}
        </div>
      {/if}
    {/each}
  </div>
</div>

<div class="lane scenes" data-lanes data-area="scenes" style:height="{scenesH}px">
  <div class="inner" style:transform="translateX({-ctl.scrollPx}px)">
    {#each scenes as s, i (s.id)}
      {#if s.end > f0 && s.start < f1}
        {@const w = (s.end - s.start) * ctl.zoom}
        <div
          class="blk sc"
          class:sel={ctl.selScenes.has(s.id)}
          style:left="{s.start * ctl.zoom}px"
          style:width="{w}px"
          style:--c={s.color || "#8F9BB3"}
          style:background={alpha(s.color || "#8F9BB3", ctl.selScenes.has(s.id) ? 0.34 : 0.22)}
          data-scene={s.id}
          title="{s.name} · {durationLabel(s.end - s.start, ctl.fps)}{s.notes ? `\n${s.notes}` : ''}"
        >
          {#if ctl.renaming?.kind === "scene" && ctl.renaming.id === s.id}
            <input class="rn" use:focusSelect={s.name} bind:value onkeydown={keydown("scene", s.id)} onblur={() => done("scene", s.id, true)} onpointerdown={(e) => e.stopPropagation()} aria-label="Scene name" />
          {:else if w > 30}
            <span class="no">{i + 1}</span><span class="nm">{s.name}</span>
          {/if}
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
    background: var(--bg-sunken);
  }
  .inner {
    position: absolute;
    inset: 0;
    will-change: transform;
  }
  .blk {
    position: absolute;
    top: 3px;
    bottom: 3px;
    border-radius: 4px;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 8px 0 9px;
    overflow: hidden;
    white-space: nowrap;
    font-size: 11px;
    color: var(--text);
    /* Orb Cut Lite: a hairline in the block's colour all round (no coloured left stripe) */
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--c) 55%, transparent);
  }
  .blk.sel {
    box-shadow: inset 0 0 0 1.5px #fff;
  }
  .ch {
    top: 2px;
    bottom: 2px;
    font-weight: 600;
    letter-spacing: 0.01em;
  }
  .nm {
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .no {
    flex: none;
    font-size: 10px;
    font-weight: 650;
    color: var(--text-2);
    font-variant-numeric: tabular-nums;
  }
  .sc .nm {
    font-weight: 550;
  }
  .rn {
    width: 100%;
    min-width: 120px;
    height: 18px;
    font: inherit;
    border: 0;
    border-radius: 3px;
    padding: 0 4px;
    background: var(--bg-sunken);
    color: var(--text);
    outline: 1.5px solid var(--accent);
  }
</style>
