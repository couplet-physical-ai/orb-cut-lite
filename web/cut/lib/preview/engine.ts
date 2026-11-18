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
 *   pre-roll horizon (3 s while playing) are loaded and parked on their first frame, so cuts play
 *   without a stall. 3 s, not less: on a link barely faster than the media the clip on screen soon
 *   has its data through its end and then only downloads past it (every element streams its own
 *   copy, and one on screen can't be stopped); the earlier the next clip starts loading, the more of
 *   the link goes to frames that will be shown. Much longer and a short pre-rolled clip loads past
 *   its own end while it waits. An element pre-rolling for one clip is never taken for another (two
 *   upcoming clips of one file would hand it back and forth, re-seeking it every frame).
 * - Paused: every visible video seeks to (source frame + 0.5) / fps (the half-frame nudge lands
 *   inside the frame regardless of pts rounding); `requestVideoFrameCallback` says when the frame
 *   is on screen (`presented`). Seeks coalesce while scrubbing.
 * - Playing: a wall clock (frames = anchor + elapsed x fps x rate) drives everything; videos play
 *   natively at speed x rate and are re-seeked when they drift > 3 frames. Reverse (J) and > 8x
 *   step by seeking (paused frames).
 * - A playing media that doesn't play is one of two things. "Doesn't play": its time stands still
 *   (2 frames, at any readyState), or (rVFC) its picture has stood still for 300 ms (250 ms within
 *   a second of a try at native play) while its currentTime ran on (WebKit runs currentTime on for
 *   a player that waits for data, then snaps it back to the picture when it is paused).
 *   - Starving: its place isn't buffered. Playback holds (below) to rebuffer and it is never
 *     seeked into the missing data: such a seek throws away the request bringing it and asks the
 *     network again, which is how a slow network became a seek storm (and, holding for each seek, a
 *     stutter).
 *   - Waiting with data: its next frames are buffered but the browser won't play them (WebKit holds
 *     a player, time frozen, until it expects to play through, which on a link barely faster than
 *     the media, or with a second element streaming the same file, takes many seconds of buffer).
 *     It is paused (so its currentTime is its picture) and stepped through its own buffer with the
 *     clock running: a seek half the drift tolerance ahead whenever it falls the tolerance behind
 *     (<= 6.7 seeks/s at 30 fps; a seek inside the buffer lands in a few ms and doesn't touch the
 *     network). It is tried at native play again once 2 s are buffered ahead (at most every 0.5 s,
 *     backing off to 4 s while tries fail).
 *   2 frames is under the drift tolerance, so either is decided before drift correction would seek.
 * - Hold (forward play): when a media that is seen or heard is starving, seeking (other than a step
 *   through its buffer, for 150 ms) or below HAVE_CURRENT_DATA, playback HOLDS: the clock freezes,
 *   EVERY media element is paused where it is (picture and sound freeze; no element plays on past
 *   its clip while the clock waits) and `waiting` is true. The held frame is the picture: a video
 *   whose picture had stopped while its currentTime ran on is put back on its picture (seeked there
 *   at once, not left to snap back by itself later), and the frozen clock follows the media furthest
 *   back when it is more than a frame off its place (back to one behind it, on to one a step ahead;
 *   up to 1 s, never into frames with other clips), so a hold never seeks a media forward and its
 *   picture never moves while the clock stands still. While held, an element more than the drift
 *   tolerance away from its place at the held frame is seeked only if that place is buffered (or it
 *   is more than a second away). The hold lifts once every active media can play: not seeking,
 *   HAVE_CURRENT_DATA, and >= 1 s buffered ahead, or within 1 s of its end, or held for 1 s (then it
 *   is tried; a try that holds again, then or within a second of running, backs off to 2 s, then
 *   4 s). Not HAVE_ENOUGH_DATA alone: WebKit reports it for a player that waits with its time frozen.
 *   WebKit also freezes a paused media's `buffered` (it keeps loading; the ranges move on only when it
 *   plays): a held or stepped media short of data has them brought up to date by a play() + pause()
 *   in one task (moves nothing) at most every 250 ms, so a hold ends on the data that arrived.
 * - Start (play, and the end of a hold): every active media plays from where it is (no seek) while
 *   the clock stays on the frame until each of them has moved; one that moves first is paused until
 *   the rest do, so nothing runs ahead of the others or of the clock. Then the clock runs from the
 *   place of the one furthest back (back with it, if WebKit shows it further back once it plays: the
 *   picture never catches up while the clock stands still). After 120 ms one that hasn't moved but has
 *   data is left to the steps (the clock runs); one without data holds again. A media the browser
 *   refuses to play (autoplay policy) isn't waited for. A start shows `waiting` too (the viewer's
 *   spinner appears after 200 ms).
 * - Hidden tab: no rAF, so nothing would keep native playback on its clips: it pauses when the
 *   document is hidden (visibilitychange).
 * - Idle elements (not on screen, not pre-rolling) are paused with preload="metadata", and while
 *   playing they are parked at their media's end: a browser keeps downloading a paused element's
 *   whole file whatever `preload` says (WebKit), and every element streams its own copy, so an idle
 *   one would take bandwidth from the one on screen (cuts often take several clips from one file).
 *   Each element carries its clip id (`data-clip`) once drawn.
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
  /** seconds of pre-roll for upcoming clips (default PREROLL_S) */
  preroll?: number;
  /** max pooled media elements */
  poolSize?: number;
}

export interface EngineState {
  playing: boolean;
  /** signed play rate (J/K/L): -8..8 */
  rate: number;
  /** some visible video hasn't produced its frame yet, or playback is held for a stalled media */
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
  /** starting: its time when it was told to play (it has started once its time moves on from here) */
  startCt?: number;
  /** when it was last stepped through its buffer (a seek that lands at once: no hold for it) */
  stepAt?: number;
  /** idle while playing: parked at this time near its end, so it stops downloading */
  parkAt?: number;
  /** forward play: paused and stepped through its buffer (it doesn't play natively) */
  stepping?: boolean;
  /** stepped: tried at native play again no sooner than this; failed tries in a row; the last try */
  retryAt?: number;
  tries?: number;
  triedAt?: number;
  /** rVFC watches its frames: the last frame presented (when, its media time) since it was marked */
  frames?: boolean;
  frameAt?: number;
  frameMt?: number;
  /** told to play, or seeked while playing: when, and its time then */
  markAt?: number;
  markCt?: number;
  /** disposed (its frame watch stops) */
  gone?: boolean;
  /** paused: when its `buffered` was last brought up to date (`refresh`) */
  nudgeAt?: number;
}

/** upcoming clips load this far ahead while playing (s; see the header) */
const PREROLL_S = 3;
/** a playing media whose time hasn't moved for this many frames (and at least STUCK_MIN_MS) is stalled */
const STUCK_FRAMES = 2;
const STUCK_MIN_MS = 34;
/** a held media can resume with this much buffered ahead, or this close to its end (s) */
const AHEAD_S = 1;
/** ...or once the hold is this old (ms): it is tried (the start waits for it to move); a try that holds again (or within RETRY_HOLD_MS) doubles it, up to 4x */
const PROBE_MS = 1000;
const RETRY_HOLD_MS = 1000;
/** an idle element parks this far before its media's end (s) */
const PARK_S = 0.1;
/** a step through a media's own buffer that hasn't landed after this long (ms) holds after all */
const STEP_GRACE_MS = 150;
/** starting: how long a media with data may take to move before it is left to the steps (ms) */
const START_MS = 120;
/** a stepped media is tried at native play again with this much buffered ahead of its place (s)... */
const RETRY_AHEAD_S = 2;
/** ...no sooner than RETRY_MS after it began stepping, doubling with each failed try up to RETRY_MAX_MS */
const RETRY_MS = 500;
const RETRY_MAX_MS = 4000;
/** playing on its own this long after a try: its next stepping starts the tries afresh (ms) */
const TRIED_MS = 2000;
/** held or starting: the clock follows a media back that is more than FOLLOW_FRAMES behind its place, up to FOLLOW_S */
const FOLLOW_FRAMES = 1;
const FOLLOW_S = 1;
/** rVFC: a playing video whose picture hasn't changed for LIE_MS while its currentTime ran LIE_S past it doesn't play */
const LIE_MS = 300;
const LIE_S = 0.25;
/** ...within a second of a native try of a stepped media (it lied before: caught sooner) */
const TRY_LIE_MS = 250;
const TRY_LIE_S = 0.2;
/** a playing video held with its last picture older than this (ms) and its currentTime past it goes back to the picture */
const STALE_MS = 100;
/** a paused media short of data has its `buffered` brought up to date at most this often (ms; `refresh`) */
const NUDGE_MS = 250;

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
  /**
   * forward play: "run" (the clock runs), "hold" (clock frozen, every media paused until all can
   * play), "start" (clock frozen, the media told to play, until each has moved)
   */
  private phase: "run" | "hold" | "start" = "run";
  private heldAt = 0;
  private startedAt = 0;
  /** starts tried in a row that held again (the probe backs off: 1 s, 2 s, then every 4 s) */
  private retries = 0;
  /** clip ids that come on within the pre-roll horizon (as of the last draw while playing) */
  private prerolling = new Set<string>();
  private onVisibility = (): void => {
    if (document.visibilityState === "hidden" && this.playing) this.pause();
  };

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
    document.addEventListener("visibilitychange", this.onVisibility);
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
    document.removeEventListener("visibilitychange", this.onVisibility);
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
      // a jump while playing: hold on the new frame, move the media there, start together
      this.frameExact = f;
      this.hold(performance.now(), false, true);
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
    const native = rate > 0 && rate <= 8;
    // forward play starts like the end of a hold: the clock waits for the media to move
    this.phase = native ? "start" : "run";
    this.anchorFrame = this.frame;
    this.frameExact = this.frame;
    this.anchorTime = performance.now();
    this.render(this.frame, false, true);
    if (native) this.start(performance.now());
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame((t) => this.tick(t));
    this.emit();
  }

  pause(): void {
    if (!this.playing) return;
    this.playing = false;
    this.phase = "run";
    cancelAnimationFrame(this.raf);
    for (const s of this.slots.values()) {
      s.media?.pause();
      s.stepping = false;
    }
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
    if (native) {
      if (this.phase !== "run") {
        // held or starting: the clock stays on the frame
        this.anchorFrame = this.frameExact;
        this.anchorTime = now;
        if (this.phase === "hold") {
          if (this.settleHeld(now)) this.start(now);
        } else {
          const next = this.started(now);
          if (typeof next === "number") this.run(now, next);
          else if (next === "hold") this.hold(now, true);
        }
        this.emit();
        return;
      }
      if (this.stalled(now, this.frameExact)) return this.hold(now);
    }
    if (!native && now < this.stepBusyUntil) return;
    let fx = this.anchorFrame + ((now - this.anchorTime) / 1000) * fps * this.rate;
    if (fx >= hi || fx < lo) {
      if (this.loop || this.range) {
        fx = this.rate > 0 ? lo + ((fx - lo) % Math.max(1, hi - lo)) : hi - 1;
        this.anchorFrame = fx;
        this.anchorTime = now;
        this.frameExact = fx;
        // (a loop jump: hold there, the media move, then start together)
        if (native) this.hold(now, false, true);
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
    if (native) {
      this.correctDrift(fx, now);
      // a clip that just came on can't play yet: hold now, before anything plays on
      if (this.stalled(now, fx)) this.hold(now);
    }
  }

  /** forward play is held or starting (the clock waits) */
  private get held(): boolean {
    return this.playing && this.phase !== "run";
  }

  /** a playing media whose time hasn't moved for this long (ms) is still: 2 frames, under the drift tolerance */
  private get stuckMs(): number {
    return Math.max(STUCK_MIN_MS, (STUCK_FRAMES * 1000) / this.doc!.fps);
  }

  /**
   * Some media that is seen or heard can't keep up with forward play at `fx` (see the header): a
   * seek other than a step through its buffer (or one that hasn't landed in STEP_GRACE_MS), no
   * current data, or starving (it doesn't play — stepped, still for 2 frames, or its picture still —
   * and its place isn't buffered). Also notes when each active media's time last moved.
   */
  private stalled(now: number, fx: number): boolean {
    let any = false;
    this.eachActive(fx, (s, m, want, speed) => {
      const ct = m.currentTime;
      if (s.lastCt !== ct) {
        s.lastCt = ct;
        s.movedAt = now;
      }
      // (one that is paused by itself, ended, or broken is not waited for: correctDrift restarts it)
      if ((m.paused && !s.stepping) || m.error || m.ended) return;
      if (m.seeking) {
        if (s.stepAt === undefined || now - s.stepAt > STEP_GRACE_MS) any = true;
      } else if (m.readyState < 2) any = true;
      else if ((s.stepping || now - (s.movedAt ?? now) >= this.stuckMs || this.lying(s, m, now, speed)) && !this.hasData(m, Math.max(ct, want) + this.tolerance(speed))) any = true;
    });
    return any;
  }

  /** the drift tolerance in source seconds (3 frames, scaled by the play rate) */
  private tolerance(speed: number): number {
    return (DRIFT * Math.max(1, speed * this.rate)) / this.doc!.fps;
  }

  /** its data from where it is up to `to` (s) is buffered (or it is at its end) */
  private hasData(m: HTMLMediaElement, to: number, from = m.currentTime): boolean {
    if (Number.isFinite(m.duration) && to >= m.duration - 1e-3) to = m.duration - 1e-3;
    const b = m.buffered;
    for (let i = 0; b && i < b.length; i++) if (b.start(i) <= from + 1e-3 && b.end(i) >= to) return true;
    return false;
  }

  /**
   * The picture a video last showed: the last frame presented since it was last told to play or
   * seeked while playing (rVFC), else where it was then. null without rVFC (or for audio).
   */
  private shown(s: Slot): { at: number; t: number } | null {
    // (a video drawn fully transparent may present no frames at all)
    if (!s.frames || !(Number(s.el.style.opacity || "1") > 0)) return null;
    if (s.frameAt !== undefined && s.frameMt !== undefined) return { at: s.frameAt, t: s.frameMt };
    if (s.markAt !== undefined && s.markCt !== undefined) return { at: s.markAt, t: s.markCt };
    return null;
  }

  /**
   * rVFC: a playing video whose picture hasn't changed for LIE_MS while its currentTime ran LIE_S
   * past it isn't playing (WebKit runs currentTime on for a player that waits for data, then snaps it
   * back to the picture when it is paused or seeked).
   */
  private lying(s: Slot, m: HTMLMediaElement, now: number, speed: number): boolean {
    const p = this.shown(s);
    if (!p || m.paused || m.seeking) return false;
    const tried = s.triedAt !== undefined && now - s.triedAt < 1000;
    return now - p.at > (tried ? TRY_LIE_MS : LIE_MS) && m.currentTime - p.t > (tried ? TRY_LIE_S : LIE_S) * Math.max(1, speed * this.rate);
  }

  /**
   * WebKit freezes a paused media's `buffered` (it keeps loading, but the ranges only move on once it
   * plays again; measured: 9 s at 4.13-4.75 while 4 s more arrived), so a held or stepped media would
   * look starved until a probe. A play() and pause() in one task brings them up to date without
   * moving its time or its picture. Muted for it (not a sound, however short, from a held clip). At
   * most every NUDGE_MS; never while seeking or ended (play() would restart an ended media from the top).
   */
  private refresh(s: Slot, m: HTMLMediaElement, now: number): void {
    if (!m.paused || m.seeking || m.ended || m.error || now - (s.nudgeAt ?? -Infinity) < NUDGE_MS) return;
    s.nudgeAt = now;
    const muted = m.muted;
    m.muted = true;
    void m.play().catch(() => {});
    m.pause();
    m.muted = muted;
  }

  /** where it is now while it plays (lying is measured from here); the frames since tell where its picture went */
  private mark(s: Slot, m: HTMLMediaElement, now: number): void {
    s.markAt = now;
    s.markCt = m.currentTime;
    s.frameAt = undefined;
    s.frameMt = undefined;
  }

  /** play it (if paused; an ended media stays on its last frame: play() would restart it from the top) */
  private playMedia(s: Slot, m: HTMLMediaElement, now: number): void {
    if (!m.paused || m.ended || m.error) return;
    this.mark(s, m, now);
    void m.play().catch(() => {});
  }

  /** seek a media (dropping a scrub seek waiting to apply); one that is playing is marked there */
  private place(s: Slot, m: HTMLMediaElement, t: number): void {
    s.pendingSeek = null;
    m.currentTime = t;
    if (!m.paused) this.mark(s, m, performance.now());
  }

  /**
   * Freeze: the clock on the frame on screen, every media paused where it is. The held frame is the
   * picture: a video whose picture had stopped while its currentTime ran on (rVFC; WebKit would snap
   * it back once paused) is put back on its picture, then the clock follows the picture
   * (`followPicture`). Not on a jump (a seek or loop while playing: the media move to the new frame,
   * which isn't drawn yet).
   */
  private hold(now: number, retry = false, jump = false): void {
    // (held again within a second of a start: that start failed too, the next try waits longer)
    const early = !jump && this.phase === "run" && now - this.startedAt < RETRY_HOLD_MS;
    this.phase = "hold";
    this.heldAt = now;
    this.retries = retry || early ? this.retries + 1 : 0;
    this.anchorFrame = this.frameExact;
    this.anchorTime = now;
    if (!jump) {
      // (a smaller lie snaps back harmlessly: the clock follows it on the next ticks)
      this.eachActive(this.frameExact, (s, m, _want, speed) => {
        const p = this.shown(s);
        if (!p || m.paused || m.seeking || m.error) return;
        const ahead = m.currentTime - p.t;
        if (now - p.at > STALE_MS && ahead > this.tolerance(speed) && ahead <= FOLLOW_S * Math.max(1, speed * this.rate)) {
          m.pause();
          this.place(s, m, p.t);
        }
      });
    }
    for (const s of this.slots.values()) if (s.media && !s.media.paused) s.media.pause();
    if (!jump) this.followPicture(now);
    this.emit();
  }

  /**
   * Held: the frozen clock follows the picture, to the place of the active media furthest back when
   * that is more than FOLLOW_FRAMES off the held frame (up to FOLLOW_S; not into frames with other
   * clips on screen). Back: a media behind its place is never seeked forward while the clock stands
   * still (the picture would jump) and a start doesn't wait while it catches up (the picture would
   * run); forward: a media a step ahead of its place isn't seeked back to it.
   */
  private followPicture(now: number): void {
    const fps = this.doc!.fps;
    let off = Infinity;
    this.eachActive(this.frameExact, (_s, m, want, speed) => {
      if (m.error || m.ended || m.readyState < 1) return;
      const d = ((m.currentTime - want) * fps) / Math.max(1e-3, speed);
      // (further off than FOLLOW_S: not a picture the clock should go to; settleHeld seeks it)
      if (Math.abs(d) <= FOLLOW_S * fps) off = Math.min(off, d);
    });
    if (Number.isFinite(off) && Math.abs(off) > FOLLOW_FRAMES) this.moveFrozen(this.frameExact + off, now);
  }

  /** the frozen clock to `fx`: within the range, and not into frames with other clips on screen (or heard) */
  private moveFrozen(fx: number, now: number): void {
    const [lo, hi] = this.bounds();
    fx = Math.max(lo, Math.min(fx, hi - 1));
    const g = this.sameClipsToward(Math.floor(fx));
    if (g !== Math.floor(fx)) fx = g;
    if (Math.abs(fx - this.frameExact) < 1e-6) return;
    this.frameExact = fx;
    this.anchorFrame = fx;
    this.anchorTime = now;
    const f = Math.floor(fx);
    if (f !== this.frame) {
      this.render(f, false);
      this.opts.onFrame?.(f);
    }
  }

  /** from the frame on screen toward `f`: the last frame with the same clips on screen (and heard) */
  private sameClipsToward(f: number): number {
    if (!this.ix || !this.res) return this.frame;
    const key = (r: FrameResolution) =>
      [...r.layers.flatMap((l) => l.draws.map((d) => d.clipId)), ...r.audio.map((a) => a.clipId)].sort().join("|");
    const cur = key(this.res);
    const dir = f < this.frame ? -1 : 1;
    let g = this.frame;
    while (g !== f && key(resolveFrame(this.ix, g + dir, this.opts.mediaOf)) === cur) g += dir;
    return g;
  }

  /**
   * While held: keep everything paused, follow the picture back, seek a media that is ahead of its
   * place at the held frame (the clock followed another one back past it) or more than the drift
   * tolerance off it (behind past where the clock can follow) only into data it has, and say whether
   * every active media can play now.
   */
  private settleHeld(now: number): boolean {
    let ready = true;
    const late = now - this.heldAt >= PROBE_MS * 2 ** Math.min(this.retries, 2);
    for (const s of this.slots.values()) if (s.media && !s.media.paused) s.media.pause();
    // (WebKit reports a paused media's true time a moment after the pause: the clock follows it)
    this.followPicture(now);
    const fps = this.doc!.fps;
    this.eachActive(this.frameExact, (s, m, want, speed) => {
      if (m.error) return;
      const ct = m.currentTime;
      const ahead = ((ct - want) * fps) / Math.max(1e-3, speed) > FOLLOW_FRAMES;
      // (only into data it has, or a long way: a seek into missing data restarts the request bringing it)
      if ((ahead || this.drifted(ct, want, speed)) && !m.seeking && (this.hasData(m, want + 1 / fps, want) || Math.abs(ct - want) > FOLLOW_S)) this.place(s, m, want);
      // (paused, its buffered ranges don't move on by themselves: see what has arrived)
      if (!canResume(m, false)) this.refresh(s, m, now);
      if (!canResume(m, late)) ready = false;
    });
    return ready;
  }

  /**
   * Start (play, the end of a hold): every active media plays from where it is (no seek; a stepped
   * one is tried natively again); the clock stays on the frame until each has moved (`started`).
   */
  private start(now: number): void {
    this.phase = "start";
    this.startedAt = now;
    this.anchorFrame = this.frameExact;
    this.anchorTime = now;
    this.eachActive(this.frameExact, (s, m, _want, speed) => {
      const pr = playRate(speed * this.rate);
      if (Math.abs(m.playbackRate - pr) > 1e-3) m.playbackRate = pr;
      s.stepping = false;
      s.startCt = m.currentTime;
      // (a try: WebKit may run its currentTime on with the picture still; `lying` catches that sooner)
      s.triedAt = now;
      this.playMedia(s, m, now);
    });
  }

  /**
   * Starting: once every active media has moved from where it was told to play (a currentTime that
   * runs on without its picture is caught in TRY_LIE_MS once running), the clock runs from
   * the place of the one furthest back: `lead` seconds (> 0: the clock starts that far along, in step
   * with it, at most 0.1 s; < 0: WebKit showed it further back once it played, and the clock follows
   * it back). Those that moved first wait, paused, for the rest. "hold" if one can't play after all
   * (seeking, no current data); else "wait". After START_MS one that hasn't moved but has data is left
   * to the steps (run, 0 s); one without data holds. A media the browser refused to play (paused by
   * itself), ended or broken is not waited for.
   */
  private started(now: number): number | "hold" | "wait" {
    let unready = false;
    const moved: { s: Slot; m: HTMLMediaElement }[] = [];
    let waiting = false;
    let dataless = false;
    let lead = Infinity;
    this.eachActive(this.frameExact, (s, m, want, speed) => {
      if (m.error || m.ended) return;
      if (m.seeking || m.readyState < 2) {
        unready = true;
        return;
      }
      const ct = m.currentTime;
      s.startCt ??= ct;
      if (Math.abs(ct - s.startCt) > 1e-3) {
        moved.push({ s, m });
        lead = Math.min(lead, (ct - want) / Math.max(1e-3, speed * this.rate));
      } else if (!m.paused) {
        waiting = true;
        if (!this.hasData(m, Math.max(ct, want) + this.tolerance(speed))) dataless = true;
      }
    });
    if (unready) return "hold";
    const late = now - this.startedAt >= START_MS;
    if (waiting && late && dataless) return "hold";
    if (waiting && !late) {
      // nothing runs ahead of the clock or of the others: one that moved waits, paused
      for (const { m } of moved) if (!m.paused) m.pause();
      return "wait";
    }
    for (const { s, m } of moved) this.playMedia(s, m, now);
    // (the browser holds back one that has data: the clock runs and correctDrift steps it)
    if (waiting) return 0;
    return Number.isFinite(lead) ? Math.max(-FOLLOW_S, Math.min(lead, 0.1)) : 0;
  }

  /** every active media is playing: the clock runs from the held frame, `lead` seconds ago (< 0: back) */
  private run(now: number, lead = 0): void {
    this.phase = "run";
    if (lead < 0) this.moveFrozen(this.frameExact + lead * this.doc!.fps * this.rate, now);
    this.anchorFrame = this.frameExact;
    this.anchorTime = now - Math.max(0, lead) * 1000;
    this.eachActive(this.frameExact, (s, m) => {
      s.lastCt = m.currentTime;
      s.movedAt = now;
    });
  }

  /** off its place by more than the drift tolerance (frames, scaled by the play rate) */
  private drifted(have: number, want: number, speed: number): boolean {
    return Math.abs(have - want) * this.doc!.fps > DRIFT * Math.max(1, speed * this.rate);
  }

  /** each active media of the frame on screen (once) and where it should be at `fx` (seconds) */
  private eachActive(fx: number, fn: (s: Slot, m: HTMLMediaElement, want: number, speed: number) => void): void {
    const res = this.res;
    if (!res || !this.doc) return;
    const fps = this.doc.fps;
    const frac = fx - Math.floor(fx);
    const seen = new Set<string>();
    const one = (clipId: string, sourceTime: number, speed: number) => {
      if (seen.has(clipId)) return;
      seen.add(clipId);
      const s = this.slots.get(clipId);
      if (!s?.media || !s.active) return;
      fn(s, s.media, sourceTime + (frac * speed) / fps, speed);
    };
    for (const l of res.layers) for (const d of l.draws) if (d.kind === "video") one(d.clipId, d.sourceTime, d.speed);
    for (const a of res.audio) one(a.clipId, a.sourceTime, a.speed);
  }

  /**
   * Running: each active media keeps to its place.
   * - Playing: re-seeked when it drifts past the tolerance while it plays (or is ahead, or paused).
   *   One that doesn't play (still for 2 frames and behind by more than the tolerance, or its picture
   *   still while its currentTime runs on) is paused and stepped if its next frames are buffered;
   *   without them it is starving (`stalled` holds).
   * - Stepped (paused, so its currentTime is its picture): a seek half the tolerance ahead whenever it
   *   falls the tolerance behind, into its buffer only; tried at native play again once
   *   RETRY_AHEAD_S is buffered ahead of its place, at most every RETRY_MS (doubling while tries fail).
   */
  private correctDrift(fx: number, now: number): void {
    const fps = this.doc!.fps;
    this.eachActive(fx, (s, m, want, speed) => {
      const pr = playRate(speed * this.rate);
      if (Math.abs(m.playbackRate - pr) > 1e-3) m.playbackRate = pr;
      if (m.error) return;
      const ct = m.currentTime;
      const tol = this.tolerance(speed);
      if (s.stepping) {
        if (m.seeking) return;
        // (paused, its buffered ranges don't move on by themselves: kept up to date while it is short)
        if (!this.hasData(m, want + RETRY_AHEAD_S * Math.max(1, speed * this.rate))) this.refresh(s, m, now);
        if (ct > want + tol) this.place(s, m, want);
        else if (ct < want - tol) {
          const to = want + tol / 2;
          if (this.hasData(m, to + 1 / fps)) {
            s.stepAt = now;
            this.place(s, m, to);
          }
        } else if (now >= (s.retryAt ?? 0) && this.hasData(m, want + RETRY_AHEAD_S * Math.max(1, speed * this.rate))) {
          // enough buffered to play through: natively again (back to the steps if it doesn't move)
          s.stepping = false;
          s.triedAt = now;
          s.lastCt = ct;
          s.movedAt = now;
          this.playMedia(s, m, now);
        }
        return;
      }
      if (!m.paused && !m.seeking && ((want - ct > tol && now - (s.movedAt ?? now) >= this.stuckMs) || this.lying(s, m, now, speed))) {
        // it doesn't play: with its next frames buffered (the browser waits to play through), step it
        const to = want + tol / 2;
        if (this.hasData(m, to + 1 / fps)) this.toStepping(s, m, now, to);
        return;
      }
      // drift: it plays (or is paused, or ahead) but is off its place
      if (this.drifted(ct, want, speed) && (m.paused || ct > want || s.movedAt === now)) this.place(s, m, want);
      // (playing on its own for a while: the next stepping starts its tries afresh)
      if (s.movedAt === now && now - (s.triedAt ?? -Infinity) > TRIED_MS) s.tries = 0;
      this.playMedia(s, m, now);
    });
  }

  /** it doesn't play: paused (so its currentTime is its picture) and stepped from `to` (`correctDrift`) */
  private toStepping(s: Slot, m: HTMLMediaElement, now: number, to: number): void {
    s.stepping = true;
    s.tries = (s.tries ?? 0) + 1;
    s.retryAt = now + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (s.tries - 1));
    s.stepAt = now;
    m.pause();
    this.place(s, m, to);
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
    // playback held for a stalled media, or starting (waiting for the media to move): waiting too
    waiting = unready || this.held;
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
        if (s.el.dataset.clip !== d.clipId) s.el.dataset.clip = d.clipId;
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
      if (s.el.dataset.clip !== a.clipId) s.el.dataset.clip = a.clipId;
      if (s.kind === "audio" && s.media) this.drive(s, a.sourceTime, Math.floor(a.sourceTime * fps), a.speed, paused, jump, fps);
    }
    // everything else: hidden, paused
    for (const s of this.slots.values()) {
      if (used.has(s.key)) continue;
      if (s.active) {
        s.active = false;
        s.stepping = false;
        s.tries = 0;
        s.el.style.visibility = "hidden";
        s.el.style.opacity = "0";
        s.media?.pause();
      }
    }
    this.applyAudio(res);
    const rolling = paused ? null : this.preroll(f);
    if (!rolling) this.prerolling.clear();
    // only what is on screen (or heard) and what pre-rolls keeps loading: idle elements stop pulling
    // the stream the playing ones need (they are paused above)
    for (const s of this.slots.values()) {
      if (!s.media) continue;
      const busy = s.active || !!rolling?.has(s.key);
      const want = busy ? "auto" : "metadata";
      if (s.media.preload !== want) s.media.preload = want;
      // (WebKit ignores preload once loading: while playing, an idle element is parked at its end)
      if (!busy && !paused) this.park(s);
    }
    this.evict();
    this.emit();
  }

  private drive(s: Slot, sourceTime: number, sourceFrame: number, speed: number, paused: boolean, jump: boolean, fps: number): void {
    const m = s.media!;
    if (paused) {
      if (!m.paused) m.pause();
      const t = (sourceFrame + 0.5) / fps;
      this.seekSlot(s, t);
      return;
    }
    const pr = playRate(speed * this.rate);
    if (Math.abs(m.playbackRate - pr) > 1e-3) m.playbackRate = pr;
    // a discontinuity (play, seek, loop) or a clip coming on: move it when it isn't on its frame (an
    // element parked on it plays from there; a coalesced scrub seek still waiting is replaced)
    const move = s.pendingSeek !== null || Math.abs(m.currentTime - sourceTime) * fps > (jump ? 1 : 1.5);
    if (this.phase === "hold") {
      // held: it stays paused; a jump still moves it, and the hold starts it with the rest
      if (!m.paused) m.pause();
      if (jump && move) this.place(s, m, sourceTime);
      return;
    }
    // (stepped through its buffer: paused, correctDrift moves it)
    if (s.stepping && !jump) return;
    if (jump || m.paused) {
      s.stepping = false;
      if (move) this.place(s, m, sourceTime);
      const now = performance.now();
      s.lastCt = m.currentTime;
      s.movedAt = now;
      // (starting: it has started once its time moves on from here)
      if (this.phase === "start") s.startCt = m.currentTime;
      this.playMedia(s, m, now);
    }
  }

  /** parked at its media's end (an idle element, so it stops downloading) */
  private parked(s: Slot): boolean {
    return s.parkAt !== undefined && !!s.media && Math.abs(s.media.currentTime - s.parkAt) < 0.25;
  }

  /**
   * Stop an idle element downloading: park it near its media's end. A paused element keeps pulling
   * its whole file whatever `preload` says (WebKit), each element its own copy; a seek to the end
   * ends that request (the last few KB load) and the element keeps its metadata, so reusing it later
   * costs one seek, as before.
   */
  private park(s: Slot): void {
    const m = s.media!;
    if (this.parked(s) || m.readyState < 1 || !Number.isFinite(m.duration) || m.duration <= PARK_S) return;
    const t = m.duration - PARK_S;
    s.parkAt = t;
    if (Math.abs(m.currentTime - t) < 0.25) return; // at its end already: nothing more to load
    s.pendingSeek = null;
    s.seekTarget = null;
    m.currentTime = t;
  }

  private seekSlot(s: Slot, t: number): void {
    const m = s.media!;
    if (s.seekTarget !== null && Math.abs(s.seekTarget - t) < 1e-4 && (m.seeking || s.ready)) return;
    // (a parked element's seek to its end isn't waited for: this one replaces it)
    if (m.seeking && !this.parked(s)) {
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

  /** load and park the clips that come on within the pre-roll horizon; their slot keys */
  private preroll(f: number): Set<string> {
    const keys = new Set<string>();
    if (!this.ix || !this.doc) return keys;
    const horizon = Math.round((this.opts.preroll ?? PREROLL_S) * this.doc.fps * Math.max(1, this.rate));
    const ups = upcoming(this.ix, f, horizon);
    this.prerolling = new Set(ups.map((u) => u.clip.id));
    for (const u of ups) {
      const c = u.clip;
      if (c.media == null) continue;
      const m = this.opts.mediaOf(c.media);
      if (!m) continue;
      const kind = m.kind === "image" ? "image" : m.kind === "audio" ? "audio" : "video";
      const s = this.slotFor(c.id, kind, c.media, true);
      s.lastUsed = performance.now();
      keys.add(s.key);
      if (s.active || !s.media) continue;
      const t = (c.in + (u.at - u.start) * (c.speed || 1)) / this.doc.fps;
      if (Math.abs(s.media.currentTime - t) > 1e-3 && (!s.media.seeking || this.parked(s))) this.seekSlot(s, t);
    }
    return keys;
  }

  private slotFor(clipId: string, kind: Draw["kind"] | "audio", mediaId: string | null, forPreroll = false): Slot {
    const have = this.slots.get(clipId);
    if (have && have.req === kind && have.mediaId === mediaId) return have;
    if (have) {
      this.dispose(have);
      this.slots.delete(clipId);
    }
    // reuse an idle element of the same media (split clips, moved clips), but not one pre-rolling for
    // another clip: two upcoming clips of one file would take it from each other on every frame,
    // re-seeking it each time, and neither would load (a clip drawn now may take one if nothing else is idle)
    if (mediaId && (kind === "video" || kind === "audio" || kind === "image")) {
      let pick: Slot | undefined;
      for (const s of this.slots.values()) {
        if (s.active || s.mediaId !== mediaId || s.req !== kind) continue;
        if (!this.prerolling.has(s.key)) {
          pick = s;
          break;
        }
        if (!forPreroll) pick ??= s;
      }
      if (pick) {
        this.slots.delete(pick.key);
        pick.key = clipId;
        pick.seekTarget = null;
        this.slots.set(clipId, pick);
        return pick;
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
    // rVFC (where the browser has it): the picture's own clock, for a video that "plays" while its
    // picture stands still (`lying`)
    const v = m as HTMLVideoElement;
    if (s.kind === "video" && typeof v.requestVideoFrameCallback === "function") {
      s.frames = true;
      const onPicture = (at: number, meta: VideoFrameCallbackMetadata) => {
        if (this.destroyed || s.gone) return;
        s.frameAt = Number.isFinite(at) ? at : performance.now();
        s.frameMt = meta.mediaTime;
        v.requestVideoFrameCallback(onPicture);
      };
      v.requestVideoFrameCallback(onPicture);
    }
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
    s.gone = true;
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

/** a media's playbackRate for a clip speed x play rate (what browsers accept) */
function playRate(r: number): number {
  return Math.min(16, Math.max(0.0625, r));
}

/**
 * A held media can play again: it isn't seeking and has its current frame, and it has >= AHEAD_S
 * buffered ahead, or is within AHEAD_S of its end, or the hold is `late` (it is tried: the start
 * waits for it to move). Not readyState alone: WebKit reports HAVE_FUTURE_DATA and even
 * HAVE_ENOUGH_DATA for a player that waits for data with its time frozen (HAVE_ENOUGH_DATA counts only
 * where the browser reports no buffered ranges at all), and a WebKit progressive stream can play at
 * HAVE_CURRENT_DATA (so readyState is never the only way out).
 */
function canResume(m: HTMLMediaElement, late: boolean): boolean {
  if (m.seeking || m.readyState < 2) return false;
  if (late) return true;
  const t = m.currentTime;
  if (Number.isFinite(m.duration) && m.duration - t <= AHEAD_S) return true;
  const b = m.buffered;
  if (!b || b.length === 0) return m.readyState >= 4;
  for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 1e-3 && b.end(i) - t >= AHEAD_S) return true;
  return false;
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
