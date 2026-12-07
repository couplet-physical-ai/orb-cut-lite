/**
 * People's agents in the cut: a caller with a personal key (an agent through MCP or the `ocl`
 * CLI: phi, Claude Code, a script) that calls a tool on a cut joins it as a participant, next to
 * the people and the cut's own agent, through the same server-side awareness the agent runs use
 * (`setServerPresence`):
 *
 * - one participant per key and cut (two agents of one person are two participants), identity
 *   from the authenticated key only: `user` = the key's owner (email, picture), `kind: "agent"`,
 *   `name` "Felipe's agent", a stable colour per key (`externalAgentColor`, never orange), and
 *   `agent: {owner, client: the key's name, via, key: an opaque tag}`; labelled "Felipe's agent ·
 *   phi on my laptop" (`participantLabel`);
 * - `frame` = where it last worked: the first changed frame of its last edit, or the frame it
 *   looked at (cut_frame, the first cell of cut_storyboard); it starts at its owner's playhead when
 *   they have the cut open, else 0. `selection` = the clips its last edit touched; `tool` = a short
 *   verb (editing, looking, exporting, …);
 * - it stays while calls keep coming (a call in flight keeps it, however long it waits) and leaves
 *   `agentPresenceTuning.lingerMs` (25 s) after the last one ends; what it is doing and through
 *   what (MCP / CLI) are its newest running call's, else its last finished call's;
 * - a revoked key's agent leaves at once: `closeKeyConnections` (collab.ts, every revocation path)
 *   takes its server presence out, and a visit of a revoked key never shows it again; so does the
 *   agent of someone who can no longer open the cut (`refreshCutAccess`). A call still in flight
 *   then ends without bringing it back.
 *
 * `callCapability` (dispatch.ts) opens a visit after the cut resolved and closes it with the
 * result (or null on failure). Presence never fails a call: errors are logged and swallowed.
 */
import { externalAgentColor, externalAgentName, normalizeAwareness, type AwarenessState } from "../../shared/protocol/awareness";
import type { CapabilityResult } from "../../shared/capabilities/types";
import { keyTag } from "../auth";
import { hasServerPresence, isKeyRevoked, presenceOf, setServerPresence } from "../collab";
import type { ServerContext } from "./context";
import { callerPresence } from "./out";

/** knobs (mutable for tests) */
export const agentPresenceTuning = {
  /** how long a key's agent stays in a cut after its last call ends */
  lingerMs: 25_000,
  /** at most this many clip ids in its selection */
  maxSelection: 24,
  /** at most this many characters of the key's name in its label */
  maxClient: 48,
};

/** tools that never put an agent in the cut (archiving it) */
const NO_PRESENCE = new Set(["cut_delete"]);

/** what the agent is doing, by tool (default: reading for reads, editing for writes) */
const VERBS: Record<string, string> = {
  cut_edit: "editing",
  cut_doc_put: "editing",
  cut_undo: "undoing",
  cut_update: "renaming",
  cut_frame: "looking",
  cut_storyboard: "looking",
  media_frame: "looking",
  version_save: "saving a version",
  version_restore: "restoring",
  version_list: "reading versions",
  version_get: "reading versions",
  cut_activity: "reading activity",
  media_upload: "importing",
  media_import: "importing",
  media_update: "organizing media",
  media_delete: "organizing media",
  media_download: "downloading",
  render_create: "exporting",
  render_get: "exporting",
  render_list: "exporting",
  render_cancel: "exporting",
  render_download: "downloading",
  share_get: "sharing",
  share_set: "sharing",
  share_remove: "sharing",
  agent_ask: "asking the agent",
  agent_run_list: "reading the agent's runs",
  agent_run_get: "reading the agent's runs",
  agent_run_cancel: "stopping the agent",
  agent_run_revert: "reverting the agent",
  chat_list: "reading the chat",
  cut_presence: "checking who is here",
};

/** one call's activity: what it does, through what, with which client */
interface Doing {
  tool: string;
  via: "mcp" | "cli";
  client: string | null;
}

interface Visit {
  cutId: string;
  keyId: string;
  state: AwarenessState;
  /** the calls running now, by call number (newest = highest) */
  calls: Map<number, Doing>;
  /** the last call that finished */
  last: Doing | null;
  timer: ReturnType<typeof setTimeout> | null;
}

let callSeq = 0;

const visits = new Map<string, Visit>();
const visitKey = (cutId: string, keyId: string) => `${cutId}|${keyId}`;

/** the `setServerPresence` key of a personal key's agent */
export const agentPresenceKey = (keyId: string): string => `key:${keyId}`;

export { keyTag };

/** the key's name as a label: one line, no control characters (it reaches other people's terminals through `ocl who`), capped */
function clientOf(name: string | null | undefined): string | null {
  const n = Array.from((name ?? "").replace(/\s+/g, " "), (ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159) ? "" : ch;
  })
    .join("")
    .trim();
  if (!n) return null;
  const max = agentPresenceTuning.maxClient;
  return n.length > max ? `${n.slice(0, max - 1).trimEnd()}…` : n;
}

/** colours the other agents in the cut wear now (so two agents differ when they can) */
function takenColors(cutId: string, tag: string): string[] {
  const out: string[] = [];
  for (const raw of presenceOf(cutId)) {
    const s = normalizeAwareness(raw);
    if (s?.user.kind === "agent" && s.agent?.key !== tag) out.push(s.user.color);
  }
  return out;
}

type Span = { start?: unknown; end?: unknown; track?: unknown; in?: unknown; out?: unknown };
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * The first frame one change touches: where it starts, or for a clip whose start, track, source
 * in-point and other fields stayed, the earlier of its two ends (an out-point trim changes the cut
 * from there on).
 */
function firstFrameOf(c: { kind?: unknown; before?: Span | null; after?: Span | null; fields?: unknown }): number | undefined {
  const a = c.before ?? null;
  const b = c.after ?? null;
  const starts = [num(a?.start), num(b?.start)].filter((v): v is number => v !== undefined);
  if (!starts.length) return undefined;
  if (c.kind === "clip" && a && b && a.start === b.start && a.track === b.track && a.in === b.in && !(Array.isArray(c.fields) && c.fields.length)) {
    const ends = [num(a.end), num(b.end)].filter((v): v is number => v !== undefined);
    if (ends.length) return Math.min(...ends);
  }
  return Math.min(...starts);
}

/** where the call worked: the first changed frame and the clips its edit touched, or the frame it looked at */
export function whereFrom(tool: string, write: boolean, data: unknown): { frame?: number; selection?: string[] } {
  if (!data || typeof data !== "object") return {};
  const d = data as Record<string, unknown>;
  if (write && Array.isArray(d.changes)) {
    if (!d.changes.length) return {};
    let frame: number | undefined;
    const selection: string[] = [];
    for (const raw of d.changes as { kind?: unknown; id?: unknown; before?: Span | null; after?: Span | null; fields?: unknown }[]) {
      if (!raw || (raw.kind !== "clip" && raw.kind !== "scene" && raw.kind !== "chapter" && raw.kind !== "marker")) continue;
      const f = firstFrameOf(raw);
      if (f !== undefined) frame = frame === undefined ? f : Math.min(frame, f);
      if (raw.kind === "clip" && raw.after && typeof raw.id === "string" && selection.length < agentPresenceTuning.maxSelection && !selection.includes(raw.id)) selection.push(raw.id);
    }
    return { ...(frame !== undefined ? { frame: Math.max(0, Math.round(frame)) } : {}), selection };
  }
  if (tool === "cut_frame" && typeof d.frame === "number") return { frame: Math.max(0, Math.round(d.frame)) };
  if (tool === "cut_storyboard" && Array.isArray(d.cells)) {
    const f = (d.cells[0] as { frame?: unknown } | undefined)?.frame;
    if (typeof f === "number") return { frame: Math.max(0, Math.round(f)) };
  }
  return {};
}

function verbOf(tool: string, write: boolean, dry: boolean): string {
  if (dry) return "planning";
  return VERBS[tool] ?? (write ? "editing" : "reading");
}

function announce(v: Visit): void {
  try {
    setServerPresence(v.cutId, agentPresenceKey(v.keyId), v.state);
  } catch (err) {
    console.warn("[presence] could not show an agent:", (err as Error).message);
  }
}

function leave(k: string): void {
  const v = visits.get(k);
  if (!v) return;
  if (v.timer) clearTimeout(v.timer);
  visits.delete(k);
  try {
    setServerPresence(v.cutId, agentPresenceKey(v.keyId), null);
  } catch {
    /* the live layer is closing */
  }
}

function arm(k: string, v: Visit): void {
  if (v.timer) clearTimeout(v.timer);
  v.timer = setTimeout(() => {
    v.timer = null;
    if (v.calls.size > 0) return; // a call is still running: the end of it re-arms
    leave(k);
  }, agentPresenceTuning.lingerMs);
  v.timer.unref?.();
}

/** what the agent shows: its newest running call, else its last finished one */
function showDoing(v: Visit): void {
  let id = -1;
  for (const n of v.calls.keys()) if (n > id) id = n;
  const d = v.calls.get(id) ?? v.last;
  if (!d) return;
  v.state = { ...v.state, tool: d.tool, agent: { ...v.state.agent!, client: d.client, via: d.via } };
}

export interface AgentVisit {
  /** the call ended: its result (or null when it failed) moves the agent; the linger starts */
  done(result: CapabilityResult<unknown> | null): void;
}

/**
 * A personal key's call on a cut: show the key's agent there now (tool = what it is doing). Null
 * (nothing shown) for other callers (browser sessions, dev identities), tools that never put an
 * agent in the cut, or a caller without a key id.
 */
export function agentVisit(ctx: ServerContext, cutId: string, tool: string, opts: { write: boolean; dry: boolean }): AgentVisit | null {
  const who = ctx.who;
  if (who.auth !== "key" || !who.keyId || NO_PRESENCE.has(tool)) return null;
  try {
    const keyId = who.keyId;
    if (isKeyRevoked(keyId)) return null; // revoked while this call was on its way
    const k = visitKey(cutId, keyId);
    const tag = keyTag(keyId);
    let v = visits.get(k);
    const doing: Doing = { tool: verbOf(tool, opts.write, opts.dry), via: ctx.via, client: clientOf(who.keyName) };
    if (!v) {
      const owner = callerPresence(presenceOf(cutId), who.email);
      const email = who.email.toLowerCase();
      v = {
        cutId,
        keyId,
        calls: new Map(),
        last: null,
        timer: null,
        state: {
          user: { email, name: externalAgentName(who.name, email), picture: who.picture ?? null, color: externalAgentColor(tag, takenColors(cutId, tag)), kind: "agent" },
          frame: owner.playhead ?? 0,
          selection: [],
          playing: false,
          tool: doing.tool,
          view: "edit",
          run_id: null,
          agent: { owner: who.name || email, client: doing.client, via: doing.via, key: tag },
        },
      };
      visits.set(k, v);
    } else {
      // the owner's profile may have changed (a Bingo answer arrived)
      v.state = {
        ...v.state,
        user: { ...v.state.user, name: externalAgentName(who.name, v.state.user.email), picture: who.picture ?? v.state.user.picture },
        agent: { ...v.state.agent!, owner: who.name || v.state.user.email },
      };
    }
    const call = ++callSeq;
    v.calls.set(call, doing);
    if (v.timer) {
      clearTimeout(v.timer);
      v.timer = null;
    }
    showDoing(v);
    announce(v);
    const visit = v;
    let ended = false;
    return {
      done(result) {
        if (ended) return;
        ended = true;
        try {
          visit.calls.delete(call);
          if (visits.get(k) !== visit) return; // cleared meanwhile
          // taken out meanwhile (the key was revoked, its owner lost access to the cut): it stays out
          if (isKeyRevoked(keyId) || !hasServerPresence(cutId, agentPresenceKey(keyId))) return leave(k);
          visit.last = doing;
          const where = result ? whereFrom(tool, opts.write, result.data) : {};
          // a dry run moves it to where it plans to edit; only a real edit selects the clips
          const selection = where.selection && !opts.dry ? where.selection : null;
          visit.state = { ...visit.state, ...(where.frame !== undefined ? { frame: where.frame } : {}), ...(selection ? { selection } : {}) };
          showDoing(visit);
          announce(visit);
          if (!visit.calls.size) arm(k, visit);
        } catch (err) {
          console.warn("[presence] could not move an agent:", (err as Error).message);
        }
      },
    };
  } catch (err) {
    console.warn("[presence] could not show an agent:", (err as Error).message);
    return null;
  }
}

/** a key's agent leaves every cut at once (and its visits end) */
export function dropKeyPresence(keyId: string): void {
  for (const [k, v] of [...visits]) if (v.keyId === keyId) leave(k);
}

/** tests: forget every visit (and take the agents out) */
export function resetAgentPresenceForTests(): void {
  for (const k of [...visits.keys()]) leave(k);
}
