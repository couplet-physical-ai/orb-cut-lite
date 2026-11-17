/**
 * W2-edit: MediaCache never fails for good. A media with no URL yet has no thumbs (and no fake
 * waveform); a failure is remembered for the URL it happened on only; the bridge's persisted
 * `thumbs` / `peaks` ops are used once the file is local, with the webview grab as the fallback.
 * Runs in node with a tiny fake DOM (video / Image / fetch).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaCache, PEAKS_PER_SECOND, rebinPeaks, THUMB_H, type MediaCacheBackend } from "../../web/cut/lib/preview/thumbs";

type Handler = (e?: unknown) => void;

class FakeEl {
  listeners = new Map<string, Set<Handler>>();
  src = "";
  crossOrigin: string | null = null;
  addEventListener(t: string, h: Handler) {
    if (!this.listeners.has(t)) this.listeners.set(t, new Set());
    this.listeners.get(t)!.add(h);
  }
  removeEventListener(t: string, h: Handler) {
    this.listeners.get(t)?.delete(h);
  }
  emit(t: string) {
    for (const h of [...(this.listeners.get(t) ?? [])]) h();
  }
  removeAttribute(n: string) {
    if (n === "src") this.src = "";
  }
  load() {}
}
class FakeVideo extends FakeEl {
  muted = false;
  preload = "";
  playsInline = false;
  readyState = 0;
  currentTime = 0;
  duration = 10;
  videoWidth = 160;
  videoHeight = 90;
}
let videos: FakeVideo[] = [];

class FakeImage {
  dataset: Record<string, string> = {};
  decoding = "";
  onload: Handler | null = null;
  onerror: Handler | null = null;
  complete = false;
  naturalWidth = 0;
  private _src = "";
  get src() {
    return this._src;
  }
  set src(v: string) {
    this._src = v;
    queueMicrotask(() => {
      if (v.includes("bad")) return this.onerror?.();
      this.complete = true;
      this.naturalWidth = 100;
      this.onload?.();
    });
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  videos = [];
  vi.stubGlobal("document", {
    createElement: (tag: string) => {
      if (tag !== "video") throw new Error(`unexpected element ${tag}`);
      const v = new FakeVideo();
      videos.push(v);
      return v;
    },
  });
  vi.stubGlobal("Image", FakeImage);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function cache(urls: Record<string, string | null>, backend: MediaCacheBackend = {}, kind: "video" | "audio" | "image" = "video") {
  return new MediaCache(
    (id) => urls[id] ?? null,
    () => kind,
    () => undefined,
    backend,
  );
}

describe("MediaCache · thumbs", () => {
  it("a media with no URL yet has no thumb and is asked again once it has one", async () => {
    const urls: Record<string, string | null> = { a: null };
    const c = cache(urls);
    let notified = 0;
    c.subscribe(() => notified++);
    expect(c.thumb("a", 1)).toBeNull();
    expect(videos).toHaveLength(0);
    urls.a = "http://127.0.0.1:5999/m/a?t=x";
    c.refresh();
    await new Promise((r) => setTimeout(r, 30));
    expect(notified).toBeGreaterThan(0);
    expect(c.thumb("a", 1)).toBeNull();
    expect(videos).toHaveLength(1);
    expect(videos[0].src).toBe(urls.a);
    // the stream is another origin: frames stay readable
    expect(videos[0].crossOrigin).toBe("anonymous");
    c.destroy();
  });

  it("a failure is remembered for its URL only (the stream's 409, then the local file)", () => {
    const urls: Record<string, string | null> = { a: "http://127.0.0.1:5999/m/a?t=x" };
    const c = cache(urls);
    c.thumb("a", 1);
    expect(videos).toHaveLength(1);
    videos[0].emit("error");
    // same URL: not again
    c.thumb("a", 2);
    expect(videos).toHaveLength(1);
    // the file landed: a new URL, a new try
    urls.a = "/@fs/tmp/a.mp4";
    c.refresh();
    c.thumb("a", 2);
    expect(videos).toHaveLength(2);
    expect(videos[1].src).toBe("/@fs/tmp/a.mp4");
    expect(videos[1].crossOrigin).toBeNull();
    c.destroy();
  });

  it("uses the bridge's thumbs op for a local media, batched per media, at 2x the lane height", async () => {
    const calls: [string, number[], number][] = [];
    const backend: MediaCacheBackend = {
      thumbs: async (id, times, h) => {
        calls.push([id, times, h]);
        return times.map((t) => `/cache/thumbs/${id}-${t}.jpg`);
      },
      fileUrl: (p) => `file://${p}`,
      isLocal: () => true,
    };
    const c = cache({ a: "/@fs/a.mp4" }, backend);
    expect(c.thumb("a", 2)).toBeNull();
    expect(c.thumb("a", 1)).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toEqual([["a", [1, 2], THUMB_H * 2]]);
    expect(videos).toHaveLength(0);
    const t = c.thumb("a", 1) as unknown as FakeImage;
    expect(t?.src).toBe("file:///cache/thumbs/a-1.jpg");
    c.destroy();
  });

  it("falls back to grabbing in the webview when the bridge can't (older CLI, not local)", async () => {
    const backend: MediaCacheBackend = { thumbs: async () => Promise.reject(new Error("unknown op")), fileUrl: (p) => p, isLocal: () => true };
    const c = cache({ a: "/@fs/a.mp4" }, backend);
    c.thumb("a", 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(videos).toHaveLength(1);
    // not local: straight to the webview, the bridge is never asked
    const asked: string[] = [];
    const c2 = cache({ b: "http://127.0.0.1:1/m/b" }, { thumbs: async (id) => (asked.push(id), []), fileUrl: (p) => p, isLocal: () => false });
    c2.thumb("b", 1);
    await flush();
    expect(asked).toEqual([]);
    expect(videos).toHaveLength(2);
    c.destroy();
    c2.destroy();
  });

  it("a still that failed to load is loaded again (not sticky)", async () => {
    const urls: Record<string, string | null> = { p: "/bad.png" };
    const c = cache(urls, {}, "image");
    expect(c.thumb("p", 0)).toBeNull();
    await flush();
    urls.p = "/good.png";
    expect(c.thumb("p", 0)).toBeNull();
    await flush();
    expect((c.thumb("p", 0) as unknown as FakeImage)?.src).toBe("/good.png");
    c.destroy();
  });
});

describe("MediaCache · waveforms", () => {
  it("no URL yet: no waveform at all (no fake one), and not remembered as failed", () => {
    const urls: Record<string, string | null> = { a: null };
    const c = cache(urls, {}, "audio");
    expect(c.waveform("a", 10)).toBeNull();
    expect(c.waveform("a", 10)).toBeNull();
    c.destroy();
  });

  it("undecodable here (no decoder): a placeholder for that URL; a new URL tries again", () => {
    const urls: Record<string, string | null> = { a: "/@fs/a.m4a" };
    const c = cache(urls, {}, "audio");
    const p = c.waveform("a", 2);
    expect(p).toBeInstanceOf(Float32Array);
    urls.a = "/@fs/b.m4a";
    // the entry for the old URL is dropped; with no decoder it's a placeholder again
    expect(c.waveform("a", 2)).toBeInstanceOf(Float32Array);
    c.destroy();
  });

  it("reads the bridge's persisted peaks for a local media, not for one still downloading", async () => {
    const asked: string[] = [];
    const local = { a: false };
    const pairs = new Float32Array([-0.5, 0.5, -0.25, 0.75, -1, 1, 0, 0]);
    vi.stubGlobal("fetch", async (u: string) => ({ ok: u === "file:///cache/a.peaks", arrayBuffer: async () => pairs.buffer.slice(0) }));
    const c = cache(
      { a: "/@fs/a.m4a" },
      { peaks: async (id) => (asked.push(id), { path: "/cache/a.peaks", buckets: 4, per_second: PEAKS_PER_SECOND, duration: 4 / PEAKS_PER_SECOND }), fileUrl: (p) => `file://${p}`, isLocal: (id) => local[id as "a"] },
      "audio",
    );
    expect(c.waveform("a", 1)).toBeNull();
    expect(asked).toEqual([]);
    local.a = true;
    expect(c.waveform("a", 1)).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(asked).toEqual(["a"]);
    const w = c.waveform("a", 1)!;
    expect(Array.from(w)).toEqual(Array.from(pairs));
    c.destroy();
  });

  it("no audio track: a flat line", async () => {
    const c = cache({ a: "/@fs/a.mp4" }, { peaks: async () => ({ path: null, duration: 2 }), fileUrl: (p) => p, isLocal: () => true }, "video");
    c.waveform("a", 2);
    await flush();
    await flush();
    const w = c.waveform("a", 2)!;
    expect(w.length).toBe(2 * PEAKS_PER_SECOND * 2);
    expect(w.every((x) => x === 0)).toBe(true);
    c.destroy();
  });
});

describe("rebinPeaks", () => {
  it("keeps 120/s as is and folds a higher rate by min/max", () => {
    const same = new Float32Array([-1, 1, 0, 0]);
    expect(rebinPeaks(same, PEAKS_PER_SECOND)).toBe(same);
    const at240 = new Float32Array([-0.1, 0.2, -0.5, 0.1, 0, 0.9, -0.3, 0.3]);
    expect(Array.from(rebinPeaks(at240, 240)).map((x) => +x.toFixed(2))).toEqual([-0.5, 0.2, -0.3, 0.9]);
  });
});
