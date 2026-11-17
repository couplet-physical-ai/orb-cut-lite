/**
 * MockCutSession: an in-memory `CutSession` for the bay's dev harness and tests. Fixture media
 * point at files made by `src/components/cut/bay/dev/fixtures.sh` (+ `scripts/cut-fixtures.sh`),
 * served by Vite's `/@fs/` (the harness config allows /tmp/orb-cut-fixtures).
 *
 * It behaves like the real session where the bay can tell: saves bump the version after a short
 * latency, `simulateRemote()` applies a collaborator's change (merging pending local edits through
 * the bay's registered rebase, like a 409 would), presence chips move around, `canEdit` can be off.
 */
import type { CutMember, CutPerson } from "./cut-events";
import type { CutDocJson, CutSession, PresenceEntry, RebaseFn, RemoteChangeSignal, SaveState, SessionJob } from "./api";
import { emptyDoc } from "../../../shared/model/doc";
import type { Clip, CutDoc, CutMedia } from "../../../shared/model/types";
import type { MediaStatus } from "./readiness";

export const FIXTURES = "/tmp/orb-cut-fixtures";

export const MOCK_PEOPLE: CutMember[] = [
  { email: "felipe@exowatt.com", name: "Felipe Arce", picture: null, role: "owner" },
  { email: "maya.ortiz@exowatt.com", name: "Maya Ortiz", picture: null, role: "editor" },
  { email: "tom.child@exowatt.com", name: "Tom Child", picture: null, role: "editor" },
  { email: "lena.koval@exowatt.com", name: "Lena Koval", picture: null, role: "viewer" },
] as CutMember[];

interface FixtureFile {
  id: string;
  file: string;
  name: string;
  kind: CutMedia["kind"];
  seconds: number | null;
  w?: number;
  h?: number;
  audio?: boolean;
}

const FILES: FixtureFile[] = [
  { id: "m_interview", file: "bay/counter-a.mp4", name: "Interview A.mp4", kind: "video", seconds: 20 },
  { id: "m_turbine", file: "bay/counter-b.mp4", name: "Turbine walk.mp4", kind: "video", seconds: 16 },
  { id: "m_control", file: "bay/counter-c.mp4", name: "Control room.mp4", kind: "video", seconds: 14 },
  { id: "m_drone", file: "drone-approach.mp4", name: "Drone approach.mp4", kind: "video", seconds: 10 },
  { id: "m_thermal", file: "thermal-block-interior.mp4", name: "Thermal block interior.mp4", kind: "video", seconds: 12 },
  { id: "m_night", file: "night-discharge.mp4", name: "Night discharge.mp4", kind: "video", seconds: 11 },
  { id: "m_phone", file: "bay/portrait.mp4", name: "Phone clip.mp4", kind: "video", seconds: 8, w: 720, h: 1280 },
  { id: "m_score", file: "bay/score.m4a", name: "Score.m4a", kind: "audio", seconds: 40 },
  { id: "m_ambience", file: "site-ambience.m4a", name: "Site ambience.m4a", kind: "audio", seconds: 30 },
  { id: "m_plan", file: "bay/site-plan.png", name: "Site plan.png", kind: "image", seconds: null, w: 1600, h: 900, audio: false },
  { id: "m_chart", file: "cycle-chart.png", name: "Cycle chart.png", kind: "image", seconds: null, w: 1280, h: 720, audio: false },
];

export function fixtureMedia(dir = FIXTURES): CutMedia[] {
  return FILES.map((f, i) => ({
    id: f.id,
    name: f.name,
    kind: f.kind,
    mime: f.kind === "video" ? "video/mp4" : f.kind === "audio" ? "audio/mp4" : "image/png",
    size: 400_000 + i * 91_000,
    sha256: f.id.replace(/[^a-z0-9]/g, "").padEnd(64, "0"),
    status: "ready",
    duration_frames: f.seconds === null ? null : f.seconds * 30,
    fps: f.kind === "video" ? 30 : null,
    width: f.kind === "audio" ? null : (f.w ?? 1280),
    height: f.kind === "audio" ? null : (f.h ?? 720),
    has_audio: f.audio ?? f.kind !== "image",
    source: { type: "file", path: `${dir}/${f.file}` },
    created_by: "felipe@exowatt.com",
    created_at: new Date(Date.UTC(2026, 9, 14, 16, i * 3)).toISOString(),
    content_url: null,
    poster_url: null,
  }));
}

const C = (p: Partial<Clip> & Pick<Clip, "id" | "track" | "start" | "in" | "out">): Clip => ({
  media: null,
  speed: 1,
  volume: 1,
  opacity: 1,
  fit: "cover",
  transition_in: null,
  fade_in: 0,
  fade_out: 0,
  generator: null,
  name: "",
  color: null,
  ...p,
});

/** a ~1 min "Phoenix field day" sequence that uses every feature the bay draws */
export function fixtureDoc(): CutDoc {
  const d = emptyDoc();
  d.tracks = [
    { id: "t_v1", kind: "video", name: "V1", muted: false, locked: false, hidden: false },
    { id: "t_v2", kind: "video", name: "V2", muted: false, locked: false, hidden: false },
    { id: "t_o1", kind: "overlay", name: "Titles", muted: false, locked: false, hidden: false },
    { id: "t_a1", kind: "audio", name: "A1", muted: false, locked: false, hidden: false },
    { id: "t_a2", kind: "audio", name: "Music", muted: false, locked: false, hidden: false },
  ];
  d.clips = [
    C({ id: "c_drone0001", track: "t_v1", media: "m_drone", start: 0, in: 0, out: 270, name: "Drone approach", fade_in: 15 }),
    C({ id: "c_interv001", track: "t_v1", media: "m_interview", start: 255, in: 45, out: 285, name: "Interview A", transition_in: { kind: "crossfade", frames: 15 } }),
    C({ id: "c_turbin001", track: "t_v1", media: "m_turbine", start: 495, in: 30, out: 330, name: "Turbine walk" }),
    C({ id: "c_therm0001", track: "t_v1", media: "m_thermal", start: 795, in: 0, out: 300, name: "Thermal block" }),
    C({ id: "c_contr0001", track: "t_v1", media: "m_control", start: 1080, in: 60, out: 390, name: "Control room", transition_in: { kind: "dip_black", frames: 15 } }),
    C({ id: "c_night0001", track: "t_v1", media: "m_night", start: 1410, in: 0, out: 330, name: "Night discharge", fade_out: 30 }),
    C({ id: "c_plan00001", track: "t_v2", media: "m_plan", start: 600, in: 0, out: 150, name: "Site plan", fit: "contain", opacity: 0.95, fade_in: 10, fade_out: 10 }),
    C({ id: "c_phone0001", track: "t_v2", media: "m_phone", start: 1180, in: 0, out: 180, name: "Phone clip", fit: "contain" }),
    C({ id: "c_title0001", track: "t_o1", start: 20, in: 0, out: 120, name: "Title", fade_in: 12, fade_out: 12, fit: "contain", generator: { kind: "title", text: "Phoenix field day", subtitle: "Exowatt P3 site walk", align: "center", style: { size: 72 } } }),
    C({ id: "c_lower0001", track: "t_o1", start: 290, in: 0, out: 120, name: "Lower third", fade_in: 8, fade_out: 8, fit: "contain", generator: { kind: "title", text: "Maya Ortiz", subtitle: "Field Operations Lead", align: "lower_third", style: {} } }),
    C({ id: "c_qacard001", track: "t_o1", start: 1650, in: 0, out: 90, name: "Q&A card", fade_in: 10, fit: "contain", generator: { kind: "title", text: "Questions?", subtitle: null, align: "center", style: { size: 80 } } }),
    C({ id: "c_amb000001", track: "t_a1", media: "m_ambience", start: 0, in: 0, out: 900, name: "Site ambience", volume: 0.5, fade_in: 30, fade_out: 45 }),
    C({ id: "c_score0001", track: "t_a2", media: "m_score", start: 840, in: 0, out: 900, name: "Score", volume: 0.7, fade_in: 45, fade_out: 60 }),
  ];
  d.scenes = [
    { id: "s_arrival01", name: "Arrival", start: 0, end: 255, color: "#5B8DEF", notes: "" },
    { id: "s_intervw01", name: "Maya on the site", start: 255, end: 495, color: "#4FD1A5", notes: "Keep the line about the first winter." },
    { id: "s_turbine01", name: "Turbine walk", start: 495, end: 795, color: "#3FBF9A", notes: "" },
    { id: "s_thermal01", name: "Thermal block", start: 795, end: 1095, color: "#E06C5B", notes: "" },
    { id: "s_control01", name: "Control room", start: 1095, end: 1410, color: "#9A7BE0", notes: "" },
    { id: "s_night0001", name: "Night discharge", start: 1410, end: 1740, color: "#5BC0E0", notes: "" },
  ];
  d.chapters = [
    { id: "ch_welcome1", name: "Welcome", scenes: ["s_arrival01", "s_intervw01"], color: "#5B8DEF", notes: "" },
    { id: "ch_howitw01", name: "How it works", scenes: ["s_turbine01", "s_thermal01", "s_control01"], color: "#3FBF9A", notes: "" },
  ];
  d.markers = [
    { id: "k_peak00001", frame: 960, name: "Peak temperature", color: null },
    { id: "k_beat00001", frame: 1410, name: "Lights out", color: "#6EC1FF" },
  ];
  return d;
}

export interface MockOptions {
  doc?: CutDocJson | CutDoc;
  media?: CutMedia[];
  /** playable URL for a media item (default: Vite `/@fs/` + source.path) */
  mediaUrl?: (m: CutMedia) => string | null;
  me?: CutPerson;
  members?: CutMember[];
  canEdit?: boolean;
  /** ms a save takes */
  latency?: number;
  /** show fake collaborators' presence */
  presence?: boolean;
  /** per-media download state to start with (default: every media local). Mirrors cutStore.mediaStatus */
  mediaStatus?: Record<string, MediaStatus>;
  /** a poster path per media id (default: none; the bay falls back to `poster_url`) */
  posters?: Record<string, string>;
}

const fsUrl = (m: CutMedia) => {
  const p = (m.source as { path?: string } | null)?.path;
  return p ? `/@fs${p}` : null;
};

export class MockCutSession implements CutSession {
  doc = $state.raw<CutDocJson | null>(null);
  docVersion = $state(1);
  media = $state<CutMedia[]>([]);
  saveState = $state<SaveState>("saved");
  saveError = $state("");
  remoteChanges = $state<RemoteChangeSignal>({ n: 0, version: 0, by: null, rebased: false, at: 0, summary: null });
  presence = $state<PresenceEntry[]>([]);
  jobs = $state<SessionJob[]>([]);
  status = $state("ready");
  canEdit = $state(true);
  /** the same per-file download states the real store keeps (`cutStore.mediaStatus`) */
  mediaStatus = $state<Record<string, MediaStatus>>({});
  posters = $state<Record<string, string>>({});
  /** ids handed to `prefetch`, for tests */
  prefetched: string[][] = [];
  me: CutPerson;
  members: CutMember[];
  cut = { id: "cut_mock", name: "Phoenix field day", role: "owner" };
  /** every save, for tests: summary + version */
  saves: { version: number; summary: string }[] = [];

  private base: CutDocJson | null = null;
  private pendingDoc: CutDocJson | null = null;
  private pendingSummary = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private rebase: RebaseFn | null = null;
  private urls: (m: CutMedia) => string | null;
  private latency: number;
  private waiters: (() => void)[] = [];

  constructor(opts: MockOptions = {}) {
    const doc = (opts.doc ?? fixtureDoc()) as CutDocJson;
    this.doc = doc;
    this.base = doc;
    this.media = opts.media ?? fixtureMedia();
    this.urls = opts.mediaUrl ?? fsUrl;
    this.me = opts.me ?? MOCK_PEOPLE[0];
    this.members = opts.members ?? MOCK_PEOPLE;
    this.canEdit = opts.canEdit ?? true;
    this.latency = opts.latency ?? 250;
    this.mediaStatus = opts.mediaStatus ?? Object.fromEntries(this.media.map((m) => [m.id, { state: "local" as const, path: this.localPath(m.id) ?? "" }]));
    this.posters = opts.posters ?? {};
    if (opts.presence) {
      this.presence = [
        { email: "maya.ortiz@exowatt.com", name: "Maya Ortiz", frame: 520, selection: ["c_turbin001"], at: Date.now(), color: "#4FD1A5" },
        { email: "tom.child@exowatt.com", name: "Tom Child", frame: 1200, selection: [], at: Date.now() - 40_000, color: "#9A7BE0" },
      ];
    }
  }

  localPath(id: string): string | null {
    const m = this.media.find((x) => x.id === id);
    return ((m?.source as { path?: string } | null)?.path as string | undefined) ?? null;
  }

  mediaUrl(id: string): string | null {
    const m = this.media.find((x) => x.id === id);
    return m ? this.urls(m) : null;
  }

  /** One media's download state (the real store's `mediaState`). */
  mediaState(id: string): MediaStatus {
    return this.mediaStatus[id] ?? { state: "cloud" };
  }

  posterPath(id: string): string | null {
    return this.posters[id] ?? null;
  }

  /** The mock has no local Range server. */
  streamUrl(_id: string): string | null {
    return null;
  }

  /** Pretend to pull these next: queued → local after the latency. */
  async prefetch(ids: string[]): Promise<void> {
    this.prefetched.push(ids);
    const want = ids.filter((id) => this.mediaStatus[id]?.state !== "local");
    if (!want.length) return;
    this.mediaStatus = { ...this.mediaStatus, ...Object.fromEntries(want.map((id) => [id, { state: "queued" as const }])) };
    await new Promise((r) => setTimeout(r, this.latency));
    this.mediaStatus = { ...this.mediaStatus, ...Object.fromEntries(want.map((id) => [id, { state: "local" as const, path: this.localPath(id) ?? "" }])) };
  }

  /** Tests and QA pages: set one media's state by hand. */
  setMediaState(id: string, st: MediaStatus): void {
    this.mediaStatus = { ...this.mediaStatus, [id]: st };
  }

  /** ids handed to `retryMedia`, for tests (undefined = every failed file) */
  retried: (string | undefined)[] = [];

  /** Try a failed download again (the real store's `retryMedia`): failed → queued → downloading → local. */
  retryMedia(id?: string): void {
    this.retried.push(id);
    const ids = id ? [id] : Object.keys(this.mediaStatus).filter((k) => this.mediaStatus[k]?.state === "failed");
    const want = ids.filter((k) => this.mediaStatus[k]?.state === "failed" || this.mediaStatus[k]?.state === "cloud");
    if (want.length) void this.download(want);
  }

  /** This cut's "Available offline" switch (the real store keeps it per cut, on disk). */
  offline = $state(false);

  /** On: every media not here yet downloads (like the real store's pull-all). Off: nothing is removed. */
  setOffline(on: boolean): void {
    this.offline = on;
    if (!on) return;
    const want = this.media.filter((m) => this.mediaStatus[m.id]?.state !== "local").map((m) => m.id);
    if (want.length) void this.download(want);
  }

  /** A pretend download: queued, then a few `downloading` steps each, then local (one file at a time). */
  private async download(ids: string[]): Promise<void> {
    this.mediaStatus = { ...this.mediaStatus, ...Object.fromEntries(ids.map((id) => [id, { state: "queued" as const }])) };
    const step = Math.max(10, this.latency / 4);
    for (const id of ids) {
      const total = this.media.find((m) => m.id === id)?.size ?? 1_000_000;
      for (let k = 1; k <= 3; k++) {
        await new Promise((r) => setTimeout(r, step));
        this.mediaStatus = { ...this.mediaStatus, [id]: { state: "downloading", bytes: Math.round((total * k) / 4), total } };
      }
      await new Promise((r) => setTimeout(r, step));
      this.mediaStatus = { ...this.mediaStatus, [id]: { state: "local", path: this.localPath(id) ?? "" } };
    }
  }

  /** The mock makes no filmstrips: every slot null, the bay draws its fallback (the webview's frames). */
  async thumbs(_id: string, times: number[], _height?: number): Promise<(string | null)[]> {
    return times.map(() => null);
  }

  /** The mock has no peaks either. */
  async peaks(_id: string, _buckets?: number): Promise<{ path: string | null; buckets?: number; duration?: number } | null> {
    return null;
  }

  setRebase(fn: RebaseFn | null): void {
    this.rebase = fn;
  }

  save(doc: CutDocJson, summary = ""): Promise<void> {
    if (!this.canEdit) return Promise.resolve();
    this.doc = doc;
    this.pendingDoc = doc;
    this.pendingSummary = summary || this.pendingSummary;
    this.saveState = "pending";
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.commit(), 50);
    return new Promise((r) => this.waiters.push(r));
  }

  flush(): Promise<void> {
    if (!this.pendingDoc) return Promise.resolve();
    if (this.timer) clearTimeout(this.timer);
    const p = new Promise<void>((r) => this.waiters.push(r));
    this.commit();
    return p;
  }

  private commit() {
    this.timer = null;
    const doc = this.pendingDoc;
    if (!doc) return;
    const summary = this.pendingSummary;
    this.saveState = "saving";
    setTimeout(() => {
      if (this.pendingDoc !== doc) return; // a newer edit is on its way
      this.pendingDoc = null;
      this.pendingSummary = "";
      this.base = doc;
      this.docVersion++;
      this.saves.push({ version: this.docVersion, summary });
      this.saveState = "saved";
      this.waiters.splice(0).forEach((w) => w());
    }, this.latency);
  }

  /**
   * A collaborator saved: `change` maps the cloud's doc to theirs. With unsaved local edits, the
   * bay's rebase merges them (like a 409), otherwise the doc is replaced.
   */
  simulateRemote(change: (doc: CutDocJson) => CutDocJson, by = "maya.ortiz@exowatt.com", summary: string | null = null): void {
    const remote = change(structuredClone($state.snapshot(this.base ?? this.doc!) as CutDocJson));
    const local = this.pendingDoc;
    this.docVersion++;
    let rebased = false;
    if (local && this.rebase) {
      this.doc = this.rebase({ base: this.base ?? remote, local, remote, remoteVersion: this.docVersion, by });
      this.pendingDoc = this.doc;
      rebased = true;
    } else this.doc = remote;
    this.base = remote;
    this.remoteChanges = { n: this.remoteChanges.n + 1, version: this.docVersion, by, rebased, at: Date.now(), summary };
    const p = this.presence.find((x) => x.email === by);
    if (p) this.presence = this.presence.map((x) => (x.email === by ? { ...x, at: Date.now() } : x));
  }

  /** move a collaborator's playhead (presence) */
  movePresence(email: string, frame: number, selection: string[] = []): void {
    this.presence = this.presence.map((x) => (x.email === email ? { ...x, frame, selection, at: Date.now() } : x));
  }

  async importFiles(paths: string[]): Promise<CutMedia[]> {
    const added: CutMedia[] = paths.map((p, i) => ({
      id: `m_import${Date.now().toString(36)}${i}`,
      name: p.split("/").pop() || p,
      kind: /\.(png|jpe?g|webp|gif)$/i.test(p) ? "image" : /\.(m4a|mp3|wav|aac|flac)$/i.test(p) ? "audio" : "video",
      status: "ready",
      duration_frames: 300,
      fps: 30,
      has_audio: true,
      source: { type: "file", path: p },
    }));
    this.jobs = [{ key: "import", label: `Importing ${paths.length} file${paths.length === 1 ? "" : "s"}`, done: 0, total: 1 }];
    await new Promise((r) => setTimeout(r, 400));
    this.jobs = [];
    this.media = [...this.media, ...added];
    // the originals are local already (A1 P1: an import never re-downloads)
    this.mediaStatus = { ...this.mediaStatus, ...Object.fromEntries(added.map((m) => [m.id, { state: "local" as const, path: (m.source as { path?: string }).path ?? "" }])) };
    return added;
  }
}
