/**
 * YjsCutSession: the vendored edit bay's `CutSession` (web/cut/lib/api.ts) over the cut's live
 * Y.Doc (@hocuspocus/provider at `/collab`, layout in shared/ydoc.ts), plus what the shell around
 * the bay reads from the same doc.
 *
 * - `doc`: `ydocToCutDoc` of the live Y.Doc (repaired when a field-level merge broke the doc
 *   rules), republished on every remote timeline change with `remoteChanges.n` bumped and the
 *   writer (email, name, kind) + summary taken from the activity log entry of the same transaction.
 * - `save(doc, summary)`: one local transaction: the minimal per-field diff
 *   (`applyCutDocToY`) plus a log entry. If the live doc moved since the bay last saw it, the
 *   bay's change is first rebased onto it with the bay's registered merge (`setRebase`,
 *   three-way, repaired) so a save never reverts someone else's edit.
 * - Repairs are written back by exactly one client: the lowest awareness clientID.
 * - Presence: awareness state (shared/protocol/awareness.ts). `people` is everyone in the cut
 *   (me first, merged per person / agent run, web/lib/presence.ts); `presence` is the bay's list
 *   of the others.
 * - Side state, live for everyone: `chat` (agent thread), `log` (activity), `jobStates`
 *   (renders, media processing, agent runs), the cut name (`info`).
 * - `canEdit`: the cut role, confirmed by the server's auth scope (viewers are read-only).
 * - Media: `GET /api/cuts/:id/media`, re-read when a media job changes (and polled while
 *   something is processing). Uploads: `POST /media` then an XHR `PUT` of the File (streamed by
 *   the browser, never read into memory) with progress; the bin shows Uploading / Processing /
 *   Ready / failed per item (web/lib/media-state.ts). Playback: the proxy when ready, else the
 *   original; filmstrips from `/thumb`, waveforms from `/peaks.bin`.
 * - `saveDebounceMs` (default 150): the bay hands edits over quickly so others see them live.
 */
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { normalizeDoc } from "../../shared/model/doc";
import { threeWayMerge } from "../../shared/model/merge";
import type { CutDoc, CutMedia } from "../../shared/model/types";
import {
  colorFor,
  collabCloseKind,
  COLLAB_CLOSE,
  mediaJobsSignature,
  mediaUrls,
  roleCanEdit,
  type CollabCloseKind,
  type AwarenessState,
  type ChatMessage,
  type Cut,
  type JobState,
  type LogEntry,
  type Me,
  type Media,
  type Member,
  type PeaksMeta,
} from "../../shared/protocol";
import { commitCutDoc, cutTypes, isRepairLeader, isYDocInitialized, lastLog, readChat, readInfo, readJobs, readLog, repairCutDoc, touchesLog, touchesTimeline, ydocToCutDoc } from "../../shared/ydoc";
import type { CutDocJson, CutMember, CutPerson, CutSession, PresenceEntry, RebaseFn, RemoteChangeSignal, SaveState, SessionJob } from "../cut/lib/api";
import type { MediaStatus } from "../cut/lib/readiness";
import { api, apiHeaders, ApiFailure, withAs, wsUrl } from "./api";
import { deriveMediaStatus, playableUrl, splitUploadable, type UploadProgress } from "./media-state";
import { participantsFrom, presenceEntries, type Participant } from "./presence";

export interface YjsCutSessionOptions {
  cut: Cut;
  me: Me;
  /** ms the bay waits after an edit before saving (default 150) */
  saveDebounceMs?: number;
  /** full ws(s):// URL of the collab endpoint (default: this origin + cut.collab.path, with the dev `?as=`) */
  collabUrl?: string;
  /** load the media list from the API (default true) */
  loadMedia?: boolean;
}

/** transaction origin of this session's own writes (remote = anything else) */
interface LocalOrigin {
  readonly session: YjsCutSession;
}

export type NoticeTone = "info" | "ok" | "warn" | "error";

const POLL_MS = 4000;

export class YjsCutSession implements CutSession {
  // ---- what the bay reads (reactive)
  doc = $state.raw<CutDocJson | null>(null);
  docVersion = $state(0);
  media = $state.raw<Media[]>([]);
  saveState = $state<SaveState>("saved");
  saveError = $state<string | undefined>(undefined);
  remoteChanges = $state.raw<RemoteChangeSignal>({ n: 0, version: 0, by: null, rebased: false, at: 0, summary: null });
  canEdit = $state(false);
  me = $state.raw<CutPerson | null>(null);
  members = $state.raw<CutMember[]>([]);
  cut = $state.raw<{ id: string; name: string; role: string } | null>(null);
  presence = $state.raw<PresenceEntry[]>([]);
  jobs = $state.raw<SessionJob[]>([]);
  /**
   * connecting | syncing | ready | reconnecting | offline | denied (refused at connect) |
   * closed (the server closed the socket for good: see `closed`)
   */
  status = $state("connecting");
  /** why the server closed /collab for good (access removed, cut deleted, change too large); no reconnect */
  closed = $state.raw<{ kind: CollabCloseKind; reason: string } | null>(null);
  synced = $state(false);
  readonly saveDebounceMs: number;

  // ---- what the shell reads (reactive)
  /** the cut row as the API last returned it (general access, owner, members) */
  row = $state.raw<Cut>(null as unknown as Cut);
  /** everyone in the cut now, me first (merged per person / agent run) */
  people = $state.raw<Participant[]>([]);
  /** the agent thread */
  chat = $state.raw<ChatMessage[]>([]);
  /** activity, oldest first */
  log = $state.raw<LogEntry[]>([]);
  /** every live job (renders, media processing, agent runs), oldest first */
  jobStates = $state.raw<JobState[]>([]);
  /** this tab's uploads by media id */
  uploads = $state.raw<Record<string, UploadProgress>>({});
  /** per-media status (the bay's `mediaRev` reads it, so the bin and viewer refresh) */
  mediaStatus = $state.raw<Record<string, MediaStatus>>({});
  /** the media list could not be read (501 until the media module lands, or an error) */
  mediaUnavailable = $state<string | null>(null);

  /** the shell's toast channel (the editor wires it to the bay's toasts) */
  onNotice: ((text: string, tone: NoticeTone) => void) | null = null;
  /** an upload turned out to be a file the cut already has (server dedupe): `from` is gone, `to` is the media */
  onUploadReplaced: ((from: string, to: Media) => void) | null = null;

  readonly ydoc = new Y.Doc();
  readonly provider: HocuspocusProvider;
  readonly cutId: string;
  private readonly origin: LocalOrigin = { session: this };
  /** JSON of the timeline the bay was last given (the base of its next save) */
  private base: string | null = null;
  private rebaseFn: RebaseFn | null = null;
  private editorFlush: (() => Promise<void>) | null = null;
  private mediaById = new Map<string, Media>();
  private mediaReload: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private mediaJobsKey: string | null = null;
  private local: AwarenessState;
  private destroyed = false;
  private role = $state<Cut["role"]>("viewer");
  private authCount = 0;
  private uploadQueue: Promise<void> = Promise.resolve();
  private activeUploads = 0;

  constructor(opts: YjsCutSessionOptions) {
    const { cut, me } = opts;
    this.cutId = cut.id;
    this.role = cut.role;
    this.row = cut;
    this.saveDebounceMs = opts.saveDebounceMs ?? 150;
    this.me = { email: me.email, name: me.name, picture: me.picture };
    this.cut = { id: cut.id, name: cut.name, role: cut.role };
    this.setMembers(cut.members);
    this.canEdit = cut.can_edit;
    this.local = {
      user: { email: me.email, name: me.name, picture: me.picture, color: colorFor(me.email), kind: "human" },
      frame: 0,
      selection: [],
      playing: false,
      tool: null,
      view: "edit",
      at: Date.now(),
    };

    this.ydoc.on("afterTransaction", this.onTransaction);
    this.provider = new HocuspocusProvider({
      url: opts.collabUrl ?? wsUrl(cut.collab.path),
      name: cut.collab.document,
      document: this.ydoc,
      onAuthenticated: ({ scope }) => this.onAuthenticated(scope),
      onClose: ({ event }) => this.onClose(event),
      onAuthenticationFailed: ({ reason }) => {
        this.status = "denied";
        this.saveState = "error";
        this.saveError = reason || "You don't have access to this cut.";
      },
      onSynced: () => this.onSynced(),
      onStatus: ({ status }) => {
        if (this.status === "denied" || this.status === "closed") return;
        this.status = status === "connected" ? (this.synced ? "ready" : "syncing") : status === "connecting" ? (this.synced ? "reconnecting" : "connecting") : "offline";
        this.updateSaveState();
      },
      onUnsyncedChanges: () => this.updateSaveState(),
      onAwarenessChange: () => this.onAwareness(),
    });
    this.provider.setAwarenessField("user", this.local.user);
    this.pushAwareness();
    if (typeof window !== "undefined") window.addEventListener("beforeunload", this.onBeforeUnload);
    if (opts.loadMedia !== false) {
      void this.loadMedia();
      this.pollTimer = setInterval(() => this.pollMedia(), POLL_MS);
    }
  }

  /** the caller's role on this cut */
  get myRole(): Cut["role"] {
    return this.role;
  }

  /** the owner manages members and general access */
  get isOwner(): boolean {
    return this.role === "owner";
  }

  // ---------------------------------------------------------------- connection

  /**
   * The server confirmed (or, mid-session, changed) what I may do. A second `authenticated`
   * arrives when my role changes while I'm in the cut: re-read the cut row and say so.
   */
  private onAuthenticated(scope: string): void {
    this.authCount += 1;
    const could = this.canEdit;
    const writable = scope === "read-write";
    this.canEdit = writable && (roleCanEdit(this.role) || this.authCount > 1);
    if (this.authCount === 1) return;
    void api("GET /api/cuts/:id", { params: { id: this.cutId } })
      .then((row) => {
        if (this.destroyed) return;
        this.role = row.role;
        this.setRow(row);
        this.canEdit = writable && row.can_edit;
        if (this.canEdit !== could) this.notice(this.canEdit ? "You can edit this cut now." : "You can watch this cut now; editing was turned off for you.", "info");
      })
      .catch(() => {
        if (this.canEdit !== could) this.notice(this.canEdit ? "You can edit this cut now." : "Editing was turned off for you.", "info");
      });
  }

  /** the server closed the socket: for access removed, cut deleted or a too-large change, stop for good */
  private onClose(event: { code: number; reason?: string }): void {
    const kind = collabCloseKind(event.code);
    if (!kind || kind === "restarting" || this.destroyed) return;
    this.closed = { kind, reason: event.reason || COLLAB_CLOSE[kind].reason };
    this.status = "closed";
    this.canEdit = false;
    this.saveState = "error";
    this.saveError = this.closed.reason;
    // the same thing would happen again: don't reconnect
    this.provider?.disconnect();
    queueMicrotask(() => this.provider?.disconnect());
  }

  // ---------------------------------------------------------------- doc in

  private onSynced(): void {
    if (this.destroyed) return;
    this.synced = true;
    if (this.status !== "denied" && this.status !== "closed") this.status = "ready";
    this.refreshSide(null);
    if (!isYDocInitialized(this.ydoc)) return; // the server seeds every cut; wait for it
    const current = ydocToCutDoc(this.ydoc);
    if (this.base === null) this.publish(current, null);
    else if (JSON.stringify(current) !== this.base) this.publish(current, null); // changed while we were away
    this.updateSaveState();
  }

  private onTransaction = (tr: Y.Transaction): void => {
    if (this.destroyed || !this.synced) return; // the first sync publishes in onSynced
    const local = tr.origin === this.origin;
    if (!local && touchesTimeline(tr, this.ydoc)) this.onRemoteTimeline(tr);
    this.refreshSide(tr);
  };

  /** someone else changed the timeline: repair if needed, publish, signal the bay */
  private onRemoteTimeline(tr: Y.Transaction): void {
    if (!isYDocInitialized(this.ydoc)) return;
    const current = ydocToCutDoc(this.ydoc);
    if (JSON.stringify(current) === this.base) return;
    this.publish(current, touchesLog(tr, this.ydoc) ? lastLog(this.ydoc) : null);
  }

  private publish(current: CutDoc, log: Pick<LogEntry, "by" | "summary"> & Partial<LogEntry> | null, rebased = false): void {
    const r = repairCutDoc(current);
    if (r.repaired && r.ok && this.canEdit && this.isRepairLeader()) {
      // exactly one client writes the deterministic repair back
      commitCutDoc(this.ydoc, r.doc, { origin: this.origin, repair: false, log: { by: this.me!.email, name: this.me!.name, summary: "repaired a merge", kind: "human" } });
    }
    const first = this.base === null;
    this.base = JSON.stringify(r.doc);
    this.doc = r.doc as unknown as CutDocJson;
    if (first) return;
    this.docVersion += 1;
    this.remoteChanges = {
      n: this.remoteChanges.n + 1,
      version: this.docVersion,
      by: log?.by ?? null,
      rebased,
      at: Date.now(),
      summary: log?.summary ?? null,
      name: log?.name ?? null,
      kind: log?.kind ?? null,
      onBehalfOf: log?.on_behalf_of ?? null,
      agentKey: log?.agent_key ?? null,
    };
  }

  private isRepairLeader(): boolean {
    const states = this.provider?.awareness?.getStates();
    return isRepairLeader(this.ydoc.clientID, states ? states.keys() : []);
  }

  /** chat, activity, jobs, live rename: re-read what the transaction touched (everything when null) */
  private refreshSide(tr: Y.Transaction | null): void {
    const t = cutTypes(this.ydoc);
    const roots = tr ? changedRoots(tr) : null;
    const hit = (type: Y.AbstractType<unknown>) => !roots || roots.has(type);
    if (hit(t.chat as unknown as Y.AbstractType<unknown>)) this.chat = readChat(this.ydoc);
    if (hit(t.log as unknown as Y.AbstractType<unknown>)) this.log = readLog(this.ydoc);
    if (hit(t.jobs as unknown as Y.AbstractType<unknown>)) this.onJobs(readJobs(this.ydoc));
    if (hit(t.info as unknown as Y.AbstractType<unknown>)) {
      const info = readInfo(this.ydoc);
      if (info.name && this.cut && info.name !== this.cut.name) this.cut = { ...this.cut, name: info.name };
    }
  }

  private onJobs(all: JobState[]): void {
    this.jobStates = all;
    const running = all.filter((j) => j.state === "queued" || j.state === "running");
    const next: SessionJob[] = running.map((j) => ({ key: j.id, label: j.label, done: j.done, total: j.total }));
    if (JSON.stringify(next) !== JSON.stringify(this.jobs)) this.jobs = next;
    // a media job appeared or changed state: the bin re-reads the media list
    const key = mediaJobsSignature(all);
    if (key !== this.mediaJobsKey) {
      const first = this.mediaJobsKey === null;
      this.mediaJobsKey = key;
      if (!first) this.scheduleMediaReload();
    }
    this.updateMediaStatus();
  }

  // ---------------------------------------------------------------- doc out

  async save(docJson: CutDocJson, summary?: string): Promise<void> {
    if (this.destroyed || !this.canEdit || !this.me) return;
    if (!isYDocInitialized(this.ydoc)) return;
    const next = docJson as unknown as CutDoc;
    const current = ydocToCutDoc(this.ydoc);
    let toWrite = next;
    let rebased = false;
    if (this.base !== null && JSON.stringify(current) !== this.base) {
      // the live doc moved since the bay last saw it: replay the bay's change on top of it
      const base = JSON.parse(this.base) as CutDocJson;
      toWrite = this.rebaseFn
        ? normalizeDoc(this.rebaseFn({ base, local: docJson, remote: current as unknown as CutDocJson, remoteVersion: this.docVersion, by: null }))
        : threeWayMerge(normalizeDoc(base), normalizeDoc(next), normalizeDoc(current)).doc;
      rebased = true;
    }
    try {
      const r = commitCutDoc(this.ydoc, toWrite, {
        origin: this.origin,
        log: { by: this.me.email, name: this.me.name, summary: summary || "edited the cut", kind: "human" },
      });
      const written = ydocToCutDoc(this.ydoc);
      if (rebased || r.repaired) this.publish(written, { by: this.me.email, summary: summary || "" }, true);
      else {
        // our own write: `doc` stays truthful (the bay keeps its own copy and ignores this)
        this.base = JSON.stringify(written);
        this.doc = written as unknown as CutDocJson;
      }
      this.saveError = undefined;
      if (this.saveState === "error") this.saveState = "saved";
    } catch (err) {
      this.saveState = "error";
      this.saveError = (err as Error).message;
      return;
    }
    this.updateSaveState();
  }

  async flush(): Promise<void> {
    // writes land in the Y.Doc synchronously; the provider sends them at once
  }

  setRebase(fn: RebaseFn | null): void {
    this.rebaseFn = fn;
  }

  setEditorFlush(fn: (() => Promise<void>) | null): void {
    this.editorFlush = fn;
  }

  private updateSaveState(): void {
    if (this.status === "denied" || this.status === "closed") return;
    if (this.saveState === "error" && this.saveError) return;
    const unsynced = this.provider?.hasUnsyncedChanges ?? false;
    const connected = this.status === "ready" || this.status === "syncing";
    this.saveState = !unsynced ? "saved" : connected ? "saving" : "offline";
  }

  private onBeforeUnload = (e: BeforeUnloadEvent): void => {
    void this.editorFlush?.();
    if (this.activeUploads > 0) {
      // closing the tab stops the upload: ask first
      e.preventDefault();
      e.returnValue = "";
    }
  };

  // ---------------------------------------------------------------- the cut row

  /** rename the cut (editors; `PATCH /api/cuts/:id`); the new name shows at once, reverts on failure */
  async rename(name: string): Promise<void> {
    const next = name.trim();
    if (!this.cut || !next || next === this.cut.name) return;
    const prev = this.cut.name;
    this.cut = { ...this.cut, name: next };
    try {
      const row = await api("PATCH /api/cuts/:id", { params: { id: this.cutId }, body: { name: next } });
      this.row = row;
      this.cut = { ...this.cut, name: row.name };
    } catch (err) {
      if (this.cut?.name === next) this.cut = { ...this.cut, name: prev };
      throw err;
    }
  }

  /** the cut row changed (share dialog: access, members) */
  setRow(row: Cut): void {
    this.row = row;
    this.role = row.role;
    if (this.cut) this.cut = { ...this.cut, role: row.role };
    this.setMembers(row.members);
  }

  setMembers(list: Member[]): void {
    this.members = list.map((m) => ({ email: m.email, name: m.name, picture: m.picture, role: m.role, added_by: m.added_by, added_at: m.added_at }));
  }

  // ---------------------------------------------------------------- presence

  setPresence(p: { frame: number; selection: string[] }): void {
    this.local = { ...this.local, frame: p.frame, selection: p.selection, at: Date.now() };
    this.pushAwareness();
  }

  /** extra awareness fields (playing, tool, view) */
  setActivity(p: Partial<Pick<AwarenessState, "playing" | "tool" | "view">>): void {
    this.local = { ...this.local, ...p, at: Date.now() };
    this.pushAwareness();
  }

  private pushAwareness(): void {
    if (this.destroyed) return;
    this.provider?.awareness?.setLocalState({ ...this.local });
  }

  private onAwareness(): void {
    const states = this.provider?.awareness?.getStates();
    if (!states || this.destroyed) return;
    const people = participantsFrom(states, this.ydoc.clientID, this.me?.email);
    this.people = people;
    const next = presenceEntries(people);
    if (JSON.stringify(next) !== JSON.stringify(this.presence)) this.presence = next;
  }

  /** everyone in the cut right now, me included (kept for QA scripts) */
  get participants(): Participant[] {
    return this.people;
  }

  // ---------------------------------------------------------------- notices

  private notice(text: string, tone: NoticeTone): void {
    if (this.onNotice) this.onNotice(text, tone);
    else if (tone === "error" || tone === "warn") console.warn(`orb cut lite: ${text}`);
  }

  // ---------------------------------------------------------------- media

  async loadMedia(): Promise<void> {
    try {
      const list = await api("GET /api/cuts/:id/media", { params: { id: this.cutId } });
      if (this.destroyed) return;
      this.mediaUnavailable = null;
      // keep this tab's uploads that the list does not have yet (POST raced the GET)
      const ids = new Set(list.map((m) => m.id));
      const pending = this.media.filter((m) => !ids.has(m.id) && this.uploads[m.id]);
      this.setMediaList([...list, ...pending]);
    } catch (err) {
      if (this.destroyed) return;
      // 501 until the media module lands: an empty bin, said quietly
      if (err instanceof ApiFailure && err.notImplemented) this.mediaUnavailable = "Media isn't available yet.";
      else {
        this.mediaUnavailable = "Couldn't load the media list.";
        console.warn("orb cut lite: media list failed:", (err as Error).message);
      }
    }
  }

  private setMediaList(list: Media[]): void {
    this.mediaById = new Map(list.map((m) => [m.id, m]));
    this.media = list;
    this.updateMediaStatus();
  }

  private upsertMedia(m: Media): void {
    this.setMediaList([...this.media.filter((x) => x.id !== m.id), m]);
  }

  private removeMedia(id: string): void {
    this.setMediaList(this.media.filter((x) => x.id !== id));
    this.setUpload(id, null);
  }

  private scheduleMediaReload(): void {
    if (this.mediaReload) clearTimeout(this.mediaReload);
    this.mediaReload = setTimeout(() => void this.loadMedia(), 300);
  }

  /** while something is uploading (elsewhere) or processing, re-read the list now and then */
  private pollMedia(): void {
    if (this.destroyed || this.mediaUnavailable === "Media isn't available yet.") return;
    if (typeof document !== "undefined" && document.hidden) return;
    const waiting = this.media.some((m) => (m.status === "processing" || m.status === "uploading") && !this.uploads[m.id]);
    if (waiting) void this.loadMedia();
  }

  private updateMediaStatus(): void {
    const jobs = new Map(this.jobStates.filter((j) => j.kind === "media").map((j) => [j.id, j]));
    const out: Record<string, MediaStatus> = {};
    for (const m of this.media) out[m.id] = deriveMediaStatus(m, this.uploads[m.id], jobs.get(m.id));
    this.mediaStatus = out;
  }

  private setUpload(id: string, p: UploadProgress | null): void {
    const next = { ...this.uploads };
    if (p) next[id] = p;
    else delete next[id];
    this.uploads = next;
    this.updateMediaStatus();
  }

  localPath(): string | null {
    return null;
  }

  /** the row of a media id (shell: names, sizes) */
  mediaRow(mediaId: string): Media | undefined {
    return this.mediaById.get(mediaId);
  }

  mediaUrl(mediaId: string): string | null {
    const m = this.mediaById.get(mediaId);
    const u = m ? playableUrl(m) : null;
    return u ? withAs(u) : null;
  }

  posterUrl(mediaId: string): string | null {
    const p = this.mediaById.get(mediaId)?.poster_url;
    return p ? withAs(p) : null;
  }

  mediaState(mediaId: string): MediaStatus {
    const st = this.mediaStatus[mediaId] ?? deriveMediaStatus(this.mediaById.get(mediaId), this.uploads[mediaId], null);
    if (st.state === "local") return { state: "local", path: this.mediaUrl(mediaId) ?? "" };
    return st;
  }

  async thumbs(mediaId: string, times: number[], height?: number): Promise<(string | null)[]> {
    const m = this.mediaById.get(mediaId);
    if (!m || m.status !== "ready" || m.kind === "audio") return times.map(() => null);
    return times.map((t) => withAs(mediaUrls.thumb(mediaId, Math.round(t * 1000) / 1000, height)));
  }

  async peaks(mediaId: string): Promise<{ path: string | null; buckets?: number; per_second?: number; duration?: number } | null> {
    const m = this.mediaById.get(mediaId);
    if (!m?.peaks_url || m.status !== "ready") return null;
    try {
      const res = await fetch(m.peaks_url, { headers: apiHeaders() });
      if (!res.ok) return null;
      const meta = (await res.json()) as PeaksMeta;
      return { path: meta.has_audio && meta.url ? withAs(meta.url) : null, buckets: meta.buckets, per_second: meta.per_second, duration: meta.duration };
    } catch {
      return null;
    }
  }

  /**
   * Upload browser files as media of this cut: `POST /media` for each (the bin shows the item at
   * once), then the bytes one file at a time in the background (XHR `PUT`, progress per item).
   * Resolves with the created media once every POST answered; rejects when none could start.
   */
  async uploadFiles(files: File[]): Promise<CutMedia[]> {
    if (!this.canEdit) throw new Error("Uploading needs editor access.");
    const { ok, rejected } = splitUploadable(files);
    if (rejected.length) this.notice(`Skipped ${rejected.length === 1 ? rejected[0] : `${rejected.length} files`}: only video, audio and image files can be added.`, "warn");
    const created: Media[] = [];
    for (const f of ok) {
      let res;
      try {
        res = await api("POST /api/cuts/:id/media", { params: { id: this.cutId }, body: { name: f.name, size: f.size, mime: f.type || "application/octet-stream" } });
      } catch (err) {
        if (err instanceof ApiFailure && err.notImplemented) throw new Error("uploading isn't available yet", { cause: err });
        if (!created.length) throw err;
        this.notice(`Couldn't upload ${f.name}: ${(err as Error).message}`, "error");
        continue;
      }
      if (this.destroyed) break;
      const { media, upload_url } = res;
      this.setUpload(media.id, { name: f.name, loaded: 0, total: f.size });
      this.upsertMedia(media);
      created.push(media);
      this.activeUploads++;
      this.uploadQueue = this.uploadQueue.then(() => this.putFile(media, upload_url, f)).finally(() => this.activeUploads--);
    }
    return created;
  }

  /** one file's bytes, streamed by the browser from disk, with progress */
  private putFile(media: Media, url: string, file: File): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.destroyed) return resolve();
      const xhr = new XMLHttpRequest();
      let last = 0;
      const fail = (why: string) => {
        if (this.destroyed) return resolve();
        this.setUpload(media.id, { name: file.name, loaded: 0, total: file.size, error: why });
        this.notice(`Couldn't upload ${file.name}: ${why}`, "error");
        // a half-uploaded item is no use to anyone: remove it quietly
        api("DELETE /api/media/:mid", { params: { mid: media.id }, query: { force: "1" } })
          .then(() => this.removeMedia(media.id))
          .catch(() => {});
        resolve();
      };
      xhr.open("PUT", url);
      for (const [k, v] of Object.entries(apiHeaders({ "content-type": file.type || "application/octet-stream" }))) xhr.setRequestHeader(k, v);
      xhr.upload.onprogress = (e) => {
        const now = Date.now();
        if (this.destroyed || (now - last < 120 && e.loaded < e.total)) return;
        last = now;
        this.setUpload(media.id, { name: file.name, loaded: e.loaded, total: e.lengthComputable ? e.total : file.size });
      };
      xhr.onload = () => {
        if (this.destroyed) return resolve();
        if (xhr.status >= 200 && xhr.status < 300) {
          const row = parseJson<Media>(xhr.responseText);
          this.setUpload(media.id, null);
          if (row && row.id !== media.id) {
            // the cut already had these bytes: the server dropped this upload and answered the existing media
            this.removeMedia(media.id);
            this.upsertMedia(row);
            this.notice(`${file.name} is already in this cut${row.name !== file.name ? ` as ${row.name}` : ""}.`, "info");
            this.onUploadReplaced?.(media.id, row);
          } else if (row) this.upsertMedia(row);
          this.scheduleMediaReload();
          return resolve();
        }
        let detail = `${xhr.status} ${xhr.statusText}`.trim();
        try {
          const b = JSON.parse(xhr.responseText) as { detail?: string };
          if (b?.detail) detail = b.detail;
        } catch {
          /* not json */
        }
        fail(xhr.status === 501 ? "uploading isn't available yet." : detail);
      };
      xhr.onerror = () => fail("the connection dropped.");
      xhr.onabort = () => fail("the upload was stopped.");
      xhr.send(file);
    });
  }

  // ---------------------------------------------------------------- teardown

  destroy(): void {
    if (this.destroyed) return;
    void this.editorFlush?.();
    this.destroyed = true;
    if (typeof window !== "undefined") window.removeEventListener("beforeunload", this.onBeforeUnload);
    if (this.mediaReload) clearTimeout(this.mediaReload);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.ydoc.off("afterTransaction", this.onTransaction);
    this.provider.destroy();
    this.ydoc.destroy();
  }

  /** the raw Y types (debugging) */
  get types() {
    return cutTypes(this.ydoc);
  }
}

function parseJson<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** the top-level shared types a transaction changed (nested changes count for their root) */
function changedRoots(tr: Y.Transaction): Set<Y.AbstractType<unknown>> {
  const out = new Set<Y.AbstractType<unknown>>();
  for (const type of tr.changed.keys()) {
    let t: Y.AbstractType<unknown> | null = type as Y.AbstractType<unknown>;
    while (t && t._item) t = t._item.parent as Y.AbstractType<unknown> | null;
    if (t) out.add(t);
  }
  return out;
}
