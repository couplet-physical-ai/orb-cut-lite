// @vitest-environment happy-dom
/**
 * Preview playback sync (desync BRIEF, 2026-11-17: while a stalled incoming clip held the clock,
 * the outgoing clip's <video> played ~5 s past its out point). The engine drives fake media
 * elements whose position, readyState, seeking, buffered and play/pause the test controls, on a
 * manual rAF + performance.now clock (60 Hz ticks, a 30 fps doc). It proves: a stall HOLDS
 * playback (clock frozen, every media paused on the held frame, `waiting`); everything resumes
 * together from the held frame; resuming re-seeks nothing (no hold/seek loop); a WebKit stream at
 * readyState 2 with data buffered ahead resumes (and one without is tried, not waited on forever);
 * a hidden tab pauses.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyDoc, type Clip, type CutDoc, type CutMedia } from "../../shared/model";
import { PreviewEngine } from "../../web/cut/lib/preview";

const FPS = 30;
const TICK = 1000 / 60; // rAF interval, ms
const SEEK_MS = 40; // a seek lands this long after its data is there
const STEP_MS = 5; // a seek inside what a slow stream has loaded lands this fast
const FRAME = 1 / FPS; // s
const DRIFT = 3 * FRAME; // the engine's drift tolerance, s
const SNAP_MS = 50; // WebKit: a paused media's currentTime snaps back to its picture this long after the pause
const LIE_MS = 300; // the engine: a playing video whose picture stood still this long while its currentTime ran on...
const LIE_S = 0.25; // ...this far doesn't play
const TRY_LIE_MS = 250; // (the same within a second of a native try)

/** the fake network */
interface Net {
  /** can a media get data at source time `t` (s) at clock time `now` (ms)? */
  ok(t: number, now: number): boolean;
  /** the readyState data gives: 4, or 2 for a WebKit progressive stream (which plays at HAVE_CURRENT_DATA) */
  level: 2 | 4;
  /** seconds `buffered` reports ahead of the position while it has data */
  ahead: number;
  /**
   * A slow stream instead (`ok`/`level`/`ahead` unused), modelled on what WebKit measured on a
   * throttled link: each element loads `rate` seconds of media per second from where it was last
   * seeked outside what it has (that seek starts a new request: SEEK_MS once data is there); a seek
   * inside what it has lands in STEP_MS and loses nothing. Like WebKit's player it is
   * HAVE_ENOUGH_DATA with >= 2 s loaded ahead, HAVE_FUTURE_DATA with less, HAVE_CURRENT_DATA with
   * none; once out of data, or after a seek or play() below HAVE_ENOUGH_DATA, a playing element WAITS
   * with its time frozen (at readyState 3) until it has 2 s ahead again, then plays on by itself.
   */
  rate?: number;
}

/** a media element under the test's control (installed over a real happy-dom <video>/<audio>) */
class FakeMedia {
  t = 0;
  paused = true;
  seeking = false;
  readyState = 1; // metadata known
  rate = 1;
  ended = false;
  readonly duration = 61;
  /** every write to currentTime: when (clock ms), where to (s), and whether it was on screen */
  readonly seeks: { at: number; to: number; shown: boolean; net: boolean }[] = [];
  readonly el: HTMLMediaElement;
  private seekLeft = 0;
  /** slow-stream mode: loaded [loadedFrom, loadedTo] (s), and waiting for 2 s ahead before it plays */
  private loadedFrom = 0;
  private loadedTo = 0;
  /** slow-stream mode: seeks that had to ask the network again (outside what it had) */
  netSeeks = 0;
  private stuck = true;
  /** play() rejects (an autoplay policy): it stays paused */
  refuse = false;
  /** ms a play() takes before its time starts moving */
  lag = 0;
  private lagLeft = 0;
  /** clock ms before which its time won't move while it plays, however often it is told to (WebKit waiting to play through) */
  waitUntil = 0;
  /** where it was last seeked to: what it loads from there stays buffered (the healthy/dry network modes) */
  private seekFrom = 0;
  /**
   * Starving at HAVE_FUTURE_DATA (WebKit; healthy/dry modes): from source time `at` until clock ms
   * `until` it reports readyState 3 with nothing buffered past `at`, its time won't move, and a seek
   * past `at` doesn't land.
   */
  starve: { at: number; until: number } | null = null;
  /**
   * WebKit: while it "plays" without moving, its currentTime runs on at its rate from where it
   * stopped (its picture, `t`, doesn't); a pause snaps it back to the picture SNAP_MS later, a seek
   * at once. (A lie, as far as the picture goes.)
   */
  lies = false;
  /**
   * WebKit (measured in Copper): while paused, `buffered` keeps what it was when it was paused or a
   * seek landed, though its data keeps arriving; play() brings it up to date (a play() and pause() in
   * one task does, and moves nothing).
   */
  freezes = false;
  private snap: { n: number; s: number; e: number } | null = null;
  /** play() calls the browser took (when, and whether it was muted then) */
  plays = 0;
  readonly playLog: { at: number; muted: boolean }[] = [];
  private lieFrom: number | null = null;
  private snapAt: number | null = null;
  private snapCt = 0;
  /** rVFC: frame callbacks (on each new picture: a seek landing, a new frame while playing) */
  private frameCbs: ((now: number, meta: { mediaTime: number; presentedFrames: number }) => void)[] = [];
  private presented = 0;
  private readonly clock: () => number;
  private readonly net: Net;

  constructor(el: HTMLMediaElement, clock: () => number, net: Net, rvfc = false) {
    this.el = el;
    this.clock = clock;
    this.net = net;
    if (rvfc && el.tagName === "VIDEO")
      Object.defineProperty(el, "requestVideoFrameCallback", { configurable: true, value: (cb: (typeof this.frameCbs)[number]) => (this.frameCbs.push(cb), this.frameCbs.length) });
    Object.defineProperties(el, {
      currentTime: { configurable: true, get: () => this.reported(), set: (v: number) => this.seekTo(Number(v)) },
      paused: { configurable: true, get: () => this.paused },
      seeking: { configurable: true, get: () => this.seeking },
      readyState: { configurable: true, get: () => this.readyState },
      ended: { configurable: true, get: () => this.ended },
      error: { configurable: true, get: () => null },
      duration: { configurable: true, get: () => this.duration },
      buffered: { configurable: true, get: () => this.buffered() },
      playbackRate: { configurable: true, get: () => this.rate, set: (v: number) => void (this.rate = Number(v)) },
      play: { configurable: true, value: () => (this.play(), this.refuse ? Promise.reject(new Error("NotAllowedError")) : Promise.resolve()) },
      pause: { configurable: true, value: () => this.pause() },
      load: { configurable: true, value: () => {} },
    });
  }

  /** the clip it was last drawn for (the engine's data-clip) */
  get clip(): string | undefined {
    return this.el.dataset.clip;
  }
  get shown(): boolean {
    return this.el.style.visibility === "visible";
  }

  private fire(type: string): void {
    this.el.dispatchEvent(new Event(type));
  }
  /** what its currentTime says (see `lies`); `t` is its picture */
  reported(): number {
    if (this.seeking) return this.t;
    if (this.snapAt !== null) {
      if (this.clock() < this.snapAt) return this.snapCt;
      this.snapAt = null;
    }
    return this.lieFrom === null ? this.t : Math.min(this.duration, this.t + ((this.clock() - this.lieFrom) / 1000) * this.rate);
  }
  /** a new picture: rVFC callbacks */
  private present(): void {
    const cbs = this.frameCbs.splice(0);
    this.presented++;
    for (const cb of cbs) cb(this.clock(), { mediaTime: this.t, presentedFrames: this.presented });
  }
  private starving(): boolean {
    return !!this.starve && this.clock() < this.starve.until && this.t >= this.starve.at - 1e-9;
  }
  private seekTo(v: number): void {
    this.lieFrom = null;
    this.snapAt = null;
    this.seeks.push({ at: this.clock(), to: v, shown: this.shown, net: false });
    this.t = Math.max(0, Math.min(this.duration, v));
    this.seekFrom = this.t;
    this.stuck = true;
    this.ended = false;
    this.seeking = true;
    this.seekLeft = SEEK_MS;
    if (this.net.rate !== undefined) {
      if (this.t >= this.loadedFrom - 1e-9 && this.t <= this.loadedTo - FRAME) this.seekLeft = STEP_MS;
      else {
        this.loadedFrom = this.loadedTo = this.t;
        this.netSeeks++;
        this.seeks[this.seeks.length - 1].net = true;
      }
    }
    this.readyState = Math.min(this.readyState, 1); // as Chrome reports a seek
    this.fire("seeking");
  }
  private play(): void {
    if (this.refuse) return;
    this.plays++;
    this.playLog.push({ at: this.clock(), muted: this.el.muted });
    this.snap = null;
    if (this.ended) {
      this.t = 0; // the spec: play() on an ended media starts it over
      this.ended = false;
    }
    if (this.paused) {
      this.paused = false;
      this.lagLeft = this.lag;
      this.fire("play");
    }
  }
  private pause(): void {
    if (this.paused) return;
    if (this.lieFrom !== null) {
      this.snapCt = this.reported();
      this.snapAt = this.clock() + SNAP_MS;
      this.lieFrom = null;
    }
    this.paused = true;
    this.freeze();
    this.fire("pause");
  }
  /** WebKit, paused: `buffered` stays what it is now (see `freezes`) */
  private freeze(): void {
    if (!this.freezes || !this.paused) return;
    const b = this.live();
    this.snap = { n: b.length, s: b.length ? b.start(0) : 0, e: b.length ? b.end(0) : 0 };
  }
  private buffered(): { length: number; start(i: number): number; end(i: number): number } {
    const z = this.snap;
    if (this.freezes && this.paused && !this.seeking && z) return { length: z.n, start: () => z.s, end: () => z.e };
    return this.live();
  }
  /** what it has loaded, whatever `buffered` says */
  live(): { length: number; start(i: number): number; end(i: number): number } {
    if (this.net.rate !== undefined) return { length: 1, start: () => this.loadedFrom, end: () => this.loadedTo };
    const has = !this.seeking && this.net.ok(this.t, this.clock());
    const cap = this.starve && this.clock() < this.starve.until ? Math.max(this.t, this.starve.at) : Infinity;
    return { length: has ? 1 : 0, start: () => Math.min(this.seekFrom, this.t), end: () => Math.min(this.duration, this.t + this.net.ahead, cap) };
  }

  /** slow-stream mode (see Net.rate) */
  private stepSlow(dt: number, rate: number): void {
    this.loadedTo = Math.min(this.duration, this.loadedTo + (rate * dt) / 1000);
    const ahead = this.loadedTo - this.t;
    const enough = ahead >= 2 || this.loadedTo >= this.duration;
    if (this.seeking) {
      if (ahead < FRAME) return;
      this.seekLeft -= dt;
      if (this.seekLeft > 0) return;
      this.seeking = false;
      this.readyState = enough ? 4 : 3;
      this.freeze();
      this.fire("seeked");
      this.fire("canplay");
      this.present();
      return;
    }
    this.readyState = enough ? 4 : ahead > 1e-6 ? 3 : 2;
    if (this.paused) {
      if (!enough) this.stuck = true; // play() below HAVE_ENOUGH_DATA waits
      return;
    }
    if (this.stuck && !enough) return; // waits, its time frozen
    this.stuck = false;
    this.t = Math.min(this.loadedTo, this.t + (dt / 1000) * this.rate);
    if (this.t >= this.loadedTo && this.loadedTo < this.duration) this.stuck = true; // ran dry
    if (this.t >= this.duration) {
      this.ended = true;
      this.paused = true;
      this.fire("ended");
    }
  }

  /** `dt` ms of the browser's own time: a seek lands, data arrives, a playing media moves */
  step(dt: number): void {
    const t0 = this.t;
    const seeking = this.seeking;
    if (this.net.rate !== undefined) this.stepSlow(dt, this.net.rate);
    else this.stepNet(dt);
    if (this.paused || this.seeking || seeking) return;
    if (this.t === t0) {
      // "playing" without moving: WebKit runs its currentTime on (if it lies)
      if (this.lies && this.lieFrom === null) this.lieFrom = this.clock() - dt;
    } else {
      this.lieFrom = null;
      if (Math.floor(this.t * FPS + 1e-6) !== Math.floor(t0 * FPS + 1e-6)) this.present();
    }
  }

  private stepNet(dt: number): void {
    const ok = this.net.ok(this.t, this.clock());
    if (this.seeking) {
      if (!ok || this.starving()) return;
      this.seekLeft -= dt;
      if (this.seekLeft > 0) return;
      this.seeking = false;
      this.readyState = this.net.level;
      this.freeze();
      this.fire("seeked");
      this.fire("canplay");
      this.present();
      return;
    }
    if (this.starving()) {
      this.readyState = 3; // HAVE_FUTURE_DATA, its time frozen, nothing buffered ahead
      return;
    }
    if (!ok) {
      this.readyState = Math.min(this.readyState, 2); // ran dry: keeps its frame, its time stops
      return;
    }
    if (this.readyState < this.net.level) {
      this.readyState = this.net.level;
      this.fire("canplay");
    }
    if (this.paused) return;
    if (this.lagLeft > 0) {
      this.lagLeft -= dt;
      return;
    }
    if (this.clock() < this.waitUntil) return;
    this.t += (dt / 1000) * this.rate;
    if (this.starve && this.clock() < this.starve.until && this.t > this.starve.at) this.t = Math.max(this.starve.at, this.t - (dt / 1000) * this.rate);
    if (this.t >= this.duration) {
      this.t = this.duration;
      this.ended = true;
      this.paused = true;
      this.fire("ended");
    }
  }
}

const MEDIA: CutMedia = { id: "m_lvk", name: "lvk-demo-v2.mp4", kind: "video", mime: "video/mp4", size: 41_000_000, sha256: "0".repeat(64), status: "ready", duration_frames: 61 * FPS, fps: FPS, width: 1920, height: 1080, has_audio: true, source: null };

const clip = (p: Partial<Clip> & Pick<Clip, "id" | "start" | "in" | "out">): Clip =>
  ({ track: "t_v1", media: MEDIA.id, speed: 1, volume: 1, opacity: 1, fit: "contain", transition_in: null, fade_in: 0, fade_out: 0, generator: null, ...p }) as Clip;

/** two clips of ONE file back to back: A = source 0-2 s, then B = source 10-20 s, crossfading `xf` frames */
function backToBack(xf: number): CutDoc {
  return emptyDoc({
    clips: [clip({ id: "c_a", start: 0, in: 0, out: 60 }), clip({ id: "c_b", start: 60 - xf, in: 300, out: 600, transition_in: xf ? { kind: "crossfade", frames: xf } : null })],
  });
}

/** A on V1 (source 0-8 s) and, from 2 s, B on V2 over it (the same file, source 10-20 s) */
function stacked(): CutDoc {
  return emptyDoc({ clips: [clip({ id: "c_a", start: 0, in: 0, out: 240 }), clip({ id: "c_b", track: "t_v2", start: 60, in: 300, out: 600 })] });
}

const healthy: Net = { ok: () => true, level: 4, ahead: 2 };

const engines: PreviewEngine[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (document as unknown as Record<string, unknown>).visibilityState;
  document.body.replaceChildren();
});

/** an engine on `doc` over fake media, a manual clock, and a paused first frame that has landed */
function rig(doc: CutDoc, net: Net, o: { rvfc?: boolean; freezes?: boolean } = {}) {
  let now = 1000;
  const rafs = new Map<number, FrameRequestCallback>();
  let rid = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (rafs.set(++rid, cb), rid));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => void rafs.delete(id));
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const fakes: FakeMedia[] = [];
  const make = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
    const el = make(tag, opts);
    if (tag === "video" || tag === "audio") {
      const f = new FakeMedia(el as HTMLMediaElement, () => now, net, o.rvfc);
      f.freezes = !!o.freezes;
      fakes.push(f);
    }
    return el;
  }) as typeof document.createElement);

  const host = document.createElement("div");
  document.body.append(host);
  const e = new PreviewEngine({ urlFor: () => "blob:lvk", mediaOf: (id) => (id === MEDIA.id ? MEDIA : undefined) });
  engines.push(e);
  e.attach(host);
  e.setDoc(doc);

  /**
   * run the browser for `ms`: each 60 Hz tick the media move first, then the rAF callbacks; `each`
   * after every tick. `raf: false`: no rAF callbacks (the page doesn't render: a gap).
   */
  const advance = (ms: number, each?: () => void, { raf = true } = {}) => {
    const end = now + ms;
    while (now < end - 1e-6) {
      const dt = Math.min(TICK, end - now);
      now += dt;
      for (const f of fakes) f.step(dt);
      if (raf) {
        const due = [...rafs.values()];
        rafs.clear();
        for (const cb of due) cb(now);
      }
      each?.();
    }
  };
  advance(100); // the paused frame's seek lands
  const media = (clipId: string) => fakes.find((f) => f.clip === clipId);
  /** the worst |position - the clip's source time at the frame on screen| over the videos on screen (s) */
  const drift = () => {
    let worst = 0;
    for (const l of e.resolution?.layers ?? [])
      for (const d of l.draws) {
        if (d.kind !== "video") continue;
        const f = fakes.find((x) => x.clip === d.clipId && x.shown);
        if (!f) throw new Error(`no element on screen for ${d.clipId}`);
        worst = Math.max(worst, Math.abs(f.t - d.sourceTime));
      }
    return worst;
  };
  return { e, fakes, advance, media, drift, now: () => now };
}

interface Row {
  at: number;
  frame: number;
  waiting: boolean;
  aPaused: boolean;
  bShown: boolean;
}

describe("a stalled media holds playback: clock frozen, every media paused, resumed together", () => {
  const cases = [
    { name: "hard cut", doc: backToBack(0), aOut: 2 },
    { name: "1-frame crossfade", doc: backToBack(1), aOut: 2 },
    { name: "8-frame crossfade", doc: backToBack(8), aOut: 2 },
    { name: "B over A on another track", doc: stacked(), aOut: 8 },
  ];

  it.each(cases)("$name: the incoming clip stalls 5 s", ({ doc, aOut }) => {
    // B's part of the file (source >= 10 s) doesn't load until 5 s after B comes on
    let recoverAt = Infinity;
    const h = rig(doc, { ok: (t, now) => t < 10 - 1e-6 || now >= recoverAt, level: 4, ahead: 2 });
    const T0 = h.now();
    const bStart = doc.clips.find((c) => c.id === "c_b")!.start;
    recoverAt = T0 + (bStart / FPS) * 1000 + 5000;
    h.e.play();
    const A = h.media("c_a")!;
    expect(A).toBeDefined();

    const rows: Row[] = [];
    let worst = 0;
    let maxA = 0;
    h.advance(10_000, () => {
      rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting, aPaused: A.paused, bShown: !!h.media("c_b")?.shown });
      worst = Math.max(worst, h.drift());
      // (on screen: once hidden, an idle element is parked at its media's end so it stops loading)
      if (A.shown) maxA = Math.max(maxA, A.t);
    });
    const B = h.media("c_b")!;

    // B comes on at its first frame; the tick it does, playback holds and A is paused (within one tick)
    const on = rows.findIndex((r) => r.bShown);
    expect(on).toBeGreaterThan(0);
    expect(rows[on].frame).toBe(bStart);
    expect(rows[on].aPaused || rows[on + 1].aPaused).toBe(true);
    const held = rows[on].frame;

    // the stall: waiting, the frame doesn't move, A stays paused
    const stall = rows.filter((r) => r.at > rows[on + 1].at && r.at < recoverAt);
    expect(stall.length).toBeGreaterThan(250); // ~5 s of ticks
    expect(stall.every((r) => r.waiting && r.frame === held && r.aPaused)).toBe(true);

    // A never showed a source time past its clip (+ the drift tolerance), and every video on screen
    // showed its clip at the frame on screen, before, during and after the stall
    expect(maxA).toBeLessThanOrEqual(aOut + DRIFT + 1e-9);
    expect(worst).toBeLessThanOrEqual(2 * FRAME + 1e-9);

    // the stall clears: everything resumes together from the held frame as soon as B's seek lands
    const r = rows.findIndex((x) => x.at >= recoverAt && !x.waiting);
    expect(rows[r].at - recoverAt).toBeLessThanOrEqual(SEEK_MS + 2 * TICK);
    expect(rows[r].frame).toBe(held);
    const after = rows.slice(r);
    expect(after.every((x) => !x.waiting)).toBe(true); // no hold again
    for (let i = 1; i < after.length; i++) expect(after[i].frame - after[i - 1].frame).toBeGreaterThanOrEqual(0);
    for (let i = 1; i < after.length; i++) expect(after[i].frame - after[i - 1].frame).toBeLessThanOrEqual(1);
    const ran = ((after.at(-1)!.at - after[0].at) / 1000) * FPS;
    expect(Math.abs(after.at(-1)!.frame - held - ran)).toBeLessThanOrEqual(2);
    expect(B.paused).toBe(false);

    // nothing on screen was re-seeked to hold or to resume (A and B were already where they belong);
    // A's only seek after it left the screen parks it at its end (it stops downloading)
    const since = rows[on].at - TICK;
    expect(A.seeks.filter((s) => s.at >= since && s.shown)).toEqual([]);
    expect(B.seeks.filter((s) => s.at >= since)).toEqual([]);
    expect(A.seeks.filter((s) => s.at >= since && !s.shown).map((s) => s.to)).toEqual(aOut < 8 ? [61 - 0.1] : []);
  });
});

describe("no hold/seek loop", () => {
  it("a media that runs dry mid-clip is held before it drifts, on its picture: never seeked, no more holds once its data is back", () => {
    // A (V1, source 0-10 s) runs out of data at 1 s for 3 s; C (V2: the same file at 20 s) is fine
    const doc = emptyDoc({ clips: [clip({ id: "c_a", start: 0, in: 0, out: 300 }), clip({ id: "c_c", track: "t_v2", start: 0, in: 600, out: 900 })] });
    let dryUntil = Infinity;
    const h = rig(doc, { ok: (t, now) => !(t >= 1 && t < 15 && now < dryUntil), level: 4, ahead: 2 });
    const T0 = h.now();
    dryUntil = T0 + 4000;
    h.e.play();
    const A = h.media("c_a")!;
    const C = h.media("c_c")!;
    const rows: { at: number; frame: number; waiting: boolean; cPaused: boolean; cT: number; aT: number; drift: number }[] = [];
    h.advance(10_000, () => rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting, cPaused: C.paused, cT: C.t, aT: A.t, drift: h.drift() }));

    // A's time stops at ~1 s: held once it has been still for 2 frames (+ a tick), C paused with it;
    // the held frame is A's picture (the clock follows A back the 2-3 frames it fell behind, so A
    // needs no seek forward and never catches up while the clock stands still), and it stays frozen
    const hold = rows.findIndex((r) => r.waiting);
    expect(rows[hold].at - T0).toBeGreaterThan(1000);
    expect(rows[hold].at - T0).toBeLessThan(1000 + (2 * 1000) / FPS + 3 * TICK);
    expect(Math.abs(rows[hold].aT - rows[hold].frame / FPS)).toBeLessThan(FRAME);
    const stall = rows.filter((r) => r.at >= rows[hold].at && r.at < dryUntil);
    expect(stall.every((r) => r.waiting && r.frame === rows[hold].frame)).toBe(true);
    // C goes back to its place at the held frame once (a seek back into its own buffer), then stays
    // paused there; a second into the hold A is tried (it can't move) and C, which moves at once, is
    // paused again on the next tick to wait for it: never more than a tick away
    expect(stall.filter((r) => !r.cPaused).length).toBeLessThanOrEqual(1);
    const back = C.seeks.filter((s) => s.at >= T0);
    expect(back).toHaveLength(1);
    expect(back[0].to).toBeCloseTo(20 + rows[hold].frame / FPS, 6);
    const settled = stall.filter((r) => r.at > back[0].at + SEEK_MS + TICK);
    expect(Math.max(...settled.map((r) => Math.abs(r.cT - settled[0].cT)))).toBeLessThanOrEqual(TICK / 1000 + 1e-9);
    expect(Math.max(...settled.map((r) => r.drift))).toBeLessThanOrEqual(FRAME + 1e-9);

    // resumed once A's data is back, in sync, and never held again
    const r = rows.findIndex((x) => x.at >= dryUntil && !x.waiting);
    expect(rows[r].at - dryUntil).toBeLessThanOrEqual(SEEK_MS + 2 * TICK);
    expect(rows.slice(r).every((x) => !x.waiting && !x.cPaused)).toBe(true);
    // (within the drift tolerance: C ran a frame ahead of A, and the second-in try nudged it a tick)
    expect(Math.max(...rows.slice(r).map((x) => x.drift))).toBeLessThanOrEqual(DRIFT + 1e-9);
    const ran = ((rows.at(-1)!.at - rows[r].at) / 1000) * FPS;
    expect(Math.abs(rows.at(-1)!.frame - rows[hold].frame - ran)).toBeLessThanOrEqual(2);

    // A is never seeked (held within the tolerance, before drift correction would have seeked it;
    // the clock went back to it), and C only the once, back into its buffer
    expect(A.seeks.filter((s) => s.at >= T0)).toEqual([]);
    expect(C.seeks.filter((s) => s.at >= T0)).toHaveLength(1);
  });
});

describe("a WebKit progressive stream (plays at readyState 2)", () => {
  // B (1-frame crossfade) stalls 300 ms when it comes on; every media sits at readyState 2
  function webkit(ahead: number) {
    let recoverAt = Infinity;
    const h = rig(backToBack(1), { ok: (t, now) => t < 10 - 1e-6 || now >= recoverAt, level: 2, ahead });
    const T0 = h.now();
    recoverAt = T0 + (59 / FPS) * 1000 + 300;
    h.e.play();
    const rows: { at: number; frame: number; waiting: boolean }[] = [];
    h.advance(5000, () => rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting }));
    const hold = rows.findIndex((r) => r.waiting);
    const resume = rows.findIndex((r, i) => i > hold && !r.waiting);
    return { h, rows, hold, resume, recoverAt, T0 };
  }

  it("plays at readyState 2 without holding, and resumes once its seek lands with >= 1 s buffered ahead", () => {
    const { h, rows, hold, resume, recoverAt, T0 } = webkit(2);
    expect(rows[hold].at - T0).toBeGreaterThan(1900); // nothing held before B came on (readyState 2 the whole time)
    expect(rows[hold].frame).toBe(59);
    expect(rows[resume].at - recoverAt).toBeLessThanOrEqual(SEEK_MS + 2 * TICK);
    expect(rows.slice(resume).every((r) => !r.waiting)).toBe(true);
    expect(h.media("c_b")!.readyState).toBe(2);
    expect(rows.at(-1)!.frame).toBeGreaterThan(59 + 2 * FPS);
  });

  it("with nothing reported ahead it is tried after a second, not waited on forever", () => {
    const { rows, hold, resume, recoverAt } = webkit(0);
    // the seek landed (recoverAt + SEEK_MS) but readyState 2 alone doesn't resume...
    expect(rows[resume].at).toBeGreaterThan(recoverAt + SEEK_MS + 2 * TICK);
    // ...a second into the hold it is tried, and since it plays, the hold doesn't come back
    expect(rows[resume].at - rows[hold].at).toBeLessThanOrEqual(1000 + 2 * TICK);
    expect(rows.slice(resume).every((r) => !r.waiting)).toBe(true);
    const ran = ((rows.at(-1)!.at - rows[resume].at) / 1000) * FPS;
    expect(Math.abs(rows.at(-1)!.frame - 59 - ran)).toBeLessThanOrEqual(2);
  });
});

describe("a slow stream (slower than real time; WebKit waits at readyState 3 with its time frozen)", () => {
  /** holds: [start, end) clock ms of each run of `waiting` rows */
  const holdsOf = (rows: { at: number; waiting: boolean }[]) => {
    const out: { from: number; to: number; i: number }[] = [];
    rows.forEach((r, i) => {
      const last = out.at(-1);
      if (r.waiting && last && last.to === -1) return;
      if (r.waiting) out.push({ from: r.at, to: -1, i });
      else if (last && last.to === -1) last.to = r.at;
    });
    return out;
  };
  /** what a slow-stream element has loaded ahead of its position (s) */
  const aheadOf = (f: FakeMedia) => {
    const b = f.live();
    return b.length ? b.end(0) - f.t : 0;
  };

  /** one 30 s clip; the network brings 0.8 s of media per second; 2.5 s of preload before Play */
  function slowClip(freezes: boolean) {
    const doc = emptyDoc({ clips: [clip({ id: "c_a", start: 0, in: 0, out: 900 })] });
    const h = rig(doc, { ok: () => true, level: 4, ahead: 0, rate: 0.8 }, { freezes });
    h.advance(2500);
    const A = h.media("c_a")!;
    const T0 = h.now();
    h.e.play();
    const rows: { at: number; frame: number; waiting: boolean; t: number; ahead: number; seeking: boolean; drift: number }[] = [];
    h.advance(45_000, () => rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting, t: A.t, ahead: aheadOf(A), seeking: A.seeking, drift: h.e.playing ? h.drift() : 0 }));
    const end = rows.findIndex((r) => r.frame >= 899);
    expect(end).toBeGreaterThan(0); // it played to the end
    const played = rows.slice(0, end + 1);
    const wall = (played[end].at - T0) / 1000;
    const seeks = A.seeks.filter((s) => s.at >= T0 && s.at <= played[end].at);

    // never a seek into data it doesn't have (that is what made the storm: each one restarted the
    // request bringing the data, so it never built a buffer); the old engine did ~180 here
    expect(seeks.filter((s) => s.net)).toEqual([]);
    // steps through its buffer are bounded: at most one per 1.5 drift tolerances (6.7/s at 30 fps)
    expect(seeks.length / wall).toBeLessThanOrEqual(FPS / (1.5 * 3));
    // the picture is the frame on screen (within the drift tolerance) on every tick
    expect(Math.max(...played.map((r) => r.drift))).toBeLessThanOrEqual(DRIFT + 1e-9);
    // every hold is a rebuffer (nothing loaded at its place when it began; no seek of ours in flight),
    // and they are few and long: no stutter
    const holds = holdsOf(played);
    expect(holds.length).toBeGreaterThanOrEqual(1);
    expect(holds.length).toBeLessThanOrEqual(8);
    for (const x of holds) {
      // (loaded up to short of a step: the held frame is its picture, the clock having followed it
      // back the up-to-a-tolerance a stepped media trails its place, and a step goes a tolerance on;
      // with WebKit's frozen ranges, plus what arrived since they were last brought up to date)
      expect(played[x.i].t + played[x.i].ahead).toBeLessThan((played[x.i].frame + 1) / FPS + 2 * DRIFT + (freezes ? 0.25 * 0.8 : 0));
      expect(Math.abs(played[x.i].t - played[x.i].frame / FPS)).toBeLessThan(FRAME);
      expect(played[x.i].seeking).toBe(false);
      expect(x.to - x.from).toBeGreaterThanOrEqual(900);
    }
    // between holds the clock runs at real speed
    for (let i = 1; i < played.length; i++) if (!played[i].waiting && !played[i - 1].waiting) expect(played[i].frame - played[i - 1].frame).toBeLessThanOrEqual(1);
    // as fast as the network allows: the 28 s it had to load at 0.8x, plus under 2 s
    expect(wall).toBeLessThanOrEqual((30 - 2.5 * 0.8) / 0.8 + 2);
    return { A, wall };
  }

  it("starving is held to rebuffer, never seeked into missing data; waiting with data is stepped through its buffer: bounded, in sync, no stutter", () => {
    slowClip(false);
  });

  it("the same where a paused media's buffered stays frozen (WebKit): its ranges are brought up to date while it is short, at most 4 times a second, and nothing gets slower", () => {
    const { A, wall } = slowClip(true);
    // (play()s: a refresh is one, at most every 250 ms; the native tries and starts are a few more)
    expect(A.plays / wall).toBeLessThanOrEqual(1000 / 250 + 1);
  });

  it("a crossfade into a slow clip: the outgoing clip waits inside its clip, nothing on screen is seeked into missing data", () => {
    // A (source 0-2 s) crossfades 8 frames into B (source 10 s on) pre-rolled from the start on a 0.8x stream
    const doc = backToBack(8);
    const h = rig(doc, { ok: () => true, level: 4, ahead: 0, rate: 0.8 });
    h.advance(2500);
    const A = h.media("c_a")!;
    const T0 = h.now();
    h.e.play();
    let maxA = 0;
    let worst = 0;
    const rows: { at: number; frame: number; waiting: boolean }[] = [];
    h.advance(8000, () => {
      rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting });
      if (A.shown) maxA = Math.max(maxA, A.t);
      if (h.e.playing) worst = Math.max(worst, h.drift());
    });
    const B = h.media("c_b")!;
    expect(maxA).toBeLessThanOrEqual(2 + DRIFT + 1e-9);
    expect(worst).toBeLessThanOrEqual(DRIFT + 1e-9);
    // B's pre-roll seek and A's park (off screen) ask the network; nothing on screen does
    expect([...A.seeks, ...B.seeks].filter((s) => s.at >= T0 && s.shown && s.net)).toEqual([]);
    expect(B.seeks.filter((s) => s.at >= T0 && s.shown).length / 8).toBeLessThanOrEqual(FPS / (1.5 * 3));
    expect(holdsOf(rows).length).toBeLessThanOrEqual(3);
    expect(rows.at(-1)!.frame).toBeGreaterThan(52 + 2 * FPS);
  });
});

describe("starting together", () => {
  it("the clock starts once every media moves; one that starts first waits for the rest, paused", () => {
    const h = rig(stacked(), healthy);
    h.e.seek(70); // A and B both on screen
    h.advance(200);
    const A = h.media("c_a")!;
    const B = h.media("c_b")!;
    B.lag = 100; // B's play() takes 100 ms to get going
    const a0 = A.t;
    h.e.play();
    const rows: { at: number; frame: number; waiting: boolean; aPaused: boolean; a: number; drift: number }[] = [];
    h.advance(2000, () => rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting, aPaused: A.paused, a: A.t, drift: h.drift() }));
    const go = rows.findIndex((r) => !r.waiting);
    // ~100 ms on the frame, waiting; A moved one tick and was paused to wait for B
    expect(rows[go].at - rows[0].at).toBeGreaterThanOrEqual(100 - TICK);
    expect(rows.slice(0, go).every((r) => r.frame === 70 && r.waiting)).toBe(true);
    expect(Math.max(...rows.slice(0, go).map((r) => r.a - a0))).toBeLessThanOrEqual(TICK / 1000 + 1e-9);
    expect(rows[go - 1].aPaused).toBe(true);
    // then all play, the clock with them, in step
    expect(rows.slice(go + 1).every((r) => !r.waiting && !r.aPaused)).toBe(true);
    expect(Math.max(...rows.slice(go).map((r) => r.drift))).toBeLessThanOrEqual(FRAME + 1e-9);
    const ran = ((rows.at(-1)!.at - rows[go].at) / 1000) * FPS;
    expect(Math.abs(rows.at(-1)!.frame - 70 - ran)).toBeLessThanOrEqual(1.5);
    expect([...A.seeks, ...B.seeks].filter((s) => s.at >= rows[0].at - TICK)).toEqual([]);
  });

  it("one that has data but won't start (WebKit waiting to play through) is stepped, paused, after 120 ms; the clock doesn't wait on it; it plays again once it can", () => {
    const h = rig(stacked(), healthy);
    h.e.seek(70);
    h.advance(200);
    const B = h.media("c_b")!;
    const t0 = h.now();
    B.waitUntil = t0 + 1000; // B "plays" but its time won't move for a second, however often it is told to
    h.e.play();
    const rows: { at: number; frame: number; waiting: boolean; drift: number; bPaused: boolean }[] = [];
    h.advance(3000, () => rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting, drift: h.drift(), bPaused: B.paused }));
    const go = rows.findIndex((r) => !r.waiting);
    expect(rows[go].at - t0).toBeLessThanOrEqual(120 + 2 * TICK);
    expect(rows.slice(go).every((r) => !r.waiting)).toBe(true);
    // in step throughout: B is paused (its currentTime is its picture) and stepped through its buffer
    // while it won't play
    expect(Math.max(...rows.map((r) => r.drift))).toBeLessThanOrEqual(DRIFT + 1e-9);
    expect(rows.some((r) => r.bPaused && r.at < t0 + 1000)).toBe(true);
    const steps = B.seeks.filter((s) => s.at > t0);
    expect(steps.length).toBeGreaterThan(0);
    const last = steps.at(-1)!.at;
    expect(steps.length / ((last - t0) / 1000)).toBeLessThanOrEqual(FPS / (1.5 * 3));
    // it is tried at native play again (backing off) and, once it can, plays on its own: no step after
    expect(last - t0).toBeLessThan(2500);
    const after = rows.filter((r) => r.at > last + 100);
    expect(after.length).toBeGreaterThan(20);
    expect(after.every((r) => !r.bPaused)).toBe(true);
  });

  it("a media the browser refuses to play (autoplay policy) is not waited for", () => {
    const h = rig(stacked(), healthy);
    h.e.seek(70);
    h.advance(200);
    h.media("c_b")!.refuse = true;
    h.e.play();
    h.advance(100);
    expect(h.e.state.waiting).toBe(false);
    expect(h.e.frame).toBeGreaterThan(70);
  });
});

describe("idle elements stop downloading", () => {
  it("while playing an idle element is parked at its end once; a later clip reusing it seeks at once; paused, nothing parks", () => {
    // three clips of one file: A (0-2 s), B (10 s on, frames 60-240), C (20 s on, from frame 240)
    const doc = emptyDoc({
      clips: [clip({ id: "c_a", start: 0, in: 0, out: 60 }), clip({ id: "c_b", start: 60, in: 300, out: 480 }), clip({ id: "c_c", start: 240, in: 600, out: 900 })],
    });
    // the end of the file never loads: a park seek never lands
    const h = rig(doc, { ok: (t) => t < 50, level: 4, ahead: 2 });
    h.e.play();
    const A = h.fakes[0];
    h.advance(5500); // frame ~160: A is idle since 60, C (at 240) pre-rolls (3 s ahead)
    // A was parked (one seek to its end, off screen) and then taken for C's pre-roll
    expect(A.seeks.filter((s) => !s.shown).map((s) => s.to)).toEqual([61 - 0.1, 20]);
    h.advance(3000); // past frame 240: C plays from the reused element without a hold
    expect(h.e.state.waiting).toBe(false);
    expect(h.media("c_c")).toBe(A);
    expect(h.drift()).toBeLessThanOrEqual(DRIFT);
    // B's element is idle now: parked once, not re-seeked every frame
    const B = h.media("c_b")!;
    expect(B.seeks.filter((s) => !s.shown && s.to > 60)).toHaveLength(1);

    // paused: idle elements stay where they are (scrubbing back and forth parks nothing)
    h.e.pause();
    const pausedAt = h.now();
    h.e.seek(10);
    h.advance(200);
    h.e.seek(70);
    h.advance(200);
    expect(h.fakes.flatMap((f) => f.seeks).filter((s) => s.at >= pausedAt && s.to > 60)).toEqual([]);
  });
});

describe("idle elements and clip ids", () => {
  it("elements carry their clip id; the pre-rolling one loads and stays parked; idle ones stop loading", () => {
    const h = rig(backToBack(0), healthy);
    h.e.play();
    h.advance(1000); // frame 30: B (at 60) pre-rolls
    const A = h.media("c_a")!;
    const B = h.fakes.find((f) => f !== A)!;
    expect(A.el.dataset.clip).toBe("c_a");
    expect(A.el.preload).toBe("auto");
    expect([B.el.preload, B.paused, B.shown, B.t]).toEqual(["auto", true, false, 10]);
    h.advance(1500); // past the cut
    expect(B.el.dataset.clip).toBe("c_b");
    expect([B.el.preload, B.paused, B.shown]).toEqual(["auto", false, true]);
    expect([A.el.preload, A.paused, A.shown]).toEqual(["metadata", true, false]);
  });
});

describe("pre-roll", () => {
  it("two clips of one file coming on within the pre-roll horizon each load in their own element: neither is taken for the other", () => {
    // A (0-4 s), then B (10-12 s, frames 120-180), then C (20 s on, from frame 180): from frame 90
    // both B and C pre-roll while A is on screen
    const doc = emptyDoc({
      clips: [clip({ id: "c_a", start: 0, in: 0, out: 120 }), clip({ id: "c_b", start: 120, in: 300, out: 360 }), clip({ id: "c_c", start: 180, in: 600, out: 900 })],
    });
    const h = rig(doc, healthy);
    h.e.play();
    const rows: { frame: number; waiting: boolean; drift: number }[] = [];
    h.advance(3300, () => rows.push({ frame: h.e.frame, waiting: h.e.state.waiting, drift: h.drift() })); // frame ~98
    const A = h.media("c_a")!;
    const [B, C] = h.fakes.filter((f) => f !== A);
    expect(h.fakes).toHaveLength(3);
    // each was seeked once, to its own clip's first frame (the old engine handed one element back and
    // forth between them, re-seeking it on every frame, and B came on without data)
    expect(B.seeks.map((s) => s.to)).toEqual([10]);
    expect(C.seeks.map((s) => s.to)).toEqual([20]);
    h.advance(4000, () => rows.push({ frame: h.e.frame, waiting: h.e.state.waiting, drift: h.drift() })); // past frame 210
    expect(h.media("c_b")).toBe(B);
    expect(h.media("c_c")).toBe(C);
    expect(rows.filter((r) => r.frame > 5 && r.waiting)).toEqual([]);
    expect(Math.max(...rows.map((r) => r.drift))).toBeLessThanOrEqual(DRIFT + 1e-9);
  });
});

describe("WebKit freezes a paused media's buffered (it loads on, the ranges don't move until it plays)", () => {
  it("a hold ends on the data that arrived, not on the 1 s probe: its ranges are brought up to date every 250 ms, and its picture doesn't move", () => {
    // A (0-2 s), then B (10 s on); the network brings 3 s of media per second
    const h = rig(backToBack(0), { ok: () => true, level: 4, ahead: 0, rate: 3 }, { freezes: true });
    h.advance(1000);
    h.e.play();
    h.advance(500);
    // a jump while playing to B at 16 s: far past what its pre-roll loaded (a new request)
    const T0 = h.now();
    h.e.seek(240);
    const B = h.media("c_b")!;
    const rows: { at: number; waiting: boolean; t: number; ct: number; plays: number; drift: number; frame: number }[] = [];
    h.advance(3000, () => rows.push({ at: h.now(), waiting: h.e.state.waiting, t: B.t, ct: B.el.currentTime, plays: B.plays, drift: h.drift(), frame: h.e.frame }));
    const resume = rows.findIndex((r) => !r.waiting);
    expect(resume).toBeGreaterThan(0);
    // 1 s ahead at 3x takes ~330 ms after its seek lands; the ranges catch up within 250 ms of it
    expect(rows[resume].at - T0).toBeLessThan(SEEK_MS + 1000 / 3 + 250 + 6 * TICK);
    expect(rows[resume].at - T0).toBeLessThan(1000);
    const held = rows.slice(0, resume);
    const landed = held.filter((r) => Math.abs(r.t - 16) < 1e-9);
    expect(landed.length).toBeGreaterThan(0);
    // held: the picture and the time it reports stand still (the play()+pause() moves nothing)...
    expect(new Set(landed.map((r) => r.t)).size).toBe(1);
    expect(new Set(landed.map((r) => r.ct)).size).toBe(1);
    // ...and its ranges are brought up to date at most every 250 ms, muted (B is heard: not a sound
    // from it while held); the one play() unmuted is the start
    expect(held.at(-1)!.plays - rows[0].plays).toBeGreaterThanOrEqual(1);
    expect(held.at(-1)!.plays - rows[0].plays).toBeLessThanOrEqual(Math.ceil((held.at(-1)!.at - T0) / 250) + 1);
    const heldPlays = B.playLog.filter((p) => p.at >= T0 && p.at < rows[resume].at);
    expect(heldPlays.filter((p) => p.muted).length).toBeGreaterThanOrEqual(1);
    expect(heldPlays.filter((p) => !p.muted).length).toBeLessThanOrEqual(1);
    // then it runs, in sync, without holding again
    expect(rows.slice(resume).every((r) => !r.waiting)).toBe(true);
    expect(Math.max(...rows.slice(resume).map((r) => r.drift))).toBeLessThanOrEqual(DRIFT + 1e-9);
    expect(rows.at(-1)!.frame).toBeGreaterThan(240 + 2 * FPS);
    expect(B.el.muted).toBe(false); // heard again
  });
});

describe("starving at readyState 3: no seek storm", () => {
  it("a media stuck at HAVE_FUTURE_DATA with nothing ahead is held on its picture, not re-seeked every drift interval; the clip under it never plays on", () => {
    // B (V2 over A from 2 s, source 10-20 s) runs dry 1 s in: readyState 3, its time frozen, nothing
    // buffered past 11 s, for ~3 s (the old engine re-seeked it every ~100 ms here: a new request each)
    const h = rig(stacked(), healthy);
    const T0 = h.now();
    h.e.play();
    h.advance(2600);
    const A = h.media("c_a")!;
    const B = h.media("c_b")!;
    expect([B.shown, B.paused]).toEqual([true, false]);
    const until = T0 + 6000;
    B.starve = { at: 11, until };
    const S0 = h.now();
    const rows: { at: number; frame: number; waiting: boolean; aPaused: boolean; a: number; b: number; bRs: number; drift: number }[] = [];
    h.advance(6000, () => rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting, aPaused: A.paused, a: A.t, b: B.t, bRs: B.readyState, drift: h.drift() }));

    // B stops at 11 s (frame 90, T0 + 3 s) at readyState 3: held 2 frames later (+ ticks), on B's picture
    const hold = rows.findIndex((r) => r.waiting);
    expect(rows[hold].at - T0).toBeGreaterThan(3000);
    expect(rows[hold].at - T0).toBeLessThan(3000 + (2 * 1000) / FPS + 3 * TICK);
    expect(rows[hold].bRs).toBe(3);
    expect(Math.abs(rows[hold].b - (10 + (rows[hold].frame - 60) / FPS))).toBeLessThan(FRAME);
    const held = rows.filter((r) => r.at >= rows[hold].at && r.at < until);
    expect(held.length).toBeGreaterThan(160); // ~2.9 s of ticks
    expect(held.every((r) => r.waiting && r.frame === rows[hold].frame)).toBe(true);
    // A, under it, is paused and doesn't move (beyond going back to its place once), but for the
    // tick it moves on each try (1 s and 2 s in) before it is paused again to wait for B
    expect(held.filter((r) => !r.aPaused).length).toBeLessThanOrEqual(2);
    const settled = held.filter((r) => r.at > rows[hold].at + SEEK_MS + 2 * TICK);
    expect(Math.max(...settled.map((r) => Math.abs(r.a - settled[0].a)))).toBeLessThanOrEqual((2 * TICK) / 1000 + 1e-9);
    expect(Math.max(...held.map((r) => r.drift))).toBeLessThanOrEqual(DRIFT + 1e-9);
    expect(Math.max(...settled.map((r) => r.drift))).toBeLessThanOrEqual(FRAME + 1e-9);

    // no seek storm: B is not seeked at all while it starves (tried at 1 s and 2 s into the hold:
    // play(), nothing moves, held again), A once (back to its place at the held frame)
    const during = (f: FakeMedia) => f.seeks.filter((s) => s.at >= S0 && s.at < until);
    expect(during(B)).toEqual([]);
    expect(during(A).length).toBeLessThanOrEqual(1);
    expect((during(A).length + during(B).length) / ((until - rows[hold].at) / 1000)).toBeLessThanOrEqual(1);

    // its data back: everything resumes from the held frame (no seek needed), in sync, never held again
    const r = rows.findIndex((x) => x.at >= until && !x.waiting);
    expect(rows[r].at - until).toBeLessThanOrEqual(4 * TICK);
    expect(rows[r].frame).toBe(rows[hold].frame);
    expect(rows.slice(r).every((x) => !x.waiting && !x.aPaused)).toBe(true);
    expect(Math.max(...rows.slice(r).map((x) => x.drift))).toBeLessThanOrEqual(DRIFT + 1e-9);
    expect(B.seeks.filter((s) => s.at >= S0)).toEqual([]);
  });

  it("stepped through what it has, then held once it is gone: bounded seeks, none into missing data", () => {
    // one clip whose media won't play natively (WebKit waiting) with 0.6 s buffered ahead, then
    // nothing past 3 s for 2 s: stepped (paused) to 3 s, then held; no seek past what it has. Then
    // 2 s ahead: it resumes and is stepped on
    const doc = emptyDoc({ clips: [clip({ id: "c_a", start: 0, in: 0, out: 900 })] });
    const net: Net = { ok: () => true, level: 4, ahead: 0.6 };
    const h = rig(doc, net);
    const A = h.media("c_a")!;
    const T0 = h.now();
    A.waitUntil = Infinity;
    A.starve = { at: 3, until: T0 + 5000 };
    h.e.play();
    const rows: { at: number; frame: number; waiting: boolean; t: number; drift: number }[] = [];
    h.advance(7000, () => {
      if (h.now() >= T0 + 5000) net.ahead = 2;
      rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting, t: A.t, drift: h.drift() });
    });
    const seeks = A.seeks.filter((s) => s.at >= T0);
    // every seek is a step into what it has (never past 3 s while starved), and they are bounded
    expect(seeks.filter((s) => s.at < T0 + 5000 && s.to > 3 + 1e-9)).toEqual([]);
    expect(seeks.length / 7).toBeLessThanOrEqual(FPS / (1.5 * 3));
    // in sync on every tick; held at 3 s on its picture until the data comes back, then stepped on
    expect(Math.max(...rows.map((r) => r.drift))).toBeLessThanOrEqual(DRIFT + 1e-9);
    const hold = rows.findIndex((r) => r.waiting && r.at > T0 + 500);
    expect(Math.abs(rows[hold].t - rows[hold].frame / FPS)).toBeLessThan(FRAME);
    expect(rows[hold].t).toBeLessThanOrEqual(3 + 1e-9);
    expect(rows.filter((r) => r.at > rows[hold].at && r.at < T0 + 5000).every((r) => r.waiting)).toBe(true);
    expect(rows.at(-1)!.frame).toBeGreaterThan(3 * FPS + 1.5 * FPS);
  });
});

describe("a rendering gap (no rAF for half a second)", () => {
  it.each([
    { name: "its place is buffered: stepped there", ahead: 2, holds: false },
    { name: "it isn't: held on its picture (the clock goes back to it), no seek forward", ahead: 0.2, holds: true },
  ])("a stepped media the clock left behind: $name", ({ ahead, holds }) => {
    const doc = emptyDoc({ clips: [clip({ id: "c_a", start: 0, in: 0, out: 900 })] });
    const h = rig(doc, { ok: () => true, level: 4, ahead });
    const A = h.media("c_a")!;
    A.waitUntil = Infinity; // WebKit won't play it: it is stepped (paused)
    h.e.play();
    h.advance(1000);
    const before = h.e.frame;
    const t0 = A.t;
    h.advance(500, undefined, { raf: false }); // the page doesn't render: the clock jumps 15 frames
    const G = h.now();
    const rows: { at: number; frame: number; waiting: boolean; t: number; drift: number }[] = [];
    h.advance(2000, () => rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting, t: A.t, drift: h.drift() }));
    expect(A.t).toBeGreaterThan(t0 + 0.5); // it went on
    // on the very first tick after the gap, and every one after, the picture is the frame on screen
    expect(Math.max(...rows.map((r) => r.drift))).toBeLessThanOrEqual(DRIFT + 1e-9);
    expect(rows[0].waiting).toBe(holds);
    if (holds) {
      // the clock went back to the picture (not the picture forward to the clock)
      expect(rows[0].frame).toBeLessThanOrEqual(before + 2);
      expect(A.seeks.filter((s) => s.at >= G && s.at <= rows[0].at && s.to > t0 + DRIFT)).toEqual([]);
    } else expect(rows[0].frame).toBeGreaterThanOrEqual(before + 15);
    // while frozen, the picture never moves forward
    for (let i = 1; i < rows.length; i++) if (rows[i].waiting && rows[i - 1].waiting && rows[i].frame === rows[i - 1].frame) expect(rows[i].t).toBeLessThanOrEqual(rows[i - 1].t + 1e-9);
  });
});

describe("WebKit runs currentTime on while the picture waits", () => {
  /** each tick: what currentTime says (all a page can read), the picture, and B's place at the frame on screen */
  function watch(h: ReturnType<typeof rig>, B: FakeMedia, ms: number) {
    const rows: { at: number; frame: number; waiting: boolean; on: boolean; ct: number; pic: number; place: number; paused: boolean }[] = [];
    h.advance(ms, () => {
      const d = h.e.resolution?.layers.flatMap((l) => l.draws).find((x) => x.clipId === "c_b");
      rows.push({ at: h.now(), frame: h.e.frame, waiting: h.e.state.waiting, on: !!d && B.shown, ct: B.el.currentTime, pic: B.t, place: d ? d.sourceTime : NaN, paused: B.paused });
    });
    return rows;
  }

  it("rVFC: a clip that comes on and 'plays' with its picture still is caught within 300 ms and stepped; its currentTime never strays from the playhead", () => {
    // A (0-2 s) cuts to B (10 s on); B, pre-rolled, "plays" but its picture won't move for 4 s while
    // its currentTime runs on (the LVK Battery clip: 2.2 s of a still picture behind a running clock)
    const h = rig(backToBack(0), healthy, { rvfc: true });
    const T0 = h.now();
    h.e.play();
    h.advance(1000);
    const B = h.fakes.find((f) => f !== h.media("c_a"))!;
    B.lies = true;
    B.waitUntil = T0 + 6000;
    const rows = watch(h, B, 6000).filter((r) => r.on);
    const on = rows[0].at;
    // what the page reads (and the harness measures) stays within the tolerance of the playhead
    expect(Math.max(...rows.map((r) => Math.abs(r.ct - r.place)))).toBeLessThanOrEqual(DRIFT + FRAME + 1e-9);
    // the picture: behind by at most the lie it took to catch, then stepped along within the tolerance
    expect(Math.max(...rows.map((r) => Math.abs(r.pic - r.place)))).toBeLessThanOrEqual(LIE_S + DRIFT + 1e-9);
    const caught = rows.find((r) => r.paused)!;
    expect(caught.at - on).toBeLessThanOrEqual(LIE_MS + 4 * TICK);
    // (then stepped, paused; each native try (backing off) that lies again is caught in TRY_LIE_MS)
    expect(Math.max(...rows.filter((r) => r.at > caught.at + SEEK_MS + TICK).map((r) => Math.abs(r.pic - r.place)))).toBeLessThanOrEqual(TRY_LIE_MS / 1000 + DRIFT + 1e-9);
    // its data is there: no hold; and once it can play (6 s), a native try plays it again
    expect(rows.every((r) => !r.waiting)).toBe(true);
    expect(rows.at(-1)!.paused).toBe(false);
  });

  it("rVFC: held while it lies (nothing buffered): back on its picture at once, the clock with it; no snap, no forward seek, no clock loop", () => {
    // as above, but B has nothing buffered past its first 0.05 s until 4 s on: it starves
    const h = rig(backToBack(0), healthy, { rvfc: true });
    const T0 = h.now();
    h.e.play();
    h.advance(1000);
    const B = h.fakes.find((f) => f !== h.media("c_a"))!;
    B.lies = true;
    B.waitUntil = T0 + 4000;
    B.starve = { at: 10.05, until: T0 + 4000 };
    const rows = watch(h, B, 5000).filter((r) => r.on);
    // what the page reads stays within the tolerance of the playhead (the hold puts B back on its
    // picture itself, not SNAP_MS later), through the holds and tries
    expect(Math.max(...rows.map((r) => Math.abs(r.ct - r.place)))).toBeLessThanOrEqual(DRIFT + FRAME + 1e-9);
    const held = rows.filter((r) => r.waiting && r.at < T0 + 4000);
    expect(held.length).toBeGreaterThan(60);
    // the held frame is the picture: B's first frames, and the clock never runs ahead of it again
    expect(Math.max(...held.map((r) => Math.abs(r.pic - r.place)))).toBeLessThanOrEqual(FRAME + 1e-9);
    // no clock loop: until the data comes, the playhead stays within B's first few frames
    expect(Math.max(...rows.filter((r) => r.at < T0 + 4000).map((r) => r.frame))).toBeLessThanOrEqual(60 + 3 + LIE_S * FPS);
    // and it plays on once it can
    expect(rows.at(-1)!.frame).toBeGreaterThan(60 + 0.5 * FPS);
  });

  it("rVFC: a healthy clip that presents its frames is never taken for a liar (no pause, no seek, no hold)", () => {
    const h = rig(backToBack(8), healthy, { rvfc: true });
    const T0 = h.now();
    h.e.play();
    const rows: { waiting: boolean; drift: number }[] = [];
    h.advance(5000, () => rows.push({ waiting: h.e.state.waiting, drift: h.drift() }));
    expect(rows.slice(2).every((r) => !r.waiting)).toBe(true);
    expect(Math.max(...rows.map((r) => r.drift))).toBeLessThanOrEqual(FRAME + 1e-9);
    // only the pre-roll seek (off screen) and A's park once it is off screen
    expect(h.fakes.flatMap((f) => f.seeks).filter((s) => s.at >= T0 && s.shown)).toEqual([]);
  });
});

describe("a hidden tab", () => {
  const visibility = (v: "hidden" | "visible") => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });
    document.dispatchEvent(new Event("visibilitychange"));
  };

  it("pauses playback (no rAF there to keep the media on their clips); destroy() drops the listener", () => {
    const h = rig(backToBack(1), healthy);
    h.e.play();
    h.advance(500);
    expect(h.e.playing).toBe(true);
    visibility("hidden");
    expect(h.e.playing).toBe(false);
    expect(h.fakes.every((f) => f.paused)).toBe(true);
    const frame = h.e.frame;
    h.advance(2000);
    expect(h.e.frame).toBe(frame);
    expect(h.e.state.waiting).toBe(false);
    expect(h.fakes.every((f) => f.paused)).toBe(true);
    visibility("visible");
    expect(h.e.playing).toBe(false); // back: it stays paused until the user plays

    // after destroy() a hidden tab no longer reaches the engine
    h.e.play();
    h.e.destroy();
    visibility("hidden");
    expect(h.e.playing).toBe(true);
  });
});
