/**
 * `/mcp`: Model Context Protocol (Streamable HTTP) for agents (phi, Claude Code, Claude Desktop,
 * the `ocl` CLI): every capability of the registry (shared/capabilities) as one tool, generated,
 * handled by server/capabilities/dispatch.ts as the signed-in person (SSO Bearer, a personal
 * `ocl_` key, or a dev identity), resolved by the app's own `authMiddleware` (`c.var.caller`).
 *
 * - tools/list: name, title, the registry's description (examples included), a strict input
 *   schema (`additionalProperties: false`), an output schema (the registry's output, which also
 *   admits the error envelope), and annotations (readOnly / destructive / idempotent / openWorld).
 * - tools/call: the result's one-line message (+ longer text) and images as content, the data as
 *   `structuredContent`; a failure is `isError: true` with "message\nHint: hint" as text and
 *   `{error: {code, message, hint?, status, details?, retry_after?}}` as structuredContent. Old v0.1
 *   names (cut_media, cut_render, cut_render_status, cut_ask_agent) and arguments (cut_id, frame,
 *   render_id) still work (rewritten, not listed).
 * - `x-ocl-client: ocl/<version>` marks a CLI call (`via: cli`: activity says "(via CLI)"); every
 *   answer carries `x-ocl-registry-version` (the CLI warns when the server's tools are newer).
 *
 * Stateless: one low-level `Server` + transport per POST (JSON responses, no session id); GET and
 * DELETE answer 405. Served at exactly `/mcp` before the SPA fallback. When the platform stamps
 * EXOWATT_APP_HOSTNAMES, requests for any other Host are refused (DNS-rebinding guard).
 */
import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { MCP_INSTRUCTIONS, REGISTRY_VERSION } from "../shared/capabilities";
import type { CapabilityDef, CapabilityErrorBody, CapabilityResult } from "../shared/capabilities/types";
import { cleanJsonSchema } from "./agent/ops";
import { requireCaller, type AppEnv } from "./auth";
import { callCapability, implementedCapabilities, type CallOutcome } from "./capabilities/dispatch";
import { makeContext } from "./capabilities/context";
import { config } from "./config";

export const MCP_PATH = "/mcp";
/** on every /mcp answer: the server's capability registry version (shared/capabilities REGISTRY_VERSION) */
export const REGISTRY_VERSION_HEADER = "x-ocl-registry-version";

// ---------------------------------------------------------------- tools/list

/** the error envelope every tool may answer (structuredContent of an isError result) */
const ERROR_BODY_SCHEMA = {
  type: "object",
  properties: {
    code: { type: "string" },
    message: { type: "string" },
    hint: { type: "string" },
    status: { type: "integer" },
    details: { type: "object", additionalProperties: {} },
    retry_after: { type: "number" },
  },
  required: ["code", "message", "status"],
  additionalProperties: {},
};

function jsonSchema(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  return cleanJsonSchema(z.toJSONSchema(schema, { io, unrepresentable: "any" })) as Record<string, unknown>;
}

/**
 * The output schema of a tool: the registry's output with its `required` list moved into an
 * `anyOf` next to the error envelope, so both a result and `{error}` validate (the official SDK
 * client validates structuredContent even on isError results).
 */
export function outputSchemaOf(def: CapabilityDef): Tool["outputSchema"] {
  const out = jsonSchema(def.output, "output");
  const required = Array.isArray(out.required) ? (out.required as string[]) : [];
  const properties = { ...((out.properties as Record<string, object>) ?? {}), error: ERROR_BODY_SCHEMA };
  delete out.required;
  return { ...out, type: "object", properties, anyOf: [{ required }, { required: ["error"] }] } as Tool["outputSchema"];
}

export function toolOf(def: CapabilityDef): Tool {
  const input = jsonSchema(def.input, "input");
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    inputSchema: { ...input, type: "object" } as Tool["inputSchema"],
    outputSchema: outputSchemaOf(def),
    annotations: { title: def.title, readOnlyHint: def.annotations.readOnly, destructiveHint: def.annotations.destructive, idempotentHint: def.annotations.idempotent, openWorldHint: def.annotations.openWorld },
  };
}

let toolsCache: Tool[] | null = null;
/** every implemented capability as an MCP tool (registry order) */
export function mcpTools(): Tool[] {
  toolsCache ??= implementedCapabilities().map(toolOf);
  return toolsCache;
}

// ---------------------------------------------------------------- tools/call

export function errorResult(e: CapabilityErrorBody): CallToolResult {
  return { content: [{ type: "text", text: `${e.message}${e.hint ? `\nHint: ${e.hint}` : ""}` }], structuredContent: { error: e as unknown as Record<string, unknown> }, isError: true };
}

export function successResult(r: CapabilityResult<unknown>): CallToolResult {
  const text = r.text ? `${r.message}\n\n${r.text}` : r.message;
  return {
    content: [{ type: "text", text }, ...(r.images ?? []).map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType }))],
    structuredContent: (r.data ?? {}) as Record<string, unknown>,
  };
}

export function toCallToolResult(o: CallOutcome): CallToolResult {
  return o.ok ? successResult(o.result) : errorResult(o.error);
}

/** the absolute origin links are built on: APP_BASE_URL, else the forwarded / request origin */
export function requestOrigin(c: Context<AppEnv>): string {
  if (config.baseUrl) return config.baseUrl.replace(/\/+$/, "");
  const url = new URL(c.req.url);
  const host = c.req.header("x-forwarded-host")?.split(",")[0]?.trim();
  const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  if (host && /^[a-z0-9.:[\]-]+$/i.test(host)) return `${proto === "http" ? "http" : proto === "https" ? "https" : url.protocol.replace(":", "")}://${host}`;
  return url.origin;
}

/** `cli` when the request comes from `ocl` (x-ocl-client: ocl/<version>), else `mcp` */
export function viaOf(c: Context<AppEnv>): "mcp" | "cli" {
  return /^ocl\//i.test(c.req.header("x-ocl-client") ?? "") ? "cli" : "mcp";
}

function buildServer(c: Context<AppEnv>, app: Hono<AppEnv>): Server {
  const caller = requireCaller(c);
  const server = new Server({ name: "orb-cut-lite", title: "Orb Cut Lite", version: config.version }, { capabilities: { tools: { listChanged: false } }, instructions: MCP_INSTRUCTIONS });
  const origin = requestOrigin(c);
  const via = viaOf(c);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: mcpTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const ctx = makeContext({ app, caller, via, origin, requestId: randomUUID(), signal: extra.signal });
    return toCallToolResult(await callCapability(req.params.name, req.params.arguments ?? {}, ctx));
  });
  return server;
}

// ---------------------------------------------------------------- mount

function hostAllowed(host: string | undefined): boolean {
  const list = (process.env.EXOWATT_APP_HOSTNAMES ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) return true;
  const h = (host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return list.includes(h) || h === "localhost" || h === "127.0.0.1" || h === "::1";
}

export function registerMcp(app: Hono<AppEnv>): void {
  const handler = async (c: Context<AppEnv>) => {
    requireCaller(c);
    if (!hostAllowed(c.req.header("host"))) return c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Invalid Host header" }, id: null }, 403);
    if (c.req.method !== "POST") {
      c.header("allow", "POST");
      return c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this MCP server is stateless; POST JSON-RPC to /mcp." }, id: null }, 405);
    }
    const server = buildServer(c, app);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      const res = await transport.handleRequest(c.req.raw);
      // the CLI warns about a newer server from any answer (no whoami round trip)
      const headers = new Headers(res.headers);
      headers.set(REGISTRY_VERSION_HEADER, String(REGISTRY_VERSION));
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    } finally {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    }
  };
  app.all(MCP_PATH, handler);
  app.all(`${MCP_PATH}/`, handler);
}
