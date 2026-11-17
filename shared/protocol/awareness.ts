/**
 * Awareness (Yjs awareness protocol over the Hocuspocus socket): who is in the cut right now and
 * where. Every client (and every running agent) sets exactly this state; the bay shows avatars,
 * their playheads and their selections on the timeline.
 */

export type ParticipantKind = "human" | "agent";
export type EditorView = "edit" | "watch";

export interface AwarenessUser {
  email: string;
  name: string;
  picture: string | null;
  /** a stable colour per person (`colorFor(email)`) */
  color: string;
  kind: ParticipantKind;
}

export interface AwarenessState {
  user: AwarenessUser;
  /** playhead, timeline frames */
  frame: number;
  /** selected clip / scene / chapter / marker ids */
  selection: string[];
  playing: boolean;
  /** active bay tool ("select", "blade", …) or null */
  tool: string | null;
  view: EditorView;
  /** local ms of the last change (clients drop states older than ~30 s on top of awareness' own timeout) */
  at?: number;
  /** agents: the run they belong to */
  run_id?: string | null;
}

/**
 * People's palette: calm, distinct hues that read on the dark UI. No orange (orange is the logo's
 * only) and no violet: violet is the agent's (`AGENT_COLOR`), so nobody is mistaken for it.
 */
export const PRESENCE_COLORS = ["#5B8DEF", "#5BBE8A", "#E3C65B", "#5BC4C9", "#E06C8C", "#8F9BB3", "#7FD1AE", "#6EC1FF", "#A3C95E"] as const;

/** A stable colour for an email (same person, same colour, on every client). */
export function colorFor(email: string): string {
  let h = 0;
  for (let i = 0; i < email.length; i++) h = (h * 31 + email.charCodeAt(i)) >>> 0;
  return PRESENCE_COLORS[h % PRESENCE_COLORS.length];
}

/**
 * What the server keeps of an awareness state a browser sent: `user` is always the connection's
 * own signed-in identity (a state claiming another email, name or `kind: "agent"` is rewritten),
 * and agent-only fields (`run_id`) are dropped. Agents are server-side participants only. A state
 * without `user` keeps having none. Pure; returns a new object (or the input when it is not an
 * object).
 */
export function sanitizeClientAwareness(raw: unknown, caller: { email: string; name: string; picture: string | null }): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const out: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  delete out.run_id;
  if ("user" in out) {
    const email = caller.email.toLowerCase();
    out.user = { email, name: caller.name, picture: caller.picture, color: colorFor(email), kind: "human" } satisfies AwarenessUser;
  }
  return out;
}

/** true when a client-sent state claims to be someone other than `email` (or an agent) */
export function impersonates(raw: unknown, email: string): boolean {
  if (!raw || typeof raw !== "object") return false;
  const u = (raw as { user?: unknown }).user as Partial<AwarenessUser> | undefined;
  if (!u || typeof u !== "object") return false;
  return typeof u.email !== "string" || u.email.toLowerCase() !== email.toLowerCase() || u.kind === "agent";
}

/** A partial or foreign awareness value -> a full state, or null when it carries no user. */
export function normalizeAwareness(v: unknown): AwarenessState | null {
  if (!v || typeof v !== "object") return null;
  const s = v as Partial<AwarenessState>;
  const u = s.user as Partial<AwarenessUser> | undefined;
  if (!u || typeof u.email !== "string" || !u.email) return null;
  return {
    user: {
      email: u.email,
      name: typeof u.name === "string" && u.name ? u.name : u.email.split("@")[0],
      picture: typeof u.picture === "string" ? u.picture : null,
      color: typeof u.color === "string" ? u.color : colorFor(u.email),
      kind: u.kind === "agent" ? "agent" : "human",
    },
    frame: typeof s.frame === "number" && Number.isFinite(s.frame) ? Math.max(0, Math.round(s.frame)) : 0,
    selection: Array.isArray(s.selection) ? s.selection.filter((x): x is string => typeof x === "string") : [],
    playing: !!s.playing,
    tool: typeof s.tool === "string" ? s.tool : null,
    view: s.view === "watch" ? "watch" : "edit",
    at: typeof s.at === "number" ? s.at : undefined,
    run_id: typeof s.run_id === "string" ? s.run_id : null,
  };
}
