<script lang="ts">
  import { setClips } from "../../../../shared/model";
  import type { Clip, Generator, TitleAlign, TitleGenerator } from "../../../../shared/model/types";
  import { TITLE_SIZE } from "../../lib/preview";
  import type { BayController } from "../controller.svelte";
  import Num from "./Num.svelte";
  import Row from "./Row.svelte";

  let { ctl }: { ctl: BayController } = $props();

  const c = $derived(ctl.doc.clips.find((x) => x.id === ctl.sel.clips[0]) as Clip | undefined);
  const g = $derived(c?.generator ?? null);
  const ro = $derived(!ctl.canEdit || (c ? !!ctl.trackOf(c)?.locked : true));

  function patch(p: Record<string, unknown>, coalesce = "generator") {
    if (!c || !g) return;
    const next = { ...g, ...p } as Generator;
    ctl.commit(setClips(ctl.doc, [c.id], { generator: next }, g.kind === "title" ? "Edit title" : "Edit generator", { coalesce: `${coalesce}:${c.id}` }));
  }
  function style(p: Record<string, unknown>) {
    const t = g as TitleGenerator;
    patch({ style: { ...(t.style ?? {}), ...p } }, "style");
  }

  const ALIGNS: { id: TitleAlign; label: string }[] = [
    { id: "center", label: "Center" },
    { id: "lower_third", label: "Lower third" },
    { id: "top", label: "Top" },
  ];
  const SWATCHES = ["#ffffff", "#0f1115", "#6ec1ff", "#f2c14e", "#5bbe8a", "#5b8def", "#e06c8c"]; // Orb Cut Lite: no brand orange swatch

  let text = $state("");
  let sub = $state("");
  $effect(() => {
    if (g?.kind === "title") {
      text = (g as TitleGenerator).text ?? "";
      sub = (g as TitleGenerator).subtitle ?? "";
    }
  });
</script>

{#if c && g}
  {#if g.kind === "title"}
    {@const t = g as TitleGenerator}
    <div class="grid">
      <label class="field">
        <span>Text</span>
        <textarea
          class="input ta"
          rows="2"
          bind:value={text}
          disabled={ro}
          oninput={() => patch({ text })}
          onkeydown={(e) => e.stopPropagation()}
        ></textarea>
      </label>
      <label class="field">
        <span>Subtitle</span>
        <input class="input" bind:value={sub} placeholder="Optional" disabled={ro} oninput={() => patch({ subtitle: sub })} onkeydown={(e) => e.stopPropagation()} />
      </label>
      <Row label="Layout" hint="The title's look: centred, a caption at the top, or a lower third (move it with Position in the Clip panel)">
        <div class="seg" role="group" aria-label="Title layout">
          {#each ALIGNS as a (a.id)}
            <button aria-pressed={(t.align ?? "center") === a.id} disabled={ro} onclick={() => patch({ align: a.id }, "align")}>{a.label}</button>
          {/each}
        </div>
      </Row>
      <Num label="Size" value={Number(t.style?.size ?? TITLE_SIZE)} min={12} max={240} step={2} unit="px" disabled={ro} onchange={(v) => style({ size: v })} />
      <Row label="Color">
        <div class="sw">
          {#each SWATCHES as s (s)}
            <button class="chip" class:on={(t.style?.color ?? "#ffffff").toLowerCase() === s} style:background={s} disabled={ro} onclick={() => style({ color: s })} aria-label="Text color {s}"></button>
          {/each}
          <input type="color" value={String(t.style?.color ?? "#ffffff")} disabled={ro} oninput={(e) => style({ color: (e.currentTarget as HTMLInputElement).value })} aria-label="Custom text color" />
        </div>
      </Row>
      <Row label="Backing">
        <div class="seg" role="group" aria-label="Backing">
          <button aria-pressed={!t.style?.bg} disabled={ro} onclick={() => style({ bg: undefined })}>None</button>
          <button aria-pressed={!!t.style?.bg} disabled={ro} onclick={() => style({ bg: "rgba(0,0,0,0.55)" })}>Shade</button>
        </div>
      </Row>
    </div>
  {:else if g.kind === "solid"}
    <div class="grid">
      <Row label="Color">
        <div class="sw">
          {#each SWATCHES as s (s)}
            <button class="chip" class:on={String((g as { color?: string }).color).toLowerCase() === s} style:background={s} disabled={ro} onclick={() => patch({ color: s })} aria-label="Color {s}"></button>
          {/each}
          <input type="color" value={String((g as { color?: string }).color ?? "#000000")} disabled={ro} oninput={(e) => patch({ color: (e.currentTarget as HTMLInputElement).value })} aria-label="Custom color" />
        </div>
      </Row>
    </div>
  {:else}
    <p class="faint">{g.kind} generator: no editor registered. Register an inspector for it with <code>registerInspector</code>.</p>
  {/if}
{/if}

<style>
  .grid {
    display: grid;
    gap: 8px;
  }
  .ta {
    height: auto;
    min-height: 56px;
    padding: 8px 10px;
    resize: vertical;
    line-height: 1.4;
    font: inherit;
  }
  .sw {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
  }
  .chip {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    border: 1px solid rgba(255, 255, 255, 0.2);
    padding: 0;
  }
  .chip.on {
    box-shadow:
      0 0 0 2px var(--bg),
      0 0 0 3.5px #fff;
  }
  input[type="color"] {
    width: 24px;
    height: 22px;
    padding: 0;
    border: 0;
    background: none;
  }
  code {
    font-family: var(--font-mono);
    font-size: 11px;
  }
</style>
