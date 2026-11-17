/**
 * The cut's agent: one shared chat thread per cut (the Y.Doc `chat` array, `ChatMessage` in
 * ./collab.ts) and agent runs that edit the same live timeline the humans edit.
 *
 * `POST /api/cuts/:id/agent/runs {prompt}` appends the prompt to the chat as a `user` message,
 * queues a run, and returns it. The run joins the cut as a visible participant (awareness state
 * with `user.kind = "agent"`, its own playhead), looks at frames (`/frame`), and edits through
 * the server's `withCutDoc` (shared/model edits, validated, one log entry per edit with
 * `kind: "agent"`). It streams its replies into the chat (`role: "agent"` / `"tool"`, `run_id`).
 * The agent acts with the requesting person's role: a viewer cannot start a run (403).
 */
import type { IsoTime, Person, Uuid } from "./common";

export type AgentModel = "sonnet" | "opus";
export type AgentRunStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export const AGENT_MODELS: Record<AgentModel, { label: string; gateway: string }> = {
  sonnet: { label: "Claude Sonnet", gateway: "claude-sonnet-5-5" },
  opus: { label: "Claude Opus", gateway: "claude-opus-5-5" },
};

/** `POST /api/cuts/:id/agent/runs` (editor) -> 201 `AgentRun`. */
export interface CreateAgentRunRequest {
  prompt: string;
  /** default `sonnet` */
  model?: AgentModel;
}

export interface AgentRun {
  id: Uuid;
  cut_id: Uuid;
  /** who asked */
  by: Person;
  prompt: string;
  model: AgentModel;
  status: AgentRunStatus;
  /** the agent's closing summary ("Trimmed the intro to 8 s and added a title") */
  summary: string | null;
  error: string | null;
  /** edits the run committed to the timeline */
  edits: number;
  usage?: { input_tokens: number; output_tokens: number } | null;
  created_at: IsoTime;
  started_at: IsoTime | null;
  finished_at: IsoTime | null;
}

/** `GET /api/cuts/:id/agent/runs` -> `AgentRun[]` (newest first, last 50). */

/** `POST /api/agent/runs/:rid/cancel` (the asker or the owner) -> `AgentRun`. */

/** The agent's identity in awareness / the activity log. */
export const AGENT_PERSON: Person = { email: "agent@orb-cut-lite", name: "Orb Agent", picture: null };
