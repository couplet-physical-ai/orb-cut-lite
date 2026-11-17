/**
 * A minimal client for the app's own MCP endpoint (`/mcp`, stateless Streamable HTTP, JSON
 * responses): one `tools/call` per POST. Used where the REST API has no equivalent (cut_edit, the
 * agent's edit ops).
 */
import { randomUUID } from "node:crypto";
import { CliError, type Api } from "./http";

export interface ToolResult {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface RpcAnswer {
  jsonrpc?: string;
  id?: string | number | null;
  result?: ToolResult;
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
    if (!last) throw new CliError("The MCP server sent no result.");
    return last;
  }
  try {
    return JSON.parse(text) as RpcAnswer;
  } catch {
    throw new CliError("The MCP server sent invalid JSON.");
  }
}

export async function callTool(api: Api, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
  const res = await api.fetch("POST", "/mcp", {
    body: { jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args } },
    headers: { accept: "application/json, text/event-stream" },
    signal,
  });
  const answer = parseRpcAnswer(await res.text(), res.headers.get("content-type") ?? "");
  if (answer.error) throw new CliError(`MCP ${name} failed: ${answer.error.message}`);
  if (!answer.result) throw new CliError(`MCP ${name} returned nothing.`);
  return answer.result;
}

/** the text parts of a tool result, joined */
export function resultText(r: ToolResult): string {
  return r.content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}
