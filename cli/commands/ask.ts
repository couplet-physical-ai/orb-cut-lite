/** ask: give the cut's in-app agent a task; --wait streams its reply from the live chat. */
import type { AgentModel, AgentRun } from "../../shared/protocol/agent";
import type { Cut } from "../../shared/protocol/cuts";
import { readChat } from "../../shared/ydoc";
import { bool, str, type Command } from "../command";
import { cutUrl, readAll, resolveCut, type Ctx } from "../context";
import { UsageError } from "../http";
import { ChatFollower, openLiveDoc } from "../live";

const DONE = new Set(["done", "failed", "cancelled"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const ask: Command = {
  name: "ask",
  summary: "Ask the cut's agent to do something (it edits the live timeline)",
  usage: 'ocl ask CUT "PROMPT"|- [--opus] [--wait] [--json]',
  details: [
    "The prompt and the reply land in the cut's shared Agent chat; everyone in the cut watches the agent",
    "edit. Without --wait the run is queued and the command returns. --wait streams the reply and the",
    "agent's tool calls until the run ends (Ctrl-C cancels the run). Viewers get answers, not edits.",
    "Example: ocl ask \"Launch teaser\" \"tighten the intro to 8 s and put a title on it\" --wait",
  ].join("\n"),
  json: true,
  options: {
    opus: { type: "boolean", help: "use Claude Opus (stronger, slower) instead of Sonnet" },
    model: { type: "string", arg: "<model>", help: "sonnet (default) or opus" },
    wait: { type: "boolean", short: "w", help: "stream the reply until the run ends" },
  },
  async run(ctx, args) {
    const [cutRef, ...rest] = args.pos;
    let prompt = rest.join(" ").trim();
    if (prompt === "-") prompt = (await readAll(ctx.io.stdin)).trim();
    if (!prompt) throw new UsageError('ocl ask CUT "what you want"');
    const modelFlag = str(args, "model");
    if (modelFlag && modelFlag !== "sonnet" && modelFlag !== "opus") throw new UsageError("--model is sonnet or opus");
    const model: AgentModel = bool(args, "opus") ? "opus" : ((modelFlag as AgentModel | undefined) ?? "sonnet");
    const { id } = await resolveCut(ctx, cutRef);
    const run = await ctx.api.post<AgentRun>(`/api/cuts/${id}/agent/runs`, { prompt, model });
    if (!bool(args, "wait")) {
      if (ctx.flags.json) return ctx.out.json(run);
      const q = run.status === "queued" && run.queue_position ? ` (${run.queue_position} ahead)` : "";
      ctx.out.line(`Asked the agent: run ${run.id} is ${run.status}${q}${run.can_edit === false ? "; you are a viewer, so it answers without editing" : ""}.`);
      ctx.out.info(ctx.out.ec.dim(`Watch it in the cut: ${cutUrl(ctx, id)}  (or: ocl ask … --wait)`));
      return;
    }
    return follow(ctx, id, run);
  },
};

async function follow(ctx: Ctx, cutId: string, first: AgentRun): Promise<number> {
  const out = ctx.out;
  const quiet = ctx.flags.json;
  const write = (s: string) => {
    if (!quiet) ctx.io.stdout.write(s);
  };
  const follower = new ChatFollower(first.id, write, (s) => out.c.dim(s));
  let interrupted = false;
  const onSigint = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
  };
  process.on("SIGINT", onSigint);

  const cut = await ctx.api.get<Cut>(`/api/cuts/${cutId}`);
  const live = openLiveDoc(ctx.url, cut.collab, ctx.api.headers());
  let liveOk = true;
  const onUpdate = () => follower.update(readChat(live.ydoc));
  live.ydoc.on("update", onUpdate);
  live.ready.then(onUpdate).catch((err: Error) => {
    liveOk = false;
    if (!quiet) out.warn(`can't follow the live chat (${err.message}); waiting for the run to finish instead.`);
  });

  let run = first;
  let lastQueue = "";
  let replyText: string | null = null;
  try {
    for (;;) {
      if (interrupted) {
        follower.finish();
        await ctx.api.post<AgentRun>(`/api/agent/runs/${run.id}/cancel`).catch(() => null);
        out.info("Cancelled the run.");
        return 130;
      }
      if (DONE.has(run.status)) break;
      if (run.status === "queued" && !quiet) {
        const q = `Queued${run.queue_position ? ` (${run.queue_position} ahead)` : ""}…`;
        if (q !== lastQueue) out.info(out.ec.dim(q));
        lastQueue = q;
      }
      await sleep(1200);
      const runs = await ctx.api.get<AgentRun[]>(`/api/cuts/${cutId}/agent/runs`);
      run = runs.find((r) => r.id === run.id) ?? run;
    }
    // the last chat writes may trail the run row by a moment
    if (liveOk) {
      await sleep(600);
      onUpdate();
      replyText = follower.reply(readChat(live.ydoc))?.text ?? null;
    }
    follower.finish();
  } finally {
    process.off("SIGINT", onSigint);
    live.ydoc.off("update", onUpdate);
    live.close();
  }

  if (quiet) {
    ctx.out.json({ ...run, reply: replyText });
  } else {
    const tail = run.status === "done" ? out.c.green("done") : run.status === "failed" ? out.c.red("failed") : run.status;
    const parts = [`Run ${tail}`, run.edits ? `${run.edits} edit${run.edits === 1 ? "" : "s"}` : "no edits"];
    if (run.summary && !follower.hasReply) parts.push(run.summary);
    out.info(`${parts.join(" · ")}${run.error ? ` · ${run.error}` : ""}${run.edits ? out.ec.dim(" (revert it from the Agent panel)") : ""}`);
  }
  return run.status === "done" ? 0 : 1;
}
