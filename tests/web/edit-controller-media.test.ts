/**
 * W2-edit: the bay controller's download-once surface (A1 / A3 §2.2): which URL a clip plays from
 * (local file → the bridge's progressive stream → nothing), poster candidates (never a relative
 * cloud URL), the ±10 s prefetch window, retry, and the "Make available offline" numbers.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { BayController, PREFETCH_WINDOW_S } from "../../web/cut/bay/controller.svelte";
import { MockCutSession } from "../../web/cut/lib/mock";
import type { MediaStatus } from "../../web/cut/lib/readiness";

/** a mock with the real store's extras: a stream server and retryMedia */
class StreamingMock extends MockCutSession {
  retried: (string | undefined)[] = [];
  stream = true;
  streamUrl(id: string): string | null {
    return this.stream ? `http://127.0.0.1:5999/m/${id}?t=tok` : null;
  }
  retryMedia(id?: string): void {
    this.retried.push(id);
  }
}

const status = (s: Record<string, MediaStatus>) => s;
/** every fixture media local, then these */
const allLocal = (s: Record<string, MediaStatus>) => {
  const ids = new MockCutSession({ latency: 1 }).media.map((m) => m.id);
  return { ...Object.fromEntries(ids.map((id) => [id, { state: "local", path: "/x" } as MediaStatus])), ...s };
};

afterEach(() => {
  vi.useRealTimers();
});

describe("BayController · media URLs", () => {
  it("plays local media from its file and never falls back to the cloud's relative URL", () => {
    const session = new MockCutSession({ latency: 1, mediaStatus: status({ m_drone: { state: "local", path: "/tmp/x.mp4" }, m_turbine: { state: "cloud" } }) });
    const turbine = session.media.find((m) => m.id === "m_turbine")!;
    (turbine as { content_url?: string }).content_url = "/api/cuts/x/media/m_turbine/content";
    const ctl = new BayController(session);
    expect(ctl.urlFor("m_drone")).toMatch(/^\/@fs\/.+drone-approach\.mp4$/);
    // the mock has no stream server: a cloud file has no URL (the Viewer shows its slate)
    expect(ctl.urlFor("m_turbine")).toBeNull();
    ctl.destroy();
  });

  it("streams from the bridge while a file is in the cloud, queued or downloading; not when it failed", () => {
    const session = new StreamingMock({
      latency: 1,
      mediaStatus: status({
        m_drone: { state: "cloud" },
        m_interview: { state: "queued" },
        m_turbine: { state: "downloading", bytes: 10, total: 100 },
        m_control: { state: "failed", reason: "timeout", retryable: true, attempt: 1, retryAt: null },
        m_thermal: { state: "unavailable", reason: "still uploading" },
      }),
    });
    const ctl = new BayController(session);
    expect(ctl.urlFor("m_drone")).toBe("http://127.0.0.1:5999/m/m_drone?t=tok");
    expect(ctl.urlFor("m_interview")).toContain("/m/m_interview");
    expect(ctl.urlFor("m_turbine")).toContain("/m/m_turbine");
    expect(ctl.urlFor("m_control")).toBeNull();
    expect(ctl.urlFor("m_thermal")).toBeNull();
    // a media the cut doesn't have: nothing
    expect(ctl.urlFor("m_nope")).toBeNull();
    session.stream = false;
    expect(ctl.urlFor("m_drone")).toBeNull();
    ctl.destroy();
  });

  it("switches to the local file once it lands", () => {
    const session = new StreamingMock({ latency: 1, mediaStatus: status({ m_drone: { state: "downloading", bytes: 1, total: 2 } }) });
    const ctl = new BayController(session);
    const before = ctl.mediaRev;
    expect(ctl.urlFor("m_drone")).toContain("127.0.0.1:5999");
    session.setMediaState("m_drone", { state: "local", path: "/tmp/orb-cut-fixtures/drone-approach.mp4" });
    expect(ctl.urlFor("m_drone")).toMatch(/^\/@fs\//);
    expect(ctl.mediaRev).not.toEqual(before);
    ctl.destroy();
  });

  it("a session without per-file state: local when it has a file, else in the cloud", () => {
    const session = new MockCutSession({ latency: 1 });
    const ctl = new BayController(session);
    (session as unknown as { mediaState?: unknown }).mediaState = undefined;
    expect(ctl.mediaState("m_drone").state).toBe("local");
    ctl.destroy();
  });
});

describe("BayController · posters", () => {
  it("prefers the locally cached poster, then the session's, then an inline one; never a relative cloud URL", () => {
    const session = new MockCutSession({ latency: 1, posters: { m_drone: "/Users/x/.cache/orb/posters/abc.jpg" } });
    const drone = session.media.find((m) => m.id === "m_drone")!;
    const night = session.media.find((m) => m.id === "m_night")!;
    const plan = session.media.find((m) => m.id === "m_plan")!;
    (drone as { poster_url?: string }).poster_url = "/api/cuts/c/media/m_drone/poster";
    (night as { poster_url?: string }).poster_url = "data:image/jpeg;base64,AAAA";
    (plan as { poster_url?: string }).poster_url = "/api/cuts/c/media/m_plan/poster";
    const ctl = new BayController(session);
    const c = ctl.posterCandidates("m_drone");
    expect(c).toHaveLength(1);
    // Orb Cut Lite: the web platform's fileUrl is the identity (upstream wrapped the path in the bridge's ?path= URL)
    expect(c[0]).toBe("/Users/x/.cache/orb/posters/abc.jpg");
    expect(ctl.posterFor("m_night")).toBe("data:image/jpeg;base64,AAAA");
    expect(ctl.posterFor("m_plan")).toBeNull();
    ctl.destroy();
  });
});

describe("BayController · prefetch around the playhead", () => {
  it("asks for the cloud/queued media within ±10 s, nearest first, and not twice", () => {
    vi.useFakeTimers();
    const session = new MockCutSession({
      latency: 10_000,
      mediaStatus: allLocal({
        m_drone: { state: "cloud" },
        m_ambience: { state: "queued" },
        m_interview: { state: "cloud" },
        m_turbine: { state: "local", path: "/x" },
        m_night: { state: "cloud" },
      }),
    });
    const ctl = new BayController(session);
    expect(PREFETCH_WINDOW_S).toBe(10);
    ctl.seek(0);
    vi.advanceTimersByTime(250);
    expect(session.prefetched).toEqual([["m_drone", "m_ambience", "m_interview"]]);
    // nothing new: no second ask
    ctl.seek(1);
    vi.advanceTimersByTime(250);
    expect(session.prefetched).toHaveLength(1);
    // far from them: the night clip (frame 1410) comes in, the local turbine never does
    ctl.seek(1500);
    vi.advanceTimersByTime(250);
    expect(session.prefetched.at(-1)).toEqual(["m_night"]);
    expect(session.prefetched.flat()).not.toContain("m_turbine");
    ctl.destroy();
  });

  it("mediaInRange: the clip under the middle first", () => {
    const ctl = new BayController(new MockCutSession({ latency: 1 }));
    expect(ctl.mediaInRange(500, 520)[0]).toBe("m_turbine");
    expect(ctl.mediaInRange(-300, 300)).toEqual(["m_drone", "m_ambience", "m_interview"]);
    ctl.destroy();
  });

  it("opening a cloud media in the source viewer asks for it", () => {
    const session = new MockCutSession({ latency: 10_000, mediaStatus: status({ m_phone: { state: "cloud" } }) });
    const ctl = new BayController(session);
    ctl.openSource("m_phone");
    expect(session.prefetched).toEqual([["m_phone"]]);
    ctl.destroy();
  });
});

describe("BayController · retry and offline", () => {
  it("retries through the session when it can", () => {
    const plain = new BayController(new MockCutSession({ latency: 1 }));
    const session = new StreamingMock({ latency: 1 });
    const ctl = new BayController(session);
    expect(ctl.canRetryMedia).toBe(true);
    ctl.retryMedia("m_drone");
    expect(session.retried).toEqual(["m_drone"]);
    // the mock has no retry yet: the UI hides its Retry
    expect(typeof (plain.session as { retryMedia?: unknown }).retryMedia === "function").toBe(plain.canRetryMedia);
    plain.destroy();
    ctl.destroy();
  });

  it("offlineInfo counts what is here, downloading and failed (bytes included)", () => {
    const session = new MockCutSession({
      latency: 1,
      mediaStatus: status({
        m_drone: { state: "local", path: "/x" },
        m_turbine: { state: "downloading", bytes: 400, total: 1000 },
        m_control: { state: "failed", reason: "x", retryable: false, attempt: 3, retryAt: null },
      }),
    });
    for (const m of session.media) (m as { size?: number }).size = 1000;
    const ctl = new BayController(session);
    const o = ctl.offlineInfo;
    expect(o.count).toBe(session.media.length);
    expect(o.local).toBe(1);
    expect(o.downloading).toBe(1);
    expect(o.failed).toBe(1);
    expect(o.bytes).toBe(1000 * session.media.length);
    expect(o.here).toBe(1400);
    ctl.destroy();
  });
});
