/**
 * People's agents in a live cut, end to end: a browser has the cut open; an agent calls /mcp with
 * its owner's personal key ("phi on my laptop"): the browser sees one more participant (kind agent,
 * the owner's email, "Felipe's agent", the key's client, a non-orange colour) at the first frame
 * its edit changed with the clips it touched; cut_frame moves it to the frame it looked at; the
 * CLI (x-ocl-client) is the same participant; cut_presence lists it with `this_key`; it leaves
 * `lingerMs` after the last call, and at once when the key is revoked. A dev identity's call
 * shows nobody. Postgres (skipped without DATABASE_URL).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { normalizeAwareness, EXTERNAL_AGENT_COLORS, type AwarenessState, type CreateApiKeyResponse } from "../../shared/protocol";
import type { Media } from "../../shared/protocol";
import { readLog } from "../../shared/ydoc";
import { keyTag } from "../../server/auth";
import { clip, doc, media } from "../model/helpers";
import { apiClient, createCut, openClient, people, sleep, startServer, waitFor, type TestServer } from "./collab-helpers";

const DB = !!process.env.DATABASE_URL;
const JPEG = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");

describe.skipIf(!DB)("people's agents in a live cut (Postgres)", () => {
  let srv: TestServer;
  let api: ReturnType<typeof apiClient>;
  const { at } = people("ap");
  const felipe = at("felipe");
  let key = "";
  let keyId = "";

  beforeAll(async () => {
    srv = await startServer();
    api = apiClient(srv.base);
    const { setMediaServicesForTests } = await import("../../server/services");
    setMediaServicesForTests({
      listCutMedia: async () => [media("m_a", { name: "Interview.mp4" })] as unknown as Media[],
      renderFrameJpeg: async () => JPEG,
      mediaFrameJpeg: async () => JPEG,
      startRender: async () => {
        throw new Error("no renders here");
      },
      getRender: async () => null,
    });
    const made = await api<CreateApiKeyResponse>("/api/keys", { as: felipe, body: { name: "phi on my laptop" } });
    expect(made.status).toBe(201);
    key = made.body.secret;
    keyId = made.body.key.id;
  });

  afterEach(async () => {
    const { agentPresenceTuning, resetAgentPresenceForTests } = await import("../../server/capabilities/presence");
    resetAgentPresenceForTests();
    agentPresenceTuning.lingerMs = 25_000;
  });

  afterAll(async () => {
    const { setMediaServicesForTests } = await import("../../server/services");
    setMediaServicesForTests(null);
    await srv?.close();
  });

  let rpcId = 1;
  const call = async (name: string, args: Record<string, unknown>, headers: Record<string, string> = { authorization: `Bearer ${key}` }) => {
    const r = await fetch(`${srv.base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { result: { isError?: boolean; structuredContent?: any } };
    expect(j.result.isError, JSON.stringify(j.result.structuredContent)).toBeFalsy();
    return j.result.structuredContent;
  };
  const agentsIn = (c: ReturnType<typeof openClient>) =>
    [...c.provider.awareness!.getStates().values()].map((s) => normalizeAwareness(s)).filter((s): s is AwarenessState => s?.user.kind === "agent");

  it("an MCP edit shows the key's agent in the open cut, where it edited, and cut_presence lists it", async () => {
    const cut = await createCut(api, felipe, "Agent presence live", doc([clip({ id: "c_a", start: 0, in: 0, out: 90, name: "Intro" }), clip({ id: "c_b", start: 90, in: 0, out: 90, name: "Broll" })]));
    const browser = openClient(srv.base, felipe, cut.id);
    await browser.synced;
    browser.present({ frame: 10 });

    await call("cut_edit", { cut: cut.id, ops: [{ op: "trim", clip: "c_b", duration: 60 }] });
    const [agent] = await waitFor(() => (agentsIn(browser).length ? agentsIn(browser) : null), 3000, "the agent in the browser");
    expect(agent.user).toMatchObject({ email: felipe, name: "Felipe's agent", kind: "agent" });
    expect(agent.agent).toMatchObject({ client: "phi on my laptop", via: "mcp" });
    expect(EXTERNAL_AGENT_COLORS).toContain(agent.user.color as never);
    await waitFor(() => agentsIn(browser)[0]?.frame === 150, 3000, "the agent at the trim point");
    expect(agentsIn(browser)[0]).toMatchObject({ selection: ["c_b"], tool: "editing" });
    // its activity entry names the key (the editor toasts it as the agent's), as its presence does
    const entry = readLog(browser.doc).find((e) => e.summary.endsWith("(via MCP)"));
    expect(entry).toMatchObject({ by: felipe, kind: "human", agent_key: keyTag(keyId) });
    expect(agent.agent?.key).toBe(keyTag(keyId));

    await call("cut_frame", { cut: cut.id, at: 42 });
    await waitFor(() => agentsIn(browser)[0]?.frame === 42 && agentsIn(browser)[0]?.tool === "looking", 3000, "the agent looking at 42");

    // the CLI with the same key is the same participant
    await call("cut_get", { cut: cut.id, detail: "summary" }, { authorization: `Bearer ${key}`, "x-ocl-client": "ocl/0.3.1" });
    await waitFor(() => agentsIn(browser)[0]?.agent?.via === "cli", 3000, "via cli");
    expect(agentsIn(browser)).toHaveLength(1);

    const who = await call("cut_presence", { cut: cut.id });
    const rows = who.people as { name: string; kind: string; me: boolean; this_key?: boolean; frame: number; via?: string; client?: string; doing?: string }[];
    expect(rows.find((r) => r.kind === "human")).toMatchObject({ me: true, frame: 10 });
    expect(rows.find((r) => r.kind === "agent")).toMatchObject({ name: "Felipe's agent · phi on my laptop", this_key: true, frame: 42, via: "mcp", client: "phi on my laptop", doing: "checking who is here" });

    // the browser's playhead is still the owner's, not the agent's ("playhead" refs)
    const look = await call("cut_frame", { cut: cut.id, at: "playhead" });
    expect(look.frame).toBe(10);
    browser.destroy();
  });

  it("leaves lingerMs after the last call; a revoked key's agent leaves at once; dev identities show nobody", async () => {
    const { agentPresenceTuning } = await import("../../server/capabilities/presence");
    agentPresenceTuning.lingerMs = 300;
    const cut = await createCut(api, felipe, "Agent presence linger");
    const browser = openClient(srv.base, felipe, cut.id);
    await browser.synced;
    await call("cut_get", { cut: cut.id, detail: "summary" }, { "x-dev-user": felipe });
    await sleep(150);
    expect(agentsIn(browser)).toHaveLength(0);

    await call("cut_get", { cut: cut.id, detail: "summary" });
    await waitFor(() => agentsIn(browser).length === 1, 3000, "the agent arrives");
    await waitFor(() => agentsIn(browser).length === 0, 3000, "the agent leaves after the linger");

    agentPresenceTuning.lingerMs = 25_000;
    await call("cut_get", { cut: cut.id, detail: "summary" });
    await waitFor(() => agentsIn(browser).length === 1, 3000, "the agent is back");
    expect((await api(`/api/keys/${keyId}`, { method: "DELETE", as: felipe })).status).toBe(204);
    await waitFor(() => agentsIn(browser).length === 0, 3000, "the revoked key's agent leaves");
    browser.destroy();
  });

  it("someone removed from a cut takes their agent with them", async () => {
    const maya = at("maya");
    const made = await api<CreateApiKeyResponse>("/api/keys", { as: maya, body: { name: "Claude Code" } });
    const cut = await createCut(api, felipe, "Agent presence access");
    expect((await api(`/api/cuts/${cut.id}/members`, { method: "PUT", as: felipe, body: { members: [{ email: maya, role: "editor" }] } })).status).toBe(200);
    await api(`/api/cuts/${cut.id}`, { method: "PATCH", as: felipe, body: { general_access: "none" } });
    const browser = openClient(srv.base, felipe, cut.id);
    await browser.synced;
    await call("cut_get", { cut: cut.id, detail: "summary" }, { authorization: `Bearer ${made.body.secret}` });
    await waitFor(() => agentsIn(browser).some((s) => s.user.email === maya), 3000, "Maya's agent arrives");
    expect(agentsIn(browser).find((s) => s.user.email === maya)?.agent?.client).toBe("Claude Code");
    expect((await api(`/api/cuts/${cut.id}/members/${encodeURIComponent(maya)}`, { method: "DELETE", as: felipe })).status).toBe(204);
    await waitFor(() => !agentsIn(browser).some((s) => s.user.email === maya), 3000, "Maya's agent leaves with her");
    browser.destroy();
  });
});
