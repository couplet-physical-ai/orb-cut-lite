/**
 * Who is in the cut right now, from the Yjs awareness states (shared/protocol/awareness.ts).
 *
 * One awareness state per connected client: the same person in two tabs is two clients, and an
 * agent run is a client of its own. The editor shows people, not clients, so:
 * - humans merge by email (the most recent state wins, my own client wins for me);
 * - agents merge by run (`email#run_id`), each run is its own participant;
 * - the bay gets `PresenceEntry`s for everyone but me, with unique `email` keys.
 */
import { normalizeAwareness, type AwarenessState } from "../../shared/protocol";
import type { PresenceEntry } from "../cut/lib/api";
import { initials } from "../cut/lib/format";

export interface Participant {
  /** email (humans) or `email#run` (agents) */
  key: string;
  /** the client whose state this is */
  clientId: number;
  email: string;
  name: string;
  picture: string | null;
  color: string;
  kind: "human" | "agent";
  frame: number;
  selection: string[];
  playing: boolean;
  tool: string | null;
  view: "edit" | "watch";
  run_id: string | null;
  /** local ms of their last change (0 when unknown) */
  at: number;
  /** this is me (my own client, or my email in another tab) */
  me: boolean;
  /** how many clients merged into this participant (tabs) */
  clients: number;
}

/** Awareness states (clientId -> raw state) to participants: me first, then people by name, then agents. */
export function participantsFrom(states: Iterable<[number, unknown]>, myClientId: number, myEmail?: string | null): Participant[] {
  const byKey = new Map<string, Participant>();
  const mine = (myEmail ?? "").toLowerCase();
  for (const [clientId, raw] of states) {
    const s = normalizeAwareness(raw);
    if (!s) continue;
    const agent = s.user.kind === "agent";
    const key = agent ? `${s.user.email}#${s.run_id ?? clientId}` : s.user.email.toLowerCase();
    const p = toParticipant(key, clientId, s, clientId === myClientId || (!agent && !!mine && s.user.email.toLowerCase() === mine));
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, p);
      continue;
    }
    // my own client always speaks for me; else the most recent state
    const keepNew = clientId === myClientId || (prev.clientId !== myClientId && p.at > prev.at);
    const merged = keepNew ? p : prev;
    byKey.set(key, { ...merged, me: prev.me || p.me, clients: prev.clients + 1 });
  }
  return [...byKey.values()].sort(byPresenceOrder);
}

function toParticipant(key: string, clientId: number, s: AwarenessState, me: boolean): Participant {
  return {
    key,
    clientId,
    email: s.user.email,
    name: s.user.name,
    picture: s.user.picture,
    color: s.user.color,
    kind: s.user.kind,
    frame: s.frame,
    selection: s.selection,
    playing: s.playing,
    tool: s.tool,
    view: s.view,
    run_id: s.run_id ?? null,
    at: s.at ?? 0,
    me,
    clients: 1,
  };
}

function byPresenceOrder(a: Participant, b: Participant): number {
  if (a.me !== b.me) return a.me ? -1 : 1;
  if (a.kind !== b.kind) return a.kind === "human" ? -1 : 1;
  return a.name.localeCompare(b.name) || a.key.localeCompare(b.key);
}

/** The bay's presence list: everyone but me, one entry per participant, unique `email` keys. */
export function presenceEntries(people: Participant[]): PresenceEntry[] {
  const seen = new Set<string>();
  const out: PresenceEntry[] = [];
  for (const p of people) {
    if (p.me) continue;
    let email = p.email;
    if (seen.has(email)) email = `${p.email}#${p.run_id ?? p.clientId}`;
    seen.add(email);
    out.push({ email, name: p.name, picture: p.picture, frame: p.frame, selection: p.selection, at: p.at || undefined, color: p.color, kind: p.kind });
  }
  return out;
}

/** The short tag on someone's playhead: initials for people, "Agent" for an agent. */
export function playheadTag(p: { name?: string | null; email: string; kind?: "human" | "agent" }): string {
  return p.kind === "agent" ? "Agent" : initials(p.name ?? "", p.email);
}

/** clip id -> the colours of the others who have it selected (first one draws the outline) */
export function selectionColors(people: Pick<PresenceEntry, "selection" | "color" | "name" | "email">[]): Map<string, { color: string; names: string[] }> {
  const out = new Map<string, { color: string; names: string[] }>();
  for (const p of people) {
    for (const id of p.selection ?? []) {
      const name = p.name || p.email;
      const cur = out.get(id);
      if (cur) cur.names.push(name);
      else out.set(id, { color: p.color || "#9aa6b8", names: [name] });
    }
  }
  return out;
}
