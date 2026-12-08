/**
 * CutDoc (orb-cut/1 JSON) <-> Y.Doc, the live collaborative form of a cut. Pure (yjs + the
 * model only): the server (Hocuspocus documents, `withCutDoc`) and the web (`YjsCutSession`)
 * both use it, so everyone reads and writes the Y.Doc the same way.
 *
 * Layout (documented in shared/protocol/collab.ts):
 *   meta: Y.Map          doc top-level fields (schema, fps, width, height, sample_rate,
 *                        background, ext, and any unknown top-level key), each a JSON value
 *   trackOrder: Y.Array  track ids, index 0 = bottom layer
 *   tracks/clips/scenes/chapters/markers: Y.Map<Y.Map>
 *                        id -> one Y.Map per entity, one key per field (field-level
 *                        last-writer-wins); nested values (generator, transition_in, ext, a
 *                        chapter's scenes) are whole JSON values
 *   log, chat: Y.Array<Y.Map>; jobs: Y.Map<JSON>; info: Y.Map
 *
 * Reading (`ydocToCutDoc`) is deterministic: every client that holds the same Y state reads the
 * same JSON (tracks in trackOrder, clips/scenes by start then id, chapters by their first scene,
 * markers by frame; known fields in schema order, unknown keys after them sorted). Nothing is
 * dropped: unknown keys and `ext` round-trip.
 *
 * Writing (`applyCutDocToY`) is minimal: one transaction that sets only the fields that changed,
 * adds/deletes whole entities, and moves trackOrder entries. Moving one clip is one field write.
 *
 * Field-level merging of concurrent edits can produce a doc the orb-cut/1 rules reject (two
 * people trim the same clip, one moves a clip onto another's). `repairCutDoc` restores the rules
 * with the model's `repairDoc` (deterministic: same input, same output). Readers that find the
 * live doc invalid repair their copy; exactly one client writes the repair back: the one with
 * the lowest awareness clientID among those connected (`isRepairLeader`), so there is no write
 * storm. Server writers (`withCutDoc`) always repair before writing.
 */
import * as Y from "yjs";
import { normalizeDoc } from "./model/doc";
import { repairDoc } from "./model/edits";
import { applyEdit, COLLECTIONS } from "./model/ops";
import type { Collection, CutDoc } from "./model/types";
import { validateDoc, type ValidationError } from "./model/validate";
import { CHAT_CAP, LOG_CAP, Y_KEYS, type ChatMessage, type CutInfo, type JobState, type LogEntry } from "./protocol/collab";

type Fields = Record<string, unknown>;

/** The top-level shared types of a cut's Y.Doc. */
export interface CutYTypes {
  meta: Y.Map<unknown>;
  trackOrder: Y.Array<string>;
  tracks: Y.Map<Y.Map<unknown>>;
  clips: Y.Map<Y.Map<unknown>>;
  scenes: Y.Map<Y.Map<unknown>>;
  chapters: Y.Map<Y.Map<unknown>>;
  markers: Y.Map<Y.Map<unknown>>;
  log: Y.Array<Y.Map<unknown>>;
  chat: Y.Array<Y.Map<unknown>>;
  jobs: Y.Map<unknown>;
  info: Y.Map<unknown>;
}

export function cutTypes(ydoc: Y.Doc): CutYTypes {
  return {
    meta: ydoc.getMap(Y_KEYS.meta),
    trackOrder: ydoc.getArray<string>(Y_KEYS.trackOrder),
    tracks: ydoc.getMap<Y.Map<unknown>>(Y_KEYS.tracks),
    clips: ydoc.getMap<Y.Map<unknown>>(Y_KEYS.clips),
    scenes: ydoc.getMap<Y.Map<unknown>>(Y_KEYS.scenes),
    chapters: ydoc.getMap<Y.Map<unknown>>(Y_KEYS.chapters),
    markers: ydoc.getMap<Y.Map<unknown>>(Y_KEYS.markers),
    log: ydoc.getArray<Y.Map<unknown>>(Y_KEYS.log),
    chat: ydoc.getArray<Y.Map<unknown>>(Y_KEYS.chat),
    jobs: ydoc.getMap(Y_KEYS.jobs),
    info: ydoc.getMap(Y_KEYS.info),
  };
}

/** The shared types that hold the timeline (a transaction touching one of them changed the doc). */
export function timelineTypes(ydoc: Y.Doc): Y.AbstractType<unknown>[] {
  const t = cutTypes(ydoc);
  return [t.meta, t.trackOrder, t.tracks, t.clips, t.scenes, t.chapters, t.markers] as Y.AbstractType<unknown>[];
}

// ---------------------------------------------------------------- canonical form

const COLLECTION_SET = new Set<string>(COLLECTIONS);

/** schema order of the known fields; unknown keys follow, sorted */
const TOP_ORDER = ["schema", "fps", "width", "height", "sample_rate", "background", "loudness", "tracks", "clips", "scenes", "chapters", "markers", "ext"];
const FIELD_ORDER: Record<Collection, string[]> = {
  tracks: ["id", "kind", "name", "muted", "locked", "hidden", "ext"],
  clips: ["id", "track", "media", "start", "in", "out", "speed", "volume", "opacity", "fit", "transition_in", "fade_in", "fade_out", "generator", "name", "color", "ext"],
  scenes: ["id", "name", "start", "end", "color", "notes", "ext"],
  chapters: ["id", "name", "scenes", "color", "notes", "ext"],
  markers: ["id", "frame", "name", "color", "ext"],
};

function orderKeys(o: Fields, known: readonly string[]): Fields {
  const out: Fields = {};
  for (const k of known) if (Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined) out[k] = o[k];
  const rest = Object.keys(o)
    .filter((k) => !known.includes(k) && o[k] !== undefined)
    .sort();
  for (const k of rest) out[k] = o[k];
  return out;
}

const num = (v: unknown, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? v : dflt);
const byId = (a: Fields, b: Fields) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);

/** dedupe, keep the first occurrence */
function uniq(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids)
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  return out;
}

/**
 * The canonical form of a doc: what `ydocToCutDoc` reads back after `initYDoc(doc)`. Every
 * collection present (possibly empty), entities in canonical order, keys in canonical order.
 * `trackOrder` defaults to the doc's own track order.
 */
export function canonicalCutDoc(doc: CutDoc, trackOrder?: readonly string[]): CutDoc {
  const d = doc as unknown as Fields;
  const list = (k: Collection) => (Array.isArray(d[k]) ? (d[k] as Fields[]) : []).filter((e) => e && typeof e === "object" && typeof e.id === "string");
  const colls = {} as Record<Collection, Fields[]>;
  for (const c of COLLECTIONS) colls[c] = list(c).map((e) => orderKeys(e, FIELD_ORDER[c]));

  // tracks: trackOrder first (deduped, existing only), then the rest by id
  const tracks = new Map(colls.tracks.map((t) => [t.id as string, t]));
  const order = uniq(trackOrder ?? colls.tracks.map((t) => t.id as string)).filter((id) => tracks.has(id));
  const placed = new Set(order);
  const extra = colls.tracks.filter((t) => !placed.has(t.id as string)).sort(byId);
  colls.tracks = [...order.map((id) => tracks.get(id)!), ...extra];

  colls.clips.sort((a, b) => num(a.start, 0) - num(b.start, 0) || byId(a, b));
  colls.scenes.sort((a, b) => num(a.start, 0) - num(b.start, 0) || byId(a, b));
  const sceneStart = new Map(colls.scenes.map((s) => [s.id as string, num(s.start, 0)]));
  const chapterKey = (c: Fields) => {
    const ids = Array.isArray(c.scenes) ? (c.scenes as unknown[]) : [];
    let m = Infinity;
    for (const id of ids) if (typeof id === "string" && sceneStart.has(id)) m = Math.min(m, sceneStart.get(id)!);
    return m;
  };
  colls.chapters.sort((a, b) => {
    const ka = chapterKey(a);
    const kb = chapterKey(b);
    return ka === kb ? byId(a, b) : ka < kb ? -1 : 1;
  });
  colls.markers.sort((a, b) => num(a.frame, 0) - num(b.frame, 0) || byId(a, b));

  const top: Fields = {};
  for (const [k, v] of Object.entries(d)) if (!COLLECTION_SET.has(k) && v !== undefined) top[k] = v;
  for (const c of COLLECTIONS) top[c] = colls[c];
  return orderKeys(top, TOP_ORDER) as unknown as CutDoc;
}

// ---------------------------------------------------------------- JSON helpers

/** deep copy of a JSON value (Y keeps references to what was set; never alias them) */
export function cloneJson<T>(v: T): T {
  return v === null || typeof v !== "object" ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/**
 * JSON-equal (the model's `same`), whatever the order of object keys: a value that went through
 * Postgres jsonb (versions) or another JSON writer comes back with its keys reordered, and that is
 * not a change (writing it would log "changed a clip" for nothing).
 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b) || stableJson(a) === stableJson(b);
}

// ---------------------------------------------------------------- read

function readEntity(id: string, v: unknown): Fields | null {
  let o: Fields;
  if (v instanceof Y.Map) {
    o = {};
    for (const [k, x] of v.entries()) o[k] = x instanceof Y.AbstractType ? x.toJSON() : cloneJson(x);
  } else if (v && typeof v === "object" && !Array.isArray(v)) {
    o = cloneJson(v as Fields);
  } else return null;
  o.id = id; // the map key is authoritative
  return o;
}

/** true once the doc has been initialized (`initYDoc`): meta carries the schema */
export function isYDocInitialized(ydoc: Y.Doc): boolean {
  return cutTypes(ydoc).meta.has("schema");
}

/**
 * The cut as orb-cut/1 JSON, read from the Y.Doc. Deterministic (see the header). Not
 * normalized: what is stored is what you get (run the model's `normalizeDoc` to fill defaults).
 */
export function ydocToCutDoc(ydoc: Y.Doc): CutDoc {
  const t = cutTypes(ydoc);
  const top: Fields = {};
  for (const [k, v] of t.meta.entries()) if (!COLLECTION_SET.has(k)) top[k] = v instanceof Y.AbstractType ? v.toJSON() : cloneJson(v);
  for (const c of COLLECTIONS) {
    const out: Fields[] = [];
    for (const [id, v] of t[c].entries()) {
      const e = readEntity(id, v);
      if (e) out.push(e);
    }
    top[c] = out;
  }
  return canonicalCutDoc(top as unknown as CutDoc, t.trackOrder.toArray());
}

// ---------------------------------------------------------------- write

/** what a write changed (tests check minimality with it) */
export interface ApplyStats {
  /** entity or meta fields set */
  fields: number;
  /** entities added */
  adds: number;
  /** entities deleted + fields deleted */
  deletes: number;
  /** trackOrder inserts + deletes */
  order: number;
}

function syncEntityMap(ymap: Y.Map<Y.Map<unknown>>, list: readonly Fields[], stats: ApplyStats): void {
  const want = new Map<string, Fields>();
  for (const e of list) if (e && typeof e.id === "string") want.set(e.id, e);
  for (const id of [...ymap.keys()])
    if (!want.has(id)) {
      ymap.delete(id);
      stats.deletes++;
    }
  for (const [id, e] of want) {
    const cur = ymap.get(id);
    if (!(cur instanceof Y.Map)) {
      const m = new Y.Map<unknown>();
      for (const [k, v] of Object.entries(e)) if (v !== undefined) m.set(k, cloneJson(v));
      ymap.set(id, m);
      stats.adds++;
      continue;
    }
    for (const [k, v] of Object.entries(e)) {
      if (v === undefined) continue;
      if (!cur.has(k) || !sameJson(cur.get(k), v)) {
        cur.set(k, cloneJson(v));
        stats.fields++;
      }
    }
    for (const k of [...cur.keys()])
      if (!Object.prototype.hasOwnProperty.call(e, k) || e[k] === undefined) {
        cur.delete(k);
        stats.deletes++;
      }
  }
}

function syncOrder(arr: Y.Array<string>, want: readonly string[], stats: ApplyStats): void {
  const cur = arr.toArray();
  if (cur.length === want.length && cur.every((x, i) => x === want[i])) return;
  const wantSet = new Set(want);
  const seen = new Set<string>();
  const keep = cur.map((id) => {
    if (!wantSet.has(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  for (let i = cur.length - 1; i >= 0; i--)
    if (!keep[i]) {
      arr.delete(i, 1);
      stats.order++;
    }
  const now = cur.filter((_, i) => keep[i]);
  for (let i = 0; i < want.length; i++) {
    if (now[i] === want[i]) continue;
    const j = now.indexOf(want[i], i + 1);
    if (j >= 0) {
      arr.delete(j, 1);
      now.splice(j, 1);
      stats.order++;
    }
    arr.insert(i, [want[i]]);
    now.splice(i, 0, want[i]);
    stats.order++;
  }
}

/**
 * Make the Y.Doc's timeline equal `next` with the fewest writes, in ONE transaction tagged
 * `origin` (nested inside an outer `ydoc.transact` it joins that transaction). Returns what it
 * wrote. Does not validate: callers validate/repair first (`repairCutDoc`).
 */
export function applyCutDocToY(ydoc: Y.Doc, next: CutDoc, origin: unknown = null): ApplyStats {
  const stats: ApplyStats = { fields: 0, adds: 0, deletes: 0, order: 0 };
  const d = next as unknown as Fields;
  ydoc.transact(() => {
    const t = cutTypes(ydoc);
    for (const [k, v] of Object.entries(d)) {
      if (COLLECTION_SET.has(k) || v === undefined) continue;
      if (!t.meta.has(k) || !sameJson(t.meta.get(k), v)) {
        t.meta.set(k, cloneJson(v));
        stats.fields++;
      }
    }
    for (const k of [...t.meta.keys()])
      if (COLLECTION_SET.has(k) || !Object.prototype.hasOwnProperty.call(d, k) || d[k] === undefined) {
        t.meta.delete(k);
        stats.deletes++;
      }
    for (const c of COLLECTIONS) syncEntityMap(t[c], Array.isArray(d[c]) ? (d[c] as Fields[]) : [], stats);
    const tracks = Array.isArray(d.tracks) ? (d.tracks as Fields[]) : [];
    syncOrder(t.trackOrder, uniq(tracks.filter((x) => typeof x?.id === "string").map((x) => x.id as string)), stats);
  }, origin);
  return stats;
}

/**
 * Seed an empty Y.Doc with `doc` (and the cut's `info`). No-op (returns false) when the doc is
 * already initialized, so two concurrent loaders cannot double-seed through this call.
 */
export function initYDoc(ydoc: Y.Doc, doc: CutDoc, opts: { info?: CutInfo; origin?: unknown } = {}): boolean {
  if (isYDocInitialized(ydoc)) return false;
  ydoc.transact(() => {
    applyCutDocToY(ydoc, doc, opts.origin ?? null);
    if (opts.info) setInfo(ydoc, opts.info, opts.origin ?? null);
  }, opts.origin ?? null);
  return true;
}

// ---------------------------------------------------------------- repair

export interface RepairResult {
  doc: CutDoc;
  /** the doc had to change */
  repaired: boolean;
  /** valid now (false only when repair could not fix it: values out of range, bad schema) */
  ok: boolean;
  errors: ValidationError[];
}

/**
 * Bring a doc back within the orb-cut/1 rules after a field-level merge, deterministically:
 * normalize (fill defaults), then the model's `repairDoc` (clips on vanished tracks dropped,
 * per-clip sanity, overlaps nudged later in canonical clip order, scenes sorted and made
 * disjoint, chapters made consecutive), up to three passes. A valid doc comes back unchanged
 * (same object).
 */
export function repairCutDoc(doc: CutDoc): RepairResult {
  const first = validateDoc(doc);
  if (first.ok) return { doc, repaired: false, ok: true, errors: [] };
  let cur = canonicalCutDoc(normalizeDoc(doc));
  for (let pass = 0; pass < 3; pass++) {
    if (validateDoc(cur).ok) break;
    const fix = repairDoc(cur);
    if (!fix) break;
    cur = canonicalCutDoc(applyEdit(cur, fix, "tolerant"));
  }
  const after = validateDoc(cur);
  return { doc: cur, repaired: true, ok: after.ok, errors: after.errors };
}

/**
 * Of the clients connected to a doc (awareness clientIDs), the one that writes a repair back:
 * the lowest clientID. `mine` is always a candidate.
 */
export function isRepairLeader(mine: number, clientIds: Iterable<number>): boolean {
  let min = mine;
  for (const id of clientIds) if (id < min) min = id;
  return min === mine;
}

// ---------------------------------------------------------------- activity log

let seq = 0;
/** a short unique id for log/chat entries (not crypto: uniqueness within a doc is enough) */
export function entryId(prefix = "e"): string {
  seq = (seq + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}${seq.toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`;
}

function toYMap(o: Fields): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(o)) if (v !== undefined) m.set(k, cloneJson(v));
  return m;
}

function fromYMap(v: unknown): Fields | null {
  if (v instanceof Y.Map) return v.toJSON() as Fields;
  if (v && typeof v === "object") return cloneJson(v as Fields);
  return null;
}

/** Append one activity entry (capped at LOG_CAP, oldest dropped). Joins an outer transaction. */
export function appendLog(ydoc: Y.Doc, entry: Omit<LogEntry, "id" | "at"> & Partial<Pick<LogEntry, "id" | "at">>, origin: unknown = null): LogEntry {
  const full: LogEntry = { id: entry.id ?? entryId("l"), at: entry.at ?? Date.now(), ...entry } as LogEntry;
  ydoc.transact(() => {
    const log = cutTypes(ydoc).log;
    log.push([toYMap(full as unknown as Fields)]);
    const over = log.length - LOG_CAP;
    if (over > 0) log.delete(0, over);
  }, origin);
  return full;
}

// Readers never trust the shape of what they read: a client could have written anything into the
// log (the server rewrites what it can, server/collab.ts) and an older doc may hold junk. Strings
// are coerced (`{text: 123}` reads as "123"), entries without an id are dropped, and a repeated id
// keeps its first entry (keyed lists in the web would otherwise throw).

/** a string field: strings as they are, numbers/booleans as text, anything else `dflt` */
function text(v: unknown, dflt = ""): string {
  return typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : dflt;
}

function optText(v: unknown): string | null {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
}

function entryKey(v: unknown): string | null {
  return typeof v === "string" && v ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null;
}

/** one stored log entry as a well-formed `LogEntry`, or null when it is not one */
export function normalizeLogEntry(raw: unknown): LogEntry | null {
  const o = raw instanceof Y.Map ? (raw.toJSON() as Fields) : raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Fields) : null;
  if (!o) return null;
  const id = entryKey(o.id);
  if (!id) return null;
  const out: LogEntry = { id, by: text(o.by), name: text(o.name), summary: text(o.summary), at: num(o.at, 0), kind: o.kind === "agent" ? "agent" : "human" };
  if ("on_behalf_of" in o) out.on_behalf_of = optText(o.on_behalf_of);
  if ("run_id" in o) out.run_id = optText(o.run_id);
  if ("agent_key" in o) out.agent_key = optText(o.agent_key);
  return out;
}

function dedupe<T extends { id: string }>(list: readonly (T | null)[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of list)
    if (x && !seen.has(x.id)) {
      seen.add(x.id);
      out.push(x);
    }
  return out;
}

export function readLog(ydoc: Y.Doc): LogEntry[] {
  return dedupe(cutTypes(ydoc).log.toArray().map(normalizeLogEntry));
}

/** the newest well-formed log entry, or null */
export function lastLog(ydoc: Y.Doc): LogEntry | null {
  const log = cutTypes(ydoc).log;
  for (let i = log.length - 1; i >= 0; i--) {
    const e = normalizeLogEntry(log.get(i));
    if (e) return e;
  }
  return null;
}

/**
 * Write a timeline change the way every writer must: (repair if needed), minimal diff, and the
 * log entry, all in one transaction. Returns the doc as written and the stats.
 */
export function commitCutDoc(
  ydoc: Y.Doc,
  next: CutDoc,
  opts: { origin?: unknown; log?: Omit<LogEntry, "id" | "at"> & Partial<Pick<LogEntry, "id" | "at">>; repair?: boolean } = {},
): { doc: CutDoc; stats: ApplyStats; repaired: boolean; ok: boolean; log: LogEntry | null } {
  const r = opts.repair === false ? { doc: next, repaired: false, ok: validateDoc(next).ok } : repairCutDoc(next);
  let stats: ApplyStats = { fields: 0, adds: 0, deletes: 0, order: 0 };
  let log: LogEntry | null = null;
  ydoc.transact(() => {
    stats = applyCutDocToY(ydoc, r.doc, opts.origin ?? null);
    const changed = stats.fields + stats.adds + stats.deletes + stats.order > 0;
    if (opts.log && changed) log = appendLog(ydoc, opts.log, opts.origin ?? null);
  }, opts.origin ?? null);
  return { doc: r.doc, stats, repaired: r.repaired, ok: r.ok, log };
}

// ---------------------------------------------------------------- chat, jobs, info

export function appendChat(ydoc: Y.Doc, msg: Omit<ChatMessage, "id" | "at"> & Partial<Pick<ChatMessage, "id" | "at">>, origin: unknown = null): ChatMessage {
  const full: ChatMessage = { id: msg.id ?? entryId("m"), at: msg.at ?? Date.now(), ...msg } as ChatMessage;
  ydoc.transact(() => {
    const chat = cutTypes(ydoc).chat;
    chat.push([toYMap(full as unknown as Fields)]);
    const over = chat.length - CHAT_CAP;
    if (over > 0) chat.delete(0, over);
  }, origin);
  return full;
}

/** patch one chat message by id (streaming text, status); false when it is gone */
export function updateChat(ydoc: Y.Doc, id: string, patch: Partial<Omit<ChatMessage, "id">>, origin: unknown = null): boolean {
  const chat = cutTypes(ydoc).chat;
  for (let i = chat.length - 1; i >= 0; i--) {
    const m = chat.get(i);
    if (m instanceof Y.Map && m.get("id") === id) {
      ydoc.transact(() => {
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined) m.delete(k);
          else if (!sameJson(m.get(k), v)) m.set(k, cloneJson(v));
        }
      }, origin);
      return true;
    }
  }
  return false;
}

const CHAT_ROLES = new Set(["user", "agent", "tool"]);
const CHAT_STATUSES = new Set(["pending", "streaming", "done", "error"]);

/** one stored chat message as a well-formed `ChatMessage` (strings coerced), or null when it is not one */
export function normalizeChatMessage(raw: unknown): ChatMessage | null {
  const o = fromYMap(raw);
  if (!o || Array.isArray(o)) return null;
  const id = entryKey(o.id);
  if (!id || !CHAT_ROLES.has(o.role as string)) return null;
  const out: ChatMessage = {
    id,
    role: o.role as ChatMessage["role"],
    by: text(o.by),
    name: text(o.name),
    text: text(o.text),
    at: num(o.at, 0),
    run_id: optText(o.run_id),
    status: CHAT_STATUSES.has(o.status as string) ? (o.status as ChatMessage["status"]) : "done",
  };
  if ("tool" in o) out.tool = optText(o.tool);
  if ("data" in o) out.data = o.data && typeof o.data === "object" && !Array.isArray(o.data) ? (o.data as Record<string, unknown>) : null;
  return out;
}

export function readChat(ydoc: Y.Doc): ChatMessage[] {
  return dedupe(cutTypes(ydoc).chat.toArray().map(normalizeChatMessage));
}

export function setJob(ydoc: Y.Doc, job: JobState, origin: unknown = null): void {
  ydoc.transact(() => cutTypes(ydoc).jobs.set(job.id, cloneJson(job)), origin);
}

export function deleteJob(ydoc: Y.Doc, id: string, origin: unknown = null): void {
  ydoc.transact(() => cutTypes(ydoc).jobs.delete(id), origin);
}

const JOB_KINDS = new Set(["render", "media", "agent"]);
const JOB_STATES = new Set(["queued", "running", "done", "failed", "cancelled"]);

/** a `jobs` value as a well-formed `JobState` (the map key is its id), or null */
export function normalizeJob(key: string, raw: unknown): JobState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw instanceof Y.AbstractType) return null;
  const o = cloneJson(raw as Fields);
  if (!JOB_KINDS.has(o.kind as string) || !JOB_STATES.has(o.state as string)) return null;
  return { ...o, id: key, kind: o.kind, label: text(o.label), done: num(o.done, 0), total: num(o.total, 0), state: o.state, at: num(o.at, 0) } as JobState;
}

export function readJobs(ydoc: Y.Doc): JobState[] {
  const out: JobState[] = [];
  for (const [k, v] of cutTypes(ydoc).jobs.entries()) {
    const j = normalizeJob(k, v);
    if (j) out.push(j);
  }
  return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

export function setInfo(ydoc: Y.Doc, info: Partial<CutInfo>, origin: unknown = null): void {
  ydoc.transact(() => {
    const m = cutTypes(ydoc).info;
    for (const [k, v] of Object.entries(info)) if (v !== undefined && !sameJson(m.get(k), v)) m.set(k, cloneJson(v));
  }, origin);
}

export function readInfo(ydoc: Y.Doc): CutInfo {
  const m = cutTypes(ydoc).info;
  return { name: String(m.get("name") ?? ""), description: String(m.get("description") ?? ""), ...(m.has("updated_at") ? { updated_at: String(m.get("updated_at")) } : {}) };
}

// ---------------------------------------------------------------- change detection

/** true when the transaction changed the timeline (meta, trackOrder, entities) */
export function touchesTimeline(tr: Y.Transaction, ydoc: Y.Doc): boolean {
  const roots = new Set<Y.AbstractType<unknown>>(timelineTypes(ydoc));
  for (const type of tr.changed.keys()) {
    let t: Y.AbstractType<unknown> | null = type as Y.AbstractType<unknown>;
    while (t && t._item) t = t._item.parent as Y.AbstractType<unknown> | null;
    if (t && roots.has(t)) return true;
  }
  return false;
}

/** true when the transaction appended to the activity log */
export function touchesLog(tr: Y.Transaction, ydoc: Y.Doc): boolean {
  return tr.changed.has(cutTypes(ydoc).log as unknown as Y.AbstractType<Y.YEvent<any>>);
}

// ---------------------------------------------------------------- versions

/**
 * JSON with object keys sorted at every level: two docs are the same version exactly when their
 * `stableJson` is equal, whatever key order they were stored with (Postgres `jsonb` reorders keys).
 */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return x;
    const o = x as Fields;
    const out: Fields = {};
    for (const k of Object.keys(o).sort()) out[k] = o[k];
    return out;
  });
}

/**
 * The log entries after the one with id `lastId` (all of them when `lastId` is null or no longer in
 * the capped log).
 */
export function logSince(entries: readonly LogEntry[], lastId: string | null | undefined): LogEntry[] {
  if (!lastId) return [...entries];
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i].id === lastId) return entries.slice(i + 1);
  return [...entries];
}

export interface LogSummary {
  /** distinct summaries in order, joined with "; " and truncated to `maxLen` (with "…"); "" when none */
  summary: string;
  /** the most frequent author (ties: the one who wrote last), or null when there are no entries */
  by: { email: string; name: string } | null;
}

/** What a version made of these log entries says: "moved a clip; trimmed Intro", by its main author. */
export function summarizeLog(entries: readonly LogEntry[], maxLen = 500): LogSummary {
  const seen = new Set<string>();
  const parts: string[] = [];
  const count = new Map<string, { n: number; last: number; name: string }>();
  entries.forEach((e, i) => {
    const s = typeof e.summary === "string" ? e.summary.trim() : "";
    if (s && !seen.has(s)) {
      seen.add(s);
      parts.push(s);
    }
    if (typeof e.by === "string" && e.by) {
      const c = count.get(e.by) ?? { n: 0, last: -1, name: "" };
      count.set(e.by, { n: c.n + 1, last: i, name: typeof e.name === "string" && e.name ? e.name : c.name || e.by });
    }
  });
  let summary = parts.join("; ");
  if (summary.length > maxLen) summary = `${summary.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
  let best: { email: string; n: number; last: number; name: string } | null = null;
  for (const [email, c] of count) if (!best || c.n > best.n || (c.n === best.n && c.last > best.last)) best = { email, ...c };
  return { summary, by: best ? { email: best.email, name: best.name } : null };
}
