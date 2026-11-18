/**
 * PreviewEngine: plays a cut doc in the DOM, frame-accurately, by drawing exactly what
 * `resolveFrame` says (model/resolve.ts).
 *
 * - Stage: a doc.width x doc.height box scaled to fit its host. One isolated layer per visual
 *   track (z-order = track order). In a layer, the outgoing clip of a transition draws first and
 *   the incoming one over it at its alpha (crossfade); a dip to black is a CSS `brightness()` —
 *   the same ramps the CLI renderer's ffmpeg `fade` filters apply.
 * - Media: a pool of `<video>`/`<img>`/`<audio>` elements keyed by clip id (elements with the same
 *   media are reused, so a split or a moved clip doesn't reload). Clips that start within the
 *   pre-roll horizon are loaded and parked on their first frame, so cuts play without a stall.
 * - Paused: every visible video seeks to (source frame + 0.5) / fps (the half-frame nudge lands
 *   inside the frame regardless of pts rounding); `requestVideoFrameCallback` says when the frame
 *   is on screen (`presented`). Seeks coalesce while scrubbing.
 * - Playing: a wall clock (frames = anchor + elapsed x fps x rate) drives everything; videos play
 *   natively at speed x rate and are re-seeked when they drift > 3 frames. A buffering video holds
 *   the clock (no running ahead of the picture). Reverse (J) and > 8x step by seeking.
 * - Audio: each audible clip's own media element, volume = gain (clamped to 1 in preview), muted
 *   when its track is muted/hidden or the gain is 0. Above 2x the preview is silent.
 * - Media not on this computer yet (no URL): a flat "pending" slate that says where its download
 *   is ("Waiting to download", "Downloading · 62%" with a 3 px accent bar, "Didn't download" +
 *   Retry). Playing over it plays on (A3 Rule A: nothing to buffer, the clock keeps going). The
 *   striped "Media missing" slate is only for clips whose media record was deleted. When a file
 *   lands (or its download moves on), `refreshMedia()` swaps the slate for the picture: at once
 *   while paused, and for a clip that is playing from the stream only once it's off screen.
 */
import { buildIndex, opaqueBackground, resolveFrame, upcoming, type Draw, type FrameResolution, type ResolveIndex } from "../../../../shared/model/resolve";
import type { ClipTransform } from "../../../../shared/model/types";
import { sequenceDuration } from "../../../../shared/model/doc";
import type { CutDoc, CutMedia, Generator } from "../../../../shared/model/types";
import type { MediaStatus } from "../readiness";
import { generatorDef } from "./generators";
import { joinParts } from "../progress";
import { pendingOf, type PendingInfo } from "./pending";
import { crossOriginFor } from "./thumbs";

export interface EngineOptions {
  /** playable URL for a media id: the local file, else the bridge's progressive stream; null = not here yet */
  urlFor(mediaId: string): string | null;
  mediaOf(mediaId: string): CutMedia | undefined;
  /** a media's download state (for the pending slate); without it a URL-less clip says "Not on this computer" */
  stateOf?(mediaId: string): MediaStatus | undefined;
  /** the pending slate's button: "Retry" (failed) or "Download" (in the cloud, not asked for) */
  onRetry?(mediaId: string): void;
  /** the playhead moved (every frame while playing, once per seek) */
  onFrame?(frame: number): void;
  /** play state changed */
  onState?(s: EngineState): void;
  /** seconds of pre-roll for upcoming clips */
  preroll?: number;
  /** max pooled media elements */
  poolSize?: number;
}

export interface EngineState {
  playing: boolean;
  /** signed play rate (J/K/L): -8..8 */
  rate: number;
  /** some visible video hasn't produced its frame yet */
  waiting: boolean;
  /** the frame the picture shows is presented (all visible videos have painted it) */
  presented: boolean;
  frame: number;
  loop: boolean;
}

interface Slot {
  key: string;
  mediaId: string | null;
  /** what it draws: the requested kind, or "pending" (no URL yet) / "missing" (deleted media) */
  kind: "video" | "image" | "audio" | "generator" | "missing" | "pending";
  /** the kind it was asked for (slots are reused by this, not by what they ended up drawing) */
  req: Draw["kind"] | "audio";
  el: HTMLElement;
  media?: HTMLMediaElement;
  /** generator JSON last rendered */
  gen?: string;
  lastUsed: number;
  /** currently part of the picture/sound */
  active: boolean;
  seekTarget: number | null;
  pendingSeek: number | null;
  ready: boolean;
  /** last presented media time (rVFC), seconds */
  presentedTime: number | null;
  url: string | null;
  layer: string | null;
  /** the media time last seen moving, and when (a stream that plays at readyState 2 is not buffering) */
  lastCt?: number;
  movedAt?: number;
}

/** how long a playing video may sit still below HAVE_FUTURE_DATA before it counts as buffering */
const STILL_MS = 250;

const RATES = [1, 2, 4, 8];
const DRIFT = 3; // frames
const hasRVFC = typeof HTMLVideoElement !== "undefined" && "requestVideoFrameCallback" in HTMLVideoElement.prototype;

export class PreviewEngine {
  readonly stage: HTMLDivElement;
  private host: HTMLElement | null = null;
  private bg: HTMLDivElement;
  private layers = new Map<string, HTMLDivElement>();
  private slots = new Map<string, Slot>();
  private doc: CutDoc | null = null;
  private ix: ResolveIndex | null = null;
  private res: FrameResolution | null = null;
  private opts: EngineOptions;
  private raf = 0;
  private anchorFrame = 0;
  private anchorTime = 0;
  private frameExact = 0;
  private ro: ResizeObserver | null = null;
  private stepBusyUntil = 0;
  private destroyed = false;
  private lastState = "";

  frame = 0;
  playing = false;
  rate = 1;
  /** loop range [start, end) or null; with `loop` on and no range: the whole sequence */
  range: { start: number; end: number } | null = null;
  loop = false;
  /** audio off entirely (the viewer's mute button) */
  muted = false;
  /** user volume 0..1 */
  volume = 1;

  constructor(opts: EngineOptions) {
    this.opts = opts;
    this.stage = document.createElement("div");
    this.stage.className = "orb-cut-stage";
    Object.assign(this.stage.style, { position: "absolute", left: "0", top: "0", transformOrigin: "0 0", overflow: "hidden", contain: "strict" } as CSSStyleDeclaration);
    this.bg = document.createElement("div");
    Object.assign(this.bg.style, { position: "absolute", inset: "0", zIndex: "0" } as CSSStyleDeclaration);
    this.stage.append(this.bg);
  }

  attach(host: HTMLElement): void {
    this.host = host;
    host.append(this.stage);
    this.ro = new ResizeObserver(() => this.fit());
    this.ro.observe(host);
    this.fit();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.slateTimer) clearTimeout(this.slateTimer);
    this.slateTimer = null;
    cancelAnimationFrame(this.raf);
    this.ro?.disconnect();
    for (const s of this.slots.values()) this.dispose(s);
    this.slots.clear();
    this.stage.remove();
  }

  /** scale the stage into the host (letterboxed) */
  fit(): void {
    if (!this.host || !this.doc) return;
    const W = this.doc.width;
    const H = this.doc.height;
    const hw = this.host.clientWidth;
    const hh = this.host.clientHeight;
    if (!hw || !hh) return;
    const k = Math.min(hw / W, hh / H);
    this.stage.style.width = `${W}px`;
    this.stage.style.height = `${H}px`;
    this.stage.style.transform = `translate(${(hw - W * k) / 2}px, ${(hh - H * k) / 2}px) scale(${k})`;
    // slates draw their copy at screen size, whatever the stage's scale
    this.stage.style.setProperty("--orb-inv", String(1 / k));
    this.stage.style.setProperty("--orb-vw", `${W * k}px`);
  }

  /**
   * A media's download moved on (state, URL): pending slates update, a clip whose file landed swaps
   * its slate for the picture, a clip streaming while paused (or off screen) moves to the local
   * file. A clip playing from the stream keeps it until it leaves the screen (no hiccup). The
   * paused frame redraws. Cheap when nothing changed: call it on every media state change.
   */
  refreshMedia(): void {
    if (this.destroyed) return;
    let changed = false;
    let pending = false;
    for (const s of [...this.slots.values()]) {
      if (!s.mediaId || s.kind === "generator") continue;
      if (s.kind === "pending" && s.active) pending = true;
      const url = this.opts.urlFor(s.mediaId);
      const deleted = !this.opts.mediaOf(s.mediaId);
      const stale = deleted ? s.kind !== "missing" && s.kind !== "audio" : url !== s.url || s.kind === "missing";
      if (!stale) continue;
      // keep a stream that is playing on screen; it moves to the local file when it is off screen
      if (s.url && url && this.playing && s.active) continue;
      this.dispose(s);
      this.slots.delete(s.key);
      changed = true;
    }
    if (changed || (pending && !this.playing)) this.render(this.frame, !this.playing);
  }

  get scale(): number {
    if (!this.host || !this.doc) return 1;
    return Math.min(this.host.clientWidth / this.doc.width, this.host.clientHeight / this.doc.height);
  }

  get duration(): number {
    return this.ix?.duration ?? 0;
  }

  setDoc(doc: CutDoc): void {
    const sizeChanged = !this.doc || this.doc.width !== doc.width || this.doc.height !== doc.height;
    this.doc = doc;
    this.ix = buildIndex(doc);
    this.bg.style.background = opaqueBackground(doc.background);
    // generators re-render on the next draw if their JSON changed; layers follow track order
    const ids = new Set(doc.tracks.map((t) => t.id));
    for (const [id, el] of this.layers) if (!ids.has(id)) (el.remove(), this.layers.delete(id));
    doc.tracks.forEach((t, i) => {
      const l = this.layer(t.id);
      l.style.zIndex = String(1 + i);
    });
    if (sizeChanged) this.fit();
    this.render(this.frame, !this.playing);
  }

  private layer(trackId: string): HTMLDivElement {
    let l = this.layers.get(trackId);
    if (!l) {
      l = document.createElement("div");
      Object.assign(l.style, { position: "absolute", inset: "0", isolation: "isolate" } as CSSStyleDeclaration);
      l.dataset.track = trackId;
      this.stage.append(l);
      this.layers.set(trackId, l);
    }
    return l;
  }

  // ---------------------------------------------------------------- transport

  seek(frame: number): void {
    const end = Math.max(0, this.duration);
    const f = Math.max(0, Math.min(Math.round(frame), Math.max(0, end - 1)));
    if (this.playing && this.rate > 0 && this.rate <= 8) {
      this.anchorFrame = f;
      this.anchorTime = performance.now();
      this.frameExact = f;
      this.render(f, false, true);
    } else {
      this.frameExact = f;
      this.render(f, true);
    }
    this.opts.onFrame?.(this.frame);
  }

  step(n: number): void {
    if (this.playing) this.pause();
    this.seek(this.frame + n);
  }

  play(rate = 1): void {
    if (!this.doc) return;
    if (this.duration <= 0) return;
    const [lo, hi] = this.bounds();
    if (rate > 0 && this.frame >= hi - 1) this.frame = lo;
    if (rate < 0 && this.frame <= lo) this.frame = hi - 1;
    this.rate = rate;
    this.playing = true;
    this.anchorFrame = this.frame;
    this.frameExact = this.frame;
    this.anchorTime = performance.now();
    this.render(this.frame, false, true);
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame((t) => this.tick(t));
    this.emit();
  }

  pause(): void {
    if (!this.playing) return;
    this.playing = false;
    cancelAnimationFrame(this.raf);
    for (const s of this.slots.values()) s.media?.pause();
    this.rate = 1;
    this.render(this.frame, true);
    this.emit();
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play(1);
  }

  /** J/K/L: L speeds up forward (1, 2, 4, 8x), J backward, K stops */
  shuttle(dir: -1 | 0 | 1): void {
    if (dir === 0) return this.pause();
    if (!this.playing || Math.sign(this.rate) !== dir) return this.play(dir);
    const i = RATES.indexOf(Math.abs(this.rate));
    const next = RATES[Math.min(RATES.length - 1, i + 1)] * dir;
    this.play(next);
  }

  setLoop(on: boolean): void {
    this.loop = on;
    this.emit();
  }

  setMuted(m: boolean): void {
    this.muted = m;
    this.applyAudio(this.res);
  }

  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, v));
    this.applyAudio(this.res);
  }

  private bounds(): [number, number] {
    const d = this.duration;
    if (this.range && this.range.end > this.range.start) return [Math.max(0, this.range.start), Math.min(d, this.range.end)];
    return [0, d];
  }

  private tick(now: number): void {
    if (!this.playing || this.destroyed) return;
    this.raf = requestAnimationFrame((t) => this.tick(t));
    const fps = this.doc!.fps;
    const [lo, hi] = this.bounds();
    const native = this.rate > 0 && this.rate <= 8;
    if (native && this.anyBuffering()) {
      // hold the clock while a visible video buffers
      this.anchorFrame = this.frameExact;
      this.anchorTime = now;
      this.emit();
      return;
    }
    if (!native && now < this.stepBusyUntil) return;
    let fx = this.anchorFrame + ((now - this.anchorTime) / 1000) * fps * this.rate;
    if (fx >= hi || fx < lo) {
      if (this.loop || this.range) {
        fx = this.rate > 0 ? lo + ((fx - lo) % Math.max(1, hi - lo)) : hi - 1;
        this.anchorFrame = fx;
        this.anchorTime = now;
        this.frameExact = fx;
        this.render(Math.floor(fx), !native, true);
        this.opts.onFrame?.(this.frame);
        return;
      }
      this.frame = Math.max(lo, Math.min(hi - 1, Math.floor(fx)));
      this.pause();
      this.opts.onFrame?.(this.frame);
      return;
    }
    this.frameExact = fx;
    const f = Math.floor(fx);
    if (f !== this.frame) {
      if (native) this.render(f, false);
      else {
        // reverse or very fast: seek-step (paused frames), throttled to what the decoder keeps up with
        this.render(f, true);
        this.stepBusyUntil = now + 1000 / Math.min(30, fps);
      }
      this.opts.onFrame?.(f);
    }
    if (native) this.correctDrift(fx);
  }

  private anyBuffering(): boolean {
    const now = performance.now();
    let any = false;
    for (const s of this.slots.values()) {
      if (!s.active || !s.media || s.kind !== "video") continue;
      const m = s.media;
      const ct = m.currentTime;
      if (s.lastCt !== ct) {
        s.lastCt = ct;
        s.movedAt = now;
      }
      if (m.paused || m.readyState >= 3) continue;
      // WebKit can play a progressive stream at readyState 2 for its whole length: only a video
      // whose time stopped moving holds the clock (else the clock stalls while the picture runs on)
      if (m.readyState < 2 || now - (s.movedAt ?? 0) > STILL_MS) any = true;
    }
    return any;
  }

  private correctDrift(fx: number): void {
    const res = this.res;
    if (!res || !this.doc) return;
    const fps = this.doc.fps;
    const frac = fx - Math.floor(fx);
    const check = (clipId: string, sourceTime: number, speed: number) => {
      const s = this.slots.get(clipId);
      if (!s?.media || !s.active) return;
      const want = sourceTime + (frac * speed) / fps;
      const have = s.media.currentTime;
      if (Math.abs(have - want) * fps > DRIFT * Math.max(1, speed * this.rate)) s.media.currentTime = want;
      const pr = speed * this.rate;
      if (Math.abs(s.media.playbackRate - pr) > 1e-3) s.media.playbackRate = Math.min(16, Math.max(0.0625, pr));
      if (s.media.paused) void s.media.play().catch(() => {});
    };
    for (const l of res.layers) for (const d of l.draws) if (d.kind === "video") check(d.clipId, d.sourceTime, d.speed);
    for (const a of res.audio) check(a.clipId, a.sourceTime, a.speed);
  }

  private emit(): void {
    const st = this.state;
    const key = `${st.playing}|${st.rate}|${st.waiting}|${st.presented}|${st.loop}`;
    if (key === this.lastState) return;
    this.lastState = key;
    this.opts.onState?.(st);
  }

  get state(): EngineState {
    let waiting = false;
    let unready = false;
    let presented = true;
    for (const s of this.slots.values()) {
      if (!s.active || s.kind !== "video") continue;
      if (!s.ready) unready = true;
      if (!this.playing && hasRVFC && s.presentedTime === null) presented = false;
    }
    // playing over a stream that ran dry (readyState 2) holds the clock (anyBuffering): that is waiting too
    waiting = unready || (this.playing && this.anyBuffering());
    return { playing: this.playing, rate: this.rate, waiting, presented: presented && !unready, frame: this.frame, loop: this.loop };
  }

  /** what is on screen now (for the viewer's overlays and QA) */
  get resolution(): FrameResolution | null {
    return this.res;
  }

  // ---------------------------------------------------------------- drawing

  /**
   * Draw frame `f`. `paused`: videos seek to the exact frame and stay paused. `jump`: a
   * discontinuity while playing (seek/loop): re-seek every video.
   */
  private render(f: number, paused: boolean, jump = false): void {
    if (!this.ix || !this.doc) return;
    this.frame = f;
    const res = resolveFrame(this.ix, f, this.opts.mediaOf);
    this.res = res;
    const now = performance.now();
    const used = new Set<string>();
    const fps = this.doc.fps;
    for (const layer of res.layers) {
      const host = this.layer(layer.trackId);
      layer.draws.forEach((d, i) => {
        const s = this.slotFor(d.clipId, d.kind, d.mediaId);
        used.add(s.key);
        s.lastUsed = now;
        s.active = true;
        if (s.el.parentElement !== host) host.append(s.el);
        const st = s.el.style;
        st.visibility = "visible";
        st.opacity = String(d.opacity);
        st.filter = d.brightness < 1 ? `brightness(${d.brightness})` : "";
        st.zIndex = String(1 + i);
        st.mixBlendMode = d.blend === "add" ? "plus-lighter" : "normal";
        if (s.kind === "video" || s.kind === "image") (s.el as HTMLVideoElement).style.objectFit = d.fit === "cover" ? "cover" : d.fit === "fill" ? "fill" : "contain";
        // cut-lite: the clip's transform (elements are pooled: set or cleared on every draw). A title
        // places itself (generators.ts); slates stay full frame.
        const placed = s.kind === "video" || s.kind === "image" || (s.kind === "generator" && !generatorDef(d.generator?.kind)?.placesItself);
        st.transform = placed ? layerTransformCss(d.transform, this.doc!.width, this.doc!.height) : "";
        if (s.kind === "generator") this.drawGenerator(s, d.generator, d.transform);
        if (s.kind === "missing") this.drawMissing(s, d);
        if (s.kind === "pending") this.drawPending(s);
        if (s.media && s.kind === "video") this.drive(s, d.sourceTime, d.sourceFrame, d.speed, paused, jump, fps);
      });
    }
    for (const a of res.audio) {
      let s = this.slots.get(a.clipId);
      if (!s) {
        s = this.slotFor(a.clipId, "audio", a.mediaId);
      }
      used.add(s.key);
      s.lastUsed = now;
      s.active = true;
      if (s.kind === "audio" && s.media) this.drive(s, a.sourceTime, Math.floor(a.sourceTime * fps), a.speed, paused, jump, fps);
    }
    // everything else: hidden, paused
    for (const s of this.slots.values()) {
      if (used.has(s.key)) continue;
      if (s.active) {
        s.active = false;
        s.el.style.visibility = "hidden";
        s.el.style.opacity = "0";
        s.media?.pause();
      }
    }
    this.applyAudio(res);
    if (!paused) this.preroll(f);
    this.evict();
    this.emit();
  }

  private drive(s: Slot, sourceTime: number, sourceFrame: number, speed: number, paused: boolean, jump: boolean, fps: number): void {
    const m = s.media!;
    if (paused) {
      if (!m.paused) m.pause();
      const t = (sourceFrame + 0.5) / fps;
      this.seekSlot(s, t);
    } else {
      const pr = Math.min(16, Math.max(0.0625, speed * this.rate));
      if (Math.abs(m.playbackRate - pr) > 1e-3) m.playbackRate = pr;
      if (jump || m.paused) {
        if (jump || Math.abs(m.currentTime - sourceTime) * fps > 1.5) {
          s.pendingSeek = null;
          m.currentTime = sourceTime;
        }
        void m.play().catch(() => {});
      }
    }
  }

  private seekSlot(s: Slot, t: number): void {
    const m = s.media!;
    if (s.seekTarget !== null && Math.abs(s.seekTarget - t) < 1e-4 && (m.seeking || s.ready)) return;
    if (m.seeking) {
      s.pendingSeek = t; // scrubbing: apply when the current seek lands
      return;
    }
    if (Math.abs(m.currentTime - t) < 1e-4 && s.ready && s.seekTarget !== null) return;
    s.seekTarget = t;
    s.ready = m.readyState >= 2 && Math.abs(m.currentTime - t) < 1e-4;
    s.presentedTime = null;
    if (m.readyState >= 1) m.currentTime = t;
    else s.pendingSeek = t;
  }

  private applyAudio(res: FrameResolution | null): void {
    if (!res) return;
    const audible = new Map(res.audio.map((a) => [a.clipId, a.gain] as const));
    const silent = this.muted || (this.playing && Math.abs(this.rate) > 2) || !this.playing;
    for (const s of this.slots.values()) {
      if (!s.media) continue;
      const g = audible.get(s.key);
      if (g === undefined || silent || g <= 0) {
        if (!s.media.muted) s.media.muted = true;
      } else {
        s.media.muted = false;
        s.media.volume = Math.max(0, Math.min(1, g * this.volume));
      }
    }
  }

  private preroll(f: number): void {
    if (!this.ix || !this.doc) return;
    const horizon = Math.round((this.opts.preroll ?? 1.5) * this.doc.fps * Math.max(1, this.rate));
    for (const u of upcoming(this.ix, f, horizon)) {
      const c = u.clip;
      if (c.media == null) continue;
      const m = this.opts.mediaOf(c.media);
      if (!m) continue;
      const kind = m.kind === "image" ? "image" : m.kind === "audio" ? "audio" : "video";
      const s = this.slotFor(c.id, kind, c.media);
      s.lastUsed = performance.now();
      if (s.active || !s.media) continue;
      const t = (c.in + (u.at - u.start) * (c.speed || 1)) / this.doc.fps;
      if (Math.abs(s.media.currentTime - t) > 1e-3 && !s.media.seeking) this.seekSlot(s, t);
    }
  }

  private slotFor(clipId: string, kind: Draw["kind"] | "audio", mediaId: string | null): Slot {
    const have = this.slots.get(clipId);
    if (have && have.req === kind && have.mediaId === mediaId) return have;
    if (have) {
      this.dispose(have);
      this.slots.delete(clipId);
    }
    // reuse an idle element of the same media (split clips, moved clips)
    if (mediaId && (kind === "video" || kind === "audio" || kind === "image")) {
      for (const [k, s] of this.slots) {
        if (!s.active && s.mediaId === mediaId && s.req === kind) {
          this.slots.delete(k);
          s.key = clipId;
          s.seekTarget = null;
          this.slots.set(clipId, s);
          return s;
        }
      }
    }
    const s = this.create(clipId, kind, mediaId);
    this.slots.set(clipId, s);
    return s;
  }

  private create(key: string, req: Slot["req"], mediaId: string | null): Slot {
    let kind: Slot["kind"] = req;
    // a deleted media record is "missing"; a known media without a URL yet is "pending"
    const known = mediaId ? !!this.opts.mediaOf(mediaId) : false;
    const url = mediaId && known ? this.opts.urlFor(mediaId) : null;
    let el: HTMLElement;
    let media: HTMLMediaElement | undefined;
    if ((kind === "video" || kind === "image") && !url) kind = known ? "pending" : "missing";
    if (kind === "video") {
      const v = document.createElement("video");
      v.preload = "auto";
      v.playsInline = true;
      v.muted = true;
      v.disablePictureInPicture = true;
      // the bridge's local stream is another origin and serves CORS: "anonymous" keeps frames readable
      const co = crossOriginFor(url!);
      if (co) v.crossOrigin = co;
      v.src = url!;
      el = v;
      media = v;
    } else if (kind === "audio") {
      const a = document.createElement("audio");
      a.preload = "auto";
      a.muted = true;
      if (url) {
        const co = crossOriginFor(url);
        if (co) a.crossOrigin = co;
        a.src = url;
      }
      el = a;
      media = url ? a : undefined;
    } else if (kind === "image") {
      const img = document.createElement("img");
      img.decoding = "async";
      img.draggable = false;
      img.src = url!;
      el = img;
    } else {
      el = document.createElement("div");
    }
    Object.assign(el.style, { position: "absolute", inset: "0", width: "100%", height: "100%", visibility: "hidden", opacity: "0", pointerEvents: "none" } as CSSStyleDeclaration);
    const s: Slot = { key, mediaId, kind, req, el, media, lastUsed: performance.now(), active: false, seekTarget: null, pendingSeek: null, ready: false, presentedTime: null, url, layer: null };
    if (media) this.wire(s);
    return s;
  }

  private wire(s: Slot): void {
    const m = s.media!;
    const onSeeked = () => {
      if (s.pendingSeek !== null) {
        const t = s.pendingSeek;
        s.pendingSeek = null;
        s.seekTarget = t;
        m.currentTime = t;
        return;
      }
      s.ready = true;
      if (hasRVFC && s.kind === "video") {
        (m as HTMLVideoElement).requestVideoFrameCallback((_n, meta) => {
          s.presentedTime = meta.mediaTime;
          this.emit();
        });
      } else s.presentedTime = m.currentTime;
      this.emit();
    };
    m.addEventListener("seeked", onSeeked);
    m.addEventListener("loadedmetadata", () => {
      if (s.pendingSeek !== null) {
        const t = s.pendingSeek;
        s.pendingSeek = null;
        s.seekTarget = t;
        m.currentTime = t;
      }
    });
    m.addEventListener("canplay", () => {
      if (!m.seeking) s.ready = true;
      this.emit();
    });
    m.addEventListener("waiting", () => this.emit());
    m.addEventListener("canplaythrough", () => this.emit());
    m.addEventListener("stalled", () => this.emit());
    m.addEventListener("playing", () => {
      s.ready = true;
      this.emit();
    });
    m.addEventListener("error", () => {
      s.ready = true;
      this.emit();
    });
  }

  private drawGenerator(s: Slot, g: Generator | null, transform: ClipTransform | null = null): void {
    if (!this.doc) return;
    const def = generatorDef(g?.kind);
    const tf = def?.placesItself ? transform : null;
    const json = JSON.stringify([g, this.doc.width, this.doc.height, tf]);
    if (s.gen === json) return;
    s.gen = json;
    s.el.style.background = "";
    if (!def || !g) {
      s.el.replaceChildren();
      s.el.textContent = "";
      return;
    }
    def.render(s.el, g, { width: this.doc.width, height: this.doc.height, transform: tf });
  }

  /** the deleted media's clip name, for the missing slate (the media record is gone) */
  private clipName(clipId: string): string | null {
    const c = this.doc?.clips.find((x) => x.id === clipId);
    return typeof c?.name === "string" && c.name.trim() ? c.name.trim() : null;
  }

  /** The striped slate: only for a clip whose media record was deleted (or an unknown generator). */
  private drawMissing(s: Slot, d: Draw): void {
    const media = typeof d.mediaId === "string";
    const title = media ? "Media missing" : "Missing generator";
    const sub = media ? `${this.clipName(d.clipId) ?? "The file"} was removed from this cut` : String(d.generator?.kind ?? "");
    const key = `missing:${title}|${sub}`;
    if (s.gen === key || !this.doc) return;
    s.gen = key;
    s.el.replaceChildren();
    s.el.dataset.slate = "missing";
    s.el.style.background = "repeating-linear-gradient(135deg, #1a1d24 0 24px, #15171d 24px 48px)";
    s.el.append(slateBox(title, sub, null, null));
  }

  private slateTimer: ReturnType<typeof setTimeout> | null = null;
  /** a countdown is on screen: redraw the paused frame in a second (playing redraws anyway) */
  private tickSlates(): void {
    if (this.slateTimer || this.destroyed) return;
    this.slateTimer = setTimeout(() => {
      this.slateTimer = null;
      if (!this.playing && !this.destroyed) this.render(this.frame, true);
    }, 1000);
  }

  /** The flat pending slate (A3 §3.7): --raised-2, the file name, a 3 px bar for the download. */
  private drawPending(s: Slot): void {
    if (!s.mediaId || !this.doc) return;
    const st = this.opts.stateOf?.(s.mediaId);
    const p: PendingInfo = pendingOf(st) ?? { kind: "cloud", title: "Not on this computer", fraction: null, percent: null, reason: null, action: null };
    const name = this.opts.mediaOf(s.mediaId)?.name ?? "";
    let action: string | null = p.action && this.opts.onRetry ? p.action : null;
    let note = p.kind === "failed" ? p.reason : null;
    // a retryable failure tries again by itself: say when, and offer to do it now
    if (st?.state === "failed" && st.retryable && st.retryAt && st.retryAt > Date.now()) {
      const secs = Math.max(1, Math.ceil((st.retryAt - Date.now()) / 1000));
      note = joinParts(note, `Trying again in ${secs} s`);
      if (action) action = "Try now";
      this.tickSlates();
    }
    const key = `pending:${p.kind}|${p.title}|${name}|${note ?? ""}|${p.fraction === null ? "" : Math.floor(p.fraction * 1000)}|${action ?? ""}`;
    if (s.gen === key) return;
    s.gen = key;
    s.el.replaceChildren();
    s.el.dataset.slate = p.kind;
    s.el.style.background = "var(--raised-2, #21252d)";
    const mediaId = s.mediaId;
    s.el.append(slateBox(p.title, name, note, action ? { label: action, run: () => this.opts.onRetry?.(mediaId) } : null));
    // the bar: the accent fill while downloading (dim and full when the size is unknown), an empty
    // track while waiting, --danger when it failed; none for "in the cloud" / "still uploading"
    if (p.kind === "downloading" || p.kind === "queued" || p.kind === "failed") {
      const bar = document.createElement("div");
      bar.className = "orb-slate-bar";
      Object.assign(bar.style, { position: "absolute", left: "0", right: "0", bottom: "0", height: "calc(3px * var(--orb-inv, 1))", background: "var(--raised-3, #2a2f38)" } as CSSStyleDeclaration);
      const fill = document.createElement("div");
      const f = p.kind === "downloading" ? (p.fraction ?? 1) : p.kind === "failed" ? 1 : 0;
      Object.assign(fill.style, {
        height: "100%",
        width: `${(f * 100).toFixed(1)}%`,
        // (warn while its next try is scheduled: it heals by itself, R2 MINOR-4)
        background: p.kind === "failed" ? (p.retrying ? "var(--warn, #e5c16b)" : "var(--danger, #ff5a48)") : "var(--accent, #e7eaef)",
        opacity: p.kind === "downloading" && p.fraction === null ? "0.4" : "1",
        transition: "width 200ms linear",
      } as CSSStyleDeclaration);
      bar.append(fill);
      s.el.append(bar);
    }
  }

  private evict(): void {
    const max = this.opts.poolSize ?? 14;
    if (this.slots.size <= max) return;
    const idle = [...this.slots.values()].filter((s) => !s.active).sort((a, b) => a.lastUsed - b.lastUsed);
    while (this.slots.size > max && idle.length) {
      const s = idle.shift()!;
      this.dispose(s);
      this.slots.delete(s.key);
    }
  }

  private dispose(s: Slot): void {
    if (s.media) {
      s.media.pause();
      s.media.removeAttribute("src");
      try {
        s.media.load();
      } catch {
        /* detached */
      }
    }
    s.el.remove();
  }

  /** frames of the sequence (non-hidden tracks) */
  static durationOf(doc: CutDoc): number {
    return sequenceDuration(doc);
  }
}

/**
 * A slate's centred copy, drawn at screen size: the box counter-scales the stage (`--orb-inv`, set
 * by `fit`) so a 13 px title stays 13 px in a small viewer, and is at most 86 % of the picture wide.
 */
function slateBox(title: string, sub: string, reason: string | null, action: { label: string; run: () => void } | null): HTMLDivElement {
  const box = document.createElement("div");
  box.className = "orb-slate";
  Object.assign(box.style, {
    position: "absolute",
    left: "50%",
    top: "50%",
    transform: "translate(-50%, -50%) scale(var(--orb-inv, 1))",
    maxWidth: "calc(var(--orb-vw, 640px) * 0.86)",
    display: "grid",
    justifyItems: "center",
    gap: "3px",
    textAlign: "center",
    fontFamily: "var(--font, -apple-system, BlinkMacSystemFont, system-ui, sans-serif)",
    color: "var(--text, #eceef2)",
    whiteSpace: "nowrap",
  } as CSSStyleDeclaration);
  const line = (text: string, size: string, color: string, weight = "500") => {
    const el = document.createElement("div");
    el.textContent = text;
    Object.assign(el.style, { fontSize: size, color, fontWeight: weight, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", lineHeight: "1.35" } as CSSStyleDeclaration);
    return el;
  };
  box.append(line(title, "var(--t-md, 14px)", "var(--text, #eceef2)", "600"));
  if (sub) box.append(line(sub, "var(--t-sm, 12px)", "var(--text-2, #a4aab6)"));
  if (reason) box.append(line(reason, "var(--t-xs, 11px)", "var(--text-3, #929aa8)"));
  if (action) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn sm";
    b.textContent = action.label;
    Object.assign(b.style, { pointerEvents: "auto", marginTop: "8px", background: "var(--raised-3, #2a2f38)" } as CSSStyleDeclaration);
    b.addEventListener("pointerdown", (e) => e.stopPropagation());
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      action.run();
    });
    box.append(b);
  }
  return box;
}

/**
 * cut-lite: the CSS transform that puts a full-frame layer element (W x H, its picture fitted by
 * object-fit and centred) where the renderer puts it: scaled by `scale` about its centre, the centre
 * moved to (x * W, y * H). "" without a transform (the full frame, as before).
 */
export function layerTransformCss(t: ClipTransform | null | undefined, W: number, H: number): string {
  if (!t) return "";
  const dx = (t.x - 0.5) * W;
  const dy = (t.y - 0.5) * H;
  return `translate(${+dx.toFixed(3)}px, ${+dy.toFixed(3)}px) scale(${t.scale})`;
}
