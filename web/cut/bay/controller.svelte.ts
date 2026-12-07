/**
 * BayController: all of the editing bay's state and behaviour, UI-free. Components read its
 * fields (Svelte 5 runes) and call its methods; commands and tools (registry) do the same.
 *
 * Data flow:
 *   edit builder (model/edits.ts) → Edit → `commit()` → validate → doc + undo history →
 *   debounced (800 ms) `session.save(doc, "moved 3 clips, trimmed a clip")`.
 *   Drags show a ghost: `preview(edit)` applies the edit to a copy the timeline and viewer draw;
 *   `commit()` on release. Remote changes (`session.remoteChanges.n`) are adopted by
 *   `onRemote()`: a three-way merge with edits not yet handed to the session, then a toast.
 */
import { platform } from "../platform";
import { firstName, type CutSession, type PresenceEntry } from "../lib/api";
import { colorFor as personColor } from "../../../shared/protocol/awareness";
import {
  addMarker, applyEdit, chain, clipById, contentEnd, copyClips, createScene, deleteRange, describeChange, describeErrors, diffDocs, editPoints, emptyDoc, groupChapter,
  History, insertEdit, normalizeDoc, overwriteEdit, pasteClips, removeClips, removeMarkers, repairDoc, rippleDelete, sceneAt, sceneOrder, sequenceDuration, snapTargets,
  splitClips, splitScene, threeWayMerge, ungroupChapter, validateDoc, deleteScenes, moveClips, addClips, addTrack, snapEdges, subFrameClips,
  type ClipInit, type ClipboardData, type Edit, type SnapTarget, type MediaLookup, type EditOptions,
} from "../../../shared/model";
import { CHAPTER_COLORS, clipDuration, clipEnd, isVisualTrack, type Clip, type CutDoc, type CutMedia, type Generator, type Track } from "../../../shared/model/types";
import { firstShownFrame } from "../../../shared/model/resolve";
import { MediaCache, type PreviewEngine, generatorDef, type BackendPeaks } from "../lib/preview";
import type { MediaStatus } from "../lib/readiness";
import { command } from "./registry.svelte";
import type { TimelineHit } from "./registry.svelte";

export const SAVE_DEBOUNCE_MS = 800;
/** Orb Cut Lite: chapter colours (the model's CHAPTER_COLORS: no brand orange, which is the logo's only) */
export const WEB_CHAPTER_COLORS = CHAPTER_COLORS;
export const ZOOM_MIN = 0.01;
export const ZOOM_MAX = 32;
/** px within which a drag snaps */
export const SNAP_PX = 8;

export type SelKind = "clips" | "scenes" | "chapters" | "markers" | "none";

export interface Selection {
  clips: string[];
  scenes: string[];
  chapters: string[];
  markers: string[];
}

/** Orb Cut Lite: the activity suffix of a write through MCP / the CLI */
const VIA_SUFFIX = / \(via (?:MCP|CLI)\)$/;

/** Orb Cut Lite: `email`'s agent in the cut through MCP / the CLI (a presence entry with a `tag`), the most recently active one */
function externalAgentOf(presence: readonly PresenceEntry[], email: string): PresenceEntry | null {
  const owner = email.toLowerCase();
  let best: PresenceEntry | null = null;
  for (const p of presence) {
    if (p.kind !== "agent" || !p.tag || p.email.split("#")[0].toLowerCase() !== owner) continue;
    if (!best || (p.at ?? 0) > (best.at ?? 0)) best = p;
  }
  return best;
}

export interface Toast {
  id: number;
  text: string;
  tone: "info" | "ok" | "warn" | "error" | "remote";
  who?: { email: string; name: string } | null;
  /** Orb Cut Lite: remote toasts lead with the writer's name (bold) in their colour; agents get the agent mark */
  whoLabel?: string;
  color?: string | null;
  agent?: boolean;
  action?: { label: string; run(): void };
  /** a new toast with the same key replaces this one */
  key?: string;
  /** how long it stays (ms) */
  ms?: number;
}

export interface GhostInfo {
  /** short label next to the pointer: "+12", "−0:00:01:04", "Insert", … */
  label?: string;
  /** the active snap target (a guide line is drawn there) */
  snap?: SnapTarget | null;
  /** an edit that couldn't be made at this position */
  blocked?: boolean;
  /** drop indicator for drags from the bin */
  drop?: { track: string; start: number; end: number; insert: boolean } | null;
  marquee?: { x0: number; y0: number; x1: number; y1: number } | null;
}

export interface SourceState {
  mediaId: string;
  frame: number;
  in: number | null;
  out: number | null;
}

export type SaveStatus = "saved" | "dirty" | "saving" | "offline" | "conflict" | "error" | "readonly";

/** seconds either side of the playhead whose media is asked for first (seek, play) */
export const PREFETCH_WINDOW_S = 10;

/**
 * The session's download-once API (A1, `CutSessionStore`; `MockCutSession` has most of it). All
 * optional: an older session without it plays local files and shows no download state.
 */
export interface MediaSessionApi {
  readonly mediaStatus?: Record<string, MediaStatus>;
  mediaState?(mediaId: string): MediaStatus;
  /** the locally cached poster (an absolute path for `platform.fileUrl`) */
  posterPath?(mediaId: string): string | null;
  /** the bridge's progressive stream for a media not on this computer yet (null without one) */
  streamUrl?(mediaId: string): string | null;
  prefetch?(ids: string[]): Promise<void>;
  retryMedia?(id?: string): void;
  /** this cut's "Available offline" switch */
  readonly offline?: boolean;
  setOffline?(on: boolean): void;
  /** the "Available offline" download while it runs (it can outlive the switch going off, for a second) */
  readonly offlineJob?: { done: number; total: number; unit: string | null; stopping?: boolean } | null;
  cancelOffline?(): void;
  /** the download running now: the timeline's (`pull`) or the offline one (`pull-all`) */
  readonly downloadJob?: { key: string; done: number; total: number; unit: string | null; stopping?: boolean } | null;
  /** stop downloading (the running download and what waits behind it); the switch stays as it is (R2 MAJOR-1) */
  cancelDownloads?(): void;
  /** start again what a cancel stopped */
  resumeDownloads?(): void;
  /** the bridge's persisted filmstrip frames (`thumbs` op, by media id) */
  thumbs?(mediaId: string, times: number[], height?: number): Promise<(string | null)[]>;
  /** the bridge's persisted waveform peaks (`peaks` op, by media id) */
  peaks?(mediaId: string, buckets?: number): Promise<BackendPeaks | null>;
}

/** What the bin's "Make available offline" row says: the cut's media, how much is here. */
export interface OfflineInfo {
  count: number;
  local: number;
  /** bytes of every media in the cut */
  bytes: number;
  /** bytes already on this computer (finished files plus what's downloaded of the running ones) */
  here: number;
  downloading: number;
  failed: number;
  /** not here, and nothing is fetching them: a download of them was cancelled (R2 MAJOR-1) */
  paused: number;
}

const EMPTY_SEL: Selection = { clips: [], scenes: [], chapters: [], markers: [] };

let toastSeq = 0;

export class BayController {
  readonly session: CutSession;

  // ---- document
  doc = $state.raw<CutDoc>(emptyDoc());
  /** drag preview; the timeline and viewer draw this instead of `doc` while set */
  ghost = $state.raw<CutDoc | null>(null);
  ghostInfo = $state.raw<GhostInfo | null>(null);
  readonly history = new History(500, 900);
  histRev = $state(0);

  // ---- selection & targets
  sel = $state.raw<Selection>(EMPTY_SEL);
  /** the track insert/paste/overwrite go to (click a track header) */
  targetTrack = $state<string | null>(null);
  /** clips changed by a collaborator (flash) */
  flash = $state.raw<Set<string>>(new Set());
  /** Orb Cut Lite: the colour of whoever made the flashing change (null: the calm indicator blue) */
  flashColor = $state<string | null>(null);
  /**
   * Orb Cut Lite: files dropped from the desktop onto the timeline (set by the host page, which
   * uploads them and places each one at the drop point once it is ready). Null: drops are ignored.
   */
  onFilesDropped: ((files: File[], at: { track: string | null; frame: number }) => void) | null = null;

  // ---- transport
  frame = $state(0);
  playing = $state(false);
  rate = $state(1);
  loop = $state(false);
  /** a frame the viewer shows instead of the playhead (trim/blade peeks) */
  peek = $state<number | null>(null);
  marks = $state.raw<{ in: number | null; out: number | null }>({ in: null, out: null });
  waiting = $state(false);
  muted = $state(false);

  // ---- timeline view
  /** px per frame */
  zoom = $state(1.2);
  /** horizontal scroll, px from frame 0 */
  scrollPx = $state(0);
  laneWidth = $state(900);
  /** px height of each track lane by id (resizable later); default by kind */
  trackHeights = $state<Record<string, number>>({});
  tool = $state("select");
  /** the tool active while a key is held (e.g. hand with H held) */
  toolOverride = $state<string | null>(null);
  snapping = $state(true);
  /** ripple editing on the primary storyline (V1): magnetic moves, ripple trims and deletes */
  ripple = $state(true);
  syncLock = $state(true);
  showWaveforms = $state(true);
  showThumbs = $state(true);

  // ---- viewer & bin
  viewerMode = $state<"timeline" | "source">("timeline");
  source = $state<SourceState | null>(null);
  binSel = $state<string | null>(null);
  leftTab = $state<"media" | "story">("media");
  /** a bin item being dragged onto the timeline */
  binDrag = $state.raw<{ mediaId: string | null; generator: Generator | null; x: number; y: number; label: string; overTimeline: boolean } | null>(null);

  // ---- chrome
  toasts = $state<Toast[]>([]);
  paletteOpen = $state(false);
  helpOpen = $state(false);
  dirty = $state(false);
  /** inline rename request (timeline/lanes listen) */
  renaming = $state<{ kind: "scene" | "chapter" | "clip" | "marker"; id: string } | null>(null);

  engine: PreviewEngine | null = null;
  sourceEngine: PreviewEngine | null = null;
  readonly cache: MediaCache;
  /** set by the timeline: client point → hit */
  /** what is under a viewport point in the track lanes (null outside them); set by the Timeline */
  hitTest: ((x: number, y: number) => TimelineHit | null) | null = null;
  /** set by the timeline: scroll so a frame is visible */
  revealFrame: ((f: number, mode?: "center" | "page") => void) | null = null;
  /** set by the timeline: ids of the tracks whose lanes cross client y0..y1 (marquee) */
  marqueeTracks: ((y0: number, y1: number) => string[]) | null = null;

  private clipboard: ClipboardData | null = null;
  private dropEdit: Edit | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private summaries: string[] = [];
  /** the doc last handed to the session (or adopted from it): the merge base */
  private handed: CutDoc;
  private remoteSeen = 0;
  private kHeld = false;
  private prefetchKey = "";
  private prefetchAt = 0;
  private prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  private playBucket = -1;

  /** the session had no doc yet when the bay opened; adopt it once it arrives */
  adoptInitial(): void {
    if (this.loaded || !this.session.doc) return;
    this.loaded = true;
    const d = normalizeDoc(this.session.doc);
    this.doc = d;
    this.handed = d;
    this.remoteSeen = this.session.remoteChanges?.n ?? 0;
    this.zoom = this.fitZoom(d);
    if (this.frame === 0) this.seek(this.openingFrame(d));
  }

  private loaded = false;

  constructor(session: CutSession) {
    this.session = session;
    this.loaded = !!session.doc;
    const d = session.doc ? normalizeDoc(session.doc) : emptyDoc();
    this.doc = d;
    this.handed = d;
    this.remoteSeen = session.remoteChanges?.n ?? 0;
    const ms = session as CutSession & MediaSessionApi;
    this.cache = new MediaCache(
      (id) => this.urlFor(id),
      (id) => this.mediaById.get(id)?.kind,
      (id) => this.mediaById.get(id)?.size,
      {
        // the bridge's thumbs/peaks ops (persisted on disk) once the file is here; else the webview
        thumbs: typeof ms.thumbs === "function" ? (id, times, h) => ms.thumbs!(id, times, h) : undefined,
        peaks: typeof ms.peaks === "function" ? (id) => ms.peaks!(id) : undefined,
        fileUrl: (p) => platform.fileUrl(p),
        isLocal: (id) => this.mediaState(id).state === "local",
      },
    );
    this.zoom = this.fitZoom(d);
    if (this.loaded) this.frame = this.openingFrame(d);
  }

  /** a cut opens on a picture, not on the transparent first frame of its fade-in (R1 §8) */
  private openingFrame(d: CutDoc): number {
    try {
      return firstShownFrame(d, undefined, (id) => this.session.media.find((m) => m.id === id));
    } catch {
      return 0;
    }
  }

  /** the session's download-once API (optional parts) */
  private get ms(): CutSession & MediaSessionApi {
    return this.session as CutSession & MediaSessionApi;
  }

  // ------------------------------------------------------------------ derived

  get view(): CutDoc {
    return this.ghost ?? this.doc;
  }

  readonly mediaById = $derived.by(() => new Map(this.session.media.map((m) => [m.id, m] as const)));
  readonly canEdit = $derived.by(() => !!this.session.canEdit);
  readonly selClips = $derived(new Set(this.sel.clips));
  readonly selScenes = $derived(new Set(this.sel.scenes));
  readonly selChapters = $derived(new Set(this.sel.chapters));
  readonly selMarkers = $derived(new Set(this.sel.markers));
  readonly selKind: SelKind = $derived(
    this.sel.clips.length ? "clips" : this.sel.scenes.length && !this.sel.chapters.length ? "scenes" : this.sel.chapters.length ? "chapters" : this.sel.markers.length ? "markers" : this.sel.scenes.length ? "scenes" : "none",
  );
  readonly duration = $derived(sequenceDuration(this.view));
  readonly fps = $derived(this.doc.fps);
  readonly primaryTrack = $derived(this.doc.tracks.find((t) => t.kind === "video")?.id ?? null);
  readonly activeTool = $derived(this.toolOverride ?? this.tool);
  readonly saveStatus: SaveStatus = $derived.by(() =>
    !this.canEdit
      ? "readonly"
      : this.dirty
        ? "dirty"
        : this.session.saveState === "pending" || this.session.saveState === "saving"
          ? "saving"
          : this.session.saveState === "offline"
            ? "offline"
            : this.session.saveState === "conflict"
              ? "conflict"
              : this.session.saveState === "error"
                ? "error"
                : "saved",
  );
  readonly presence: PresenceEntry[] = $derived.by(() => (this.session.presence ?? []).filter((p) => p.email !== this.session.me?.email));

  readonly mediaOf: MediaLookup = (id) => this.mediaById.get(id);

  editOpts(): EditOptions {
    return { media: this.mediaOf, sync: this.syncLock };
  }

  // ------------------------------------------------------------------ media (download once, A1)

  /** One media's download state; a session without per-file state: local when it has a file. */
  mediaState(id: string): MediaStatus {
    const ms = this.ms;
    if (typeof ms.mediaState === "function") return ms.mediaState(id);
    const p = this.session.localPath(id);
    return p || this.session.mediaUrl?.(id) ? { state: "local", path: p ?? "" } : { state: "cloud" };
  }

  /**
   * Playable URL for a media id: the local file (or the dev session's own URL for it); else, while
   * it is in the cloud, queued or downloading, the bridge's progressive stream (plays at once, A1
   * P6); else null (the Viewer shows the pending slate). Never the cloud's relative `content_url`.
   */
  urlFor(id: string): string | null {
    const st = this.mediaState(id);
    if (st.state === "local") {
      const u = this.session.mediaUrl?.(id);
      if (u) return u;
      const p = this.session.localPath(id) ?? (st.path || null);
      if (p) return platform.fileUrl(p);
    }
    // a failed download shows its slate (Retry) rather than a stream that would fail the same way
    if ((st.state === "cloud" || st.state === "queued" || st.state === "downloading") && this.mediaById.has(id)) {
      const s = this.ms.streamUrl?.(id);
      if (s) return s;
    }
    return null;
  }

  /**
   * Poster URLs for a media, best first: the locally cached poster (via `platform.fileUrl`), the
   * session's own poster URL (dev), an inline `data:` poster. Never a relative cloud URL (A1 R2).
   */
  posterCandidates(id: string): string[] {
    const out: string[] = [];
    const p = this.ms.posterPath?.(id);
    if (p) out.push(platform.fileUrl(p));
    const u = this.session.posterUrl?.(id);
    if (u) out.push(u);
    const raw = this.mediaById.get(id)?.poster_url;
    if (typeof raw === "string" && /^(data|blob):/i.test(raw)) out.push(raw);
    return out;
  }

  posterFor(id: string): string | null {
    return this.posterCandidates(id)[0] ?? null;
  }

  /** changes whenever a media's download state, the stream or the bin changes (the Viewer refreshes on it) */
  get mediaRev(): unknown {
    return [this.ms.mediaStatus, this.ms.streamUrl?.(""), this.session.media];
  }

  /** the session can retry a failed download */
  get canRetryMedia(): boolean {
    return typeof this.ms.retryMedia === "function";
  }

  /** Try a media's download again now (a failed one), or start one that is only in the cloud. */
  retryMedia(id: string): void {
    this.ms.retryMedia?.(id);
  }

  /** the session has the per-cut "Available offline" switch */
  get offlineSupported(): boolean {
    return typeof this.ms.setOffline === "function";
  }

  get offline(): boolean {
    return !!this.ms.offline;
  }

  /** Mark this cut "Available offline": every media downloads and stays on this computer. */
  setOffline(on: boolean): void {
    this.ms.setOffline?.(on);
  }

  /** The offline download while it runs (the bin keeps its bar and Cancel until it really stops). */
  get offlineJob(): { done: number; total: number; unit: string | null; stopping?: boolean } | null {
    return this.ms.offlineJob ?? null;
  }

  /** Stop the offline download, leave the switch as it is (files already here stay). */
  cancelOffline(): void {
    this.ms.cancelOffline?.();
  }

  /** The download running now (the timeline's first, at open, then the offline one), else null. */
  get downloadJob(): { key: string; done: number; total: number; unit: string | null; stopping?: boolean } | null {
    return this.ms.downloadJob ?? (this.offlineJob ? { key: "pull-all", ...this.offlineJob } : null);
  }

  /** Stop downloading, the switch as it is: files here stay, the rest say "not downloaded" (R2 MAJOR-1, MINOR-6). */
  cancelDownloads(): void {
    if (this.ms.cancelDownloads) this.ms.cancelDownloads();
    else this.ms.cancelOffline?.();
  }

  /** Start again what a cancel stopped (the bin's Resume). */
  resumeDownloads(): void {
    if (this.ms.resumeDownloads) this.ms.resumeDownloads();
    else this.ms.setOffline?.(this.offline);
  }

  readonly offlineInfo: OfflineInfo = $derived.by(() => {
    const o: OfflineInfo = { count: 0, local: 0, bytes: 0, here: 0, downloading: 0, failed: 0, paused: 0 };
    for (const m of this.session.media) {
      const size = typeof m.size === "number" && m.size > 0 ? m.size : 0;
      const st = this.mediaState(m.id);
      o.count++;
      o.bytes += size;
      if (st.state === "local") {
        o.local++;
        o.here += size;
      } else if (st.state === "downloading") {
        o.downloading++;
        o.here += Math.min(st.bytes, size || st.bytes);
      } else if (st.state === "failed") o.failed++;
      else if (st.state === "cloud" && st.paused) o.paused++;
    }
    return o;
  });

  /** media ids of the clips overlapping frames [a, b), the one under the middle first, then nearest */
  mediaInRange(a: number, b: number, d: CutDoc = this.doc): string[] {
    const mid = (a + b) / 2;
    const dist = (c: Clip) => (c.start <= mid && clipEnd(c) > mid ? 0 : Math.min(Math.abs(c.start - mid), Math.abs(clipEnd(c) - mid)) * (c.start > mid ? 1 : 1.5));
    const hits = d.clips.filter((c) => c.media && c.start < b && clipEnd(c) > a && this.mediaById.has(c.media)).sort((x, y) => dist(x) - dist(y));
    return [...new Set(hits.map((c) => c.media as string))];
  }

  /**
   * Ask the session for the media around frame `f` (±PREFETCH_WINDOW_S) first: what the editor is
   * about to see jumps the download line. Only media in the cloud or still queued; the same ask is
   * not repeated within 5 s.
   */
  prefetchAround(f: number = this.frame): void {
    const ms = this.ms;
    if (typeof ms.prefetch !== "function") return;
    const w = PREFETCH_WINDOW_S * (this.doc.fps || 30);
    const want = this.mediaInRange(f - w, f + w).filter((id) => {
      const s = this.mediaState(id).state;
      return s === "cloud" || s === "queued";
    });
    if (!want.length) return;
    const key = want.join(",");
    const now = Date.now();
    if (key === this.prefetchKey && now - this.prefetchAt < 5000) return;
    this.prefetchKey = key;
    this.prefetchAt = now;
    void ms.prefetch(want).catch(() => {});
  }

  /** `prefetchAround` the playhead at most every 200 ms (scrubbing, playing) */
  private prefetchSoon(): void {
    if (this.prefetchTimer || typeof this.ms.prefetch !== "function") return;
    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = null;
      this.prefetchAround(this.frame);
    }, 200);
  }

  /** the engine moved the playhead (Viewer): while playing, keep the window ahead asked for */
  onPlayhead(f: number): void {
    if (!this.playing) return;
    const bucket = Math.floor(f / (2 * (this.doc.fps || 30)));
    if (bucket === this.playBucket) return;
    this.playBucket = bucket;
    this.prefetchSoon();
  }

  /** frames a media covers on the timeline at doc fps (images and unknowns: 5 s) */
  mediaFrames(m: CutMedia | undefined): number {
    if (!m || m.kind === "image" || !m.duration_frames) return 5 * this.doc.fps;
    const fps = m.fps || this.doc.fps;
    return Math.max(1, Math.round((m.duration_frames / fps) * this.doc.fps));
  }

  trackHeight(t: Track): number {
    return this.trackHeights[t.id] ?? (t.kind === "audio" ? 54 : t.kind === "overlay" ? 44 : 64);
  }

  /** a clip's draw color (by track kind or its own color) */
  clipColor(c: Clip, t?: Track): string {
    if (typeof c.color === "string" && c.color) return c.color;
    if (c.generator) return c.generator.kind === "solid" ? "#4a4f5c" : "#6d5bd0";
    const kind = t?.kind ?? this.doc.tracks.find((x) => x.id === c.track)?.kind;
    const m = c.media ? this.mediaById.get(c.media) : undefined;
    if (kind === "audio" || m?.kind === "audio") return "#2f9e83";
    if (m?.kind === "image") return "#7a6a4f";
    return "#3d6fd6";
  }

  // ------------------------------------------------------------------ edits

  /** apply an edit as one undo step; false when it was refused */
  commit(edit: Edit | null, opts: { quiet?: boolean } = {}): boolean {
    this.ghost = null;
    this.ghostInfo = null;
    this.peek = null;
    if (!edit || !edit.ops.length) return false;
    if (!this.canEdit) {
      if (!opts.quiet) this.toast("This cut is view-only.", "warn");
      return false;
    }
    let next: CutDoc;
    try {
      next = applyEdit(this.doc, edit);
    } catch (e) {
      console.warn("orb cut: edit failed", edit, e);
      this.toast(`Couldn't ${edit.label.toLowerCase()}.`, "error");
      return false;
    }
    const v = validateDoc(next);
    // a doc another client saved may already break a rule of Studio's own (the cloud doesn't
    // check that at most two clips play at once): it stays editable, as long as an edit adds no
    // problem
    let worse = !v.ok;
    if (worse) {
      const was = validateDoc(this.doc);
      worse = was.ok || v.errors.length > was.errors.length;
    }
    if (worse || subFrameClips(next) > subFrameClips(this.doc)) {
      console.warn("orb cut: edit would make an invalid cut", edit, v.errors);
      this.toast(`Couldn't ${edit.label.toLowerCase()}: ${worse ? describeErrors(v, 1) : "a clip would be shorter than one frame."}`, "error");
      return false;
    }
    this.history.push(edit);
    this.histRev++;
    this.doc = next;
    if (edit.select) this.select({ clips: edit.select.clips ?? [], scenes: edit.select.scenes ?? [], chapters: edit.select.chapters ?? [] });
    else this.prune();
    this.queueSave(edit.summary);
    return true;
  }

  /** show what an edit would do (drag ghost); null clears it */
  preview(edit: Edit | null, info: GhostInfo | null = null): void {
    if (!edit) {
      this.ghost = info?.blocked || info?.drop ? this.doc : null;
      this.ghostInfo = info;
      return;
    }
    try {
      this.ghost = applyEdit(this.doc, edit);
      this.ghostInfo = info;
    } catch {
      this.ghost = this.doc;
      this.ghostInfo = { ...(info ?? {}), blocked: true };
    }
  }

  clearGhost(): void {
    this.ghost = null;
    this.ghostInfo = null;
    this.peek = null;
  }

  undo(): void {
    if (!this.canEdit) return;
    const label = this.history.undoLabel;
    const r = this.history.undo(this.doc);
    if (!r) return;
    this.adoptLocal(r.doc, `undid “${label}”`);
    this.histRev++;
    this.toast(label ? `Undid: ${label}` : "Undid", "info", { key: "history", ms: 1600 });
  }

  redo(): void {
    if (!this.canEdit) return;
    const label = this.history.redoLabel;
    const r = this.history.redo(this.doc);
    if (!r) return;
    this.adoptLocal(r.doc, `redid “${label}”`);
    this.histRev++;
    this.toast(label ? `Redid: ${label}` : "Redid", "info", { key: "history", ms: 1600 });
  }

  private adoptLocal(doc: CutDoc, summary: string) {
    let next = doc;
    if (!validateDoc(next).ok) {
      const fix = repairDoc(next);
      if (fix) next = applyEdit(next, fix, "tolerant");
    }
    this.doc = next;
    this.prune();
    this.queueSave(summary);
  }

  get undoLabel(): string | null {
    void this.histRev;
    return this.history.undoLabel;
  }
  get redoLabel(): string | null {
    void this.histRev;
    return this.history.redoLabel;
  }

  // ------------------------------------------------------------------ saving & sync

  private queueSave(summary: string) {
    if (!this.canEdit) return;
    if (summary) this.summaries.push(summary);
    this.dirty = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    // Orb Cut Lite: a live Y.Doc session asks for a shorter debounce (`saveDebounceMs`, ~150 ms)
    this.saveTimer = setTimeout(() => this.flush(), this.session.saveDebounceMs ?? SAVE_DEBOUNCE_MS);
  }

  /** hand pending edits to the session now (⌘S, leaving the bay) */
  flush(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.dirty) return this.session.flush?.() ?? Promise.resolve();
    const summary = joinSummaries(this.summaries);
    this.summaries = [];
    this.dirty = false;
    this.handed = this.doc;
    const p = this.session.save(this.doc as unknown as Record<string, unknown>, summary);
    void this.session.flush?.();
    return p;
  }

  /** the session's rebase (registered with `session.setRebase`): three-way, repaired */
  rebase = (a: { base: Record<string, unknown>; local: Record<string, unknown>; remote: Record<string, unknown> }): Record<string, unknown> => {
    const r = threeWayMerge(normalizeDoc(a.base), normalizeDoc(a.local), normalizeDoc(a.remote));
    if (r.skipped.length) console.info(`orb cut: rebase skipped ${r.skipped.length} conflicting change(s)`);
    return r.doc as unknown as Record<string, unknown>;
  };

  /** someone else's change reached the session: adopt it (merging edits not yet handed over) */
  onRemote(): void {
    const sig = this.session.remoteChanges;
    if (!sig || sig.n === this.remoteSeen) return;
    this.remoteSeen = sig.n;
    const raw = this.session.doc;
    if (!raw) return;
    const remote = normalizeDoc(raw);
    const before = this.doc;
    const theirsFrom = this.handed;
    let next = remote;
    if (this.dirty) {
      const r = threeWayMerge(this.handed, this.doc, remote);
      next = r.doc;
      const n = r.skipped.length;
      if (n) this.toast(`${n} of your change${n === 1 ? "" : "s"} clashed with theirs and gave way.`, "warn");
    }
    this.handed = remote;
    this.doc = next;
    this.prune();
    if (this.ghost) this.ghost = null;
    // what they did, and which clips to flash
    const what = (sig as { summary?: string | null }).summary || describeChange(theirsFrom, remote);
    const changed = new Set<string>();
    for (const op of diffDocs(before, next)) {
      if (op.t === "set" || op.t === "move") {
        if (op.coll === "clips") changed.add(op.id);
      } else if (op.t === "add" && op.coll === "clips") changed.add(op.entity.id);
    }
    // Orb Cut Lite: the writer's colour (their presence colour when they are here) and kind
    const agent = sig.kind === "agent";
    // a write through MCP / the CLI ("… (via MCP)") while that person's agent is in the cut is the
    // agent's: "Felipe's agent trimmed …" in its colour with the agent mark, shown to its owner too
    const ext = !agent && sig.by && what && VIA_SUFFIX.test(what) ? externalAgentOf(this.presence, sig.by) : null;
    const color = ext?.color || (sig.by && this.presence.find((p) => p.email === sig.by)?.color) || (sig.by ? personColor(sig.by) : null);
    if (changed.size) {
      this.flash = changed;
      this.flashColor = color;
      setTimeout(() => {
        if (this.flash === changed) this.flash = new Set();
      }, 1600);
    }
    if (what && (sig.by !== this.session.me?.email || ext)) {
      const who = ext ? (ext.name ?? "").split(" · ")[0] || "Agent" : agent ? "Agent" : sig.name ? sig.name.split(/\s+/)[0] : firstName(this.session, sig.by);
      const asker = agent && sig.onBehalfOf ? ` for ${firstName(this.session, sig.onBehalfOf)}` : "";
      const ids = [...changed].filter((id) => clipById(next, id));
      this.toast(`${who}${asker} ${ext ? what.replace(VIA_SUFFIX, "") : what}`, "remote", {
        who: sig.by ? { email: sig.by, name: sig.name || who } : null,
        whoLabel: `${who}${asker}`,
        color,
        agent: agent || !!ext,
        key: `remote:${ext ? ext.email : (sig.by ?? "")}`,
        action: ids.length ? { label: "Show", run: () => this.revealClips(ids) } : undefined,
      });
    }
  }

  revealClips(ids: string[]): void {
    this.select({ clips: ids });
    const first = Math.min(...ids.map((id) => clipById(this.doc, id)?.start ?? Infinity));
    if (Number.isFinite(first)) this.revealFrame?.(first, "center");
  }

  // ------------------------------------------------------------------ selection

  select(s: Partial<Selection>, mode: "replace" | "add" | "toggle" = "replace"): void {
    const base = mode === "replace" ? EMPTY_SEL : this.sel;
    const merge = (k: keyof Selection) => {
      const cur = base[k];
      const inc = s[k];
      if (!inc) return mode === "replace" ? [] : cur;
      if (mode === "toggle") {
        const set = new Set(cur);
        for (const id of inc) set.has(id) ? set.delete(id) : set.add(id);
        return [...set];
      }
      return mode === "add" ? [...new Set([...cur, ...inc])] : [...new Set(inc)];
    };
    this.sel = { clips: merge("clips"), scenes: merge("scenes"), chapters: merge("chapters"), markers: merge("markers") };
  }

  deselect(): void {
    this.sel = EMPTY_SEL;
  }

  selectAll(): void {
    this.select({ clips: this.doc.clips.filter((c) => !this.trackOf(c)?.locked).map((c) => c.id) });
  }

  /** drop selected ids that no longer exist */
  prune(): void {
    const d = this.doc;
    const ids = (coll: "clips" | "scenes" | "chapters" | "markers") => new Set(d[coll].map((x) => x.id));
    const c = ids("clips");
    const s = ids("scenes");
    const ch = ids("chapters");
    const m = ids("markers");
    const sel = this.sel;
    if (sel.clips.every((x) => c.has(x)) && sel.scenes.every((x) => s.has(x)) && sel.chapters.every((x) => ch.has(x)) && sel.markers.every((x) => m.has(x))) return;
    this.sel = { clips: sel.clips.filter((x) => c.has(x)), scenes: sel.scenes.filter((x) => s.has(x)), chapters: sel.chapters.filter((x) => ch.has(x)), markers: sel.markers.filter((x) => m.has(x)) };
    if (this.targetTrack && !d.tracks.some((t) => t.id === this.targetTrack)) this.targetTrack = null;
  }

  trackOf(c: Clip): Track | undefined {
    return this.doc.tracks.find((t) => t.id === c.track);
  }

  selectedClips(): Clip[] {
    return this.sel.clips.map((id) => clipById(this.doc, id)).filter((c): c is Clip => !!c);
  }

  /** clips under the playhead on visible, unlocked tracks */
  clipsAtPlayhead(): Clip[] {
    const f = this.frame;
    return this.doc.clips.filter((c) => c.start <= f && f < clipEnd(c) && !this.trackOf(c)?.locked);
  }

  // ------------------------------------------------------------------ ripple rules

  /** ripple applies to edits on the primary storyline when ripple mode is on (invert: ⌘ held) */
  rippleFor(trackIds: Iterable<string>, invert = false): boolean {
    const on = this.ripple !== invert;
    if (!on) return false;
    if (invert) return true; // ⌘ forces ripple anywhere
    const ids = [...trackIds];
    return ids.length > 0 && ids.every((t) => t === this.primaryTrack);
  }

  // ------------------------------------------------------------------ transport

  seek(f: number): void {
    const max = Math.max(0, this.duration - 1);
    const v = Math.max(0, Math.min(Math.round(f), Math.max(max, 0)));
    if (this.engine) this.engine.seek(v);
    else this.frame = v;
    this.frame = this.engine?.frame ?? v;
    this.prefetchSoon();
  }

  step(n: number): void {
    if (this.playing) this.engine?.pause();
    this.seek(this.frame + n);
  }

  togglePlay(): void {
    if (!this.engine) return;
    if (this.viewerMode === "source" && this.sourceEngine) return this.sourceEngine.toggle();
    // starting: what plays next is asked for now (A3 Rule A: it plays through the slates meanwhile)
    if (!this.engine.playing) this.prefetchAround(this.frame);
    this.engine.toggle();
  }

  shuttle(dir: -1 | 0 | 1): void {
    const e = this.viewerMode === "source" && this.sourceEngine ? this.sourceEngine : this.engine;
    if (!e) return;
    if (dir !== 0 && this.kHeld) {
      e.step(dir);
      return;
    }
    e.shuttle(dir);
  }

  setKHeld(v: boolean): void {
    this.kHeld = v;
  }

  goToEdit(dir: -1 | 1): void {
    const pts = editPoints(this.doc);
    const f = this.frame;
    const t = dir > 0 ? pts.find((p) => p > f) : lastWhere(pts, (p) => p < f);
    if (t !== undefined) {
      this.seek(Math.min(t, Math.max(0, this.duration - 1)));
      this.revealFrame?.(this.frame);
    }
  }

  setMark(which: "in" | "out", f: number | null = this.frame): void {
    if (this.viewerMode === "source" && this.source) {
      const s = this.source;
      this.source = { ...s, [which]: f === null ? null : which === "out" ? f + 1 : f };
      return;
    }
    const v = f === null ? null : which === "out" ? f + 1 : f;
    const m = { ...this.marks, [which]: v };
    if (m.in !== null && m.out !== null && m.out <= m.in) {
      if (which === "in") m.out = null;
      else m.in = null;
    }
    this.marks = m;
  }

  clearMarks(): void {
    if (this.viewerMode === "source" && this.source) this.source = { ...this.source, in: null, out: null };
    else this.marks = { in: null, out: null };
  }

  /** mark the selected clip (or the clip under the playhead on the target track) */
  markClip(): void {
    const c = this.selectedClips()[0] ?? this.clipsAtPlayhead().find((x) => !this.targetTrack || x.track === this.targetTrack) ?? this.clipsAtPlayhead()[0];
    if (!c) return;
    this.marks = { in: c.start, out: clipEnd(c) };
  }

  // ------------------------------------------------------------------ editing commands

  deleteSelection(rippleOverride?: boolean): void {
    const sel = this.sel;
    if (sel.clips.length) {
      const clips = this.selectedClips();
      const ripple = rippleOverride ?? this.rippleFor(clips.map((c) => c.track));
      this.commit(ripple ? rippleDelete(this.doc, sel.clips, this.editOpts()) : removeClips(this.doc, sel.clips));
      return;
    }
    if (sel.markers.length) return void this.commit(removeMarkers(this.doc, sel.markers));
    if (sel.chapters.length && !sel.scenes.length) return void this.commit(ungroupChapter(this.doc, sel.chapters));
    if (sel.scenes.length) return void this.commit(deleteScenes(this.doc, sel.scenes));
    if (sel.chapters.length) return void this.commit(ungroupChapter(this.doc, sel.chapters));
    // nothing selected: with I/O marks, remove the marked range
    const { in: a, out: b } = this.marks;
    if (a !== null && b !== null) this.commit(deleteRange(this.doc, a, b, { ripple: rippleOverride ?? this.ripple }));
  }

  /** ⌘B / blade at the playhead: the selected clips, or every clip under the playhead */
  splitAtPlayhead(): void {
    const sel = this.selectedClips().filter((c) => c.start < this.frame && this.frame < clipEnd(c));
    const e = splitClips(this.doc, this.frame, sel.length ? { ids: sel.map((c) => c.id) } : {});
    if (!this.commit(e, { quiet: true })) this.toast("Nothing to split at the playhead.", "info");
  }

  nudge(frames: number): void {
    if (!this.sel.clips.length) {
      if (this.sel.markers.length === 1) {
        const m = this.doc.markers.find((x) => x.id === this.sel.markers[0]);
        if (m) this.commit(chain(this.doc, "marker.nudge", "Nudge marker", "moved a marker", [(d) => addMarkerMove(d, m.id, m.frame + frames)]));
      }
      return;
    }
    this.commit(moveClips(this.doc, this.sel.clips, frames, 0, { ...this.editOpts(), coalesce: "nudge" }));
  }

  /** move selected clips one track up (+1 on screen) or down */
  shiftTracks(dir: 1 | -1): void {
    if (!this.sel.clips.length) return;
    const visual = this.selectedClips().every((c) => isVisualTrack(this.trackOf(c)!));
    // on screen, visual tracks stack upward (doc index up = screen up); audio downward
    this.commit(moveClips(this.doc, this.sel.clips, 0, visual ? dir : -dir, this.editOpts()));
  }

  copy(): boolean {
    const data = copyClips(this.doc, this.sel.clips);
    if (!data) return false;
    this.clipboard = data;
    this.toast(`Copied ${data.clips.length} clip${data.clips.length === 1 ? "" : "s"}`, "info");
    return true;
  }

  cut(): void {
    if (!this.sel.clips.length) return;
    const data = copyClips(this.doc, this.sel.clips);
    if (!data) return;
    this.clipboard = data;
    this.deleteSelection();
  }

  paste(): void {
    if (!this.clipboard) return this.toast("Nothing to paste.", "info");
    const track = this.targetTrack && this.clipboard.clips.every((c) => c.track === this.clipboard!.clips[0].track) ? this.targetTrack : undefined;
    const e = pasteClips(this.doc, this.clipboard, this.frame, { ...this.editOpts(), track });
    if (this.commit(e) && e?.select?.clips?.length) {
      const end = Math.max(...e.select.clips.map((id) => clipEnd(clipById(this.doc, id)!)));
      this.seek(end);
    }
  }

  duplicate(): void {
    const data = copyClips(this.doc, this.sel.clips);
    if (!data) return;
    const end = Math.max(...this.selectedClips().map((c) => clipEnd(c)));
    this.commit(pasteClips(this.doc, data, end, this.editOpts()));
  }

  /** the timeline track a media or generator lands on by default */
  defaultTrack(kind: "video" | "image" | "audio" | "generator", gen?: Generator | null): string | null {
    const t = this.targetTrack ? this.doc.tracks.find((x) => x.id === this.targetTrack) : undefined;
    const want = kind === "audio" ? "audio" : kind === "generator" ? (generatorDef(gen?.kind)?.track ?? "overlay") : "video";
    if (t && !t.locked && (want === "audio" ? t.kind === "audio" : t.kind !== "audio")) return t.id;
    const pick = this.doc.tracks.find((x) => x.kind === want && !x.locked) ?? this.doc.tracks.find((x) => (want === "audio" ? x.kind === "audio" : isVisualTrack(x)) && !x.locked);
    return pick?.id ?? null;
  }

  /** a clip init for a media's source range (or the whole media) at a frame */
  clipInit(mediaId: string, start: number, track: string, range?: { in: number | null; out: number | null } | null): ClipInit | null {
    const m = this.mediaById.get(mediaId);
    if (!m) return null;
    const total = this.mediaFrames(m);
    const a = Math.max(0, range?.in ?? 0);
    const b = Math.min(total, range?.out ?? total);
    if (b <= a) return null;
    const ar = m.width && m.height ? m.width / m.height : null;
    const docAr = this.doc.width / this.doc.height;
    const fit = ar !== null && Math.abs(ar - docAr) / docAr > 0.02 ? "contain" : "cover";
    return { track, start, in: a, out: b, media: mediaId, name: m.name.replace(/\.[a-z0-9]{2,4}$/i, ""), fit };
  }

  generatorInit(gen: Generator, start: number, track: string): ClipInit {
    const def = generatorDef(gen.kind);
    const frames = Math.round((def?.seconds ?? 4) * this.doc.fps);
    return { track, start, in: 0, out: frames, media: null, generator: structuredClone(gen), name: def?.name(gen) ?? gen.kind, fit: "contain" };
  }

  /** ⌘, / ⌘. / E: put the source (viewer source, else the bin's selection) into the timeline */
  editFromSource(mode: "insert" | "overwrite" | "append"): void {
    const src = this.source && (this.viewerMode === "source" || this.binSel === this.source.mediaId) ? this.source : this.binSel ? { mediaId: this.binSel, in: null, out: null, frame: 0 } : null;
    if (!src) return this.toast("Pick a clip in the media bin first.", "info");
    const m = this.mediaById.get(src.mediaId);
    if (!m) return;
    const track = this.defaultTrack(m.kind);
    if (!track) return this.toast(`No unlocked ${m.kind === "audio" ? "audio" : "video"} track.`, "warn");
    const at = mode === "append" ? this.appendPoint(track) : (this.marks.in ?? this.frame);
    const init = this.clipInit(src.mediaId, at, track, src);
    if (!init) return;
    const e = mode === "insert" ? insertEdit(this.doc, init, this.editOpts()) : overwriteEdit(this.doc, init, this.editOpts());
    if (this.commit(e)) {
      const c = e?.select?.clips?.[0] ? clipById(this.doc, e.select.clips[0]) : null;
      if (c) {
        this.seek(clipEnd(c));
        this.revealFrame?.(this.frame);
      }
      this.viewerMode = "timeline";
    }
  }

  appendPoint(trackId: string): number {
    return this.doc.clips.filter((c) => c.track === trackId).reduce((m, c) => Math.max(m, clipEnd(c)), 0);
  }

  /** drop from the bin: media or generator at a frame on a track */
  dropOnTimeline(item: { mediaId: string | null; generator: Generator | null }, trackId: string, start: number, insert: boolean): boolean {
    const init = item.mediaId ? this.clipInit(item.mediaId, start, trackId) : item.generator ? this.generatorInit(item.generator, start, trackId) : null;
    if (!init) return false;
    const e = addClips(this.doc, [init], { ...this.editOpts(), mode: insert ? "insert" : "overwrite" });
    return this.commit(e);
  }

  /** a bin item dragged over the timeline: preview where it lands (⌘ inverts insert/overwrite) */
  binDragMove(x: number, y: number, mods: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }): void {
    const d = this.binDrag;
    if (!d) return;
    const hit = this.hitTest?.(x, y) ?? null;
    const over = !!hit && (hit.area === "track" || hit.area === "empty");
    this.binDrag = { ...d, x, y, overTimeline: over };
    this.dropEdit = null;
    const m = d.mediaId ? this.mediaById.get(d.mediaId) : undefined;
    const kind = d.generator ? "generator" : (m?.kind ?? "video");
    let track = hit?.track ?? null;
    if (!hit || !over || !this.canEdit) {
      this.ghost = null;
      this.ghostInfo = null;
      return;
    }
    const fits = (t: Track) => !t.locked && (kind === "audio" ? t.kind === "audio" : kind === "video" ? true : t.kind !== "audio");
    if (!track || !fits(track)) track = this.doc.tracks.find((t) => t.id === this.defaultTrack(kind === "generator" ? "generator" : (kind as "video"), d.generator)) ?? null;
    if (!track || !fits(track)) {
      this.preview(null, { blocked: true, label: "No track for this here" });
      return;
    }
    const init = d.mediaId ? this.clipInit(d.mediaId, 0, track.id) : d.generator ? this.generatorInit(d.generator, 0, track.id) : null;
    if (!init) return;
    const len = clipDuration({ ...init, speed: 1 } as Clip);
    let start = Math.max(0, Math.round(hit.exact));
    let snap: SnapTarget | null = null;
    if (this.snapping && !mods.shiftKey) {
      const s = snapEdges(this.targets([]), [start, start + len], this.snapFrames);
      if (s.target) ((start += s.delta), (snap = s.target));
    }
    start = Math.max(0, start);
    const insert = this.rippleFor([track.id], mods.metaKey || mods.ctrlKey);
    const edit = addClips(this.doc, [{ ...init, start }], { ...this.editOpts(), mode: insert ? "insert" : "overwrite" });
    this.dropEdit = edit;
    this.preview(edit, { drop: { track: track.id, start, end: start + len, insert }, label: insert ? "Insert" : "Overwrite", snap });
  }

  binDragEnd(drop: boolean): void {
    const e = this.dropEdit;
    this.dropEdit = null;
    this.binDrag = null;
    if (drop && e) this.commit(e);
    else this.clearGhost();
  }

  deleteChapters(ids: string[]): boolean {
    return this.commit(ungroupChapter(this.doc, ids));
  }

  addTrackOf(kind: Track["kind"]): void {
    this.commit(addTrack(this.doc, kind));
  }

  addMarkerHere(): void {
    const e = addMarker(this.doc, this.frame);
    if (this.commit(e)) {
      const op = e!.ops.find((o) => o.t === "add" && o.coll === "markers");
      if (op && op.t === "add") this.select({ markers: [op.entity.id] });
    }
  }

  /**
   * S: split the scene under the playhead there; with no scene there, create one over the I/O
   * marks, or the gap between scenes around the playhead (cut to the clip under it).
   */
  sceneAtPlayhead(): void {
    const f = this.frame;
    const s = sceneAt(this.doc, f);
    if (s) {
      if (f === s.start) return this.toast("The playhead is on a scene boundary already.", "info");
      this.commit(splitScene(this.doc, s.id, f));
      return;
    }
    this.newScene();
  }

  newScene(): void {
    const { in: a, out: b } = this.marks;
    if (a !== null && b !== null) {
      this.commit(createScene(this.doc, a, b));
      return;
    }
    const f = this.frame;
    const order = sceneOrder(this.doc);
    const prevEnd = order.filter((s) => s.end <= f).reduce((m, s) => Math.max(m, s.end), 0);
    const nextStart = order.filter((s) => s.start > f).reduce((m, s) => Math.min(m, s.start), Infinity);
    const end = Number.isFinite(nextStart) ? nextStart : Math.max(contentEnd(this.doc), f + this.doc.fps * 5);
    this.commit(createScene(this.doc, prevEnd, end));
  }

  groupSelectedScenes(): void {
    const ids = this.sel.scenes.length ? this.sel.scenes : (() => {
      const s = sceneAt(this.doc, this.frame);
      return s ? [s.id] : [];
    })();
    if (!ids.length) return this.toast("Select the scenes to group (⇧-click in the scenes lane).", "info");
    // Orb Cut Lite: new chapters take the next palette colour (CHAPTER_COLORS has no brand orange)
    const n = this.doc.chapters.length;
    if (this.commit(groupChapter(this.doc, ids, { color: WEB_CHAPTER_COLORS[n % WEB_CHAPTER_COLORS.length] }))) {
      const ch = this.sel.chapters[0];
      if (ch) this.renaming = { kind: "chapter", id: ch };
    }
  }

  // ------------------------------------------------------------------ view

  fitZoom(d: CutDoc = this.doc): number {
    const dur = Math.max(sequenceDuration(d), d.fps * 10);
    return clamp((this.laneWidth - 40) / (dur * 1.04), ZOOM_MIN, ZOOM_MAX);
  }

  /** zoom keeping the frame at lane-x `anchorX` still */
  zoomAround(z: number, anchorX: number): void {
    const nz = clamp(z, ZOOM_MIN, ZOOM_MAX);
    const f = (anchorX + this.scrollPx) / this.zoom;
    this.zoom = nz;
    this.setScroll(f * nz - anchorX);
  }

  zoomBy(factor: number, anchor: "playhead" | number = "playhead"): void {
    const x = anchor === "playhead" ? clamp(this.frame * this.zoom - this.scrollPx, 0, this.laneWidth) : anchor;
    this.zoomAround(this.zoom * factor, x);
  }

  zoomToFit(): void {
    this.zoom = this.fitZoom();
    this.scrollPx = 0;
  }

  /** the scrollable extent: the sequence plus room to append */
  get contentPx(): number {
    return Math.max(this.duration * this.zoom + this.laneWidth * 0.5, this.laneWidth);
  }

  setScroll(px: number): void {
    this.scrollPx = clamp(px, 0, Math.max(0, this.contentPx - this.laneWidth));
  }

  frameToX(f: number): number {
    return f * this.zoom - this.scrollPx;
  }

  xToFrame(x: number): number {
    return (x + this.scrollPx) / this.zoom;
  }

  /** snap targets for a drag that excludes these clips */
  targets(exclude: Iterable<string> = [], opts: { playhead?: boolean; excludeScenes?: Iterable<string> } = {}): SnapTarget[] {
    if (!this.snapping) return [];
    return snapTargets(this.doc, {
      playhead: opts.playhead === false ? null : this.frame,
      exclude: new Set(exclude),
      marks: this.marks,
      excludeScenes: new Set(opts.excludeScenes ?? []),
    });
  }

  get snapFrames(): number {
    return SNAP_PX / this.zoom;
  }

  // ------------------------------------------------------------------ chrome

  toast(text: string, tone: Toast["tone"] = "info", extra: Partial<Toast> = {}): void {
    const t: Toast = { id: ++toastSeq, text, tone, ...extra };
    // a keyed toast replaces the last one with that key (undo, undo, undo shows one line)
    const rest = t.key ? this.toasts.filter((x) => x.key !== t.key) : this.toasts;
    this.toasts = [...rest.slice(-3), t];
    setTimeout(() => this.dismiss(t.id), t.ms ?? (tone === "remote" ? 5200 : t.action ? 5000 : tone === "error" ? 5000 : 2600));
  }

  dismiss(id: number): void {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }

  run(id: string, args?: unknown): void {
    const c = command(id);
    if (!c) return;
    if (!c.readonly && !this.canEdit && !c.id.startsWith("view.") && !c.id.startsWith("play.")) {
      this.toast("This cut is view-only.", "warn");
      return;
    }
    if (c.enabled && !c.enabled(this)) return;
    void c.run(this, args);
  }

  /** open a media item in the source viewer */
  openSource(mediaId: string): void {
    const prev = this.source?.mediaId === mediaId ? this.source : null;
    this.source = prev ?? { mediaId, frame: 0, in: null, out: null };
    this.binSel = mediaId;
    this.viewerMode = "source";
    const s = this.mediaState(mediaId).state;
    if (s === "cloud" || s === "queued") void this.ms.prefetch?.([mediaId])?.catch(() => {});
  }

  /** the source viewer's doc: one clip with the whole media */
  sourceDoc(mediaId: string): CutDoc {
    const m = this.mediaById.get(mediaId);
    const d = emptyDoc({ fps: this.doc.fps, width: this.doc.width, height: this.doc.height, background: "#000" });
    const kind = m?.kind === "audio" ? "audio" : "video";
    const track = d.tracks.find((t) => t.kind === kind)!;
    const frames = this.mediaFrames(m);
    const ar = m?.width && m?.height ? m.width / m.height : null;
    d.clips = [{ id: "c_source0000", track: track.id, media: mediaId, start: 0, in: 0, out: frames, speed: 1, volume: 1, opacity: 1, fit: ar && Math.abs(ar - d.width / d.height) > 0.02 ? "contain" : "cover", transition_in: null, fade_in: 0, fade_out: 0, generator: null, name: m?.name ?? "" } as Clip];
    return d;
  }

  destroy(): void {
    void this.flush();
    if (this.prefetchTimer) clearTimeout(this.prefetchTimer);
    this.prefetchTimer = null;
    this.cache.destroy();
  }
}

function addMarkerMove(d: CutDoc, id: string, frame: number): Edit | null {
  const m = d.markers.find((x) => x.id === id);
  if (!m) return null;
  const f = Math.max(0, frame);
  if (f === m.frame) return null;
  return { kind: "marker.set", label: "Move marker", summary: `moved marker “${m.name}”`, ops: [{ t: "set", coll: "markers", id, set: { frame: f }, prevSet: { frame: m.frame } }] };
}

/** Array.prototype.findLast (ES2023) for the ES2022 lib */
export function lastWhere<T>(arr: readonly T[], pred: (v: T) => boolean): T | undefined {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) return arr[i];
  return undefined;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** "moved 3 clips, trimmed “Intro”" (unique, in order, capped) */
export function joinSummaries(list: string[]): string {
  const uniq = [...new Set(list.filter(Boolean))];
  if (!uniq.length) return "";
  let s = uniq.slice(0, 4).join(", ");
  if (uniq.length > 4) s += ` and ${uniq.length - 4} more change${uniq.length - 4 === 1 ? "" : "s"}`;
  return s.length > 240 ? `${s.slice(0, 237)}…` : s;
}

export { clipDuration, clipEnd };
