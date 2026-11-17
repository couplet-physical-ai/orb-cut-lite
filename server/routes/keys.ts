/**
 * Personal API keys `ocl_…` (contract: shared/protocol/keys.ts): create (secret shown once,
 * sha256 stored), list, revoke. The agent-mcp wave implements them here (plus migrations/0004_*)
 * and installs the Bearer resolver with `setApiKeyResolver()` (server/auth.ts) inside
 * `registerKeyRoutes`, so keys work everywhere (/api, /collab, /mcp) once this module is mounted.
 *
 * Foundation: every endpoint is a 501 stub.
 */
import type { Hono } from "hono";
import type { Endpoint } from "../../shared/protocol";
import type { AppEnv } from "../auth";
import { registerStubs } from "./stubs";

/** endpoints of this module that are still 501 (agent-mcp wave: implement and remove) */
export const KEY_STUBS: readonly Endpoint[] = ["GET /api/keys", "POST /api/keys", "DELETE /api/keys/:id"];

export function registerKeyRoutes(app: Hono<AppEnv>): void {
  registerStubs(app, KEY_STUBS);
}
