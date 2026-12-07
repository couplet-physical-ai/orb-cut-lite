/**
 * The cut's agent at work: queue, run loop, tools, chat, presence, cancel, revert.
 *
 * A run (POST /api/cuts/:id/agent/runs, or MCP `cut_ask_agent`) is queued; one run per cut works
 * at a time. A working run:
 * - joins the cut as a participant (server-side awareness via `setServerPresence`: the agent's
 *   avatar, its playhead on the frame it looks at or edits, its selection = the clips it just
 *   touched), and publishes a `jobs` entry (kind `agent`) so everyone sees it working or waiting;
 * - talks to the model through the Exowatt LLM gateway (server/agent/llm.ts) with streaming tool
 *   use: get_timeline, get_media, look_at_timeline, look_at_media, finish, plus edit and render
 *   when the asker can edit (a viewer's run only reads and answers);
 * - streams its reply into ONE `agent` chat message (throttled ~10 updates/s) and adds one compact
 *   `tool` message per tool call ("Trimmed “Intro” to 8 s");
 * - edits through server/agent/ops.ts + edit.ts: the shared model's edit functions, validated,
 *   one transaction and one log entry per batch, attributed to the agent on behalf of the asker;
 * - is bounded: AGENT_LIMITS steps, wall clock and tokens; cancel aborts the model stream; one
 *   person has at most `RUNS_PER_PERSON` (3) runs queued or running on the server (429
 *   `too_many_runs`); `edit` and `render` re-check the asker's role before acting.
 * The run row keeps pre/post docs, the ops of every write (for revert), the transcript (no
 * images, no secrets) and token usage.
 */
import type { ContentBlockParam, Message, MessageParam, TextBlockParam, Tool, ToolResultBlockParam, ToolUseBlock } from "@anthropic-ai/sdk/resources/messages";
import { normalizeDoc, sequenceDuration } from "../../shared/model/doc";
import { describeChange } from "../../shared/model/describe";
import { diffDocs, type Op } from "../../shared/model/ops";
import type { CutDoc, CutMedia } from "../../shared/model/types";
import { AGENT_COLOR, AGENT_LIMITS, AGENT_MODELS, AGENT_PERSON, type AgentModel, type AgentRun, type AgentRunStatus, type AgentVia } from "../../shared/protocol/agent";
import { normalizeAwareness, type AwarenessState } from "../../shared/protocol/awareness";
import { JOB_LINGER_MS, type ChatMessage, type JobState } from "../../shared/protocol/collab";
import { roleCanEdit, type Role } from "../../shared/protocol/cuts";
import type { CreateRenderRequest, RenderPreset } from "../../shared/protocol/renders";
import * as yd from "../../shared/ydoc";
import { cutAccess } from "../access";
import type { Caller } from "../auth";
import { appendChat, logEntryFor, presenceOf, readCutDoc, readCutYDoc, setServerPresence, updateChat, withCutDoc, SYSTEM_ORIGIN, type ServerOrigin } from "../collab";
import { maybeOne, query } from "../db";
import { apiError } from "../http";
import { services } from "../services";
import { commitOps, mediaContext } from "./edit";
import { clipDisplayName } from "../../shared/capabilities/resolve";
import { config } from "../config";
import { atLabel, capitalize, endOnce, OpFail, TIME_HELP, toFrames, truncate } from "./format";
import { agentLlm, GatewayError } from "./llm";
import { cleanJsonSchema, editOpsJsonSchema, formatErrors } from "./ops";
import { openingMessage, systemPrompt } from "./prompt";
import { revertWrites } from "./revert";
import { claimNext, FINISHED, getAgentRun, getRun, insertRun, queuedRuns, recoverStaleRuns, toAgentRun, updateRun, type RunRow } from "./runs";
import { docGist, mediaText, timelineText } from "./timeline";

/** knobs (mutable for tests) */
export const agentTuning = {
  maxSteps: AGENT_LIMITS.maxSteps as number,
  maxMs: AGENT_LIMITS.maxMs as number,
  maxTokens: AGENT_LIMITS.maxTokens as number,
  maxOutputTokens: 4096,
  /** ms between streamed chat updates */
  chatThrottleMs: 100,
  heartbeatMs: 20_000,
};

// ---------------------------------------------------------------- tools

const TIME_SCHEMA = { anyOf: [{ type: "integer" }, { type: "string" }], description: `A time: ${TIME_HELP}.` };

function toolDefs(canEdit: boolean): Tool[] {
  const tools: Tool[] = [
    {
      name: "get_timeline",
      description:
        "Read the live timeline as text: tracks (top layer first), every clip with its id, media, [start, end) in frames and timecode, source in/out, transitions, titles and non-default properties; scenes, chapters, markers; the duration; and who is in the cut with their playheads. Re-read it before editing if people may have changed things.",
      input_schema: { type: "object", properties: { from: { ...TIME_SCHEMA, description: "only clips overlapping from this time" }, to: { ...TIME_SCHEMA, description: "only clips overlapping before this time" } }, additionalProperties: false },
    },
    {
      name: "get_media",
      description: "List the cut's media bin: media id, name, kind (video/audio/image), length in frames at the sequence fps, size, audio, processing status. Use the ids with add_clip.",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "look_at_timeline",
      description: `See the composited picture of the timeline (what an export shows) at up to ${AGENT_LIMITS.maxFramesPerLook} frames, ${AGENT_LIMITS.lookWidth}px wide. Use it to check shots, titles, cuts and transitions.`,
      input_schema: { type: "object", properties: { frames: { type: "array", items: TIME_SCHEMA, minItems: 1, maxItems: AGENT_LIMITS.maxFramesPerLook, description: "timeline frames (or time strings) to look at" } }, required: ["frames"], additionalProperties: false },
    },
    {
      name: "look_at_media",
      description: `See frames of one media item from the bin (source time, not the timeline), up to ${AGENT_LIMITS.maxFramesPerLook} per call, ${AGENT_LIMITS.lookWidth}px wide. Use it to find where things happen in a clip before choosing in/out points.`,
      input_schema: {
        type: "object",
        properties: { media: { type: "string", description: "media id (or exact name)" }, times: { type: "array", items: TIME_SCHEMA, minItems: 1, maxItems: AGENT_LIMITS.maxFramesPerLook, description: "times into the media" } },
        required: ["media", "times"],
        additionalProperties: false,
      },
    },
  ];
  if (canEdit) {
    tools.push(
      {
        name: "edit",
        description:
          "Edit the live timeline with a batch of operations, applied in order and atomically (all or nothing), validated by the editor's own rules, and shown to everyone at once as one change under your name. Keep each batch to one understandable change. Refs take ids, exact names (clips also by title text or media name), \"V1@2s\" (the clip on V1 at 2 s), \"V1#3\" (the 3rd clip on V1), \"#2\" (the 2nd scene, chapter, marker or track) or \"@selection\" (what the asker has selected); new clips can get an id (c_…) so later ops in the same batch can refer to them. Times are frames or strings (\"2s\", \"45f\", \"0:02\" = 2 s, \"0:02;15\"); positions also take \"playhead\" (the asker's), \"end\", \"append\" and anchors (\"clip:Intro:end\", \"marker:Beat + 12f\"). On failure nothing is written and you get the errors with hints: fix and retry.",
        input_schema: editOpsJsonSchema() as Tool["input_schema"],
      },
      {
        name: "render",
        description: "Start an export (MP4) of the cut, or of a range/chapter. Only when the person explicitly asked for a render or export. Returns the render id; it runs in the background.",
        input_schema: {
          type: "object",
          properties: {
            preset: { type: "string", enum: ["preview", "final", "master"], description: "preview (fast, small), final (full quality) or master (upload quality for X / YouTube; the slowest)" },
            start: { ...TIME_SCHEMA, description: "range start (optional)" },
            end: { ...TIME_SCHEMA, description: "range end, exclusive (optional)" },
            chapter: { type: "string", description: "render just this chapter id (optional)" },
          },
          required: ["preset"],
          additionalProperties: false,
        },
      },
    );
  }
  tools.push({
    name: "finish",
    description: "Call last, after your reply: a one-sentence summary of what you did (or answered). It ends your turn.",
    input_schema: { type: "object", properties: { summary: { type: "string", description: "one sentence, past tense" } }, required: ["summary"], additionalProperties: false },
  });
  return tools.map((t) => ({ ...t, input_schema: cleanJsonSchema(t.input_schema) as Tool["input_schema"] }));
}

// ---------------------------------------------------------------- state

interface Active {
  id: string;
  cutId: string;
  controller: AbortController;
  reason: "cancelled" | "timeout" | null;
  cancelledBy: string | null;
}

const activeByCut = new Map<string, Active>();
const activeByRun = new Map<string, Active>();
const pumping = new Map<string, Promise<void>>();
const waiters = new Map<string, (() => void)[]>();

function settle(runId: string): void {
  for (const w of waiters.get(runId) ?? []) w();
  waiters.delete(runId);
}

/** resolves when the run reaches done/failed/cancelled (or after `ms`) */
export async function waitForRun(runId: string, ms = 60_000): Promise<AgentRun | null> {
  const r = await getAgentRun(runId);
  if (!r || FINISHED.includes(r.status)) return r;
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    const list = waiters.get(runId) ?? [];
    list.push(() => {
      clearTimeout(t);
      resolve();
    });
    waiters.set(runId, list);
  });
  return getAgentRun(runId);
}

/** for tests and shutdown: wait until no run is working in this process */
export async function idleAgent(ms = 30_000): Promise<void> {
  const until = Date.now() + ms;
  while ((activeByCut.size || pumping.size) && Date.now() < until) await Promise.race([...pumping.values(), new Promise((r) => setTimeout(r, 50))]);
}

/** set by `abortAllRuns`: no queued run starts in this process any more (they stay queued for the next boot) */
let draining = false;

/**
 * Shutdown: abort every working run (each still closes its chat message, "Stopped by the server",
 * and records its end) and start no queued one in this process. `{resume: true}` (tests) lets
 * queued runs start again afterwards.
 */
export function abortAllRuns(opts: { resume?: boolean } = {}): void {
  draining = !opts.resume;
  for (const a of activeByRun.values()) {
    a.reason = "cancelled";
    a.cancelledBy = "the server";
    a.controller.abort();
  }
}

// ---------------------------------------------------------------- jobs (the visible queue)

async function publishJob(cutId: string, job: Omit<JobState, "kind" | "at" | "unit" | "total"> & { total?: number }): Promise<void> {
  const full: JobState = { kind: "agent", unit: null, total: agentTuning.maxSteps, ...job, at: Date.now() };
  const live = full.state === "queued" || full.state === "running";
  await withCutDoc(
    cutId,
    SYSTEM_ORIGIN,
    (y) => {
      yd.setJob(y, full);
      const now = Date.now();
      for (const j of yd.readJobs(y)) if (j.kind === "agent" && j.id !== full.id && !["queued", "running"].includes(j.state) && now - j.at > JOB_LINGER_MS) yd.deleteJob(y, j.id);
    },
    { persist: live ? "debounced" : "now" },
  ).catch(() => {});
}

async function publishQueue(cutId: string): Promise<void> {
  const q = await queuedRuns(cutId);
  for (let i = 0; i < q.length; i++) await publishJob(cutId, { id: q[i].id, label: i === 0 ? "Agent · waiting for the current request" : `Agent · waiting (${i + 1} in line)`, done: 0, state: "queued" });
}

// ---------------------------------------------------------------- create / queue

export interface StartRunInput {
  cutId: string;
  caller: Pick<Caller, "email" | "name" | "picture">;
  role: Role;
  prompt: string;
  model: AgentModel;
  /** where it was asked: the Agent panel, MCP (agent_ask) or the CLI (`ocl agent ask`) */
  via?: AgentVia;
}

/** runs one person may have queued or running at once, over every cut (the LLM budget is shared) */
export const RUNS_PER_PERSON = 3;

export async function startRun(p: StartRunInput): Promise<AgentRun> {
  const prompt = p.prompt.trim();
  if (!prompt) throw apiError(400, "prompt: say what you'd like the agent to do.", { code: "bad_request" });
  if (prompt.length > AGENT_LIMITS.maxPromptChars) throw apiError(400, `prompt: at most ${AGENT_LIMITS.maxPromptChars} characters.`, { code: "bad_request" });
  const [open] = await query<{ n: number }>("select count(*)::int as n from agent_runs where by_email = $1 and status in ('queued', 'running')", [p.caller.email.toLowerCase()]);
  if ((open?.n ?? 0) >= RUNS_PER_PERSON)
    throw apiError(429, `You already have ${open!.n} agent requests waiting or running; let one finish (or stop it) and ask again.`, { code: "too_many_runs" });
  const row = await insertRun({ cutId: p.cutId, by: { email: p.caller.email, name: p.caller.name, picture: p.caller.picture }, prompt, model: p.model, canEdit: roleCanEdit(p.role), via: p.via ?? "app" });
  await appendChat(p.cutId, { role: "user", by: p.caller.email.toLowerCase(), name: p.caller.name, text: prompt, run_id: row.id, status: "done", ...(p.via && p.via !== "app" ? { data: { via: p.via } } : {}) }).catch((err) =>
    console.warn(`[agent] chat append failed for run ${row.id}:`, (err as Error).message),
  );
  await publishQueue(p.cutId);
  kick(p.cutId);
  return (await getAgentRun(row.id))!;
}

/** start the cut's next queued run when nothing is working on it in this process */
export function kick(cutId: string): void {
  if (draining || activeByCut.has(cutId) || pumping.has(cutId)) return;
  const p = (async () => {
    try {
      for (;;) {
        if (draining) break;
        const row = await claimNext(cutId);
        if (!row) break;
        await publishQueue(cutId);
        await new AgentRunner(row).execute();
      }
    } catch (err) {
      console.error(`[agent] queue for cut ${cutId} stopped:`, (err as Error).message);
    } finally {
      pumping.delete(cutId);
    }
  })();
  pumping.set(cutId, p);
}

/** after a restart: fail runs whose process died, start queued ones */
export async function recoverAgentRuns(): Promise<void> {
  const cuts = await recoverStaleRuns();
  for (const c of cuts) kick(c);
}

// ---------------------------------------------------------------- cancel / revert

export async function cancelRun(runId: string, caller: Pick<Caller, "email" | "name">): Promise<AgentRun> {
  const row = await getRun(runId);
  if (!row) throw apiError(404, "No such agent run.", { code: "not_found" });
  const access = await cutAccess(row.cut_id, caller.email);
  if (!access) throw apiError(404, "No such agent run.", { code: "not_found" });
  const mine = row.by_email.toLowerCase() === caller.email.toLowerCase();
  if (!mine && !roleCanEdit(access.role)) throw apiError(403, "Only the person who asked, or an editor of this cut, can stop the agent.", { code: "forbidden", role: access.role });
  if (FINISHED.includes(row.status)) return (await getAgentRun(runId))!;
  const a = activeByRun.get(runId);
  if (a) {
    a.reason = "cancelled";
    a.cancelledBy = caller.name || caller.email;
    a.controller.abort();
    await waitForRun(runId, 15_000);
  } else {
    // queued here, or `running` in a process that is gone
    const done = await updateRun(runId, { status: "cancelled", finished_at: new Date(), error: null }, "and status in ('queued', 'running')");
    if (done) {
      await publishJob(row.cut_id, { id: runId, label: "Agent · cancelled", done: done.steps, state: "cancelled", by: row.by_email });
      await publishQueue(row.cut_id);
      settle(runId);
      kick(row.cut_id);
    }
  }
  return (await getAgentRun(runId))!;
}

export const REVERT_SUMMARY = "reverted the agent's edit";

/** what `revertRun` answers: the run, plus what the revert changed (or would change) */
export type RevertedRun = AgentRun & {
  /** run changes left alone because someone changed them since */
  kept?: number;
  /** which: "clip c_ab12 start", "scene s_x end", "doc width" */
  kept_fields?: string[];
  /** what the revert changes, in words (`describeChange`): "moved 2 clips and deleted a clip"; "" = nothing */
  change?: string;
  /** the live doc the revert was computed on, and the doc after it (dry run: what it would write; nothing reverted: = before) */
  before?: CutDoc;
  after?: CutDoc;
};

/**
 * Revert a finished run's edits (an editor of the cut). `dryRun`: the same checks and the same
 * computation on the live doc, but nothing is claimed or written.
 */
export async function revertRun(runId: string, caller: Pick<Caller, "email" | "name">, opts: { dryRun?: boolean } = {}): Promise<RevertedRun> {
  const row = await getRun(runId);
  if (!row) throw apiError(404, "No such agent run.", { code: "not_found" });
  const access = await cutAccess(row.cut_id, caller.email);
  if (!access) throw apiError(404, "No such agent run.", { code: "not_found" });
  if (!roleCanEdit(access.role)) throw apiError(403, "Only an editor of this cut can revert the agent's edits.", { code: "forbidden", role: access.role });
  if (!FINISHED.includes(row.status)) throw apiError(409, "The agent is still working on this request; stop it first.", { code: "run_active" });
  if (row.reverted_at) throw apiError(409, "This request's edits were already reverted.", { code: "already_reverted" });
  if (!row.edits) throw apiError(409, "This request made no edits to revert.", { code: "no_edits" });
  const writes: Op[][] = row.edit_ops?.length ? row.edit_ops : row.pre_doc && row.post_doc ? [diffDocs(normalizeDoc(row.pre_doc), normalizeDoc(row.post_doc))] : [];
  if (opts.dryRun) {
    const cur = normalizeDoc(await readCutDoc(row.cut_id));
    const r = revertWrites(cur, writes);
    return { ...(await getAgentRun(runId))!, kept: r.kept, kept_fields: r.keptFields, change: r.reverted ? describeChange(cur, r.doc) : "", before: cur, after: r.reverted ? r.doc : cur };
  }
  // claim the revert first so two clicks never revert twice
  const claimed = await updateRun(runId, { reverted_at: new Date(), reverted_by: caller.email.toLowerCase() }, "and reverted_at is null");
  if (!claimed) throw apiError(409, "This request's edits were already reverted.", { code: "already_reverted" });
  const origin: ServerOrigin = { by: caller.email.toLowerCase(), name: caller.name, kind: "human", run_id: runId };
  let kept = 0;
  let keptFields: string[] = [];
  let change = "";
  let before: CutDoc | undefined;
  let after: CutDoc | undefined;
  try {
    await withCutDoc(row.cut_id, origin, (ydoc) => {
      const cur = normalizeDoc(yd.ydocToCutDoc(ydoc));
      const r = revertWrites(cur, writes);
      kept = r.kept;
      keptFields = r.keptFields;
      before = cur;
      after = cur;
      if (r.reverted) {
        change = describeChange(cur, r.doc);
        after = yd.commitCutDoc(ydoc, r.doc, { origin, log: logEntryFor(origin, REVERT_SUMMARY) }).doc;
      }
    });
  } catch (err) {
    await updateRun(runId, { reverted_at: null, reverted_by: null });
    throw err;
  }
  return { ...(await getAgentRun(runId))!, kept, kept_fields: keptFields, change, ...(before ? { before, after } : {}) };
}

// ---------------------------------------------------------------- chat streaming

class ChatStream {
  id: string | null = null;
  text = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private last = 0;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private cutId: string,
    private runId: string,
  ) {}

  private async ensure(): Promise<string> {
    if (!this.id) {
      const m = await appendChat(this.cutId, { role: "agent", by: AGENT_PERSON.email, name: AGENT_PERSON.name, text: this.text, run_id: this.runId, status: "streaming" });
      this.id = m.id;
      void updateRun(this.runId, { chat_id: m.id }).catch(() => {});
    }
    return this.id;
  }

  /** a new paragraph starts (a new model turn after tool calls) */
  paragraph(): void {
    if (this.text && !this.text.endsWith("\n\n")) this.text = `${this.text.trimEnd()}\n\n`;
  }

  push(delta: string): void {
    if (!delta) return;
    this.text += delta;
    if (this.timer) return;
    const wait = Math.max(0, agentTuning.chatThrottleMs - (Date.now() - this.last));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, wait);
  }

  private flush(status: ChatMessage["status"] = "streaming", persist: "now" | "debounced" = "debounced"): Promise<unknown> {
    this.last = Date.now();
    const text = this.text;
    this.chain = this.chain
      .then(async () => {
        const id = await this.ensure();
        await updateChat(this.cutId, id, { text, status }, { persist });
      })
      .catch((err) => console.warn("[agent] chat update failed:", (err as Error).message));
    return this.chain;
  }

  async close(status: ChatMessage["status"], fallback: string): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.text = this.text.trim() || fallback;
    await this.flush(status, "now");
  }
}

// ---------------------------------------------------------------- the run

type ToolOutput = { content: string | ToolResultBlockParam["content"]; isError?: boolean };

class AgentRunner {
  private cutId: string;
  private controller = new AbortController();
  private active: Active;
  private chat: ChatStream;
  private steps = 0;
  private usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, turns: 0 };
  private writes: Op[][] = [];
  private preDoc: CutDoc | null = null;
  private postDoc: CutDoc | null = null;
  private summary: string | null = null;
  /** what this run made, for the reply's closing line (item 16): new clip ids, renders it started */
  private made: { clips: Map<string, string>; renders: { id: string; preset: string; watch: string }[] } = { clips: new Map(), renders: [] };
  /** whether the newest model turn wrote any reply text (a turn of only tool calls, e.g. just `finish`, does not) */
  private lastTurnSpoke = false;
  private finished = false;
  private limit: string | null = null;
  private messages: MessageParam[] = [];
  private frame = 0;
  private selection: string[] = [];
  private mediaCache: { at: number; v: Awaited<ReturnType<typeof mediaContext>> } | null = null;
  private asker: { email: string; name: string };
  private role: Role = "viewer";
  private canEdit: boolean;

  constructor(private row: RunRow) {
    this.cutId = row.cut_id;
    this.active = { id: row.id, cutId: row.cut_id, controller: this.controller, reason: null, cancelledBy: null };
    this.chat = new ChatStream(row.cut_id, row.id);
    this.asker = { email: row.by_email, name: row.by_name || row.by_email };
    this.canEdit = row.can_edit;
  }

  private get origin(): ServerOrigin {
    return { by: AGENT_PERSON.email, name: AGENT_PERSON.name, kind: "agent", on_behalf_of: this.asker.email, run_id: this.row.id };
  }

  private presence(): void {
    const state: AwarenessState = {
      user: { email: AGENT_PERSON.email, name: AGENT_PERSON.name, picture: AGENT_PERSON.picture, color: AGENT_COLOR, kind: "agent" },
      frame: Math.max(0, Math.round(this.frame)),
      selection: this.selection,
      playing: false,
      tool: null,
      view: "edit",
      run_id: this.row.id,
    };
    try {
      setServerPresence(this.cutId, `agent:${this.row.id}`, state);
    } catch (err) {
      console.warn("[agent] presence failed:", (err as Error).message);
    }
  }

  private async media(fresh = false): Promise<Awaited<ReturnType<typeof mediaContext>>> {
    if (!fresh && this.mediaCache && Date.now() - this.mediaCache.at < 10_000) return this.mediaCache.v;
    const v = await mediaContext(this.cutId);
    this.mediaCache = { at: Date.now(), v };
    return v;
  }

  /** the asker's live editor state (their newest, when they have the cut open in several tabs) */
  private askerState(): AwarenessState | null {
    let best: AwarenessState | null = null;
    for (const raw of presenceOf(this.cutId)) {
      const s = normalizeAwareness(raw);
      if (s?.user?.kind !== "human" || s.user.email.toLowerCase() !== this.asker.email.toLowerCase()) continue;
      if (!best || (s.at ?? 0) > (best.at ?? 0)) best = s;
    }
    return best;
  }

  private othersPresence(): unknown[] {
    return presenceOf(this.cutId).filter((raw) => (raw as { run_id?: unknown })?.run_id !== this.row.id);
  }

  async execute(): Promise<void> {
    const id = this.row.id;
    activeByCut.set(this.cutId, this.active);
    activeByRun.set(id, this.active);
    const timer = setTimeout(() => {
      this.active.reason = "timeout";
      this.controller.abort();
    }, agentTuning.maxMs);
    const beat = setInterval(() => void updateRun(id, { heartbeat_at: new Date(), steps: this.steps }).catch(() => {}), agentTuning.heartbeatMs);
    beat.unref?.();
    let status: AgentRunStatus = "done";
    let error: string | null = null;
    let chatNote = "";
    try {
      const access = await cutAccess(this.cutId, this.asker.email);
      if (!access) throw new OpFail(`${this.asker.name} no longer has access to this cut.`);
      this.role = access.role;
      this.canEdit = this.canEdit && roleCanEdit(access.role);
      const st = this.askerState();
      this.frame = st?.frame ?? 0;
      this.presence();
      await publishJob(this.cutId, { id, label: "Agent · thinking", done: 0, state: "running", by: this.asker.email });
      await this.loop(access.cut.name, st);
      if (this.limit) {
        status = "failed";
        error = this.limit;
        chatNote = `I stopped: ${this.limit}${this.writes.length ? " What I changed so far stays; you can revert it." : ""}`;
      }
    } catch (err) {
      if (this.active.reason === "cancelled") {
        status = "cancelled";
        chatNote = `Stopped by ${this.active.cancelledBy ?? "someone"}.${this.writes.length ? " The edits I made before that stay; you can revert them." : ""}`;
      } else if (this.active.reason === "timeout") {
        status = "failed";
        error = `Stopped after ${Math.round(agentTuning.maxMs / 60000)} minutes (the time limit per request).`;
        chatNote = `I ran out of time (${Math.round(agentTuning.maxMs / 60000)} minutes per request) and stopped.${this.writes.length ? " What I changed so far stays; you can revert it." : ""}`;
      } else if (err instanceof GatewayError) {
        status = "failed";
        error = `Couldn't reach the AI model: ${err.message}`;
        chatNote = `I couldn't reach the AI model, so I stopped (${err.message}).${this.writes.length ? " The edits I made before that stay; you can revert them." : " Nothing was changed."}`;
      } else if (err instanceof OpFail) {
        status = "failed";
        error = err.message;
        chatNote = `I couldn't start: ${err.message}`;
      } else {
        status = "failed";
        error = `The agent hit an unexpected error: ${(err as Error).message}`;
        chatNote = `Something went wrong on my side and I stopped.${this.writes.length ? " The edits I made before that stay; you can revert them." : " Nothing was changed."}`;
        console.error(`[agent] run ${id} failed:`, err);
      }
    } finally {
      clearTimeout(timer);
      clearInterval(beat);
    }
    try {
      if (chatNote) {
        this.chat.paragraph();
        this.chat.text += chatNote;
      } else if (status === "done" && this.summary && !this.lastTurnSpoke && !this.chat.text.includes(this.summary)) {
        // the model's last turn was only tool calls (often just `finish`): what the reply says so far
        // is narration from earlier turns ("Now the lower third…"), so close it with the outcome
        this.chat.paragraph();
        this.chat.text += this.summary;
      }
      const made = madeLine(this.made, this.row.via);
      if (made && !this.chat.text.includes(made)) {
        this.chat.paragraph();
        this.chat.text += made;
      }
      const summary = endOnce(this.summary ?? (status === "done" ? firstSentence(this.chat.text) || (this.writes.length ? "Edited the timeline." : "Answered.") : null));
      await this.chat.close(status === "failed" ? "error" : "done", summary ?? "Done.");
      await updateRun(id, {
        status,
        summary,
        error,
        steps: this.steps,
        usage: this.usage,
        transcript: transcriptOf(this.messages),
        finished_at: new Date(),
        heartbeat_at: new Date(),
      });
      const label = status === "done" ? (this.writes.length ? `Agent · done · ${this.writes.length} edit${this.writes.length === 1 ? "" : "s"}` : "Agent · done") : status === "cancelled" ? "Agent · stopped" : "Agent · failed";
      await publishJob(this.cutId, { id, label, done: this.steps, state: status, by: this.asker.email, error });
    } catch (err) {
      console.error(`[agent] could not record the end of run ${id}:`, (err as Error).message);
    } finally {
      try {
        setServerPresence(this.cutId, `agent:${id}`, null);
      } catch {}
      activeByCut.delete(this.cutId);
      activeByRun.delete(id);
      settle(id);
    }
  }

  private async loop(cutName: string, st: AwarenessState | null): Promise<void> {
    const signal = this.controller.signal;
    const doc = normalizeDoc(await readCutDoc(this.cutId));
    const m = await this.media();
    const y = await readCutYDoc(this.cutId);
    const history = yd.readChat(y);
    y.destroy();
    const opening = openingMessage({
      cutName,
      asker: { email: this.asker.email, name: this.asker.name, role: this.role },
      prompt: this.row.prompt,
      doc,
      media: m.list,
      mediaKnown: m.mediaKnown,
      presence: this.othersPresence(),
      playhead: st ? Math.round(st.frame) : null,
      selection: st?.selection ?? [],
      history,
      runId: this.row.id,
    });
    this.messages = [{ role: "user", content: opening }];
    const tools = toolDefs(this.canEdit);
    const system: TextBlockParam[] = [{ type: "text", text: systemPrompt({ canEdit: this.canEdit, askerName: this.asker.name, via: this.row.via }), cache_control: { type: "ephemeral" } }];
    const model = (AGENT_MODELS[this.row.model] ?? AGENT_MODELS.sonnet).gateway;
    const llm = agentLlm();
    for (;;) {
      if (signal.aborted) throw new Error("aborted");
      if (this.usage.input_tokens + this.usage.output_tokens >= agentTuning.maxTokens) {
        this.limit = `I used up this request's token budget (${agentTuning.maxTokens.toLocaleString("en-US")} tokens).`;
        return;
      }
      dropOldImages(this.messages);
      this.chat.paragraph();
      const mark = this.chat.text.length;
      const msg: Message = await llm.turn({ model, max_tokens: agentTuning.maxOutputTokens, system, tools, messages: this.messages }, { signal, onText: (d) => this.chat.push(d) });
      this.lastTurnSpoke = this.chat.text.slice(mark).trim().length > 0;
      this.usage.turns++;
      this.usage.input_tokens += msg.usage?.input_tokens ?? 0;
      this.usage.output_tokens += msg.usage?.output_tokens ?? 0;
      this.usage.cache_read_input_tokens += msg.usage?.cache_read_input_tokens ?? 0;
      this.usage.cache_creation_input_tokens += msg.usage?.cache_creation_input_tokens ?? 0;
      this.messages.push({ role: "assistant", content: msg.content as ContentBlockParam[] });
      const uses = msg.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
      if (!uses.length) return;
      const results: ToolResultBlockParam[] = [];
      for (const u of uses) {
        if (signal.aborted) throw new Error("aborted");
        if (this.steps >= agentTuning.maxSteps) {
          this.limit = `I reached the limit of ${agentTuning.maxSteps} tool steps per request.`;
          results.push({ type: "tool_result", tool_use_id: u.id, content: "Not run: the step limit was reached.", is_error: true });
          continue;
        }
        this.steps++;
        const out = await this.tool(u.name, (u.input ?? {}) as Record<string, unknown>);
        results.push({ type: "tool_result", tool_use_id: u.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
      }
      this.messages.push({ role: "user", content: results });
      void updateRun(this.row.id, { steps: this.steps, heartbeat_at: new Date() }).catch(() => {});
      if (this.finished || this.limit) return;
    }
  }

  // ---------------------------------------------------------------- tool dispatch

  private async tool(name: string, input: Record<string, unknown>): Promise<ToolOutput> {
    try {
      switch (name) {
        case "get_timeline":
          return await this.getTimeline(input);
        case "get_media":
          return await this.getMedia();
        case "look_at_timeline":
          return await this.lookAtTimeline(input);
        case "look_at_media":
          return await this.lookAtMedia(input);
        case "edit":
          if (!this.canEdit) return { content: `${this.asker.name} can only view this cut; editing isn't available.`, isError: true };
          return await this.edit(input);
        case "render":
          if (!this.canEdit) return { content: `${this.asker.name} can only view this cut; rendering isn't available.`, isError: true };
          return await this.render(input);
        case "finish":
          this.summary = endOnce(truncate(String(input.summary ?? "").trim(), 300)) || null;
          this.finished = true;
          return { content: "Finished." };
        default:
          return { content: `Unknown tool ${name}.`, isError: true };
      }
    } catch (err) {
      if (this.controller.signal.aborted) throw err;
      const msg = err instanceof OpFail ? `${err.message}${err.hint ? ` (${err.hint})` : ""}` : (err as { status?: number }).status === 503 ? "That isn't available right now (the media service is down); carry on without it." : `Tool error: ${(err as Error).message}`;
      return { content: msg, isError: true };
    }
  }

  /** a compact tool row in the chat: pending while the tool runs, then done / error */
  private async step<T>(tool: string, pending: string, fn: () => Promise<{ text: string; status?: "done" | "error"; data?: Record<string, unknown> | null; out: T }>): Promise<T> {
    const label = truncate(pending, 120);
    void publishJob(this.cutId, { id: this.row.id, label: `Agent · ${label}`, done: this.steps, state: "running", by: this.asker.email });
    const msg = await appendChat(this.cutId, { role: "tool", by: AGENT_PERSON.email, name: AGENT_PERSON.name, text: label, run_id: this.row.id, status: "pending", tool }).catch(() => null);
    try {
      const r = await fn();
      if (msg) await updateChat(this.cutId, msg.id, { text: truncate(r.text, 200), status: r.status ?? "done", ...(r.data ? { data: r.data } : {}) }).catch(() => {});
      return r.out;
    } catch (err) {
      if (msg) await updateChat(this.cutId, msg.id, { text: truncate(`${label.replace(/…$/, "")}: ${(err as Error).message}`, 200), status: "error" }).catch(() => {});
      throw err;
    }
  }

  private async liveDoc(): Promise<CutDoc> {
    return normalizeDoc(await readCutDoc(this.cutId));
  }

  private async getTimeline(input: Record<string, unknown>): Promise<ToolOutput> {
    return this.step<ToolOutput>("get_timeline", "Reading the timeline…", async () => {
      const doc = await this.liveDoc();
      const m = await this.media();
      const from = input.from !== undefined ? toFrames(input.from as string | number, doc.fps, "from") : undefined;
      const to = input.to !== undefined ? toFrames(input.to as string | number, doc.fps, "to") : undefined;
      const text = timelineText(doc, { media: m.media, presence: this.othersPresence(), from, to });
      return { text: "Read the timeline", out: { content: text } };
    });
  }

  private async getMedia(): Promise<ToolOutput> {
    return this.step<ToolOutput>("get_media", "Checking the media bin…", async () => {
      const doc = await this.liveDoc();
      const m = await this.media(true);
      if (!m.mediaKnown) return { text: "The media bin is unavailable", status: "error", out: { content: "The media list is unavailable right now (the media service is down).", isError: true } };
      return { text: `Checked the media bin (${m.list.length} item${m.list.length === 1 ? "" : "s"})`, out: { content: mediaText(m.list, doc.fps) } };
    });
  }

  private async lookAtTimeline(input: Record<string, unknown>): Promise<ToolOutput> {
    const doc = await this.liveDoc();
    const raw = Array.isArray(input.frames) ? input.frames : [];
    if (!raw.length) throw new OpFail("frames: give 1 to 6 frames.");
    const frames = raw.slice(0, AGENT_LIMITS.maxFramesPerLook).map((f, i) => toFrames(f as string | number, doc.fps, `frames[${i}]`));
    const dur = sequenceDuration(doc);
    const where = frames.map((f) => atLabel(f, doc.fps)).join(", ");
    return this.step<ToolOutput>("look_at_timeline", `Looking at ${where}…`, async () => {
      const content: Exclude<ToolResultBlockParam["content"], string | undefined> = [];
      let ok = 0;
      for (const f of frames) {
        if (this.controller.signal.aborted) throw new Error("aborted");
        this.frame = f;
        this.presence();
        const head = `Timeline frame ${f} (${atLabel(f, doc.fps)})${f >= dur ? " — past the end of the sequence (background only)" : ""}:`;
        try {
          const jpeg = await services.renderFrameJpeg(this.cutId, f, { width: AGENT_LIMITS.lookWidth });
          content.push({ type: "text", text: head }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpeg.toString("base64") } });
          ok++;
        } catch (err) {
          content.push({ type: "text", text: `${head} unavailable (${(err as Error).message}).` });
        }
      }
      return { text: `Looked at ${where}`, status: ok ? "done" : "error", data: { frames }, out: { content, isError: !ok } };
    });
  }

  private async lookAtMedia(input: Record<string, unknown>): Promise<ToolOutput> {
    const doc = await this.liveDoc();
    const m = await this.media();
    const ref = String(input.media ?? "").trim();
    const item = m.media.get(ref) ?? [...m.media.values()].find((x) => x.name.toLowerCase() === ref.toLowerCase());
    if (!item) throw new OpFail(m.mediaKnown ? `No media "${ref}" in this cut (get_media lists the ids).` : "The media list is unavailable right now.");
    const fps = item.fps || doc.fps;
    const raw = Array.isArray(input.times) ? input.times : [];
    if (!raw.length) throw new OpFail("times: give 1 to 6 times.");
    const times = raw.slice(0, AGENT_LIMITS.maxFramesPerLook).map((t, i) => toFrames(t as string | number, fps, `times[${i}]`));
    const where = times.map((f) => atLabel(f, fps)).join(", ");
    return this.step<ToolOutput>("look_at_media", `Looking at “${item.name}” at ${where}…`, async () => {
      const content: Exclude<ToolResultBlockParam["content"], string | undefined> = [];
      let ok = 0;
      for (const f of times) {
        if (this.controller.signal.aborted) throw new Error("aborted");
        const head = `“${item.name}” at ${atLabel(f, fps)} (source frame ${f} at ${fps} fps):`;
        try {
          const jpeg = await services.mediaFrameJpeg(item.id, f / fps, { width: AGENT_LIMITS.lookWidth });
          content.push({ type: "text", text: head }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpeg.toString("base64") } });
          ok++;
        } catch (err) {
          content.push({ type: "text", text: `${head} unavailable (${(err as Error).message}).` });
        }
      }
      return { text: `Looked at “${item.name}” at ${where}`, status: ok ? "done" : "error", data: { media: item.id, times }, out: { content, isError: !ok } };
    });
  }

  private async edit(input: Record<string, unknown>): Promise<ToolOutput> {
    const ops = input.ops;
    const n = Array.isArray(ops) ? ops.length : 0;
    return this.step<ToolOutput>("edit", n === 1 ? "Editing…" : `Editing (${n} changes)…`, async () => {
      // the asker's role now (it may have changed since they asked)
      const access = await cutAccess(this.cutId, this.asker.email);
      if (!access || !roleCanEdit(access.role)) {
        this.canEdit = false;
        return { text: "Can't edit: the asker is no longer an editor", status: "error", out: { content: `${this.asker.name} can no longer edit this cut, so the edit was not made.`, isError: true } };
      }
      const m = await this.media();
      const st = this.askerState();
      // "playhead" and "@selection" in ops are the asker's, when they are in the cut
      const r = await commitOps(this.cutId, ops, this.origin, { media: m.media, mediaKnown: m.mediaKnown, playhead: st ? Math.max(0, Math.round(st.frame)) : null, selection: st ? st.selection : null });
      if (!r.ok) {
        const text = formatErrors(r.errors);
        return { text: `Edit not applied: ${r.errors[0]?.message ?? "invalid"}`, status: "error", out: { content: `Nothing was written. Fix these and try again:\n${text}`, isError: true } };
      }
      if (!r.changed) return { text: capitalize(r.summary) || "No change needed", out: { content: `Nothing changed: ${r.summary || "the timeline already matched"}.` } };
      if (!this.preDoc) this.preDoc = r.before;
      this.postDoc = r.after;
      const had = new Set(r.before.clips.map((c) => c.id));
      for (const c of r.after.clips) if (!had.has(c.id)) this.made.clips.set(c.id, clipDisplayName(c, m.media));
      for (const id of [...this.made.clips.keys()]) if (!r.after.clips.some((c) => c.id === id)) this.made.clips.delete(id);
      this.writes.push(r.ops);
      this.selection = r.clips;
      if (r.frame !== null) this.frame = r.frame;
      this.presence();
      await updateRun(this.row.id, { edits: this.writes.length, pre_doc: this.preDoc, post_doc: this.postDoc, edit_ops: this.writes, steps: this.steps, heartbeat_at: new Date() });
      const lines = r.results.map((x) => `- ${capitalize(x.summary)}${x.clips.length ? ` [${x.clips.join(", ")}]` : ""}`);
      return {
        text: capitalize(r.summary),
        data: { ops: n, clips: r.clips, log_id: r.log?.id ?? null },
        out: { content: `Done (everyone sees it now):\n${lines.join("\n")}\nThe timeline is now ${docGist(r.after)}.` },
      };
    });
  }

  private async render(input: Record<string, unknown>): Promise<ToolOutput> {
    const doc = await this.liveDoc();
    const preset: RenderPreset = input.preset === "final" || input.preset === "master" ? input.preset : "preview";
    const req: CreateRenderRequest = { preset };
    if (typeof input.chapter === "string" && input.chapter) req.chapter = input.chapter;
    if (input.start !== undefined) req.start = toFrames(input.start as string | number, doc.fps, "start");
    if (input.end !== undefined) req.end = toFrames(input.end as string | number, doc.fps, "end");
    return this.step<ToolOutput>("render", `Starting a ${preset} render…`, async () => {
      // the asker's role now (it may have changed since they asked), like `edit`
      const access = await cutAccess(this.cutId, this.asker.email);
      if (!access || !roleCanEdit(access.role)) {
        this.canEdit = false;
        return { text: "Can't render: the asker is no longer an editor", status: "error", out: { content: `${this.asker.name} can no longer edit this cut, so no render was started.`, isError: true } };
      }
      const r = await services.startRender(this.cutId, this.asker.email, req);
      const watch = absoluteUrl(r.watch_url);
      this.made.renders.push({ id: r.id, preset, watch });
      return { text: `Started a ${preset} render`, data: { render_id: r.id }, out: { content: `Render ${r.id} is ${r.status}; it runs in the background and appears in the cut's renders. Watch page: ${watch}. Give the person this id and link.` } };
    });
  }
}

// ---------------------------------------------------------------- helpers

/** a link people (and agents outside the app) can open: absolute when the server knows its address */
function absoluteUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  return config.baseUrl ? `${config.baseUrl.replace(/\/+$/, "")}${path}` : path;
}

/**
 * The reply's closing line with the ids of what the run made, so a caller can act on them without
 * another read: every render it started (id + watch link) and, for MCP/CLI requests (whose
 * askers work with ids), the new clips. "" when it made nothing.
 */
export function madeLine(made: { clips: ReadonlyMap<string, string>; renders: readonly { id: string; preset: string; watch: string }[] }, via: AgentVia): string {
  const parts: string[] = [];
  for (const r of made.renders) parts.push(`${r.preset} render ${r.id} (watch: ${r.watch})`);
  if (via !== "app" && made.clips.size) {
    const list = [...made.clips].slice(0, 12).map(([id, name]) => (name && name !== id ? `${id} (“${name}”)` : id));
    parts.push(`new clip${made.clips.size === 1 ? "" : "s"} ${list.join(", ")}${made.clips.size > 12 ? ` and ${made.clips.size - 12} more` : ""}`);
  }
  return parts.length ? `For reference: ${parts.join("; ")}.` : "";
}

function firstSentence(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return "";
  const m = /^(.{10,280}?[.!?])(\s|$)/.exec(t);
  return truncate(m ? m[1] : t, 280);
}

/** keep frame images only in the newest two tool results that have them (context stays small) */
function dropOldImages(messages: MessageParam[]): void {
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user" || !Array.isArray(m.content)) continue;
    let has = false;
    for (const b of m.content) if (b.type === "tool_result" && Array.isArray(b.content) && b.content.some((x) => x.type === "image")) has = true;
    if (!has) continue;
    seen++;
    if (seen <= 2) continue;
    for (const b of m.content) {
      if (b.type !== "tool_result" || !Array.isArray(b.content)) continue;
      b.content = b.content.map((x) => (x.type === "image" ? ({ type: "text", text: "[frame image no longer shown]" } as const) : x));
    }
  }
}

/** the conversation for the run row: no images, long texts cut */
function transcriptOf(messages: MessageParam[]): unknown {
  const cut = (s: string) => (s.length > 6000 ? `${s.slice(0, 6000)}… [${s.length - 6000} more characters]` : s);
  const out = messages.map((m) => ({
    role: m.role,
    content:
      typeof m.content === "string"
        ? cut(m.content)
        : m.content.map((b) => {
            if (b.type === "text") return { type: "text", text: cut(b.text) };
            if (b.type === "tool_use") return { type: "tool_use", id: b.id, name: b.name, input: b.input };
            if (b.type === "tool_result") {
              const c = typeof b.content === "string" ? cut(b.content) : (b.content ?? []).map((x) => (x.type === "text" ? { type: "text", text: cut(x.text) } : { type: x.type, omitted: true }));
              return { type: "tool_result", tool_use_id: b.tool_use_id, is_error: b.is_error ?? false, content: c };
            }
            return { type: b.type };
          }),
  }));
  let json = JSON.stringify(out);
  if (json.length > 600_000) json = JSON.stringify([out[0], { role: "note", content: `${out.length - 31} messages omitted` }, ...out.slice(-30)]);
  return JSON.parse(json);
}

/** for routes: the run, or 404 when the caller can't see its cut */
export async function visibleRun(runId: string, email: string): Promise<{ row: RunRow; role: Role }> {
  const row = await getRun(runId);
  if (!row) throw apiError(404, "No such agent run.", { code: "not_found" });
  const access = await cutAccess(row.cut_id, email);
  if (!access) throw apiError(404, "No such agent run.", { code: "not_found" });
  return { row, role: access.role };
}

export { toAgentRun, getAgentRun };

/** media of a cut (for MCP) */
export async function cutMedia(cutId: string): Promise<{ list: CutMedia[]; known: boolean }> {
  const m = await mediaContext(cutId);
  return { list: m.list, known: m.mediaKnown };
}

/** the cut's name (for prompts and MCP) */
export async function cutName(cutId: string): Promise<string> {
  return (await maybeOne<{ name: string }>("select name from cuts where id = $1", [cutId]))?.name ?? "";
}
