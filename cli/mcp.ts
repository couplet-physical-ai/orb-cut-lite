/**
 * The CLI's client for the app's MCP endpoint (`/mcp`, stateless Streamable HTTP; JSON or SSE
 * answers): one `tools/call` (or `tools/list`) per POST. Every capability command goes through
 * here, so the server validates, resolves refs, checks roles and records `via: cli` in one place.
 *
 * A tool failure is `isError: true` with `{error: {code, message, hint, …}}` as structured content
 * (shared/capabilities/errors.ts); it becomes a CliError with that body (exit code from the code).
 * Servers older than the registry answer failures as text only: those become `internal` errors
 * with the text, unless it says what kind it is.
 */
import { randomUUID } from "node:crypto";
import { CliError, type Api } from "./http";

export interface ContentItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ToolResult {
  content: ContentItem[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface ToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

interface RpcAnswer {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** the answer of a JSON or an SSE (`text/event-stream`) response */
export function parseRpcAnswer(text: string, contentType: string): RpcAnswer {
  if (contentType.includes("text/event-stream")) {
    let last: RpcAnswer | null = null;
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      try {
        const msg = JSON.parse(data) as RpcAnswer;
        if (msg.result || msg.error) last = msg;
      } catch {}
    }
    if (!last) throw new CliError("The MCP server sent no result.", { code: "internal" });
    return last;
  }
  try {
    return JSON.parse(text) as RpcAnswer;
  } catch {
    if (/^\s*</.test(text)) throw new CliError("The server answered /mcp with a web page, not MCP (is the URL right?).", { code: "unavailable", hint: "Check the server URL (--url / OCL_URL)." });
    throw new CliError("The MCP server sent invalid JSON.", { code: "internal" });
  }
}

/** the text parts of a tool result, joined */
export function resultText(r: ToolResult): string {
  return r.content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

/** the first line (the `message`) of a tool result's text */
export function resultMessage(r: ToolResult): string {
  const t = resultText(r).trim();
  return t.split(/\n\s*\n/)[0]?.trim() ?? "";
}

/** the error of a failed tool result */
export function toolError(name: string, r: ToolResult): CliError {
  const sc = r.structuredContent as { error?: Record<string, unknown> } | undefined;
  if (sc?.error && typeof sc.error === "object") {
    const e = CliError.fromBody(sc.error as never);
    e.fromServer = true;
    e.scope ??= { capability: name };
    return e;
  }
  const text = resultText(r).trim();
  const [message, ...rest] = text.split(/\nHint: /);
  const hint = rest.join("\nHint: ").trim();
  const lower = message.toLowerCase();
  const code = /^no (cut|clip|media|render|run|track|scene|chapter|marker)\b|not found|that you can open/.test(lower)
    ? "not_found"
    : /only editors|you are a viewer|your role/.test(lower)
      ? "forbidden"
      : /nothing was written|invalid/.test(lower)
        ? "invalid_edit"
        : "internal";
  const e = new CliError(message || `${name} failed.`, { code, ...(hint ? { hint } : {}) });
  e.fromServer = true;
  e.scope = { capability: name };
  return e;
}

let rpcSeq = 0;

export class McpClient {
  constructor(private readonly api: Api) {}

  private async rpc(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const res = await this.api.fetch("POST", "/mcp", {
      body: { jsonrpc: "2.0", id: `ocl-${++rpcSeq}-${randomUUID().slice(0, 8)}`, method, params },
      headers: { accept: "application/json, text/event-stream" },
      signal,
    });
    const answer = parseRpcAnswer(await res.text(), res.headers.get("content-type") ?? "");
    if (answer.error) {
      const unknownTool = /unknown tool|tool .* not found|not found: tool/i.test(answer.error.message);
      throw new CliError(`${method === "tools/call" ? `MCP ${String(params.name)}` : `MCP ${method}`} failed: ${answer.error.message}`, {
        code: unknownTool ? "not_found" : answer.error.code === -32602 ? "invalid_input" : "internal",
        ...(unknownTool ? { hint: "`ocl tools` lists the tools this server has." } : {}),
      });
    }
    if (answer.result === undefined) throw new CliError(`MCP ${method} returned nothing.`, { code: "internal" });
    return answer.result;
  }

  /** call a tool: the raw result (isError included; callers decide) */
  async callRaw(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const result = (await this.rpc("tools/call", { name, arguments: args }, signal)) as ToolResult;
    if (!result || !Array.isArray(result.content)) throw new CliError(`MCP ${name} returned no content.`, { code: "internal" });
    return result;
  }

  /** call a tool; a failure throws its CliError */
  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const r = await this.callRaw(name, args, signal);
    if (r.isError) throw toolError(name, r);
    return r;
  }

  async listTools(): Promise<ToolInfo[]> {
    const tools: ToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = (await this.rpc("tools/list", cursor ? { cursor } : {})) as { tools?: ToolInfo[]; nextCursor?: string };
      tools.push(...(r.tools ?? []));
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return tools;
  }
}

/** compat for v0.1 callers: one tools/call */
export async function callTool(api: Api, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
  return new McpClient(api).callRaw(name, args, signal);
}
