/** The cut's own agent: ask, follow, cancel, revert. */
import { z } from "zod";
import { AGENT_LIMITS } from "../protocol/agent";
import { CHANGE, capability, cursor, cut, dryRun, idempotencyKey, limit, READ, REMOVE, waitSeconds } from "./define";
import { ChatOut, PageOut, RunOut } from "./outputs";
import { RunRef } from "./refs";

const RunWithReply = z.looseObject({ run: RunOut, reply: z.string().nullable().describe("the agent's reply so far (its chat message)"), steps: z.array(ChatOut).optional().describe("its tool steps, with include_steps") });

export const agent_ask = capability({
  name: "agent_ask",
  group: "agent",
  title: "Ask the cut's agent",
  summary: "Ask the cut's own agent (Orb Agent) to do something or answer a question, in the cut's shared chat",
  description: [
    `Hand a task to the cut's in-app agent ("tighten the intro to 8 s and add a lower third for Ada") or ask it something. The request and its reply appear in the cut's shared chat; it looks at frames and edits the live timeline with YOUR role (a viewer's request only gets answers), visibly, and its edits can be reverted (agent_run_revert). One run per cut at a time (others queue); at most 3 queued or running per person. \`wait_seconds\` waits for the reply; else follow it with agent_run_get. For precise edits you already know, cut_edit is faster.`,
    "",
    'Example: `{"cut": "Launch teaser", "prompt": "Add a 0.5 s crossfade between every pair of clips on V1", "wait_seconds": 120}`.',
  ].join("\n"),
  input: z.strictObject({
    cut,
    prompt: z.string().trim().min(1).max(AGENT_LIMITS.maxPromptChars).describe("what you want, in plain words"),
    model: z.enum(["sonnet", "opus"]).optional().describe("sonnet (default, fast) or opus (stronger, slower)"),
    wait_seconds: waitSeconds(120, "the run to finish"),
    idempotency_key: idempotencyKey,
  }),
  output: RunWithReply,
  annotations: CHANGE,
  role: "viewer",
  errors: ["too_many_runs", "unavailable"],
  legacyNames: ["cut_ask_agent"],
  rest: ["POST /api/cuts/:id/agent/runs"],
  cli: {
    path: ["ask"],
    aliases: [["agent", "ask"]],
    positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "prompt", label: "PROMPT|-" }],
    stdin: "prompt",
    files: ["prompt"],
    local: { opus: { type: "boolean", help: "same as --model opus" }, wait: { type: "boolean", short: "w", help: "stream the reply and its steps until the run ends (Ctrl-C cancels the run)" } },
  },
  examples: [
    { title: "Ask and wait", mcp: { cut: "Launch teaser", prompt: "Add a 0.5 s crossfade between every pair of clips on V1", wait_seconds: 120 }, cli: 'ocl ask "Add a 0.5 s crossfade between every pair of clips on V1" --wait' },
    { title: "A question, with Opus", mcp: { cut: "Launch teaser", prompt: "Which shots are shorter than a second?", model: "opus" }, cli: 'ocl ask "Which shots are shorter than a second?" --opus --wait' },
  ],
  today: { mcp: "cut_ask_agent", cli: "ocl ask" },
});

export const agent_run_list = capability({
  name: "agent_run_list",
  group: "agent",
  title: "List agent runs",
  summary: "List the agent's runs on a cut, newest first (status, who asked, edits, whether revertable)",
  description: "The cut's agent runs (the Agent panel's history), newest first, last 50: prompt, who asked, model, status, summary, edits made, whether it can be reverted. Read-only.\n\nExample: `{\"cut\": \"Launch teaser\", \"status\": \"running\"}`.",
  input: z.strictObject({ cut, status: z.enum(["queued", "running", "done", "failed", "cancelled"]).optional().describe("only this status"), mine: z.boolean().optional().describe("only runs you asked for"), limit: limit(50, 20), cursor }),
  output: z.looseObject({ runs: z.array(RunOut), ...PageOut }),
  annotations: READ,
  role: "viewer",
  errors: [],
  rest: ["GET /api/cuts/:id/agent/runs"],
  cli: { path: ["agent", "ls"], aliases: [["runs"], ["agent", "list"]], positionals: [{ field: "cut", label: "CUT", optional: true }] },
  examples: [{ title: "What is the agent doing", mcp: { cut: "Launch teaser", status: "running" }, cli: "ocl agent ls --status running" }],
});

export const agent_run_get = capability({
  name: "agent_run_get",
  group: "agent",
  title: "Follow an agent run",
  summary: "Get one agent run: status, its reply so far, its steps; optionally wait for it to finish",
  description: "One run: status, queue position, summary, error, edits, its reply text (streamed so far) and, with include_steps, its tool steps. `wait_seconds` waits until it is done. Read-only.\n\nExample: `{\"run\": \"b71d…\", \"wait_seconds\": 60, \"include_steps\": true}`.",
  input: z.strictObject({ run: RunRef, wait_seconds: waitSeconds(120, "it to finish"), include_steps: z.boolean().optional().describe("include its tool steps (default false)") }),
  output: RunWithReply,
  annotations: READ,
  role: "viewer",
  errors: [],
  cli: { path: ["agent", "show"], aliases: [["agent", "get"]], positionals: [{ field: "run", label: "RUN" }], local: { wait: { type: "boolean", short: "w", help: "follow it until it ends" } } },
  examples: [{ title: "Wait for a run", mcp: { run: "b71d03c2", wait_seconds: 60 }, cli: "ocl agent show b71d03c2 --wait" }],
});

export const agent_run_cancel = capability({
  name: "agent_run_cancel",
  group: "agent",
  title: "Stop an agent run",
  summary: "Stop a queued or running agent run (yours, or any as an editor); its edits so far stay",
  description: "Cancel a run: a queued one never starts; a running one stops after its current step (what it changed so far stays; revert it with agent_run_revert). The asker or an editor.\n\nExample: `{\"run\": \"b71d…\"}`.",
  input: z.strictObject({ run: RunRef }),
  output: z.looseObject({ run: RunOut }),
  annotations: REMOVE,
  role: "viewer",
  errors: [],
  rest: ["POST /api/agent/runs/:rid/cancel"],
  cli: { path: ["agent", "cancel"], aliases: [["agent", "stop"]], positionals: [{ field: "run", label: "RUN" }] },
  examples: [{ title: "Stop it", mcp: { run: "b71d03c2" }, cli: "ocl agent cancel b71d03c2" }],
});

export const agent_run_revert = capability({
  name: "agent_run_revert",
  group: "agent",
  title: "Revert an agent run",
  summary: "Undo everything an agent run changed, except what people changed since",
  description: "Revert a finished run's edits (editor role) as one change \"reverted the agent's edit\": each field the run wrote goes back unless someone changed it since (their edit stays); clips it only shifted are shifted back. `run_active` while it runs, `no_edits`, `already_reverted`. `dry_run` says what would change.\n\nExample: `{\"run\": \"b71d…\"}`.",
  input: z.strictObject({ run: RunRef, dry_run: dryRun, idempotency_key: idempotencyKey }),
  output: z.looseObject({ run: RunOut, written: z.boolean().describe("false for a dry run, or when nothing changed"), dry_run: z.boolean().describe("true: a dry run, nothing was written"), change: z.string().describe("what the revert changes, in words") }),
  annotations: CHANGE,
  role: "editor",
  errors: ["run_active", "no_edits", "already_reverted"],
  rest: ["POST /api/agent/runs/:rid/revert"],
  cli: { path: ["agent", "revert"], positionals: [{ field: "run", label: "RUN" }], flags: { dry_run: { short: "n" } }, confirm: true },
  examples: [{ title: "Revert a run", mcp: { run: "b71d03c2" }, cli: "ocl agent revert b71d03c2 --yes" }],
});
