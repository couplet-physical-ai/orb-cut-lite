/**
 * Live job status in the cut's Y.Doc `jobs` map (shared/protocol/collab.ts `JobState`): media
 * uploads/processing and renders. Writes for one job are serialized and coalesced (a newer state
 * replaces a pending older one, so the map can never end on a stale update); running updates are
 * throttled per job (~4/s) while state changes always go out. Every write also prunes finished
 * jobs older than JOB_LINGER_MS, so the map never grows. A failed write (the cut was deleted,
 * collab is down) is logged and never fails the job.
 */
import { JOB_LINGER_MS, type JobState } from "../../shared/protocol/collab";
import * as yd from "../../shared/ydoc";
import { SYSTEM_ORIGIN, withCutDoc } from "../collab";

const THROTTLE_MS = 250;

export type JobUpdate = Omit<JobState, "at"> & { at?: number };

interface Lane {
  cutId: string;
  pending: JobState | null;
  pump: Promise<void> | null;
  lastAt: number;
  lastState: string | null;
}

const lanes = new Map<string, Lane>();

const isSettled = (state: string) => state !== "running" && state !== "queued";

async function write(cutId: string, job: JobState): Promise<void> {
  const now = Date.now();
  try {
    await withCutDoc(
      cutId,
      SYSTEM_ORIGIN,
      (y) => {
        for (const j of yd.readJobs(y)) {
          if (j.id !== job.id && isSettled(j.state) && now - j.at > JOB_LINGER_MS) yd.deleteJob(y, j.id);
        }
        yd.setJob(y, job);
      },
      { persist: isSettled(job.state) ? "now" : "debounced" },
    );
  } catch (err) {
    console.warn(`[jobs] could not publish ${job.kind} job ${job.id} on cut ${cutId}:`, (err as Error).message);
  }
}

/**
 * Publish (or update) a job. `force` skips the throttle. Resolves once this update (or a newer one
 * for the same job) is in the doc.
 */
export function publishJob(cutId: string, update: JobUpdate, force = false): Promise<void> {
  const now = Date.now();
  const job: JobState = { ...update, at: update.at ?? now };
  let lane = lanes.get(job.id);
  if (!lane) {
    lane = { cutId, pending: null, pump: null, lastAt: 0, lastState: null };
    lanes.set(job.id, lane);
  }
  const changed = lane.lastState !== job.state || isSettled(job.state);
  if (!force && !changed && !lane.pending && now - lane.lastAt < THROTTLE_MS) return lane.pump ?? Promise.resolve();
  lane.pending = job;
  lane.lastAt = now;
  lane.lastState = job.state;
  const l = lane;
  l.pump ??= (async () => {
    while (l.pending) {
      const next = l.pending;
      l.pending = null;
      await write(l.cutId, next);
    }
    l.pump = null;
    if (l.lastState && isSettled(l.lastState)) lanes.delete(job.id);
  })();
  return l.pump;
}

/** remove a job from the map */
export async function dropJob(cutId: string, jobId: string): Promise<void> {
  await lanes.get(jobId)?.pump;
  lanes.delete(jobId);
  try {
    await withCutDoc(cutId, SYSTEM_ORIGIN, (y) => yd.deleteJob(y, jobId));
  } catch (err) {
    console.warn(`[jobs] could not remove job ${jobId} on cut ${cutId}:`, (err as Error).message);
  }
}
