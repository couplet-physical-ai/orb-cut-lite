/**
 * Live collaboration: Hocuspocus on the app's own HTTP server at `/collab` (ws, noServer
 * upgrade), one Y.Doc per cut (document name `cut:<uuid>`, layout in shared/ydoc.ts). The same
 * socket answers at `/api/collab` (`COLLAB_API_PATH`): the platform edge passes a personal key's
 * `Authorization: Bearer` past SSO only under /api, so the Mac app and scripts connect there;
 * everything below applies to both paths alike.
 *
 * - Origin: a browser upgrade from another site (`Origin` not this app's host, or `Sec-Fetch-Site`
 *   other than same-origin/none; server/http.ts `crossSiteReason`) gets a 403 before anything
 *   else: the SSO cookie of *.apps.exowatt.com must not let a sibling app open someone's cuts.
 *   Upgrades without an Origin (CLI, scripts) are not browsers and pass.
 * - Auth: the upgrade request is resolved like any HTTP request (SSO headers, `ocl_` keys,
 *   `?as=` in dev); unauthenticated upgrades get a 401 before the socket opens. `onAuthenticate`
 *   checks the caller's role on the cut (viewers are read-only) and refuses any document that is
 *   not `cut:<uuid>`.
 * - Live access: every connection is tracked per cut. Each incoming message re-checks the
 *   caller's role (cached `collabTuning.accessTtlMs`, 1 s), and the HTTP routes push changes at
 *   once (`refreshCutAccess`): a demoted person's connection turns read-only (the server re-sends
 *   `authenticated` with scope `readonly`); a person without access, or every connection of an
 *   archived cut (`closeCutConnections`), gets `permission-denied` and the socket closes
 *   (`COLLAB_CLOSE`, shared/protocol/collab.ts).
 * - Limits: one message over `COLLAB_LIMITS.maxUpdateBytes` (8 MB) closes the socket (1009); an
 *   update that would grow the stored doc past `maxDocBytes` (32 MB) closes it with 4413.
 * - Awareness: a browser can only speak for itself: `user` is rewritten to the connection's
 *   signed-in identity (`kind: "human"`), agent fields are dropped, and clientIDs owned by someone
 *   else's connection or by the server (`SERVER_CLIENT_ID_MIN`+) are ignored. Agents appear through
 *   `setServerPresence` only. One connection speaks for at most `AWARENESS_LIMITS.clientsPerConnection`
 *   (4) clientIDs, and a state over `AWARENESS_LIMITS.stateBytes` (4096 bytes of JSON) is dropped.
 * - Server-owned parts: `chat`, `jobs` and `info` are written by the server only. A client
 *   transaction that touches them is undone at once (a Y.UndoManager scoped to those parts, run as
 *   the system) and that connection is closed with `SERVER_OWNED_CLOSE` (1008, reconnectable: a
 *   browser re-sending server updates a crash lost looks exactly like this, and converges on
 *   reconnect); after `SERVER_OWNED_LIMIT.strikes` (3) such writes in `windowMs` (10 min) the
 *   person is shut out of that cut for the rest of the window (4403). Activity-log entries a
 *   connection adds are rewritten to its own identity (`by`, `name`, `kind: "human"`, no agent
 *   fields), non-entries it adds are removed, edits to existing entries are undone, and the log is
 *   trimmed to `LOG_CAP`.
 * - Keys: revoking an `ocl_` key closes every live connection it opened (`closeKeyConnections`,
 *   4403).
 * - Validation: after a client transaction that touched the timeline the server re-reads the doc;
 *   if field-level merging left it invalid, the deterministic repair (`repairCutDoc`) is written
 *   by the server only when no client is the repair leader (the lowest awareness clientID belongs
 *   to an editor's connection), or when that leader has not repaired it within
 *   `leaderGraceMs`. Both write the same values, so they never fight.
 * - Persistence: `ydocs` (full state as one update), debounced (COLLAB_STORE_DEBOUNCE_MS, at most
 *   COLLAB_STORE_MAX_DEBOUNCE_MS while changes keep coming) and immediately when the last
 *   connection leaves; a store refreshes the cut's list cache (updated_at, duration) when the
 *   timeline changed. A sweep unloads idle documents; `closeCollab` flushes everything.
 * - Versions (`cut_versions`, `snapshotCut`): when the timeline changed since the last version, a
 *   snapshot is taken `snapshotMs` (60 s) after the first change and whenever the last editor
 *   disconnects; summary = the distinct activity-log summaries since the last version, by = their
 *   most frequent author. The newest `keepVersions` (500) per cut are kept. Routes also write
 *   `manual` / `restore` / `import` versions; a `manual` / `restore` write and its version are one
 *   step under the cut's version lock (`writeCutDocVersion`), so an automatic snapshot coming due
 *   meanwhile never takes that change, and the timer the write armed is dropped.
 *
 * Helpers for other server modules (always use these; never write ydocs yourself):
 *   withCutDoc(cutId, origin, ydoc => …)   transact on the live doc: broadcast + persisted
 *   writeCutDoc(cutId, next, origin, summary)  replace the timeline (repair, minimal diff, log)
 *   readCutDoc(cutId)                       the timeline JSON (memory if loaded, else the DB)
 *   readCutYDoc(cutId)                      a detached Y.Doc snapshot (log, chat, jobs, info)
 *   setJob / removeJob / appendChat / updateChat / setCutInfo   server-written Y.Doc parts
 *   setServerPresence(cutId, key, state)    an agent's awareness (avatar, playhead), or null
 *   seedCutState(cutId, doc, info)          create-time state (routes/cuts.ts)
 *   snapshotCut / flushSnapshot             versions (routes/cuts.ts)
 *   writeCutDocVersion(cutId, next, origin, {kind, summary, by, ifVersion})  write + its manual/restore version
 *   refreshCutAccess / closeCutConnections  live role changes (routes/cuts.ts)
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { Database } from "@hocuspocus/extension-database";
import {
  Hocuspocus,
  OutgoingMessage,
  type Connection,
  type Document,
  type afterLoadDocumentPayload,
  type beforeHandleAwarenessPayload,
  type beforeHandleMessagePayload,
  type connectedPayload,
  type onAuthenticatePayload,
  type onChangePayload,
  type onDisconnectPayload,
  type onLoadDocumentPayload,
  type storePayload,
} from "@hocuspocus/server";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { emptyDoc, sequenceDuration } from "../shared/model/doc";
import type { CutDoc } from "../shared/model/types";
import { sanitizeClientAwareness, type ParticipantKind } from "../shared/protocol/awareness";
import {
  COLLAB_API_PATH,
  COLLAB_CLOSE,
  COLLAB_LIMITS,
  COLLAB_PATH,
  LOG_CAP,
  SERVER_CLIENT_ID_MIN,
  cutDocName,
  parseCutDocName,
  type ChatMessage,
  type CutInfo,
  type JobState,
  type LogEntry,
} from "../shared/protocol/collab";
import { roleCanEdit, type Role } from "../shared/protocol/cuts";
import * as yd from "../shared/ydoc";
import { cutAccess } from "./access";
import { resolveCaller, type Caller } from "./auth";
import { config } from "./config";
import { maybeOne, query } from "./db";
import { apiError, crossSiteReason } from "./http";

/** who a server-side write is attributed to (log entries, transaction context) */
export interface ServerOrigin {
  /** email of the writer (a person, or AGENT_PERSON.email for agents) */
  by: string;
  name: string;
  kind: ParticipantKind;
  /** agents: the person who asked */
  on_behalf_of?: string | null;
  run_id?: string | null;
  /** a person's agent through MCP / the CLI: the key's tag (auth.ts `keyTag`, its presence's `agent.key`) */
  agent_key?: string | null;
}

/** the system writer (jobs, info, seeding, merge repairs) */
export const SYSTEM_ORIGIN: ServerOrigin = { by: "system@orb-cut-lite", name: "Orb Cut Lite", kind: "agent" };

/** Hocuspocus connection context */
export interface CollabContext {
  user?: Caller;
  role?: Role;
  cutId?: string;
  /** set on direct (server) connections */
  server?: ServerOrigin;
  /** access was taken away: drop everything this connection still sends */
  revoked?: boolean;
}

type CollabConnection = Connection<CollabContext>;
type CloseSpec = { code: number; reason: string };

// ---------------------------------------------------------------- tuning

const envInt = (k: string, dflt: number): number => {
  const n = Number.parseInt((process.env[k] ?? "").trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};

/**
 * Knobs of the live layer (env, else the defaults). Mutable for tests (`setCollabTuning`); read
 * at use time, so a change applies to the next event.
 */
export const collabTuning = {
  /** one WebSocket message (COLLAB_MAX_UPDATE_BYTES) */
  maxUpdateBytes: envInt("COLLAB_MAX_UPDATE_BYTES", COLLAB_LIMITS.maxUpdateBytes),
  /** one stored Y.Doc (COLLAB_MAX_DOC_BYTES) */
  maxDocBytes: envInt("COLLAB_MAX_DOC_BYTES", COLLAB_LIMITS.maxDocBytes),
  /** a version is taken this long after the first unversioned timeline change (COLLAB_SNAPSHOT_MS) */
  snapshotMs: envInt("COLLAB_SNAPSHOT_MS", 60_000),
  /** versions kept per cut (COLLAB_KEEP_VERSIONS) */
  keepVersions: envInt("COLLAB_KEEP_VERSIONS", 500),
  /** a connection's role is re-read from the database at most this often (COLLAB_ACCESS_TTL_MS) */
  accessTtlMs: envInt("COLLAB_ACCESS_TTL_MS", 1000),
  /** validate the timeline this long after a client transaction touched it */
  validateDelayMs: envInt("COLLAB_VALIDATE_DELAY_MS", 150),
  /** how long a client repair leader gets to write the repair before the server does */
  leaderGraceMs: envInt("COLLAB_LEADER_GRACE_MS", 2000),
  /** idle-document sweep interval */
  sweepMs: envInt("COLLAB_SWEEP_MS", 60_000),
  /** server presence (agents) is re-announced this often (clients drop states after 30 s) */
  presenceRenewMs: 15_000,
};

export function setCollabTuning(patch: Partial<typeof collabTuning>): void {
  Object.assign(collabTuning, patch);
}

/** module state that a shutdown resets */
let shuttingDown = false;
/** set by `closeCollab({final: true})`: the process is exiting; nothing reopens the live layer */
let closedForGood = false;

/** awareness limits per client connection (M3: a viewer could otherwise flood every client) */
export const AWARENESS_LIMITS = {
  /** clientIDs one connection may speak for (a browser tab uses one) */
  clientsPerConnection: 4,
  /** bytes of one state's JSON */
  stateBytes: 4096,
};

/** a client wrote to `chat`, `jobs` or `info`: undone, socket closed (1008: the client may reconnect) */
export const SERVER_OWNED_CLOSE: CloseSpec = { code: 1008, reason: "Only the server writes the chat, jobs and cut info; that change was undone." };
/** the same person did it again and again: shut out of the cut for the rest of the window */
export const SERVER_OWNED_LOCKOUT: CloseSpec = { code: COLLAB_CLOSE.revoked.code, reason: "Too many changes to parts of this cut only the server writes; try again in a few minutes." };
/** how many server-owned writes per person and cut before the lockout, and over what window */
export const SERVER_OWNED_LIMIT = { strikes: 3, windowMs: 10 * 60_000 };
/** log entry fields only the server writes: a browser's entries lose them */
const SERVER_LOG_FIELDS = ["on_behalf_of", "run_id", "agent_key"] as const;

/** a revoked personal key's connections */
export const KEY_REVOKED_CLOSE: CloseSpec = { code: COLLAB_CLOSE.revoked.code, reason: "The personal key this connection used was revoked." };

// ---------------------------------------------------------------- persistence

async function fetchState(name: string): Promise<Uint8Array | null> {
  const row = await maybeOne<{ state: Buffer }>("select state from ydocs where name = $1", [name]);
  return row ? new Uint8Array(row.state) : null;
}

/** last stored timeline JSON per document: only a real timeline change bumps cuts.updated_at */
const lastTimeline = new Map<string, string>();
/** size of the stored state per loaded document (exact at load/store) */
const docBytes = new Map<string, number>();
/** bytes of updates applied since the last store (an upper bound of the growth) */
const growth = new Map<string, number>();
/** when each loaded document was last stored (ms) */
const storedAt = new Map<string, number>();

async function storeState(name: string, state: Uint8Array, doc: Y.Doc | null): Promise<void> {
  await query(
    `insert into ydocs (name, state, updated_at) values ($1, $2, now())
     on conflict (name) do update set state = excluded.state, updated_at = now()`,
    [name, Buffer.from(state)],
  );
  docBytes.set(name, state.byteLength);
  growth.set(name, 0);
  storedAt.set(name, Date.now());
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

// ---------------------------------------------------------------- versions

export type VersionKind = "auto" | "manual" | "restore" | "import";

interface VersionHead {
  n: number;
  /** stableJson of the latest version's doc */
  key: string | null;
  logId: string | null;
}

/** latest version per cut (cache; loaded from cut_versions on first use) */
const heads = new Map<string, VersionHead>();
/**
 * per-cut promise chain (the version lock): one snapshot, or one versioned write
 * (`writeCutDocVersion`: write + its version), at a time per cut. Never take it twice in one
 * chain: code under the lock calls `snapshotLocked`, not `snapshotCut` / `flushSnapshot`.
 */
const cutLocks = new Map<string, Promise<unknown>>();
/** cuts with an unversioned timeline change -> the timer that snapshots them */
const pendingSnapshots = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * per cut, the sequence number of its latest timeline transaction (from one process-wide counter,
 * so a value is never reused after the entry is dropped): a snapshot that read the doc at
 * generation g covers every change up to g
 */
const dirtyGen = new Map<string, number>();
let dirtySeq = 0;
/** the last person/agent that wrote a cut's timeline (fallback author of a version) */
const lastWriter = new Map<string, { email: string; name: string }>();

function withCutLock<T>(cutId: string, fn: () => Promise<T>): Promise<T> {
  const prev = cutLocks.get(cutId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  cutLocks.set(cutId, tail);
  void tail.then(() => {
    if (cutLocks.get(cutId) === tail) cutLocks.delete(cutId);
  });
  return run;
}

async function loadHead(cutId: string): Promise<VersionHead> {
  const cached = heads.get(cutId);
  if (cached) return cached;
  const row = await maybeOne<{ n: number; doc: unknown; log_id: string | null }>("select n, doc, log_id from cut_versions where cut_id = $1 order by n desc limit 1", [cutId]);
  const head: VersionHead = row ? { n: row.n, key: yd.stableJson(row.doc), logId: row.log_id } : { n: 0, key: null, logId: null };
  heads.set(cutId, head);
  return head;
}

/** the cut's live timeline and activity log: memory when loaded, else the stored state */
async function liveState(cutId: string): Promise<{ doc: CutDoc; log: LogEntry[] } | null> {
  const name = cutDocName(cutId);
  const loaded = instance?.documents.get(name);
  if (loaded && !loaded.isLoading && !loaded.isDestroyed) return yd.isYDocInitialized(loaded) ? { doc: yd.ydocToCutDoc(loaded), log: yd.readLog(loaded) } : null;
  const state = await fetchState(name);
  if (!state) return null;
  const y = new Y.Doc();
  try {
    Y.applyUpdate(y, state);
    return yd.isYDocInitialized(y) ? { doc: yd.ydocToCutDoc(y), log: yd.readLog(y) } : null;
  } finally {
    y.destroy();
  }
}

export interface SnapshotOptions {
  kind?: VersionKind;
  /** default: the distinct log summaries since the last version */
  summary?: string;
  /** default: the most frequent author of those log entries (null: nobody) */
  by?: { email: string; name: string } | null;
  /**
   * make a version even when the timeline equals the latest one (version_save with a name: the
   * name must exist as a version; cut-lite D5). The result says `sameAs` then.
   */
  force?: boolean;
}

export interface SnapshotResult {
  /** the latest version number (the new one when `created`) */
  n: number;
  created: boolean;
  /** the live timeline that version `n` is exactly (undefined when the cut has no live doc yet) */
  doc?: CutDoc;
  /** `force` made a version of an unchanged timeline: the version it is identical to */
  sameAs?: number;
}

const SUMMARY_MAX = 500;
const clip = (s: string, max = SUMMARY_MAX) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/**
 * Snapshot the cut's timeline as a new version when it differs from the latest one (else a no-op
 * that returns the latest number). Serialized per cut; keeps the newest `keepVersions`.
 */
export async function snapshotCut(cutId: string, opts: SnapshotOptions = {}): Promise<SnapshotResult> {
  return withCutLock(cutId, () => snapshotLocked(cutId, opts));
}

/**
 * The pending automatic snapshot is not needed when no timeline change came after generation
 * `gen` (the version just taken or found covers them all): drop its timer.
 */
function settlePending(cutId: string, gen: number): void {
  const t = pendingSnapshots.get(cutId);
  if (!t || (dirtyGen.get(cutId) ?? 0) !== gen) return;
  clearTimeout(t);
  pendingSnapshots.delete(cutId);
  forgetIfUnloaded(cutId);
}

/** `snapshotCut` for code that already holds the cut's version lock */
async function snapshotLocked(cutId: string, opts: SnapshotOptions = {}): Promise<SnapshotResult> {
  const head = await loadHead(cutId);
  // read in the same tick as a loaded doc (liveState reads memory before its first await)
  const gen = dirtyGen.get(cutId) ?? 0;
  const live = await liveState(cutId);
  if (!live) return { n: head.n, created: false };
  const key = yd.stableJson(live.doc);
  const unchanged = key === head.key;
  if (unchanged && !(opts.force && head.n > 0)) {
    settlePending(cutId, gen);
    return { n: head.n, created: false, doc: live.doc };
  }
  const since = yd.summarizeLog(yd.logSince(live.log, head.logId), SUMMARY_MAX);
  const summary = clip(opts.summary?.trim() || since.summary || (head.n === 0 ? "created the cut" : "edited the cut"));
  const by = opts.by !== undefined ? opts.by : (since.by ?? lastWriter.get(cutId) ?? null);
  const logId = live.log.length ? live.log[live.log.length - 1].id : head.logId;
  let n = head.n + 1;
  for (let attempt = 0; ; attempt++) {
    try {
      await query(`insert into cut_versions (cut_id, n, doc, by_email, by_name, summary, kind, log_id) values ($1, $2, $3, $4, $5, $6, $7, $8)`, [
        cutId,
        n,
        JSON.stringify(live.doc),
        by?.email ?? null,
        by?.name ?? null,
        summary,
        opts.kind ?? "auto",
        logId,
      ]);
      break;
    } catch (err) {
      // another process took this number: take the next free one
      if ((err as { code?: string }).code !== "23505" || attempt >= 3) throw err;
      const row = await maybeOne<{ n: number }>("select coalesce(max(n), 0) as n from cut_versions where cut_id = $1", [cutId]);
      n = (row?.n ?? n) + 1;
    }
  }
  heads.set(cutId, { n, key, logId });
  const keep = Math.max(1, collabTuning.keepVersions);
  await query(`delete from cut_versions where cut_id = $1 and n <= (select n from cut_versions where cut_id = $1 order by n desc offset $2 limit 1)`, [cutId, keep]);
  settlePending(cutId, gen);
  return { n, created: true, doc: live.doc, ...(unchanged ? { sameAs: head.n } : {}) };
}

export interface VersionedWriteOptions {
  kind: Exclude<VersionKind, "auto">;
  summary: string;
  by: { email: string; name: string } | null;
  /** write only when the latest version (after versioning what others changed) is this one */
  ifVersion?: number;
}

export type VersionedWrite =
  | { ok: true; written: Awaited<ReturnType<typeof writeCutDoc>>; version: SnapshotResult }
  /** `ifVersion` was stale: nothing written; `current` is the latest version (and its doc) */
  | { ok: false; current: SnapshotResult };

/**
 * `writeCutDoc` recorded as an explicit version (`manual` for PUT /doc, `restore`), as one step
 * per cut under the version lock: version what others changed before (an `auto` version, so it is
 * not folded into this one), check `ifVersion`, write, then snapshot with `kind`. An automatic
 * snapshot that comes due meanwhile (the timer, the last editor leaving, GET /doc) waits for the
 * lock and then finds nothing new, and the timer this write armed is dropped unless a later change
 * needs it. (Snapshotting after the write in a separate step let a due timer take the change
 * first on a slow box, so the version came out `auto` with this write's summary.)
 */
export async function writeCutDocVersion(cutId: string, next: CutDoc, origin: ServerOrigin, opts: VersionedWriteOptions): Promise<VersionedWrite> {
  return withCutLock(cutId, async () => {
    const before = await snapshotLocked(cutId);
    if (opts.ifVersion !== undefined && opts.ifVersion !== before.n) return { ok: false, current: before };
    const written = await writeCutDoc(cutId, next, origin, opts.summary);
    const version = await snapshotLocked(cutId, { kind: opts.kind, summary: opts.summary, by: opts.by });
    return { ok: true, written, version };
  });
}

/** drop the per-cut version caches of a cut whose doc is no longer in memory */
function forgetIfUnloaded(cutId: string): void {
  if (pendingSnapshots.has(cutId) || instance?.documents.has(cutDocName(cutId))) return;
  heads.delete(cutId);
  lastWriter.delete(cutId);
  dirtyGen.delete(cutId);
}

/** an unversioned timeline change: snapshot `snapshotMs` after the first one */
function markDirty(cutId: string): void {
  dirtyGen.set(cutId, ++dirtySeq);
  if (shuttingDown || pendingSnapshots.has(cutId)) return;
  const t = setTimeout(() => {
    pendingSnapshots.delete(cutId);
    snapshotCut(cutId)
      .catch((err) => console.warn(`[collab] snapshot of ${cutId} failed:`, (err as Error).message))
      .finally(() => forgetIfUnloaded(cutId));
  }, collabTuning.snapshotMs);
  t.unref?.();
  pendingSnapshots.set(cutId, t);
}

/** take the pending automatic version of a cut now (null when nothing is pending) */
export async function flushSnapshot(cutId: string): Promise<SnapshotResult | null> {
  const t = pendingSnapshots.get(cutId);
  if (!t) return null;
  clearTimeout(t);
  pendingSnapshots.delete(cutId);
  try {
    return await snapshotCut(cutId);
  } finally {
    forgetIfUnloaded(cutId);
  }
}

/** true when the cut has unversioned changes waiting for their snapshot */
export function hasPendingSnapshot(cutId: string): boolean {
  return pendingSnapshots.has(cutId);
}

// ---------------------------------------------------------------- live access

/** every client connection, by cut */
const liveConns = new Map<string, Set<CollabConnection>>();
/** role cache: `${cutId}\n${email}` -> role and when it was read */
const roleCache = new Map<string, { role: Role | null; at: number }>();
const roleReads = new Map<string, Promise<Role | null>>();

const roleKey = (cutId: string, email: string) => `${cutId}\n${email.toLowerCase()}`;

/** the caller's current role on a cut (cached `accessTtlMs`; `fresh` skips the cache) */
async function currentRole(cutId: string, email: string, fresh = false): Promise<Role | null> {
  const k = roleKey(cutId, email);
  const hit = roleCache.get(k);
  if (!fresh && hit && Date.now() - hit.at < collabTuning.accessTtlMs) return hit.role;
  const inflight = roleReads.get(k);
  if (!fresh && inflight) return inflight;
  const read = cutAccess(cutId, email)
    .then((a) => {
      const role = a?.role ?? null;
      roleCache.set(k, { role, at: Date.now() });
      return role;
    })
    .catch((err) => {
      // the database is unreachable: keep the last known role rather than cutting everyone off
      console.warn("[collab] access check failed:", (err as Error).message);
      return hit?.role ?? null;
    })
    .finally(() => {
      if (roleReads.get(k) === read) roleReads.delete(k);
    });
  roleReads.set(k, read);
  return read;
}

function forgetRoles(cutId: string): void {
  const prefix = `${cutId}\n`;
  for (const k of [...roleCache.keys()]) if (k.startsWith(prefix)) roleCache.delete(k);
}

function track(conn: CollabConnection): void {
  const cutId = conn.context.cutId;
  if (!cutId) return;
  let set = liveConns.get(cutId);
  if (!set) liveConns.set(cutId, (set = new Set()));
  set.add(conn);
  conn.onClose(() => {
    const s = liveConns.get(cutId);
    if (!s) return;
    s.delete(conn);
    if (!s.size) {
      liveConns.delete(cutId);
      forgetRoles(cutId);
    }
  });
}

function sendAuthenticated(conn: CollabConnection, readOnly: boolean): void {
  conn.send(new OutgoingMessage(conn.messageAddress).writeAuthenticated(readOnly).toUint8Array());
}

/** take a connection away: tell its provider why (`permission-denied`), then close it */
function revoke(conn: CollabConnection, why: CloseSpec): void {
  if (conn.context.revoked) return;
  conn.send(new OutgoingMessage(conn.messageAddress).writePermissionDenied(why.reason).toUint8Array());
  closeConnection(conn, why);
}

/** close a connection's socket with `why` (only this document when the socket carries others) */
function closeConnection(conn: CollabConnection, why: CloseSpec): void {
  if (conn.context.revoked) return;
  conn.context.revoked = true;
  conn.readOnly = true;
  const ws = conn.webSocket;
  let shared = false;
  for (const set of liveConns.values()) for (const c of set) if (c !== conn && c.webSocket === ws && !c.context.revoked) shared = true;
  if (shared) conn.close(why);
  else ws.close(why.code, why.reason);
}

/** make a connection match `role`: read-only for viewers, read-write for editors, closed for none */
function applyRole(conn: CollabConnection, role: Role | null): void {
  if (conn.context.revoked) return;
  if (!role) return revoke(conn, COLLAB_CLOSE.revoked);
  conn.context.role = role;
  const readOnly = !roleCanEdit(role);
  if (conn.readOnly !== readOnly) {
    conn.readOnly = readOnly;
    sendAuthenticated(conn, readOnly);
    // promoted: ask the client for what we refused while it was read-only (its later updates
    // depend on those, so without this resync none of them would apply)
    if (!readOnly) conn.send(new OutgoingMessage(conn.messageAddress).createSyncMessage().writeFirstSyncStepFor(conn.document).toUint8Array());
  }
}

/**
 * Re-check the role of everyone connected to a cut (or only `emails`) and apply it live. Call
 * after any change to cuts.owner_email / general_access / cut_members.
 */
export async function refreshCutAccess(cutId: string, emails?: readonly string[]): Promise<void> {
  forgetRoles(cutId);
  const only = emails ? new Set(emails.map((e) => e.toLowerCase())) : null;
  const roles = new Map<string, Role | null>();
  const roleOf = async (email: string) => {
    if (!roles.has(email)) roles.set(email, await currentRole(cutId, email, true));
    return roles.get(email)!;
  };
  // people's agents (MCP / the CLI, server participants `key:<id>`) of someone who can no longer open it leave
  for (const [key, e] of [...(serverPresence.get(cutId) ?? [])]) {
    const email = key.startsWith("key:") ? String((e.state.user as { email?: unknown } | undefined)?.email ?? "").toLowerCase() : "";
    if (email && (!only || only.has(email)) && !(await roleOf(email))) setServerPresence(cutId, key, null);
  }
  const set = liveConns.get(cutId);
  if (!set?.size) return;
  const conns = [...set].filter((c) => c.context.user && (!only || only.has(c.context.user.email.toLowerCase())));
  for (const c of conns) applyRole(c, await roleOf(c.context.user!.email.toLowerCase()));
}

/** close every live connection to a cut (archived: `COLLAB_CLOSE.archived`) */
export function closeCutConnections(cutId: string, why: CloseSpec = COLLAB_CLOSE.archived): number {
  forgetRoles(cutId);
  const set = liveConns.get(cutId);
  if (!set) return 0;
  const conns = [...set];
  for (const c of conns) revoke(c, why);
  return conns.length;
}

/** keys revoked while this process runs: a connection still authenticating with one is refused too */
const revokedKeys = new Set<string>();

function keyRevoked(user: Caller | undefined): boolean {
  return !!user?.keyId && revokedKeys.has(user.keyId);
}

/** the key was revoked while this process runs */
export function isKeyRevoked(keyId: string): boolean {
  return revokedKeys.has(keyId);
}

/**
 * A personal key was revoked: close every live connection it opened (on every cut) with
 * `KEY_REVOKED_CLOSE` (4403, no reconnect), and take its agent (server participant `key:<id>`,
 * capabilities/presence.ts) out of every cut. Returns how many connections were closed.
 */
export function closeKeyConnections(keyId: string): number {
  revokedKeys.add(keyId);
  for (const cut of [...serverPresence.keys()]) setServerPresence(cut, `key:${keyId}`, null);
  let n = 0;
  for (const set of liveConns.values())
    for (const c of [...set])
      if (!c.context.revoked && c.context.user?.keyId === keyId) {
        revoke(c, KEY_REVOKED_CLOSE);
        n++;
      }
  return n;
}

/** server-owned writes per `${cutId}\n${email}` in the current window */
const strikes = new Map<string, { n: number; first: number; logged: boolean }>();

function strikesOf(cutId: string, email: string): { n: number; first: number; logged: boolean } | null {
  const k = roleKey(cutId, email);
  const s = strikes.get(k);
  if (s && Date.now() - s.first > SERVER_OWNED_LIMIT.windowMs) {
    strikes.delete(k);
    return null;
  }
  return s ?? null;
}

function lockedOut(cutId: string, email: string): boolean {
  return (strikesOf(cutId, email)?.n ?? 0) > SERVER_OWNED_LIMIT.strikes;
}

/** a connection wrote to a server-owned part (already undone): close it, and lock out repeat offenders */
function strike(conn: CollabConnection, parts: readonly string[]): void {
  const { cutId, user } = conn.context;
  if (!cutId || !user) return;
  const s = strikesOf(cutId, user.email) ?? { n: 0, first: Date.now(), logged: false };
  s.n += 1;
  strikes.set(roleKey(cutId, user.email), s);
  const locked = s.n > SERVER_OWNED_LIMIT.strikes;
  if (!s.logged || s.n === SERVER_OWNED_LIMIT.strikes + 1) {
    console.warn(`[collab] ${user.email} wrote to ${parts.join(", ")} of cut ${cutId} (server-owned): undone, socket closed${locked ? `; shut out for ${Math.round(SERVER_OWNED_LIMIT.windowMs / 60_000)} min` : ""}`);
    s.logged = true;
  }
  if (locked) revoke(conn, SERVER_OWNED_LOCKOUT);
  else closeConnection(conn, SERVER_OWNED_CLOSE);
}

/** how many different people have a cut open right now (this process's live connections) */
export function livePeopleCount(cutId: string): number {
  const set = liveConns.get(cutId);
  if (!set?.size) return 0;
  const emails = new Set<string>();
  for (const c of set) if (!c.context.revoked && c.context.user?.email) emails.add(c.context.user.email.toLowerCase());
  return emails.size;
}

/** who is connected to a cut right now (tests, diagnostics) */
export function connectionsOf(cutId: string): { email: string; role: Role | null; readOnly: boolean }[] {
  return [...(liveConns.get(cutId) ?? [])].filter((c) => !c.context.revoked).map((c) => ({ email: c.context.user?.email ?? "", role: c.context.role ?? null, readOnly: c.readOnly }));
}

/** a rejection whose reason reaches the client (and that Hocuspocus does not log as an error) */
class CollabDenied extends Error {
  reason: string;
  constructor(reason: string) {
    super("");
    this.reason = reason;
    this.name = "CollabDenied";
  }
}

/**
 * What to throw from a hook to make Hocuspocus close the connection with this code and reason. A
 * plain object, not an Error: Hocuspocus logs it once as `{code, reason}` instead of two stack traces.
 */
function closeError(why: CloseSpec): CloseSpec {
  return { code: why.code, reason: why.reason };
}

// ---------------------------------------------------------------- message inspection

/** read a LEB128 varUint at `pos`: [value, next pos] */
function readVarUint(buf: Uint8Array, pos: number): [number, number] {
  let num = 0;
  let mult = 1;
  for (let i = 0; i < 8 && pos < buf.length; i++) {
    const b = buf[pos++];
    num += (b & 0x7f) * mult;
    if (b < 0x80) return [num, pos];
    mult *= 128;
  }
  return [-1, pos];
}

/** true when the message carries document content (sync step 2 or an update) */
function carriesUpdate(msg: Uint8Array): boolean {
  let [len, pos] = readVarUint(msg, 0);
  if (len < 0) return false;
  pos += len; // the document name
  let type: number;
  [type, pos] = readVarUint(msg, pos);
  if (type !== 0 && type !== 4) return false; // Sync / SyncReply
  const [sync] = readVarUint(msg, pos);
  return sync === 1 || sync === 2;
}

// ---------------------------------------------------------------- validation (merge repair)

const validations = new Map<string, ReturnType<typeof setTimeout>>();

/** the lowest awareness clientID belongs to a client that can edit: it writes repairs itself */
function clientLeaderExists(document: Document): boolean {
  let min = Infinity;
  for (const id of document.awareness.getStates().keys()) if (id < min) min = id;
  if (min === Infinity) return false;
  for (const [conn, entry] of document.connections) if (entry.clients.has(min)) return !conn.readOnly && !(conn.context as CollabContext).revoked;
  return false;
}

function scheduleValidation(document: Document, cutId: string, delay = collabTuning.validateDelayMs, afterGrace = false): void {
  if (shuttingDown || validations.has(document.name)) return;
  const t = setTimeout(() => {
    validations.delete(document.name);
    try {
      validateNow(document, cutId, afterGrace);
    } catch (err) {
      console.warn(`[collab] validation of ${cutId} failed:`, (err as Error).message);
    }
  }, delay);
  t.unref?.();
  validations.set(document.name, t);
}

function validateNow(document: Document, cutId: string, afterGrace: boolean): void {
  if (shuttingDown || document.isDestroyed || !yd.isYDocInitialized(document)) return;
  const r = yd.repairCutDoc(yd.ydocToCutDoc(document));
  if (!r.repaired || !r.ok) return;
  if (!afterGrace && clientLeaderExists(document)) {
    // a client will write the same repair; step in only if it does not
    scheduleValidation(document, cutId, collabTuning.leaderGraceMs, true);
    return;
  }
  document.transact(
    () => {
      yd.commitCutDoc(document, r.doc, { repair: false, log: logEntryFor(SYSTEM_ORIGIN, "repaired a merge") });
    },
    { source: "local", context: { server: SYSTEM_ORIGIN, cutId } satisfies CollabContext },
  );
}

// ---------------------------------------------------------------- server presence (agents)

interface PresenceEntry {
  id: number;
  clock: number;
  state: Record<string, unknown>;
}

const serverPresence = new Map<string, Map<string, PresenceEntry>>();
let presenceTimer: ReturnType<typeof setInterval> | null = null;
/**
 * The awareness clocks of server participants: one counter for the process, seeded from the wall
 * clock. Awareness keeps a left participant's clock and ignores older ones, so a participant that
 * leaves and comes back under the same clientID (someone's agent, keyed by its key) must move
 * forward, across restarts too.
 */
let presenceClock = Date.now();
const nextPresenceClock = () => ++presenceClock;

/** the awareness clientID of a server participant (stable per key, >= SERVER_CLIENT_ID_MIN) */
export function serverClientId(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0;
  return SERVER_CLIENT_ID_MIN + (h % 0xfffff);
}

function pushPresence(cutId: string, id: number, clock: number, state: Record<string, unknown> | null, into?: Document): void {
  // `into`: a document that is still loading (not yet in `documents`)
  const doc = into ?? instance?.documents.get(cutDocName(cutId));
  if (!doc || doc.isDestroyed || (!into && doc.isLoading)) return;
  const scratchDoc = new Y.Doc();
  const scratch = new Awareness(scratchDoc);
  try {
    scratch.states.delete(scratch.clientID);
    scratch.meta.delete(scratch.clientID);
    if (state) scratch.states.set(id, state);
    scratch.meta.set(id, { clock, lastUpdated: Date.now() });
    applyAwarenessUpdate(doc.awareness, encodeAwarenessUpdate(scratch, [id]), "server-presence");
  } finally {
    scratch.destroy();
    scratchDoc.destroy();
  }
}

/**
 * Show (or with `state: null`, remove) a server-side participant in a cut, e.g. an agent run:
 * `setServerPresence(cutId, runId, {user: {email: AGENT_PERSON.email, name, picture, color, kind:
 * "agent"}, frame, selection, playing: false, tool: null, view: "edit", run_id: runId})`. Kept
 * alive (re-announced every 15 s) until removed; re-applied when the doc loads again.
 */
/** a server participant `key` is in the cut now */
export function hasServerPresence(cutId: string, key: string): boolean {
  return !!serverPresence.get(cutId)?.has(key);
}

/** a clientID for a new server participant in a cut: its hash, moved on past the ones taken there */
function freeServerClientId(cutId: string, key: string, taken: Iterable<PresenceEntry>): number {
  const used = new Set([...taken].map((e) => e.id));
  let id = serverClientId(`${cutId}:${key}`);
  while (used.has(id)) id = SERVER_CLIENT_ID_MIN + ((id - SERVER_CLIENT_ID_MIN + 1) % 0xfffff);
  return id;
}

export function setServerPresence(cutId: string, key: string, state: object | null): void {
  let m = serverPresence.get(cutId);
  if (state === null) {
    const e = m?.get(key);
    if (!m || !e) return;
    m.delete(key);
    if (!m.size) serverPresence.delete(cutId);
    pushPresence(cutId, e.id, nextPresenceClock(), null);
    return;
  }
  if (!m) serverPresence.set(cutId, (m = new Map()));
  const prev = m.get(key);
  const e: PresenceEntry = { id: prev?.id ?? freeServerClientId(cutId, key, m.values()), clock: nextPresenceClock(), state: { ...(state as Record<string, unknown>), at: Date.now() } };
  m.set(key, e);
  pushPresence(cutId, e.id, e.clock, e.state);
  if (!presenceTimer) {
    presenceTimer = setInterval(() => {
      for (const [cut, entries] of serverPresence)
        for (const p of entries.values()) {
          p.clock = nextPresenceClock();
          pushPresence(cut, p.id, p.clock, p.state);
        }
    }, collabTuning.presenceRenewMs);
    presenceTimer.unref?.();
  }
}

// ---------------------------------------------------------------- server-owned parts (chat, jobs, info) and the log

/** the client connection a transaction came from, or null (the server, direct connections) */
function clientConnection(origin: unknown): CollabConnection | null {
  if (!origin || typeof origin !== "object") return null;
  const o = origin as { source?: string; connection?: CollabConnection };
  return o.source === "connection" && o.connection ? o.connection : null;
}

/** transaction origin of the server's own corrective writes */
function systemLocal(cutId: string): { source: "local"; context: CollabContext } {
  return { source: "local", context: { server: SYSTEM_ORIGIN, cutId } };
}

/**
 * Police one loaded document: undo every client write to `chat`, `jobs`, `info` (and close the
 * writer), and keep the activity log honest (`policeLog`).
 */
function guardDocument(document: Document, cutId: string): void {
  const t = yd.cutTypes(document);
  const owned: [string, Y.AbstractType<any>][] = [
    ["chat", t.chat],
    ["jobs", t.jobs],
    ["info", t.info],
  ];
  // records exactly the client transactions that touched those parts, so they can be undone
  // (deleted items restored, added ones removed, overwritten keys put back) whatever their shape
  const undo = new Y.UndoManager(
    owned.map(([, x]) => x),
    { captureTimeout: 0, trackedOrigins: new Set<unknown>([Object]), captureTransaction: (tr: Y.Transaction) => clientConnection(tr.origin) !== null },
  );
  const offenders = new Map<CollabConnection, Set<string>>();
  let scheduled = false;
  const revert = () => {
    scheduled = false;
    try {
      if (!document.isDestroyed && undo.undoStack.length)
        document.transact(() => {
          for (let i = 0; i < 10_000 && undo.undoStack.length; i++) undo.undo();
        }, systemLocal(cutId));
    } catch (err) {
      console.warn(`[collab] could not undo a client write to ${cutId}'s server-owned parts:`, (err as Error).message);
    } finally {
      undo.clear();
    }
    for (const [conn, parts] of offenders) strike(conn, [...parts]);
    offenders.clear();
  };
  document.on("afterTransaction", (tr: Y.Transaction) => {
    const conn = clientConnection(tr.origin);
    if (!conn) return;
    const parts = owned.filter(([, x]) => tr.changedParentTypes.has(x)).map(([k]) => k);
    if (parts.length) {
      const set = offenders.get(conn) ?? new Set<string>();
      for (const p of parts) set.add(p);
      offenders.set(conn, set);
      // after this transaction (and Hocuspocus' handling of it) completes: one system transaction
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(revert);
      }
    }
    if (tr.changedParentTypes.has(t.log as unknown as Y.AbstractType<Y.YEvent<any>>)) {
      try {
        policeLog(document, cutId, tr, conn);
      } catch (err) {
        console.warn(`[collab] could not check ${cutId}'s activity log:`, (err as Error).message);
      }
    }
  });
}

/**
 * The activity log as a client changed it: entries it added speak for the connection's own
 * person (`by`, `name`, `kind: "human"`, no `on_behalf_of` / `run_id`), anything it added that is
 * not an entry is removed, changes it made to existing entries are undone, and the log is trimmed
 * to `LOG_CAP`. Runs inside the client transaction's cleanup; the writes are one system transaction.
 */
function policeLog(document: Document, cutId: string, tr: Y.Transaction, conn: CollabConnection): void {
  const user = conn.context.user;
  if (!user) return;
  const log = yd.cutTypes(document).log;
  const fresh: Y.Map<unknown>[] = [];
  const junk: number[] = [];
  const restore: { m: Y.Map<unknown>; key: string; action: string; old: unknown }[] = [];
  for (const ev of tr.changedParentTypes.get(log as unknown as Y.AbstractType<Y.YEvent<any>>) ?? []) {
    if (ev.target === log) {
      let i = 0;
      for (const d of ev.delta) {
        if (typeof d.retain === "number") i += d.retain;
        else if (Array.isArray(d.insert))
          for (const v of d.insert) {
            if (v instanceof Y.Map) fresh.push(v);
            else junk.push(i);
            i++;
          }
      }
    } else if (ev.target instanceof Y.Map && ev.target.parent === log) {
      for (const [key, ch] of ev.changes.keys) restore.push({ m: ev.target as Y.Map<unknown>, key, action: ch.action, old: ch.oldValue });
    }
  }
  const email = user.email.toLowerCase();
  const want: Record<string, unknown> = { by: email, name: user.name, kind: "human" };
  const needs =
    junk.length > 0 ||
    restore.length > 0 ||
    log.length > LOG_CAP ||
    fresh.some((m) => Object.entries(want).some(([k, v]) => m.get(k) !== v) || SERVER_LOG_FIELDS.some((k) => (m.get(k) ?? null) !== null));
  if (!needs) return;
  document.transact(() => {
    for (const r of restore) {
      if (r.action === "add") r.m.delete(r.key);
      else if (!(r.old instanceof Y.AbstractType)) r.m.set(r.key, yd.cloneJson(r.old));
    }
    for (const m of fresh) {
      for (const [k, v] of Object.entries(want)) if (m.get(k) !== v) m.set(k, v);
      for (const k of SERVER_LOG_FIELDS) if ((m.get(k) ?? null) !== null) m.delete(k);
    }
    for (const i of junk.sort((a, b) => b - a)) if (i < log.length) log.delete(i, 1);
    if (log.length > LOG_CAP) log.delete(0, log.length - LOG_CAP);
  }, systemLocal(cutId));
}

// ---------------------------------------------------------------- the Hocuspocus instance

let instance: Hocuspocus<CollabContext> | null = null;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function originContext(origin: unknown): CollabContext | null {
  if (!origin || typeof origin !== "object") return null;
  const o = origin as { source?: string; connection?: CollabConnection; context?: CollabContext };
  if (o.source === "connection") return o.connection?.context ?? null;
  if (o.source === "local") return o.context ?? null;
  return null;
}

export function collab(): Hocuspocus<CollabContext> {
  if (instance) return instance;
  if (closedForGood) throw apiError(503, "The server is shutting down; try again in a moment.", { code: "unavailable" });
  const hp: Hocuspocus<CollabContext> = new Hocuspocus<CollabContext>({
    name: "orb-cut-lite",
    quiet: true,
    debounce: config.collab.storeDebounceMs,
    maxDebounce: config.collab.storeMaxDebounceMs,
    timeout: config.collab.timeoutMs,
    extensions: [
      new Database({
        fetch: async ({ documentName }) => {
          const state = await fetchState(documentName);
          docBytes.set(documentName, state?.byteLength ?? 0);
          growth.set(documentName, 0);
          return state;
        },
        store: async ({ documentName, state, document }: storePayload) => storeState(documentName, new Uint8Array(state), document),
      }),
    ],

    async onAuthenticate(data: onAuthenticatePayload<CollabContext>) {
      const cutId = parseCutDocName(data.documentName);
      if (!cutId) throw new CollabDenied("Unknown document: only cut:<uuid> documents exist here.");
      const user = data.context.user ?? (await resolveCaller(data.requestHeaders, new URL(data.request.url)));
      if (!user) throw new CollabDenied("Sign in to open this cut.");
      if (keyRevoked(user)) throw new CollabDenied(KEY_REVOKED_CLOSE.reason);
      if (lockedOut(cutId, user.email)) throw new CollabDenied(SERVER_OWNED_LOCKOUT.reason);
      const role = await currentRole(cutId, user.email, true);
      if (!role) throw new CollabDenied("No such cut.");
      if (!roleCanEdit(role)) data.connectionConfig.readOnly = true;
      data.context.user = user;
      data.context.role = role;
      data.context.cutId = cutId;
      return { user, role, cutId };
    },

    async connected({ connection }: connectedPayload<CollabContext>) {
      track(connection);
      // revoked while this connection was still authenticating
      if (keyRevoked(connection.context.user)) revoke(connection, KEY_REVOKED_CLOSE);
    },

    // runs after the Database extension applied the stored state
    async onLoadDocument({ document, documentName }: onLoadDocumentPayload<CollabContext>) {
      const cutId = parseCutDocName(documentName);
      if (!cutId) throw new CollabDenied("Unknown document.");
      if (yd.isYDocInitialized(document)) return;
      const cut = await maybeOne<{ name: string; description: string }>("select name, description from cuts where id = $1", [cutId]);
      if (!cut) throw new CollabDenied("No such cut.");
      yd.initYDoc(document, emptyDoc(), { info: { name: cut.name, description: cut.description } });
      // updates made while loading are neither broadcast nor stored: persist the seed now
      await storeState(documentName, Y.encodeStateAsUpdate(document), document);
    },

    async afterLoadDocument({ document, documentName }: afterLoadDocumentPayload<CollabContext>) {
      const cutId = parseCutDocName(documentName);
      if (!cutId) return;
      document.on("afterTransaction", (tr: Y.Transaction) => {
        if (!yd.touchesTimeline(tr, document)) return;
        markDirty(cutId);
        const ctx = originContext(tr.origin);
        if (ctx?.user) lastWriter.set(cutId, { email: ctx.user.email, name: ctx.user.name });
        else if (ctx?.server && ctx.server !== SYSTEM_ORIGIN) lastWriter.set(cutId, { email: ctx.server.by, name: ctx.server.name });
        if ((tr.origin as { source?: string } | null)?.source === "connection") scheduleValidation(document, cutId);
      });
      guardDocument(document, cutId);
      for (const p of serverPresence.get(cutId)?.values() ?? []) pushPresence(cutId, p.id, p.clock, p.state, document);
    },

    async beforeHandleMessage({ connection, context, update }: beforeHandleMessagePayload<CollabContext>) {
      const { cutId, user } = context;
      if (!cutId || !user) return;
      if (context.revoked) throw closeError(COLLAB_CLOSE.revoked);
      const role = await currentRole(cutId, user.email);
      if (role !== context.role) applyRole(connection, role);
      if (!role) throw closeError(COLLAB_CLOSE.revoked);
      if (!connection.readOnly && carriesUpdate(update)) {
        const name = connection.document.name;
        const size = (docBytes.get(name) ?? 0) + (growth.get(name) ?? 0) + update.byteLength;
        if (size > collabTuning.maxDocBytes) {
          console.warn(`[collab] ${name}: refusing an update that would grow the doc past ${collabTuning.maxDocBytes} bytes`);
          closeConnection(connection, COLLAB_CLOSE.docTooBig);
          throw closeError(COLLAB_CLOSE.docTooBig);
        }
      }
    },

    async onChange({ documentName, update }: onChangePayload<CollabContext>) {
      growth.set(documentName, (growth.get(documentName) ?? 0) + update.byteLength);
    },

    async beforeHandleAwareness({ states, removedClients, connection, context, document }: beforeHandleAwarenessPayload<CollabContext>) {
      if (!connection) return; // server-side update
      const user = context?.user;
      if (!user || context?.revoked) {
        states.clear();
        removedClients.clear();
        return;
      }
      // clientIDs owned by another person's connection, or by the server, are not this client's to speak for
      const owners = new Map<number, CollabConnection>();
      for (const [c, entry] of document.connections) for (const id of entry.clients) owners.set(id, c as CollabConnection);
      const foreign = (id: number) => {
        if (id >= SERVER_CLIENT_ID_MIN) return true;
        const owner = owners.get(id);
        return !!owner && owner !== connection && owner.context.user?.email !== user.email;
      };
      // at most `clientsPerConnection` clientIDs per connection, each state at most `stateBytes`
      const mine = document.getClients(connection);
      let fresh = 0;
      for (const [id, state] of [...states]) {
        if (foreign(id)) {
          states.delete(id);
          continue;
        }
        if (!mine.has(id)) {
          if (mine.size + fresh >= AWARENESS_LIMITS.clientsPerConnection) {
            states.delete(id);
            continue;
          }
          fresh++;
        }
        const clean = sanitizeClientAwareness(state, user) as Record<string, any>;
        let bytes = Infinity;
        try {
          bytes = Buffer.byteLength(JSON.stringify(clean) ?? "");
        } catch {
          /* not JSON: dropped */
        }
        if (bytes > AWARENESS_LIMITS.stateBytes) {
          states.delete(id);
          if (!mine.has(id)) fresh--;
          continue;
        }
        states.set(id, clean);
      }
      for (const id of [...removedClients]) if (foreign(id)) removedClients.delete(id);
    },

    async onDisconnect({ context, document }: onDisconnectPayload<CollabContext>) {
      if (shuttingDown || context?.server || !context?.cutId) return;
      // the last editor left: version what they did now
      const editorsLeft = [...document.connections.keys()].some((c) => !c.readOnly && !(c.context as CollabContext).revoked);
      if (editorsLeft) return;
      try {
        await flushSnapshot(context.cutId);
      } catch (err) {
        console.warn(`[collab] snapshot of ${context.cutId} failed:`, (err as Error).message);
      }
    },

    async afterUnloadDocument({ documentName }) {
      lastTimeline.delete(documentName);
      docBytes.delete(documentName);
      growth.delete(documentName);
      storedAt.delete(documentName);
      const t = validations.get(documentName);
      if (t) clearTimeout(t);
      validations.delete(documentName);
      const cutId = parseCutDocName(documentName);
      if (cutId) forgetIfUnloaded(cutId);
    },
  });
  instance = hp;
  sweepTimer = setInterval(() => sweep(hp), Math.max(1000, collabTuning.sweepMs));
  sweepTimer.unref?.();
  return hp;
}

/** unload documents nobody has open (a failed store keeps a doc in memory; retry it) */
function sweep(hp: Hocuspocus<CollabContext>): void {
  for (const doc of [...hp.documents.values()]) {
    if (doc.isLoading || doc.getConnectionsCount() > 0) continue;
    const id = `onStoreDocument-${doc.name}`;
    if (hp.debouncer.isDebounced(id) || hp.debouncer.isCurrentlyExecuting(id) || doc.saveMutex.isLocked()) continue;
    if (doc.lastChangeTime > (storedAt.get(doc.name) ?? 0)) {
      // changed since its last successful store (a store failed): store again; that unloads it
      void hp.storeDocumentHooks(doc, { instance: hp, clientsCount: 0, document: doc, documentName: doc.name, lastContext: {}, lastTransactionOrigin: null }, true);
    } else void hp.unloadDocument(doc);
  }
  const now = Date.now();
  for (const [k, v] of roleCache) if (now - v.at > 60_000) roleCache.delete(k);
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

/**
 * true when this upgrade is for us: `/collab` or `/collab/...`, and the same socket at
 * `/api/collab` (`COLLAB_API_PATH`: the edge lets a Bearer key through only under /api)
 */
export function isCollabUpgrade(req: IncomingMessage): boolean {
  const path = (req.url ?? "").split("?")[0];
  return [COLLAB_PATH, COLLAB_API_PATH].some((p) => path === p || path.startsWith(`${p}/`));
}

/** handle an HTTP upgrade for /collab (or /api/collab, identical): authenticate, then hand the socket to Hocuspocus */
export async function handleCollabUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
  if (shuttingDown) return reject(socket, 503, "Service Unavailable");
  const headers = nodeHeaders(req);
  // a browser on another site (a sibling *.apps.exowatt.com app carrying the SSO cookie) never gets in
  if (crossSiteReason((n) => headers.get(n))) return reject(socket, 403, "Forbidden");
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const caller = await resolveCaller(headers, url);
  if (!caller || keyRevoked(caller)) return reject(socket, 401, "Unauthorized");
  // a hard ceiling for ws itself; the 8 MB rule (with a clear reason) is checked per message below
  wss ??= new WebSocketServer({ noServer: true, maxPayload: collabTuning.maxUpdateBytes + 1024 * 1024 });
  wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
    const request = new Request(url.toString(), { headers });
    const conn = collab().handleConnection(ws, request, { user: caller });
    const ping = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.ping();
    }, PING_MS);
    ws.on("message", (data: RawData) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (buf.byteLength > collabTuning.maxUpdateBytes) {
        console.warn(`[collab] ${caller.email}: closing a socket that sent ${buf.byteLength} bytes in one message`);
        ws.close(COLLAB_CLOSE.updateTooBig.code, COLLAB_CLOSE.updateTooBig.reason);
        return;
      }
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
 * do async work before or after. The caller checks access first. Throws for a cut that does not
 * exist.
 */
export async function withCutDoc<T>(cutId: string, origin: ServerOrigin, fn: (ydoc: Y.Doc) => T, opts: { persist?: "now" | "debounced" } = {}): Promise<T> {
  let conn: Awaited<ReturnType<Hocuspocus<CollabContext>["openDirectConnection"]>>;
  try {
    conn = await collab().openDirectConnection(cutDocName(cutId), { server: origin, cutId });
  } catch (err) {
    if (err instanceof CollabDenied) throw apiError(404, err.reason, { code: "not_found" });
    throw err;
  }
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
  return { by: origin.by, name: origin.name, summary, kind: origin.kind, on_behalf_of: origin.on_behalf_of ?? null, run_id: origin.run_id ?? null, ...(origin.agent_key ? { agent_key: origin.agent_key } : {}) };
}

/**
 * Replace the cut's timeline with `next` the way every writer must: repaired if invalid,
 * minimal diff, one activity-log entry (`summary`), one transaction. Returns the doc as written (and `before`, the live doc it replaced).
 */
export async function writeCutDoc(cutId: string, next: CutDoc, origin: ServerOrigin, summary: string): Promise<ReturnType<typeof yd.commitCutDoc> & { before: CutDoc }> {
  return withCutDoc(cutId, origin, (ydoc) => {
    // the live doc right before this write, read in the same transaction (undo / batch ops)
    const before = yd.ydocToCutDoc(ydoc);
    return { ...yd.commitCutDoc(ydoc, next, { origin, log: logEntryFor(origin, summary) }), before };
  });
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

/**
 * Who is in a cut right now: the awareness states of the loaded doc (browsers and server
 * participants); when nobody has it open (the doc is not loaded), the server participants alone
 * (agent runs, people's agents through MCP / the CLI).
 */
export function presenceOf(cutId: string): unknown[] {
  const doc = instance?.documents.get(cutDocName(cutId));
  if (!doc || doc.isLoading) return [...(serverPresence.get(cutId)?.values() ?? [])].map((e) => e.state);
  return [...doc.awareness.getStates().values()];
}

// ---------------------------------------------------------------- shutdown

async function persistNow(hp: Hocuspocus<CollabContext>, doc: Document): Promise<void> {
  const id = `onStoreDocument-${doc.name}`;
  try {
    if (!doc.isLoading && hp.debouncer.isDebounced(id)) await hp.debouncer.executeNow(id);
    await doc.saveMutex.waitForUnlock();
  } catch (err) {
    console.warn(`[collab] could not persist ${doc.name}:`, (err as Error).message);
  }
}

/**
 * Graceful shutdown: refuse new sockets, persist every pending store (and wait for it), take the
 * pending versions, then close every connection. Safe to call twice; afterwards `collab()` starts
 * a fresh instance, except after `{final: true}` (process shutdown, server/index.ts): then the
 * live layer stays closed (upgrades 503, `withCutDoc` 503) so a late write is refused instead of
 * landing in a new document nobody persists.
 */
export async function closeCollab(opts: { final?: boolean } = {}): Promise<void> {
  if (opts.final) closedForGood = true;
  const hp = instance;
  if (!hp) {
    shuttingDown = closedForGood;
    return;
  }
  shuttingDown = true;
  if (sweepTimer) clearInterval(sweepTimer);
  if (presenceTimer) clearInterval(presenceTimer);
  sweepTimer = presenceTimer = null;
  for (const t of validations.values()) clearTimeout(t);
  validations.clear();
  try {
    await Promise.all([...hp.documents.values()].map((d) => persistNow(hp, d)));
    const pending = [...pendingSnapshots.keys()];
    for (const t of pendingSnapshots.values()) clearTimeout(t);
    pendingSnapshots.clear();
    await Promise.all(pending.map((cutId) => snapshotCut(cutId).catch((err) => console.warn(`[collab] snapshot of ${cutId} failed:`, (err as Error).message))));
    hp.closeConnections();
    for (const ws of wss?.clients ?? []) ws.close(COLLAB_CLOSE.restarting.code, COLLAB_CLOSE.restarting.reason);
    // anything that arrived while we were flushing
    await Promise.all([...hp.documents.values()].map((d) => persistNow(hp, d)));
  } finally {
    wss?.close();
    wss = null;
    instance = null;
    liveConns.clear();
    roleCache.clear();
    serverPresence.clear();
    heads.clear();
    dirtyGen.clear();
    strikes.clear();
    shuttingDown = closedForGood;
  }
}
