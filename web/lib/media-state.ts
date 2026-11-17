/**
 * Where a media item of the cut is, in the bay's `MediaStatus` words, for the web:
 *
 *   uploading (this tab's XHR, with bytes) -> "Uploading · 42%"
 *   uploading (someone else, or a stale row) -> "Uploading"
 *   processing (with a live `jobs` entry)    -> "Processing · 30%"
 *   processing                               -> "Processing"
 *   failed                                   -> "Processing failed" (or the upload's error)
 *   ready                                    -> local (playable: proxy when ready, else original)
 *
 * Pure: the session feeds it the media row, this tab's upload progress and the media's job.
 */
import { mediaKindOf, type JobState, type Media } from "../../shared/protocol";
import type { MediaStatus } from "../cut/lib/readiness";

/** this tab's upload of one media (XHR progress) */
export interface UploadProgress {
  name: string;
  loaded: number;
  total: number;
  /** set when the upload failed; the item shows it until it is removed */
  error?: string | null;
}

export function deriveMediaStatus(m: Media | undefined, upload?: UploadProgress | null, job?: JobState | null): MediaStatus {
  if (!m) return { state: "unavailable", reason: "This media is not in the cut." };
  if (upload?.error) return { state: "failed", reason: upload.error, retryable: false, attempt: 0, retryAt: null, title: "Upload failed" };
  if (m.status === "uploading" || (upload && upload.loaded < upload.total)) {
    if (upload) return { state: "downloading", bytes: upload.loaded, total: upload.total || null, title: "Uploading" };
    return { state: "queued", title: "Uploading" };
  }
  if (m.status === "processing") {
    if (job && job.state !== "failed" && job.total > 0) return { state: "downloading", bytes: Math.min(job.done, job.total), total: job.total, title: "Processing" };
    return { state: "queued", title: "Processing" };
  }
  if (m.status === "failed") return { state: "failed", reason: m.error || job?.error || "The file could not be processed.", retryable: false, attempt: 0, retryAt: null, title: "Processing failed" };
  return { state: "local", path: playableUrl(m) ?? "" };
}

/** what the player streams: the short-GOP proxy when it is ready, else the original */
export function playableUrl(m: Pick<Media, "status" | "proxy_url" | "content_url">): string | null {
  if (m.status !== "ready") return null;
  return m.proxy_url || m.content_url || null;
}

/** files we can upload (by mime or extension), and the ones we can't (named, for one message) */
export function splitUploadable<F extends { name: string; type: string }>(files: F[]): { ok: F[]; rejected: string[] } {
  const ok: F[] = [];
  const rejected: string[] = [];
  for (const f of files) {
    if (mediaKindOf(f.type || "", f.name)) ok.push(f);
    else rejected.push(f.name);
  }
  return { ok, rejected };
}

/** one line for the bin/lists: "Uploading · 42%", "Processing", "Ready" */
export function mediaStatusLine(st: MediaStatus): string {
  switch (st.state) {
    case "local":
      return "Ready";
    case "downloading": {
      const pct = st.total && st.total > 0 ? ` · ${Math.floor((Math.min(st.bytes, st.total) / st.total) * 100)}%` : "";
      return `${st.title ?? "Downloading"}${pct}`;
    }
    case "queued":
      return st.title ?? "Waiting";
    case "failed":
      return st.title ?? "Failed";
    case "unavailable":
      return st.reason;
    default:
      return "";
  }
}
