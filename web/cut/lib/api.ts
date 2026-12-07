/**
 * What the editing bay needs from the open cut: `<EditBay session={…} />`.
 *
 * The workspace's `cutStore` (store.svelte.ts, `CutSessionStore`) satisfies this structurally;
 * `MockCutSession` (mock.ts) does too, for the dev harness and tests. Everything marked optional
 * is a progressive enhancement the bay uses when present.
 *
 * Contract between bay and session:
 * - `doc` is the cut's current doc as JSON (the bay normalizes it into a `CutDoc`). The bay keeps
 *   its own working copy and an undo history; it calls `save(doc, summary)` (debounced 800 ms in
 *   the bay, then `flush()` if available) with a past-tense summary ("moved 3 clips").
 * - Orb Cut Lite: `saveDebounceMs` (optional) overrides that 800 ms; the live Y.Doc session uses
 *   ~150 ms so collaborators see edits land almost at once.
 * - The session saves with `base_version`; on 409 it rebases. The bay registers its merge via
 *   `setRebase` (three-way, base/local/remote → repaired valid doc).
 * - When someone else's change lands, the session updates `doc` and bumps `remoteChanges.n`.
 *   The bay then adopts `doc` (merging its own not-yet-sent edits) and toasts
 *   "<First name> <what changed>".
 * - `canEdit` false (viewer role) makes the bay read-only.
 */
import type { CutMedia } from "../../../shared/model/types";

export type { CutMedia } from "../../../shared/model/types";
export type { CutDoc as CutDocModel } from "../../../shared/model/types";
export type { CutPerson, CutMember, CutRole } from "./cut-events";
import type { CutMember, CutPerson } from "./cut-events";
import type { MediaStatus } from "./readiness";

/** a cut doc as JSON, as the session stores it */
export type CutDocJson = Record<string, unknown>;

/** the session's save status (the bay shows it in its header) */
export type SaveState = "saved" | "pending" | "saving" | "offline" | "conflict" | "error";

/** bumped whenever someone else's change reached `doc` */
export interface RemoteChangeSignal {
  /** increments on every remote change */
  n: number;
  version: number;
  /** who saved it (email), when known */
  by: string | null;
  /** the session merged unsaved local edits into it */
  rebased: boolean;
  /** local ms */
  at: number;
  /** what they did, when the session knows ("moved 3 clips") */
  summary?: string | null;
  /** Orb Cut Lite: the writer's display name, kind and (agents) who asked, from the activity log */
  name?: string | null;
  kind?: "human" | "agent" | null;
  onBehalfOf?: string | null;
  /** Orb Cut Lite: a person's agent through MCP / the CLI wrote it: its key's tag (its presence entry is `<email>#agent:<tag>`) */
  agentKey?: string | null;
}

export interface RebaseArgs {
  /** the doc both sides started from */
  base: CutDocJson;
  /** this session's doc with the unsaved edits */
  local: CutDocJson;
  /** what the cloud has now */
  remote: CutDocJson;
  remoteVersion: number;
  by: string | null;
}
export type RebaseFn = (a: RebaseArgs) => CutDocJson;

/** someone else editing this cut right now (optional; chips in the bay header) */
export interface PresenceEntry {
  email: string;
  name?: string | null;
  picture?: string | null;
  /** their playhead, timeline frames */
  frame?: number | null;
  /** clip/scene ids they have selected */
  selection?: string[];
  /** local ms of their last activity */
  at?: number;
  color?: string | null;
  /** Orb Cut Lite: a person or an agent run */
  kind?: "human" | "agent";
  /** Orb Cut Lite: the playhead tag when it is not the initials / "Agent" (someone's agent through MCP / the CLI: "FA agent") */
  tag?: string;
}

export interface SessionJob {
  key: string;
  label: string;
  done: number;
  total: number;
}

export interface CutSession {
  readonly doc: CutDocJson | null;
  readonly docVersion: number;
  readonly media: CutMedia[];
  /** local file for a media id (after pull); the bay plays it via `platform.fileUrl` */
  localPath(mediaId: string): string | null;
  /** save a new doc; the session debounces/retries; never rejects */
  save(doc: CutDocJson, summary?: string): Promise<void>;
  /** save what is pending now */
  flush?(): Promise<void>;
  readonly saveState: SaveState;
  readonly saveError?: string;
  readonly remoteChanges: RemoteChangeSignal;
  setRebase?(fn: RebaseFn | null): void;
  /** register the bay's flush (its debounced edits to `save`), so the window closing saves them */
  setEditorFlush?(fn: (() => Promise<void>) | null): void;
  /** editor or owner; false = the bay is read-only */
  readonly canEdit: boolean;
  readonly me: CutPerson | null;
  readonly members?: CutMember[];
  readonly cut?: { id?: string; name?: string; role?: string } | null;
  /** upload local files as media (desktop: from a file picker or a drop) */
  importFiles?(paths: string[], source?: Record<string, unknown> | null): Promise<CutMedia[]>;
  /** Orb Cut Lite (web): upload browser `File`s as media of this cut (bin's Import button, drops) */
  uploadFiles?(files: File[]): Promise<CutMedia[]>;
  /** Orb Cut Lite: why the media list is empty when it is not the cut's fault ("Media isn't available yet.") */
  readonly mediaUnavailable?: string | null;
  /** Orb Cut Lite: how long the bay waits after an edit before `save` (default 800 ms) */
  readonly saveDebounceMs?: number;
  readonly jobs?: SessionJob[];
  /** connection status of the session ("ready", "reconnecting", …) */
  readonly status?: string;
  /** a playable URL for a media id when there is no local file (dev/web); wins over localPath */
  mediaUrl?(mediaId: string): string | null;
  /** a poster/thumbnail URL for a media id */
  posterUrl?(mediaId: string): string | null;
  /** people editing this cut right now */
  readonly presence?: PresenceEntry[];
  /** tell collaborators where I am */
  setPresence?(p: { frame: number; selection: string[] }): void;

  // ---- what the bay, the monitors and the readiness pill read from the real store (all optional: a
  // session that lacks one is an older/mock session; callers fall back as the comments say)
  /** one media's download state: local / cloud / queued / downloading / failed / unavailable (default: local when `localPath`, else cloud) */
  mediaState?(mediaId: string): MediaStatus;
  /** local poster file for a media id (the bay shows it until the clip plays); `posterUrl` wins when both are given */
  posterPath?(mediaId: string): string | null;
  /** a URL that streams the media through the bridge's local server (plays while it downloads) */
  streamUrl?(mediaId: string): string | null;
  /** ask the session to download these media ids soon, ahead of the playhead (never rejects) */
  prefetch?(ids: string[]): Promise<void>;
  /** filmstrip frames of a local media at `times` (seconds), `height` px tall: a local path per time, null for a frame that could not be made (every slot null when the session cannot: not local, older bridge) */
  thumbs?(mediaId: string, times: number[], height?: number): Promise<(string | null)[]>;
  /** audio peaks of a local media in `buckets`: the peaks file's local path (bridge format; `path: null` = no audio), or null when the session cannot */
  peaks?(mediaId: string, buckets?: number): Promise<{ path: string | null; buckets?: number; duration?: number } | null>;
}

/** first name for toasts ("Felipe moved 3 clips"), from members or the email */
export function firstName(session: Pick<CutSession, "members" | "me">, email: string | null | undefined): string {
  if (!email) return "Someone";
  const all = [...(session.members ?? []), ...(session.me ? [session.me] : [])];
  const p = all.find((m) => m.email === email);
  const full = p?.name?.trim() || "";
  if (full && full !== email) return full.split(/\s+/)[0];
  const local = email.split("@")[0].split(/[._-]/)[0] || email;
  return local.charAt(0).toUpperCase() + local.slice(1);
}
