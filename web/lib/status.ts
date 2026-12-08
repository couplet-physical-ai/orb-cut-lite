/**
 * Status words for the editor's top bar and the export dialog. Pure.
 */
import { RENDER_DONE, type JobState, type Render, type RenderStatus } from "../../shared/protocol";
import type { SaveState } from "../cut/lib/api";

export type ChipTone = "live" | "busy" | "warn" | "error" | "off";

export interface ChipInfo {
  label: string;
  tone: ChipTone;
  title: string;
}

/**
 * One chip for the connection and the save state together:
 * View only (viewers) / Saved / Saving… / Offline / Reconnecting… / Connecting… / No access.
 */
export function connectionChip(o: { status: string; saveState: SaveState; canEdit: boolean; dirty?: boolean; synced?: boolean; reason?: string | null }): ChipInfo {
  if (o.status === "denied") return { label: "No access", tone: "error", title: "You don't have access to this cut." };
  if (o.status === "closed") return { label: "Not saved", tone: "error", title: o.reason || "The connection was closed. Reload to continue." };
  if (o.status === "offline")
    return { label: "Offline", tone: "warn", title: o.canEdit ? "Not connected. Your edits are kept here and sent when the connection is back." : "Not connected." };
  if (o.status === "reconnecting") return { label: "Reconnecting…", tone: "warn", title: "The connection dropped; trying again." };
  if (!o.synced || o.status === "connecting" || o.status === "syncing") return { label: "Connecting…", tone: "off", title: "Opening the live cut." };
  if (!o.canEdit) return { label: "View only", tone: "off", title: "You can watch, follow along and chat with the agent. Editing needs editor access." };
  if (o.saveState === "error") return { label: "Not saved", tone: "error", title: "The last edit could not be saved." };
  if (o.dirty || o.saveState === "saving" || o.saveState === "pending") return { label: "Saving…", tone: "busy", title: "Sending your edit to everyone." };
  return { label: "Saved", tone: "live", title: "Connected. Everyone sees your edits as you make them." };
}

/** 0..1, or null when unknown */
export function jobFraction(j: Pick<JobState, "done" | "total">): number | null {
  if (!j.total || j.total <= 0) return null;
  return Math.max(0, Math.min(1, j.done / j.total));
}

/** "Rendering final · 38%" for the top bar: the label's first part and the overall progress */
export function jobLine(j: Pick<JobState, "label" | "done" | "total" | "state">): string {
  const base = (j.label || "Working").split(" · ")[0];
  if (j.state === "queued") return `${base} · waiting`;
  const inner = jobFraction(j);
  const st = stepOf(j.label);
  const f = st ? (st.step - 1 + (inner ?? 0)) / st.steps : inner;
  return f === null ? base : `${base} · ${Math.floor(Math.max(0, Math.min(1, f)) * 100)}%`;
}

/** the jobs the top bar shows: running/queued renders and agent runs (media shows in the bin) */
export function visibleJobs(jobs: JobState[]): JobState[] {
  return jobs.filter((j) => (j.state === "queued" || j.state === "running") && j.kind === "render");
}

export const RENDER_STATUS_LABEL: Record<RenderStatus, string> = {
  queued: "Waiting",
  rendering: "Rendering",
  uploading: "Finishing",
  ready: "Ready",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function renderDone(r: Pick<Render, "status">): boolean {
  return RENDER_DONE.includes(r.status);
}

/** a finished incremental export: "1116 of 1236 frames reused" (unchanged chunks of earlier exports); null otherwise */
export function reusedLine(r: Pick<Render, "status" | "reused_frames" | "duration_frames">): string | null {
  const reused = r.reused_frames;
  const total = r.duration_frames;
  if (r.status !== "ready" || typeof reused !== "number" || reused <= 0 || typeof total !== "number" || total <= 0) return null;
  return `${Math.min(reused, total)} of ${total} frames reused`;
}

/** "… 2 of 4 …" in a job label -> {step: 2, steps: 4} */
export function stepOf(label: string | null | undefined): { step: number; steps: number } | null {
  const m = /\b(\d+) of (\d+)\b/.exec(label ?? "");
  if (!m) return null;
  const step = Number(m[1]);
  const steps = Number(m[2]);
  return steps > 0 && step >= 1 && step <= steps ? { step, steps } : null;
}

/**
 * Overall progress of a render (0..1, null when unknown). The live job (everyone sees it) gives
 * the progress inside the current step; the step ("2 of 3") comes from the job's label, else the
 * render row's progress.
 */
export function renderFraction(r: Pick<Render, "status" | "progress">, job?: Pick<JobState, "done" | "total" | "label"> | null): number | null {
  if (r.status === "ready") return 1;
  const p = r.progress;
  const st = stepOf(job?.label) ?? (p && p.steps > 1 ? { step: p.step, steps: p.steps } : null);
  let inner: number | null = job ? jobFraction(job) : null;
  if (inner === null && p && p.total > 0) inner = Math.max(0, Math.min(1, p.done / p.total));
  if (!st) return inner;
  return Math.max(0, Math.min(1, (st.step - 1 + (inner ?? 0)) / st.steps));
}

/** "Rendering · 2 of 4 · Encoding", or the job's label */
export function renderLine(r: Pick<Render, "status" | "progress" | "error">, job?: Pick<JobState, "label"> | null): string {
  if (r.status === "failed") return r.error ? `Failed: ${r.error}` : "Failed";
  if (r.status !== "rendering" && r.status !== "uploading") return RENDER_STATUS_LABEL[r.status];
  if (job?.label) return job.label;
  const p = r.progress;
  if (!p) return RENDER_STATUS_LABEL[r.status];
  return [RENDER_STATUS_LABEL[r.status], p.steps > 1 ? `${p.step} of ${p.steps}` : null, p.label || null].filter(Boolean).join(" · ");
}
