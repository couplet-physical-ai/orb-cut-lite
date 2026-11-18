/**
 * The agent end to end on a real server (Postgres + /collab) with a FAKE model (scripted tool
 * calls) and fake media services: edits land in the live Y.Doc a connected client watches, the
 * reply streams into the chat, the agent appears in awareness while it works and leaves after,
 * viewers get no edit tools, cancel / step limit / queue / gateway failure, and revert keeps a
 * human's later edit. Skipped without DATABASE_URL (native Postgres only).
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { HocuspocusProvider } from "@hocuspocus/provider";
import type { Message, MessageParam, Tool } from "@anthropic-ai/sdk/resources/messages";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { clipById, normalizeDoc, type CutDoc, type CutMedia } from "../../shared/model";
import { AGENT_PERSON, type AgentRun, type ChatMessage, type Cut, type Media } from "../../shared/protocol";
import { applyCutDocToY, appendLog, lastLog, readChat, readLog, ydocToCutDoc } from "../../shared/ydoc";
import type { AgentLlm, TurnParams } from "../../server/agent/llm";
import { clip, doc, media } from "../model/helpers";
import { budget } from "../time";

const DB = !!process.env.DATABASE_URL;
const JPEG = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");
const MEDIA: CutMedia[] = [media("m_a", { name: "Interview.mp4" }), media("m_b", { name: "Broll.mp4" })];

function fixture(): CutDoc {
  return doc([clip({ id: "c_a", start: 0, media: "m_a", in: 0, out: 90, name: "Intro" }), clip({ id: "c_b", start: 90, media: "m_b", in: 30, out: 150, name: "Broll" })]);
}

// ---------------------------------------------------------------- the fake model

let n = 0;
function reply(content: unknown[], stop: "tool_use" | "end_turn" = content.some((b) => (b as { type: string }).type === "tool_use") ? "tool_use" : "end_turn"): Message {
  return {
    id: `msg_${++n}`,
    type: "message",
    role: "assistant",
    model: "fake",
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 1000, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  } as unknown as Message;
}
const say = (text: string) => ({ type: "text", text, citations: null });
const use = (name: string, input: unknown) => ({ type: "tool_use", id: `tu_${++n}`, name, input });

type Script = (params: TurnParams, turn: number, opts: { signal: AbortSignal; onText: (d: string) => void }) => Promise<Message>;

class FakeLlm implements AgentLlm {
  calls: TurnParams[] = [];
  constructor(private script: Script) {}
  async turn(params: TurnParams, opts: { signal: AbortSignal; onText: (delta: string) => void }): Promise<Message> {
    this.calls.push(structuredClone(params));
    const m = await this.script(params, this.calls.length - 1, opts);
    // stream the text in small pieces, like the gateway does
    for (const b of m.content) {
      if (b.type !== "text") continue;
      for (const piece of b.text.match(/.{1,6}/gs) ?? []) {
        if (opts.signal.aborted) throw new Error("aborted");
        opts.onText(piece);
        await sleep(15);
      }
    }
    return m;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | Promise<T>, what: string, ms = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + budget(ms);
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
const lastToolResult = (p: TurnParams): string => {
  const m = p.messages[p.messages.length - 1] as MessageParam;
  const blocks = Array.isArray(m.content) ? m.content : [];
  return blocks.map((b) => (b.type === "tool_result" ? (typeof b.content === "string" ? b.content : (b.content ?? []).map((x) => (x.type === "text" ? x.text : `[${x.type}]`)).join(" ")) : "")).join("\n");
};

describe.skipIf(!DB)("agent runs (Postgres + /collab, fake model)", () => {
  let base = "";
  let server: Server;
  const tag = `ag${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const alice = `alice.${tag}@exowatt.com`;
  const bob = `bob.${tag}@exowatt.com`;
  const carol = `carol.${tag}@exowatt.com`;
  const providers: HocuspocusProvider[] = [];
  const frames: number[] = [];
  let runner: typeof import("../../server/agent/runner");
  let llmMod: typeof import("../../server/agent/llm");

  beforeAll(async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    const { createApp } = await import("../../server/app");
    const { handleCollabUpgrade, isCollabUpgrade } = await import("../../server/collab");
    const app = createApp();
    // after createApp: the media module installs its real providers there
    const { setMediaServicesForTests } = await import("../../server/services");
    setMediaServicesForTests({
      listCutMedia: async () => MEDIA as unknown as Media[],
      renderFrameJpeg: async (_cut, frame) => {
        frames.push(frame);
        return JPEG;
      },
      mediaFrameJpeg: async () => JPEG,
      startRender: async () => {
        throw new Error("no renders in this test");
      },
      getRender: async () => null,
    });
    runner = await import("../../server/agent/runner");
    llmMod = await import("../../server/agent/llm");
    runner.agentTuning.chatThrottleMs = 30;
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve()) as Server;
    });
    server.on("upgrade", (req, socket, head) => (isCollabUpgrade(req) ? void handleCollabUpgrade(req, socket, head) : socket.destroy()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // the first import of the whole server (app, agent, media) is transformed cold: ~10 s on a loaded CI box
  }, 60_000);

  afterEach(async () => {
    if (runner) {
      // undefined when beforeAll failed
      await runner.idleAgent();
      llmMod.setAgentLlmForTests(null);
      runner.agentTuning.maxSteps = 40;
    }
    for (const p of providers.splice(0)) p.destroy();
  });

  // guarded: when beforeAll failed (a timeout on a loaded CI box), report that, not a TypeError here
  afterAll(async () => {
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

  const api = async <T>(path: string, init: RequestInit & { as?: string } = {}): Promise<{ status: number; body: T }> => {
    const r = await fetch(base + path, { ...init, headers: { ...(init.as ? { "x-dev-user": init.as, "content-type": "application/json" } : {}), ...(init.headers as Record<string, string>) } });
    const t = await r.text();
    return { status: r.status, body: (t ? JSON.parse(t) : null) as T };
  };

  async function newCut(name: string, access: "edit" | "view" = "edit"): Promise<string> {
    const r = await api<Cut>("/api/cuts", { method: "POST", as: alice, body: JSON.stringify({ name, doc: fixture() }) });
    expect(r.status).toBe(201);
    if (access !== "edit") {
      const { query } = await import("../../server/db");
      await query("update cuts set general_access = $2 where id = $1", [r.body.id, access]);
    }
    return r.body.id;
  }

  /** a live client in the cut (a person watching the timeline) */
  async function watch(cutId: string, email: string): Promise<{ doc: Y.Doc; provider: HocuspocusProvider; agentSeen: () => boolean; agentNow: () => boolean; frames: number[] }> {
    const ydoc = new Y.Doc();
    const provider = new HocuspocusProvider({ url: `${base.replace("http", "ws")}/collab?as=${encodeURIComponent(email)}`, name: `cut:${cutId}`, document: ydoc, WebSocketPolyfill: WebSocket } as never);
    providers.push(provider);
    let seen = false;
    const agentFrames: number[] = [];
    const agentState = () => [...(provider.awareness?.getStates().values() ?? [])].find((s) => (s as { user?: { kind?: string } }).user?.kind === "agent") as { frame: number; user: { email: string } } | undefined;
    provider.awareness?.on("change", () => {
      const s = agentState();
      if (s) {
        seen = true;
        agentFrames.push(s.frame);
      }
    });
    await new Promise<void>((resolve, reject) => {
      provider.on("synced", () => resolve());
      provider.on("authenticationFailed", (e: { reason: string }) => reject(new Error(e.reason)));
      setTimeout(() => reject(new Error("sync timeout")), budget(8000));
    });
    provider.awareness?.setLocalStateField("user", { email, name: email.split(".")[0], picture: null, color: "#5B8DEF", kind: "human" });
    provider.awareness?.setLocalStateField("frame", 30);
    provider.awareness?.setLocalStateField("selection", ["c_b"]);
    return { doc: ydoc, provider, agentSeen: () => seen, agentNow: () => !!agentState(), frames: agentFrames };
  }

  async function finished(runId: string, cutId: string): Promise<AgentRun> {
    return until(async () => {
      const r = await api<AgentRun[]>(`/api/cuts/${cutId}/agent/runs`, { as: alice });
      const run = r.body.find((x) => x.id === runId);
      return run && ["done", "failed", "cancelled"].includes(run.status) ? run : null;
    }, `run ${runId} to finish`, 15_000);
  }

  it("edits the live timeline through the model's ops, streams its reply, and shows up as a participant", async () => {
    const cutId = await newCut("Agent live");
    const w = await watch(cutId, bob);
    const streamed: string[] = [];
    const chatSeen = () => readChat(w.doc).find((m) => m.role === "agent");
    w.doc.on("afterTransaction", () => {
      const m = chatSeen();
      if (m && m.status === "streaming") streamed.push(m.text);
    });
    const fake = new FakeLlm(async (p, turn) => {
      if (turn === 0) {
        expect((p.tools as Tool[]).map((t) => t.name)).toEqual(["get_timeline", "get_media", "look_at_timeline", "look_at_media", "edit", "render", "finish"]);
        const opening = p.messages[0].content as string;
        expect(opening).toContain(`asks:\nPut a title "Hello" on the first 2 seconds`);
        expect(opening).toContain("c_b  90–210");
        expect(opening).toContain("Interview.mp4");
        return reply([say("Let me look at the timeline first."), use("get_timeline", {})]);
      }
      if (turn === 1) {
        expect(lastToolResult(p)).toContain("c_a  0–90");
        return reply([use("look_at_timeline", { frames: [0, "3s"] })]);
      }
      if (turn === 2) {
        expect(lastToolResult(p)).toContain("Timeline frame 90");
        // a bad batch first: nothing is written, the model gets the errors
        return reply([use("edit", { ops: [{ op: "title", text: "Hello", duration: "2s" }, { op: "transition", clip: "c_zzz", kind: "dip_black" }] })]);
      }
      if (turn === 3) {
        // the message itself names the closest clips with their ids (item 9)
        expect(lastToolResult(p)).toMatch(/Nothing was written[\s\S]*op (?:1 \(|#2 \(index 1, )transition\): No clip “c_zzz” in this cut\. Did you mean “Intro” \(c_a\) or “Broll” \(c_b\)\?[^\n]*\(Refer to a clip/);
        expect(lastToolResult(p).match(/Did you mean/g)).toHaveLength(1);
        return reply([use("edit", { ops: [{ op: "title", text: "Hello", duration: "2s", id: "c_hello" }, { op: "transition", after: "c_a", kind: "dip_black", duration: "1s" }] })]);
      }
      expect(lastToolResult(p)).toContain("Added title “Hello” at 0:00 for 2 s");
      return reply([say("I added a 2 s “Hello” title at the start and a 1 s dip to black between Intro and Broll."), use("finish", { summary: "Added a Hello title and a dip to black." })]);
    });
    llmMod.setAgentLlmForTests(fake);

    const r = await api<AgentRun>(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: bob, body: JSON.stringify({ prompt: 'Put a title "Hello" on the first 2 seconds and a dip to black between the clips', model: "claude-sonnet-5-5" }) });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ cut_id: cutId, by: { email: bob }, model: "sonnet", can_edit: true, via: "app" });

    // the person watching sees the edit land, attributed to the agent on bob's behalf
    await until(() => clipById(ydocToCutDoc(w.doc), "c_hello"), "the title in the watcher's doc");
    const run = await finished(r.body.id, cutId);
    expect(run).toMatchObject({ status: "done", edits: 1, summary: "Added a Hello title and a dip to black.", can_revert: true, steps: 5 });
    expect(run.usage).toEqual({ input_tokens: 5000, output_tokens: 250 });
    const live = normalizeDoc(ydocToCutDoc(w.doc));
    expect(clipById(live, "c_hello")).toMatchObject({ track: "t_o1", start: 0, out: 60, generator: { kind: "title", text: "Hello" } });
    expect(clipById(live, "c_b")!.transition_in).toEqual({ kind: "dip_black", frames: 30 });
    const agentLogs = readLog(w.doc).filter((e) => e.kind === "agent" && e.run_id === r.body.id);
    expect(agentLogs).toHaveLength(1); // the refused batch wrote nothing
    expect(agentLogs[0]).toMatchObject({ by: AGENT_PERSON.email, name: AGENT_PERSON.name, on_behalf_of: bob, summary: expect.stringMatching(/^added title “Hello” at 0:00 for 2 s and added a 1 s dip to black between “Intro” and “Broll”/) });

    // chat: bob's message, one agent reply (streamed), compact tool rows
    const chat = readChat(w.doc).filter((m) => m.run_id === r.body.id);
    expect(chat[0]).toMatchObject({ role: "user", by: bob, text: expect.stringContaining('title "Hello"'), status: "done" });
    const agentMsgs = chat.filter((m) => m.role === "agent");
    expect(agentMsgs).toHaveLength(1);
    expect(agentMsgs[0]).toMatchObject({ by: AGENT_PERSON.email, status: "done" });
    expect(agentMsgs[0].text).toBe("Let me look at the timeline first.\n\nI added a 2 s “Hello” title at the start and a 1 s dip to black between Intro and Broll.");
    expect(streamed.length).toBeGreaterThan(1);
    expect(streamed.some((t) => t.length > 0 && t.length < agentMsgs[0].text.length)).toBe(true);
    const tools = chat.filter((m) => m.role === "tool");
    expect(tools.map((m: ChatMessage) => [m.tool, m.status, m.text])).toEqual([
      ["get_timeline", "done", "Read the timeline"],
      ["look_at_timeline", "done", "Looked at 0:00, 0:03"],
      ["edit", "error", expect.stringMatching(/^Edit not applied: No clip “c_zzz”/)],
      ["edit", "done", expect.stringMatching(/^Added title “Hello” at 0:00 for 2 s and added a 1 s dip to black between “Intro” and “Broll”/)],
    ]);

    // presence: the agent appeared (looking at frames 0 and 90, then the edit) and left
    expect(frames).toEqual(expect.arrayContaining([0, 90]));
    expect(w.agentSeen()).toBe(true);
    expect(w.frames).toEqual(expect.arrayContaining([90]));
    await until(() => !w.agentNow(), "the agent to leave the cut");

    // the jobs map shows the outcome
    const { readJobs } = await import("../../shared/ydoc");
    expect(readJobs(w.doc).find((j) => j.id === r.body.id)).toMatchObject({ kind: "agent", state: "done" });

    // the run row keeps pre/post docs and a transcript without images
    const { getRun } = await import("../../server/agent/runs");
    const row = (await getRun(r.body.id))!;
    expect(row.pre_doc?.clips).toHaveLength(2);
    expect(row.post_doc?.clips).toHaveLength(3);
    expect(row.edit_ops).toHaveLength(1);
    expect(JSON.stringify(row.transcript)).not.toContain(JPEG.toString("base64"));
    expect(JSON.stringify(row.transcript)).toContain('"omitted":true');

    // revert: a human's edit after the run survives, the agent's changes go
    const human = normalizeDoc(ydocToCutDoc(w.doc));
    const changed = { ...human, clips: human.clips.map((c) => (c.id === "c_b" ? { ...c, volume: 0.4 } : c)), markers: [{ id: "k_mine", frame: 12, name: "Bob's beat" }] };
    w.doc.transact(() => {
      applyCutDocToY(w.doc, changed);
      appendLog(w.doc, { by: bob, name: "Bob", summary: "changed a clip", kind: "human" });
    }, "local");
    await until(async () => (await import("../../server/collab")).readCutDoc(cutId).then((d) => d.markers.length === 1), "the human edit on the server");
    const rv = await api<AgentRun & { kept: number }>(`/api/agent/runs/${r.body.id}/revert`, { method: "POST", as: alice });
    expect(rv.status).toBe(200);
    expect(rv.body).toMatchObject({ reverted_by: alice, can_revert: false });
    await until(() => !clipById(ydocToCutDoc(w.doc), "c_hello"), "the revert to reach the watcher");
    const after = normalizeDoc(ydocToCutDoc(w.doc));
    expect(clipById(after, "c_b")).toMatchObject({ volume: 0.4, transition_in: null, start: 90, in: 30 });
    expect(after.markers).toEqual([{ id: "k_mine", frame: 12, name: "Bob's beat" }]);
    expect(lastLog(w.doc)).toMatchObject({ by: alice, kind: "human", summary: "reverted the agent's edit" });
    expect((await api(`/api/agent/runs/${r.body.id}/revert`, { method: "POST", as: alice })).status).toBe(409);
  });

  it("a viewer's run gets read-only tools and cannot edit", async () => {
    const cutId = await newCut("Viewer asks", "view");
    const w = await watch(cutId, alice);
    const fake = new FakeLlm(async (p, turn) => {
      if (turn === 0) {
        expect((p.tools as Tool[]).map((t) => t.name)).toEqual(["get_timeline", "get_media", "look_at_timeline", "look_at_media", "finish"]);
        expect(p.system as unknown as { text: string }[]).toEqual([expect.objectContaining({ text: expect.stringContaining("can only view this cut") })]);
        return reply([use("edit", { ops: [{ op: "delete", clips: ["c_a"] }] })]);
      }
      expect(lastToolResult(p)).toMatch(/can only view this cut/);
      return reply([say("You have view access, so I can't change it; Intro runs 0:00–0:03.")]);
    });
    llmMod.setAgentLlmForTests(fake);
    const r = await api<AgentRun>(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: carol, body: JSON.stringify({ prompt: "Delete the intro" }) });
    expect(r.status).toBe(201);
    expect(r.body.can_edit).toBe(false);
    const run = await finished(r.body.id, cutId);
    expect(run).toMatchObject({ status: "done", edits: 0, summary: "You have view access, so I can't change it; Intro runs 0:00–0:03." });
    expect(ydocToCutDoc(w.doc).clips).toHaveLength(2);
    // a viewer can't cancel someone else's run or revert
    expect((await api(`/api/agent/runs/${r.body.id}/revert`, { method: "POST", as: carol })).status).toBe(403);
  });

  it("queues a second request behind the running one, and cancel stops a run mid-stream", async () => {
    const cutId = await newCut("Queue and cancel");
    const w = await watch(cutId, alice);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fake = new FakeLlm(async (p, _turn, { signal }) => {
      const prompt = String(p.messages[0].content);
      if (prompt.includes("asks:\nthe first request")) {
        await gate;
        return reply([say("First done.")]);
      }
      // the second run streams until it is cancelled
      for (let i = 0; i < 400; i++) {
        if (signal.aborted) throw new Error("aborted");
        await sleep(25);
      }
      return reply([say("never")]);
    });
    llmMod.setAgentLlmForTests(fake);
    const a = await api<AgentRun>(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: alice, body: JSON.stringify({ prompt: "the first request" }) });
    const b = await api<AgentRun>(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: bob, body: JSON.stringify({ prompt: "the second request", model: "opus" }) });
    expect(b.body).toMatchObject({ status: "queued", queue_position: 0, model: "opus" });
    const list = await api<AgentRun[]>(`/api/cuts/${cutId}/agent/runs`, { as: alice });
    expect(list.body.map((x) => [x.id, x.status])).toEqual([
      [b.body.id, "queued"],
      [a.body.id, "running"],
    ]);
    const { readJobs } = await import("../../shared/ydoc");
    await until(() => readJobs(w.doc).find((j) => j.id === b.body.id && j.state === "queued"), "the queued job in the jobs map");
    release();
    await finished(a.body.id, cutId);
    await until(async () => (await api<AgentRun[]>(`/api/cuts/${cutId}/agent/runs`, { as: alice })).body.find((x) => x.id === b.body.id)?.status === "running", "the second run to start");
    // the run is marked running before its first model call (a gap a loaded box widens): wait for the call
    const second = await until(() => fake.calls.find((p) => String(p.messages[0].content).includes("the second request")), "the second run's first model call");
    expect(second.model).toBe("claude-opus-5-5");
    // carol (an editor through general access) may stop it; a stranger to the run without edit rights may not
    const c = await api<AgentRun>(`/api/agent/runs/${b.body.id}/cancel`, { method: "POST", as: carol });
    expect(c.status).toBe(200);
    expect(c.body.status).toBe("cancelled");
    await until(() => readChat(w.doc).find((m) => m.run_id === b.body.id && m.role === "agent" && m.status === "done"), "the stopped reply");
    expect(readChat(w.doc).find((m) => m.run_id === b.body.id && m.role === "agent")!.text).toMatch(/^Stopped by Carol/);
    await until(() => !w.agentNow(), "the agent to leave");
  });

  it("a last turn of only `finish` closes the reply with the summary (not the earlier narration)", async () => {
    const cutId = await newCut("Quiet finish");
    const w = await watch(cutId, alice);
    llmMod.setAgentLlmForTests(
      new FakeLlm(async (_p, turn) => {
        if (turn === 0) return reply([say("Good. Now the title over the intro."), use("edit", { ops: [{ op: "title", text: "Hi", duration: "1s", id: "c_hi" }] })]);
        return reply([use("finish", { summary: "Added a 1 s Hi title at the start." })]);
      }),
    );
    const r = await api<AgentRun>(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: alice, body: JSON.stringify({ prompt: "title it Hi" }) });
    expect(await finished(r.body.id, cutId)).toMatchObject({ status: "done", summary: "Added a 1 s Hi title at the start." });
    const m = await until(() => readChat(w.doc).find((x) => x.run_id === r.body.id && x.role === "agent" && x.status === "done"), "the reply");
    expect(m.text).toBe("Good. Now the title over the intro.\n\nAdded a 1 s Hi title at the start.");
    // a last turn that speaks keeps its own words (no summary appended)
    llmMod.setAgentLlmForTests(new FakeLlm(async () => reply([say("Intro is 3 s."), use("finish", { summary: "Answered: the intro is 3 s." })])));
    const q = await api<AgentRun>(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: alice, body: JSON.stringify({ prompt: "how long is the intro?" }) });
    await finished(q.body.id, cutId);
    const m2 = await until(() => readChat(w.doc).find((x) => x.run_id === q.body.id && x.role === "agent" && x.status === "done"), "the answer");
    expect(m2.text).toBe("Intro is 3 s.");
  });

  it("shutdown: abortAllRuns stops the working run (its chat message closes) and starts no queued run", async () => {
    const cutId = await newCut("Shutdown");
    const w = await watch(cutId, alice);
    const fake = new FakeLlm(async (_p, _turn, { signal, onText }) => {
      onText("Working on it");
      for (let i = 0; i < 400; i++) {
        if (signal.aborted) throw new Error("aborted");
        await sleep(25);
      }
      return reply([say("never")]);
    });
    llmMod.setAgentLlmForTests(fake);
    const a = await api<AgentRun>(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: alice, body: JSON.stringify({ prompt: "the long one" }) });
    const b = await api<AgentRun>(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: bob, body: JSON.stringify({ prompt: "waiting behind it" }) });
    expect(b.body.status).toBe("queued");
    await until(() => readChat(w.doc).find((m) => m.run_id === a.body.id && m.role === "agent" && m.status === "streaming"), "the streaming reply");
    const t0 = Date.now();
    runner.abortAllRuns();
    await runner.idleAgent(5000);
    expect(Date.now() - t0).toBeLessThan(4000);
    const { getAgentRun } = await import("../../server/agent/runs");
    expect(await getAgentRun(a.body.id)).toMatchObject({ status: "cancelled" });
    expect((await getAgentRun(b.body.id))?.status).toBe("queued"); // left for the next boot
    const m = await until(() => readChat(w.doc).find((x) => x.run_id === a.body.id && x.role === "agent" && x.status === "done"), "the closed reply");
    expect(m.text).toMatch(/Stopped by the server\./);
    expect(fake.calls).toHaveLength(1);
    // the next boot (here: resume) picks the queued run up
    runner.abortAllRuns({ resume: true });
    llmMod.setAgentLlmForTests(new FakeLlm(async () => reply([say("Picked up after the restart.")])));
    runner.kick(cutId);
    expect(await finished(b.body.id, cutId)).toMatchObject({ status: "done", summary: "Picked up after the restart." });
  });

  it("stops at the step limit, and fails clearly when the gateway is unreachable", async () => {
    const cutId = await newCut("Limits");
    const w = await watch(cutId, alice);
    runner.agentTuning.maxSteps = 3;
    llmMod.setAgentLlmForTests(new FakeLlm(async () => reply([use("get_media", {})])));
    const r = await api<AgentRun>(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: alice, body: JSON.stringify({ prompt: "loop forever" }) });
    const run = await finished(r.body.id, cutId);
    expect(run).toMatchObject({ status: "failed", steps: 3, error: expect.stringMatching(/limit of 3 tool steps/) });
    expect(readChat(w.doc).filter((m) => m.run_id === r.body.id && m.role === "tool")).toHaveLength(3);

    // no fake: the real client against a gateway that refuses connections
    llmMod.setAgentLlmForTests(null);
    const { config } = await import("../../server/config");
    const llm = config.llm as unknown as Record<string, string>;
    const saved = { ...llm };
    Object.assign(llm, { anthropicBaseUrl: "http://127.0.0.1:9", anthropicApiKey: "test-not-a-key" });
    try {
      const g = await api<AgentRun>(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: alice, body: JSON.stringify({ prompt: "hello?" }) });
      const failed = await finished(g.body.id, cutId);
      expect(failed).toMatchObject({ status: "failed", error: expect.stringMatching(/^Couldn't reach the AI model: couldn't reach the LLM gateway/) });
      const m = await until(() => readChat(w.doc).find((x) => x.run_id === g.body.id && x.role === "agent" && x.status === "error"), "the error reply");
      expect(m.text).toMatch(/I couldn't reach the AI model, so I stopped .* Nothing was changed\./);
      expect(m.text).not.toContain("test-not-a-key");
    } finally {
      Object.assign(llm, saved);
    }
  }, 30_000);

  it("validates requests: prompt, model, roles", async () => {
    const cutId = await newCut("Validation", "none" as "view");
    const { query } = await import("../../server/db");
    await query("update cuts set general_access = 'none' where id = $1", [cutId]);
    expect((await api(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: alice, body: JSON.stringify({ prompt: " " }) })).status).toBe(400);
    expect((await api(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: alice, body: JSON.stringify({ prompt: "hi", model: "gpt" }) })).status).toBe(400);
    expect((await api(`/api/cuts/${cutId}/agent/runs`, { method: "POST", as: bob, body: JSON.stringify({ prompt: "hi" }) })).status).toBe(404);
    expect((await api(`/api/cuts/${cutId}/agent/runs`, { as: bob })).status).toBe(404);
    expect((await api(`/api/agent/runs/00000000-0000-4000-8000-000000000000/cancel`, { method: "POST", as: alice })).status).toBe(404);
    expect((await api(`/api/cuts/${cutId}/agent/runs`, { method: "POST", body: JSON.stringify({ prompt: "hi" }), headers: { "content-type": "application/json" } })).status).toBe(401);
  });

  it("edits with the asker's live selection and playhead; revert dry-runs, names what it keeps, and says what it changed; via cli", async () => {
    const cutId = await newCut("Selection and revert");
    const w = await watch(cutId, bob); // bob: playhead 30, c_b selected
    const fake = new FakeLlm(async (p, turn) => {
      if (turn === 0) {
        const opening = p.messages[0].content as string;
        expect(opening).toMatch(/playhead is at frame 30 \(0:01\); selected: c_b/);
        // "playhead" with nothing under it on the sequence start is fine; "@selection" is bob's c_b
        return reply([use("edit", { ops: [{ op: "set_clip", clips: ["@selection"], volume: 0.3 }, { op: "add_marker", at: "playhead", name: "Here" }, { op: "trim", clip: "V1@0:01", edge: "end", by: "-0:01" }] })]);
      }
      expect(lastToolResult(p)).toMatch(/^Done/);
      return reply([use("finish", { summary: "Turned the selection down, marked the playhead, shortened Intro." })]);
    });
    llmMod.setAgentLlmForTests(fake);
    const run0 = await runner.startRun({ cutId, caller: { email: bob, name: "Bob", picture: null }, role: "editor", prompt: "turn the selected clip down and mark where I am", model: "sonnet", via: "cli" });
    expect(run0.via).toBe("cli");
    const run = await finished(run0.id, cutId);
    expect(run).toMatchObject({ status: "done", edits: 1, via: "cli" });
    expect(readChat(w.doc).find((m) => m.run_id === run0.id && m.role === "user")).toMatchObject({ data: { via: "cli" } });
    let live = normalizeDoc(ydocToCutDoc(w.doc));
    expect(clipById(live, "c_b")!.volume).toBe(0.3);
    expect(live.markers).toEqual([expect.objectContaining({ name: "Here", frame: 30 })]);
    expect(clipById(live, "c_a")!.out).toBe(60);

    // a dry run computes the revert on the live doc, writes and claims nothing
    const who = { email: alice, name: "Alice" };
    const dry = await runner.revertRun(run0.id, who, { dryRun: true });
    expect(dry).toMatchObject({ reverted_at: null, can_revert: true, kept: 0, kept_fields: [] });
    expect(dry.change).toMatch(/\S/);
    expect(normalizeDoc(ydocToCutDoc(w.doc))).toEqual(live);

    // bob turns c_b down further: the revert leaves that, and says so
    w.doc.transact(() => {
      applyCutDocToY(w.doc, { ...live, clips: live.clips.map((c) => (c.id === "c_b" ? { ...c, volume: 0.1 } : c)) });
      appendLog(w.doc, { by: bob, name: "Bob", summary: "changed a clip", kind: "human" });
    }, "local");
    await until(async () => (await import("../../server/collab")).readCutDoc(cutId).then((d) => d.clips.find((c) => c.id === "c_b")?.volume === 0.1), "bob's edit on the server");
    const dry2 = await runner.revertRun(run0.id, who, { dryRun: true });
    expect(dry2.kept_fields).toEqual(["clip c_b volume"]);
    const done = await runner.revertRun(run0.id, who);
    expect(done).toMatchObject({ reverted_by: alice, can_revert: false, kept: 1, kept_fields: ["clip c_b volume"] });
    expect(done.change).toBe(dry2.change);
    await until(() => normalizeDoc(ydocToCutDoc(w.doc)).markers.length === 0, "the revert to reach the watcher");
    live = normalizeDoc(ydocToCutDoc(w.doc));
    expect(clipById(live, "c_b")!.volume).toBe(0.1);
    expect(clipById(live, "c_a")!.out).toBe(90);
    await expect(runner.revertRun(run0.id, who, { dryRun: true })).rejects.toMatchObject({ status: 409 });
  });
});
