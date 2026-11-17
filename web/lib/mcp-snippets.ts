/**
 * How to connect phi or Claude Code to Orb Cut Lite's MCP endpoint with a personal key. Pure:
 * the Keys page shows these, with the real secret filled in while it is on screen.
 */
export const MCP_URL = "https://orb-cut-lite.apps.exowatt.com/mcp";
export const MCP_NAME = "orb-cut-lite";
export const KEY_ENV = "ORB_CUT_LITE_KEY";
export const KEY_PLACEHOLDER = "ocl_your_key";

export interface McpSnippet {
  id: "phi" | "claude" | "json";
  label: string;
  /** where it goes / what it does */
  note: string;
  code: string;
}

export function mcpSnippets(secret?: string | null, url = MCP_URL): McpSnippet[] {
  const key = secret || KEY_PLACEHOLDER;
  return [
    {
      id: "phi",
      label: "phi",
      note: `Keep the key in an environment variable; phi sends it as a bearer token. Run /reload in an open session.`,
      code: `export ${KEY_ENV}=${key}\nphi mcp add ${MCP_NAME} --url ${url} \\\n  --bearer-token-env-var ${KEY_ENV}`,
    },
    {
      id: "claude",
      label: "Claude Code",
      note: "Adds the server for this project. Use --scope user to have it everywhere.",
      code: `claude mcp add --transport http ${MCP_NAME} ${url} \\\n  --header "Authorization: Bearer ${key}"`,
    },
    {
      id: "json",
      label: "mcp.json",
      note: `For ~/.pi/agent/mcp.json (phi) or .mcp.json (Claude Code). The key comes from ${KEY_ENV}.`,
      code: JSON.stringify({ mcpServers: { [MCP_NAME]: { type: "http", url, headers: { Authorization: `Bearer \${${KEY_ENV}}` } } } }, null, 2),
    },
  ];
}
