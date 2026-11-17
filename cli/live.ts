/**
 * Follow a cut's live Y.Doc (`/collab`, Hocuspocus) from the terminal, read-only and invisible
 * (no awareness state): `ocl ask --wait` streams the agent's chat reply as it is written. The
 * upgrade carries the same credentials as the API (Bearer key or the dev `x-dev-user`).
 */
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";
import type { ChatMessage } from "../shared/protocol/collab";

export interface LiveDoc {
  ydoc: Y.Doc;
  /** resolves when the first sync completed, rejects on auth failure / timeout */
  ready: Promise<void>;
  close(): void;
}

export function wsUrlFor(base: string, path: string): string {
  const u = new URL(path, `${base}/`);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  return u.toString();
}

export function openLiveDoc(base: string, collab: { path: string; document: string }, headers: Record<string, string>, timeoutMs = 15_000): LiveDoc {
  const extra = { ...headers, "user-agent": "orb-cut-lite-cli" };
  let settle: { resolve: () => void; reject: (e: Error) => void } | null = null;
  const ready = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  class AuthedWebSocket extends WebSocket {
    constructor(address: string | URL, protocols?: string | string[]) {
      super(address, protocols, { headers: extra });
      // the provider retries forever; a refused upgrade (401/403) will not get better
      this.on("error", (err: Error) => {
        const m = /Unexpected server response: (\d+)/.exec(err.message);
        if (m && (m[1] === "401" || m[1] === "403")) settle?.reject(new Error(`the server refused the live connection (HTTP ${m[1]})`));
      });
    }
  }
  const ydoc = new Y.Doc();
  const socket = new HocuspocusProviderWebsocket({ url: wsUrlFor(base, collab.path), WebSocketPolyfill: AuthedWebSocket });
  const timer = setTimeout(() => settle?.reject(new Error("timed out connecting to the live cut")), timeoutMs);
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: collab.document,
    document: ydoc,
    onSynced: () => {
      clearTimeout(timer);
      settle?.resolve();
    },
    onAuthenticationFailed: ({ reason }) => {
      clearTimeout(timer);
      settle?.reject(new Error(reason || "not allowed"));
    },
  });
  provider.attach();
  // invisible: a reader, not a participant
  provider.awareness?.setLocalState(null);
  return {
    ydoc,
    ready,
    close() {
      clearTimeout(timer);
      try {
        provider.destroy();
      } catch {}
      try {
        socket.destroy();
      } catch {}
      ydoc.destroy();
    },
  };
}

/**
 * Turns successive chat snapshots into terminal output for one run: the agent's reply as it grows
 * (only the new text is written) and one line per tool message.
 */
export class ChatFollower {
  private printed = "";
  private replyId: string | null = null;
  private seenTools = new Set<string>();
  private midLine = false;

  constructor(
    private readonly runId: string,
    private readonly write: (s: string) => void,
    private readonly tool: (s: string) => string = (s) => s,
  ) {}

  /** the agent message of the run (once it exists) */
  reply(chat: readonly ChatMessage[]): ChatMessage | null {
    return chat.find((m) => m.role === "agent" && m.run_id === this.runId) ?? null;
  }

  update(chat: readonly ChatMessage[]): void {
    // the reply's new text first, then tool calls seen since the last snapshot
    const r = this.reply(chat);
    if (r) {
      this.replyId = r.id;
      const text = r.text ?? "";
      if (text.startsWith(this.printed)) {
        const add = text.slice(this.printed.length);
        if (add) {
          this.write(add);
          this.midLine = !add.endsWith("\n");
        }
      } else if (text) {
        // rewritten (not appended): show the whole current text again
        this.write(`${this.midLine ? "\n" : ""}${text}`);
        this.midLine = !text.endsWith("\n");
      }
      this.printed = text;
    }
    for (const m of chat) {
      if (m.run_id !== this.runId || m.role !== "tool" || !m.text || this.seenTools.has(m.id)) continue;
      this.seenTools.add(m.id);
      this.write(`${this.midLine ? "\n" : ""}${this.tool(`· ${m.text}`)}\n`);
      this.midLine = false;
    }
  }

  /** end the output on a fresh line */
  finish(): void {
    if (this.midLine) this.write("\n");
    this.midLine = false;
  }

  get hasReply(): boolean {
    return this.replyId !== null;
  }
}

