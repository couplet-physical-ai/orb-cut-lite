/**
 * Agent run rows (`agent_runs`, migrations/0004_agent.sql): create, read, update, the queue.
 * One run per cut is `running` (a partial unique index enforces it across processes); the rest
 * wait `queued`, oldest first.
 */
import type { CutDoc } from "../../shared/model/types";
import type { Op } from "../../shared/model/ops";
import { AGENT_LIMITS, type AgentModel, type AgentRun, type AgentRunStatus, type AgentVia } from "../../shared/protocol/agent";
import { nameFromEmail } from "../../shared/protocol/common";
import { iso, maybeOne, query } from "../db";

export interface RunRow {
  id: string;
  cut_id: string;
  by_email: string;
  by_name: string;
  by_picture: string | null;
  prompt: string;
  model: AgentModel;
  status: AgentRunStatus;
  can_edit: boolean;
  via: AgentVia;
  summary: string | null;
  error: string | null;
  edits: number;
  steps: number;
  usage: { input_tokens: number; output_tokens: number; [k: string]: unknown } | null;
  pre_doc: CutDoc | null;
  post_doc: CutDoc | null;
  edit_ops: Op[][] | null;
  transcript: unknown;
  chat_id: string | null;
  reverted_at: Date | null;
  reverted_by: string | null;
  created_at: Date;
  started_at: Date | null;
  heartbeat_at: Date | null;
  finished_at: Date | null;
}

/** columns for lists (the docs and the transcript stay in the row) */
const LIGHT = `id, cut_id, by_email, by_name, by_picture, prompt, model, status, can_edit, via, summary, error, edits, steps, usage,
  chat_id, reverted_at, reverted_by, created_at, started_at, heartbeat_at, finished_at`;

export const FINISHED: readonly AgentRunStatus[] = ["done", "failed", "cancelled"];

export function toAgentRun(r: Omit<RunRow, "pre_doc" | "post_doc" | "edit_ops" | "transcript">, queuePosition: number | null = null): AgentRun {
  const finished = FINISHED.includes(r.status);
  return {
    id: r.id,
    cut_id: r.cut_id,
    by: { email: r.by_email, name: r.by_name || nameFromEmail(r.by_email), picture: r.by_picture ?? null },
    prompt: r.prompt,
    model: r.model,
    status: r.status,
    summary: r.summary,
    error: r.error,
    edits: r.edits,
    usage: r.usage ? { input_tokens: Number(r.usage.input_tokens) || 0, output_tokens: Number(r.usage.output_tokens) || 0 } : null,
    created_at: iso(r.created_at)!,
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
    can_edit: r.can_edit,
    via: r.via,
    steps: r.steps,
    queue_position: r.status === "queued" ? queuePosition : null,
    chat_id: r.chat_id,
    reverted_at: iso(r.reverted_at),
    reverted_by: r.reverted_by,
    can_revert: finished && r.edits > 0 && !r.reverted_at,
  };
}

export async function insertRun(p: { cutId: string; by: { email: string; name: string; picture: string | null }; prompt: string; model: AgentModel; canEdit: boolean; via: AgentVia }): Promise<RunRow> {
  const row = await maybeOne<RunRow>(
    `insert into agent_runs (cut_id, by_email, by_name, by_picture, prompt, model, can_edit, via)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
    [p.cutId, p.by.email.toLowerCase(), p.by.name, p.by.picture, p.prompt.slice(0, AGENT_LIMITS.maxPromptChars), p.model, p.canEdit, p.via],
  );
  return row!;
}

export async function getRun(id: string): Promise<RunRow | null> {
  return maybeOne<RunRow>("select * from agent_runs where id = $1", [id]);
}

/** a run with its queue position, for the API */
export async function getAgentRun(id: string): Promise<AgentRun | null> {
  const r = await maybeOne<RunRow>(`select ${LIGHT} from agent_runs where id = $1`, [id]);
  if (!r) return null;
  return toAgentRun(r, r.status === "queued" ? await queuePosition(r) : null);
}

async function queuePosition(r: Pick<RunRow, "cut_id" | "created_at" | "id">): Promise<number> {
  const n = await maybeOne<{ n: number }>("select count(*)::int as n from agent_runs where cut_id = $1 and status = 'queued' and (created_at, id) < ($2, $3)", [r.cut_id, r.created_at, r.id]);
  return n?.n ?? 0;
}

export async function listRuns(cutId: string, limit = 50): Promise<AgentRun[]> {
  const rows = await query<RunRow>(`select ${LIGHT} from agent_runs where cut_id = $1 order by created_at desc, id desc limit $2`, [cutId, limit]);
  const queued = rows.filter((r) => r.status === "queued").sort((a, b) => +a.created_at - +b.created_at || a.id.localeCompare(b.id));
  return rows.map((r) => toAgentRun(r, r.status === "queued" ? queued.indexOf(r) : null));
}

/** patch columns of a run (json columns serialized) */
export async function updateRun(id: string, patch: Partial<Omit<RunRow, "id" | "cut_id" | "created_at">>, where = ""): Promise<RunRow | null> {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (!keys.length) return getRun(id);
  const json = new Set(["usage", "pre_doc", "post_doc", "edit_ops", "transcript"]);
  const sets = keys.map((k, i) => `${k} = $${i + 2}${json.has(k) ? "::jsonb" : ""}`);
  const vals = keys.map((k) => (json.has(k) && patch[k] !== null && patch[k] !== undefined ? JSON.stringify(patch[k]) : patch[k]));
  return maybeOne<RunRow>(`update agent_runs set ${sets.join(", ")} where id = $1 ${where} returning *`, [id, ...vals]);
}

/**
 * Claim the cut's oldest queued run (status -> running). Null when a run is already running for
 * the cut (here or in another process) or nothing is queued.
 */
export async function claimNext(cutId: string): Promise<RunRow | null> {
  try {
    return await maybeOne<RunRow>(
      `update agent_runs set status = 'running', started_at = now(), heartbeat_at = now()
        where id = (select id from agent_runs where cut_id = $1 and status = 'queued' order by created_at, id limit 1 for update skip locked)
          and not exists (select 1 from agent_runs where cut_id = $1 and status = 'running')
        returning *`,
      [cutId],
    );
  } catch (err) {
    // the one-running-per-cut index: someone else claimed a run of this cut at the same moment
    if ((err as { code?: string }).code === "23505") return null;
    throw err;
  }
}

/** queued run ids of a cut, oldest first */
export async function queuedRuns(cutId: string): Promise<{ id: string; created_at: Date }[]> {
  return query("select id, created_at from agent_runs where cut_id = $1 and status = 'queued' order by created_at, id", [cutId]);
}

/**
 * After a restart: runs left `running` whose heartbeat stopped are failed; returns the cuts that
 * still have queued runs.
 */
export async function recoverStaleRuns(staleSeconds = 90): Promise<string[]> {
  await query(
    `update agent_runs set status = 'failed', error = 'The server restarted while the agent was working; its edits so far stay (you can revert them).', finished_at = now()
      where status = 'running' and coalesce(heartbeat_at, started_at, created_at) < now() - ($1 || ' seconds')::interval`,
    [String(staleSeconds)],
  );
  const rows = await query<{ cut_id: string }>("select distinct cut_id from agent_runs where status = 'queued'");
  return rows.map((r) => r.cut_id);
}
