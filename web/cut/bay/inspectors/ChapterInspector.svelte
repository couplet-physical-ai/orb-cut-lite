<script lang="ts">
  /*
   * The chapter inspector: name, colour, scenes, notes.
   * Orb Cut Lite: Orb Studio's "Plays: Film / Live sim" binding (`chapter.ext.live`) is removed;
   * there is no simulator behind a cut here. `chapter.ext` (including any `live` key a Studio doc
   * carries) is preserved untouched by the model.
   */
  import { chapterRange, setChapter, ungroupChapter } from "../../../../shared/model";
  import { durationLabel, timecode } from "../../../../shared/model/time";
  // Orb Cut Lite: CHAPTER_COLORS has no brand orange; a chapter that already carries a colour outside the palette shows it first
  import { WEB_CHAPTER_COLORS, type BayController } from "../controller.svelte";
  import { shortcutFor } from "../registry.svelte";
  import Row from "./Row.svelte";

  /** the palette, with the current colour first when it is a custom one */
  const palette = (list: readonly string[], cur: string) => (cur && !list.some((c) => c.toLowerCase() === cur.toLowerCase()) ? [cur, ...list] : [...list]);

  let { ctl }: { ctl: BayController } = $props();

  const ch = $derived(ctl.doc.chapters.find((c) => c.id === ctl.sel.chapters[0]));
  const range = $derived(ch ? chapterRange(ctl.doc, ch) : null);
  const scenes = $derived(ch ? ch.scenes.map((id) => ctl.doc.scenes.find((s) => s.id === id)).filter((s) => !!s) : []);
  const ro = $derived(!ctl.canEdit);
  let name = $state("");
  let notes = $state("");
  $effect(() => {
    name = ch?.name ?? "";
    notes = ch?.notes ?? "";
  });

</script>

{#if ch}
  <div class="grid">
    <label class="field">
      <span>Name</span>
      <input class="input" bind:value={name} disabled={ro} onkeydown={(e) => (e.stopPropagation(), e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur())} onblur={() => name.trim() && name !== ch.name && ctl.commit(setChapter(ctl.doc, ch.id, { name: name.trim() }))} />
    </label>
    {#if range}<p class="meta">{timecode(range.start, ctl.fps)} · {durationLabel(range.end - range.start, ctl.fps)}</p>{/if}
    <Row label="Color">
      <div class="sw">
        {#each palette(WEB_CHAPTER_COLORS, ch.color) as col (col)}
            {@const on = ch.color.toLowerCase() === col.toLowerCase()}
            <button class="chip" class:on style:background={col} disabled={ro} aria-pressed={on} title={on ? `${col} (current)` : col} onclick={() => ctl.commit(setChapter(ctl.doc, ch.id, { color: col }))} aria-label="Chapter color {col}"></button>
          {/each}
      </div>
    </Row>
    <h4 class="eyebrow">Scenes</h4>
    <ol class="sc">
      {#each scenes as s (s!.id)}
        <li>
          <button onclick={() => (ctl.select({ scenes: [s!.id] }), ctl.seek(s!.start), ctl.revealFrame?.(s!.start, "center"))}>
            <span class="dot" style:background={s!.color}></span>
            <span class="nm">{s!.name}</span>
            <span class="d">{durationLabel(s!.end - s!.start, ctl.fps)}</span>
          </button>
        </li>
      {/each}
    </ol>
    <label class="field">
      <span>Notes</span>
      <textarea class="input ta" rows="3" bind:value={notes} disabled={ro} onkeydown={(e) => e.stopPropagation()} onblur={() => notes !== (ch.notes ?? "") && ctl.commit(setChapter(ctl.doc, ch.id, { notes }))}></textarea>
    </label>
    <div class="row2">
      <button class="btn sm ghost danger" disabled={ro} onclick={() => ctl.commit(ungroupChapter(ctl.doc, [ch.id]))} title="Keeps the scenes ({shortcutFor('chapter.ungroup')})">Ungroup</button>
    </div>
  </div>
{/if}

<style>
  .grid {
    display: grid;
    gap: 8px;
  }
  .meta {
    margin: -2px 0 2px;
    font-size: var(--t-xs);
    color: var(--text-3);
    font-family: var(--font-mono);
  }
  .sw {
    display: flex;
    gap: 5px;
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
  .eyebrow {
    margin: 8px 0 0;
  }
  .sc {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 1px;
  }
  .sc button {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 28px;
    padding: 0 8px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
    font: inherit;
    font-size: var(--t-sm);
    text-align: left;
  }
  .sc button:hover {
    background: var(--hover);
    color: var(--text);
  }
  .nm {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .d {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--text-3);
  }
  .ta {
    height: auto;
    min-height: 56px;
    padding: 8px 10px;
    resize: vertical;
    font: inherit;
  }
  .row2 {
    display: flex;
    gap: 6px;
  }
</style>
