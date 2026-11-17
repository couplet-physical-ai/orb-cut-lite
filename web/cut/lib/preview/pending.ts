/**
 * How a media that isn't on this computer yet reads in the Edit tab (A3 §2.2, §3.3): one mapping
 * from the store's per-file `MediaStatus` to the copy and the fraction every surface shows: the
 * Viewer's slate, the bin's corner badge, the timeline's underline and the fallback list.
 *
 * "Missing" (the striped slate) is NOT a pending state: it means the media record was deleted, and
 * the engine draws it only when `mediaOf` has no record for the clip's media id.
 */
import { formatBytes, formatBytesOf, joinParts } from "../progress";
import type { MediaStatus } from "../readiness";

export type PendingKind = "cloud" | "queued" | "downloading" | "failed" | "unavailable";

export interface PendingInfo {
  kind: PendingKind;
  /** the slate's first line: "Waiting to download", "Downloading · 62%", "Didn't download" */
  title: string;
  /** 0..1 while downloading with a known total, else null */
  fraction: number | null;
  /** "62%" while downloading with a known total */
  percent: string | null;
  /** why it failed / can't download (failed, unavailable) */
  reason: string | null;
  /** a Retry/Download button makes sense (failed, or in the cloud and not asked for) */
  action: "Retry" | "Download" | null;
  /**
   * failed, with its next try scheduled: it heals by itself, so every surface draws it in --warn, never --danger
   * (R2 MINOR-4: the pill was fixed, the timeline's clip and the bin's badge still flashed red for 2 s)
   */
  retrying?: true;
}

/** A failed file whose next try is scheduled (the store's backoff; none after the last one): `PendingInfo.retrying`. */
export function isRetrying(st: MediaStatus | null | undefined): boolean {
  return st?.state === "failed" && st.retryable && st.retryAt !== null;
}

/** A failure reason worth showing: not one that only repeats "didn't download" ("not downloaded", "failed"). */
export function usefulReason(reason: string | null | undefined): string | null {
  const r = (reason ?? "").trim().replace(/[.…]+$/, "");
  if (!r || /^(not downloaded|download(ing)? failed|failed|error|didn'?t download)$/i.test(r)) return null;
  return r;
}

/** The fraction of a download (null when the total is unknown). */
export function downloadFraction(st: MediaStatus | null | undefined): number | null {
  if (!st || st.state !== "downloading" || !st.total || !(st.total > 0)) return null;
  return Math.min(Math.max(st.bytes / st.total, 0), 1);
}

/** What a not-yet-local media shows, or null when it is on this computer (or nothing is known). */
export function pendingOf(st: MediaStatus | null | undefined): PendingInfo | null {
  if (!st || st.state === "local") return null;
  switch (st.state) {
    case "cloud":
      return { kind: "cloud", title: "Not on this computer", fraction: null, percent: null, reason: null, action: "Download" };
    case "queued":
      return { kind: "queued", title: st.title ?? "Waiting to download", fraction: null, percent: null, reason: null, action: null };
    case "downloading": {
      const f = downloadFraction(st);
      const percent = f === null ? null : `${Math.floor(f * 100)}%`;
      return { kind: "downloading", title: joinParts(st.title ?? "Downloading", percent ?? (st.bytes > 0 && !st.title ? formatBytes(st.bytes) : null)), fraction: f, percent, reason: null, action: null };
    }
    case "failed":
      return { kind: "failed", title: st.title ?? "Didn't download", fraction: null, percent: null, reason: usefulReason(st.reason), action: st.title ? null : "Retry", ...(isRetrying(st) ? { retrying: true as const } : {}) };
    case "unavailable": {
      const uploading = /upload/i.test(st.reason) && !/fail/i.test(st.reason);
      return { kind: "unavailable", title: uploading ? "Still uploading" : "Can't download", fraction: null, percent: null, reason: uploading ? null : st.reason || null, action: null };
    }
    default:
      return null;
  }
}

/**
 * One line per media for lists (EditFallback rows, bin tooltips): "On this computer",
 * "Downloading · 38%", "Waiting to download", "Didn't download", "In the cloud".
 */
export function mediaStateLine(st: MediaStatus | null | undefined): string {
  if (!st || st.state === "local") return "On this computer";
  if (st.state === "cloud") return "In the cloud";
  if (st.state === "downloading" && st.total && st.total > 0 && downloadFraction(st) === null) return joinParts("Downloading", formatBytesOf(st.bytes, st.total));
  return pendingOf(st)?.title ?? "In the cloud";
}

/** The StatusLine tone of a media's state (A3 §3.7 colours: accent working, text-3 waiting, danger failed). */
export function mediaTone(st: MediaStatus | null | undefined): "ok" | "working" | "waiting" | "warn" | "error" | "off" {
  switch (st?.state ?? "local") {
    case "local":
      return "ok";
    case "downloading":
      return "working";
    case "queued":
      return "waiting";
    case "failed":
      return isRetrying(st) ? "warn" : "error";
    case "unavailable":
      return "warn";
    default:
      return "off";
  }
}

/** A tooltip suffix for a timeline clip: " · downloading 38%", " · didn't download", "" when local. */
export function clipStateSuffix(st: MediaStatus | null | undefined): string {
  const p = pendingOf(st);
  if (!p) return "";
  switch (p.kind) {
    case "downloading":
      return ` · ${(st && "title" in st && st.title ? st.title : "downloading").toLowerCase()}${p.percent ? ` ${p.percent}` : ""}`;
    case "queued":
      return ` · ${p.title.toLowerCase()}`;
    case "failed":
      return ` · ${p.title.toLowerCase()}${p.reason ? `: ${p.reason}` : ""}${p.retrying ? " · trying again" : ""}`;
    case "unavailable":
      return ` · ${p.title.toLowerCase()}`;
    default:
      return " · in the cloud";
  }
}
