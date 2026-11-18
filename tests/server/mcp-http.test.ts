/**
 * /mcp over Streamable HTTP, generated from the capability registry: the transport contract
 * (initialize + instructions, tools/list with 43 tools, 401, 405), the official SDK client (it
 * validates structuredContent against each tool's output schema, error envelopes included), a
 * personal key acting as its owner, refs by name, the fixed time grammar ("0:02" = 2 s),
 * dry runs, persisted idempotency keys, invalid_edit with hints, cut_undo (field-level, later
 * edits by others kept, undo of an undo = redo), the v0.1 names and arguments, roles (viewer
 * forbidden with details, stranger not_found, a key cannot revoke keys), `via: cli` from
 * x-ocl-client, and agent_ask. Postgres (skipped without DATABASE_URL).
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Message } from "@anthropic-ai/sdk/resources/messages";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MCP_INSTRUCTIONS, REGISTRY_VERSION } from "../../shared/capabilities";
import { clipById, normalizeDoc, type CutDoc, type CutMedia } from "../../shared/model";
import type { CreateApiKeyResponse, Cut, Media } from "../../shared/protocol";
import { clip, doc, media } from "../model/helpers";

const DB = !!process.env.DATABASE_URL;
const JPEG = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");
const MEDIA: CutMedia[] = [media("m_a", { name: "Interview.mp4" }), media("m_b", { name: "Broll.mp4" })];

function fixture(): CutDoc {
  return doc([clip({ id: "c_a", start: 0, media: "m_a", in: 0, out: 90, name: "Intro" }), clip({ id: "c_b", start: 90, media: "m_b", in: 30, out: 150, name: "Broll" })]);
}

type Json = any;

describe.skipIf(!DB)("MCP over HTTP (Postgres)", () => {
  let base = "";
  let server: Server;
  const tag = `m${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const maya = `maya.${tag}@exowatt.com`;
  const vic = `vic.${tag}@exowatt.com`;
  const sam = `sam.${tag}@exowatt.com`;
  const cutName = `MCP ${tag}`;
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
    cutId = (await post<Cut>("/api/cuts", maya, { name: cutName, doc: fixture() })).id;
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
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
    await closeDb();
  });

  const rpc = async (body: unknown, auth: string | null = key, extra: Record<string, string> = {}): Promise<{ status: number; json: Json; headers: Headers }> => {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...extra },
      body: JSON.stringify(body),
    });
    const t = await r.text();
    return { status: r.status, json: t ? JSON.parse(t) : null, headers: r.headers };
  };
  let rpcId = 100;
  /** one tools/call over raw JSON-RPC: the CallToolResult */
  const call = async (name: string, args: Record<string, unknown>, auth: string | null = key, extra: Record<string, string> = {}): Promise<CallToolResult & { structuredContent?: Json }> => {
    const r = await rpc({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }, auth, extra);
    expect(r.status).toBe(200);
    expect(r.json.error, JSON.stringify(r.json.error)).toBeUndefined();
    return r.json.result;
  };
  const sdk = async (auth: string, headers: Record<string, string> = {}): Promise<Client> => {
    const client = new Client({ name: "mcp-http-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${auth}`, ...headers } } }));
    await client.listTools(); // caches the output validators, as real clients do
    return client;
  };

  it("speaks the transport contract: initialize + instructions, tools/list (43 tools), 401 without a caller, 405 for GET", async () => {
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, null)).status).toBe(401);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "ocl_nottherealkey_000000000000")).status).toBe(401);

    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(init.status).toBe(200);
    expect(init.json.result.serverInfo.name).toBe("orb-cut-lite");
    expect(init.json.result.capabilities.tools).toBeTruthy();
    expect(init.json.result.instructions).toBe(MCP_INSTRUCTIONS);
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect(init.headers.get("x-ocl-registry-version")).toBe(String(REGISTRY_VERSION));
    expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);

    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = list.json.result.tools as { name: string; description: string; annotations: Record<string, boolean>; inputSchema: Json; outputSchema: Json }[];
    expect(tools).toHaveLength(43);
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const t of ["cut_list", "cut_get", "media_list", "cut_frame", "render_get", "cut_storyboard"]) expect(by[t].annotations.readOnlyHint).toBe(true);
    expect(by.cut_edit.annotations).toMatchObject({ destructiveHint: true });
    expect(by.cut_edit.annotations.readOnlyHint ?? false).toBe(false);
    expect(by.media_import.annotations.openWorldHint).toBe(true);
    expect(by.cut_edit.inputSchema.additionalProperties).toBe(false);
    expect(JSON.stringify(by.cut_edit.inputSchema)).toContain('"move_track"');
    expect(by.cut_frame.outputSchema.properties.frame).toBeTruthy();
    expect(by.cut_ask_agent).toBeUndefined();

    const get = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${key}`, accept: "text/event-stream" } });
    expect(get.status).toBe(405);

    // the in-process caller channel cannot be reached from outside: a made-up token is no identity
    const spoof = await fetch(`${base}/api/me`, { headers: { "x-ocl-internal-caller": "A".repeat(32) } });
    expect(spoof.status).toBe(401);
    // the edit limit still applies (50 ops)
    const many = await call("cut_edit", { cut: cutId, dry_run: true, ops: Array.from({ length: 51 }, (_, i) => ({ op: "add_marker", at: i })) });
    expect(many.structuredContent.error).toMatchObject({ code: "invalid_input", details: { errors: [{ path: "ops" }] } });
  });

  it("reads and edits a cut through the SDK client as the key's owner: refs by name, \"0:02\" = 2 s, dry run, persisted idempotency", async () => {
    const client = await sdk(key);
    try {
      const who = (await client.callTool({ name: "whoami", arguments: {} })) as Json;
      expect(who.structuredContent).toMatchObject({ email: maya, auth: "key", server: { registry_version: expect.any(Number) }, limits: { max_ops_per_edit: 50 } });

      const listed = (await client.callTool({ name: "cut_list", arguments: { query: tag } })) as Json;
      expect(listed.structuredContent.cuts.find((x: Json) => x.id === cutId)).toMatchObject({ role: "owner", url: expect.stringContaining(`/c/${cutId}`) });
      expect(listed.structuredContent.next_cursor).toBeNull();

      // the cut by its NAME
      const got = (await client.callTool({ name: "cut_get", arguments: { cut: cutName } })) as Json;
      expect(got.isError).toBeFalsy();
      expect(got.structuredContent).toMatchObject({ cut: { id: cutId, role: "owner" }, fps: 30, duration_frames: 210, duration_tc: "0:07" });
      expect(got.structuredContent.clips.find((c: Json) => c.id === "c_b")).toMatchObject({ start: 90, end: 210, start_tc: "0:03", media_name: "Broll.mp4", track_name: "V1" });
      expect(got.content[0].text).toContain("c_b");

      // dry run: described, nothing written; "0:02" is 2 s (60 frames at 30 fps), never 2 frames
      const dry = (await client.callTool({ name: "cut_edit", arguments: { cut: cutId, dry_run: true, ops: [{ op: "title", text: "Hello", start: "0:02", duration: "2s" }] } })) as Json;
      expect(dry.structuredContent).toMatchObject({ written: false, dry_run: true, batch_id: null });
      expect(dry.structuredContent.summary).toMatch(/added title “Hello” at 0:02 for 2 s/);
      const { readCutDoc, readCutYDoc } = await import("../../server/collab");
      expect((await readCutDoc(cutId)).clips).toHaveLength(2);

      // a real edit with an idempotency key: the retry answers the first result (same audit_id), applied once
      const args = { cut: cutId, idempotency_key: `k-${tag}-1`, ops: [{ op: "title", text: "Hello", start: "0:02", duration: "2s", id: "c_hello" }, { op: "transition", after: "Intro", kind: "dip_black", duration: 30 }] };
      const edit = (await client.callTool({ name: "cut_edit", arguments: args })) as Json;
      expect(edit.isError).toBeFalsy();
      expect(edit.structuredContent).toMatchObject({ written: true, batch_id: expect.any(String), audit_id: expect.any(String), log_id: expect.any(String), duration_frames: 210 });
      // a batch of several ops is summarized from its final changes (POLISH 4); each op keeps its own line
      expect(edit.structuredContent.summary).toMatch(/^added title “Hello” at 0:02 \(2 s\) on \S+, added a 1 s dip to black into “Broll”/);
      expect(edit.structuredContent.results[1].summary).toMatch(/^added a 1 s dip to black between “Intro” and “Broll”/);
      const again = (await client.callTool({ name: "cut_edit", arguments: args })) as Json;
      // a replay answers the first result, marked replayed (and says so in the text)
      expect(again.structuredContent).toEqual({ ...edit.structuredContent, replayed: true });
      expect((again.content as { text: string }[])[0].text).toContain("Replayed:");
      const live = normalizeDoc(await readCutDoc(cutId));
      expect(live.clips).toHaveLength(3);
      expect(clipById(live, "c_hello")!.start).toBe(60);
      expect(clipById(live, "c_b")!.transition_in).toMatchObject({ kind: "dip_black", frames: 30 });
      const { query } = await import("../../server/db");
      expect(await query("select state from idempotency_keys where key = $1", [`k-${tag}-1`])).toEqual([{ state: "done" }]);
      // the same key with other arguments
      const mismatch = (await client.callTool({ name: "cut_edit", arguments: { ...args, ops: [{ op: "delete", clips: ["c_hello"] }] } })) as Json;
      expect(mismatch.isError).toBe(true);
      expect(mismatch.structuredContent.error.code).toBe("idempotency_mismatch");

      const { lastLog } = await import("../../shared/ydoc");
      const y = await readCutYDoc(cutId);
      expect(lastLog(y)).toMatchObject({ by: maya, kind: "human", summary: expect.stringMatching(/\(via MCP\)$/) });
      y.destroy();

      // invalid batches: nothing written, op index, nearest names, hints for wrong op names
      const bad = (await client.callTool({ name: "cut_edit", arguments: { cut: cutId, ops: [{ op: "trim", clip: "Intr", duration: 10 }] } })) as Json;
      expect(bad.isError).toBe(true);
      // one reason (a clip that isn't there): the batch error keeps the op's code, the message counts ops from 1
      expect(bad.structuredContent.error).toMatchObject({ code: "not_found", status: 404, message: expect.stringMatching(/^Nothing was written\. op #1 \(index 0, trim\): /), details: { errors: [{ index: 0, op: "trim" }] } });
      expect(JSON.stringify(bad.structuredContent.error.details.errors[0].nearest ?? [])).toContain("Intro");
      const wrong = (await client.callTool({ name: "cut_edit", arguments: { cut: cutId, ops: [{ op: "ripple_delete", clips: ["c_a"] }] } })) as Json;
      expect(wrong.structuredContent.error.code).toBe("invalid_edit");
      expect(wrong.structuredContent.error.details.errors[0].hint).toMatch(/"op":\s*"delete"/);
      // an unknown argument: invalid_input naming the field it probably meant
      const typo = (await client.callTool({ name: "cut_get", arguments: { cut: cutId, max_clip: 3 } })) as Json;
      expect(typo.structuredContent.error).toMatchObject({ code: "invalid_input", details: { errors: [{ path: "max_clip", nearest: ["max_clips"] }] } });

      // the dip overlaps the cut: Broll now starts 30 frames earlier (it had the source handle)
      const brollStart = clipById(normalizeDoc(await readCutDoc(cutId)), "c_b")!.start;
      const frame = (await client.callTool({ name: "cut_frame", arguments: { cut: cutId, at: "clip:Broll" } })) as Json;
      expect(frame.structuredContent).toMatchObject({ frame: brollStart, mime: "image/jpeg" });
      expect(frame.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg", data: JPEG.toString("base64") });
    } finally {
      await client.close();
    }
  });

  it("undoes a batch field by field, keeps what others changed since, and an undo of the undo redoes it", async () => {
    const edit = await call("cut_edit", { cut: cutId, ops: [{ op: "set_clip", clips: ["c_a"], volume: 0.5, opacity: 0.5 }] });
    expect(edit.structuredContent.written).toBe(true);
    // somebody else changes the volume afterwards (a direct server write as vic, an editor now)
    const { writeCutDoc, readCutDoc } = await import("../../server/collab");
    const cur = normalizeDoc(await readCutDoc(cutId));
    await writeCutDoc(cutId, { ...cur, clips: cur.clips.map((c) => (c.id === "c_a" ? { ...c, volume: 0.25 } : c)) }, { by: vic, name: "Vic", kind: "human" }, "set the volume");

    const dry = await call("cut_undo", { cut: cutId, dry_run: true });
    expect(dry.structuredContent).toMatchObject({ written: false, dry_run: true, undone: edit.structuredContent.batch_id });
    expect(clipById(normalizeDoc(await readCutDoc(cutId)), "c_a")!.opacity).toBe(0.5);

    const undo = await call("cut_undo", { cut: cutId, batch: "last" });
    expect(undo.isError).toBeFalsy();
    expect(undo.structuredContent).toMatchObject({ written: true, undone: edit.structuredContent.batch_id, batch_id: expect.any(String) });
    expect(undo.structuredContent.kept.join(" ")).toMatch(/c_a volume/);
    let c = clipById(normalizeDoc(await readCutDoc(cutId)), "c_a")!;
    expect(c.opacity).toBe(1);
    expect(c.volume).toBe(0.25); // vic's later change stays

    // the original is undone: undoing it again is refused
    const twice = await call("cut_undo", { cut: cutId, batch: edit.structuredContent.batch_id });
    expect(twice.structuredContent.error.code).toBe("already_reverted");
    // "redo" undoes that undo: the opacity comes back ("last" never picks an undo)
    const redo = await call("cut_undo", { cut: cutId, batch: "redo" });
    expect(redo.structuredContent).toMatchObject({ written: true, undone: undo.structuredContent.batch_id });
    c = clipById(normalizeDoc(await readCutDoc(cutId)), "c_a")!;
    expect(c.opacity).toBe(0.5);

    // the activity feed carries the batch ids and whether they were undone
    const act = await call("cut_activity", { cut: cutId, limit: 10 });
    const entries = act.structuredContent.entries as Json[];
    expect(entries.find((e) => e.batch_id === edit.structuredContent.batch_id)).toMatchObject({ undone: true });
    expect(entries.find((e) => e.batch_id === redo.structuredContent.batch_id)).toMatchObject({ undone: false, summary: expect.stringMatching(/^undid/) });
  });

  it("accepts the v0.1 tool names and arguments (rewritten, not listed)", async () => {
    const med = await call("cut_media", { cut_id: cutId });
    expect(med.isError, JSON.stringify(med.structuredContent)).toBeFalsy();
    expect(med.structuredContent.media).toHaveLength(2);
    const fr = await call("cut_frame", { cut_id: cutId, frame: 30 });
    expect(fr.structuredContent).toMatchObject({ frame: 30, tc: "0:01" });
    const both = await call("cut_get", { cut_id: cutId, cut: cutId });
    expect(both.structuredContent.error.code).toBe("invalid_input");
    const status = await call("cut_render_status", { render_id: "00000000-0000-4000-8000-000000000000" });
    expect(status.structuredContent.error.code).toBe("not_found");
    const nope = await call("cut_tidy", {});
    expect(nope.structuredContent.error).toMatchObject({ code: "not_found", details: { kind: "tool" } });
  });

  it("enforces roles: a viewer's key reads but cannot edit (forbidden with details); strangers see nothing; keys cannot revoke keys", async () => {
    const client = await sdk(viewerKey);
    try {
      const got = (await client.callTool({ name: "cut_get", arguments: { cut: cutId } })) as Json;
      expect(got.structuredContent.cut.role).toBe("viewer");
      const edit = (await client.callTool({ name: "cut_edit", arguments: { cut: cutId, ops: [{ op: "delete", clips: ["c_a"] }] } })) as Json;
      expect(edit.isError).toBe(true);
      expect(edit.structuredContent.error).toMatchObject({ code: "forbidden", status: 403, details: { role: "viewer", need: "editor" } });
      expect(edit.content[0].text).toMatch(/only an editor[\s\S]*\nHint: /);
      const none = (await client.callTool({ name: "cut_get", arguments: { cut: "00000000-0000-4000-8000-000000000000" } })) as Json;
      expect(none.structuredContent.error.code).toBe("not_found");
      const revoke = (await client.callTool({ name: "key_revoke", arguments: { key: "mcp test" } })) as Json;
      expect(revoke.structuredContent.error.code).toBe("key_cannot_manage_keys");
      const keys = (await client.callTool({ name: "key_list", arguments: {} })) as Json;
      expect(keys.structuredContent.keys).toHaveLength(1);
    } finally {
      await client.close();
    }
    // a stranger (no access at all) is not_found, never forbidden, by exact name or by id
    await (await import("../../server/db")).query("update cuts set general_access = 'none' where id = $1", [cutId]);
    const r = await call("cut_get", { cut: cutName }, null, { "x-dev-user": sam });
    expect(r.structuredContent.error).toMatchObject({ code: "not_found", details: { kind: "cut" } });
    expect(JSON.stringify(r.structuredContent)).not.toContain(cutId);
    const byId = await call("cut_get", { cut: cutId }, null, { "x-dev-user": sam });
    expect(byId.structuredContent.error.code).toBe("not_found");
    await (await import("../../server/db")).query("update cuts set general_access = 'view' where id = $1", [cutId]);
  });

  it("marks CLI calls (x-ocl-client): activity says (via CLI), batches and agent runs record via cli", async () => {
    const r = await call("cut_edit", { cut: cutId, ops: [{ op: "add_marker", at: "0:01", name: `Beat ${tag}` }] }, key, { "x-ocl-client": "ocl/0.2.0" });
    expect(r.structuredContent.written).toBe(true);
    const { query } = await import("../../server/db");
    expect(await query("select via, capability from edit_batches where id = $1", [r.structuredContent.batch_id])).toEqual([{ via: "cli", capability: "cut_edit" }]);
    const act = await call("cut_activity", { cut: cutId, limit: 1 });
    expect(act.structuredContent.entries[0].summary).toMatch(/\(via CLI\)$/);
  });

  it("agent_ask starts an in-app agent run and can wait for it (via cli recorded)", async () => {
    const { setAgentLlmForTests } = await import("../../server/agent/llm");
    setAgentLlmForTests({
      async turn(_p, { onText }) {
        onText("The cut is 7 s long with two clips.");
        return { id: "m1", type: "message", role: "assistant", model: "fake", content: [{ type: "text", text: "The cut is 7 s long with two clips.", citations: null }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } } as unknown as Message;
      },
    });
    const r = await call("agent_ask", { cut: cutId, prompt: "How long is this cut?", wait_seconds: 10 }, key, { "x-ocl-client": "ocl/0.2.0" });
    expect(r.structuredContent).toMatchObject({ run: { status: "done", done: true, edits: 0, via: "cli", by: { email: maya } }, reply: "The cut is 7 s long with two clips." });
    const legacy = await call("cut_ask_agent", { cut_id: cutId, prompt: "And now?", wait_seconds: 10 });
    expect(legacy.structuredContent.run).toMatchObject({ status: "done", via: "mcp" });
    const got = await call("agent_run_get", { run: r.structuredContent.run.id.slice(0, 8), include_steps: true });
    expect(got.structuredContent).toMatchObject({ run: { id: r.structuredContent.run.id }, reply: "The cut is 7 s long with two clips.", steps: [] });
    const list = await call("agent_run_list", { cut: cutId, mine: true });
    expect(list.structuredContent.runs.length).toBeGreaterThanOrEqual(2);
    const revert = await call("agent_run_revert", { run: r.structuredContent.run.id });
    expect(revert.structuredContent.error.code).toBe("no_edits");
  });
});
