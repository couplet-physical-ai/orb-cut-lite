<script lang="ts">
  import { chapterOfScene, chapterRange, reorderChapter, reorderScene, sceneAt, sceneOrder } from "../../../shared/model";
  import { durationLabel, timecode } from "../../../shared/model/time";
  import type { Chapter, Scene } from "../../../shared/model/types";
  import BayIcon from "./BayIcon.svelte";
  import type { BayController } from "./controller.svelte";
  import { shortcutFor } from "./registry.svelte";

  let { ctl }: { ctl: BayController } = $props();

  type Row = { kind: "chapter"; ch: Chapter; scenes: Scene[] } | { kind: "scene"; s: Scene };
  const order = $derived(sceneOrder(ctl.doc));
  const rows: Row[] = $derived.by(() => {
    const out: Row[] = [];
    const seen = new Set<string>();
    for (const s of order) {
      const ch = chapterOfScene(ctl.doc, s.id);
      if (ch) {
        if (seen.has(ch.id)) continue;
        seen.add(ch.id);
        out.push({ kind: "chapter", ch, scenes: ch.scenes.map((id) => order.find((x) => x.id === id)).filter((x): x is Scene => !!x) });
      } else out.push({ kind: "scene", s });
    }
    return out;
  });
  const here = $derived(sceneAt(ctl.doc, ctl.frame)?.id ?? null);
  const indexOf = $derived(new Map(order.map((s, i) => [s.id, i + 1])));
  let collapsed = $state<Record<string, boolean>>({});

  function clickScene(e: MouseEvent, s: Scene) {
    ctl.select({ scenes: [s.id] }, e.shiftKey || e.metaKey || e.ctrlKey ? "toggle" : "replace");
    if (!e.shiftKey && !e.metaKey && !e.ctrlKey) {
      ctl.seek(s.start);
      ctl.revealFrame?.(s.start, "center");
    }
  }
  function clickChapter(e: MouseEvent, ch: Chapter) {
    ctl.select({ chapters: [ch.id] }, e.shiftKey || e.metaKey || e.ctrlKey ? "toggle" : "replace");
    const r = chapterRange(ctl.doc, ch);
    if (r && !e.shiftKey) {
      ctl.seek(r.start);
      ctl.revealFrame?.(r.start, "center");
    }
  }

  // drag to reorder (HTML5 DnD inside the list)
  let drag = $state<{ kind: "scene" | "chapter"; id: string } | null>(null);
  let over = $state<{ id: string; after: boolean } | null>(null);
  function dragStart(e: DragEvent, kind: "scene" | "chapter", id: string) {
    if (!ctl.canEdit) return e.preventDefault();
    drag = { kind, id };
    e.dataTransfer?.setData("text/plain", id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
  }
  function dragOver(e: DragEvent, id: string) {
    if (!drag) return;
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    over = { id, after: e.clientY > r.top + r.height / 2 };
  }
  function drop(e: DragEvent) {
    e.preventDefault();
    if (!drag || !over) return reset();
    const targetScene = order.find((s) => s.id === over!.id);
    const targetCh = ctl.doc.chapters.find((c) => c.id === over!.id);
    if (drag.kind === "scene") {
      let before: string | null;
      if (targetScene) {
        const i = order.indexOf(targetScene);
        before = over.after ? (order[i + 1]?.id ?? null) : targetScene.id;
      } else if (targetCh) {
        const sc = targetCh.scenes;
        const first = order.findIndex((s) => s.id === sc[0]);
        before = over.after ? (order[first + sc.length]?.id ?? null) : (sc[0] ?? null);
      } else before = null;
      if (before !== drag.id) ctl.commit(reorderScene(ctl.doc, drag.id, before));
    } else {
      // chapters move before/after another chapter (or a loose scene's position)
      const chs = rows.filter((r): r is Extract<Row, { kind: "chapter" }> => r.kind === "chapter").map((r) => r.ch.id);
      let before: string | null = null;
      if (targetCh) before = over.after ? (chs[chs.indexOf(targetCh.id) + 1] ?? null) : targetCh.id;
      else if (targetScene) {
        const ch = chapterOfScene(ctl.doc, targetScene.id);
        before = ch ? (over.after ? (chs[chs.indexOf(ch.id) + 1] ?? null) : ch.id) : null;
      }
      if (before !== drag.id && !ctl.commit(reorderChapter(ctl.doc, drag.id, before), { quiet: true })) ctl.toast("Can't move the chapter there.", "info");
    }
    reset();
  }
  function reset() {
    drag = null;
    over = null;
  }
</script>

<div class="story" ondragend={reset} role="presentation">
  <div class="head">
    <span class="eyebrow">Chapters & scenes</span>
    {#if ctl.canEdit}
      <div class="acts">
        <button class="ib" onclick={() => ctl.run("scene.atPlayhead")} title="Split or add a scene at the playhead (S)" aria-label="Add scene"><BayIcon name="plus" size={14} /></button>
        <button class="ib" onclick={() => ctl.run("scene.auto")} title="Make scenes from the V1 cuts" aria-label="Make scenes from cuts"><BayIcon name="sparkle" size={14} /></button>
        <button class="ib" disabled={ctl.sel.scenes.length < 1} onclick={() => ctl.run("chapter.group")} title="Group selected scenes into a chapter ({shortcutFor('chapter.group')})" aria-label="Group into chapter"><BayIcon name="chapter" size={14} /></button>
      </div>
    {/if}
  </div>
  {#if !rows.length}
    <div class="empty">
      <BayIcon name="scene" size={22} />
      <p>Scenes name the beats of your cut. Press <kbd class="kbd">S</kbd> at a cut point, or make one per V1 clip.</p>
      {#if ctl.canEdit}<button class="btn sm" onclick={() => ctl.run("scene.auto")}>Make scenes from cuts</button>{/if}
    </div>
  {:else}
    <ol class="list" ondrop={drop} ondragover={(e) => drag && e.preventDefault()}>
      {#each rows as r (r.kind === "chapter" ? r.ch.id : r.s.id)}
        {#if r.kind === "chapter"}
          {@const ch = r.ch}
          {@const range = chapterRange(ctl.doc, ch)}
          {@const open = !collapsed[ch.id]}
          <li class="chg" class:sel={ctl.selChapters.has(ch.id)} style:--c={ch.color}>
            <div
              class="row ch"
              class:over-top={over?.id === ch.id && !over.after}
              class:over-bot={over?.id === ch.id && over.after}
              role="button"
              tabindex="0"
              draggable={ctl.canEdit}
              ondragstart={(e) => dragStart(e, "chapter", ch.id)}
              ondragover={(e) => dragOver(e, ch.id)}
              onclick={(e) => clickChapter(e, ch)}
              ondblclick={() => ctl.canEdit && (ctl.renaming = { kind: "chapter", id: ch.id })}
              onkeydown={(e) => e.key === "Enter" && clickChapter(e as unknown as MouseEvent, ch)}
            >
              <button class="tw" onclick={(e) => (e.stopPropagation(), (collapsed = { ...collapsed, [ch.id]: open }))} aria-label={open ? "Collapse" : "Expand"} aria-expanded={open}>
                <BayIcon name={open ? "chevron-down" : "chevron-right"} size={12} />
              </button>
              <span class="bar"></span>
              <span class="nm">{ch.name}</span>
              <span class="d">{range ? durationLabel(range.end - range.start, ctl.fps) : ""}</span>
            </div>
            {#if open}
              <ol class="sub">
                {#each r.scenes as s (s.id)}
                  {@render sceneRow(s, true)}
                {/each}
              </ol>
            {/if}
          </li>
        {:else}
          {@render sceneRow(r.s, false)}
        {/if}
      {/each}
    </ol>
  {/if}
</div>

{#snippet sceneRow(s: Scene, nested: boolean)}
  <li
    class="row sc"
    class:nested
    class:sel={ctl.selScenes.has(s.id)}
    class:here={here === s.id}
    class:over-top={over?.id === s.id && !over.after}
    class:over-bot={over?.id === s.id && over.after}
    style:--c={s.color}
    draggable={ctl.canEdit}
    ondragstart={(e) => dragStart(e, "scene", s.id)}
    ondragover={(e) => dragOver(e, s.id)}
  >
    <button class="sb" onclick={(e) => clickScene(e, s)} ondblclick={() => ctl.canEdit && (ctl.renaming = { kind: "scene", id: s.id })} title={s.notes || s.name}>
      <span class="no">{indexOf.get(s.id)}</span>
      <span class="sw"></span>
      <span class="nm">{s.name}</span>
      <span class="tc">{timecode(s.start, ctl.fps).slice(3, 8)}</span>
      <span class="d">{durationLabel(s.end - s.start, ctl.fps)}</span>
    </button>
  </li>
{/snippet}

<style>
  .story {
    height: 100%;
    min-height: 0;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 10px 8px 14px;
    border-bottom: 1px solid var(--line);
  }
  .acts {
    display: flex;
    gap: 2px;
  }
  .ib {
    width: 26px;
    height: 26px;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
  }
  .ib:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
  }
  .ib:disabled {
    opacity: 0.35;
  }
  .empty {
    display: grid;
    justify-items: center;
    align-content: start;
    gap: 10px;
    padding: 36px 20px;
    text-align: center;
    color: var(--text-3);
  }
  .empty p {
    margin: 0;
    font-size: var(--t-sm);
    line-height: 1.5;
  }
  .list,
  .sub {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .list {
    overflow-y: auto;
    padding: 6px 6px 16px;
  }
  .row {
    position: relative;
  }
  .row.over-top::before,
  .row.over-bot::after {
    content: "";
    position: absolute;
    left: 6px;
    right: 6px;
    height: 2px;
    border-radius: 1px;
    background: var(--indicate, #7aa2f7);
    z-index: 2;
  }
  .row.over-top::before {
    top: -1px;
  }
  .row.over-bot::after {
    bottom: -1px;
  }
  .ch {
    display: flex;
    align-items: center;
    gap: 6px;
    height: 32px;
    padding: 0 8px 0 2px;
    border-radius: 7px;
    font-weight: 650;
    font-size: var(--t-sm);
    color: var(--text);
    cursor: default;
    outline: none;
  }
  .ch:hover {
    background: var(--hover);
  }
  .chg.sel > .ch {
    background: var(--raised-2);
    box-shadow: inset 0 0 0 1px var(--line-strong);
  }
  .tw {
    width: 20px;
    height: 20px;
    display: grid;
    place-items: center;
    border: 0;
    background: transparent;
    color: var(--text-3);
    border-radius: 4px;
  }
  .bar {
    width: 3px;
    height: 14px;
    border-radius: 2px;
    background: var(--c);
  }
  .nm {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .d,
  .tc {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--text-3);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }
  .tc {
    color: var(--text-3);
    opacity: 0.7;
  }
  .sb {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 30px;
    padding: 0 8px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-2);
    font: inherit;
    font-size: var(--t-sm);
    text-align: left;
  }
  .nested .sb {
    padding-left: 30px;
  }
  .sb:hover {
    background: var(--hover);
    color: var(--text);
  }
  .sc.sel .sb {
    background: var(--raised-2);
    color: var(--text);
    box-shadow: inset 0 0 0 1px var(--line-strong);
  }
  .sc.here .no {
    color: var(--accent);
  }
  .no {
    width: 16px;
    text-align: right;
    font-size: 10.5px;
    font-weight: 650;
    color: var(--text-3);
    font-variant-numeric: tabular-nums;
  }
  .sw {
    width: 8px;
    height: 8px;
    border-radius: 2px;
    background: var(--c);
    flex: none;
  }
</style>
