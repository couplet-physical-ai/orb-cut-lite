/**
 * /mcp over Streamable HTTP with a personal `ocl_` key: initialize, tools/list (descriptions and
 * read-only/destructive annotations), cut_list, cut_get, cut_edit (as the caller, via MCP, dry
 * run, idempotency, role checks), cut_frame, cut_ask_agent. Raw JSON-RPC first (exact transport
 * contract), then the official SDK client. Postgres (skipped without DATABASE_URL).
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Message } from "@anthropic-ai/sdk/resources/messages";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clipById, normalizeDoc, type CutDoc, type CutMedia } from "../../shared/model";
import type { CreateApiKeyResponse, Cut, Media } from "../../shared/protocol";
import { clip, doc, media } from "../model/helpers";

const DB = !!process.env.DATABASE_URL;
const JPEG = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");
const MEDIA: CutMedia[] = [media("m_a", { name: "Interview.mp4" }), media("m_b", { name: "Broll.mp4" })];

function fixture(): CutDoc {
  return doc([clip({ id: "c_a", start: 0, media: "m_a", in: 0, out: 90, name: "Intro" }), clip({ id: "c_b", start: 90, media: "m_b", in: 30, out: 150, name: "Broll" })]);
}

describe.skipIf(!DB)("MCP over HTTP (Postgres)", () => {
  let base = "";
  let server: Server;
  const tag = `m${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const maya = `maya.${tag}@exowatt.com`;
  const vic = `vic.${tag}@exowatt.com`;
  let key = "";
  let viewerKey = "";
  let cutId = "";

  beforeAll(async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    const { createApp } = await import("../../server/app");
    const app = createApp();
    const { setMediaServicesForTests } = await import("../../server/services");
    setMediaServicesForTests({
      listCutMedia: async () => MEDIA as unknown as Media[],
      renderFrameJpeg: async () => JPEG,
      mediaFrameJpeg: async () => JPEG,
      startRender: async () => {
        throw new Error("no renders here");
      },
      getRender: async () => null,
    });
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve()) as Server;
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = async <T>(path: string, as: string, body: unknown): Promise<T> => {
      const r = await fetch(base + path, { method: "POST", headers: { "x-dev-user": as, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(r.status).toBe(201);
      return (await r.json()) as T;
    };
    key = (await post<CreateApiKeyResponse>("/api/keys", maya, { name: "mcp test" })).secret;
    viewerKey = (await post<CreateApiKeyResponse>("/api/keys", vic, { name: "mcp test" })).secret;
    cutId = (await post<Cut>("/api/cuts", maya, { name: `MCP ${tag}`, doc: fixture() })).id;
    const { query } = await import("../../server/db");
    await query("update cuts set general_access = 'view' where id = $1", [cutId]);
  });

  afterAll(async () => {
    const { idleAgent } = await import("../../server/agent/runner");
    await idleAgent();
    const { setAgentLlmForTests } = await import("../../server/agent/llm");
    setAgentLlmForTests(null);
    const { setMediaServicesForTests } = await import("../../server/services");
    setMediaServicesForTests(null);
    const { closeCollab } = await import("../../server/collab");
    const { closeDb } = await import("../../server/db");
    await closeCollab();
    if (server) {
      // unset when beforeAll failed
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
    await closeDb();
  });

  const rpc = async (body: unknown, auth: string | null = key): Promise<{ status: number; json: any; headers: Headers }> => {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      body: JSON.stringify(body),
    });
    const t = await r.text();
    return { status: r.status, json: t ? JSON.parse(t) : null, headers: r.headers };
  };

  it("speaks the transport contract: initialize, initialized, tools/list; 401 without a caller; 405 for GET", async () => {
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, null)).status).toBe(401);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "ocl_nottherealkey_000000000000")).status).toBe(401);

    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(init.status).toBe(200);
    expect(init.json.result.serverInfo.name).toBe("orb-cut-lite");
    expect(init.json.result.capabilities.tools).toBeTruthy();
    expect(init.json.result.instructions).toMatch(/cut_list/);
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);

    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = list.json.result.tools as { name: string; description: string; annotations: Record<string, boolean>; inputSchema: Record<string, unknown> }[];
    expect(tools.map((t) => t.name).sort()).toEqual(["cut_ask_agent", "cut_edit", "cut_frame", "cut_get", "cut_list", "cut_media", "cut_render", "cut_render_status"]);
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const t of ["cut_list", "cut_get", "cut_media", "cut_frame", "cut_render_status"]) expect(by[t].annotations.readOnlyHint).toBe(true);
    expect(by.cut_edit.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(by.cut_edit.description).toMatch(/atomically/);
    expect(JSON.stringify(by.cut_edit.inputSchema)).toContain('"transition"');

    const get = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${key}`, accept: "text/event-stream" } });
    expect(get.status).toBe(405);
  });

  it("reads and edits a cut through the SDK client, acting as the key's owner", async () => {
    const client = new Client({ name: "mcp-http-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
    try {
      const listed = (await client.callTool({ name: "cut_list", arguments: { limit: 100 } })) as CallToolResult;
      expect((listed.structuredContent as { items: { id: string; role: string }[] }).items.find((x) => x.id === cutId)?.role).toBe("owner");

      const got = (await client.callTool({ name: "cut_get", arguments: { cut_id: cutId } })) as CallToolResult;
      expect(got.isError).toBeFalsy();
      expect((got.content[0] as { text: string }).text).toContain("c_b  90–210");
      expect(got.structuredContent).toMatchObject({ cut: { id: cutId, your_role: "owner" }, fps: 30, duration_frames: 210 });

      // dry run: described, nothing written
      const dry = (await client.callTool({ name: "cut_edit", arguments: { cut_id: cutId, dry_run: true, ops: [{ op: "title", text: "Hello", duration: "2s" }] } })) as CallToolResult;
      expect((dry.content[0] as { text: string }).text).toMatch(/^Dry run \(nothing written\)[\s\S]*Added title “Hello” at 0:00 for 2 s/);
      const { readCutDoc, readCutYDoc } = await import("../../server/collab");
      expect((await readCutDoc(cutId)).clips).toHaveLength(2);

      // a real edit, with an idempotency key: a retry doesn't apply it twice
      const args = { cut_id: cutId, idempotency_key: `k-${tag}-1`, ops: [{ op: "title", text: "Hello", duration: "2s", id: "c_hello" }, { op: "transition", after: "c_a", kind: "dip_black", duration: 30 }] };
      const edit = (await client.callTool({ name: "cut_edit", arguments: args })) as CallToolResult;
      expect(edit.isError).toBeFalsy();
      expect(edit.structuredContent).toMatchObject({ written: true, summary: "added title “Hello” at 0:00 for 2 s and added a 1 s dip to black between “Intro” and “Broll”", audit_id: expect.any(String), log_id: expect.any(String) });
      const again = (await client.callTool({ name: "cut_edit", arguments: args })) as CallToolResult;
      expect(again.structuredContent).toEqual(edit.structuredContent);
      const live = normalizeDoc(await readCutDoc(cutId));
      expect(live.clips).toHaveLength(3);
      expect(clipById(live, "c_b")!.transition_in).toEqual({ kind: "dip_black", frames: 30 });
      const { lastLog } = await import("../../shared/ydoc");
      const y = await readCutYDoc(cutId);
      expect(lastLog(y)).toMatchObject({ by: maya, kind: "human", summary: expect.stringMatching(/\(via MCP\)$/) });
      y.destroy();

      // an invalid batch: errors, nothing written
      const bad = (await client.callTool({ name: "cut_edit", arguments: { cut_id: cutId, ops: [{ op: "trim", clip: "c_nope", duration: 10 }] } })) as CallToolResult;
      expect(bad.isError).toBe(true);
      expect((bad.content[0] as { text: string }).text).toMatch(/Nothing was written[\s\S]*No clip "c_nope"/);

      const frame = (await client.callTool({ name: "cut_frame", arguments: { cut_id: cutId, frame: "1s" } })) as CallToolResult;
      expect(frame.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg", data: JPEG.toString("base64") });

      const med = (await client.callTool({ name: "cut_media", arguments: { cut_id: cutId } })) as CallToolResult;
      expect((med.structuredContent as { items: unknown[] }).items).toHaveLength(2);
    } finally {
      await client.close();
    }
  });

  it("enforces roles: a viewer's key reads but cannot edit; strangers see nothing", async () => {
    const client = new Client({ name: "viewer", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${viewerKey}` } } }));
    try {
      const got = (await client.callTool({ name: "cut_get", arguments: { cut_id: cutId } })) as CallToolResult;
      expect(got.structuredContent).toMatchObject({ cut: { your_role: "viewer" } });
      const edit = (await client.callTool({ name: "cut_edit", arguments: { cut_id: cutId, ops: [{ op: "delete", clips: ["c_a"] }] } })) as CallToolResult;
      expect(edit.isError).toBe(true);
      expect((edit.content[0] as { text: string }).text).toMatch(/only editors/);
      const none = (await client.callTool({ name: "cut_get", arguments: { cut_id: "00000000-0000-4000-8000-000000000000" } })) as CallToolResult;
      expect(none.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("cut_ask_agent starts an in-app agent run and can wait for it", async () => {
    const { setAgentLlmForTests } = await import("../../server/agent/llm");
    setAgentLlmForTests({
      async turn(_p, { onText }) {
        onText("The cut is 7 s long with two clips.");
        return { id: "m1", type: "message", role: "assistant", model: "fake", content: [{ type: "text", text: "The cut is 7 s long with two clips.", citations: null }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } as unknown as Message;
      },
    });
    const r = await rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "cut_ask_agent", arguments: { cut_id: cutId, prompt: "How long is this cut?", wait_seconds: 10 } } });
    expect(r.status).toBe(200);
    expect(r.json.result.structuredContent).toMatchObject({ status: "done", reply: "The cut is 7 s long with two clips.", edits: 0 });
    const runs = await fetch(`${base}/api/cuts/${cutId}/agent/runs`, { headers: { authorization: `Bearer ${key}` } });
    expect(((await runs.json()) as { via: string; by: { email: string } }[])[0]).toMatchObject({ via: "mcp", by: { email: maya } });
  });
});
