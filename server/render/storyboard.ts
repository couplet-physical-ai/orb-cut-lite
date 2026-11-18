/**
 * `cut_storyboard`: many timeline frames in one labelled grid image (CONTRACT §7).
 *
 * - `pickStoryboardFrames` (pure) chooses the frames: `count` evenly spaced over [from, to)
 *   (frame `from + (i + 0.5) × span / count`, floored), `at` (frames already resolved), or one per
 *   clip (of a track; default the bottom video track), scene, chapter (the span of its scenes) or
 *   marker. At most `STORYBOARD_LIMITS.maxCells`, sorted by time, duplicates kept.
 * - Each cell lists every layer drawn there (`layers`, top first, from shared/model/resolve.ts) and,
 *   inside a transition, its label names both sides: "0:20 · “A” -> “B” (crossfade)".
 * - `renderStoryboard` draws each cell through `renderFrameJpeg` (the export's own frame path; 2
 *   at once; the frame bare), draws every label in a strip BELOW its frame (one `cutrender labels`
 *   run: Pillow, else drawtext; FIXES item 4: labels never hide a top title; room for two lines: a
 *   long label wraps, without media file extensions (`imageLabel`), and only a label longer than two
 *   lines ends in "…"; `cells[].label` stays complete), turns failing cells into
 *   dark placeholders (`cells[i].error` says why, drawn by the renderer's title code on a blank COPY of
 *   the doc) and tiles frames + strips with ffmpeg's `vstack` + `tile` filters
 *   in a scratch directory (own process group, 20 s timeout). Limits: long side ≤ `maxSide` (the
 *   cell width shrinks), encoded ≤ `maxBytes` (JPEG quality steps down, then the cell width), a
 *   60 s wall clock (cells not drawn by then are placeholders), and `signal` cancels.
 */
import { copyFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CapabilityError } from "../../shared/capabilities/errors";
import { STORYBOARD_LIMITS } from "../../shared/capabilities/look";
import { chapterRange, cloneDoc, sceneAt, sequenceDuration, trackClips } from "../../shared/model/doc";
import { resolveFrame } from "../../shared/model/resolve";
import { clipEnd, isVisualTrack, type Clip, type CutDoc, type CutMedia } from "../../shared/model/types";
import { atLabel, truncate } from "../agent/format";
import { killGroup, spawnChild } from "../media/child";
import { ffmpegBin, scratchDir } from "../media/util";
import { services } from "../services";
import { CliError, runCli } from "./cli";
import { renderFrameJpeg } from "./frame";

// ---------------------------------------------------------------- picking frames

/** one visible layer of a cell (what is drawn there), top layer first */
export interface StoryboardLayer {
  clip: string;
  /** its name, title text or media name (null when it has none) */
  name: string | null;
  track: string;
  track_name: string;
  kind: "video" | "image" | "title" | "solid" | "missing";
  /** in a transition at this frame: its kind and this clip's side */
  transition: { kind: "crossfade" | "dip_black"; role: "outgoing" | "incoming" } | null;
}

export interface StoryboardCell {
  frame: number;
  label: string;
  /** ids of the clips covering the frame on visible picture tracks, bottom to top */
  clips: string[];
  /** every layer drawn at the frame (titles, overlays, both sides of a transition), top first */
  layers?: StoryboardLayer[];
  /** the name of the scene covering the frame, or null */
  scene: string | null;
}

export interface StoryboardPick {
  count?: number;
  at?: number[];
  per?: "clip" | "scene" | "chapter" | "marker";
  trackId?: string | null;
  pick?: "middle" | "start";
  from?: number;
  to?: number;
  media?: ReadonlyMap<string, CutMedia>;
}

const NARROW_HINT = `A storyboard shows at most ${STORYBOARD_LIMITS.maxCells} frames: narrow from/to, or use count (evenly spaced) instead.`;
const NAME_MAX = 36;

function frameOf(start: number, end: number, pick: "middle" | "start" | undefined): number {
  return pick === "start" ? start : start + Math.floor((end - start) / 2);
}

/** a clip's name for a label: its name, its title text, its media's name; null when it has none */
function clipName(c: Clip, media?: ReadonlyMap<string, CutMedia>): string | null {
  if (typeof c.name === "string" && c.name.trim()) return c.name.trim();
  const g = c.generator as { kind?: string; text?: unknown } | null;
  if (g?.kind === "title" && typeof g.text === "string" && g.text.trim()) return g.text.trim().replace(/\s+/g, " ");
  const m = c.media ? media?.get(c.media) : null;
  return m?.name?.trim() || null;
}

function labelFor(frame: number, fps: number, name: string | null): string {
  const t = atLabel(frame, fps);
  return name ? `${t} · “${truncate(name, NAME_MAX)}”` : t;
}

/** what is drawn at `frame`, top layer first (shared/model/resolve.ts: the export's own rules) */
function layersAt(doc: CutDoc, frame: number, media?: ReadonlyMap<string, CutMedia>): StoryboardLayer[] {
  const kindOf = media ? (id: string) => media.get(id) : undefined;
  const res = resolveFrame(doc, frame, kindOf);
  const out: StoryboardLayer[] = [];
  for (const layer of [...res.layers].reverse()) {
    const track = doc.tracks.find((t) => t.id === layer.trackId);
    // drawn outgoing first: the incoming side is on top
    for (const d of [...layer.draws].reverse()) {
      const c = doc.clips.find((x) => x.id === d.clipId);
      if (!c) continue;
      const g = c.generator as { kind?: string } | null;
      const kind: StoryboardLayer["kind"] = d.kind === "generator" ? (g?.kind === "title" ? "title" : "solid") : d.kind;
      out.push({
        clip: c.id,
        name: clipName(c, media),
        track: layer.trackId,
        track_name: track?.name || layer.trackId,
        kind,
        transition: d.transition && d.role !== "main" ? { kind: d.transition.kind, role: d.role as "outgoing" | "incoming" } : null,
      });
    }
  }
  return out;
}

/**
 * "“A” -> “B” (crossfade)" / "(dip)" when `frame` is inside a transition: on the topmost visible
 * picture track where two clips overlap there (the later one has the transition_in); else null.
 */
function transitionName(doc: CutDoc, frame: number, media?: ReadonlyMap<string, CutMedia>): string | null {
  const tracks = doc.tracks.filter((t) => isVisualTrack(t) && !t.hidden).reverse();
  for (const t of tracks) {
    const on = doc.clips.filter((c) => c.track === t.id && c.start <= frame && frame < clipEnd(c)).sort((x, y) => x.start - y.start);
    if (on.length < 2) continue;
    const [a, b] = on.slice(-2);
    if (!b.transition_in) continue;
    const name = (c: Clip) => truncate(clipName(c, media) ?? c.id, 24);
    return `“${name(a)}” -> “${name(b)}” (${b.transition_in.kind === "dip_black" ? "dip" : "crossfade"})`;
  }
  return null;
}

/** clips covering `frame` on visible picture tracks, bottom to top */
function coveringClips(doc: CutDoc, frame: number): Clip[] {
  const order = new Map(doc.tracks.map((t, i) => [t.id, i]));
  const visible = new Set(doc.tracks.filter((t) => isVisualTrack(t) && !t.hidden).map((t) => t.id));
  return doc.clips
    .filter((c) => visible.has(c.track) && c.start <= frame && frame < clipEnd(c))
    .sort((a, b) => (order.get(a.track) ?? 0) - (order.get(b.track) ?? 0) || a.start - b.start);
}

function intArg(v: number | undefined, what: string): number | undefined {
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || v < 0) throw new CapabilityError("invalid_input", `${what} must be a whole frame (>= 0); got ${v}.`, { details: { errors: [{ path: what, message: "a whole frame >= 0" }] } });
  return v;
}

/**
 * Which frames a storyboard shows (pure). Exactly one of `count`, `at`, `per` (none = `count`
 * STORYBOARD_LIMITS.defaultCount). Throws CapabilityError `invalid_input` (several modes, too many
 * cells, a bad number), `not_found` (trackId), `empty_range` (nothing to show).
 */
export function pickStoryboardFrames(doc: CutDoc, p: StoryboardPick): StoryboardCell[] {
  const modes = (["count", "at", "per"] as const).filter((k) => p[k] !== undefined && p[k] !== null);
  if (modes.length > 1)
    throw new CapabilityError("invalid_input", `Pick the frames with ONE of count, at or per (got ${modes.join(" and ")}).`, {
      hint: "count: evenly spaced; at: exact times; per: one per clip / scene / chapter / marker.",
      details: { errors: modes.slice(1).map((m) => ({ path: m, message: `not together with ${modes[0]}` })) },
    });
  const fps = doc.fps;
  const from = intArg(p.from, "from") ?? 0;
  const toArg = intArg(p.to, "to");
  if (toArg !== undefined && toArg <= from)
    throw new CapabilityError("empty_range", `The range ${atLabel(from, fps)}–${atLabel(toArg, fps)} is empty: to must be after from.`, { hint: "Give a to later than from (to is exclusive)." });
  const tooMany = (n: number, what: string) =>
    new CapabilityError("invalid_input", `That is ${n} ${what}; a storyboard shows at most ${STORYBOARD_LIMITS.maxCells}.`, { hint: NARROW_HINT, details: { max: STORYBOARD_LIMITS.maxCells, asked: n } });

  type Pick = { frame: number; name: string | null };
  let picks: Pick[] = [];

  if (p.at !== undefined) {
    if (!Array.isArray(p.at) || p.at.length === 0) throw new CapabilityError("invalid_input", "at needs at least one time.", { details: { errors: [{ path: "at", message: "at least one time" }] } });
    if (p.at.length > STORYBOARD_LIMITS.maxCells) throw tooMany(p.at.length, "frames");
    picks = p.at.map((f, i) => ({ frame: intArg(f, `at[${i}]`)!, name: null }));
  } else if (p.per !== undefined) {
    const lo = from;
    const hi = toArg ?? Number.POSITIVE_INFINITY;
    // an item counts when it overlaps [from, to); its frame is clamped into that range
    const take = (start: number, end: number, name: string | null) => {
      if (end <= lo || start >= hi || end <= start) return;
      const f = frameOf(start, end, p.pick);
      picks.push({ frame: Math.min(Math.max(f, lo), Number.isFinite(hi) ? hi - 1 : f), name });
    };
    const where = p.from !== undefined || p.to !== undefined ? " in that range" : "";
    if (p.per === "clip") {
      const track = p.trackId ? doc.tracks.find((t) => t.id === p.trackId) : doc.tracks.find((t) => t.kind === "video");
      if (!track) {
        if (p.trackId) throw new CapabilityError("not_found", `No track “${p.trackId}” in this cut.`, { details: { kind: "track", ref: p.trackId, nearest: doc.tracks.map((t) => t.name).slice(0, 5) } });
        throw new CapabilityError("empty_range", "This cut has no video track, so there are no clips to show.", { hint: "Pass track (a track with clips), or use count." });
      }
      for (const c of trackClips(doc, track.id)) take(c.start, clipEnd(c), clipName(c, p.media));
      if (!picks.length) throw new CapabilityError("empty_range", `Track ${track.name || track.id} has no clips${where}.`, { hint: "Pass another track, or use count." });
    } else if (p.per === "scene") {
      for (const s of doc.scenes) take(s.start, s.end, s.name?.trim() || null);
      if (!picks.length) throw new CapabilityError("empty_range", `This cut has no scenes${where}.`, { hint: "Use count or per: clip instead." });
    } else if (p.per === "chapter") {
      for (const ch of doc.chapters) {
        const r = chapterRange(doc, ch);
        if (r) take(r.start, r.end, ch.name?.trim() || null);
      }
      if (!picks.length) throw new CapabilityError("empty_range", `This cut has no chapters${where}.`, { hint: "Use per: scene, per: clip or count instead." });
    } else if (p.per === "marker") {
      for (const m of doc.markers) if (m.frame >= lo && m.frame < hi) picks.push({ frame: m.frame, name: m.name?.trim() || null });
      if (!picks.length) throw new CapabilityError("empty_range", `This cut has no markers${where}.`, { hint: "Use count or per: clip instead." });
    } else {
      throw new CapabilityError("invalid_input", `per must be clip, scene, chapter or marker (got ${String(p.per)}).`, { details: { errors: [{ path: "per", message: "unknown", valid: ["clip", "scene", "chapter", "marker"] }] } });
    }
    if (picks.length > STORYBOARD_LIMITS.maxCells) throw tooMany(picks.length, `${p.per}s`);
  } else {
    const count = p.count ?? STORYBOARD_LIMITS.defaultCount;
    if (!Number.isInteger(count) || count < 1) throw new CapabilityError("invalid_input", `count must be a whole number from 1 to ${STORYBOARD_LIMITS.maxCells} (got ${count}).`, { details: { errors: [{ path: "count", message: "1..48" }] } });
    if (count > STORYBOARD_LIMITS.maxCells) throw tooMany(count, "frames");
    const to = toArg ?? sequenceDuration(doc);
    const span = to - from;
    if (span <= 0) {
      if (toArg === undefined && sequenceDuration(doc) === 0) throw new CapabilityError("empty_range", "This cut is empty: there is nothing to show yet.", { hint: "Add clips first (cut_edit), or give at with explicit times." });
      throw new CapabilityError("empty_range", `Nothing to show from ${atLabel(from, fps)}: the cut ends at ${atLabel(sequenceDuration(doc), fps)}.`, { hint: "Give a from before the end of the cut, or a to after from." });
    }
    for (let i = 0; i < count; i++) {
      const f = Math.floor(from + ((i + 0.5) * span) / count);
      picks.push({ frame: Math.min(Math.max(f, from), to - 1), name: null });
    }
  }

  // stable: equal frames keep the order they were asked in
  picks.sort((a, b) => a.frame - b.frame);
  return picks.map(({ frame, name }) => {
    const covering = coveringClips(doc, frame);
    const scene = sceneAt(doc, frame);
    const sceneName = scene?.name?.trim() || null;
    const layers = layersAt(doc, frame, p.media);
    const blend = transitionName(doc, frame, p.media);
    let label: string;
    if (p.per === undefined && blend) {
      // inside a transition: both sides, so the cell never names only the incoming clip
      label = `${atLabel(frame, fps)} · ${blend}`;
    } else {
      let shown = name;
      if (p.per === undefined) {
        // count / at: the scene there, else the topmost named clip
        shown = sceneName;
        for (let i = covering.length - 1; !shown && i >= 0; i--) shown = clipName(covering[i], p.media);
      }
      label = labelFor(frame, fps, shown);
    }
    return { frame, label, clips: covering.map((c) => c.id), layers, scene: sceneName };
  });
}

// ---------------------------------------------------------------- rendering the board

export interface StoryboardImage {
  image: Buffer;
  mime: "image/jpeg" | "image/png";
  width: number;
  height: number;
  columns: number;
  rows: number;
  bytes: number;
  cells: (StoryboardCell & { index: number; tc: string; error: string | null })[];
}

export interface StoryboardOptions {
  cellWidth?: number;
  columns?: number;
  labels?: boolean;
  format?: "jpeg" | "png";
  signal?: AbortSignal;
}

/** grid geometry (px): the tile filter's padding between cells and margin around them */
export const STORYBOARD_GRID = { padding: 6, margin: 6, color: "0x0F1115", placeholder: "0x15171C" } as const;
const PLACEHOLDER_BG = "#15171C";
const TILE_TIMEOUT_MS = 20_000;
const JPEG_QUALITIES = [3, 5, 8, 12, 18, 25, 31];
const MIN_CELL_WIDTH = 32;
const DRAW_CONCURRENCY = 2;
const LABEL_TRACK = "t_storyboard_label";
/** the label strip: a band a little lighter than the grid, light grey text */
const LABEL_BG = "#1B1E24";
const LABEL_COLOR = "#E6E8EB";
const LABELS_TIMEOUT_MS = 20_000;
const LABEL_CLIP = "c_storyboard_label";

interface Tuning {
  maxBytes: number;
  timeoutMs: number;
  /** tests: every encode attempt */
  onAttempt?: (a: { cellWidth: number; quality: number | null; bytes: number }) => void;
}
const DEFAULT_TUNING: Tuning = { maxBytes: STORYBOARD_LIMITS.maxBytes, timeoutMs: STORYBOARD_LIMITS.timeoutMs };
let tuning: Tuning = { ...DEFAULT_TUNING };

/** tests: lower the byte cap / wall clock, watch encode attempts; null restores the defaults */
export function setStoryboardTuningForTests(patch: Partial<Tuning> | null): void {
  tuning = patch ? { ...tuning, ...patch } : { ...DEFAULT_TUNING };
}

/** Python's round() (half to even): the renderer sizes frames with it */
function pyRound(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5 || (d === 0.5 && f % 2 !== 0)) return f + 1;
  return f;
}

/** the frame size the renderer gives for `width` (cutrender/frame.py frame_size): both even */
export function cellSize(doc: Pick<CutDoc, "width" | "height">, width: number): { w: number; h: number } {
  const w = Math.max(2, Math.floor(width / 2) * 2);
  return { w, h: Math.max(2, Math.floor(pyRound((doc.height * w) / doc.width) / 2) * 2) };
}

/** the default column count: about square, wider for portrait cuts; 1..12 and never more than n */
export function defaultColumns(n: number, doc: Pick<CutDoc, "width" | "height">): number {
  const c = Math.ceil(Math.sqrt((n * 9) / 16 * (doc.width / doc.height)));
  return Math.max(1, Math.min(12, c, n));
}

/** lines of label text a strip has room for (a longer label wraps; past that it ends in "…") */
export const STORYBOARD_LABEL_LINES = 2;

/**
 * The label strip under each frame (FIXES item 4: labels never cover the picture) for a cell `cellW`
 * wide: its text size (px, 11..22, ~4.5 % of the cell) and its height (even, ~3.1 sizes: two lines of
 * 1.22 sizes and a little room above and below; renderer/cutrender/labels.py `fit_lines`).
 */
export function labelStrip(cellW: number): { height: number; size: number; lines: number } {
  const size = Math.max(11, Math.min(22, cellW * 0.045));
  return { size: Math.round(size * 10) / 10, height: Math.max(2, Math.round((size * 3.1) / 2) * 2), lines: STORYBOARD_LABEL_LINES };
}

/** the media file extensions an image label leaves out (shared/protocol/media.ts mediaKindOf, and a few more) */
const MEDIA_EXT = /\.(?:mp4|m4v|mov|webm|mkv|avi|mpe?g|mts|mp3|m4a|wav|aac|flac|ogg|opus|aiff?|png|jpe?g|webp|gif|heic|tiff?)”/gi;

/**
 * A label as the IMAGE shows it when it is too long for one line: every quoted name without its
 * media file extension (`0:06;22 · “sunrise.mp4” -> “layout-robot.mp4” (crossfade)` ->
 * `0:06;22 · “sunrise” -> “layout-robot” (crossfade)`). A name that is only an extension is kept.
 * The renderer picks it (labels.py `label_lines`); `cells[].label` and the text answer keep the full one.
 */
export function imageLabel(label: string): string {
  return label.replace(MEDIA_EXT, (ext, at: number) => (at > 0 && label[at - 1] !== "“" ? "”" : ext));
}

/** the whole board's size for a grid of cells (each `strip` px of label below its frame) */
export function boardSize(columns: number, rows: number, cell: { w: number; h: number }, strip = 0): { width: number; height: number } {
  const { padding, margin } = STORYBOARD_GRID;
  return { width: columns * cell.w + (columns - 1) * padding + 2 * margin, height: rows * (cell.h + strip) + (rows - 1) * padding + 2 * margin };
}

/** the largest even cell width ≤ `want` whose board (frames + their label strips) fits `maxSide` on both sides */
export function fitCellWidth(doc: Pick<CutDoc, "width" | "height">, want: number, columns: number, rows: number, maxSide: number, labels: boolean): number {
  let w = Math.max(MIN_CELL_WIDTH, Math.floor(want / 2) * 2);
  while (w > MIN_CELL_WIDTH) {
    const b = boardSize(columns, rows, cellSize(doc, w), labels ? labelStrip(w).height : 0);
    if (b.width <= maxSide && b.height <= maxSide) break;
    w -= 2;
  }
  return w;
}

/** a COPY of `doc` with one top overlay track holding the label title at `frame` (and the reason, for placeholders) */
function labelledDoc(doc: CutDoc, frame: number, text: string, cellW: number, opts: { subtitle?: string; blank?: boolean } = {}): CutDoc {
  const d: CutDoc = opts.blank
    ? { ...cloneDoc({ ...doc, tracks: [], clips: [], scenes: [], chapters: [], markers: [] }), background: PLACEHOLDER_BG }
    : cloneDoc(doc);
  // style.size is in document px: the label is drawn ~4 % of the cell wide (11-22 px), whatever the cut's size
  // (the contract's fixed 34 would be ~6 px on a 320 px cell of a 1080p cut)
  const px = Math.max(11, Math.min(22, cellW * 0.04)) * (opts.blank ? 1.4 : 1); // a placeholder's reason (the subtitle, half size) stays readable
  const size = Math.max(8, Math.round((px * doc.width) / cellW));
  d.tracks = [...d.tracks, { id: LABEL_TRACK, kind: "overlay", name: "Storyboard label", muted: false, locked: false, hidden: false }];
  d.clips = [
    ...d.clips,
    {
      id: LABEL_CLIP,
      track: LABEL_TRACK,
      media: null,
      start: frame,
      in: 0,
      out: 1,
      speed: 1,
      volume: 1,
      opacity: 1,
      fit: "contain",
      transition_in: null,
      fade_in: 0,
      fade_out: 0,
      generator: { kind: "title", text, ...(opts.subtitle ? { subtitle: opts.subtitle } : {}), align: opts.blank ? "center" : "top", style: { size, color: "#FFFFFF", bg: "#000000B3" } },
    },
  ];
  return d;
}

/** what went wrong with a cell, in words an agent can act on (never a stack or stderr) */
function cellError(err: unknown, frame: number): string {
  if (err instanceof CapabilityError) return err.message;
  const e = err as { status?: number; message?: string; name?: string };
  // apiError (HTTPException): its message is the API's own readable detail
  if (e && typeof e.status === "number" && typeof e.message === "string" && e.message) return e.message;
  console.warn(`[storyboard] frame ${frame} failed: ${(err as Error)?.message ?? String(err)}`);
  return `Frame ${frame} could not be drawn.`;
}

/** the frame renderer: the installed services (tests may fake them), else the module's own */
function drawFrame(cutId: string, frame: number, opts: { width: number; doc: CutDoc }): Promise<Buffer> {
  const doc = opts.doc as unknown as Record<string, unknown>;
  return services.available() ? services.renderFrameJpeg(cutId, frame, { width: opts.width, doc }) : renderFrameJpeg(cutId, frame, { width: opts.width, doc });
}

function abortError(signal: AbortSignal): Error {
  const r = signal.reason;
  if (r instanceof Error) return r;
  const e = new Error("The storyboard was cancelled.");
  e.name = "AbortError";
  return e;
}

/** run ffmpeg in its own process group; kill it after `timeoutMs` or on abort */
function ffmpeg(args: string[], opts: { timeoutMs: number; signal?: AbortSignal; cwd?: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(abortError(opts.signal));
    const child = spawnChild(ffmpegBin(), ["-v", "error", "-nostdin", "-y", ...args], { cwd: opts.cwd, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let why: "timeout" | "abort" | null = null;
    child.stderr!.on("data", (d: Buffer) => (stderr = (stderr + d.toString("utf8")).slice(-4096)));
    const timer = setTimeout(() => {
      why = "timeout";
      killGroup(child.pid);
    }, opts.timeoutMs);
    const onAbort = () => {
      why = "abort";
      killGroup(child.pid);
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", (err) => {
      done();
      reject(new Error(`ffmpeg could not start: ${err.message}`));
    });
    child.on("close", (code) => {
      done();
      if (why === "abort") return reject(abortError(opts.signal!));
      if (why === "timeout") return reject(new Error(`ffmpeg took too long (over ${Math.round(opts.timeoutMs / 1000)} s)`));
      if (code === 0) return resolve();
      reject(new Error(`ffmpeg failed: ${stderr.trim().split("\n").slice(-1)[0] || `exit ${code}`}`));
    });
  });
}

/** width/height of a JPEG (first SOFn) or PNG (IHDR); null when unreadable */
export function imageSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
    i += 2 + len;
  }
  return null;
}

/**
 * Draw `cells` (from pickStoryboardFrames) of `doc` as one grid image. Every cell comes back:
 * a cell that could not be drawn (media still processing, a timeout, the 60 s board limit) is a
 * dark placeholder with `error` set. Throws only for no cells / too many, a tiling failure, an
 * image that cannot be made small enough (`too_large`) or a cancel (`signal`).
 */
export async function renderStoryboard(cutId: string, doc: CutDoc, cells: StoryboardCell[], opts: StoryboardOptions = {}): Promise<StoryboardImage> {
  const n = cells.length;
  if (n === 0) throw new CapabilityError("empty_range", "There are no frames to show.", { hint: "Pick frames with count, at or per." });
  if (n > STORYBOARD_LIMITS.maxCells) throw new CapabilityError("invalid_input", `That is ${n} frames; a storyboard shows at most ${STORYBOARD_LIMITS.maxCells}.`, { hint: NARROW_HINT, details: { max: STORYBOARD_LIMITS.maxCells, asked: n } });
  const signal = opts.signal;
  if (signal?.aborted) throw abortError(signal);
  const labels = opts.labels !== false;
  const format = opts.format === "png" ? "png" : "jpeg";
  const { cellWidth: cw } = STORYBOARD_LIMITS;
  const want = Math.max(cw.min, Math.min(cw.max, Math.round(opts.cellWidth ?? cw.default)));
  const columns = Math.max(1, Math.min(12, n, Math.round(opts.columns ?? defaultColumns(n, doc))));
  const rows = Math.ceil(n / columns);
  const cellW = fitCellWidth(doc, want, columns, rows, STORYBOARD_LIMITS.maxSide, labels);
  const deadline = Date.now() + tuning.timeoutMs;
  const fps = doc.fps;

  const dir = await scratchDir("storyboard");
  try {
    const out: StoryboardImage["cells"] = cells.map((c, index) => ({ ...c, index, tc: atLabel(c.frame, fps), error: null }));
    const files: (string | null)[] = new Array(n).fill(null);
    const path = (i: number) => join(dir, `cell_${String(i).padStart(3, "0")}.jpg`);
    const drawWidth = Math.max(64, cellW);

    // ---- the cells, 2 at once, until the wall clock runs out
    let next = 0;
    let timer: NodeJS.Timeout | null = null;
    const timeUp = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), Math.max(0, deadline - Date.now()))));
    const aborted = new Promise<"abort">((r) => {
      if (!signal) return;
      signal.addEventListener("abort", () => r("abort"), { once: true });
    });
    const worker = async () => {
      for (;;) {
        if (signal?.aborted || Date.now() >= deadline) return;
        const i = next++;
        if (i >= n) return;
        const c = cells[i];
        // the frame itself, bare: its label goes in the strip below it
        const job = drawFrame(cutId, c.frame, { width: drawWidth, doc });
        job.catch(() => {}); // may lose the race below; never an unhandled rejection
        const got = await Promise.race([job.then((buf) => ({ buf }), (err: unknown) => ({ err })), timeUp, aborted]);
        if (got === "timeout") {
          out[i].error = `Not drawn within the storyboard's ${Math.round(tuning.timeoutMs / 1000)} s limit; ask for fewer frames.`;
          return;
        }
        if (got === "abort") return;
        if ("err" in got) {
          out[i].error = cellError(got.err, c.frame);
          continue;
        }
        await writeFile(path(i), got.buf);
        files[i] = path(i);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(DRAW_CONCURRENCY, n) }, worker));
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (signal?.aborted) throw abortError(signal);
    for (let i = 0; i < n; i++) if (!files[i] && !out[i].error) out[i].error = `Not drawn within the storyboard's ${Math.round(tuning.timeoutMs / 1000)} s limit; ask for fewer frames.`;

    // ---- placeholders: labelled by the renderer while there is time, else flat
    const cell = cellSize(doc, cellW);
    let flat: string | null = null;
    for (let i = 0; i < n; i++) {
      if (files[i]) continue;
      if (signal?.aborted) throw abortError(signal);
      if (labels && Date.now() < deadline) {
        try {
          const buf = await drawFrame(cutId, 0, { width: drawWidth, doc: labelledDoc(doc, 0, placeholderReason(out[i].error), cellW, { blank: true }) });
          await writeFile(path(i), buf);
          files[i] = path(i);
          continue;
        } catch (err) {
          console.warn(`[storyboard] placeholder ${i} could not be drawn: ${(err as Error)?.message ?? String(err)}`);
        }
      }
      if (!flat) {
        flat = join(dir, "placeholder.jpg");
        await ffmpeg(["-f", "lavfi", "-i", `color=c=${STORYBOARD_GRID.placeholder}:s=${cell.w}x${cell.h}`, "-frames:v", "1", "-vf", "format=yuvj420p", "-q:v", "3", "-color_range", "pc", "-c:v", "mjpeg", flat], { timeoutMs: TILE_TIMEOUT_MS, signal });
      }
      await copyFile(flat, path(i));
      files[i] = path(i);
    }

    // ---- the label strips, all in one renderer run (none when it fails: the labels stay in cells[])
    let strips = false;
    if (labels) {
      if (signal?.aborted) throw abortError(signal);
      strips = await drawStrips(dir, cells.map((c) => c.label), cell.w, labelStrip(cell.w), signal, deadline);
    }

    // ---- tile; step the quality, then the cell width, down until it fits maxBytes
    const qualities: (number | null)[] = format === "png" ? [null] : JPEG_QUALITIES;
    const target = join(dir, format === "png" ? "board.png" : "board.jpg");
    let w = cellW;
    let last = 0;
    for (;;) {
      const size = cellSize(doc, w);
      const strip = strips ? labelStrip(size.w).height : 0;
      for (const q of qualities) {
        await tile(dir, target, n, columns, rows, size, strip, format, q, signal);
        const bytes = (await stat(target)).size;
        last = bytes;
        tuning.onAttempt?.({ cellWidth: size.w, quality: q, bytes });
        if (bytes <= tuning.maxBytes) {
          const image = await readFile(target);
          const dims = imageSize(image) ?? boardSize(columns, rows, size, strip);
          return { image, mime: format === "png" ? "image/png" : "image/jpeg", width: dims.width, height: dims.height, columns, rows, bytes: image.length, cells: out };
        }
      }
      if (w <= MIN_CELL_WIDTH) break;
      w = Math.max(MIN_CELL_WIDTH, Math.floor((w * 0.75) / 2) * 2);
    }
    throw new CapabilityError("too_large", `The storyboard stays over ${Math.round(tuning.maxBytes / 1024)} KB even at its smallest (${Math.round(last / 1024)} KB).`, {
      hint: "Ask for fewer frames, a smaller cell_width, or format jpeg.",
      details: { max: tuning.maxBytes },
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((err) => console.warn("[storyboard] could not remove its scratch:", (err as Error).message));
  }
}

function placeholderReason(error: string | null): string {
  if (!error) return "Not drawn";
  if (/still processing|uploading/i.test(error)) return "Media still processing";
  if (/not in this cut/i.test(error)) return "Media missing";
  if (/limit|too long|timed? ?out/i.test(error)) return "Timed out";
  return "Could not be drawn";
}

/**
 * The label strips (label_000.png …) under the cells: one `python -m cutrender labels` run (Pillow,
 * else ffmpeg drawtext), each label on up to `strip.lines` lines, its `short` form (`imageLabel`)
 * when it does not fit one. false when they could not be drawn (no text renderer, a failure, no time
 * left): the board then has no strips and the labels are only in cells[].
 */
async function drawStrips(dir: string, labels: string[], width: number, strip: { height: number; size: number; lines: number }, signal: AbortSignal | undefined, deadline: number): Promise<boolean> {
  const spec = join(dir, "labels.json");
  const items = labels.map((text, i) => {
    const short = imageLabel(text);
    return { text, ...(short !== text ? { short } : {}), out: join(dir, `label_${String(i).padStart(3, "0")}.png`) };
  });
  await writeFile(spec, JSON.stringify({ width, height: strip.height, size: strip.size, lines: strip.lines, bg: LABEL_BG, color: LABEL_COLOR, labels: items }));
  try {
    const res = await runCli<{ text?: boolean }>("labels", [`--spec=${spec}`], { signal, timeoutMs: Math.max(5_000, Math.min(LABELS_TIMEOUT_MS, deadline + 10_000 - Date.now())), tmpDir: dir });
    if (res.text === false) console.warn("[storyboard] no Pillow and no ffmpeg drawtext: label strips are blank");
    return true;
  } catch (err) {
    if (signal?.aborted) throw abortError(signal);
    console.warn(`[storyboard] the label strips could not be drawn: ${err instanceof CliError ? err.message : (err as Error)?.message}`);
    return false;
  }
}

/** cells (cell_000.jpg …), each with its label strip (label_000.png …) below when `strip` > 0 -> one grid image at `target` */
function tile(dir: string, target: string, n: number, columns: number, rows: number, size: { w: number; h: number }, strip: number, format: "jpeg" | "png", quality: number | null, signal?: AbortSignal): Promise<void> {
  const { padding, margin, color } = STORYBOARD_GRID;
  const grid = `tile=${columns}x${rows}:nb_frames=${n}:padding=${padding}:margin=${margin}:color=${color}`;
  const enc = format === "png" ? ["-c:v", "png", "-pix_fmt", "rgb24", "-compression_level", "9"] : ["-c:v", "mjpeg", "-q:v", String(quality ?? 3), "-color_range", "pc"];
  // -reinit_filter 0: a cell of another size (a fallback frame) is scaled, not a reason to restart the graph (and lose the grid)
  const input = (pattern: string) => ["-reinit_filter", "0", "-framerate", "1", "-start_number", "0", "-i", join(dir, pattern)];
  if (!strip) return ffmpeg([...input("cell_%03d.jpg"), "-vf", `scale=${size.w}:${size.h}:flags=bicubic,${grid}`, "-frames:v", "1", ...enc, "-f", "image2", target], { timeoutMs: TILE_TIMEOUT_MS, signal, cwd: dir });
  const graph = `[0:v]scale=${size.w}:${size.h}:flags=bicubic,format=rgb24[f];[1:v]scale=${size.w}:${strip}:flags=bicubic,format=rgb24[l];[f][l]vstack=inputs=2,${grid}`;
  return ffmpeg([...input("cell_%03d.jpg"), ...input("label_%03d.png"), "-filter_complex", graph, "-frames:v", "1", ...enc, "-f", "image2", target], { timeoutMs: TILE_TIMEOUT_MS, signal, cwd: dir });
}
