/**
 * Filmstrip thumbnails and waveform peaks for timeline clips and bin thumbs, cached for the session.
 *
 * Two sources, best first:
 * - The bridge's `thumbs` / `peaks` ops (`MediaCacheBackend`), once the media is on this computer:
 *   ffmpeg makes them once and keeps them on disk, so a reopened cut paints its filmstrips at once.
 * - In the webview, from the same URL the preview plays (the local file, or the bridge's stream
 *   while it downloads): one hidden `<video>` per media seeks through a queue of requested times
 *   (quantized so zooming reuses them) and draws each frame into a small canvas; waveforms are
 *   `decodeAudioData` of the file (up to `MAX_DECODE_BYTES`) reduced to peak pairs.
 *
 * Nothing fails for good: a failure is remembered for the URL it happened on, and a media whose URL
 * moves on (no URL → the stream → the local file) is tried again (`refresh()`). A media with no URL
 * yet simply has no thumbs (and a flat waveform line): never a fake one. Undecodable audio (or too
 * big to decode here, with no bridge) gets a deterministic placeholder waveform.
 */

export const THUMB_H = 54;
export const PEAKS_PER_SECOND = 120;
export const MAX_DECODE_BYTES = 160 * 1024 * 1024;
/** a webview grab that takes longer than this gives the slot up (a stalled stream) */
export const GRAB_TIMEOUT_MS = 8000;

type Listener = () => void;

interface Job {
  mediaId: string;
  t: number;
  key: string;
}

/** What the bridge's persisted `peaks` op answers (W1-py-sync): float32 LE (lo, hi) pairs in a file. */
export interface BackendPeaks {
  /** null: the media has no audio */
  path: string | null;
  buckets?: number;
  /** buckets per second actually in the file (the op aims for PEAKS_PER_SECOND) */
  per_second?: number;
  duration?: number;
}

/** Where persisted thumbs/peaks come from: the bridge's `thumbs` / `peaks` ops (they need the local file). */
export interface MediaCacheBackend {
  /** filmstrip frames of a local media: one absolute path (or null) per time, `height` px high */
  thumbs?(mediaId: string, times: number[], height: number): Promise<(string | null)[]>;
  /** waveform peaks of a local media */
  peaks?(mediaId: string): Promise<BackendPeaks | null>;
  /** a URL the webview can load for a local path (`platform.fileUrl`) */
  fileUrl?(path: string): string;
  /** the media's file is on this computer (the ops read it from disk) */
  isLocal?(mediaId: string): boolean;
}

/**
 * `crossOrigin` for a media URL: "anonymous" for another http(s) origin (the bridge's local stream
 * serves CORS, and anonymous keeps grabbed frames readable), null for same-origin, file and asset URLs.
 */
export function crossOriginFor(url: string, origin: string = typeof location !== "undefined" ? location.origin : ""): "anonymous" | null {
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    return new URL(url).origin === origin ? null : "anonymous";
  } catch {
    return null;
  }
}

/** Peak pairs at `rate` buckets a second, re-binned to PEAKS_PER_SECOND (max of the overlapped buckets). */
export function rebinPeaks(src: Float32Array, rate: number): Float32Array {
  const n = Math.floor(src.length / 2);
  if (!(rate > 0) || Math.abs(rate - PEAKS_PER_SECOND) / PEAKS_PER_SECOND < 0.002) return src.length === n * 2 ? src : src.subarray(0, n * 2);
  const outN = Math.max(1, Math.ceil((n * PEAKS_PER_SECOND) / rate));
  const out = new Float32Array(outN * 2);
  const k = rate / PEAKS_PER_SECOND;
  for (let i = 0; i < outN; i++) {
    const a = Math.floor(i * k);
    const b = Math.min(n, Math.max(a + 1, Math.ceil((i + 1) * k)));
    let lo = 0;
    let hi = 0;
    for (let j = a; j < b; j++) {
      if (src[j * 2] < lo) lo = src[j * 2];
      if (src[j * 2 + 1] > hi) hi = src[j * 2 + 1];
    }
    out[i * 2] = lo;
    out[i * 2 + 1] = hi;
  }
  return out;
}

type PeaksEntry = Float32Array | { loading: string } | { failed: string };

/** a grab that produced no pixels at all (fully transparent): the frame wasn't ready */
function isBlank(g: CanvasRenderingContext2D, w: number, h: number): boolean {
  try {
    const pts = [
      [w / 2, h / 2],
      [w / 4, h / 4],
      [(3 * w) / 4, (3 * h) / 4],
      [w / 4, (3 * h) / 4],
      [(3 * w) / 4, h / 4],
    ];
    return pts.every(([x, y]) => g.getImageData(Math.floor(x), Math.floor(y), 1, 1).data[3] === 0);
  } catch {
    return false; // can't read it back (tainted): trust it
  }
}

export class MediaCache {
  private thumbs = new Map<string, HTMLCanvasElement | HTMLImageElement>();
  /** keys waiting for the webview grabber */
  private queued = new Set<string>();
  private queue: Job[] = [];
  private workers = new Map<string, HTMLVideoElement>();
  private workerUrl = new Map<string, string>();
  private busy = new Set<string>();
  /** media id -> the URL the webview grabber failed on (tried again when the URL moves on) */
  private failedUrl = new Map<string, string>();
  private peaks = new Map<string, PeaksEntry>();
  /** bridge thumbs: times waiting per media, keys asked for, media with a request out */
  private bTimes = new Map<string, Set<number>>();
  private bQueued = new Set<string>();
  private bBusy = new Set<string>();
  /** media id -> the URL the bridge's thumbs op failed on (the webview grabs instead) */
  private bOff = new Map<string, string>();
  private bTimer: ReturnType<typeof setTimeout> | null = null;
  /** the URL last seen per media asked about (refresh() notices when it changes) */
  private seen = new Map<string, string | null>();
  private listeners = new Set<Listener>();
  private pendingNotify = false;
  private ctx: BaseAudioContext | null = null;
  private destroyed = false;
  /** bumps whenever something new is cached (components key their redraw off it) */
  version = 0;

  constructor(
    private urlFor: (mediaId: string) => string | null,
    private kindOf: (mediaId: string) => "video" | "image" | "audio" | undefined,
    private sizeOf: (mediaId: string) => number | undefined = () => undefined,
    private backend: MediaCacheBackend = {},
  ) {}

  /**
   * Media moved on (a file landed, the stream appeared, a download failed): failures recorded for
   * an old URL are forgotten and, when any media asked about has a new URL, everything redraws (and
   * asks again). Cheap when nothing changed: call it on every media state change.
   */
  refresh(): void {
    let changed = false;
    for (const [id, was] of this.seen) {
      const now = this.urlFor(id);
      if (now === was) continue;
      this.seen.set(id, now);
      changed = true;
      if (this.failedUrl.has(id) && this.failedUrl.get(id) !== now) this.failedUrl.delete(id);
      if (this.bOff.has(id) && this.bOff.get(id) !== now) this.bOff.delete(id);
      const p = this.peaks.get(id);
      if (p && !(p instanceof Float32Array) && "failed" in p && p.failed !== now) this.peaks.delete(id);
      // a still that failed to load (or had no URL) gets another go
      const img = this.thumbs.get(`${id}@img`) as HTMLImageElement | undefined;
      if (img && img.dataset?.url !== now) this.thumbs.delete(`${id}@img`);
    }
    if (changed) this.notify();
  }

  /** the URL to ask with, remembered so `refresh` can tell when it moves on */
  private urlOf(mediaId: string): string | null {
    const u = this.urlFor(mediaId);
    this.seen.set(mediaId, u);
    return u;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    if (this.pendingNotify || this.destroyed) return;
    this.pendingNotify = true;
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (f: FrameRequestCallback) => setTimeout(() => f(0), 16);
    raf(() => {
      this.pendingNotify = false;
      this.version++;
      for (const l of this.listeners) l();
    });
  }

  /** quantize a source time to the thumb grid for this spacing (seconds between thumbs) */
  static quantize(t: number, spacing: number): number {
    const steps = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64];
    const q = steps.find((s) => s >= spacing / 2) ?? 64;
    return Math.max(0, Math.round(t / q) * q);
  }

  /** a thumb for `mediaId` at `t` seconds, or null (and it gets made once the media has a URL) */
  thumb(mediaId: string, t: number): HTMLCanvasElement | HTMLImageElement | null {
    const kind = this.kindOf(mediaId);
    if (kind === "image") return this.image(mediaId);
    if (kind !== "video") return null;
    const key = `${mediaId}@${t.toFixed(3)}`;
    const have = this.thumbs.get(key);
    if (have) return have;
    const url = this.urlOf(mediaId);
    if (url && !this.queued.has(key) && !this.bQueued.has(key)) {
      if (this.useBridgeThumbs(mediaId, url)) this.askBridge(mediaId, t, key);
      else if (this.failedUrl.get(mediaId) !== url) this.enqueue({ mediaId, t, key });
    }
    // the nearest cached thumb of this media meanwhile
    let best: HTMLCanvasElement | HTMLImageElement | null = null;
    let bd = Infinity;
    for (const [k, v] of this.thumbs) {
      if (!k.startsWith(`${mediaId}@`)) continue;
      const d = Math.abs(Number(k.slice(mediaId.length + 1)) - t);
      if (d < bd) ((bd = d), (best = v));
    }
    return best;
  }

  private image(mediaId: string): HTMLImageElement | null {
    const key = `${mediaId}@img`;
    const have = this.thumbs.get(key) as HTMLImageElement | undefined;
    if (have) return have.complete && have.naturalWidth > 0 ? have : null;
    const url = this.urlOf(mediaId);
    if (!url) return null;
    const img = new Image();
    img.decoding = "async";
    img.dataset.url = url;
    img.onload = () => this.notify();
    // not sticky: dropped, so the next ask (or a new URL) loads it again
    img.onerror = () => {
      if (this.thumbs.get(key) === img) this.thumbs.delete(key);
      this.seen.set(mediaId, null);
    };
    img.src = url;
    this.thumbs.set(key, img);
    return null;
  }

  // ---------------------------------------------------------------- bridge thumbs (persisted)

  private useBridgeThumbs(mediaId: string, url: string): boolean {
    const b = this.backend;
    return !!b.thumbs && !!b.fileUrl && !!b.isLocal?.(mediaId) && this.bOff.get(mediaId) !== url;
  }

  private askBridge(mediaId: string, t: number, key: string) {
    this.bQueued.add(key);
    let set = this.bTimes.get(mediaId);
    if (!set) this.bTimes.set(mediaId, (set = new Set()));
    set.add(t);
    // batch what one paint asks for into one request per media
    this.bTimer ??= setTimeout(() => {
      this.bTimer = null;
      for (const id of [...this.bTimes.keys()]) this.flushBridge(id);
    }, 30);
  }

  private flushBridge(mediaId: string) {
    if (this.bBusy.has(mediaId) || this.destroyed) return;
    const set = this.bTimes.get(mediaId);
    if (!set?.size) return;
    const times = [...set].sort((a, b) => a - b).slice(0, 24);
    for (const t of times) set.delete(t);
    if (!set.size) this.bTimes.delete(mediaId);
    const url = this.urlFor(mediaId) ?? "";
    const keyOf = (t: number) => `${mediaId}@${t.toFixed(3)}`;
    this.bBusy.add(mediaId);
    const toWebview = (t: number) => {
      const key = keyOf(t);
      this.bQueued.delete(key);
      if (!this.thumbs.has(key) && this.failedUrl.get(mediaId) !== url) this.enqueue({ mediaId, t, key });
    };
    this.backend.thumbs!(mediaId, times, THUMB_H * 2)
      .then((paths) => {
        times.forEach((t, i) => {
          const p = Array.isArray(paths) ? paths[i] : null;
          if (!p || this.destroyed) return toWebview(t);
          const key = keyOf(t);
          const img = new Image();
          img.decoding = "async";
          img.onload = () => {
            this.bQueued.delete(key);
            this.thumbs.set(key, img);
            this.notify();
          };
          img.onerror = () => toWebview(t);
          img.src = this.backend.fileUrl!(p);
        });
      })
      .catch(() => {
        // an older CLI without `thumbs`, no ffmpeg, not local after all: grab them here instead
        this.bOff.set(mediaId, url);
        for (const t of times) toWebview(t);
        for (const t of this.bTimes.get(mediaId) ?? []) toWebview(t);
        this.bTimes.delete(mediaId);
      })
      .finally(() => {
        this.bBusy.delete(mediaId);
        if (this.bTimes.get(mediaId)?.size) this.flushBridge(mediaId);
      });
  }

  // ---------------------------------------------------------------- webview thumbs

  private enqueue(job: Job) {
    if (this.queued.has(job.key)) return;
    this.queued.add(job.key);
    this.queue.push(job);
    this.pump(job.mediaId);
  }

  /** forget every queued webview job of a media (its URL failed or went away): asked again later */
  private dropJobs(mediaId: string) {
    this.queue = this.queue.filter((j) => {
      if (j.mediaId !== mediaId) return true;
      this.queued.delete(j.key);
      return false;
    });
  }

  private disposeWorker(mediaId: string) {
    const v = this.workers.get(mediaId);
    if (v) {
      v.removeAttribute("src");
      try {
        v.load();
      } catch {
        /* detached */
      }
    }
    this.workers.delete(mediaId);
    this.workerUrl.delete(mediaId);
  }

  /** drop queued requests that nobody needs any more (zoomed/scrolled away) */
  retain(keep: (mediaId: string, t: number) => boolean): void {
    this.queue = this.queue.filter((j) => {
      const k = keep(j.mediaId, j.t);
      if (!k) this.queued.delete(j.key);
      return k;
    });
  }

  private pump(mediaId: string) {
    if (this.busy.has(mediaId) || this.destroyed) return;
    const url = this.urlFor(mediaId);
    if (!url || this.failedUrl.get(mediaId) === url) {
      // no URL (yet), or this one failed: nothing to grab from; asked again when it moves on
      this.dropJobs(mediaId);
      return;
    }
    const i = this.queue.findIndex((j) => j.mediaId === mediaId);
    if (i < 0) return;
    const job = this.queue.splice(i, 1)[0];
    let v = this.workers.get(mediaId);
    // the URL moved on (the stream -> the local file): grab from the new one
    if (v && this.workerUrl.get(mediaId) !== url) {
      this.disposeWorker(mediaId);
      v = undefined;
    }
    if (!v) {
      const w = document.createElement("video");
      w.muted = true;
      w.preload = "auto";
      w.playsInline = true;
      const co = crossOriginFor(url);
      if (co) w.crossOrigin = co;
      w.src = url;
      this.workers.set(mediaId, w);
      this.workerUrl.set(mediaId, url);
      w.addEventListener("error", () => {
        if (this.workers.get(mediaId) !== w) return;
        // remembered for THIS url only: a new URL (the file landed) tries again
        this.failedUrl.set(mediaId, url);
        this.disposeWorker(mediaId);
        this.busy.delete(mediaId);
        this.dropJobs(mediaId);
        for (const k of [...this.queued]) if (k.startsWith(`${mediaId}@`)) this.queued.delete(k);
      });
      v = w;
    }
    this.busy.add(mediaId);
    const video = v;
    let finished = false;
    const watchdog = setTimeout(() => done(), GRAB_TIMEOUT_MS);
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(watchdog);
      video.removeEventListener("seeked", onSeeked);
      if (this.workers.get(mediaId) !== video) return; // errored meanwhile
      this.busy.delete(mediaId);
      this.queued.delete(job.key);
      setTimeout(() => this.pump(mediaId), 0);
    };
    // "seeked" can fire before the frame is decodable (WebKit): wait for data, and retry a grab
    // that came out empty a few times before giving up on the slot
    const grab = (attempt: number) => {
      if (finished) return;
      if (video.readyState < 2 && attempt < 4) {
        let fired = false;
        const again = () => {
          if (fired) return;
          fired = true;
          video.removeEventListener("loadeddata", again);
          grab(attempt + 1);
        };
        video.addEventListener("loadeddata", again, { once: true });
        setTimeout(again, 120 * (attempt + 1));
        return;
      }
      try {
        const w = Math.max(1, Math.round((THUMB_H * 2 * (video.videoWidth || 16)) / (video.videoHeight || 9)));
        const c = document.createElement("canvas");
        c.width = w;
        c.height = THUMB_H * 2;
        const g = c.getContext("2d")!;
        g.drawImage(video, 0, 0, w, THUMB_H * 2);
        if (isBlank(g, w, THUMB_H * 2) && attempt < 4) {
          setTimeout(() => grab(attempt + 1), 60 * (attempt + 1));
          return;
        }
        this.thumbs.set(job.key, c);
        this.notify();
      } catch {
        /* tainted or not decodable: leave the slot empty */
      }
      done();
    };
    const onSeeked = () => grab(0);
    const go = () => {
      if (finished) return;
      video.addEventListener("seeked", onSeeked);
      const t = Math.min(job.t + 0.02, Math.max(0, (video.duration || job.t + 1) - 0.05));
      if (Math.abs(video.currentTime - t) < 1e-3) onSeeked();
      else video.currentTime = t;
    };
    if (video.readyState >= 1) go();
    else video.addEventListener("loadedmetadata", go, { once: true });
  }

  /**
   * Peaks for a media's audio: [min0, max0, min1, max1, …] at PEAKS_PER_SECOND, -1..1. null while
   * loading (it starts loading) and while the media has no URL or, with the bridge, isn't on this
   * computer yet (the bridge reads the file; no second download through the stream); a
   * placeholder when it can't be decoded from this URL.
   */
  waveform(mediaId: string, seconds: number): Float32Array | null {
    const have = this.peaks.get(mediaId);
    if (have instanceof Float32Array) return have;
    const url = this.urlOf(mediaId);
    if (have && "loading" in have) return null;
    if (have && "failed" in have) {
      if (have.failed === url) return placeholderPeaks(mediaId, seconds);
      this.peaks.delete(mediaId); // a new URL: try again
    }
    if (!url) return null;
    const b = this.backend;
    if (b.peaks && b.fileUrl) {
      if (!b.isLocal?.(mediaId)) return null;
      this.peaks.set(mediaId, { loading: url });
      void this.bridgePeaks(mediaId, url, seconds);
      return null;
    }
    if (!this.canDecode(mediaId)) {
      this.peaks.set(mediaId, { failed: url });
      return placeholderPeaks(mediaId, seconds);
    }
    this.peaks.set(mediaId, { loading: url });
    void this.decode(mediaId, url);
    return null;
  }

  private canDecode(mediaId: string): boolean {
    const size = this.sizeOf(mediaId);
    return !(size !== undefined && size > MAX_DECODE_BYTES) && typeof OfflineAudioContext !== "undefined";
  }

  /** the bridge's persisted peaks (float32 LE lo,hi pairs); falls back to decoding here */
  private async bridgePeaks(mediaId: string, url: string, seconds: number) {
    try {
      const r = await this.backend.peaks!(mediaId);
      if (!r) throw new Error("no peaks");
      if (!r.path) {
        // no audio track: a flat line
        this.peaks.set(mediaId, new Float32Array(Math.max(1, Math.ceil(Math.max(1, r.duration ?? seconds) * PEAKS_PER_SECOND)) * 2));
      } else {
        const res = await fetch(this.backend.fileUrl!(r.path));
        if (!res.ok) throw new Error(String(res.status));
        const buf = await res.arrayBuffer();
        const raw = new Float32Array(buf, 0, Math.floor(buf.byteLength / 8) * 2);
        const rate = r.per_second ?? (r.buckets && r.duration ? r.buckets / r.duration : PEAKS_PER_SECOND);
        this.peaks.set(mediaId, rebinPeaks(raw, rate));
      }
    } catch {
      if (this.destroyed) return;
      // an older CLI without `peaks`, or no ffmpeg: decode it here (when it isn't too big)
      if (this.canDecode(mediaId)) return this.decode(mediaId, url);
      this.peaks.set(mediaId, { failed: url });
    }
    this.notify();
  }

  private async decode(mediaId: string, url: string) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(String(r.status));
      const buf = await r.arrayBuffer();
      if (buf.byteLength > MAX_DECODE_BYTES) throw new Error("too large");
      this.ctx ??= new OfflineAudioContext(1, 1, 22050);
      const audio = await this.ctx.decodeAudioData(buf);
      this.peaks.set(mediaId, reducePeaks(audio));
    } catch {
      // remembered for this URL only (a still-downloading stream may decode once the file is here)
      this.peaks.set(mediaId, { failed: url });
    }
    this.notify();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.bTimer) clearTimeout(this.bTimer);
    this.bTimer = null;
    for (const id of [...this.workers.keys()]) this.disposeWorker(id);
    this.listeners.clear();
  }
}

function reducePeaks(audio: AudioBuffer): Float32Array {
  const n = Math.max(1, Math.ceil(audio.duration * PEAKS_PER_SECOND));
  const out = new Float32Array(n * 2);
  const per = audio.length / n;
  const chans = Array.from({ length: Math.min(2, audio.numberOfChannels) }, (_, i) => audio.getChannelData(i));
  for (let i = 0; i < n; i++) {
    let lo = 0;
    let hi = 0;
    const a = Math.floor(i * per);
    const b = Math.min(audio.length, Math.floor((i + 1) * per));
    for (const ch of chans) {
      for (let j = a; j < b; j += 4) {
        const v = ch[j];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    out[i * 2] = lo;
    out[i * 2 + 1] = hi;
  }
  return out;
}

/** a stable fake waveform (by media id) for media that can't be decoded */
export function placeholderPeaks(mediaId: string, seconds: number): Float32Array {
  const n = Math.max(1, Math.ceil(Math.max(1, seconds) * PEAKS_PER_SECOND));
  let h = 2166136261;
  for (let i = 0; i < mediaId.length; i++) h = Math.imul(h ^ mediaId.charCodeAt(i), 16777619);
  const out = new Float32Array(n * 2);
  let env = 0.4;
  for (let i = 0; i < n; i++) {
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    const r = ((h >>> 0) % 1000) / 1000;
    env += (r - 0.5) * 0.08;
    env = Math.max(0.12, Math.min(0.85, env));
    const v = env * (0.55 + 0.45 * Math.abs(Math.sin(i / 7)) * r);
    out[i * 2] = -v;
    out[i * 2 + 1] = v;
  }
  return out;
}
