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

/** Participant palette (no brand orange: orange is the logo's, and the playhead's). */
export const PRESENCE_COLORS = ["#5B8DEF", "#5BBE8A", "#C77DDB", "#E3C65B", "#5BC4C9", "#E06C8C", "#8F9BB3", "#7FD1AE", "#B48EF0", "#6EC1FF"] as const;

/** A stable colour for an email (same person, same colour, on every client). */
export function colorFor(email: string): string {
  let h = 0;
  for (let i = 0; i < email.length; i++) h = (h * 31 + email.charCodeAt(i)) >>> 0;
  return PRESENCE_COLORS[h % PRESENCE_COLORS.length];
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
