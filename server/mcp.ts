/**
 * `/mcp`: Model Context Protocol (Streamable HTTP) for agents (phi, Claude Code, Claude Desktop,
 * the `ocl` CLI): every capability of the registry (shared/capabilities) as one tool, generated,
 * handled by server/capabilities/dispatch.ts as the signed-in person (SSO Bearer, a personal
 * `ocl_` key, or a dev identity), resolved by the app's own `authMiddleware` (`c.var.caller`).
 *
 * - tools/list: name, title, the registry's description (examples included), a strict input
 *   schema (`additionalProperties: false`), an output schema (the registry's output, which also
 *   admits the error envelope), and annotations (readOnly / destructive / idempotent / openWorld,
 *   without the spec's defaults). Kept small (TOOLS_LIST_BUDGET): the ref/time grammar is stated
 *   once (cut_edit's description) and cut_edit's ops are a generated catalogue (`opCatalogue`).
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
import { MCP_INSTRUCTIONS, REFS_AND_TIMES, REGISTRY_VERSION } from "../shared/capabilities";
import { opCatalogue } from "../shared/capabilities/catalogue";
import { OP_NAMES } from "../shared/capabilities/ops";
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
 * tools/list goes to every MCP host on every connect, so its schemas carry no noise (the server
 * validates every call with the full zod schema anyway; budget: TOOLS_LIST_BUDGET):
 * - string bounds that say nothing to a caller (`minLength: 1`, `maxLength` up to 300) go;
 * - a time / position (`anyOf: [integer, string]`) becomes `type: ["integer", "string"]` (its
 *   description says the grammar; the grammar itself is stated once in cut_edit's description).
 */
export function compactSchema(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(compactSchema);
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  const any = o.anyOf;
  if (Array.isArray(any) && any.length === 2 && any.every((x) => x && typeof x === "object" && Object.keys(x).every((k) => ["type", "minimum", "maximum", "minLength", "maxLength"].includes(k)))) {
    const types = any.map((x) => (x as { type?: unknown }).type);
    if (types.includes("integer") && types.includes("string")) {
      const out: Record<string, unknown> = { type: ["integer", "string"] };
      for (const [k, x] of Object.entries(o)) if (k !== "anyOf") out[k] = compactSchema(x);
      return out;
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(o)) {
    if (k === "minLength" && x === 1) continue;
    if (k === "maxLength" && typeof x === "number" && x <= 300) continue;
    out[k] = compactSchema(x);
  }
  return out;
}

/**
 * tools/list (name, title, description, inputSchema, annotations of every tool) stays under this
 * many bytes of JSON: 96 KB before phase 3, ~55 KB now (cut_edit's op catalogue, the ref/time
 * grammar stated once, short field text). Pinned here on purpose (orchestrator decision 2026-11-18):
 * every example and every field's meaning stays; a new tool or field must fit or trim elsewhere.
 */
export const TOOLS_LIST_BUDGET = 56 * 1024;

/**
 * MCP annotations without the defaults the spec already implies (readOnlyHint false,
 * idempotentHint false; destructive/idempotent mean nothing on a read-only tool). openWorldHint
 * is always said (the spec's default is true; only media_import reaches outside).
 */
export function annotationsOf(def: CapabilityDef): NonNullable<Tool["annotations"]> {
  const a = def.annotations;
  if (a.readOnly) return { readOnlyHint: true, openWorldHint: a.openWorld };
  return { destructiveHint: a.destructive, ...(a.idempotent ? { idempotentHint: true } : {}), openWorldHint: a.openWorld };
}

/** a tool's description: the registry's; cut_edit's also states the ref/time grammar (once for every tool) and the op catalogue */
export function descriptionOf(def: CapabilityDef): string {
  if (def.name !== "cut_edit") return def.description;
  const refs = def.description.includes("Refs and times") ? "" : `\n\n${REFS_AND_TIMES}`;
  return `${def.description}${refs}\n\n${opCatalogue()}`;
}

/** cut_edit's `ops` in tools/list: items are {op, …}; the per-op fields are the catalogue in its description */
function compactOps(input: Record<string, unknown>): Record<string, unknown> {
  const props = input.properties as Record<string, Record<string, unknown>> | undefined;
  const ops = props?.ops;
  if (!ops || typeof ops.items !== "object") return input;
  const items = { type: "object", properties: { op: { type: "string", enum: [...OP_NAMES] } }, required: ["op"] };
  return { ...input, properties: { ...props, ops: { ...ops, description: "the ops, applied in order; each op's fields are listed in this tool's description", items } } };
}

/**
 * The output schema of a tool: the registry's output with its `required` list moved into an
 * `anyOf` next to the error envelope, so both a result and `{error}` validate (the official SDK
 * client validates structuredContent even on isError results).
 */
/**
 * Output schemas in tools/list, same meaning in fewer bytes: `additionalProperties: {}` (= the
 * default, anything else allowed) goes, and `anyOf: [{type: X}, {type: "null"}]` becomes
 * `type: [X, "null"]`. Field descriptions stay (they document the data).
 */
export function compactOutput(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(compactOutput);
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  const any = o.anyOf;
  if (Array.isArray(any) && any.length === 2) {
    const simple = any.every((x) => x && typeof x === "object" && Object.keys(x).length === 1 && typeof (x as { type?: unknown }).type === "string");
    const types = any.map((x) => (x as { type?: string }).type);
    if (simple && types.includes("null")) {
      const out: Record<string, unknown> = { type: types };
      for (const [k, x] of Object.entries(o)) if (k !== "anyOf") out[k] = compactOutput(x);
      return out;
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(o)) {
    if (k === "additionalProperties" && x && typeof x === "object" && !Array.isArray(x) && !Object.keys(x).length) continue;
    out[k] = compactOutput(x);
  }
  return out;
}

export function outputSchemaOf(def: CapabilityDef): Tool["outputSchema"] {
  const out = compactOutput(jsonSchema(def.output, "output")) as Record<string, unknown>;
  const required = Array.isArray(out.required) ? (out.required as string[]) : [];
  const properties = { ...((out.properties as Record<string, object>) ?? {}), error: ERROR_BODY_SCHEMA };
  delete out.required;
  return { ...out, type: "object", properties, anyOf: [{ required }, { required: ["error"] }] } as Tool["outputSchema"];
}

export function toolOf(def: CapabilityDef): Tool {
  let input = compactSchema(jsonSchema(def.input, "input")) as Record<string, unknown>;
  if (def.name === "cut_edit") input = compactOps(input);
  return {
    name: def.name,
    title: def.title,
    description: descriptionOf(def),
    inputSchema: { ...input, type: "object" } as Tool["inputSchema"],
    outputSchema: outputSchemaOf(def),
    annotations: annotationsOf(def),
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
