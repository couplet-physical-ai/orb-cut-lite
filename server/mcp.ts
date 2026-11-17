/**
 * `/mcp`: Model Context Protocol (Streamable HTTP) so phi / Claude Code read and edit cuts as the
 * signed-in person (SSO Bearer or a personal `ocl_` key; `c.var.caller` is already resolved).
 * The agent-mcp wave implements it with @modelcontextprotocol/sdk inside `registerMcp`.
 *
 * Foundation: 401 without a caller, else 501.
 */
import type { Context, Hono } from "hono";
import { notImplemented } from "../shared/protocol/common";
import { requireCaller, type AppEnv } from "./auth";

export const MCP_PATH = "/mcp";

export function registerMcp(app: Hono<AppEnv>): void {
  const handler = (c: Context<AppEnv>) => {
    requireCaller(c);
    return c.json(notImplemented("The MCP endpoint"), 501);
  };
  app.all(MCP_PATH, handler);
  app.all(`${MCP_PATH}/*`, handler);
}
