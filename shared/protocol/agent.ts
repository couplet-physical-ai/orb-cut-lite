/**
 * The cut's agent: one shared chat thread per cut (the Y.Doc `chat` array, `ChatMessage` in
 * ./collab.ts) and agent runs that edit the same live timeline the humans edit.
 *
 * `POST /api/cuts/:id/agent/runs {prompt}` appends the prompt to the chat as a `user` message,
 * queues a run, and returns it. One run per cut is `running` at a time; later ones wait `queued`
 * (listed by `GET /runs`, and shown in the Y.Doc `jobs` map as a `JobState` of kind `agent`).
 * The run joins the cut as a visible participant (awareness state with `user.kind = "agent"`,
 * its own playhead on the frame it looks at or edits, its selection = the clips it just
 * touched), looks at frames, and edits through the shared model's edit functions, validated, one
 * transaction and one log entry per edit batch (`kind: "agent"`, `on_behalf_of` the asker,
 * `run_id`). It streams its reply into one `agent` chat message and adds one `tool` message per
 * tool call ("Trimmed “Intro” to 8 s").
 *
 * The agent acts with the asker's role: a viewer may ask questions (the run gets read-only
 * tools: `can_edit: false`); editors and owners get the edit tools.
 * `POST /api/agent/runs/:rid/revert` (editor) undoes the run's changes that nobody has changed
 * since (a later human edit survives), as one change "reverted the agent's edit".
 */
import type { IsoTime, Person, Uuid } from "./common";

export type AgentModel = "sonnet" | "opus";
export type AgentRunStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export const AGENT_MODELS: Record<AgentModel, { label: string; gateway: string }> = {
  sonnet: { label: "Claude Sonnet", gateway: "claude-sonnet-5-5" },
  opus: { label: "Claude Opus", gateway: "claude-opus-5-5" },
};

export const DEFAULT_AGENT_MODEL: AgentModel = "sonnet";

/** "sonnet" | "opus" | a gateway id ("claude-opus-5-5") -> the model key, or null */
export function agentModelFrom(v: unknown): AgentModel | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  for (const [k, m] of Object.entries(AGENT_MODELS) as [AgentModel, { gateway: string }][]) if (s === k || s === m.gateway) return k;
  return null;
}

/** what one run may spend */
export const AGENT_LIMITS = {
  /** tool calls per run */
  maxSteps: 40,
  /** wall clock per run */
  maxMs: 10 * 60 * 1000,
  /** input + output tokens per run (all model turns together) */
  maxTokens: 600_000,
  /** frames per look_at_* call */
  maxFramesPerLook: 6,
  /** width of the frames the agent looks at */
  lookWidth: 480,
  /** characters of a prompt */
  maxPromptChars: 4000,
  /** ops per edit batch */
  maxOpsPerEdit: 50,
} as const;

/** `POST /api/cuts/:id/agent/runs` (viewer: questions only; editor+: edits) -> 201 `AgentRun`. */
export interface CreateAgentRunRequest {
  prompt: string;
  /** default `sonnet`; the gateway ids (`claude-sonnet-5-5`, `claude-opus-5-5`) are accepted too */
  model?: AgentModel;
}

/** where a run was asked: the Agent panel, MCP or the `ocl` CLI */
export type AgentVia = "app" | "mcp" | "cli";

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
  /** the run had the edit tools (the asker could edit); false = questions only */
  can_edit?: boolean;
  /** where it was asked: the Agent panel, MCP (`agent_ask`) or the CLI (`ocl agent ask`) */
  via?: AgentVia;
  /** tool calls so far */
  steps?: number;
  /** queued runs: how many runs are ahead of this one (0 = next) */
  queue_position?: number | null;
  /** the agent's reply in the cut's chat (`ChatMessage.id`), once the run started */
  chat_id?: string | null;
  /** set when someone reverted the run's edits */
  reverted_at?: IsoTime | null;
  reverted_by?: string | null;
  /** a finished run with edits that has not been reverted yet */
  can_revert?: boolean;
}

/** `GET /api/cuts/:id/agent/runs` -> `AgentRun[]` (newest first, last 50). */

/** `POST /api/agent/runs/:rid/cancel` (the asker or the owner) -> `AgentRun`. */

/**
 * `POST /api/agent/runs/:rid/revert` (editor) -> `AgentRun` (`reverted_at` set). 409 while the
 * run is still queued/running, when it made no edits, or when it was already reverted.
 */

/** The agent's identity in awareness / the activity log. */
export const AGENT_PERSON: Person = { email: "agent@orb-cut-lite", name: "Orb Agent", picture: null };

/** The agent's presence colour: a calm violet that no person gets (PRESENCE_COLORS has no violet), never the brand orange. */
export const AGENT_COLOR = "#B48EF0";
