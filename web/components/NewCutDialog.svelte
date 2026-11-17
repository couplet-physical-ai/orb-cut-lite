<script lang="ts">
  /** New cut: a name, a frame rate and a frame size, written into the cut's first doc. */
  import { emptyDoc } from "../../shared/model/doc";
  import { api, ApiFailure } from "../lib/api";
  import { router } from "../lib/router.svelte";
  import Dialog from "./Dialog.svelte";

  let { onclose }: { onclose: () => void } = $props();

  const RATES = [30, 24, 25, 60] as const;
  const SIZES = [
    { id: "hd", w: 1920, h: 1080, label: "1920×1080", sub: "Landscape HD" },
    { id: "vertical", w: 1080, h: 1920, label: "1080×1920", sub: "Vertical" },
    { id: "uhd", w: 3840, h: 2160, label: "3840×2160", sub: "Landscape 4K" },
  ] as const;

  let name = $state("");
  let fps = $state<number>(30);
  let size = $state<string>("hd");
  let busy = $state(false);
  let error = $state("");

  async function create(e: SubmitEvent) {
    e.preventDefault();
    if (busy) return;
    busy = true;
    error = "";
    const s = SIZES.find((x) => x.id === size) ?? SIZES[0];
    try {
      const cut = await api("POST /api/cuts", { body: { name: name.trim() || "Untitled cut", doc: emptyDoc({ fps, width: s.w, height: s.h }) } });
      router.navigate(`/c/${cut.id}`);
    } catch (err) {
      error = err instanceof ApiFailure ? err.detail : "Couldn't create the cut. Check your connection and try again.";
      busy = false;
    }
  }
</script>

<Dialog title="New cut" width={520} {onclose}>
  <form id="new-cut" class="form" onsubmit={create}>
    <label class="field">
      <span>Name</span>
      <!-- svelte-ignore a11y_autofocus -->
      <input class="input" bind:value={name} placeholder="Untitled cut" maxlength="200" autofocus autocomplete="off" />
    </label>
    <fieldset>
      <legend class="section-label">Frame rate</legend>
      <div class="options cols-4">
        {#each RATES as r (r)}
          <label class="opt center">
            <input type="radio" name="fps" value={r} bind:group={fps} />
            <b>{r} fps</b>
          </label>
        {/each}
      </div>
    </fieldset>
    <fieldset>
      <legend class="section-label">Frame size</legend>
      <div class="options cols-3">
        {#each SIZES as s (s.id)}
          <label class="opt">
            <input type="radio" name="size" value={s.id} bind:group={size} />
            <span class="shape" aria-hidden="true"><span style:aspect-ratio="{s.w} / {s.h}"></span></span>
            <b>{s.label}</b>
            <small>{s.sub}</small>
          </label>
        {/each}
      </div>
    </fieldset>
    {#if error}<p class="note err" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer(close)}
    <span class="faint">You can change these later.</span>
    <span class="spacer"></span>
    <button type="button" class="btn ghost" onclick={close}>Cancel</button>
    <button type="submit" form="new-cut" class="btn primary" disabled={busy}>{busy ? "Creating…" : "Create cut"}</button>
  {/snippet}
</Dialog>

<style>
  .form {
    display: grid;
    gap: 18px;
  }
  fieldset {
    border: 0;
    padding: 0;
    margin: 0;
    min-width: 0;
  }
  .options.cols-4 {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
  .opt.center {
    text-align: center;
    padding: 9px 8px;
  }
  .shape {
    height: 30px;
    display: flex;
    align-items: center;
    margin-bottom: 6px;
  }
  .shape span {
    display: block;
    height: 100%;
    max-width: 54px;
    border-radius: 3px;
    box-shadow: inset 0 0 0 1.5px var(--text-3);
  }
  .opt:has(input:checked) .shape span {
    box-shadow: inset 0 0 0 1.5px var(--text);
  }
</style>
