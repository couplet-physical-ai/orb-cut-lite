/**
 * YjsCutSession: the vendored edit bay's `CutSession` (web/cut/lib/api.ts) over the cut's live
 * Y.Doc (@hocuspocus/provider at `/collab`, layout in shared/ydoc.ts).
 *
 * - `doc`: `ydocToCutDoc` of the live Y.Doc (repaired when a field-level merge broke the doc
 *   rules), republished on every remote timeline change with `remoteChanges.n` bumped and the
 *   writer + summary taken from the activity log entry of the same transaction.
 * - `save(doc, summary)`: one local transaction: the minimal per-field diff
 *   (`applyCutDocToY`) plus a log entry. If the live doc moved since the bay last saw it, the
 *   bay's change is first rebased onto it with the bay's registered merge (`setRebase`,
 *   three-way, repaired) so a save never reverts someone else's edit.
 * - Repairs are written back by exactly one client: the lowest awareness clientID.
 * - Presence: awareness state (shared/protocol/awareness.ts); `presence` lists the others.
 * - `canEdit`: the cut role, confirmed by the server's auth scope (viewers are read-only).
 * - Media: `GET /api/cuts/:id/media`; playback/poster/thumb/peaks URLs from the media API.
 * - `saveDebounceMs` (default 150): the bay hands edits over quickly so others see them live.
 */
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { normalizeDoc } from "../../shared/model/doc";
import { threeWayMerge } from "../../shared/model/merge";
import type { CutDoc, CutMedia } from "../../shared/model/types";
import { colorFor, mediaUrls, normalizeAwareness, roleCanEdit, type AwarenessState, type Cut, type Media, type Me, type PeaksMeta } from "../../shared/protocol";
import { commitCutDoc, cutTypes, isRepairLeader, isYDocInitialized, lastLog, readInfo, readJobs, repairCutDoc, touchesLog, touchesTimeline, ydocToCutDoc } from "../../shared/ydoc";
import type { CutDocJson, CutMember, CutPerson, CutSession, PresenceEntry, RebaseFn, RemoteChangeSignal, SaveState, SessionJob } from "../cut/lib/api";
import type { MediaStatus } from "../cut/lib/readiness";
import { api, apiHeaders, ApiFailure, withAs, wsUrl } from "./api";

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

export class YjsCutSession implements CutSession {
  // ---- what the bay reads (reactive)
  doc = $state.raw<CutDocJson | null>(null);
  docVersion = $state(0);
  media = $state.raw<CutMedia[]>([]);
  saveState = $state<SaveState>("saved");
  saveError = $state<string | undefined>(undefined);
  remoteChanges = $state.raw<RemoteChangeSignal>({ n: 0, version: 0, by: null, rebased: false, at: 0, summary: null });
  canEdit = $state(false);
  me = $state.raw<CutPerson | null>(null);
  members = $state.raw<CutMember[]>([]);
  cut = $state.raw<{ id: string; name: string; role: string } | null>(null);
  presence = $state.raw<PresenceEntry[]>([]);
  jobs = $state.raw<SessionJob[]>([]);
  /** connecting | syncing | ready | reconnecting | offline | denied */
  status = $state("connecting");
  synced = $state(false);
  readonly saveDebounceMs: number;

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
  private mediaJobsKey: string | null = null;
  private local: AwarenessState;
  private destroyed = false;
  private readonly role: string;

  constructor(opts: YjsCutSessionOptions) {
    const { cut, me } = opts;
    this.cutId = cut.id;
    this.role = cut.role;
    this.saveDebounceMs = opts.saveDebounceMs ?? 150;
    this.me = { email: me.email, name: me.name, picture: me.picture };
    this.cut = { id: cut.id, name: cut.name, role: cut.role };
    this.members = cut.members.map((m) => ({ email: m.email, name: m.name, picture: m.picture, role: m.role, added_by: m.added_by, added_at: m.added_at }));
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
      onAuthenticated: ({ scope }) => {
        this.canEdit = scope === "read-write" && roleCanEdit(this.role as Cut["role"]);
      },
      onAuthenticationFailed: ({ reason }) => {
        this.status = "denied";
        this.saveState = "error";
        this.saveError = reason || "You don't have access to this cut.";
      },
      onSynced: () => this.onSynced(),
      onStatus: ({ status }) => {
        if (this.status === "denied") return;
        this.status = status === "connected" ? (this.synced ? "ready" : "syncing") : status === "connecting" ? (this.synced ? "reconnecting" : "connecting") : "offline";
        this.updateSaveState();
      },
      onUnsyncedChanges: () => this.updateSaveState(),
      onAwarenessChange: () => this.onAwareness(),
    });
    this.provider.setAwarenessField("user", this.local.user);
    this.pushAwareness();
    if (typeof window !== "undefined") window.addEventListener("beforeunload", this.onBeforeUnload);
    if (opts.loadMedia !== false) void this.loadMedia();
  }

  // ---------------------------------------------------------------- doc in

  private onSynced(): void {
    if (this.destroyed) return;
    this.synced = true;
    if (this.status !== "denied") this.status = "ready";
    this.refreshSide();
    if (!isYDocInitialized(this.ydoc)) return; // the server seeds every cut; wait for it
    const current = ydocToCutDoc(this.ydoc);
    if (this.base === null) this.publish(current, null);
    else if (JSON.stringify(current) !== this.base) this.publish(current, null); // changed while we were away
    this.updateSaveState();
  }

  private onTransaction = (tr: Y.Transaction): void => {
    if (this.destroyed || tr.origin === this.origin) return;
    if (!this.synced) return; // the first sync publishes in onSynced
    if (touchesTimeline(tr, this.ydoc)) this.onRemoteTimeline(tr);
    this.refreshSide();
  };

  /** someone else changed the timeline: repair if needed, publish, signal the bay */
  private onRemoteTimeline(tr: Y.Transaction): void {
    if (!isYDocInitialized(this.ydoc)) return;
    const current = ydocToCutDoc(this.ydoc);
    if (JSON.stringify(current) === this.base) return;
    this.publish(current, touchesLog(tr, this.ydoc) ? lastLog(this.ydoc) : null);
  }

  private publish(current: CutDoc, log: { by: string; summary: string } | null, rebased = false): void {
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
    this.remoteChanges = { n: this.remoteChanges.n + 1, version: this.docVersion, by: log?.by ?? null, rebased, at: Date.now(), summary: log?.summary ?? null };
  }

  private isRepairLeader(): boolean {
    const states = this.provider?.awareness?.getStates();
    return isRepairLeader(this.ydoc.clientID, states ? states.keys() : []);
  }

  /** jobs, live rename, media refresh when a media job settles */
  private refreshSide(): void {
    const jobs = readJobs(this.ydoc);
    const running = jobs.filter((j) => j.state === "queued" || j.state === "running");
    const next: SessionJob[] = running.map((j) => ({ key: j.id, label: j.label, done: j.done, total: j.total }));
    if (JSON.stringify(next) !== JSON.stringify(this.jobs)) this.jobs = next;
    // a media job appeared or changed state: the bin re-reads the media list
    const mediaKey = jobs
      .filter((j) => j.kind === "media")
      .map((j) => `${j.id}:${j.state}`)
      .join();
    if (mediaKey !== this.mediaJobsKey) {
      const first = this.mediaJobsKey === null;
      this.mediaJobsKey = mediaKey;
      if (!first) this.scheduleMediaReload();
    }
    const info = readInfo(this.ydoc);
    if (info.name && this.cut && info.name !== this.cut.name) this.cut = { ...this.cut, name: info.name };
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
    if (this.status === "denied") return;
    if (this.saveState === "error" && this.saveError) return;
    const unsynced = this.provider?.hasUnsyncedChanges ?? false;
    const connected = this.status === "ready" || this.status === "syncing";
    this.saveState = !unsynced ? "saved" : connected ? "saving" : "offline";
  }

  private onBeforeUnload = (): void => {
    void this.editorFlush?.();
  };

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
    if (!states) return;
    const out: PresenceEntry[] = [];
    for (const [clientId, raw] of states) {
      if (clientId === this.ydoc.clientID) continue;
      const s = normalizeAwareness(raw);
      if (!s) continue;
      out.push({ email: s.user.email, name: s.user.name, picture: s.user.picture, frame: s.frame, selection: s.selection, at: s.at ?? Date.now(), color: s.user.color });
    }
    out.sort((a, b) => a.email.localeCompare(b.email));
    this.presence = out;
  }

  /** everyone in the cut right now, me included (header avatars) */
  get participants(): (AwarenessState & { clientId: number })[] {
    const states = this.provider?.awareness?.getStates();
    const out: (AwarenessState & { clientId: number })[] = [];
    if (!states) return out;
    for (const [clientId, raw] of states) {
      const s = normalizeAwareness(raw);
      if (s) out.push({ ...s, clientId });
    }
    return out;
  }

  // ---------------------------------------------------------------- media

  async loadMedia(): Promise<void> {
    try {
      const list = await api("GET /api/cuts/:id/media", { params: { id: this.cutId } });
      this.mediaById = new Map(list.map((m) => [m.id, m]));
      this.media = list;
    } catch (err) {
      // 501 until the media module lands: an empty bin
      if (!(err instanceof ApiFailure && err.notImplemented)) console.warn("orb cut lite: media list failed:", (err as Error).message);
    }
  }

  private scheduleMediaReload(): void {
    if (this.mediaReload) clearTimeout(this.mediaReload);
    this.mediaReload = setTimeout(() => void this.loadMedia(), 300);
  }

  localPath(): string | null {
    return null;
  }

  mediaUrl(mediaId: string): string | null {
    const m = this.mediaById.get(mediaId);
    if (!m || m.status !== "ready") return null;
    return withAs(m.proxy_url ?? m.content_url);
  }

  posterUrl(mediaId: string): string | null {
    const p = this.mediaById.get(mediaId)?.poster_url;
    return p ? withAs(p) : null;
  }

  mediaState(mediaId: string): MediaStatus {
    const m = this.mediaById.get(mediaId);
    if (!m) return { state: "unavailable", reason: "This media is not in the cut." };
    if (m.status === "ready") return { state: "local", path: this.mediaUrl(mediaId) ?? "" };
    if (m.status === "failed") return { state: "failed", reason: m.error || "Processing failed.", retryable: false, attempt: 0, retryAt: null };
    return { state: "queued" };
  }

  async thumbs(mediaId: string, times: number[], height?: number): Promise<(string | null)[]> {
    const m = this.mediaById.get(mediaId);
    if (!m || m.status !== "ready" || m.kind === "audio") return times.map(() => null);
    return times.map((t) => withAs(mediaUrls.thumb(mediaId, Math.round(t * 1000) / 1000, height)));
  }

  async peaks(mediaId: string): Promise<{ path: string | null; buckets?: number; per_second?: number; duration?: number } | null> {
    const m = this.mediaById.get(mediaId);
    if (!m?.peaks_url) return null;
    const res = await fetch(m.peaks_url, { headers: apiHeaders() });
    if (!res.ok) return null;
    const meta = (await res.json()) as PeaksMeta;
    return { path: meta.has_audio && meta.url ? withAs(meta.url) : null, buckets: meta.buckets, per_second: meta.per_second, duration: meta.duration };
  }

  /** upload browser files as media (POST /media, then PUT the bytes) */
  async uploadFiles(files: File[]): Promise<CutMedia[]> {
    const out: Media[] = [];
    for (const f of files) {
      const { media, upload_url } = await api("POST /api/cuts/:id/media", { params: { id: this.cutId }, body: { name: f.name, size: f.size, mime: f.type || "application/octet-stream" } });
      this.mediaById.set(media.id, media);
      this.media = [...this.media.filter((m) => m.id !== media.id), media];
      const res = await fetch(upload_url, { method: "PUT", headers: apiHeaders({ "content-type": f.type || "application/octet-stream" }), body: f });
      if (!res.ok) throw new ApiFailure(res.status, `Upload of ${f.name} failed (${res.status}).`);
      out.push((await res.json()) as Media);
    }
    await this.loadMedia();
    return out;
  }

  // ---------------------------------------------------------------- teardown

  destroy(): void {
    if (this.destroyed) return;
    void this.editorFlush?.();
    this.destroyed = true;
    if (typeof window !== "undefined") window.removeEventListener("beforeunload", this.onBeforeUnload);
    if (this.mediaReload) clearTimeout(this.mediaReload);
    this.ydoc.off("afterTransaction", this.onTransaction);
    this.provider.destroy();
    this.ydoc.destroy();
  }

  /** the raw Y types (debugging, later panels: chat, log) */
  get types() {
    return cutTypes(this.ydoc);
  }
}
