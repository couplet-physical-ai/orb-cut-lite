/**
 * The cut's agent (contract: shared/protocol/agent.ts). Runs edit the live timeline through the
 * shared model (server/agent/ops.ts) with the asker's role, chat in the Y.Doc `chat` array, and
 * appear as an awareness participant with `user.kind = "agent"` (server/agent/runner.ts).
 *
 *   POST /api/cuts/:id/agent/runs     viewer+: ask (a viewer's run has read-only tools) -> 201 AgentRun
 *   GET  /api/cuts/:id/agent/runs     viewer+: newest first, last 50, queue positions
 *   POST /api/agent/runs/:rid/cancel  the asker or an editor -> AgentRun
 *   POST /api/agent/runs/:rid/revert  editor -> AgentRun (409 while running / no edits / already reverted)
 */
import type { Hono } from "hono";
import { z } from "zod";
import { agentModelFrom, DEFAULT_AGENT_MODEL, AGENT_LIMITS } from "../../shared/protocol/agent";
import { requireCutRole } from "../access";
import { cancelRun, recoverAgentRuns, revertRun, startRun, visibleRun } from "../agent/runner";
import { listRuns } from "../agent/runs";
import { requireCaller, type AppEnv } from "../auth";
import { dbConfigured } from "../db";
import { apiError, readJson, uuidParam } from "../http";

/** endpoints of this module that are still 501 (none) */
export const AGENT_STUBS = [] as const;

const CreateRun = z.object({
  prompt: z.string().trim().min(1, "say what you'd like the agent to do").max(AGENT_LIMITS.maxPromptChars),
  model: z.string().optional(),
});

let recovered = false;

export function registerAgentRoutes(app: Hono<AppEnv>): void {
  // once per process: fail runs a dead process left `running`, start queued ones (not under
  // vitest, where parallel test files share one database)
  if (!recovered && dbConfigured() && !process.env.VITEST) {
    recovered = true;
    setTimeout(() => void recoverAgentRuns().catch((err) => console.warn("[agent] recovery failed:", (err as Error).message)), 2000).unref?.();
  }

  app.post("/api/cuts/:id/agent/runs", async (c) => {
    const caller = requireCaller(c);
    const cutId = uuidParam(c, "id", "cut");
    const { role } = await requireCutRole(cutId, caller.email, "viewer");
    const body = await readJson(c, CreateRun);
    const model = body.model === undefined ? DEFAULT_AGENT_MODEL : agentModelFrom(body.model);
    if (!model) throw apiError(400, "model: one of sonnet, opus (or claude-sonnet-5-5, claude-opus-5-5).", { code: "bad_request" });
    const run = await startRun({ cutId, caller, role, prompt: body.prompt, model, via: "app" });
    return c.json(run, 201);
  });

  app.get("/api/cuts/:id/agent/runs", async (c) => {
    const caller = requireCaller(c);
    const cutId = uuidParam(c, "id", "cut");
    await requireCutRole(cutId, caller.email, "viewer");
    return c.json(await listRuns(cutId));
  });

  app.post("/api/agent/runs/:rid/cancel", async (c) => {
    const caller = requireCaller(c);
    const rid = uuidParam(c, "rid", "agent run");
    return c.json(await cancelRun(rid, caller));
  });

  app.post("/api/agent/runs/:rid/revert", async (c) => {
    const caller = requireCaller(c);
    const rid = uuidParam(c, "rid", "agent run");
    await visibleRun(rid, caller.email);
    // the REST answer stays the run (+ kept/change); the docs are for the capability layer
    const { before: _before, after: _after, ...run } = await revertRun(rid, caller);
    return c.json(run);
  });
}
