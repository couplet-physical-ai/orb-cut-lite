<script lang="ts">
  import { chapterOfScene, deleteScenes, sceneOrder, setScene, setSceneRange } from "../../../../shared/model";
  import { durationLabel, parseTimecode, timecode } from "../../../../shared/model/time";
  import { SCENE_COLORS } from "../../../../shared/model/types";
  import type { BayController } from "../controller.svelte";
  import { shortcutFor } from "../registry.svelte";
  import Num from "./Num.svelte";
  import Row from "./Row.svelte";

  /** the palette, with the current colour first when it is a custom one */
  const palette = (list: readonly string[], cur: string) => (cur && !list.some((c) => c.toLowerCase() === cur.toLowerCase()) ? [cur, ...list] : [...list]);

  let { ctl }: { ctl: BayController } = $props();

  const scenes = $derived(sceneOrder(ctl.doc).filter((s) => ctl.selScenes.has(s.id)));
  const s = $derived(scenes[0]);
  const many = $derived(scenes.length > 1);
  const ro = $derived(!ctl.canEdit);
  const chapter = $derived(s ? chapterOfScene(ctl.doc, s.id) : null);
  const index = $derived(s ? sceneOrder(ctl.doc).findIndex((x) => x.id === s.id) + 1 : 0);
  const consecutive = $derived.by(() => {
    const order = sceneOrder(ctl.doc).map((x) => x.id);
    const idx = scenes.map((x) => order.indexOf(x.id)).sort((a, b) => a - b);
    return idx.every((v, i) => i === 0 || v === idx[i - 1] + 1);
  });

  let name = $state("");
  let notes = $state("");
  $effect(() => {
    name = s?.name ?? "";
    notes = s?.notes ?? "";
  });
  const tc = (f: number) => timecode(f, ctl.fps);
  const parseTc = (v: string) => parseTimecode(v, ctl.fps);
</script>

{#if s}
  <div class="grid">
    {#if many}
      <p class="lead">{scenes.length} scenes · {durationLabel(scenes.reduce((n, x) => n + x.end - x.start, 0), ctl.fps)}</p>
      <button class="btn sm primary" disabled={ro || !consecutive} onclick={() => ctl.run("chapter.group")} title={consecutive ? `Group into a chapter (${shortcutFor("chapter.group")})` : "Chapters hold consecutive scenes"}>Group into chapter</button>
      {#if !consecutive}<p class="faint note">Chapters hold consecutive scenes. Select scenes that sit next to each other.</p>{/if}
    {:else}
      <label class="field">
        <span>Name</span>
        <input class="input" bind:value={name} disabled={ro} onkeydown={(e) => (e.stopPropagation(), e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur())} onblur={() => name.trim() && name !== s.name && ctl.commit(setScene(ctl.doc, s.id, { name: name.trim() }))} />
      </label>
      <p class="meta">Scene {index}{chapter ? ` · in ${chapter.name}` : ""} · {durationLabel(s.end - s.start, ctl.fps)}</p>
      <Num label="Start" value={s.start} min={0} max={s.end - 1} format={tc} parse={parseTc} disabled={ro} onchange={(v) => ctl.commit(setSceneRange(ctl.doc, s.id, v, s.end)) || ctl.toast("Scenes can't overlap.", "info")} />
      <Num label="End" value={s.end} min={s.start + 1} format={tc} parse={parseTc} disabled={ro} onchange={(v) => ctl.commit(setSceneRange(ctl.doc, s.id, s.start, v)) || ctl.toast("Scenes can't overlap.", "info")} />
      <Row label="Color">
        <div class="sw">
          {#each palette(SCENE_COLORS, s.color) as col (col)}
            {@const on = s.color.toLowerCase() === col.toLowerCase()}
            <button class="chip" class:on style:background={col} disabled={ro} aria-pressed={on} title={on ? `${col} (current)` : col} onclick={() => ctl.commit(setScene(ctl.doc, s.id, { color: col }))} aria-label="Scene color {col}"></button>
          {/each}
        </div>
      </Row>
      <label class="field">
        <span>Notes</span>
        <textarea class="input ta" rows="3" bind:value={notes} disabled={ro} placeholder="What happens here, what to fix…" onkeydown={(e) => e.stopPropagation()} onblur={() => notes !== (s.notes ?? "") && ctl.commit(setScene(ctl.doc, s.id, { notes }))}></textarea>
      </label>
    {/if}
    <div class="row2">
      {#if !many}<button class="btn sm ghost" onclick={() => (ctl.seek(s.start), ctl.revealFrame?.(s.start, "center"))}>Go to scene</button>{/if}
      {#if !many}<button class="btn sm ghost" onclick={() => ((ctl.marks = { in: s.start, out: s.end }), ctl.seek(s.start))} title="Set in/out to this scene">Mark scene</button>{/if}
      <button class="btn sm ghost danger" disabled={ro} onclick={() => ctl.commit(deleteScenes(ctl.doc, scenes.map((x) => x.id)))} title="Removes the scene marker only, not the clips">Remove scene{many ? "s" : ""}</button>
    </div>
  </div>
{/if}

<style>
  .grid {
    display: grid;
    gap: 8px;
  }
  .lead {
    margin: 0;
    font-size: var(--t-md);
    color: var(--text);
  }
  .meta {
    margin: -2px 0 2px;
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .sw {
    display: flex;
    gap: 5px;
    flex-wrap: wrap;
  }
  .chip {
    width: 18px;
    height: 18px;
    border-radius: 50%;
    border: 0;
    padding: 0;
  }
  .chip {
    cursor: pointer;
    box-shadow: inset 0 0 0 1px rgb(0 0 0 / 0.25);
  }
  .chip:disabled {
    cursor: default;
  }
  .chip.on {
    outline: 2px solid var(--text);
    outline-offset: 2px;
  }
  .chip:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .ta {
    height: auto;
    min-height: 64px;
    padding: 8px 10px;
    resize: vertical;
    line-height: 1.4;
    font: inherit;
  }
  .row2 {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    margin-top: 4px;
  }
  .note {
    margin: 0;
    font-size: var(--t-sm);
  }
</style>
