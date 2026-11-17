<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { chapterAt, sceneAt } from "../../../shared/model";
  import { durationLabel, timecode } from "../../../shared/model/time";
  import { PreviewEngine } from "../lib/preview";
  import BayIcon from "./BayIcon.svelte";
  import type { BayController } from "./controller.svelte";
  import { shortcutFor } from "./registry.svelte";

  let { ctl }: { ctl: BayController } = $props();

  let host: HTMLDivElement | undefined = $state();
  let srcHost: HTMLDivElement | undefined = $state();
  let engine: PreviewEngine | null = $state.raw(null);
  let src: PreviewEngine | null = $state.raw(null);
  let srcPlaying = $state(false);
  let srcRate = $state(1);
  let srcWaiting = $state(false);
  let box = $state({ x: 0, y: 0, w: 0, h: 0 });
  let safe = $state(false);
  let volume = $state(1);
  /** paused on a frame that is still seeking for over 300 ms (A3 §2.2: the spinner shows then too) */
  let pausedWait = $state(false);
  let pausedWaitTimer: ReturnType<typeof setTimeout> | null = null;
  function notePausedWait(on: boolean) {
    if (!on) {
      if (pausedWaitTimer) clearTimeout(pausedWaitTimer);
      pausedWaitTimer = null;
      pausedWait = false;
    } else if (!pausedWaitTimer && !pausedWait) {
      pausedWaitTimer = setTimeout(() => {
        pausedWaitTimer = null;
        pausedWait = true;
      }, 300);
    }
  }

  // a media's download state or URL changed: slates update, landed files replace them (the paused
  // frame redraws), filmstrips and waveforms that had no URL ask again
  const media = {
    stateOf: (id: string) => ctl.mediaState(id),
    onRetry: (id: string) => ctl.retryMedia(id),
  };

  onMount(() => {
    const e = new PreviewEngine({
      urlFor: (id) => ctl.urlFor(id),
      mediaOf: (id) => ctl.mediaById.get(id),
      ...media,
      onFrame: (f) => {
        if (ctl.peek === null) ctl.frame = f;
        ctl.onPlayhead(f);
      },
      onState: (s) => {
        ctl.playing = s.playing;
        ctl.rate = s.rate;
        ctl.waiting = s.waiting && !s.playing ? false : s.waiting;
        notePausedWait(s.waiting && !s.playing);
      },
    });
    e.attach(host!);
    e.setDoc(ctl.view);
    e.seek(ctl.frame);
    engine = e;
    ctl.engine = e;
    const s = new PreviewEngine({
      urlFor: (id) => ctl.urlFor(id),
      mediaOf: (id) => ctl.mediaById.get(id),
      ...media,
      poolSize: 3,
      onFrame: (f) => {
        if (ctl.source && ctl.source.frame !== f) ctl.source = { ...ctl.source, frame: f };
      },
      onState: (st) => {
        srcPlaying = st.playing;
        srcRate = st.rate;
        srcWaiting = st.waiting && st.playing;
      },
    });
    s.attach(srcHost!);
    src = s;
    ctl.sourceEngine = s;
    const ro = new ResizeObserver(() => measure());
    ro.observe(host!);
    return () => {
      ro.disconnect();
      notePausedWait(false);
      e.destroy();
      s.destroy();
      if (ctl.engine === e) ctl.engine = null;
      if (ctl.sourceEngine === s) ctl.sourceEngine = null;
    };
  });

  function measure() {
    if (!host) return;
    const W = ctl.doc.width;
    const H = ctl.doc.height;
    const hw = host.clientWidth;
    const hh = host.clientHeight;
    const k = Math.min(hw / W, hh / H);
    box = { x: (hw - W * k) / 2, y: (hh - H * k) / 2, w: W * k, h: H * k };
  }
  $effect(() => {
    void ctl.doc.width;
    void ctl.doc.height;
    measure();
  });

  // the timeline doc (or the drag ghost) and the playhead / peek frame
  $effect(() => {
    engine?.setDoc(ctl.view);
  });
  $effect(() => {
    if (!engine) return;
    const f = ctl.peek ?? ctl.frame;
    if (!engine.playing && engine.frame !== f) engine.seek(f);
  });
  $effect(() => {
    if (!engine) return;
    engine.setLoop(ctl.loop);
    const { in: a, out: b } = ctl.marks;
    engine.range = ctl.loop && a !== null && b !== null && b > a ? { start: a, end: b } : null;
  });
  $effect(() => {
    engine?.setMuted(ctl.muted);
    src?.setMuted(ctl.muted);
  });
  $effect(() => {
    void ctl.mediaRev;
    const e = engine;
    const s = src;
    untrack(() => {
      e?.refreshMedia();
      s?.refreshMedia();
      ctl.cache.refresh();
    });
  });
  $effect(() => {
    engine?.setVolume(volume);
    src?.setVolume(volume);
  });

  // source viewer
  const srcMedia = $derived(ctl.source ? ctl.mediaById.get(ctl.source.mediaId) : undefined);
  const srcFrames = $derived(srcMedia ? ctl.mediaFrames(srcMedia) : 0);
  let srcLoaded: string | null = null;
  $effect(() => {
    if (!src || !ctl.source) return;
    if (srcLoaded !== ctl.source.mediaId) {
      srcLoaded = ctl.source.mediaId;
      src.setDoc(ctl.sourceDoc(ctl.source.mediaId));
    }
    if (!src.playing && src.frame !== ctl.source.frame) src.seek(ctl.source.frame);
  });
  $effect(() => {
    // one viewer plays at a time
    if (ctl.viewerMode === "source") engine?.pause();
    else src?.pause();
  });

  const showSource = $derived(ctl.viewerMode === "source" && !!ctl.source);
  const scene = $derived(sceneAt(ctl.doc, ctl.frame));
  const chapter = $derived(chapterAt(ctl.doc, ctl.frame));
  const playing = $derived(showSource ? srcPlaying : ctl.playing);
  const rate = $derived(showSource ? srcRate : ctl.rate);
  const curFrame = $derived(showSource ? (ctl.source?.frame ?? 0) : (ctl.peek ?? ctl.frame));
  const total = $derived(showSource ? srcFrames : ctl.duration);
  const marks = $derived(showSource ? { in: ctl.source?.in ?? null, out: ctl.source?.out ?? null } : ctl.marks);

  function seek(f: number) {
    if (showSource && src && ctl.source) {
      src.seek(f);
      ctl.source = { ...ctl.source, frame: src.frame };
    } else ctl.seek(f);
  }

  function scrubDown(e: PointerEvent) {
    const el = e.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    const at = (cx: number) => Math.round(((cx - r.left) / r.width) * Math.max(1, total));
    (showSource ? src : engine)?.pause();
    seek(at(e.clientX));
    el.setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => seek(at(ev.clientX));
    const fin = () => {
      el.removeEventListener("pointermove", mv);
      el.removeEventListener("pointerup", fin);
    };
    el.addEventListener("pointermove", mv);
    el.addEventListener("pointerup", fin);
  }

  const kb = (id: string, args?: unknown) => shortcutFor(id, args) ?? "";
</script>

<section class="viewer" aria-label="Viewer">
  <header class="vh">
    <div class="seg" role="group" aria-label="Viewer source">
      <button aria-pressed={!showSource} onclick={() => (ctl.viewerMode = "timeline")}>Timeline</button>
      <button class="src-btn" class:named={Boolean(srcMedia)} aria-pressed={showSource} disabled={!ctl.source} onclick={() => (ctl.viewerMode = "source")} title={srcMedia ? srcMedia.name : "Double-click a clip in the media bin"}>
        Source{#if srcMedia}<span class="sn">: {srcMedia.name.replace(/\.[a-z0-9]{2,4}$/i, "")}</span>{/if}
      </button>
    </div>
    <span class="grow"></span>
    {#if !showSource && (chapter || scene)}
      <span class="where" title="Chapter and scene at the playhead">
        {#if chapter}<span class="dot" style:background={chapter.color}></span>{chapter.name}{/if}
        {#if chapter && scene}<span class="slash">/</span>{/if}
        {#if scene}<span class="dot" style:background={scene.color}></span>{scene.name}{/if}
      </span>
    {/if}
    <button class="vb" class:on={safe} aria-pressed={safe} onclick={() => (safe = !safe)} title="Title-safe guides"><BayIcon name="grid" size={14} /></button>
  </header>

  <div class="screen">
    <div class="host" bind:this={host} class:off={showSource}></div>
    <div class="host" bind:this={srcHost} class:off={!showSource}></div>
    {#if safe}
      <div class="safe" style:left="{box.x + box.w * 0.05}px" style:top="{box.y + box.h * 0.05}px" style:width="{box.w * 0.9}px" style:height="{box.h * 0.9}px"></div>
      <div class="safe" style:left="{box.x + box.w * 0.1}px" style:top="{box.y + box.h * 0.1}px" style:width="{box.w * 0.8}px" style:height="{box.h * 0.8}px"></div>
    {/if}
    {#if showSource ? srcWaiting : (ctl.waiting && ctl.playing) || pausedWait}
      <div class="buffer" aria-live="polite"><span class="spinner"></span></div>
    {/if}
    {#if !showSource && ctl.duration === 0}
      <div class="empty">
        <BayIcon name="film" size={26} />
        <p>Drag clips from the media bin to the timeline, or select one and press <kbd class="kbd">E</kbd> to append.</p>
      </div>
    {/if}
    {#if ctl.peek !== null}
      <div class="peek-tag">{timecode(ctl.peek, ctl.fps)}</div>
    {/if}
  </div>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="scrub" onpointerdown={scrubDown} title="Scrub">
    {#if marks.in !== null || marks.out !== null}
      {@const a = ((marks.in ?? 0) / Math.max(1, total)) * 100}
      {@const b = ((marks.out ?? total) / Math.max(1, total)) * 100}
      <div class="sr" style:left="{a}%" style:width="{Math.max(0, b - a)}%"></div>
    {/if}
    <div class="sp" style:width="{(curFrame / Math.max(1, total - 1)) * 100}%"></div>
  </div>

  <footer class="transport" class:src={showSource}>
    <span class="tc" title="Current frame">{timecode(curFrame, ctl.fps)}</span>
    <div class="ctr">
      <button class="vb" onclick={() => (showSource ? seek(0) : ctl.run("play.start"))} title="Go to start ({kb('play.start')})" aria-label="Go to start"><BayIcon name="skip-start" size={14} /></button>
      <button class="vb step" onclick={() => ctl.run("play.step", -1)} title="Back one frame ({kb('play.step', -1)})" aria-label="Back one frame"><BayIcon name="step-back" size={14} /></button>
      <button class="vb play" onclick={() => ctl.togglePlay()} title="{playing ? 'Pause' : 'Play'} (Space · J K L)" aria-label={playing ? "Pause" : "Play"}>
        <BayIcon name={playing ? "pause" : "play"} size={16} />
      </button>
      <button class="vb step" onclick={() => ctl.run("play.step", 1)} title="Forward one frame ({kb('play.step', 1)})" aria-label="Forward one frame"><BayIcon name="step-fwd" size={14} /></button>
      <button class="vb" onclick={() => (showSource ? seek(total - 1) : ctl.run("play.end"))} title="Go to end ({kb('play.end')})" aria-label="Go to end"><BayIcon name="skip-end" size={14} /></button>
      {#if playing && rate !== 1}<span class="rate">{rate > 0 ? "" : "−"}{Math.abs(rate)}×</span>{/if}
    </div>
    <div class="rt">
      {#if showSource}
        <button class="vb" onclick={() => ctl.run("marks.in")} title="Mark in (I)" aria-label="Mark in"><span class="io">I</span></button>
        <button class="vb" onclick={() => ctl.run("marks.out")} title="Mark out (O)" aria-label="Mark out"><span class="io">O</span></button>
      {:else}
        <button class="vb" class:on={ctl.loop} aria-pressed={ctl.loop} onclick={() => ctl.run("play.loop")} title="Loop ({kb('play.loop')}) · loops in/out when both are set" aria-label="Loop"><BayIcon name="loop" size={14} /></button>
      {/if}
      <button class="vb" class:on={ctl.muted} aria-pressed={ctl.muted} onclick={() => ctl.run("play.mute")} title={ctl.muted ? "Unmute" : "Mute"} aria-label={ctl.muted ? "Unmute" : "Mute"}>
        <BayIcon name={ctl.muted ? "volume-off" : "volume"} size={14} />
      </button>
      <input class="vol" type="range" min="0" max="1" step="0.01" bind:value={volume} aria-label="Preview volume" />
      <span class="dur" title="Length">{durationLabel(total, ctl.fps)}</span>
    </div>
    {#if showSource && ctl.canEdit}
      <!-- a row of its own when the viewer is narrow (container query below) -->
      <div class="edits" role="group" aria-label="Edit into the timeline">
        <button class="btn sm" onclick={() => ctl.run("edit.insert")} title="Insert at the playhead ({kb('edit.insert')})">Insert</button>
        <button class="btn sm" onclick={() => ctl.run("edit.overwrite")} title="Overwrite at the playhead ({kb('edit.overwrite')})">Overwrite</button>
        <button class="btn sm" onclick={() => ctl.run("edit.append")} title="Append to the end ({kb('edit.append')})">Append</button>
      </div>
    {/if}
  </footer>
</section>

<style>
  .viewer {
    height: 100%;
    min-height: 0;
    min-width: 0;
    display: grid;
    /* OPEN-NEEDS 10: the column is the pane's width, never the transport's min-content (it was 406 px in a 357 px pane) */
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr) auto auto;
    overflow: hidden;
    container: viewer / inline-size;
    background: var(--bg);
  }
  .vh {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 38px;
    padding: 0 10px;
    border-bottom: 1px solid var(--line);
    min-width: 0;
  }
  /* narrow: the chapter / scene label gives way first, then the source's file name; Timeline never does */
  .vh .seg {
    min-width: 0;
    flex: 0 1 auto;
  }
  .vh .seg button {
    flex: none;
  }
  .vh .seg .src-btn.named {
    flex: 0 1 auto;
    min-width: 4.5em;
  }
  .seg button {
    max-width: 260px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .seg button:disabled {
    opacity: 0.45;
  }
  .sn {
    color: var(--text-3);
  }
  .grow {
    flex: 1;
  }
  .where {
    flex: 0 1000 auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--t-sm);
    color: var(--text-2);
    white-space: nowrap;
    overflow: hidden;
    min-width: 0;
  }
  .where .dot {
    width: 7px;
    height: 7px;
  }
  .slash {
    color: var(--text-3);
  }
  .screen {
    position: relative;
    min-height: 0;
    background: #050608;
    overflow: hidden;
  }
  .host {
    position: absolute;
    inset: 0;
    overflow: hidden;
  }
  .host.off {
    visibility: hidden;
  }
  .safe {
    position: absolute;
    border: 1px dashed rgba(255, 255, 255, 0.28);
    pointer-events: none;
  }
  .buffer {
    position: absolute;
    right: 12px;
    top: 12px;
    padding: 6px;
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.5);
    /* A3 §3.7: a spinner only after 200 ms, so a quick hiccup never flashes one */
    animation: buffer-in 120ms ease-out 200ms both;
  }
  @keyframes buffer-in {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .buffer {
      animation-duration: 1ms;
    }
  }
  .empty {
    position: absolute;
    inset: 0;
    display: grid;
    place-content: center;
    justify-items: center;
    gap: 10px;
    color: var(--text-3);
    text-align: center;
    padding: 24px;
  }
  .empty p {
    max-width: 320px;
    font-size: var(--t-sm);
    line-height: 1.5;
  }
  .peek-tag {
    position: absolute;
    left: 50%;
    bottom: 12px;
    transform: translateX(-50%);
    font-family: var(--font-mono);
    font-size: 12px;
    padding: 3px 8px;
    border-radius: 5px;
    background: rgba(0, 0, 0, 0.6);
    color: #fff;
  }
  .scrub {
    position: relative;
    height: 8px;
    background: var(--bg-sunken);
    cursor: pointer;
    border-top: 1px solid var(--line);
  }
  .sp {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    background: rgba(255, 255, 255, 0.16);
    border-right: 2px solid var(--playhead, #f4f6f9);
  }
  .sr {
    position: absolute;
    top: 0;
    bottom: 0;
    background: rgba(255, 255, 255, 0.1);
    box-shadow:
      inset 1px 0 0 rgba(255, 255, 255, 0.55),
      inset -1px 0 0 rgba(255, 255, 255, 0.55);
  }
  /* three groups that never overlap: the sides share what's left equally (the controls stay centred),
     and as the viewer narrows the volume, the length and the frame steps go before anything wraps */
  .transport {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    column-gap: 8px;
    min-height: 44px;
    padding: 0 10px;
    border-top: 1px solid var(--line);
    min-width: 0;
  }
  .tc {
    flex: 1 1 0;
    font-family: var(--font-mono);
    font-size: 13px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: var(--text);
    white-space: nowrap;
  }
  .ctr {
    flex: none;
    display: flex;
    align-items: center;
    gap: 2px;
    min-height: 44px;
  }
  .rt {
    flex: 1 1 0;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    min-width: 0;
  }
  .edits {
    flex: none;
    display: flex;
    gap: 4px;
    order: 3;
  }
  .transport.src .rt {
    order: 4;
  }
  @container viewer (max-width: 760px) {
    /* source mode: Insert / Overwrite / Append on a row of their own */
    .edits {
      order: 10;
      flex-basis: 100%;
      justify-content: center;
      padding-bottom: 8px;
    }
    .transport.src .rt {
      order: 0;
    }
  }
  @container viewer (max-width: 560px) {
    .vol {
      display: none;
    }
  }
  @container viewer (max-width: 440px) {
    .dur,
    .rate {
      display: none;
    }
  }
  @container viewer (max-width: 360px) {
    .vb.step {
      display: none;
    }
  }
  .vb {
    width: 30px;
    height: 30px;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-2);
  }
  .vb:hover {
    background: var(--hover);
    color: var(--text);
  }
  .vb.on {
    color: var(--accent);
  }
  .vb.play {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    background: var(--raised-2);
    color: var(--text);
    border: 1px solid var(--line-strong);
  }
  .vb.play:hover {
    background: var(--raised-3);
  }
  .io {
    font-family: var(--font-mono);
    font-weight: 700;
    font-size: 12px;
  }
  .rate {
    font-family: var(--font-mono);
    font-size: var(--t-xs);
    color: var(--text-2);
    margin-left: 6px;
  }
  .vol {
    width: 70px;
    accent-color: var(--text-2);
  }
  .dur {
    font-family: var(--font-mono);
    font-size: var(--t-xs);
    color: var(--text-3);
    margin-left: 6px;
    white-space: nowrap;
  }
</style>
