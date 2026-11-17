<script lang="ts">
  import { removeMarkers, setMarker } from "../../../../shared/model";
  import { parseTimecode, timecode } from "../../../../shared/model/time";
  import type { BayController } from "../controller.svelte";
  import Num from "./Num.svelte";
  import Row from "./Row.svelte";

  let { ctl }: { ctl: BayController } = $props();

  const m = $derived(ctl.doc.markers.find((x) => x.id === ctl.sel.markers[0]));
  const ro = $derived(!ctl.canEdit);
  // Orb Cut Lite: no orange among the marker swatches (upstream: "#F0B37A" first, "#FF7212")
  const COLORS = ["#E3C65B", "#6EC1FF", "#5B8DEF", "#5BBE8A", "#E06C8C", "#C77DDB"];
  let name = $state("");
  let input: HTMLInputElement | undefined = $state();
  $effect(() => {
    name = m?.name ?? "";
  });
  $effect(() => {
    if (ctl.renaming?.kind === "marker" && ctl.renaming.id === m?.id && input) {
      input.focus();
      input.select();
      ctl.renaming = null;
    }
  });
</script>

{#if m}
  <div class="grid">
    <label class="field">
      <span>Name</span>
      <input class="input" bind:this={input} bind:value={name} disabled={ro} onkeydown={(e) => (e.stopPropagation(), e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur())} onblur={() => name.trim() && name !== m.name && ctl.commit(setMarker(ctl.doc, m.id, { name: name.trim() }))} />
    </label>
    <Num label="At" value={m.frame} min={0} format={(f) => timecode(f, ctl.fps)} parse={(s) => parseTimecode(s, ctl.fps)} disabled={ro} onchange={(v) => ctl.commit(setMarker(ctl.doc, m.id, { frame: v }))} />
    <Row label="Color">
      <div class="sw">
        {#each COLORS as col (col)}
          <button class="chip" class:on={(m.color ?? COLORS[0]).toLowerCase() === col.toLowerCase()} style:background={col} disabled={ro} onclick={() => ctl.commit(setMarker(ctl.doc, m.id, { color: col }))} aria-label="Marker color {col}"></button>
        {/each}
      </div>
    </Row>
    <div class="row2">
      <button class="btn sm ghost" onclick={() => ctl.seek(m.frame)}>Go to marker</button>
      <button class="btn sm ghost danger" disabled={ro} onclick={() => ctl.commit(removeMarkers(ctl.doc, [m.id]))}>Remove</button>
    </div>
  </div>
{/if}

<style>
  .grid {
    display: grid;
    gap: 8px;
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
  .chip.on {
    box-shadow:
      0 0 0 2px var(--bg),
      0 0 0 3.5px #fff;
  }
  .row2 {
    display: flex;
    gap: 6px;
  }
</style>
