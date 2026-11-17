/**
 * The cut's shared agent thread (Y.Doc `chat`, `ChatMessage`) as the Agent panel shows it:
 * people's messages, the agent's replies, and the agent's tool steps folded into compact rows
 * under the reply they belong to. Pure.
 */
import { AGENT_PERSON, type AgentRun, type AgentRunStatus, type ChatMessage } from "../../shared/protocol";

export type ThreadBlock =
  | { kind: "user"; id: string; message: ChatMessage; mine: boolean }
  | { kind: "agent"; id: string; message: ChatMessage }
  | { kind: "tools"; id: string; runId: string | null; steps: ChatMessage[] }
  /** after the last block of a finished run: its outcome (edits, revert) */
  | { kind: "run-end"; id: string; runId: string };

/**
 * Blocks in thread order. Consecutive tool messages of one run fold into one `tools` block; a
 * `run-end` follows the last block of each run that `runs` knows as finished.
 */
export function threadBlocks(messages: ChatMessage[], opts: { me?: string | null; runs?: Map<string, Pick<AgentRun, "status">> } = {}): ThreadBlock[] {
  const out: ThreadBlock[] = [];
  const me = (opts.me ?? "").toLowerCase();
  for (const m of messages) {
    if (m.role === "tool") {
      const last = out[out.length - 1];
      if (last && last.kind === "tools" && last.runId === (m.run_id ?? null)) last.steps.push(m);
      else out.push({ kind: "tools", id: `tools-${m.id}`, runId: m.run_id ?? null, steps: [m] });
    } else if (m.role === "agent") {
      out.push({ kind: "agent", id: m.id, message: m });
    } else {
      out.push({ kind: "user", id: m.id, message: m, mine: !!me && m.by.toLowerCase() === me });
    }
  }
  if (!opts.runs?.size) return out;
  // a run's outcome goes after its last block
  const lastIndex = new Map<string, number>();
  out.forEach((b, i) => {
    const rid = b.kind === "tools" ? b.runId : b.kind === "agent" || b.kind === "user" ? b.message.run_id : null;
    if (rid) lastIndex.set(rid, i);
  });
  const withEnds: ThreadBlock[] = [];
  out.forEach((b, i) => {
    withEnds.push(b);
    for (const [rid, idx] of lastIndex) {
      if (idx !== i) continue;
      const st = opts.runs!.get(rid)?.status;
      if (st && isFinished(st)) withEnds.push({ kind: "run-end", id: `end-${rid}`, runId: rid });
    }
  });
  return withEnds;
}

export function isFinished(s: AgentRunStatus): boolean {
  return s === "done" || s === "failed" || s === "cancelled";
}

export function isActive(s: AgentRunStatus | null | undefined): boolean {
  return s === "queued" || s === "running";
}

/** the run to show in the composer's status line: the newest queued/running one, else null */
export function activeRun<R extends Pick<AgentRun, "status" | "created_at">>(runs: R[]): R | null {
  let best: R | null = null;
  for (const r of runs) if (isActive(r.status) && (!best || r.created_at > best.created_at)) best = r;
  return best;
}

/** "Thinking", "Looking at frame 240": what the run is doing now, from its newest message */
export function runActivity(messages: ChatMessage[], runId: string, status: AgentRunStatus): string {
  if (status === "queued") return "Waiting to start";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.run_id !== runId) continue;
    if (m.role === "tool" && (m.status === "pending" || m.status === "streaming")) return m.text || toolLabel(m.tool);
    if (m.role === "agent" && m.status === "streaming") return "Writing a reply";
    break;
  }
  return "Thinking";
}

/** a readable name for a tool id when the message carries no text */
export function toolLabel(tool: string | null | undefined): string {
  if (!tool) return "Working";
  const t = tool.replace(/^cut[._]/, "").replace(/[._]+/g, " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** the agent's display name in the thread */
export function authorName(m: Pick<ChatMessage, "role" | "name" | "by">): string {
  if (m.role !== "user") return m.name && m.name !== AGENT_PERSON.email ? m.name : AGENT_PERSON.name;
  return m.name || m.by.split("@")[0];
}

/** chat text as paragraphs (blank-line separated); single newlines stay as line breaks via CSS */
export function paragraphs(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Safe inline formatting for chat text: HTML-escaped first, then `code` and **bold** only.
 * Newlines stay newlines (the bubble uses `white-space: pre-wrap`).
 */
export function inlineHtml(text: string): string {
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return esc.replace(/`([^`\n]+)`/g, "<code>$1</code>").replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
}

/** starter prompts for an empty thread */
export const STARTER_PROMPTS = [
  "Tighten the intro to 8 seconds",
  "Add a lower third with the speaker name",
  "Make scenes from the cuts and name them",
  "Find the shots that run long and trim them",
] as const;

/** starters for people who can only ask (viewers) */
export const QUESTION_PROMPTS = ["What happens in the first scene?", "How long is each chapter?", "Which shots have no audio?"] as const;
