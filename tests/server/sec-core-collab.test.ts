/**
 * Security/robustness review, live part (real server, native Postgres; skipped without
 * DATABASE_URL): /collab refuses browsers from other sites (H1); the same-origin rule end to end
 * with real writes, the CLI's key + header shape and the raw upload (H2); a viewer can't gain edit
 * by leaving (M1); server-owned doc parts (chat, jobs, info) written by a client are undone and
 * the socket closed, repeat offenders are shut out, and log entries speak for their connection
 * (M2); awareness flood limits (M3); revoking a key closes its sockets (M4); per-person agent
 * run limit and the render tool re-checking the asker's role (L5).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@anthropic-ai/sdk/resources/messages";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { moveClips, type CutDoc } from "../../shared/model";
import { nameFromEmail, type AgentRun, type ApiKey, type CreateApiKeyResponse, type CreateMediaResponse, type Cut, type Media } from "../../shared/protocol";
import { appendLog, applyCutDocToY, cutTypes, readChat, readInfo, readJobs, readLog, ydocToCutDoc } from "../../shared/ydoc";
import type { AgentLlm, TurnParams } from "../../server/agent/llm";
import { clip, doc as makeDoc } from "../model/helpers";
import { budget } from "../time";
import { apiClient, createCut, openClient, people, sleep, startServer, waitFor, type TestClient, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;
const EVIL = "https://evil.apps.exowatt.com";

const work = mkdtempSync(join(tmpdir(), "ocl-sec-core-"));
if (DB) {
  process.env.STORAGE_DIR = join(work, "storage");
  process.env.WORK_DIR = join(work, "work");
}

/** status of a raw /collab upgrade (101 when it opened) */
function upgradeStatus(base: string, as: string, opts: { origin?: string; headers?: Record<string, string> } = {}): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/collab?as=${encodeURIComponent(as)}`, { ...(opts.origin ? { origin: opts.origin } : {}), headers: opts.headers ?? {} });
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.on("open", () => {
      resolve(101);
      ws.close();
    });
    ws.on("error", () => {});
  });
}

const ymap = (o: Record<string, unknown>) => {
  const m = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(o)) m.set(k, v);
  return m;
};

/** a fresh sync after the client's reconnect (the helper's `synced` only covers the first one) */
async function resynced(c: TestClient, closesBefore: number): Promise<void> {
  await waitFor(() => c.closes.length > closesBefore, 4000, "the server to close the socket");
  await waitFor(() => c.provider.isSynced, 6000, "the client to reconnect and sync");
}

describe.skipIf(!DB)("security review: live server (Postgres)", () => {
  let srv: TestServer;
  let api: ReturnType<typeof apiClient>;
  const { at } = people("sc");
  const alice = at("alice");
  const bob = at("bob");
  const carol = at("carol");
  const dave = at("dave");
  const erin = at("erin");
  const clients: TestClient[] = [];
  const open = (email: string, cutId: string) => {
    const c = openClient(srv.base, email, cutId);
    clients.push(c);
    return c;
  };

  beforeAll(async () => {
    srv = await startServer();
    api = apiClient(srv.base);
  });
  afterAll(async () => {
    for (const c of clients) c.destroy();
    const { mediaIdle } = await import("../../server/media/queue");
    await Promise.race([mediaIdle(), sleep(15_000)]);
    await srv?.close();
    rmSync(work, { recursive: true, force: true });
  }, 30_000);

  // ---------------------------------------------------------------- H1

  it("H1: refuses /collab upgrades from another site (403); same origin and no origin connect", async () => {
    expect(await upgradeStatus(srv.base, alice, { origin: EVIL })).toBe(403);
    expect(await upgradeStatus(srv.base, alice, { origin: "null" })).toBe(403);
    expect(await upgradeStatus(srv.base, alice, { headers: { "sec-fetch-site": "cross-site" } })).toBe(403);
    expect(await upgradeStatus(srv.base, alice, { origin: EVIL, headers: { "sec-fetch-site": "same-site" } })).toBe(403);
    expect(await upgradeStatus(srv.base, alice, { origin: srv.base, headers: { "sec-fetch-site": "same-origin" } })).toBe(101);
    expect(await upgradeStatus(srv.base, alice)).toBe(101);
    // and a real client from the page's own origin syncs
    const cut = await createCut(api, alice, "Origins");
    const doc = new Y.Doc();
    class SameOrigin extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { origin: srv.base });
      }
    }
    const p = new HocuspocusProvider({ url: `${srv.base.replace("http", "ws")}/collab?as=${encodeURIComponent(alice)}`, name: `cut:${cut.id}`, document: doc, WebSocketPolyfill: SameOrigin } as never);
    await waitFor(() => p.isSynced, 6000, "a same-origin provider to sync");
    expect(readInfo(doc).name).toBe("Origins");
    p.destroy();
    doc.destroy();
  });

  // ---------------------------------------------------------------- H2

  it("H2: same-origin JSON writes work; foreign origins don't; a key with the CLI's header shape works; uploads from the page work", async () => {
    const page = { origin: srv.base, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" };
    const made = await api<Cut>("/api/cuts", { as: alice, body: { name: "From the page" }, headers: page });
    expect(made.status).toBe(201);
    const foreign = await api("/api/cuts", { as: alice, body: { name: "From evil" }, headers: { origin: EVIL, "sec-fetch-site": "same-site" } });
    expect(foreign.status).toBe(403);
    expect(foreign.body).toMatchObject({ code: "cross_site" });
    const plain = await fetch(`${srv.base}/api/cuts`, { method: "POST", headers: { "x-dev-user": alice, "content-type": "text/plain" }, body: JSON.stringify({ name: "text/plain" }) });
    expect(plain.status).toBe(415);

    // the ocl CLI: Node fetch, Bearer ocl_ key, sec-fetch-mode: cors, no Origin, no Sec-Fetch-Site
    const key = await api<CreateApiKeyResponse>("/api/keys", { as: alice, body: { name: "cli" } });
    expect(key.status).toBe(201);
    const cli = await fetch(`${srv.base}/api/cuts`, { method: "POST", headers: { authorization: `Bearer ${key.body.secret}`, "content-type": "application/json", "sec-fetch-mode": "cors" }, body: JSON.stringify({ name: "From the CLI" }) });
    expect(cli.status).toBe(201);
    expect(((await cli.json()) as Cut).owner.email).toBe(alice);

    // the raw upload PUT from the page: not JSON, same origin
    const d = await api<CreateMediaResponse>(`/api/cuts/${made.body.id}/media`, { as: alice, body: { name: "clip.mp4", size: 64, mime: "video/mp4" }, headers: page });
    expect(d.status).toBe(201);
    const put = await fetch(srv.base + d.body.upload_url, { method: "PUT", headers: { "x-dev-user": alice, "content-type": "video/mp4", ...page }, body: new Uint8Array(64).fill(7) });
    expect(put.status).toBe(200);
    expect(((await put.json()) as Media).id).toBe(d.body.media.id);
    // ... but from another site it is refused like everything else
    const d2 = await api<CreateMediaResponse>(`/api/cuts/${made.body.id}/media`, { as: alice, body: { name: "b.mp4", size: 8, mime: "video/mp4" } });
    const evilPut = await fetch(srv.base + d2.body.upload_url, { method: "PUT", headers: { "x-dev-user": alice, "content-type": "video/mp4", origin: EVIL }, body: new Uint8Array(8) });
    expect(evilPut.status).toBe(403);
  });

  // ---------------------------------------------------------------- M1

  it("M1: a viewer row on an 'anyone can edit' cut can't leave to become an editor", async () => {
    const cut = await createCut(api, alice, "Leaving");
    expect((await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: alice, body: { general_access: "edit" } })).status).toBe(200);
    expect((await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: alice, body: { members: [{ email: bob, role: "viewer" }, { email: carol, role: "editor" }] } })).status).toBe(200);
    const leave = await api(`/api/cuts/${cut.id}/members/${encodeURIComponent(bob)}`, { method: "DELETE", as: bob });
    expect(leave.status).toBe(403);
    expect(leave.body).toMatchObject({ code: "forbidden", detail: expect.stringMatching(/ask the owner to remove you/) });
    expect((await api<Cut>(`/api/cuts/${cut.id}`, { as: bob })).body.role).toBe("viewer");
    // leaving for the same (or less) access is fine; the owner can still remove the viewer
    expect((await api(`/api/cuts/${cut.id}/members/${encodeURIComponent(carol)}`, { method: "DELETE", as: carol })).status).toBe(204);
    expect((await api(`/api/cuts/${cut.id}/members/${encodeURIComponent(bob)}`, { method: "DELETE", as: alice })).status).toBe(204);
    // on a 'view' cut the viewer may leave (nothing gained)
    const cut2 = await createCut(api, alice, "Leaving 2");
    await api(`/api/cuts/${cut2.id}`, { method: "PATCH", as: alice, body: { general_access: "view" } });
    await api(`/api/cuts/${cut2.id}/members`, { method: "PUT", as: alice, body: { email: bob, role: "viewer" } });
    expect((await api(`/api/cuts/${cut2.id}/members/${encodeURIComponent(bob)}`, { method: "DELETE", as: bob })).status).toBe(204);
  });

  // ---------------------------------------------------------------- M2

  it("M2: a client's write to chat / jobs / info is undone and its socket closed (1008); it reconnects and converges", async () => {
    const { appendChat, readCutYDoc } = await import("../../server/collab");
    const cut = await createCut(api, alice, "Owned parts", makeDoc([clip({ id: "c_a", start: 0 })]));
    await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: alice, body: { email: bob, role: "editor" } });
    const kept = await appendChat(cut.id, { role: "agent", by: "agent@orb-cut-lite", name: "Agent", text: "the real reply", run_id: null, status: "done" });
    const b = open(bob, cut.id);
    const w = open(alice, cut.id);
    await b.synced;
    await w.synced;
    await waitFor(() => readChat(b.doc).length === 1, 4000, "the server's chat message");

    // forge a user message from the CEO, a job, a rename, and delete the agent's reply
    let closes = b.closes.length;
    b.doc.transact(() => {
      const t = cutTypes(b.doc);
      t.chat.push([ymap({ id: "m_forged", role: "user", by: "ceo@exowatt.com", name: "CEO", text: 123, at: Date.now(), run_id: null, status: "done" })]);
      t.chat.delete(0, 1);
      t.jobs.set("j_forged", { id: "j_forged", kind: "render", label: "fake", done: 0, total: 0, state: "running", at: Date.now() });
      t.info.set("name", "Pwned");
    }, "local");
    await resynced(b, closes);
    expect(b.closes[closes]).toMatchObject({ code: 1008 });

    const server = await readCutYDoc(cut.id);
    try {
      expect(readChat(server).map((m) => m.id)).toEqual([kept.id]);
      expect(readChat(server)[0].text).toBe("the real reply");
      expect(readJobs(server).find((j) => j.id === "j_forged")).toBeUndefined();
      expect(readInfo(server).name).toBe("Owned parts");
    } finally {
      server.destroy();
    }
    // everyone converges, including the writer after its reconnect
    for (const c of [w, b]) {
      await waitFor(() => readChat(c.doc).length === 1 && readChat(c.doc)[0].id === kept.id, 4000, `${c.email}'s chat to converge`);
      expect(readInfo(c.doc).name).toBe("Owned parts");
      expect(readJobs(c.doc).find((j) => j.id === "j_forged")).toBeUndefined();
    }
    // a reconnect alone does not count again: the client is not closed while it just stays
    closes = b.closes.length;
    await sleep(600);
    expect(b.closes.length).toBe(closes);
    // its normal edits still work
    b.edit((d) => moveClips(d, ["c_a"], 5), "moved A");
    await waitFor(async () => (await api<{ doc: { clips: { id: string; start: number }[] } }>(`/api/cuts/${cut.id}/doc`, { as: alice })).body.doc.clips[0]?.start === 5, 4000, "bob's edit to land");
    expect(b.closes.length).toBe(closes);
  });

  it("M2: someone who keeps writing server-owned parts is shut out of that cut (4403) for the window", async () => {
    const { SERVER_OWNED_LIMIT } = await import("../../server/collab");
    const cut = await createCut(api, dave, "Repeat");
    const c = open(dave, cut.id);
    await c.synced;
    for (let i = 1; i <= SERVER_OWNED_LIMIT.strikes + 1; i++) {
      const before = c.closes.length;
      c.doc.transact(() => cutTypes(c.doc).chat.push([ymap({ id: `m_${i}`, role: "user", by: dave, name: "Dave", text: "hi", at: i, run_id: null, status: "done" })]), "local");
      await waitFor(() => c.closes.length > before, 4000, `close #${i}`);
      if (i <= SERVER_OWNED_LIMIT.strikes) {
        expect(c.closes[before].code).toBe(1008);
        await waitFor(() => c.provider.isSynced, 6000, `resync #${i}`);
      } else expect(c.closes[before].code).toBe(4403);
    }
    // a new connection is refused for now
    const again = open(dave, cut.id);
    await expect(again.synced).rejects.toThrow(/Too many changes/);
    // other people are not affected
    await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: dave, body: { email: erin, role: "editor" } });
    const e = open(erin, cut.id);
    expect(await e.synced).toBe("read-write");
  });

  it("M2: log entries a client adds speak for its own person; junk and edits to old entries are undone", async () => {
    const { writeCutDoc } = await import("../../server/collab");
    const cut = await createCut(api, alice, "Honest log", makeDoc([clip({ id: "c_a", start: 0 }), clip({ id: "c_b", start: 30 })]));
    const live = await api<{ doc: CutDoc }>(`/api/cuts/${cut.id}/doc`, { as: alice });
    const next = { ...live.body.doc, clips: live.body.doc.clips.map((c) => (c.id === "c_b" ? { ...c, start: 35 } : c)) };
    await writeCutDoc(cut.id, next, { by: alice, name: "Alice", kind: "human" }, "an honest entry");
    const b = open(alice, cut.id);
    await b.synced;
    await waitFor(() => readLog(b.doc).some((e) => e.summary === "an honest entry"), 4000, "the server's entry");
    const closes = b.closes.length;
    b.doc.transact(() => {
      const cur = ydocToCutDoc(b.doc);
      applyCutDocToY(b.doc, { ...cur, clips: cur.clips.map((c) => (c.id === "c_b" ? { ...c, start: 40 } : c)) });
      appendLog(b.doc, { by: "ceo@exowatt.com", name: "The CEO", summary: "moved B", kind: "agent", on_behalf_of: "x@exowatt.com", run_id: "r_fake", agent_key: "0123456789ab" });
      const log = cutTypes(b.doc).log;
      log.push(["junk entry"] as never);
      const honest = log.toArray().find((m) => m instanceof Y.Map && m.get("summary") === "an honest entry") as Y.Map<unknown>;
      honest.set("summary", "rewritten history");
      honest.set("by", "someone@exowatt.com");
    }, "local");
    const { readCutYDoc } = await import("../../server/collab");
    await waitFor(async () => {
      const y = await readCutYDoc(cut.id);
      const log = readLog(y);
      const len = cutTypes(y).log.length;
      y.destroy();
      const moved = log.find((e) => e.summary === "moved B");
      return moved && moved.by === alice && log.some((e) => e.summary === "an honest entry") && len === log.length;
    }, 4000, "the log to be policed");
    const y = await readCutYDoc(cut.id);
    const log = readLog(y);
    y.destroy();
    expect(log.find((e) => e.summary === "moved B")).toEqual(expect.objectContaining({ by: alice, name: nameFromEmail(alice), kind: "human" }));
    expect(log.find((e) => e.summary === "moved B")?.run_id ?? null).toBeNull();
    expect(log.find((e) => e.summary === "moved B")?.on_behalf_of ?? null).toBeNull();
    expect(log.find((e) => e.summary === "moved B")?.agent_key ?? null).toBeNull();
    expect(log.find((e) => e.summary === "an honest entry")).toMatchObject({ by: alice, name: "Alice" });
    expect(log.some((e) => e.summary === "rewritten history")).toBe(false);
    // the timeline edit itself stands, and the log is not a server-owned part: no close
    expect((await api<{ doc: { clips: { id: string; start: number }[] } }>(`/api/cuts/${cut.id}/doc`, { as: alice })).body.doc.clips.find((c) => c.id === "c_b")?.start).toBe(40);
    expect(b.closes.length).toBe(closes);
    await waitFor(() => readLog(b.doc).find((e) => e.summary === "moved B")?.by === alice, 4000, "the client to see the rewrite");
  });

  // ---------------------------------------------------------------- M3

  it("M3: one connection speaks for at most 4 clientIDs, and states over 4096 bytes are dropped", async () => {
    const { presenceOf } = await import("../../server/collab");
    const cut = await createCut(api, alice, "Flood");
    const m = open(alice, cut.id);
    await m.synced;
    m.present();
    await waitFor(() => presenceOf(cut.id).length === 1, 4000, "own presence");
    // 50 forged clientIDs in one awareness update
    const d = new Y.Doc();
    const a = new Awareness(d);
    a.states.delete(a.clientID);
    a.meta.delete(a.clientID);
    const ids: number[] = [];
    for (let i = 0; i < 50; i++) {
      const id = 1000 + i;
      ids.push(id);
      a.states.set(id, { user: { email: alice }, frame: i, selection: [] });
      a.meta.set(id, { clock: 1, lastUpdated: Date.now() });
    }
    applyAwarenessUpdate(m.provider.awareness!, encodeAwarenessUpdate(a, ids), "test");
    a.destroy();
    d.destroy();
    // the server applies one awareness message at once: some forged state showing up means all of
    // it was handled (a fixed sleep would pass without checking anything on a slow box)
    await waitFor(() => presenceOf(cut.id).length > 1, 4000, "the forged states to be handled");
    expect(presenceOf(cut.id).length).toBeLessThanOrEqual(4);
    // a huge state for its own clientID is dropped (the previous state stays)
    m.present({ frame: 7, selection: ["x".repeat(5000)] });
    await sleep(300);
    const own = presenceOf(cut.id).map((s) => JSON.stringify(s));
    expect(own.every((s) => Buffer.byteLength(s) <= 4096)).toBe(true);
    expect(own.some((s) => s.includes("xxxxx"))).toBe(false);
    m.present({ frame: 9 });
    await waitFor(() => presenceOf(cut.id).some((s) => (s as { frame?: number }).frame === 9), 4000, "a normal state again");
  });

  // ---------------------------------------------------------------- M4

  it("M4: revoking a personal key closes the /collab sockets it opened (4403)", async () => {
    const cut = await createCut(api, carol, "Keyed");
    const made = await api<CreateApiKeyResponse>("/api/keys", { as: carol, body: { name: "script" } });
    expect(made.status).toBe(201);
    const secret = made.body.secret;
    class KeyedWs extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers: { authorization: `Bearer ${secret}` } });
      }
    }
    const doc = new Y.Doc();
    const closes: number[] = [];
    const denied: string[] = [];
    const p = new HocuspocusProvider({ url: `${srv.base.replace("http", "ws")}/collab`, name: `cut:${cut.id}`, document: doc, WebSocketPolyfill: KeyedWs, delay: 200, minDelay: 200, maxDelay: 500 } as never);
    p.on("close", (e: { event: { code: number } }) => closes.push(e.event?.code));
    p.on("authenticationFailed", (e: { reason: string }) => denied.push(e.reason));
    await waitFor(() => p.isSynced, 6000, `the keyed client to sync (closes ${closes.join(",")}, denied ${denied.join(",")})`);
    const { connectionsOf } = await import("../../server/collab");
    expect(connectionsOf(cut.id).map((c) => c.email)).toContain(carol);
    expect((await api(`/api/keys/${made.body.key.id}`, { method: "DELETE", as: carol })).status).toBe(204);
    await waitFor(() => closes.includes(4403), 4000, "the keyed socket to close");
    expect(denied.join(" ")).toMatch(/key .* was revoked/);
    await waitFor(() => connectionsOf(cut.id).every((c) => c.email !== carol), 4000, "the server to drop carol's connection");
    // and the client's reconnects with the revoked key stay out
    await sleep(500);
    expect(connectionsOf(cut.id).filter((c) => c.email === carol)).toHaveLength(0);
    expect((await api<ApiKey[]>("/api/keys", { as: carol })).body.find((k) => k.id === made.body.key.id)?.revoked_at).toBeTruthy();
    p.destroy();
    doc.destroy();
  });

  // ---------------------------------------------------------------- L5

  it("L5: a person has at most 3 agent runs queued or running (429 too_many_runs)", async () => {
    const { query } = await import("../../server/db");
    const cut = await createCut(api, erin, "Busy");
    // three open runs of erin's (no worker picks these up: they were never kicked)
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const [r] = await query<{ id: string }>(`insert into agent_runs (cut_id, by_email, by_name, prompt, model, can_edit, via, status) values ($1, $2, 'Erin', 'p', 'sonnet', true, 'app', $3) returning id`, [cut.id, erin, i === 0 ? "running" : "queued"]);
      ids.push(r.id);
    }
    try {
      const r = await api(`/api/cuts/${cut.id}/agent/runs`, { as: erin, body: { prompt: "one more" } });
      expect(r.status).toBe(429);
      expect(r.body).toMatchObject({ code: "too_many_runs" });
    } finally {
      await query(`update agent_runs set status = 'cancelled', finished_at = now() where id = any($1::uuid[])`, [ids]);
    }
  });

  it("L5: the agent's render tool re-checks the asker's role (no render after a demotion)", async () => {
    const { setMediaServicesForTests } = await import("../../server/services");
    const { setAgentLlmForTests } = await import("../../server/agent/llm");
    const runner = await import("../../server/agent/runner");
    const { query } = await import("../../server/db");
    const renders: string[] = [];
    setMediaServicesForTests({
      listCutMedia: async () => [],
      renderFrameJpeg: async () => Buffer.alloc(0),
      mediaFrameJpeg: async () => Buffer.alloc(0),
      startRender: async (cutId) => {
        renders.push(cutId);
        throw new Error("must not be called");
      },
      getRender: async () => null,
    });
    const cut = await createCut(api, alice, "Render recheck");
    await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: alice, body: { email: bob, role: "editor" } });
    let n = 0;
    const msg = (content: unknown[]): Message =>
      ({ id: `m${++n}`, type: "message", role: "assistant", model: "fake", content, stop_reason: content.some((b) => (b as { type: string }).type === "tool_use") ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }) as unknown as Message;
    const seen: string[] = [];
    const llm: AgentLlm = {
      async turn(params: TurnParams) {
        if (n === 0) {
          // bob is demoted while the agent works for him
          await query(`update cut_members set role = 'viewer' where cut_id = $1 and email = $2`, [cut.id, bob]);
          return msg([{ type: "tool_use", id: "tu_1", name: "render", input: { preset: "preview" } }]);
        }
        const last = params.messages[params.messages.length - 1];
        for (const b of Array.isArray(last.content) ? last.content : []) if (b.type === "tool_result") seen.push(typeof b.content === "string" ? b.content : JSON.stringify(b.content));
        return msg([{ type: "text", text: "ok", citations: null }, { type: "tool_use", id: "tu_2", name: "finish", input: { summary: "Tried to render." } }]);
      },
    };
    setAgentLlmForTests(llm);
    try {
      const r = await api<AgentRun>(`/api/cuts/${cut.id}/agent/runs`, { as: bob, body: { prompt: "export a preview" } });
      expect(r.status).toBe(201);
      expect(r.body.can_edit).toBe(true);
      const done = await runner.waitForRun(r.body.id, budget(15_000));
      expect(done?.status).toBe("done");
      expect(renders).toHaveLength(0);
      expect(seen.join("\n")).toMatch(/can no longer edit this cut, so no render was started/);
    } finally {
      setAgentLlmForTests(null);
      setMediaServicesForTests(null);
      await runner.idleAgent(budget(5000));
    }
  });
});
