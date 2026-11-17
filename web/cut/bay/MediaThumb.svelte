<script lang="ts">
  /*
   * A media's thumb in the bin: its poster (the locally cached one, else an inline one), else a
   * frame / waveform made from the file (or its stream), else a kind glyph. A corner badge says
   * where the file is when it isn't on this computer (A3 §2.2): in the cloud ☁, waiting ↓,
   * downloading ◌ 38%, failed ! (the bin makes the ! a retry). Local shows nothing.
   */
  import { onMount } from "svelte";
  import type { CutMedia } from "../../../shared/model/types";
  import { pendingOf, type PendingKind } from "../lib/preview/pending";
  import ProgressBar from "../components/ProgressBar.svelte";
  import BayIcon from "./BayIcon.svelte";
  import type { BayController } from "./controller.svelte";
  import { dbShape } from "./paint";

  let { ctl, media, badge = true }: { ctl: BayController; media: CutMedia; badge?: boolean } = $props();

  const GLYPH: Partial<Record<PendingKind, string>> = {
    cloud: "M7 18a5 5 0 1 1 .9-9.9A6 6 0 0 1 19.5 10 4 4 0 0 1 18 18z",
    queued: "M12 4v11M7 10.5l5 5 5-5M6 20h12",
    unavailable: "cloud-up",
  };

  /** poster URLs that failed to load (a missing cache file): the next candidate is tried */
  let broken = $state<string[]>([]);

  let canvas: HTMLCanvasElement | undefined = $state();
  let rev = $state(0);
  let visible = $state(false);
  let el: HTMLDivElement | undefined = $state();
  onMount(() => {
    const off = ctl.cache.subscribe(() => rev++);
    const io = new IntersectionObserver((es) => (visible = es.some((e) => e.isIntersecting)), { rootMargin: "200px" });
    if (el) io.observe(el);
    return () => (off(), io.disconnect());
  });

  const url = $derived(media.kind === "image" ? ctl.urlFor(media.id) : null);
  // a still is its own poster once it has a URL (the local file, or its stream)
  const candidates = $derived([...ctl.posterCandidates(media.id), ...(url ? [url] : [])]);
  const poster = $derived(candidates.find((u) => !broken.includes(u)) ?? null);
  const pend = $derived(badge ? pendingOf(ctl.mediaState(media.id)) : null);
  const tip = $derived.by(() => {
    if (!pend) return undefined;
    switch (pend.kind) {
      case "cloud": {
        const st = ctl.mediaState(media.id);
        return st.state === "cloud" && st.paused ? "Not on this computer · its download was cancelled" : "In the cloud · downloads when the timeline uses it";
      }
      case "failed":
        return `Didn't download${pend.reason ? `: ${pend.reason}` : ""}${pend.retrying ? " · trying again by itself" : ""}`;
      case "unavailable":
        return pend.reason ? `${pend.title}: ${pend.reason}` : pend.title;
      default:
        return pend.title;
    }
  });

  $effect(() => {
    void rev;
    if (!canvas || !visible || poster || media.kind === "image") return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const W = (canvas.width = 192);
    const H = (canvas.height = 108);
    ctx.clearRect(0, 0, W, H);
    if (media.kind === "video") {
      const secs = (media.duration_frames ?? 0) / (media.fps || 30);
      const img = ctl.cache.thumb(media.id, Math.min(1, secs / 3));
      if (!img) return;
      const iw = img.width;
      const ih = img.height;
      const s = Math.max(W / iw, H / ih);
      ctx.drawImage(img, (W - iw * s) / 2, (H - ih * s) / 2, iw * s, ih * s);
    } else if (media.kind === "audio") {
      const secs = (media.duration_frames ?? 0) / (media.fps || 30) || 30;
      const p = ctl.cache.waveform(media.id, secs);
      if (!p) return;
      const n = p.length / 2;
      ctx.fillStyle = "rgba(126,224,195,0.85)";
      for (let x = 0; x < W; x += 2) {
        const i0 = Math.floor((x / W) * n);
        const i1 = Math.max(i0 + 1, Math.floor(((x + 2) / W) * n));
        let lo = 0;
        let hi = 0;
        for (let i = i0; i < i1 && i < n; i++) {
          lo = Math.min(lo, p[i * 2]);
          hi = Math.max(hi, p[i * 2 + 1]);
        }
        const t = H / 2 - dbShape(hi) * H * 0.42;
        ctx.fillRect(x, t, 1.4, Math.max(1, (dbShape(hi) - dbShape(lo)) * H * 0.42));
      }
    }
  });
</script>

<div class="thumb" bind:this={el} data-kind={media.kind}>
  {#if poster}
    {#key poster}
      <img src={poster} alt="" draggable="false" loading="lazy" onerror={() => (broken = [...broken, poster])} />
    {/key}
  {:else}
    <canvas bind:this={canvas} aria-hidden="true"></canvas>
    <span class="ph"><BayIcon name={media.kind === "audio" ? "music" : media.kind === "image" ? "image" : "film"} size={18} /></span>
  {/if}
  {#if pend}
    <span class="st" data-state={pend.retrying ? "retrying" : pend.kind} title={tip}>
      {#if pend.kind === "downloading"}
        <ProgressBar variant="ring" value={pend.fraction} size={12} delay={0} decorative />
        {#if pend.percent}<span class="pc">{pend.percent}</span>{/if}
      {:else if pend.kind === "failed"}
        <span class="bang" aria-hidden="true">!</span>
      {:else if GLYPH[pend.kind]}
        <BayIcon name={GLYPH[pend.kind] ?? ""} size={12} />
      {/if}
      <span class="sr">{pend.title}</span>
    </span>
  {/if}
</div>

<style>
  .thumb {
    position: relative;
    width: 100%;
    aspect-ratio: 16 / 9;
    border-radius: 6px;
    overflow: hidden;
    background: linear-gradient(160deg, #1d2129, #14161b);
  }
  .thumb[data-kind="audio"] {
    background: linear-gradient(160deg, #15241f, #121815);
  }
  img,
  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    z-index: 1;
  }
  .ph {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: var(--text-3);
    opacity: 0.6;
  }
  /* the download-state badge, top right (local shows none) */
  .st {
    position: absolute;
    top: 4px;
    right: 4px;
    z-index: 2;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    height: 18px;
    min-width: 18px;
    padding: 0 4px;
    border-radius: 9px;
    background: rgba(11, 13, 16, 0.8);
    box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.08);
    color: var(--text-2);
    font-size: 10px;
    font-weight: 650;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    pointer-events: none;
  }
  .st[data-state="downloading"] {
    padding: 0 5px 0 3px;
    color: var(--text);
  }
  .st[data-state="failed"] {
    background: rgba(48, 16, 13, 0.92);
    box-shadow: 0 0 0 1px rgba(255, 90, 72, 0.45);
    color: var(--danger);
  }
  /* its next try is scheduled: it heals by itself (R2 MINOR-4) */
  .st[data-state="retrying"] {
    background: rgba(36, 33, 22, 0.92);
    box-shadow: 0 0 0 1px rgba(229, 193, 107, 0.45); /* Orb Cut Lite: --warn gold (was peach) */
    color: var(--warn);
  }
  .bang {
    font-size: 11px;
    font-weight: 800;
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
