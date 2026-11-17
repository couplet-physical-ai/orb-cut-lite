/**
 * VENDORED (trimmed) from orb app/src/lib/cut/readiness.ts: only the types the bay, the preview
 * and the progress primitives use. Studio's readiness model (bridge, publish, monitor, screens,
 * live sim) is not part of Orb Cut Lite; see web/cut/VENDORED.md.
 */
import type { ProgressInfo } from "./progress";

export type Goal = "edit" | "present" | "live";
export type Tone = "ok" | "working" | "waiting" | "warn" | "error" | "off";
export type GoalTone = "ready" | "working" | "degraded" | "blocked";

export type ItemId = "connection" | "media" | "published" | "monitor" | "screens" | `sim:${string}`;

export interface ItemAction {
  label: string;
  run: () => void;
}

export interface Item {
  id: ItemId;
  tone: Tone;
  /** "Media on this computer" */
  title: string;
  /** "3 of 5 · downloading 2" */
  status: string;
  progress?: ProgressInfo;
  /** media: k of n here (`mediaCount`), what every "k of n" for the media says */
  count?: { done: number; total: number };
  /** media while a download runs: what else the pill's job line says ("retrying 1 in 2 s", R2 MINOR-4) */
  tail?: string;
  /** Retry / Cancel / Publish version 14 / Copy link */
  action?: ItemAction;
  /** goals this item makes impossible (not just degraded) */
  blocks: Goal[];
  degrades: Goal[];
}

export interface GoalState {
  tone: GoalTone;
  line: string;
}

/** A3 §3.1 `Job`, as the store keeps it (store.svelte.ts `Job` satisfies this). */
export interface ReadinessJob {
  key: string;
  label: string;
  done: number;
  /** 0 = unknown */
  total: number;
  startedAt: number;
  unit?: ProgressInfo["unit"] | null;
  step?: number;
  steps?: number;
  file?: string | null;
  detail?: string;
  /** Rule B: the job waits for something (the bridge) before it really starts */
  queued?: boolean;
  etaS?: number | null;
  /** the "k of n" a pull counts, from media_state (bytes are what `done/total` carry) */
  files?: { done: number; total: number } | null;
}

export interface Readiness {
  goals: Record<Goal, GoalState>;
  items: Item[];
  jobs: ReadinessJob[];
  /** the cut isn't open yet (no doc while the bridge starts): every goal line says "Opening…" */
  opening?: boolean;
}

/** Per-file download state (store.svelte.ts keeps one per media id). */
export type MediaStatus =
  | { state: "local"; path: string }
  /** `paused`: a download of it was cancelled; nothing fetches it until someone asks (R2 MAJOR-1) */
  | { state: "cloud"; paused?: boolean }
  | { state: "queued"; title?: string }
  | { state: "downloading"; bytes: number; total: number | null; title?: string }
  | { state: "failed"; reason: string; retryable: boolean; attempt: number; retryAt: number | null; title?: string }
  | { state: "unavailable"; reason: string };
// Orb Cut Lite: `title` (optional) replaces the desktop wording ("Downloading", "Waiting to download",
// "Didn't download") with the web's ("Uploading", "Processing", "Processing failed"); see web/lib/media-state.ts.

export type { ProgressInfo };
