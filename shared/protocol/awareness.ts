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
  /**
   * Agents working through MCP or the `ocl` CLI with someone's personal key (server-made only,
   * server/capabilities/presence.ts): whose agent and which client. Absent for people and for the
   * cut's own agent (`run_id`). `user` is the key's owner (email, picture) with `kind: "agent"`,
   * `user.name` "Felipe's agent" and a colour from `EXTERNAL_AGENT_COLORS`.
   */
  agent?: ExternalAgent | null;
}

/** someone's agent in the cut through MCP / the CLI (`AwarenessState.agent`) */
export interface ExternalAgent {
  /** the key owner's name ("Felipe Arce") */
  owner: string;
  /** what it is: the key's name ("phi on my laptop"), or null */
  client: string | null;
  /** how it connects */
  via: "mcp" | "cli";
  /** an opaque, stable tag of the key: one participant per key */
  key: string;
}

/**
 * People's palette: calm, distinct hues that read on the dark UI. No orange (orange is the logo's
 * only) and no violet: violet is the agent's (`AGENT_COLOR`), so nobody is mistaken for it.
 */
export const PRESENCE_COLORS = ["#5B8DEF", "#5BBE8A", "#E3C65B", "#5BC4C9", "#E06C8C", "#8F9BB3", "#7FD1AE", "#6EC1FF", "#A3C95E"] as const;

/**
 * People's agents (MCP / CLI) get the agent family's hues around the cut agent's violet (indigo,
 * orchid, rose): none is a person's colour, the cut agent's, or orange. Picked per key
 * (`externalAgentColor`).
 */
export const EXTERNAL_AGENT_COLORS = ["#8C93F8", "#D48BE8", "#EC8DCF"] as const;

/** hue of `#rrggbb` in degrees (0..360) */
function hueOf(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (!d || Number.isNaN(d)) return 0;
  const h = (max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60;
  return h < 0 ? h + 360 : h;
}

/**
 * A stable colour for a key tag. `taken`: the colours other agents in the cut wear now; then the
 * free colour whose hue is farthest from theirs (two agents side by side read apart).
 */
export function externalAgentColor(tag: string, taken: Iterable<string> = []): string {
  let h = 0;
  for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) >>> 0;
  const own = EXTERNAL_AGENT_COLORS[h % EXTERNAL_AGENT_COLORS.length];
  const used = [...new Set([...taken].map((c) => c.toLowerCase()))].filter((c) => /^#[0-9a-f]{6}$/.test(c));
  if (!used.length) return own;
  const free = EXTERNAL_AGENT_COLORS.filter((c) => !used.includes(c.toLowerCase()));
  if (!free.length) return own;
  const gap = (c: string) => Math.min(...used.map((u) => Math.min(Math.abs(hueOf(c) - hueOf(u)), 360 - Math.abs(hueOf(c) - hueOf(u)))));
  let best = free[0];
  for (const c of free.slice(1)) if (gap(c) > gap(best) + 0.5) best = c;
  return best;
}

/** "Felipe Arce" -> "Felipe's agent" (the first name; the email's first part when there is no name) */
export function externalAgentName(owner: string, email = ""): string {
  const first = owner.trim().split(/\s+/)[0] || email.split("@")[0]?.split(/[._-]/)[0] || "Someone";
  return `${first}'s agent`;
}

/** what to call a participant: a person's name; "Felipe's agent · phi on my laptop" (or "· via MCP") for an external agent */
export function participantLabel(s: { user: Pick<AwarenessUser, "email" | "name" | "kind">; agent?: ExternalAgent | null }): string {
  const name = s.user.name || s.user.email;
  if (s.user.kind !== "agent" || !s.agent) return name;
  return `${name} · ${s.agent.client || `via ${s.agent.via === "cli" ? "CLI" : "MCP"}`}`;
}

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
  delete out.agent;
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

/** an `agent` value -> an ExternalAgent, or null */
function normalizeExternal(v: unknown): ExternalAgent | null {
  if (!v || typeof v !== "object") return null;
  const a = v as Partial<ExternalAgent>;
  if (typeof a.key !== "string" || !a.key) return null;
  return { owner: typeof a.owner === "string" ? a.owner : "", client: typeof a.client === "string" && a.client ? a.client : null, via: a.via === "cli" ? "cli" : "mcp", key: a.key };
}

/** A partial or foreign awareness value -> a full state, or null when it carries no user. */
export function normalizeAwareness(v: unknown): AwarenessState | null {
  if (!v || typeof v !== "object") return null;
  const s = v as Partial<AwarenessState>;
  const u = s.user as Partial<AwarenessUser> | undefined;
  if (!u || typeof u.email !== "string" || !u.email) return null;
  const external = u.kind === "agent" ? normalizeExternal(s.agent) : null;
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
    ...(external ? { agent: external } : {}),
  };
}
