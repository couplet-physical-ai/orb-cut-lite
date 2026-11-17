/**
 * Shared harness for the collab-* server tests: a real server (createApp + node-server + the
 * /collab upgrade) on a random port, a JSON API client with dev identities, and Hocuspocus clients
 * that record what the server told them (auth scope, permission-denied, socket closes).
 * Native Postgres only (DATABASE_URL); the tests that use this skip without it.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { HocuspocusProvider } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";
import { applyEdit, normalizeDoc, type CutDoc, type Edit } from "../../shared/model";
import type { Cut } from "../../shared/protocol";
import { appendLog, applyCutDocToY, ydocToCutDoc } from "../../shared/ydoc";
import { budget } from "../time";

export interface TestServer {
  base: string;
  close(): Promise<void>;
}

export async function startServer(): Promise<TestServer> {
  const { migrate } = await import("../../server/migrate");
  await migrate({ log: () => {} });
  const { createApp } = await import("../../server/app");
  const { handleCollabUpgrade, isCollabUpgrade } = await import("../../server/collab");
  const app = createApp();
  let server!: Server;
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve()) as Server;
  });
  server.on("upgrade", (req, socket, head) => (isCollabUpgrade(req) ? void handleCollabUpgrade(req, socket, head) : socket.destroy()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    async close() {
      const { closeCollab } = await import("../../server/collab");
      const { closeDb } = await import("../../server/db");
      await closeCollab();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await closeDb();
    },
  };
}

/** unique people per test file run */
export function people(prefix: string) {
  const tag = `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const at = (name: string) => `${name}.${tag}@exowatt.com`;
  return { tag, at };
}

export type ApiResult<T> = { status: number; body: T };

export function apiClient(base: string) {
  return async function api<T = any>(path: string, init: { method?: string; as?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}): Promise<ApiResult<T>> {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (init.as) headers["x-dev-user"] = init.as;
    let body: string | undefined;
    if (init.raw !== undefined) body = init.raw;
    else if (init.body !== undefined) body = JSON.stringify(init.body);
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetch(base + path, { method: init.method ?? (body !== undefined ? "POST" : "GET"), headers, body });
    const text = await r.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: r.status, body: parsed as T };
  };
}

export async function createCut(api: ReturnType<typeof apiClient>, as: string, name: string, doc?: CutDoc): Promise<Cut> {
  const r = await api<Cut>("/api/cuts", { as, body: { name, ...(doc ? { doc } : {}) } });
  if (r.status !== 201) throw new Error(`create failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

export interface TestClient {
  email: string;
  doc: Y.Doc;
  provider: HocuspocusProvider;
  /** resolves with the auth scope ("read-write" | "readonly") once synced; rejects on denial */
  synced: Promise<string>;
  scopes: string[];
  denied: string[];
  closes: { code: number; reason: string }[];
  /** the timeline as this client sees it */
  timeline(): CutDoc;
  /** write a model edit + log entry like the web session does */
  edit(make: (doc: CutDoc) => Edit | null, summary: string, name?: string): void;
  /** write raw field changes (no model rules: a client's field-level write) + a log entry */
  set(mutate: (doc: CutDoc) => void, summary: string): void;
  /** set this client's awareness user (a real identity, like the web) and extra fields */
  present(fields?: Record<string, unknown>): void;
  destroy(): void;
}

export function openClient(base: string, email: string, cutId: string, opts: { name?: string; clientId?: number } = {}): TestClient {
  const doc = new Y.Doc();
  if (opts.clientId !== undefined) doc.clientID = opts.clientId;
  const scopes: string[] = [];
  const denied: string[] = [];
  const closes: { code: number; reason: string }[] = [];
  const provider = new HocuspocusProvider({
    url: `${base.replace("http", "ws")}/collab?as=${encodeURIComponent(email)}`,
    name: opts.name ?? `cut:${cutId}`,
    document: doc,
    WebSocketPolyfill: WebSocket,
    delay: 200,
    minDelay: 200,
    maxDelay: 1000,
  } as never);
  provider.on("authenticated", (e: { scope: string }) => scopes.push(e.scope));
  provider.on("authenticationFailed", (e: { reason: string }) => denied.push(e.reason));
  provider.on("close", (e: { event: { code: number; reason: string } }) => closes.push({ code: e.event?.code, reason: String(e.event?.reason ?? "") }));
  const synced = new Promise<string>((resolve, reject) => {
    provider.on("synced", () => resolve(scopes[scopes.length - 1] ?? ""));
    provider.on("authenticationFailed", (e: { reason: string }) => reject(new Error(e.reason)));
    setTimeout(() => reject(new Error("sync timeout")), budget(8000));
  });
  synced.catch(() => {});
  return {
    email,
    doc,
    provider,
    synced,
    scopes,
    denied,
    closes,
    timeline: () => ydocToCutDoc(doc),
    edit(make, summary, name) {
      const cur = normalizeDoc(ydocToCutDoc(doc));
      const e = make(cur);
      if (!e) throw new Error("edit is a no-op");
      doc.transact(() => {
        applyCutDocToY(doc, applyEdit(cur, e));
        appendLog(doc, { by: email, name: name ?? email.split(".")[0], summary, kind: "human" });
      }, "local");
    },
    set(mutate, summary) {
      const next = JSON.parse(JSON.stringify(normalizeDoc(ydocToCutDoc(doc)))) as CutDoc;
      mutate(next);
      doc.transact(() => {
        applyCutDocToY(doc, next);
        appendLog(doc, { by: email, name: email.split(".")[0], summary, kind: "human" });
      }, "local");
    },
    present(fields = {}) {
      provider.awareness!.setLocalState({ user: { email, name: email.split(".")[0], picture: null, color: "#5B8DEF", kind: "human" }, frame: 0, selection: [], playing: false, tool: null, view: "edit", ...fields });
    },
    destroy() {
      provider.destroy();
      doc.destroy();
    },
  };
}

/** poll until `pred` is truthy (returns its value) or fail after `timeoutMs` (scaled on slow machines, tests/time.ts) */
export async function waitFor<T>(pred: () => T | Promise<T>, timeoutMs = 4000, what = "condition", stepMs = 25): Promise<Exclude<T, null | undefined | false | 0 | "">> {
  const t0 = Date.now();
  for (;;) {
    const v = await pred();
    if (v) return v as Exclude<T, null | undefined | false | 0 | "">;
    if (Date.now() - t0 > budget(timeoutMs)) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
