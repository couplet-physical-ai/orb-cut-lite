/** agent_ask, agent_run_list, agent_run_get, agent_run_cancel, agent_run_revert */
import * as agent from "../../../shared/capabilities/agent";
import { agentModelFrom, DEFAULT_AGENT_MODEL, type AgentRun } from "../../../shared/protocol/agent";
import * as yd from "../../../shared/ydoc";
import { normalizeDoc } from "../../../shared/model/doc";
import { mediaContext } from "../../agent/edit";
import { endOnce } from "../../agent/format";
import { cancelRun, getAgentRun, revertRun, startRun, waitForRun } from "../../agent/runner";
import { listRuns } from "../../agent/runs";
import { readCutYDoc } from "../../collab";
import { handler, needCut } from "../define";
import { changeLinesText, changesOut, chatOut, runOut } from "../out";
import { pageOf } from "../paging";

const FINISHED = new Set(["done", "failed", "cancelled"]);

/** the run's reply (its agent chat message) and, optionally, its tool steps */
async function replyOf(run: AgentRun, steps: boolean): Promise<{ reply: string | null; steps?: ReturnType<typeof chatOut>[] }> {
  const y = await readCutYDoc(run.cut_id);
  try {
    const chat = yd.readChat(y);
    const reply = run.chat_id ? (chat.find((m) => m.id === run.chat_id)?.text ?? null) : null;
    return { reply, ...(steps ? { steps: chat.filter((m) => m.run_id === run.id && m.role === "tool").map(chatOut) } : {}) };
  } finally {
    y.destroy();
  }
}

function runLine(run: AgentRun): string {
  const head = `Agent run ${run.id}: ${run.status}${run.queue_position ? ` (${run.queue_position} ahead)` : ""}`;
  if (run.status === "done") return endOnce(`${head}${run.summary ? `: ${run.summary.replace(/[.!?]+$/, "")}` : ""}${run.edits ? ` (${run.edits} edit${run.edits === 1 ? "" : "s"})` : ""}`);
  if (run.status === "failed") return endOnce(`${head}: ${(run.error ?? "unknown error").replace(/[.!?]+$/, "")}`);
  if (run.status === "cancelled") return `${head}.`;
  return `${head}; its reply appears in the cut's chat (agent_run_get with wait_seconds follows it).`;
}

export const AGENT_HANDLERS = [
  handler(agent.agent_ask, async (input, ctx, r) => {
    const cut = needCut(r);
    let run = await startRun({ cutId: cut.id, caller: ctx.who, role: cut.role, prompt: input.prompt, model: agentModelFrom(input.model) ?? DEFAULT_AGENT_MODEL, via: ctx.via });
    if (input.wait_seconds) run = (await waitForRun(run.id, input.wait_seconds * 1000)) ?? run;
    const extra = await replyOf(run, false);
    return { data: { run: runOut(run), reply: extra.reply }, message: runLine(run), ...(extra.reply ? { text: extra.reply } : {}) };
  }),

  handler(agent.agent_run_list, async (input, ctx, r) => {
    const cut = needCut(r);
    const all = (await listRuns(cut.id)).filter((x) => (!input.status || x.status === input.status) && (!input.mine || x.by.email.toLowerCase() === ctx.caller.email.toLowerCase()));
    const page = pageOf(all, input.cursor, input.limit ?? 20);
    const rows = page.items.map(runOut);
    const text = rows.map((x) => `${x.id}  ${x.status}  ${x.by.name}: “${x.prompt.slice(0, 80)}”${x.summary ? ` -> ${x.summary}` : ""}`).join("\n");
    return { data: { runs: rows, next_cursor: page.next }, message: all.length ? `${all.length} agent run${all.length === 1 ? "" : "s"} on “${cut.name}”.` : `No agent runs on “${cut.name}”${input.status || input.mine ? " like that" : ""}.`, ...(text ? { text } : {}) };
  }),

  handler(agent.agent_run_get, async (input, _ctx, r) => {
    const id = r.runId!;
    let run = (await getAgentRun(id))!;
    if (input.wait_seconds && !FINISHED.has(run.status)) run = (await waitForRun(id, input.wait_seconds * 1000)) ?? run;
    const extra = await replyOf(run, !!input.include_steps);
    return { data: { run: runOut(run), reply: extra.reply, ...(extra.steps ? { steps: extra.steps } : {}) }, message: runLine(run), ...(extra.reply ? { text: extra.reply } : {}) };
  }),

  handler(agent.agent_run_cancel, async (_input, ctx, r) => {
    const run = await cancelRun(r.runId!, ctx.who);
    return { data: { run: runOut(run) }, message: run.status === "cancelled" ? `Stopped agent run ${run.id}.` : `Agent run ${run.id} had already finished (${run.status}).` };
  }),

  handler(agent.agent_run_revert, async (input, ctx, r) => {
    const dry = !!input.dry_run;
    // revertRun answers the live doc it reverted on and the doc after it (dry run: what it would write)
    const run = await revertRun(r.runId!, ctx.who, { dryRun: dry });
    const before = run.before ? normalizeDoc(run.before) : null;
    const after = run.after ? normalizeDoc(run.after) : before;
    const m = await mediaContext(run.cut_id);
    const rep = before && after ? changesOut(before, after, m.media) : { changes: [], lines: [], change: "" };
    const change = rep.change || run.change || (dry ? "" : "reverted");
    const kept = run.kept ? ` (${run.kept} change${run.kept === 1 ? "" : "s"} left alone: someone changed ${run.kept === 1 ? "it" : "them"} since${run.kept_fields?.length ? `: ${run.kept_fields.slice(0, 6).join(", ")}${run.kept_fields.length > 6 ? ` and ${run.kept_fields.length - 6} more` : ""}` : ""})` : "";
    const block = changeLinesText(rep.lines, dry ? "Changes it would make:" : "Changes:");
    return {
      data: { run: runOut(run), written: !dry, dry_run: dry, change, changes: rep.changes, kept: run.kept_fields ?? [] },
      message: dry ? `Dry run: reverting run ${run.id} would change: ${change || "nothing"}${kept}.` : `Reverted agent run ${run.id}: ${change}${kept}.`,
      ...(block ? { text: block } : {}),
    };
  }),
];
