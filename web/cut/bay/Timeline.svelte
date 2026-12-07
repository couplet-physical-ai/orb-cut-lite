<script lang="ts">
  import { onMount } from "svelte";
  import { chapterRange, snapFrame, type SnapTarget } from "../../../shared/model";
  import { parseTimecode, timecode } from "../../../shared/model/time";
  import { clipEnd, isVisualTrack, type Clip, type Track } from "../../../shared/model/types";
  import BayIcon from "./BayIcon.svelte";
  import { clamp, ZOOM_MAX, ZOOM_MIN, type BayController } from "./controller.svelte";
  import { paintRuler, sizeCanvas } from "./paint";
  import { allTools, modLabel, registryRev, shortcutFor, tool as toolDef, type DragSession, type TimelineHit } from "./registry.svelte";
  import StoryLanes from "./StoryLanes.svelte";
  import TrackHeader from "./TrackHeader.svelte";
  import TrackLane from "./TrackLane.svelte";
  import { fadeDrag, pan } from "./tools";
  import { peerTitle, playheadTag } from "../../lib/presence";

  let { ctl }: { ctl: BayController } = $props();

  const HEAD_W = 184;
  const RULER_H = 30;
  const CHAP_H = 22;
  const SCENE_H = 28;
  const OVERVIEW_H = 18;

  let body: HTMLDivElement | undefined = $state();
  let rulerEl: HTMLDivElement | undefined = $state();
  let rulerCanvas: HTMLCanvasElement | undefined = $state();
  let tracksEl: HTMLDivElement | undefined = $state();
  let overviewCanvas: HTMLCanvasElement | undefined = $state();

  /** screen order: overlays and upper video tracks on top, audio below */
  const displayTracks = $derived.by(() => {
    const t = ctl.view.tracks;
    return [...t.filter((x) => isVisualTrack(x)).reverse(), ...t.filter((x) => !isVisualTrack(x))];
  });
  const clipCount = $derived.by(() => {
    const m = new Map<string, number>();
    for (const c of ctl.doc.clips) m.set(c.track, (m.get(c.track) ?? 0) + 1);
    return m;
  });

  // ---------------------------------------------------------------- geometry

  onMount(() => {
    const ro = new ResizeObserver(() => {
      if (!rulerEl) return;
      const w = rulerEl.clientWidth;
      const first = ctl.laneWidth === 900 && w !== 900;
      ctl.laneWidth = Math.max(100, w);
      if (first) ctl.zoomToFit();
      ctl.setScroll(ctl.scrollPx);
    });
    if (rulerEl) ro.observe(rulerEl);
    // drops from outside (the media bin) only land when the pointer is over the lanes
    ctl.hitTest = (x, y) => {
      const r = tracksEl?.getBoundingClientRect();
      const rr = rulerEl?.getBoundingClientRect();
      if (!r || !rr || x < rr.left || x > r.right || y < r.top || y > r.bottom) return null;
      return hitAt(x, y);
    };
    ctl.revealFrame = reveal;
    ctl.marqueeTracks = (y0, y1) => {
      const out: string[] = [];
      for (const el of tracksEl?.querySelectorAll<HTMLElement>("[data-track]") ?? []) {
        const r = el.getBoundingClientRect();
        if (r.bottom > y0 && r.top < y1) out.push(el.dataset.track!);
      }
      return out;
    };
    return () => {
      ro.disconnect();
      ctl.hitTest = null;
      ctl.revealFrame = null;
      ctl.marqueeTracks = null;
    };
  });

  function reveal(f: number, mode: "center" | "page" = "page") {
    const x = ctl.frameToX(f);
    if (mode === "center") ctl.setScroll(f * ctl.zoom - ctl.laneWidth / 2);
    else if (x < 0 || x > ctl.laneWidth - 16) ctl.setScroll(f * ctl.zoom - ctl.laneWidth * 0.15);
  }

  // follow the playhead while playing (page by page)
  $effect(() => {
    const f = ctl.frame;
    if (!ctl.playing || session) return;
    const x = f * ctl.zoom - ctl.scrollPx;
    if (x > ctl.laneWidth - 12 || x < 0) ctl.setScroll(f * ctl.zoom - (ctl.rate < 0 ? ctl.laneWidth * 0.85 : 12));
  });

  // ---------------------------------------------------------------- hit testing

  let tcache: { doc: unknown; frame: number; marks: unknown; snap: boolean; list: SnapTarget[] } | null = null;
  function hoverTargets(): SnapTarget[] {
    if (!tcache || tcache.doc !== ctl.doc || tcache.frame !== ctl.frame || tcache.marks !== ctl.marks || tcache.snap !== ctl.snapping) {
      tcache = { doc: ctl.doc, frame: ctl.frame, marks: ctl.marks, snap: ctl.snapping, list: ctl.targets([]) };
    }
    return tcache.list;
  }

  function hitAt(cx: number, cy: number): TimelineHit | null {
    if (!rulerEl || !body) return null;
    const rr = rulerEl.getBoundingClientRect();
    const x = cx - rr.left;
    const exact = ctl.xToFrame(x);
    const frame = Math.max(0, Math.round(exact));
    const hit: TimelineHit = { frame, exact, snapped: frame, area: "empty", track: null, clip: null, edge: null, sceneId: null, chapterId: null, markerId: null, sceneEdge: null, x: cx, y: cy };
    const doc = ctl.doc;
    const z = ctl.zoom;
    const near = (f: number, px: number) => Math.abs(f * z - (x + ctl.scrollPx)) <= px;
    const areaEl = (sel: string) => body!.querySelector<HTMLElement>(sel)?.getBoundingClientRect();
    if (cy >= rr.top && cy < rr.bottom) {
      hit.area = "ruler";
      let best: { id: string; d: number } | null = null;
      for (const m of doc.markers) {
        const d = Math.abs(m.frame * z - (x + ctl.scrollPx));
        if (d <= 6 && (!best || d < best.d)) best = { id: m.id, d };
      }
      hit.markerId = best?.id ?? null;
    } else {
      const chr = areaEl("[data-area=chapters]");
      const scr = areaEl("[data-area=scenes]");
      if (chr && cy >= chr.top && cy < chr.bottom) {
        hit.area = "chapters";
        for (const ch of doc.chapters) {
          const r = chapterRange(doc, ch);
          if (r && r.start <= exact && exact < r.end) hit.chapterId = ch.id;
        }
      } else if (scr && cy >= scr.top && cy < scr.bottom) {
        hit.area = "scenes";
        for (const s of doc.scenes) {
          const ez = Math.min(6, ((s.end - s.start) * z) / 4);
          if (near(s.start, ez) && exact >= s.start - ez / z) (hit.sceneId = s.id), (hit.sceneEdge = "start");
          else if (near(s.end, ez) && exact <= s.end + ez / z && !hit.sceneEdge) (hit.sceneId = s.id), (hit.sceneEdge = "end");
          else if (!hit.sceneId && s.start <= exact && exact < s.end) hit.sceneId = s.id;
        }
      } else if (tracksEl) {
        const tr = tracksEl.getBoundingClientRect();
        if (cy >= tr.top && cy < tr.bottom && cx >= rr.left) {
          for (const el of tracksEl.querySelectorAll<HTMLElement>("[data-track]")) {
            const r = el.getBoundingClientRect();
            if (cy >= r.top && cy < r.bottom) {
              hit.area = "track";
              hit.track = doc.tracks.find((t) => t.id === el.dataset.track) ?? null;
              break;
            }
          }
          if (hit.track) clipHit(hit, x);
        }
      }
    }
    if (ctl.snapping) hit.snapped = Math.max(0, snapFrame(hoverTargets(), frame, ctl.snapFrames).frame);
    return hit;
  }

  function clipHit(hit: TimelineHit, x: number) {
    const z = ctl.zoom;
    const px = x + ctl.scrollPx;
    const clips = ctl.doc.clips.filter((c) => c.track === hit.track!.id).sort((a, b) => a.start - b.start);
    let found: Clip | null = null;
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i];
      const nx = clips[i + 1];
      const end = nx && nx.transition_in && nx.start < clipEnd(c) ? nx.start : clipEnd(c);
      if (c.start * z <= px && px < end * z) found = c;
    }
    if (!found) return;
    hit.clip = found;
    const w = (clipEnd(found) - found.start) * z;
    const ez = Math.min(8, w / 4);
    if (px - found.start * z <= ez) hit.edge = "start";
    else if (clipEnd(found) * z - px <= ez) hit.edge = "end";
  }

  // ---------------------------------------------------------------- pointer machine

  let session: DragSession | null = $state.raw(null);
  let hover: TimelineHit | null = $state.raw(null);
  let pointer = $state({ x: 0, y: 0 });
  let lastEvent: PointerEvent | null = null;
  let auto = 0;

  const activeTool = $derived.by(() => {
    void registryRev();
    return toolDef(ctl.activeTool) ?? toolDef("select");
  });
  const cursor = $derived.by(() => {
    if (session) return session.cursor ?? "default";
    if (!hover) return "default";
    if (hover.area === "ruler") return hover.markerId ? "grab" : "text";
    return activeTool?.cursor?.(hover, ctl) ?? "default";
  });
  const guide = $derived(hover && !session && activeTool?.guide ? activeTool.guide(ctl, hover, null) : null);

  function isLanes(t: EventTarget | null) {
    return t instanceof Element && !!t.closest("[data-lanes]");
  }

  function down(e: PointerEvent) {
    if (session || !isLanes(e.target)) return;
    if (e.button !== 0 && e.button !== 1) return;
    const target = e.target as HTMLElement;
    const hit = hitAt(e.clientX, e.clientY);
    if (!hit) return;
    (document.activeElement as HTMLElement | null)?.blur?.();
    let s: DragSession | null = null;
    const fade = target.closest<HTMLElement>("[data-fade]");
    if (e.button === 1) s = pan(ctl, e);
    else if (fade && ctl.canEdit) s = fadeDrag(ctl, fade.dataset.clip!, fade.dataset.fade as "in" | "out", e);
    else if (target.closest("[data-transition]")) {
      const id = target.closest<HTMLElement>("[data-transition]")!.dataset.transition!;
      ctl.select({ clips: [id] });
    } else {
      const t = activeTool;
      if (!t) return;
      if (!ctl.canEdit && !t.readonly) s = toolDef("select")?.down?.(ctl, hit, e) ?? null;
      else s = t.down?.(ctl, hit, e) ?? null;
    }
    if (!s) return;
    e.preventDefault();
    session = s;
    lastEvent = e;
    body?.setPointerCapture(e.pointerId);
    cancelAnimationFrame(auto);
    auto = requestAnimationFrame(autoScroll);
  }

  function move(e: PointerEvent) {
    pointer = { x: e.clientX, y: e.clientY };
    lastEvent = e;
    if (session) {
      const h = hitAt(e.clientX, e.clientY);
      if (h) session.move(h, e);
      return;
    }
    hover = isLanes(e.target) ? hitAt(e.clientX, e.clientY) : null;
  }

  function up(e: PointerEvent) {
    if (!session) return;
    const s = session;
    session = null;
    cancelAnimationFrame(auto);
    body?.releasePointerCapture?.(e.pointerId);
    const h = hitAt(e.clientX, e.clientY);
    if (h) s.up(h, e);
    else s.cancel();
  }

  function cancel() {
    if (!session) return;
    const s = session;
    session = null;
    cancelAnimationFrame(auto);
    s.cancel();
  }

  /** scroll while dragging near the lane edges */
  function autoScroll() {
    if (!session || !rulerEl || !lastEvent) return;
    const rr = rulerEl.getBoundingClientRect();
    const x = lastEvent.clientX;
    const edge = 36;
    let v = 0;
    if (x < rr.left + edge) v = -Math.min(edge, rr.left + edge - x);
    else if (x > rr.right - edge) v = Math.min(edge, x - (rr.right - edge));
    if (v) {
      const before = ctl.scrollPx;
      ctl.setScroll(ctl.scrollPx + v * 0.6);
      if (ctl.scrollPx !== before) {
        const h = hitAt(lastEvent.clientX, lastEvent.clientY);
        if (h) session.move(h, lastEvent);
      }
    }
    auto = requestAnimationFrame(autoScroll);
  }

  export function cancelDrag(): boolean {
    if (!session) return false;
    cancel();
    return true;
  }

  function wheel(e: WheelEvent) {
    if (!rulerEl) return;
    const rr = rulerEl.getBoundingClientRect();
    if (e.clientX < rr.left) return; // over the track headers: native vertical scroll
    if (e.ctrlKey || e.metaKey || e.altKey) {
      e.preventDefault();
      const k = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025));
      ctl.zoomAround(ctl.zoom * k, e.clientX - rr.left);
      return;
    }
    const overTracks = tracksEl && e.clientY >= tracksEl.getBoundingClientRect().top;
    const canV = overTracks && tracksEl!.scrollHeight > tracksEl!.clientHeight;
    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.shiftKey && !dx) [dx, dy] = [dy, 0];
    if (!canV && !dx) [dx, dy] = [dy, 0];
    if (dx) {
      e.preventDefault();
      ctl.setScroll(ctl.scrollPx + dx * (e.deltaMode === 1 ? 16 : 1));
    }
    void dy;
  }

  function dblclick(e: MouseEvent) {
    if (!isLanes(e.target)) return;
    const hit = hitAt(e.clientX, e.clientY);
    if (!hit) return;
    if (hit.area === "scenes") {
      if (hit.sceneId && ctl.canEdit) ctl.renaming = { kind: "scene", id: hit.sceneId };
      else if (ctl.canEdit) {
        ctl.seek(hit.frame);
        ctl.newScene();
      }
    } else if (hit.area === "chapters" && hit.chapterId && ctl.canEdit) ctl.renaming = { kind: "chapter", id: hit.chapterId };
    else if (hit.area === "track" && hit.clip) {
      if (hit.clip.generator) ctl.select({ clips: [hit.clip.id] });
      else if (hit.clip.media) {
        ctl.seek(hit.frame);
        ctl.run("clip.matchFrame");
      }
    } else if (hit.area === "ruler" && hit.markerId) ctl.renaming = { kind: "marker", id: hit.markerId };
  }

  // ---------------------------------------------------------------- ruler & overview paint

  $effect(() => {
    if (!rulerCanvas) return;
    const ctx = sizeCanvas(rulerCanvas, ctl.laneWidth, RULER_H);
    if (ctx) paintRuler(ctx, { zoom: ctl.zoom, scrollPx: ctl.scrollPx, width: ctl.laneWidth, height: RULER_H, fps: ctl.fps }, ctl.duration);
  });

  const overviewTotal = $derived(Math.max(ctl.contentPx / ctl.zoom, 1));
  $effect(() => {
    if (!overviewCanvas) return;
    const W = ctl.laneWidth;
    const ctx = sizeCanvas(overviewCanvas, W, OVERVIEW_H);
    if (!ctx) return;
    const k = W / overviewTotal;
    const tracks = displayTracks;
    const rowH = Math.max(1, Math.min(3, (OVERVIEW_H - 6) / Math.max(1, tracks.length)));
    tracks.forEach((t, i) => {
      ctx.fillStyle = t.kind === "audio" ? "rgba(47,158,131,0.75)" : t.kind === "overlay" ? "rgba(109,91,208,0.8)" : "rgba(61,111,214,0.85)";
      for (const c of ctl.view.clips) if (c.track === t.id) ctx.fillRect(c.start * k, 3 + i * (rowH + 0.5), Math.max(1, (clipEnd(c) - c.start) * k), rowH);
    });
    for (const s of ctl.view.scenes) {
      ctx.fillStyle = s.color || "#8F9BB3";
      ctx.globalAlpha = 0.5;
      ctx.fillRect(s.start * k, OVERVIEW_H - 2, Math.max(1, (s.end - s.start) * k - 1), 2);
    }
    ctx.globalAlpha = 1;
    // Orb Cut Lite: the others' playheads in their colour, then mine in the neutral playhead white
    for (const p of ctl.presence) {
      if (p.frame == null) continue;
      ctx.fillStyle = p.color || "#9aa6b8";
      ctx.fillRect(Math.round(p.frame * k), 0, 1, OVERVIEW_H);
    }
    ctx.fillStyle = "#f4f6f9";
    ctx.fillRect(Math.round(ctl.frame * k), 0, 1, OVERVIEW_H);
  });
  const vpLeft = $derived((ctl.scrollPx / ctl.zoom / overviewTotal) * ctl.laneWidth);

  // Orb Cut Lite: files dragged from the desktop onto the lanes upload and land at the drop point
  let fileOver = $state<{ x: number } | null>(null);
  const isFileDrag = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
  function fileDragOver(e: DragEvent) {
    if (!isFileDrag(e) || !ctl.onFilesDropped || !ctl.canEdit) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    const r = rulerEl?.getBoundingClientRect();
    fileOver = r ? { x: Math.max(0, e.clientX - r.left) } : null;
  }
  function fileDrop(e: DragEvent) {
    fileOver = null;
    if (!isFileDrag(e) || !ctl.onFilesDropped || !ctl.canEdit) return;
    e.preventDefault();
    const files = [...(e.dataTransfer?.files ?? [])];
    if (!files.length) return;
    const hit = ctl.hitTest?.(e.clientX, e.clientY) ?? null;
    const r = rulerEl?.getBoundingClientRect();
    const frame = hit ? hit.frame : r ? Math.max(0, Math.round(ctl.xToFrame(e.clientX - r.left))) : ctl.frame;
    ctl.onFilesDropped(files, { track: hit?.track?.id ?? null, frame });
  }
  const vpWidth = $derived(Math.max(10, (ctl.laneWidth / ctl.zoom / overviewTotal) * ctl.laneWidth));

  function overviewDown(e: PointerEvent) {
    const el = e.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    const toScroll = (cx: number, grab: number) => ctl.setScroll((((cx - r.left - grab) / ctl.laneWidth) * overviewTotal) * ctl.zoom);
    const onVp = e.clientX - r.left >= vpLeft && e.clientX - r.left <= vpLeft + vpWidth;
    const grab = onVp ? e.clientX - r.left - vpLeft : vpWidth / 2;
    toScroll(e.clientX, grab);
    el.setPointerCapture(e.pointerId);
    const mv = (ev: PointerEvent) => toScroll(ev.clientX, grab);
    const fin = () => {
      el.removeEventListener("pointermove", mv);
      el.removeEventListener("pointerup", fin);
      el.removeEventListener("pointercancel", fin);
    };
    el.addEventListener("pointermove", mv);
    el.addEventListener("pointerup", fin);
    el.addEventListener("pointercancel", fin);
  }

  // ---------------------------------------------------------------- timecode entry

  let tcEditing = $state(false);
  let tcValue = $state("");
  function tcCommit() {
    const f = parseTimecode(tcValue, ctl.fps, ctl.frame);
    tcEditing = false;
    if (f !== null) {
      ctl.seek(f);
      reveal(ctl.frame, "center");
    }
  }

  // ---------------------------------------------------------------- overlays

  const px = (f: number) => f * ctl.zoom - ctl.scrollPx;
  const playX = $derived(px(ctl.frame));
  const snapX = $derived(ctl.ghostInfo?.snap ? px(ctl.ghostInfo.snap.frame) : null);
  const marksX = $derived({ a: ctl.marks.in === null ? null : px(ctl.marks.in), b: ctl.marks.out === null ? null : px(ctl.marks.out) });
  const marquee = $derived(ctl.ghostInfo?.marquee ?? null);
  let bodyRect = $state({ left: 0, top: 0 });
  $effect(() => {
    void marquee;
    void session;
    if (body) {
      const r = body.getBoundingClientRect();
      bodyRect = { left: r.left, top: r.top };
    }
  });

  const zoomSlider = $derived(Math.round(((Math.log(ctl.zoom) - Math.log(ZOOM_MIN)) / (Math.log(ZOOM_MAX) - Math.log(ZOOM_MIN))) * 1000));
  function setZoomSlider(v: number) {
    const z = Math.exp(Math.log(ZOOM_MIN) + (v / 1000) * (Math.log(ZOOM_MAX) - Math.log(ZOOM_MIN)));
    ctl.zoomAround(z, clamp(ctl.frameToX(ctl.frame), 0, ctl.laneWidth));
  }

  const tools = $derived.by(() => {
    void registryRev();
    return allTools();
  });
  let addOpen = $state(false);
  const visualCount = $derived(displayTracks.filter((t) => isVisualTrack(t)).length);
  function trackKey(t: Track) {
    return t.id;
  }
</script>

<div class="tl">
  <div class="bar" role="toolbar" aria-label="Timeline tools">
    <div class="tools" role="radiogroup" aria-label="Tool">
      {#each tools as t (t.id)}
        <button
          class="tool"
          class:on={ctl.activeTool === t.id}
          role="radio"
          aria-checked={ctl.activeTool === t.id}
          disabled={!ctl.canEdit && !t.readonly}
          onclick={() => (ctl.tool = t.id)}
          title="{t.label}{t.key ? ` (${t.key.toUpperCase()})` : ''}{t.hint ? ` · ${t.hint}` : ''}"
        >
          <BayIcon name={t.icon} size={15} />
        </button>
      {/each}
    </div>
    <span class="sep"></span>
    <button class="tog" class:on={ctl.snapping} aria-pressed={ctl.snapping} onclick={() => ctl.run("view.snapping")} title="Snapping ({shortcutFor('view.snapping')}) · hold {modLabel('shift')} while dragging to bypass">
      <BayIcon name="snap" size={15} /><span>Snap</span>
    </button>
    <button class="tog" class:on={ctl.ripple} aria-pressed={ctl.ripple} onclick={() => ctl.run("view.ripple")} title="Ripple on V1 ({shortcutFor('view.ripple')}): moves, trims and deletes on V1 close gaps; {modLabel('mod')} while dragging inverts">
      <BayIcon name="magnet" size={15} /><span>Ripple</span>
    </button>
    <button class="tog" class:on={ctl.syncLock} aria-pressed={ctl.syncLock} onclick={() => ctl.run("view.syncLock")} title="Sync lock: ripples also move other tracks, scenes and markers">
      <BayIcon name="link" size={15} /><span>Sync</span>
    </button>
    <span class="sep"></span>
    <div class="add">
      <button class="tog" disabled={!ctl.canEdit} onclick={() => (addOpen = !addOpen)} aria-expanded={addOpen} title="Add a track"><BayIcon name="plus" size={15} /><span>Track</span></button>
      {#if addOpen}
        <div class="menu" role="menu">
          <button role="menuitem" onclick={() => ((addOpen = false), ctl.run("track.addVideo"))}><BayIcon name="film" size={14} />Video track</button>
          <button role="menuitem" onclick={() => ((addOpen = false), ctl.run("track.addOverlay"))}><BayIcon name="type" size={14} />Titles track</button>
          <button role="menuitem" onclick={() => ((addOpen = false), ctl.run("track.addAudio"))}><BayIcon name="music" size={14} />Audio track</button>
        </div>
      {/if}
    </div>
    <span class="grow"></span>
    {#if ctl.ghostInfo?.label && session}
      <span class="live">{ctl.ghostInfo.label}</span>
    {/if}
    <button class="tog icon" onclick={() => ctl.run("view.zoomOut")} title="Zoom out (−)" aria-label="Zoom out"><BayIcon name="zoom-out" size={15} /></button>
    <input class="zoom" type="range" min="0" max="1000" value={zoomSlider} oninput={(e) => setZoomSlider(Number((e.currentTarget as HTMLInputElement).value))} aria-label="Timeline zoom" />
    <button class="tog icon" onclick={() => ctl.run("view.zoomIn")} title="Zoom in (=)" aria-label="Zoom in"><BayIcon name="zoom-in" size={15} /></button>
    <button class="tog icon" onclick={() => ctl.run("view.fit")} title="Zoom to fit (⇧Z)" aria-label="Zoom to fit"><BayIcon name="fit" size={15} /></button>
  </div>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="body"
    bind:this={body}
    style:--head="{HEAD_W}px"
    style:cursor
    onpointerdown={down}
    onpointermove={move}
    onpointerup={up}
    onpointercancel={cancel}
    onpointerleave={() => (hover = null)}
    onwheel={wheel}
    ondblclick={dblclick}
    oncontextmenu={(e) => e.preventDefault()}
    ondragover={fileDragOver}
    ondragleave={(e) => {
      if (!body?.contains(e.relatedTarget as Node | null)) fileOver = null;
    }}
    ondrop={fileDrop}
  >
    <div class="corner" style:height="{RULER_H}px">
      {#if tcEditing}
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="tc-in"
          bind:value={tcValue}
          autofocus
          onkeydown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") tcCommit();
            if (e.key === "Escape") tcEditing = false;
          }}
          onblur={() => (tcEditing = false)}
          aria-label="Go to timecode"
          placeholder="00:00:00:00 or +1s"
        />
      {:else}
        <button class="tc" onclick={() => ((tcValue = timecode(ctl.frame, ctl.fps)), (tcEditing = true))} title="Playhead · click to type a timecode (+/- for relative)">
          {timecode(ctl.peek ?? ctl.frame, ctl.fps)}
        </button>
      {/if}
    </div>
    <div class="ruler" bind:this={rulerEl} data-lanes data-area="ruler" style:height="{RULER_H}px">
      <canvas bind:this={rulerCanvas} aria-hidden="true"></canvas>
      {#if marksX.a !== null || marksX.b !== null}
        {@const a = marksX.a ?? -10}
        {@const b = marksX.b ?? ctl.laneWidth + 10}
        <div class="range" style:left="{a}px" style:width="{Math.max(0, b - a)}px"></div>
      {/if}
      {#each ctl.view.markers as m (m.id)}
        {@const mx = px(m.frame)}
        {#if mx > -40 && mx < ctl.laneWidth + 40}
          <div class="marker" class:sel={ctl.selMarkers.has(m.id)} style:left="{mx}px" style:--mc={m.color || "#E3C65B"} title={m.name}>
            <span class="pin"></span>
            {#if ctl.selMarkers.has(m.id) || ctl.zoom > 0.6}<span class="ml">{m.name}</span>{/if}
          </div>
        {/if}
      {/each}
    </div>

    <div class="lh" style:height="{CHAP_H}px" style:grid-row="2"><span>Chapters</span></div>
    <div class="lh" style:height="{SCENE_H}px" style:grid-row="3">
      <span>Scenes</span>
      {#if ctl.canEdit}<button class="mini" onclick={() => ctl.run("scene.atPlayhead")} title="Split or add a scene at the playhead (S)" aria-label="Add scene"><BayIcon name="plus" size={12} /></button>{/if}
    </div>
    <div class="story"><StoryLanes {ctl} chaptersH={CHAP_H} scenesH={SCENE_H} /></div>

    <div class="tracks" bind:this={tracksEl}>
      {#each displayTracks as t, i (trackKey(t))}
        {#if i === visualCount && i > 0}<div class="tdiv" aria-hidden="true"></div>{/if}
        <TrackHeader {ctl} track={t} height={ctl.trackHeight(t)} count={clipCount.get(t.id) ?? 0} />
        <TrackLane {ctl} track={t} height={ctl.trackHeight(t)} />
      {/each}
      <div class="tail-h"></div>
      <div class="tail" data-lanes></div>
    </div>

    <div class="corner2" style:height="{OVERVIEW_H}px"></div>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="overview" style:height="{OVERVIEW_H}px" onpointerdown={overviewDown} title="Overview: drag to scroll">
      <canvas bind:this={overviewCanvas} aria-hidden="true"></canvas>
      <div class="vp" style:left="{vpLeft}px" style:width="{vpWidth}px"></div>
    </div>

    <!-- overlays (pointer-transparent) -->
    <div class="over" style:left="{HEAD_W}px" style:bottom="{OVERVIEW_H}px">
      {#if marksX.a !== null && marksX.b !== null}
        <div class="io" style:left="{marksX.a}px" style:width="{Math.max(0, marksX.b - marksX.a)}px" style:top="{RULER_H}px"></div>
      {/if}
      {#each ctl.presence as p (p.email)}
        {#if p.frame !== null && p.frame !== undefined}
          {@const x = px(p.frame)}
          {#if x > -2 && x < ctl.laneWidth + 2}
            {@const at = p.frame}
            <div class="peer" class:agent={p.kind === "agent"} style:left="{x}px" style:--pc={p.color || "#9aa6b8"}>
              <!-- Orb Cut Lite: the tag alone takes the pointer (hover: who it is; click: go there); the line stays transparent -->
              <button type="button" class="peer-tag" tabindex="-1" title={peerTitle(p)} onclick={() => ctl.seek(at)}>{playheadTag(p)}</button>
            </div>
          {/if}
        {/if}
      {/each}
      {#if fileOver}
        <div class="guide drop" style:left="{fileOver.x}px" style:top="{RULER_H}px"><span class="drop-tag">Drop to upload here</span></div>
      {/if}
      {#if guide !== null && guide !== undefined}
        <div class="guide blade" style:left="{px(guide)}px" style:top="{RULER_H}px"></div>
      {/if}
      {#if snapX !== null}
        <div class="guide snap" style:left="{snapX}px"></div>
      {/if}
      {#if ctl.peek !== null && session}
        <div class="guide peek" style:left="{px(ctl.peek)}px" style:top="{RULER_H}px"></div>
      {/if}
      {#if playX > -12 && playX < ctl.laneWidth + 12}
        <div class="playhead" style:left="{playX}px"><span class="head"></span></div>
      {/if}
    </div>
    {#if marquee}
      <div
        class="marquee"
        style:left="{Math.min(marquee.x0, marquee.x1) - bodyRect.left}px"
        style:top="{Math.min(marquee.y0, marquee.y1) - bodyRect.top}px"
        style:width="{Math.abs(marquee.x1 - marquee.x0)}px"
        style:height="{Math.abs(marquee.y1 - marquee.y0)}px"
      ></div>
    {/if}
    {#if session && ctl.ghostInfo?.label}
      <div class="tip" class:bad={ctl.ghostInfo.blocked} style:left="{pointer.x - bodyRect.left + 14}px" style:top="{pointer.y - bodyRect.top + 16}px">{ctl.ghostInfo.label}</div>
    {/if}
  </div>
</div>

<style>
  .tl {
    height: 100%;
    min-height: 0;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    background: var(--bg);
    user-select: none;
    -webkit-user-select: none;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 38px;
    padding: 0 10px;
    border-bottom: 1px solid var(--line);
    background: var(--surface);
  }
  .tools {
    display: flex;
    gap: 2px;
    padding: 2px;
    border-radius: 8px;
    background: var(--bg-sunken);
    border: 1px solid var(--line);
  }
  .tool {
    width: 28px;
    height: 24px;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-2);
  }
  .tool:hover:not(:disabled) {
    color: var(--text);
  }
  .tool.on {
    background: var(--raised-3);
    color: var(--text);
    box-shadow: var(--shadow-1);
  }
  .tool:disabled {
    opacity: 0.35;
  }
  .sep {
    width: 1px;
    height: 18px;
    background: var(--line-strong);
    margin: 0 6px;
  }
  .grow {
    flex: 1;
  }
  .tog {
    height: 28px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 0 8px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-3);
    font: inherit;
    font-size: var(--t-sm);
    font-weight: 500;
  }
  .tog.icon {
    width: 28px;
    padding: 0;
    justify-content: center;
  }
  .tog:hover:not(:disabled) {
    background: var(--hover);
    color: var(--text);
  }
  .tog.on {
    color: var(--text);
    background: var(--raised-2);
    box-shadow: inset 0 0 0 1px var(--line);
  }
  .tog:disabled {
    opacity: 0.4;
  }
  .add {
    position: relative;
  }
  .menu {
    position: absolute;
    top: 32px;
    left: 0;
    z-index: 30;
    min-width: 170px;
    padding: 4px;
    border-radius: var(--r-md);
    border: 1px solid var(--line-strong);
    background: var(--raised);
    box-shadow: var(--shadow-pop);
    display: grid;
  }
  .menu button {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 30px;
    padding: 0 10px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--t-sm);
    text-align: left;
  }
  .menu button:hover {
    background: var(--hover);
  }
  .live {
    font-family: var(--font-mono);
    font-size: var(--t-xs);
    color: var(--text-2);
    padding: 2px 8px;
    border-radius: 5px;
    background: var(--raised-2);
    margin-right: 8px;
  }
  .zoom {
    width: 120px;
    accent-color: var(--text-2);
  }

  .body {
    position: relative;
    min-height: 0;
    display: grid;
    grid-template-columns: var(--head) minmax(0, 1fr);
    grid-template-rows: auto auto auto minmax(0, 1fr) auto;
    overflow: hidden;
    touch-action: none;
  }
  .corner,
  .lh,
  .corner2 {
    background: var(--surface);
    border-right: 1px solid var(--line-strong);
    border-bottom: 1px solid var(--line);
  }
  .corner {
    grid-column: 1;
    grid-row: 1;
    display: flex;
    align-items: center;
    padding: 0 10px;
  }
  .tc,
  .tc-in {
    font-family: var(--font-mono);
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.02em;
    font-variant-numeric: tabular-nums;
    color: var(--text);
    border: 0;
    background: transparent;
    padding: 2px 4px;
    border-radius: 5px;
    width: 100%;
    text-align: left;
  }
  .tc:hover {
    background: var(--hover);
  }
  .tc-in {
    background: var(--bg-sunken);
    outline: 1.5px solid var(--accent-line);
  }
  .ruler {
    grid-column: 2;
    grid-row: 1;
    position: relative;
    overflow: hidden;
    background: var(--surface);
    border-bottom: 1px solid var(--line-strong);
  }
  .ruler canvas,
  .overview canvas {
    position: absolute;
    left: 0;
    top: 0;
  }
  .range {
    position: absolute;
    top: 0;
    bottom: 0;
    background: rgba(255, 255, 255, 0.08);
    border-left: 1px solid rgba(255, 255, 255, 0.5);
    border-right: 1px solid rgba(255, 255, 255, 0.5);
    pointer-events: none;
  }
  .marker {
    position: absolute;
    top: 0;
    bottom: 0;
    pointer-events: none;
  }
  .pin {
    position: absolute;
    left: -5px;
    bottom: 1px;
    width: 10px;
    height: 12px;
    background: var(--mc);
    clip-path: polygon(0 0, 100% 0, 100% 60%, 50% 100%, 0 60%);
    opacity: 0.9;
  }
  .marker.sel .pin {
    opacity: 1;
    outline: none;
    filter: drop-shadow(0 0 0 #fff) brightness(1.15);
  }
  .ml {
    position: absolute;
    left: 7px;
    bottom: 2px;
    padding: 0 4px;
    border-radius: 3px;
    background: var(--surface);
    line-height: 13px;
    font-size: 10px;
    color: var(--mc);
    white-space: nowrap;
    font-weight: 600;
  }
  .lh {
    grid-column: 1;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 6px 0 12px;
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-3);
    background: var(--bg-sunken);
  }
  .mini {
    width: 20px;
    height: 20px;
    display: grid;
    place-items: center;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--text-3);
  }
  .mini:hover {
    background: var(--hover);
    color: var(--text);
  }
  .story {
    grid-column: 2;
    grid-row: 2 / span 2;
    display: grid;
    grid-template-rows: auto auto;
    min-width: 0;
  }
  .tracks {
    grid-column: 1 / 3;
    grid-row: 4;
    display: grid;
    grid-template-columns: var(--head) minmax(0, 1fr);
    align-content: start;
    overflow-y: auto;
    overflow-x: hidden;
    min-height: 0;
    border-top: 1px solid var(--line-strong);
  }
  .tdiv {
    grid-column: 1 / 3;
    height: 4px;
    background: var(--bg-sunken);
    border-bottom: 1px solid var(--line);
  }
  .tail-h {
    border-right: 1px solid var(--line-strong);
    background: var(--surface);
    min-height: 60px;
  }
  .tail {
    min-height: 60px;
  }
  .corner2 {
    grid-column: 1;
    grid-row: 5;
    border-top: 1px solid var(--line);
    border-bottom: 0;
  }
  .overview {
    grid-column: 2;
    grid-row: 5;
    position: relative;
    background: var(--bg-sunken);
    border-top: 1px solid var(--line);
    overflow: hidden;
  }
  .vp {
    position: absolute;
    top: 1px;
    bottom: 1px;
    border-radius: 3px;
    background: rgba(255, 255, 255, 0.07);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.28);
    cursor: grab;
  }
  .over {
    position: absolute;
    top: 0;
    right: 0;
    pointer-events: none;
    overflow: hidden;
    z-index: 4;
  }
  .io {
    position: absolute;
    bottom: 0;
    background: rgba(255, 255, 255, 0.035);
    border-left: 1px solid rgba(255, 255, 255, 0.22);
    border-right: 1px solid rgba(255, 255, 255, 0.22);
  }
  /* Orb Cut Lite: my playhead is a clear neutral white (orange is the logo's) */
  .playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    margin-left: -0.5px;
    background: var(--playhead, #f4f6f9);
    box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.5);
    z-index: 2;
  }
  .head {
    position: absolute;
    top: 0;
    left: -6px;
    width: 13px;
    height: 15px;
    background: var(--playhead, #f4f6f9);
    clip-path: polygon(0 0, 100% 0, 100% 62%, 50% 100%, 0 62%);
  }
  /* Orb Cut Lite: everyone else's playhead: a thin line in their colour, their initials on the ruler */
  .peer {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    margin-left: -0.5px;
    background: var(--pc);
    opacity: 0.9;
  }
  .peer-tag {
    position: absolute;
    top: 3px;
    left: 50%;
    transform: translateX(-50%);
    min-width: 18px;
    height: 15px;
    padding: 0 4px;
    display: grid;
    place-items: center;
    font-size: 9.5px;
    font-weight: 650;
    line-height: 1;
    letter-spacing: 0.02em;
    border-radius: 4px;
    background: var(--pc);
    color: #0f1115;
    white-space: nowrap;
    border: 0;
    font-family: inherit;
    pointer-events: auto;
    cursor: pointer;
  }
  .peer.agent .peer-tag {
    border-radius: 8px;
  }
  .guide.drop {
    border-left: 1.5px solid var(--indicate, #7aa2f7);
    bottom: 0;
  }
  .drop-tag {
    position: absolute;
    top: 6px;
    left: 6px;
    padding: 2px 7px;
    border-radius: 5px;
    background: var(--indicate, #7aa2f7);
    color: #0f1115;
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
  }
  .guide {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 0;
  }
  .guide.snap {
    border-left: 1px solid rgba(255, 255, 255, 0.85);
    box-shadow: 0 0 6px rgba(255, 255, 255, 0.35);
  }
  .guide.blade {
    border-left: 1px solid rgba(255, 255, 255, 0.9);
  }
  .guide.peek {
    border-left: 1px dashed rgba(255, 255, 255, 0.5);
  }
  .marquee {
    position: absolute;
    z-index: 5;
    pointer-events: none;
    border: 1px solid rgba(255, 255, 255, 0.6);
    background: rgba(255, 255, 255, 0.06);
    border-radius: 2px;
  }
  .tip {
    position: absolute;
    z-index: 6;
    pointer-events: none;
    font-family: var(--font-mono);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    padding: 3px 7px;
    border-radius: 5px;
    background: rgba(15, 17, 21, 0.92);
    border: 1px solid var(--line-strong);
    color: var(--text);
    white-space: nowrap;
    box-shadow: var(--shadow-2);
  }
  .tip.bad {
    color: var(--danger);
  }
</style>
