/**
 * The live collaboration surface: one Y.Doc per cut, served by Hocuspocus at `/collab` (same
 * origin, WebSocket, same SSO headers / `?as=` dev override as the HTTP API). The document name
 * is `cut:<uuid>`. Viewers connect read-only.
 *
 * Y.Doc layout (shared/ydoc.ts implements it; never write these types any other way):
 *
 * | Y type              | key          | holds                                                        |
 * | ------------------- | ------------ | ------------------------------------------------------------ |
 * | Y.Map               | `meta`       | doc top-level fields: schema, fps, width, height, sample_rate, background, ext (JSON), unknown keys |
 * | Y.Array<string>     | `trackOrder` | track ids, index 0 = bottom layer                            |
 * | Y.Map<Y.Map>        | `tracks`, `clips`, `scenes`, `chapters`, `markers` | id -> entity fields (one Y.Map per entity, field-level LWW; nested values such as `generator`, `ext`, a chapter's `scenes` are whole JSON values) |
 * | Y.Array<Y.Map>      | `log`        | activity: `LogEntry` (capped at `LOG_CAP`)                   |
 * | Y.Array<Y.Map>      | `chat`       | the agent thread: `ChatMessage`                              |
 * | Y.Map<JSON>         | `jobs`       | live job status written by the server: `JobState` by id      |
 * | Y.Map               | `info`       | `CutInfo`: name/description mirror for live rename           |
 *
 * Writers: clients write the timeline through `applyCutDocToY` + `appendLog` in one transaction;
 * the server writes through `withCutDoc` (server/collab.ts), which does the same and broadcasts.
 * `jobs`, `chat` (agent/tool messages) and `info` are written by the server only.
 */
import type { IsoTime } from "./common";
import type { ParticipantKind } from "./awareness";

/** WebSocket path of the Hocuspocus server (same origin). */
export const COLLAB_PATH = "/collab";

const DOC_PREFIX = "cut:";

/** `cut:<uuid>` */
export function cutDocName(cutId: string): string {
  return `${DOC_PREFIX}${cutId}`;
}

/** `cut:<uuid>` -> uuid, or null for any other name */
export function parseCutDocName(name: string): string | null {
  if (!name.startsWith(DOC_PREFIX)) return null;
  const id = name.slice(DOC_PREFIX.length);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : null;
}

/** Top-level keys of the Y.Doc. */
export const Y_KEYS = {
  meta: "meta",
  trackOrder: "trackOrder",
  tracks: "tracks",
  clips: "clips",
  scenes: "scenes",
  chapters: "chapters",
  markers: "markers",
  log: "log",
  chat: "chat",
  jobs: "jobs",
  info: "info",
} as const;

/** log entries kept in the Y.Doc (older ones are dropped; versions keep the history) */
export const LOG_CAP = 500;
/** chat messages kept in the Y.Doc */
export const CHAT_CAP = 1000;

/** One activity entry: "Maya trimmed Intro". Written with the edit, in the same transaction. */
export interface LogEntry {
  id: string;
  /** email (agents: AGENT_PERSON.email, with `on_behalf_of` the asker) */
  by: string;
  /** display name at the time */
  name: string;
  /** past tense: "trimmed Intro", "moved 3 clips" */
  summary: string;
  /** epoch ms */
  at: number;
  kind: ParticipantKind;
  /** agents: who asked */
  on_behalf_of?: string | null;
  /** agents: the run */
  run_id?: string | null;
}

export type ChatRole = "user" | "agent" | "tool";
export type ChatStatus = "pending" | "streaming" | "done" | "error";

/** One message of the cut's agent thread (Y.Doc `chat`). */
export interface ChatMessage {
  id: string;
  role: ChatRole;
  /** email of the person (user) or the agent */
  by: string;
  name: string;
  /** markdown-ish plain text; tool messages: a one-line description ("Looked at frame 240") */
  text: string;
  /** epoch ms */
  at: number;
  run_id: string | null;
  status: ChatStatus;
  /** tool messages: tool name and a small JSON result summary */
  tool?: string | null;
  data?: Record<string, unknown> | null;
}

export type JobKind = "render" | "media" | "agent";
export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

/** Live status of a server job, mirrored into the Y.Doc `jobs` map (id -> JobState). */
export interface JobState {
  /** render id / media id / agent run id */
  id: string;
  kind: JobKind;
  /** "Rendering final · 2 of 4 · Encoding", "Making proxy · drone.mp4" */
  label: string;
  done: number;
  /** 0 = unknown */
  total: number;
  unit?: "frames" | "bytes" | "files" | "permille" | null;
  state: JobStatus;
  /** who started it */
  by?: string | null;
  error?: string | null;
  /** epoch ms of the last update */
  at: number;
}

/** Y.Doc `info`: the cut's name/description, mirrored by the server so a rename shows live. */
export interface CutInfo {
  name: string;
  description: string;
  updated_at?: IsoTime;
}

/** finished jobs stay in `jobs` this long (ms) so late joiners see the outcome, then the server deletes them */
export const JOB_LINGER_MS = 10 * 60 * 1000;
