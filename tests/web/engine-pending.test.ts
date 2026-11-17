/**
 * W2-edit: what a media not on this computer yet says (the Viewer's pending slate, the bin badge,
 * the timeline underline, the fallback rows), and the engine's cross-origin rule for the stream.
 */
import { describe, expect, it } from "vitest";
import { clipStateSuffix, downloadFraction, mediaStateLine, mediaTone, pendingOf, usefulReason } from "../../web/cut/lib/preview/pending";
import { crossOriginFor } from "../../web/cut/lib/preview/thumbs";
import type { MediaStatus } from "../../web/cut/lib/readiness";

const failed = (reason = "connection reset", retryAt: number | null = null): MediaStatus => ({ state: "failed", reason, retryable: true, attempt: 1, retryAt });

describe("pendingOf: the slate copy (A3 §3.3)", () => {
  it("local (or unknown) is not pending", () => {
    expect(pendingOf({ state: "local", path: "/x" })).toBeNull();
    expect(pendingOf(undefined)).toBeNull();
  });
  it("queued: Waiting to download", () => {
    expect(pendingOf({ state: "queued" })).toMatchObject({ kind: "queued", title: "Waiting to download", fraction: null, action: null });
  });
  it("downloading: Downloading · 62% with the fraction for the 3 px bar", () => {
    const p = pendingOf({ state: "downloading", bytes: 62, total: 100 })!;
    expect(p.title).toBe("Downloading · 62%");
    expect(p.fraction).toBeCloseTo(0.62);
    expect(p.percent).toBe("62%");
  });
  it("downloading with no total: the bytes so far, an unknown fraction", () => {
    const p = pendingOf({ state: "downloading", bytes: 5_000_000, total: null })!;
    expect(p.title).toMatch(/^Downloading · 5(\.0)? MB$/);
    expect(p.fraction).toBeNull();
    expect(pendingOf({ state: "downloading", bytes: 0, total: null })!.title).toBe("Downloading");
  });
  it("failed: Didn't download + the reason + Retry", () => {
    expect(pendingOf(failed())).toMatchObject({ kind: "failed", title: "Didn't download", reason: "connection reset", action: "Retry" });
  });
  it("cloud: Not on this computer + Download; unavailable: Still uploading, no action", () => {
    expect(pendingOf({ state: "cloud" })).toMatchObject({ title: "Not on this computer", action: "Download" });
    expect(pendingOf({ state: "unavailable", reason: "still uploading" })).toMatchObject({ title: "Still uploading", action: null, reason: null });
    expect(pendingOf({ state: "unavailable", reason: "upload failed on the other computer" })).toMatchObject({ title: "Can't download", reason: "upload failed on the other computer" });
  });
  it("a reason that only repeats the title is dropped (no 'Didn't download · not downloaded')", () => {
    for (const r of ["not downloaded", "Not downloaded.", "failed", "download failed", "didn't download", "", null])
      expect(usefulReason(r)).toBeNull();
    expect(usefulReason("connection reset by peer")).toBe("connection reset by peer");
    expect(pendingOf(failed("not downloaded"))!.reason).toBeNull();
    expect(clipStateSuffix(failed("not downloaded"))).toBe(" · didn't download");
  });
  it("never shows raw ids or a bare ellipsis", () => {
    for (const st of [{ state: "queued" }, { state: "cloud" }, failed(), { state: "downloading", bytes: 1, total: 3 }] as MediaStatus[]) {
      const p = pendingOf(st)!;
      expect(p.title).not.toMatch(/m_|…|\.\.\./);
    }
  });
});

describe("list lines, tones and clip tooltips", () => {
  it("mediaStateLine", () => {
    expect(mediaStateLine({ state: "local", path: "/x" })).toBe("On this computer");
    expect(mediaStateLine({ state: "cloud" })).toBe("In the cloud");
    expect(mediaStateLine({ state: "queued" })).toBe("Waiting to download");
    expect(mediaStateLine({ state: "downloading", bytes: 38, total: 100 })).toBe("Downloading · 38%");
    expect(mediaStateLine(failed())).toBe("Didn't download");
  });
  it("mediaTone uses the A3 colours (no green/blue states)", () => {
    expect(mediaTone({ state: "local", path: "" })).toBe("ok");
    expect(mediaTone({ state: "downloading", bytes: 1, total: 2 })).toBe("working");
    expect(mediaTone({ state: "queued" })).toBe("waiting");
    expect(mediaTone(failed())).toBe("error");
    expect(mediaTone({ state: "cloud" })).toBe("off");
  });
  it("clipStateSuffix", () => {
    expect(clipStateSuffix({ state: "local", path: "" })).toBe("");
    expect(clipStateSuffix({ state: "downloading", bytes: 62, total: 100 })).toBe(" · downloading 62%");
    expect(clipStateSuffix({ state: "queued" })).toBe(" · waiting to download");
    expect(clipStateSuffix(failed("timeout"))).toBe(" · didn't download: timeout");
  });
  it("R2 MINOR-4: a failed file with its next try scheduled heals by itself: warn, not red, on every surface", () => {
    const healing = failed("connection reset", Date.now() + 2000);
    expect(pendingOf(healing)).toMatchObject({ kind: "failed", retrying: true, action: "Retry" });
    expect(pendingOf(failed())).not.toHaveProperty("retrying");
    expect(pendingOf({ ...healing, retryable: false } as MediaStatus)).not.toHaveProperty("retrying");
    expect(mediaTone(healing)).toBe("warn");
    expect(mediaTone(failed())).toBe("error");
    expect(clipStateSuffix(healing)).toBe(" · didn't download: connection reset · trying again");
  });
  it("downloadFraction clamps and ignores unknown totals", () => {
    expect(downloadFraction({ state: "downloading", bytes: 150, total: 100 })).toBe(1);
    expect(downloadFraction({ state: "downloading", bytes: 10, total: 0 })).toBeNull();
    expect(downloadFraction({ state: "queued" })).toBeNull();
  });
});

describe("crossOriginFor (the bridge's stream is another origin)", () => {
  it("anonymous only for another http(s) origin", () => {
    expect(crossOriginFor("http://127.0.0.1:5999/m/x?t=1", "http://127.0.0.1:5173")).toBe("anonymous");
    expect(crossOriginFor("http://127.0.0.1:5173/@fs/tmp/a.mp4", "http://127.0.0.1:5173")).toBeNull();
    expect(crossOriginFor("/@fs/tmp/a.mp4", "http://127.0.0.1:5173")).toBeNull();
    expect(crossOriginFor("asset://localhost/%2Ftmp%2Fa.mp4", "tauri://localhost")).toBeNull();
    expect(crossOriginFor("data:image/png;base64,AA", "http://x")).toBeNull();
  });
});
