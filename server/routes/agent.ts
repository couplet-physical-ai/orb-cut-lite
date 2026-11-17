/**
 * The cut's agent (contract: shared/protocol/agent.ts): runs that read frames and edit the live
 * timeline through `withCutDoc()` / `writeCutDoc()` (server/collab.ts) with the asker's role,
 * chat in the Y.Doc `chat` array (`appendChat()` / `updateChat()`), presence as an awareness
 * participant with `user.kind = "agent"`.
 *
 * Foundation: every endpoint is a 501 stub. The agent-mcp wave implements them here (plus
 * server/agent/**, migrations/0004_*), registering real handlers in `registerAgentRoutes` and
 * removing them from AGENT_STUBS.
 */
import type { Hono } from "hono";
import type { Endpoint } from "../../shared/protocol";
import type { AppEnv } from "../auth";
import { registerStubs } from "./stubs";

/** endpoints of this module that are still 501 (agent-mcp wave: implement and remove) */
export const AGENT_STUBS: readonly Endpoint[] = ["POST /api/cuts/:id/agent/runs", "GET /api/cuts/:id/agent/runs", "POST /api/agent/runs/:rid/cancel", "POST /api/agent/runs/:rid/revert"];

export function registerAgentRoutes(app: Hono<AppEnv>): void {
  registerStubs(app, AGENT_STUBS);
}
