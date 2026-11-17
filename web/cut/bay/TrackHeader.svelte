<script lang="ts">
  import { removeTrack, setTrack } from "../../../shared/model";
  import type { Track } from "../../../shared/model/types";
  import BayIcon from "./BayIcon.svelte";
  import type { BayController } from "./controller.svelte";

  let { ctl, track, height, count }: { ctl: BayController; track: Track; height: number; count: number } = $props();

  const target = $derived(ctl.targetTrack === track.id);
  const isPrimary = $derived(ctl.primaryTrack === track.id);
  let editing = $state(false);
  let value = $state("");

  function toggle(key: "muted" | "locked" | "hidden") {
    ctl.commit(setTrack(ctl.doc, track.id, { [key]: !track[key] }));
  }
  function rename() {
    const v = value.trim();
    editing = false;
    if (v && v !== track.name) ctl.commit(setTrack(ctl.doc, track.id, { name: v }));
  }
  function remove() {
    const name = track.name;
    if (ctl.commit(removeTrack(ctl.doc, track.id)) && count > 0) {
      ctl.toast(`Deleted ${name} and its ${count} clip${count === 1 ? "" : "s"}`, "info", { action: { label: "Undo", run: () => ctl.undo() } });
    }
  }
  const kindIcon = $derived(track.kind === "audio" ? "music" : track.kind === "overlay" ? "type" : "film");
</script>

<div
  class="th"
  class:target
  class:locked={track.locked}
  style:height="{height}px"
  role="button"
  tabindex="-1"
  aria-pressed={target}
  title={target ? `${track.name} is the target track (insert, paste)` : `Make ${track.name} the target track`}
  onclick={() => (ctl.targetTrack = target ? null : track.id)}
  onkeydown={() => {}}
>
  <span class="bar" aria-hidden="true"></span>
  <span class="kind" aria-hidden="true"><BayIcon name={kindIcon} size={13} /></span>
  <span class="lbl">
    {#if editing}
      <!-- svelte-ignore a11y_autofocus -->
      <input
        class="rn"
        bind:value
        autofocus
        onclick={(e) => e.stopPropagation()}
        onkeydown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") rename();
          if (e.key === "Escape") editing = false;
        }}
        onblur={rename}
        aria-label="Track name"
      />
    {:else}
      <span
        class="nm"
        role="textbox"
        tabindex="-1"
        aria-readonly={!ctl.canEdit}
        ondblclick={(e) => {
          e.stopPropagation();
          if (!ctl.canEdit) return;
          value = track.name;
          editing = true;
        }}>{track.name}</span
      >
      {#if isPrimary && ctl.ripple}<span class="mag" title="Ripple editing is on for this track (P)"><BayIcon name="magnet" size={11} /></span>{/if}
    {/if}
  </span>
  <span class="btns">
    {#if track.kind === "audio"}
      <button class="tb" class:on={track.muted} disabled={!ctl.canEdit} onclick={(e) => (e.stopPropagation(), toggle("muted"))} title={track.muted ? "Unmute" : "Mute"} aria-label={track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`} aria-pressed={track.muted}>
        <BayIcon name={track.muted ? "volume-off" : "volume"} size={13} />
      </button>
    {:else}
      <button class="tb" class:on={track.hidden} disabled={!ctl.canEdit} onclick={(e) => (e.stopPropagation(), toggle("hidden"))} title={track.hidden ? "Show" : "Hide"} aria-label={track.hidden ? `Show ${track.name}` : `Hide ${track.name}`} aria-pressed={track.hidden}>
        <BayIcon name={track.hidden ? "eye-off" : "eye"} size={13} />
      </button>
    {/if}
    <button class="tb" class:on={track.locked} disabled={!ctl.canEdit} onclick={(e) => (e.stopPropagation(), toggle("locked"))} title={track.locked ? "Unlock" : "Lock"} aria-label={track.locked ? `Unlock ${track.name}` : `Lock ${track.name}`} aria-pressed={track.locked}>
      <BayIcon name={track.locked ? "lock" : "unlock"} size={13} />
    </button>
    {#if ctl.canEdit && ctl.doc.tracks.length > 1}
      <button class="tb del" onclick={(e) => (e.stopPropagation(), remove())} title="Delete track" aria-label="Delete track {track.name}">
        <BayIcon name="x" size={12} />
      </button>
    {/if}
  </span>
</div>

<style>
  .th {
    position: relative;
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 0 6px 0 12px;
    border-bottom: 1px solid var(--line);
    border-right: 1px solid var(--line-strong);
    background: var(--surface);
    color: var(--text-2);
    font-size: var(--t-sm);
    user-select: none;
    outline: none;
  }
  .th:hover {
    background: #171a20;
  }
  .bar {
    position: absolute;
    left: 0;
    top: 6px;
    bottom: 6px;
    width: 3px;
    border-radius: 0 2px 2px 0;
    background: transparent;
  }
  .target .bar {
    background: var(--accent);
  }
  .target {
    color: var(--text);
  }
  .kind {
    color: var(--text-3);
    display: grid;
  }
  .lbl {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .nm {
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    outline: none;
  }
  .mag {
    color: var(--text-3);
    display: grid;
  }
  .rn {
    width: 100%;
    height: 22px;
    font: inherit;
    font-weight: 600;
    border-radius: 4px;
    border: 1px solid var(--accent-line);
    background: var(--bg-sunken);
    color: var(--text);
    padding: 0 5px;
  }
  .btns {
    display: flex;
    gap: 1px;
    opacity: 0.75;
  }
  .th:hover .btns {
    opacity: 1;
  }
  .tb {
    width: 24px;
    height: 24px;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--text-3);
  }
  .tb:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
  }
  .tb.on {
    color: var(--warn);
  }
  .tb:disabled {
    opacity: 0.4;
  }
  .tb.del {
    opacity: 0;
  }
  .th:hover .tb.del {
    opacity: 1;
  }
  .locked .nm {
    color: var(--text-3);
  }
</style>
