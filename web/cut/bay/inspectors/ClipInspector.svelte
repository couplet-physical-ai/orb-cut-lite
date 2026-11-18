<script lang="ts">
  import { Draft, setClips, setFades, setOpacity, setSpeed, setTransition, setVolume } from "../../../../shared/model";
  import { durationLabel, timecode } from "../../../../shared/model/time";
  import { clampTransform, layerSize, presetTransform, TRANSFORM_SCALE_MAX, TRANSFORM_SCALE_MIN, type PositionPreset } from "../../../../shared/model/transform";
  import { clipDuration, clipEnd, SPEED_MAX, SPEED_MIN, type Clip, type ClipTransform, type Fit } from "../../../../shared/model/types";
  import type { BayController } from "../controller.svelte";
  import Num from "./Num.svelte";
  import Row from "./Row.svelte";

  let { ctl }: { ctl: BayController } = $props();

  const clips = $derived(ctl.sel.clips.map((id) => ctl.doc.clips.find((c) => c.id === id)).filter((c): c is Clip => !!c));
  const c = $derived(clips[0]);
  const many = $derived(clips.length > 1);
  const ids = $derived(clips.map((x) => x.id));
  const ro = $derived(!ctl.canEdit || clips.some((x) => ctl.trackOf(x)?.locked));
  const media = $derived(c?.media ? ctl.mediaById.get(c.media) : undefined);
  const track = $derived(c ? ctl.trackOf(c) : undefined);
  const isAudio = $derived(track?.kind === "audio" || media?.kind === "audio");
  const hasAudio = $derived(!!c?.media && (isAudio || (media?.kind === "video" && media?.has_audio !== false)));
  const visual = $derived(!isAudio);
  const same = <T,>(f: (x: Clip) => T): T | null => (clips.every((x) => f(x) === f(clips[0])) ? f(clips[0]) : null);
  const fit = $derived(same((x) => x.fit));
  const speed = $derived(same((x) => x.speed));
  const volume = $derived(same((x) => x.volume));
  const opacity = $derived(same((x) => x.opacity));

  const sec = (f: number) => `${(f / ctl.fps).toFixed(2)}s`;
  const parseSec = (s: string) => {
    const v = Number.parseFloat(s);
    return Number.isFinite(v) ? Math.round(v * ctl.fps) : null;
  };
  const db = (v: number) => (v <= 0 ? "−∞ dB" : `${(20 * Math.log10(v)).toFixed(1)} dB`);
  const parseDb = (s: string) => {
    const t = s.replace(/db/i, "").replace("−", "-").trim();
    if (/inf/.test(t)) return 0;
    const v = Number.parseFloat(t);
    return Number.isFinite(v) ? Math.pow(10, v / 20) : null;
  };
  const FITS: { id: Fit; label: string }[] = [
    { id: "cover", label: "Fill" },
    { id: "contain", label: "Fit" },
    { id: "fill", label: "Stretch" },
  ];
  const SPEEDS = [0.25, 0.5, 1, 2, 4];

  // cut-lite (FIXES D1): position + scale of the layer. x/y = where its centre sits (a fraction of
  // the frame, shown as %), scale = a multiple of its fitted size. No transform = full frame.
  const tfOf = (x: Clip): ClipTransform => clampTransform(x.transform ?? null);
  const tf = $derived(c ? tfOf(c) : clampTransform(null));
  const anyTf = $derived(clips.some((x) => x.transform));
  const PRESETS: { id: PositionPreset; label: string }[] = [
    { id: "top_left", label: "Top left" },
    { id: "top", label: "Top" },
    { id: "top_right", label: "Top right" },
    { id: "left", label: "Left" },
    { id: "center", label: "Center" },
    { id: "right", label: "Right" },
    { id: "bottom_left", label: "Bottom left" },
    { id: "bottom", label: "Bottom" },
    { id: "bottom_right", label: "Bottom right" },
  ];
  const sizeOf = (x: Clip) => layerSize(ctl.doc, x, x.media ? ctl.mediaById.get(x.media) : null);
  const presetFor = (x: Clip, p: PositionPreset) => presetTransform(p, { doc: ctl.doc, size: sizeOf(x), scale: tfOf(x).scale });
  const near = (a: ClipTransform, b: ClipTransform) => Math.abs(a.x - b.x) < 0.0015 && Math.abs(a.y - b.y) < 0.0015 && Math.abs(a.scale - b.scale) < 0.0015;
  const activePreset = $derived(c?.transform ? (PRESETS.find((p) => clips.every((x) => x.transform && near(tfOf(x), presetFor(x, p.id))))?.id ?? null) : null);
  /** one undo step setting each selected clip's transform (undefined: back to full frame) */
  function setTransforms(next: (x: Clip) => ClipTransform | undefined, label: string, coalesce?: string) {
    const d = new Draft(ctl.doc);
    for (const x of clips) d.set("clips", x.id, { transform: next(x) });
    const noun = clips.length === 1 ? (c.name ? `“${c.name}”` : "a clip") : `${clips.length} clips`;
    ctl.commit(d.finish("clip.set", label, `${label === "Reset position" ? "reset" : "moved"} ${noun}`, { coalesce: coalesce && `${coalesce}:${ids.join(",")}`, select: { clips: ids } }));
  }
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const parsePct = (s: string) => {
    const v = Number.parseFloat(s.replace("%", ""));
    return Number.isFinite(v) ? v / 100 : null;
  };
  let name = $state("");
  $effect(() => {
    name = c?.name ?? "";
  });
</script>

{#if c}
  <div class="grid">
    {#if !many}
      <label class="field">
        <span>Name</span>
        <input
          class="input"
          bind:value={name}
          placeholder={media?.name ?? "Clip"}
          disabled={ro}
          onkeydown={(e) => (e.stopPropagation(), e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur())}
          onblur={() => name !== (c.name ?? "") && ctl.commit(setClips(ctl.doc, [c.id], { name: name.trim() }, "Rename clip"))}
        />
      </label>
      <dl class="facts">
        <div><dt>Start</dt><dd>{timecode(c.start, ctl.fps)}</dd></div>
        <div><dt>Length</dt><dd>{durationLabel(clipDuration(c), ctl.fps)}</dd></div>
        <div><dt>Track</dt><dd>{track?.name ?? "—"}</dd></div>
        <div><dt>End</dt><dd>{timecode(clipEnd(c), ctl.fps)}</dd></div>
        {#if c.media}
          <div class="wide"><dt>Source{media ? ` · ${media.name}` : ""}</dt><dd>{timecode(c.in, ctl.fps)} – {timecode(c.out, ctl.fps)}</dd></div>
        {/if}
      </dl>
    {/if}

    {#if c.media && !c.generator}
      <h4 class="eyebrow">Speed</h4>
      <div class="seg speeds" role="group" aria-label="Speed">
        {#each SPEEDS as s (s)}
          <button aria-pressed={speed === s} disabled={ro} onclick={() => ctl.commit(setSpeed(ctl.doc, ids, s, { ...ctl.editOpts(), ripple: ctl.rippleFor(clips.map((x) => x.track)) }))}>{s * 100}%</button>
        {/each}
      </div>
      <Num label="Speed" value={(speed ?? c.speed) * 100} min={SPEED_MIN * 100} max={SPEED_MAX * 100} step={5} unit="%" disabled={ro} onchange={(v) => ctl.commit(setSpeed(ctl.doc, ids, v / 100, { ...ctl.editOpts(), ripple: ctl.rippleFor(clips.map((x) => x.track)) }))} />
    {/if}

    {#if visual}
      <h4 class="eyebrow">Picture</h4>
      <Num label="Opacity" value={Math.round((opacity ?? c.opacity) * 100)} min={0} max={100} unit="%" disabled={ro} onchange={(v) => ctl.commit(setOpacity(ctl.doc, ids, v / 100))} />
      {#if c.media && media?.kind !== "audio"}
        <Row label="Framing">
          <div class="seg" role="group" aria-label="Framing">
            {#each FITS as f (f.id)}
              <button aria-pressed={fit === f.id} disabled={ro} onclick={() => ctl.commit(setClips(ctl.doc, ids, { fit: f.id }, "Change framing"))}>{f.label}</button>
            {/each}
          </div>
        </Row>
      {/if}

      <div class="poshead">
        <h4 class="eyebrow">Position</h4>
        {#if anyTf}
          <button class="btn sm ghost reset" disabled={ro} onclick={() => setTransforms(() => undefined, "Reset position")}>Reset</button>
        {/if}
      </div>
      <div class="posrow">
        <div class="pads" role="group" aria-label="Position preset">
          {#each PRESETS as p (p.id)}
            <button
              class="pad"
              aria-label={p.label}
              title={p.label}
              aria-pressed={activePreset === p.id}
              disabled={ro}
              onclick={() => setTransforms((x) => presetFor(x, p.id), "Move to " + p.label.toLowerCase())}
            ><span class="dot"></span></button>
          {/each}
        </div>
        <div class="posnums">
          <Num label="X" value={tf.x} min={0} max={1} step={0.005} format={pct} parse={parsePct} disabled={ro} onchange={(v) => setTransforms((x) => clampTransform({ ...tfOf(x), x: v }), "Move clip", "tf.x")} />
          <Num label="Y" value={tf.y} min={0} max={1} step={0.005} format={pct} parse={parsePct} disabled={ro} onchange={(v) => setTransforms((x) => clampTransform({ ...tfOf(x), y: v }), "Move clip", "tf.y")} />
          <Num label="Scale" value={tf.scale} min={TRANSFORM_SCALE_MIN} max={TRANSFORM_SCALE_MAX} step={0.01} format={(v) => `${Math.round(v * 100)}%`} parse={parsePct} disabled={ro} onchange={(v) => setTransforms((x) => clampTransform({ ...tfOf(x), scale: v }), "Scale clip", "tf.scale")} />
        </div>
      </div>
    {/if}

    {#if hasAudio}
      <h4 class="eyebrow">Audio</h4>
      <Num label="Volume" value={volume ?? c.volume} min={0} max={4} step={0.05} format={db} parse={parseDb} disabled={ro} onchange={(v) => ctl.commit(setVolume(ctl.doc, ids, v))} />
      <input class="slider" type="range" min="0" max="2" step="0.01" value={volume ?? c.volume} disabled={ro} oninput={(e) => ctl.commit(setVolume(ctl.doc, ids, Number((e.currentTarget as HTMLInputElement).value)))} aria-label="Volume" />
    {/if}

    <h4 class="eyebrow">Fades</h4>
    <Num label="Fade in" value={c.fade_in} min={0} max={clipDuration(c)} format={sec} parse={parseSec} disabled={ro} onchange={(v) => ctl.commit(setFades(ctl.doc, ids, { fade_in: v }))} />
    <Num label="Fade out" value={c.fade_out} min={0} max={clipDuration(c)} format={sec} parse={parseSec} disabled={ro} onchange={(v) => ctl.commit(setFades(ctl.doc, ids, { fade_out: v }))} />

    {#if !many}
      <h4 class="eyebrow">Transition in</h4>
      {#if c.transition_in}
        <Row label="Kind">
          <div class="seg" role="group" aria-label="Transition">
            <button aria-pressed={c.transition_in.kind === "crossfade"} disabled={ro} onclick={() => ctl.commit(setTransition(ctl.doc, c.id, { kind: "crossfade", frames: c.transition_in!.frames }, ctl.editOpts()))}>Crossfade</button>
            <button aria-pressed={c.transition_in.kind === "dip_black"} disabled={ro} onclick={() => ctl.commit(setTransition(ctl.doc, c.id, { kind: "dip_black", frames: c.transition_in!.frames }, ctl.editOpts()))}>Dip to black</button>
          </div>
        </Row>
        <Num
          label="Length"
          value={c.transition_in.frames}
          min={1}
          max={600}
          format={sec}
          parse={parseSec}
          disabled={ro}
          onchange={(v) => {
            if (!ctl.commit(setTransition(ctl.doc, c.id, { kind: c.transition_in!.kind, frames: v }, ctl.editOpts()))) ctl.toast("Not enough handle for that length.", "info");
          }}
        />
        <button class="btn sm ghost" disabled={ro} onclick={() => ctl.commit(setTransition(ctl.doc, c.id, null, ctl.editOpts()))}>Remove transition</button>
      {:else}
        {@const prev = ctl.doc.clips.find((p) => p.track === c.track && p.id !== c.id && clipEnd(p) >= c.start && p.start < c.start)}
        {#if prev}
          <div class="row2">
            <button class="btn sm" disabled={ro} onclick={() => ctl.run("clip.crossfade")}>Add crossfade</button>
            <button class="btn sm ghost" disabled={ro} onclick={() => ctl.run("clip.dipBlack")}>Dip to black</button>
          </div>
        {:else}
          <p class="faint note">Butt this clip against another on the same track to add a transition.</p>
        {/if}
      {/if}
    {/if}
  </div>
{/if}

<style>
  .grid {
    display: grid;
    gap: 8px;
  }
  .eyebrow {
    margin: 10px 0 0;
  }
  .facts {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px 12px;
    margin: 4px 0 0;
    padding: 10px;
    border-radius: 8px;
    background: var(--bg-sunken);
    border: 1px solid var(--line);
  }
  .facts div {
    min-width: 0;
  }
  .facts .wide {
    grid-column: 1 / -1;
  }
  .facts .wide dt {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .facts dt {
    font-size: var(--t-xs);
    color: var(--text-3);
  }
  .facts dd {
    margin: 1px 0 0;
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .speeds {
    display: flex;
  }
  .speeds button {
    flex: 1;
    padding: 0 4px;
  }
  .slider {
    width: 100%;
    accent-color: var(--text-2);
  }
  .row2 {
    display: flex;
    gap: 6px;
  }
  .note {
    font-size: var(--t-sm);
    line-height: 1.45;
    margin: 0;
  }
  .poshead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 10px;
  }
  .poshead .eyebrow {
    margin: 0;
  }
  .reset {
    height: 22px;
  }
  .posrow {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 12px;
    align-items: start;
  }
  .pads {
    display: grid;
    grid-template-columns: repeat(3, 26px);
    grid-template-rows: repeat(3, 20px);
    gap: 2px;
    padding: 3px;
    border-radius: 8px;
    background: var(--bg-sunken);
    border: 1px solid var(--line);
  }
  .pad {
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 5px;
    background: transparent;
    cursor: pointer;
  }
  .pad .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-3);
    transition: background-color 120ms var(--ease);
  }
  .pad:hover:not(:disabled) .dot {
    background: var(--text);
  }
  .pad[aria-pressed="true"] {
    background: var(--raised-3);
    box-shadow: var(--shadow-1);
  }
  .pad[aria-pressed="true"] .dot {
    background: var(--text);
  }
  .pad:disabled {
    cursor: default;
    opacity: 0.5;
  }
  .posnums {
    display: grid;
    gap: 4px;
    min-width: 0;
  }
</style>
