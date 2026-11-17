/**
 * Live collaboration: Hocuspocus on the app's own HTTP server at `/collab` (ws, noServer
 * upgrade), one Y.Doc per cut (document name `cut:<uuid>`, layout in shared/ydoc.ts).
 *
 * - Auth: the upgrade request is resolved like any HTTP request (SSO headers, `ocl_` keys,
 *   `?as=` in dev); `onAuthenticate` checks the caller's role on the cut and makes viewers
 *   read-only. Unauthenticated upgrades get a 401 before the socket opens.
 * - Persistence: `ydocs` (full state as one update), debounced (COLLAB_STORE_DEBOUNCE_MS) via
 *   @hocuspocus/extension-database; a store also refreshes the cut's list cache (updated_at,
 *   duration) when the timeline changed.
 * - New/empty docs are seeded from the model's `emptyDoc()` (or the doc given at create time).
 *
 * Helpers for other server modules (always use these; never write ydocs yourself):
 *   withCutDoc(cutId, origin, ydoc => …)   transact on the live doc: broadcast + persisted
 *   writeCutDoc(cutId, next, origin, summary)  replace the timeline (repair, minimal diff, log)
 *   readCutDoc(cutId)                       the timeline JSON (memory if loaded, else the DB)
 *   readCutYDoc(cutId)                      a detached Y.Doc snapshot (log, chat, jobs, info)
 *   setJob / removeJob / appendChat / updateChat / setCutInfo   server-written Y.Doc parts
 *   seedCutState(cutId, doc, info)          create-time state (routes/cuts.ts)
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { Database } from "@hocuspocus/extension-database";
import { Hocuspocus, type onAuthenticatePayload, type onLoadDocumentPayload, type storePayload } from "@hocuspocus/server";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import * as Y from "yjs";
import { emptyDoc, sequenceDuration } from "../shared/model/doc";
import type { CutDoc } from "../shared/model/types";
import { COLLAB_PATH, cutDocName, parseCutDocName, type ChatMessage, type CutInfo, type JobState, type LogEntry } from "../shared/protocol/collab";
import { roleCanEdit, type Role } from "../shared/protocol/cuts";
import type { ParticipantKind } from "../shared/protocol/awareness";
import * as yd from "../shared/ydoc";
import { cutAccess } from "./access";
import { resolveCaller, type Caller } from "./auth";
import { config } from "./config";
import { maybeOne, query } from "./db";

/** who a server-side write is attributed to (log entries, transaction context) */
export interface ServerOrigin {
  /** email of the writer (a person, or AGENT_PERSON.email for agents) */
  by: string;
  name: string;
  kind: ParticipantKind;
  /** agents: the person who asked */
  on_behalf_of?: string | null;
  run_id?: string | null;
}

/** the system writer (jobs, info, seeding) */
export const SYSTEM_ORIGIN: ServerOrigin = { by: "system@orb-cut-lite", name: "Orb Cut Lite", kind: "agent" };

/** Hocuspocus connection context */
export interface CollabContext {
  user?: Caller;
  role?: Role;
  cutId?: string;
  /** set on direct (server) connections */
  server?: ServerOrigin;
}

// ---------------------------------------------------------------- persistence

async function fetchState(name: string): Promise<Uint8Array | null> {
  const row = await maybeOne<{ state: Buffer }>("select state from ydocs where name = $1", [name]);
  return row ? new Uint8Array(row.state) : null;
}

/** last stored timeline JSON per document: only a real timeline change bumps cuts.updated_at */
const lastTimeline = new Map<string, string>();

async function storeState(name: string, state: Uint8Array, doc: Y.Doc | null): Promise<void> {
  await query(
    `insert into ydocs (name, state, updated_at) values ($1, $2, now())
     on conflict (name) do update set state = excluded.state, updated_at = now()`,
    [name, Buffer.from(state)],
  );
  const cutId = parseCutDocName(name);
  if (!cutId || !doc) return;
  const timeline = yd.ydocToCutDoc(doc);
  const json = JSON.stringify(timeline);
  if (lastTimeline.get(name) === json) return;
  const first = !lastTimeline.has(name);
  lastTimeline.set(name, json);
  let duration: number | null = null;
  try {
    duration = sequenceDuration(timeline);
  } catch {
    /* malformed doc: leave the cache */
  }
  // the first store after a (re)load only refreshes the cache; later ones are edits
  await query(`update cuts set duration_frames = $2, fps = $3${first ? "" : ", updated_at = now()"} where id = $1`, [cutId, duration, typeof timeline.fps === "number" ? timeline.fps : null]);
}

/** Write the initial state of a new cut (no-op when it already has one). */
export async function seedCutState(cutId: string, doc: CutDoc, info: CutInfo): Promise<void> {
  const y = new Y.Doc();
  yd.initYDoc(y, doc, { info });
  await query(`insert into ydocs (name, state) values ($1, $2) on conflict (name) do nothing`, [cutDocName(cutId), Buffer.from(Y.encodeStateAsUpdate(y))]);
  y.destroy();
}

// ---------------------------------------------------------------- the Hocuspocus instance

let instance: Hocuspocus<CollabContext> | null = null;

export function collab(): Hocuspocus<CollabContext> {
  if (instance) return instance;
  instance = new Hocuspocus<CollabContext>({
    name: "orb-cut-lite",
    quiet: true,
    debounce: config.collab.storeDebounceMs,
    maxDebounce: config.collab.storeMaxDebounceMs,
    timeout: config.collab.timeoutMs,
    extensions: [
      new Database({
        fetch: async ({ documentName }) => fetchState(documentName),
        store: async ({ documentName, state, document }: storePayload) => storeState(documentName, new Uint8Array(state), document),
      }),
    ],

    async onAuthenticate(data: onAuthenticatePayload<CollabContext>) {
      const cutId = parseCutDocName(data.documentName);
      if (!cutId) throw new Error("Unknown document.");
      const user = data.context.user ?? (await resolveCaller(data.requestHeaders, new URL(data.request.url)));
      if (!user) throw new Error("Sign in to open this cut.");
      const access = await cutAccess(cutId, user.email);
      if (!access) throw new Error("No such cut.");
      if (!roleCanEdit(access.role)) data.connectionConfig.readOnly = true;
      data.context.user = user;
      data.context.role = access.role;
      data.context.cutId = cutId;
      return { user, role: access.role, cutId };
    },

    // runs after the Database extension applied the stored state
    async onLoadDocument({ document, documentName }: onLoadDocumentPayload<CollabContext>) {
      if (yd.isYDocInitialized(document)) return;
      const cutId = parseCutDocName(documentName);
      if (!cutId) return;
      const cut = await maybeOne<{ name: string; description: string }>("select name, description from cuts where id = $1", [cutId]);
      yd.initYDoc(document, emptyDoc(), { info: cut ? { name: cut.name, description: cut.description } : undefined });
      // updates made while loading are neither broadcast nor stored: persist the seed now
      await storeState(documentName, Y.encodeStateAsUpdate(document), document);
    },

    async afterUnloadDocument({ documentName }) {
      lastTimeline.delete(documentName);
    },
  });
  return instance;
}

// ---------------------------------------------------------------- WebSocket upgrade (/collab)

let wss: WebSocketServer | null = null;
const PING_MS = 25_000;

function nodeHeaders(req: IncomingMessage): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) h.append(k, x);
    else h.set(k, v);
  }
  return h;
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** true when this upgrade is for us (`/collab` or `/collab/...`) */
export function isCollabUpgrade(req: IncomingMessage): boolean {
  const path = (req.url ?? "").split("?")[0];
  return path === COLLAB_PATH || path.startsWith(`${COLLAB_PATH}/`);
}

/** handle an HTTP upgrade for /collab: authenticate, then hand the socket to Hocuspocus */
export async function handleCollabUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const headers = nodeHeaders(req);
  const caller = await resolveCaller(headers, url);
  if (!caller) return reject(socket, 401, "Unauthorized");
  wss ??= new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
    const request = new Request(url.toString(), { headers });
    const conn = collab().handleConnection(ws, request, { user: caller });
    const ping = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.ping();
    }, PING_MS);
    ws.on("message", (data: RawData) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      conn.handleMessage(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    });
    ws.on("pong", () => conn.touch());
    ws.on("close", (code: number, reason: Buffer) => {
      clearInterval(ping);
      conn.handleClose({ code, reason: reason.toString() });
    });
    ws.on("error", (err) => console.warn("[collab] socket error:", err.message));
  });
}

// ---------------------------------------------------------------- helpers for server modules

/**
 * Run `fn` on the live Y.Doc of a cut inside one transaction attributed to `origin`. Whatever it
 * writes reaches every connected client and is persisted (immediately by default; `persist:
 * "debounced"` for chatty writers such as job progress). `fn` is synchronous (a Y transaction);
 * do async work before or after. The caller checks access first.
 */
export async function withCutDoc<T>(cutId: string, origin: ServerOrigin, fn: (ydoc: Y.Doc) => T, opts: { persist?: "now" | "debounced" } = {}): Promise<T> {
  const conn = await collab().openDirectConnection(cutDocName(cutId), { server: origin, cutId });
  try {
    let out: T | undefined;
    await conn.transact((doc) => {
      out = fn(doc);
    });
    return out as T;
  } finally {
    await conn.disconnect({ unloadImmediately: opts.persist !== "debounced" });
  }
}

/** the log entry for a write by `origin` */
export function logEntryFor(origin: ServerOrigin, summary: string): Omit<LogEntry, "id" | "at"> {
  return { by: origin.by, name: origin.name, summary, kind: origin.kind, on_behalf_of: origin.on_behalf_of ?? null, run_id: origin.run_id ?? null };
}

/**
 * Replace the cut's timeline with `next` the way every writer must: repaired if invalid,
 * minimal diff, one activity-log entry (`summary`), one transaction. Returns the doc as written.
 */
export async function writeCutDoc(cutId: string, next: CutDoc, origin: ServerOrigin, summary: string): Promise<ReturnType<typeof yd.commitCutDoc>> {
  return withCutDoc(cutId, origin, (ydoc) => yd.commitCutDoc(ydoc, next, { origin, log: logEntryFor(origin, summary) }));
}

/** the cut's timeline JSON: from memory when the doc is open, else from the stored state */
export async function readCutDoc(cutId: string): Promise<CutDoc> {
  const name = cutDocName(cutId);
  const loaded = instance?.documents.get(name);
  if (loaded && !loaded.isLoading) return yd.ydocToCutDoc(loaded);
  const y = await readCutYDoc(cutId);
  const doc = yd.isYDocInitialized(y) ? yd.ydocToCutDoc(y) : emptyDoc();
  y.destroy();
  return doc;
}

/** a detached copy of the cut's Y.Doc (read log/chat/jobs/info; writes to it go nowhere) */
export async function readCutYDoc(cutId: string): Promise<Y.Doc> {
  const name = cutDocName(cutId);
  const y = new Y.Doc();
  const loaded = instance?.documents.get(name);
  if (loaded && !loaded.isLoading) Y.applyUpdate(y, Y.encodeStateAsUpdate(loaded));
  else {
    const state = await fetchState(name);
    if (state) Y.applyUpdate(y, state);
  }
  return y;
}

/** publish a job's live state (render/media/agent progress) into the cut's `jobs` map */
export async function setJob(cutId: string, job: JobState): Promise<void> {
  await withCutDoc(cutId, SYSTEM_ORIGIN, (y) => yd.setJob(y, job), { persist: job.state === "running" || job.state === "queued" ? "debounced" : "now" });
}

export async function removeJob(cutId: string, jobId: string): Promise<void> {
  await withCutDoc(cutId, SYSTEM_ORIGIN, (y) => yd.deleteJob(y, jobId));
}

/** append a message to the cut's agent chat */
export async function appendChat(cutId: string, msg: Omit<ChatMessage, "id" | "at"> & Partial<Pick<ChatMessage, "id" | "at">>): Promise<ChatMessage> {
  return withCutDoc(cutId, SYSTEM_ORIGIN, (y) => yd.appendChat(y, msg));
}

/** patch a chat message (streaming text, status) */
export async function updateChat(cutId: string, id: string, patch: Partial<Omit<ChatMessage, "id">>, opts: { persist?: "now" | "debounced" } = {}): Promise<boolean> {
  return withCutDoc(cutId, SYSTEM_ORIGIN, (y) => yd.updateChat(y, id, patch), opts);
}

/** mirror a rename into the live doc (`info`) */
export async function setCutInfo(cutId: string, info: Partial<CutInfo>): Promise<void> {
  await withCutDoc(cutId, SYSTEM_ORIGIN, (y) => yd.setInfo(y, { ...info, updated_at: new Date().toISOString() }));
}

/** people connected to a cut right now (awareness states of the loaded doc) */
export function presenceOf(cutId: string): unknown[] {
  const doc = instance?.documents.get(cutDocName(cutId));
  if (!doc) return [];
  return [...doc.awareness.getStates().values()];
}

/** shutdown: persist what is pending and close sockets */
export async function closeCollab(): Promise<void> {
  if (!instance) return;
  instance.flushPendingStores();
  instance.closeConnections();
  wss?.close();
  // give the flushed stores a moment to reach the database
  await new Promise((r) => setTimeout(r, 300));
}
