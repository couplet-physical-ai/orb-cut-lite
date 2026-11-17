/**
 * The HTTP API (foundation endpoints, stubs, auth) and the live /collab socket end to end, on a
 * real Postgres. Skipped without DATABASE_URL (native Postgres only; see CLAUDE.md).
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { applyEdit, moveClips, normalizeDoc } from "../../shared/model";
import { ENDPOINTS, type Cut, type CutDocResponse, type CutSummary } from "../../shared/protocol";
import { appendLog, applyCutDocToY, lastLog, readInfo, ydocToCutDoc } from "../../shared/ydoc";
import { threeClips } from "../model/helpers";

const DB = !!process.env.DATABASE_URL;

describe.skipIf(!DB)("api + collab (Postgres)", () => {
  let base = "";
  let server: Server;
  let app: Awaited<ReturnType<typeof import("../../server/app")["createApp"]>>;
  const tag = `t${Date.now().toString(36)}`;
  const alice = `alice.${tag}@exowatt.com`;
  const bob = `bob.${tag}@exowatt.com`;
  const as = (email: string) => ({ "x-dev-user": email, "content-type": "application/json" });

  beforeAll(async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    const { createApp } = await import("../../server/app");
    const { handleCollabUpgrade, isCollabUpgrade } = await import("../../server/collab");
    app = createApp();
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve()) as Server;
    });
    server.on("upgrade", (req, socket, head) => (isCollabUpgrade(req) ? void handleCollabUpgrade(req, socket, head) : socket.destroy()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    const { closeCollab } = await import("../../server/collab");
    const { closeDb } = await import("../../server/db");
    await closeCollab();
    if (server) await new Promise<void>((r) => server.close(() => r())); // unset when beforeAll failed
    await closeDb();
  });

  const api = async <T>(path: string, init: RequestInit & { as?: string } = {}): Promise<{ status: number; body: T }> => {
    const r = await fetch(base + path, { ...init, headers: { ...(init.as ? as(init.as) : {}), ...(init.headers as Record<string, string>) } });
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : null) as T };
  };

  it("health needs no auth; /api/me needs a caller", async () => {
    expect((await api("/api/health")).status).toBe(200);
    expect((await api("/api/me")).status).toBe(401);
    const me = await api<{ email: string; auth: string }>("/api/me", { as: alice });
    expect(me.body).toMatchObject({ email: alice, auth: "dev" });
  });

  it("creates, lists and opens a cut; seeds the live doc", async () => {
    const created = await api<Cut>("/api/cuts", { method: "POST", as: alice, body: JSON.stringify({ name: "Launch film", doc: threeClips() }) });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "Launch film", role: "owner", can_edit: true, collab: { path: "/collab", document: `cut:${created.body.id}` } });
    const mine = await api<CutSummary[]>("/api/cuts?scope=mine", { as: alice });
    expect(mine.body.map((c) => c.id)).toContain(created.body.id);
    // general_access defaults to 'edit': bob sees it under all, not under shared
    expect((await api<CutSummary[]>("/api/cuts?scope=all", { as: bob })).body.find((c) => c.id === created.body.id)?.role).toBe("editor");
    expect((await api<CutSummary[]>("/api/cuts?scope=shared", { as: bob })).body.map((c) => c.id)).not.toContain(created.body.id);
    const doc = await api<CutDocResponse>(`/api/cuts/${created.body.id}/doc`, { as: bob });
    expect(doc.body.doc.clips.map((c) => c.id)).toEqual(["c_a", "c_b", "c_c"]);
  });

  it("rejects invalid docs (422) and unknown cuts (404)", async () => {
    const bad = await api<{ detail: string; errors: unknown[] }>("/api/cuts", { method: "POST", as: alice, body: JSON.stringify({ name: "Bad", doc: { schema: "orb-cut/1", fps: 0 } }) });
    expect(bad.status).toBe(422);
    expect(bad.body.errors.length).toBeGreaterThan(0);
    expect((await api("/api/cuts/00000000-0000-4000-8000-000000000000", { as: alice })).status).toBe(404);
    expect((await api("/api/cuts/not-a-uuid", { as: alice })).status).toBe(404);
    expect((await api("/api/nope", { as: alice })).status).toBe(404);
  });

  it("registers every contract endpoint (real or 501 with {detail, code})", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    for (const e of ENDPOINTS) {
      const [method, path] = e.split(" ");
      const url = path.replace(/:[a-z]+/g, (k) => (k === ":email" ? "x%40exowatt.com" : k === ":n" ? "1" : id));
      const r = await fetch(base + url + (e === "GET /api/media/:mid/thumb" ? "?t=0" : ""), { method, headers: as(alice), body: ["POST", "PUT", "PATCH"].includes(method) ? "{}" : undefined });
      expect(r.status, e).not.toBe(405);
      if (r.status === 404) expect(((await r.json()) as { code?: string }).code, `${e} is not routed`).not.toBe("no_route");
      if (r.status === 501) expect(((await r.json()) as { code: string }).code).toBe("not_implemented");
    }
  });

  it("serves the /preview card without auth", async () => {
    const r = await fetch(`${base}/preview`);
    expect(r.status).toBe(200);
    expect(r.headers.get("x-frame-options")).toBeNull();
    expect(await r.text()).toContain("Orb Cut Lite");
  });

  it("two clients on /collab see each other's edits live; viewers are read-only", async () => {
    const created = await api<Cut>("/api/cuts", { method: "POST", as: alice, body: JSON.stringify({ name: "Live", doc: threeClips() }) });
    const id = created.body.id;
    const open = (email: string) => {
      const doc = new Y.Doc();
      const provider = new HocuspocusProvider({ url: `${base.replace("http", "ws")}/collab?as=${encodeURIComponent(email)}`, name: `cut:${id}`, document: doc, WebSocketPolyfill: WebSocket } as never);
      const synced = new Promise<string>((resolve, reject) => {
        let scope = "";
        provider.on("authenticated", (e: { scope: string }) => (scope = e.scope));
        provider.on("synced", () => resolve(scope));
        provider.on("authenticationFailed", (e: { reason: string }) => reject(new Error(e.reason)));
        setTimeout(() => reject(new Error("sync timeout")), 8000);
      });
      return { doc, provider, synced };
    };
    const a = open(alice);
    const b = open(bob);
    expect(await a.synced).toBe("read-write");
    await b.synced;
    expect(ydocToCutDoc(b.doc).clips).toHaveLength(3);
    expect(readInfo(b.doc).name).toBe("Live");

    // alice moves a clip; bob sees it
    const got = new Promise<void>((resolve) => {
      b.doc.on("afterTransaction", () => {
        if (ydocToCutDoc(b.doc).clips.find((c) => c.id === "c_c")?.start === 75) resolve();
      });
    });
    const t0 = Date.now();
    const cur = normalizeDoc(ydocToCutDoc(a.doc));
    a.doc.transact(() => {
      applyCutDocToY(a.doc, applyEdit(cur, moveClips(cur, ["c_c"], 15)!));
      appendLog(a.doc, { by: alice, name: "Alice", summary: "moved a clip", kind: "human" });
    }, "local");
    await got;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(lastLog(b.doc)?.summary).toBe("moved a clip");

    // the server reads the live state (from memory)
    const { readCutDoc } = await import("../../server/collab");
    expect((await readCutDoc(id)).clips.find((c) => c.id === "c_c")?.start).toBe(75);

    // a viewer (general_access view) connects read-only and cannot change the doc
    const { query } = await import("../../server/db");
    await query("update cuts set general_access = 'view' where id = $1", [id]);
    const carol = `carol.${tag}@exowatt.com`;
    const c = open(carol);
    expect(await c.synced).toBe("readonly");
    const before = JSON.stringify(ydocToCutDoc(a.doc));
    const cd = normalizeDoc(ydocToCutDoc(c.doc));
    applyCutDocToY(c.doc, applyEdit(cd, moveClips(cd, ["c_a"], 5)!));
    await new Promise((r) => setTimeout(r, 400));
    expect(JSON.stringify(ydocToCutDoc(a.doc))).toBe(before);

    for (const x of [a, b, c]) x.provider.destroy();
  });
});
