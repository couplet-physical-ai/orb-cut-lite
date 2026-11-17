/**
 * OPT-IN live smoke run of the agent against the real LLM gateway (LIVE_LLM=1, plus
 * DATABASE_URL, ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY in the environment; never committed or
 * logged). Media services are faked (a plain frame image), the cut is a two-clip fixture, and a
 * live /collab client watches the edits land. Writes what happened to
 * $LIVE_LLM_REPORT (default /tmp/ocl-agent-live.json).
 */
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { clipById, normalizeDoc, type CutDoc, type CutMedia } from "../../shared/model";
import type { AgentRun, Cut, Media } from "../../shared/protocol";
import { readChat, readLog, ydocToCutDoc } from "../../shared/ydoc";
import { clip, doc, media } from "../model/helpers";

const LIVE = process.env.LIVE_LLM === "1" && !!process.env.DATABASE_URL && !!process.env.ANTHROPIC_BASE_URL && !!process.env.ANTHROPIC_API_KEY;
// a 160×90 slate-blue JPEG (ffmpeg color source): a real image the model can look at
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACBAQExATFhYWFhYWGhgaGxsbGhoaGhsbGx0dHSIiIh0dHRsbHR0gICIiJSYlIyMiIyYmKCgoMDAuLjg4OkVFU//EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAABBABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAFoAoAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIABWkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAf//Z",
  "base64",
);
const MEDIA: CutMedia[] = [media("m_a", { name: "Interview.mp4" }), media("m_b", { name: "Broll.mp4" })];

function fixture(): CutDoc {
  return doc([clip({ id: "c_a", start: 0, media: "m_a", in: 0, out: 90, name: "Interview" }), clip({ id: "c_b", start: 90, media: "m_b", in: 30, out: 150, name: "Broll" })]);
}

describe.skipIf(!LIVE)("agent live smoke (real gateway)", () => {
  let base = "";
  let server: Server;
  const tag = `live${Date.now().toString(36)}`;
  const alice = `alice.${tag}@exowatt.com`;

  beforeAll(async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    const { createApp } = await import("../../server/app");
    const { handleCollabUpgrade, isCollabUpgrade } = await import("../../server/collab");
    const app = createApp();
    const { setMediaServicesForTests } = await import("../../server/services");
    setMediaServicesForTests({
      listCutMedia: async () => MEDIA as unknown as Media[],
      renderFrameJpeg: async () => JPEG,
      mediaFrameJpeg: async () => JPEG,
      startRender: async () => {
        throw new Error("no renders in the smoke run");
      },
      getRender: async () => null,
    });
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve()) as Server;
    });
    server.on("upgrade", (req, socket, head) => (isCollabUpgrade(req) ? void handleCollabUpgrade(req, socket, head) : socket.destroy()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    const { idleAgent } = await import("../../server/agent/runner");
    await idleAgent();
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

  it("adds a 2 s title and a dip to black between the two clips", async () => {
    const h = { "x-dev-user": alice, "content-type": "application/json" };
    const cut = (await (await fetch(`${base}/api/cuts`, { method: "POST", headers: h, body: JSON.stringify({ name: "Live smoke", doc: fixture() }) })).json()) as Cut;
    const ydoc = new Y.Doc();
    const provider = new HocuspocusProvider({ url: `${base.replace("http", "ws")}/collab?as=${encodeURIComponent(alice)}`, name: `cut:${cut.id}`, document: ydoc, WebSocketPolyfill: WebSocket } as never);
    await new Promise<void>((resolve) => provider.on("synced", () => resolve()));
    let agentSeen = false;
    provider.awareness?.on("change", () => {
      for (const s of provider.awareness!.getStates().values()) if ((s as { user?: { kind?: string } }).user?.kind === "agent") agentSeen = true;
    });
    const t0 = Date.now();
    const started = (await (
      await fetch(`${base}/api/cuts/${cut.id}/agent/runs`, { method: "POST", headers: h, body: JSON.stringify({ prompt: 'add a title "Hello" for the first 2 seconds and a dip to black between the two clips' }) })
    ).json()) as AgentRun;
    let run: AgentRun | undefined;
    for (let i = 0; i < 600; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const runs = (await (await fetch(`${base}/api/cuts/${cut.id}/agent/runs`, { headers: h })).json()) as AgentRun[];
      run = runs.find((r) => r.id === started.id);
      if (run && ["done", "failed", "cancelled"].includes(run.status)) break;
    }
    const live = normalizeDoc(ydocToCutDoc(ydoc));
    const chat = readChat(ydoc).filter((m) => m.run_id === started.id);
    const report = {
      seconds: Math.round((Date.now() - t0) / 100) / 10,
      run,
      agent_seen_in_awareness: agentSeen,
      log: readLog(ydoc).filter((e) => e.run_id === started.id),
      chat: chat.map((m) => ({ role: m.role, tool: m.tool ?? null, status: m.status, text: m.text })),
      clips: live.clips.map((c) => ({ id: c.id, track: c.track, start: c.start, in: c.in, out: c.out, media: c.media, generator: c.generator, transition_in: c.transition_in })),
    };
    writeFileSync(process.env.LIVE_LLM_REPORT || "/tmp/ocl-agent-live.json", JSON.stringify(report, null, 2));
    provider.destroy();
    expect(run?.status).toBe("done");
    const title = live.clips.find((c) => (c.generator as { kind?: string } | null)?.kind === "title");
    expect(title).toMatchObject({ start: 0 });
    expect(title!.out - title!.in).toBe(60);
    const incoming = [...live.clips].filter((c) => c.track === "t_v1").sort((a, b) => a.start - b.start)[1];
    expect(clipById(live, incoming.id)?.transition_in?.kind).toBe("dip_black");
    expect(agentSeen).toBe(true);
  }, 300_000);
});
