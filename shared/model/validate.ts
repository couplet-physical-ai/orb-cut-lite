/**
 * The `orb-cut/1` rules — the cloud validator's (422), rule for rule, as orb/cut/doc.py has them
 * (tests/cut-parity.test.ts runs both on the same fixture documents):
 *
 * - `schema == "orb-cut/1"`; fps a number in (0, 1000]; width/height integers 1..16384;
 *   sample_rate (optional) an integer 8000..384000; all frames integers 0..2^31-1.
 * - The lists (tracks, clips, scenes, chapters, markers) may be missing (empty). Ids are non-empty
 *   strings of up to 100 characters, unique within their list; refs valid: `clip.track` exists,
 *   chapter scene ids exist.
 * - Clips on one track never overlap, except the overlap a `transition_in` declares: the incoming
 *   clip may start up to `transition_in.frames` before the previous clip ends, after it starts,
 *   and must end after it. One rule more than the cloud's (the contract's, which the preview and
 *   the timeline rely on): at most two clips are ever active at once on a track.
 * - Scenes are non-overlapping `[start, end)` ranges sorted by start; gaps allowed.
 * - A chapter lists 1..n scene ids that are consecutive in scene order; a scene belongs to at
 *   most one chapter.
 * - `media: null` only for generated clips (a `generator`) on video/overlay tracks.
 * - Bounds: speed 0.25..4, volume 0..16, opacity 0..1; names up to 500 characters (tracks 200),
 *   notes 20000, background 100; `ext` an object.
 * - cut-lite: `transform` (optional) is an object or null; its `x`/`y` (where the layer's centre
 *   sits, a fraction of the frame) numbers 0..1 and `scale` a number 0.05..4, each optional
 *   (defaults 0.5, 0.5, 1); other keys in it are allowed (renderer/cutrender/doc.py: the same rule).
 * - cut-lite: `loudness` (optional) is an object or null; its `lufs` a number -30..-8 (required)
 *   and `true_peak_db` a number -9..0 (optional, default -1); other keys in it are allowed
 *   (renderer/cutrender/doc.py: the same rule).
 * - The cloud caps the doc at 4 MB.
 *
 * Unknown keys are never an error (forward compatible). Studio must never be stricter than the
 * cloud: a doc the cloud accepts (made by `orb cut`, or another client) has to stay editable.
 */
import { LOUDNESS_LUFS_MAX, LOUDNESS_LUFS_MIN, TRUE_PEAK_MAX, TRUE_PEAK_MIN } from "./loudness";
import { TRANSFORM_SCALE_MAX, TRANSFORM_SCALE_MIN } from "./transform";
import { clipDuration, clipEnd, SCHEMA, SPEED_MAX, SPEED_MIN, type Clip, type CutDoc } from "./types";

export const MAX_DOC_BYTES = 4 * 1024 * 1024;
/** the cloud's integer columns (and every client's int32 math) */
export const MAX_FRAME = 2 ** 31 - 1;

export interface ValidationError {
  /** JSON-ish path, e.g. `clips[3].start` or `chapters[0]` */
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationError[];
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const given = (v: unknown) => v !== undefined && v !== null;
/** length in characters (code points), as Python counts it */
const chars = (s: string) => (s.length < 100 ? s.length : [...s].length);
const TRACK_KINDS = new Set(["video", "overlay", "audio"]);
const FITS = new Set(["contain", "cover", "fill"]);
const TRANSITIONS = new Set(["crossfade", "dip_black"]);
const LISTS = ["tracks", "clips", "scenes", "chapters", "markers"] as const;

export function validateDoc(doc: unknown, opts: { checkSize?: boolean } = {}): ValidationResult {
  const errors: ValidationError[] = [];
  const err = (path: string, message: string) => errors.push({ path, message });
  if (!isObj(doc)) return { ok: false, errors: [{ path: "", message: "The doc must be a JSON object." }] };
  const d = doc;

  if (d.schema !== SCHEMA) err("schema", `schema must be "${SCHEMA}" (got ${JSON.stringify(d.schema)}).`);
  if (!isNum(d.fps) || d.fps <= 0 || d.fps > 1000) err("fps", "fps must be a number greater than 0 and at most 1000.");
  for (const k of ["width", "height"] as const) {
    if (!isInt(d[k]) || (d[k] as number) < 1 || (d[k] as number) > 16384) err(k, `${k} must be an integer from 1 to 16384.`);
  }
  if (d.sample_rate !== undefined && (!isInt(d.sample_rate) || d.sample_rate < 8000 || d.sample_rate > 384000))
    err("sample_rate", "sample_rate must be an integer from 8000 to 384000.");
  const text = (o: Record<string, unknown>, key: string, path: string, limit: number, what: string) => {
    const v = o[key];
    if (!given(v)) return;
    if (!isStr(v)) err(`${path}${key}`, `${what}: ${key} must be a string.`);
    else if (v.length > limit && chars(v) > limit) err(`${path}${key}`, `${what}: ${key} is longer than ${limit} characters.`);
  };
  const ext = (o: Record<string, unknown>, path: string, what: string) => {
    if (given(o.ext) && !isObj(o.ext)) err(`${path}ext`, `${what}: ext must be an object.`);
  };
  /** a frame: an integer 0 (or `lo`)..MAX_FRAME; false (and an error) when it is not */
  const frame = (o: Record<string, unknown>, key: string, path: string, what: string, msg: string, { required = true, lo = 0 } = {}) => {
    const v = o[key];
    if (!given(v)) {
      if (required) err(`${path}.${key}`, `${what}: ${key} is required (${msg}).`);
      return false;
    }
    if (!isInt(v)) {
      err(`${path}.${key}`, `${what}: ${key} must be ${msg}.`);
      return false;
    }
    if (v < lo || v > MAX_FRAME) {
      err(`${path}.${key}`, v < 0 && lo === 0 ? `${what} ${key === "start" ? "starts" : "is"} before frame 0 (${key} ${v}).` : `${what}: ${key} must be between ${lo} and ${MAX_FRAME}.`);
      return false;
    }
    return true;
  };
  text(d, "background", "", 100, "The doc");
  ext(d, "", "The doc");
  if (given(d.loudness)) {
    const l = d.loudness;
    if (!isObj(l)) err("loudness", "loudness must be an object ({lufs, true_peak_db}) or null.");
    else {
      if (!isNum(l.lufs) || l.lufs < LOUDNESS_LUFS_MIN || l.lufs > LOUDNESS_LUFS_MAX) err("loudness.lufs", `loudness.lufs must be a number from ${LOUDNESS_LUFS_MIN} to ${LOUDNESS_LUFS_MAX} (LUFS).`);
      if (given(l.true_peak_db) && (!isNum(l.true_peak_db) || l.true_peak_db < TRUE_PEAK_MIN || l.true_peak_db > TRUE_PEAK_MAX))
        err("loudness.true_peak_db", `loudness.true_peak_db must be a number from ${TRUE_PEAK_MIN} to ${TRUE_PEAK_MAX} (dBTP).`);
    }
  }
  const lists = {} as Record<(typeof LISTS)[number], unknown[]>;
  for (const k of LISTS) {
    if (given(d[k]) && !Array.isArray(d[k])) err(k, `${k} must be a list.`);
    lists[k] = Array.isArray(d[k]) ? (d[k] as unknown[]) : [];
  }

  /** an id: a non-empty string of up to 100 characters, unique in its list */
  const ident = (o: Record<string, unknown>, path: string, seen: Map<string, string>): string | null => {
    const id = o.id;
    if (!isStr(id) || !id.trim() || id.length > 100) {
      err(`${path}.id`, "Every entity needs an id (a non-empty string of up to 100 characters).");
      return null;
    }
    const prev = seen.get(id);
    if (prev) {
      err(`${path}.id`, `Duplicate id "${id}" (also ${prev}).`);
      return null;
    }
    seen.set(id, path);
    return id;
  };

  // tracks
  const tracks = new Map<string, string>();
  let seen = new Map<string, string>();
  lists.tracks.forEach((t, i) => {
    const p = `tracks[${i}]`;
    if (!isObj(t)) return err(p, "A track must be an object.");
    const id = ident(t, p, seen);
    const label = `Track "${isStr(t.name) ? t.name : (id ?? i)}"`;
    if (!TRACK_KINDS.has(t.kind as string)) err(`${p}.kind`, `${label} has an unknown kind ${JSON.stringify(t.kind)} (video, overlay or audio).`);
    else if (id !== null) tracks.set(id, t.kind as string);
    text(t, "name", `${p}.`, 200, label);
    for (const k of ["muted", "locked", "hidden"]) if (given(t[k]) && typeof t[k] !== "boolean") err(`${p}.${k}`, `${label}: ${k} must be true or false.`);
    ext(t, `${p}.`, label);
  });

  // clips
  seen = new Map();
  const byTrack = new Map<string, { c: Clip; i: number }[]>();
  lists.clips.forEach((raw, i) => {
    const p = `clips[${i}]`;
    if (!isObj(raw)) return err(p, "A clip must be an object.");
    const c = raw as unknown as Clip & Record<string, unknown>;
    const before = errors.length;
    ident(c, p, seen);
    const label = clipLabel(c);
    const kind = isStr(c.track) ? tracks.get(c.track) : undefined;
    if (kind === undefined) err(`${p}.track`, `${label} is on track ${JSON.stringify(c.track)}, which does not exist.`);
    if (c.media === null || c.media === undefined) {
      if (!isObj(c.generator) || !isStr(c.generator.kind)) err(`${p}.media`, `${label} has no media and no generator.`);
      else if (kind === "audio") err(`${p}.generator`, `${label}: generated clips (title, solid) can't go on an audio track.`);
    } else if (!isStr(c.media) || !c.media.trim() || c.media.length > 100) err(`${p}.media`, `${label}: media must be a media id or null.`);
    if (given(c.generator) && !isObj(c.generator)) err(`${p}.generator`, `${label}: generator must be an object or null.`);
    const okStart = frame(c, "start", p, label, "an integer frame");
    const okIn = frame(c, "in", p, label, "an integer frame");
    const okOut = frame(c, "out", p, label, "an integer frame");
    if (okIn && okOut && c.out <= c.in) err(`${p}.out`, `${label}: out (${c.out}) must be after in (${c.in}).`);
    if (given(c.speed) && (!isNum(c.speed) || c.speed < SPEED_MIN || c.speed > SPEED_MAX)) err(`${p}.speed`, `${label}: speed must be between ${SPEED_MIN} and ${SPEED_MAX}.`);
    if (given(c.volume) && (!isNum(c.volume) || c.volume < 0 || c.volume > 16)) err(`${p}.volume`, `${label}: volume must be between 0 and 16.`);
    if (given(c.opacity) && (!isNum(c.opacity) || c.opacity < 0 || c.opacity > 1)) err(`${p}.opacity`, `${label}: opacity must be between 0 and 1.`);
    if (given(c.fit) && !FITS.has(c.fit as string)) err(`${p}.fit`, `${label}: fit must be contain, cover or fill.`);
    for (const k of ["fade_in", "fade_out"] as const) frame(c, k, p, label, "a whole number of frames, 0 or more", { required: false });
    if (given(c.transform)) {
      const tf = c.transform as unknown;
      if (!isObj(tf)) err(`${p}.transform`, `${label}: transform must be an object ({x, y, scale}) or null.`);
      else {
        for (const k of ["x", "y"] as const)
          if (given(tf[k]) && (!isNum(tf[k]) || tf[k] < 0 || tf[k] > 1)) err(`${p}.transform.${k}`, `${label}: transform.${k} must be a number from 0 to 1 (a fraction of the frame).`);
        if (given(tf.scale) && (!isNum(tf.scale) || tf.scale < TRANSFORM_SCALE_MIN || tf.scale > TRANSFORM_SCALE_MAX))
          err(`${p}.transform.scale`, `${label}: transform.scale must be between ${TRANSFORM_SCALE_MIN} and ${TRANSFORM_SCALE_MAX}.`);
      }
    }
    if (given(c.transition_in)) {
      const tr = c.transition_in as unknown;
      if (!isObj(tr)) err(`${p}.transition_in`, `${label}: transition_in must be an object or null.`);
      else {
        if (!TRANSITIONS.has(tr.kind as string)) err(`${p}.transition_in.kind`, `${label}: transition kind must be crossfade or dip_black.`);
        frame(tr, "frames", `${p}.transition_in`, label, "a positive whole number of frames", { lo: 1 });
      }
    }
    text(c, "name", `${p}.`, 500, label);
    ext(c, `${p}.`, label);
    if (errors.length === before && okStart && isStr(c.track)) {
      const list = byTrack.get(c.track) ?? [];
      list.push({ c, i });
      byTrack.set(c.track, list);
    }
  });

  // overlap rule, per track (well-formed clips only, as the cloud)
  for (const [tid, list] of byTrack) {
    list.sort((a, b) => a.c.start - b.c.start || a.i - b.i);
    // the latest end among clips before `prev`: anything there must be over when `c` starts
    let beforeEnd = -Infinity;
    let beforeClip: Clip | null = null;
    let prev: Clip | null = null;
    for (const { c, i } of list) {
      if (prev) {
        const prevEnd = clipEnd(prev);
        const overlap = prevEnd - c.start;
        if (overlap > 0) {
          const allowed = isInt(c.transition_in?.frames) ? c.transition_in!.frames : 0;
          if (overlap > allowed)
            err(
              `clips[${i}]`,
              allowed
                ? `${clipLabel(c)} overlaps ${clipLabel(prev)} by ${overlap} frames on track ${trackName(lists.tracks, tid)}, more than its ${allowed}-frame transition.`
                : `${clipLabel(c)} overlaps ${clipLabel(prev)} on track ${trackName(lists.tracks, tid)} (by ${overlap} frames) without a transition.`,
            );
          else if (clipEnd(c) <= prevEnd) err(`clips[${i}]`, `${clipLabel(c)} ends inside ${clipLabel(prev)}: a transition's incoming clip must end after the outgoing one.`);
          else if (c.start <= prev.start) err(`clips[${i}]`, `${clipLabel(c)} starts with ${clipLabel(prev)}: a transition's incoming clip must start after the outgoing one.`);
          else if (beforeClip && beforeEnd > c.start) err(`clips[${i}]`, `${clipLabel(c)} overlaps ${clipLabel(beforeClip)} on track ${trackName(lists.tracks, tid)}: at most two clips play at once on a track.`);
        }
      }
      if (prev && clipEnd(prev) > beforeEnd) {
        beforeEnd = clipEnd(prev);
        beforeClip = prev;
      }
      prev = c;
    }
  }

  // scenes
  seen = new Map();
  const sceneIdx = new Map<string, number>();
  const sceneNames: string[] = [];
  let prevScene: { end: number; name: string } | null = null;
  lists.scenes.forEach((s, i) => {
    const p = `scenes[${i}]`;
    if (!isObj(s)) return err(p, "A scene must be an object.");
    const id = ident(s, p, seen);
    const label = `Scene "${(isStr(s.name) && s.name) || id || i}"`;
    if (id !== null) {
      sceneIdx.set(id, sceneIdx.size);
      sceneNames.push((isStr(s.name) && s.name) || id);
    }
    const okStart = frame(s, "start", p, label, "an integer frame");
    const okEnd = frame(s, "end", p, label, "an integer frame");
    if (okStart && okEnd) {
      const start = s.start as number;
      const end = s.end as number;
      if (end <= start) err(`${p}.end`, `${label}: end must be after start.`);
      else if (prevScene && start < prevScene.end) err(`${p}.start`, `${label} overlaps scene "${prevScene.name}" (scenes are sorted by start and don't overlap).`);
      else prevScene = { end, name: (isStr(s.name) && s.name) || id || String(i) };
    }
    text(s, "name", `${p}.`, 500, label);
    text(s, "notes", `${p}.`, 20000, label);
    ext(s, `${p}.`, label);
  });

  // chapters
  seen = new Map();
  const owner = new Map<string, string>();
  lists.chapters.forEach((ch, i) => {
    const p = `chapters[${i}]`;
    if (!isObj(ch)) return err(p, "A chapter must be an object.");
    const id = ident(ch, p, seen);
    const label = `Chapter "${(isStr(ch.name) && ch.name) || id || i}"`;
    const refs = ch.scenes;
    if (!Array.isArray(refs) || refs.length === 0) return err(`${p}.scenes`, `${label} must list at least one scene.`);
    const idx: number[] = [];
    refs.forEach((sid: unknown, j) => {
      const k = isStr(sid) ? sceneIdx.get(sid) : undefined;
      if (k === undefined) return err(`${p}.scenes[${j}]`, `${label} lists scene ${JSON.stringify(sid)}, which does not exist.`);
      const o = owner.get(sid as string);
      if (o) return err(`${p}.scenes[${j}]`, `Scene "${sceneNames[k]}" is in two chapters ("${o}" and "${(isStr(ch.name) && ch.name) || id || i}").`);
      owner.set(sid as string, (isStr(ch.name) && ch.name) || id || String(i));
      idx.push(k);
    });
    if (idx.some((k, j) => k !== idx[0] + j)) err(`${p}.scenes`, `${label}: its scenes must be consecutive in scene order.`);
    text(ch, "name", `${p}.`, 500, label);
    text(ch, "notes", `${p}.`, 20000, label);
    ext(ch, `${p}.`, label);
  });

  // markers
  seen = new Map();
  lists.markers.forEach((m, i) => {
    const p = `markers[${i}]`;
    if (!isObj(m)) return err(p, "A marker must be an object.");
    const id = ident(m, p, seen);
    const label = `Marker "${(isStr(m.name) && m.name) || id || i}"`;
    frame(m, "frame", p, label, "an integer, 0 or more");
    text(m, "name", `${p}.`, 500, label);
    ext(m, `${p}.`, label);
  });

  if (opts.checkSize) {
    const bytes = new TextEncoder().encode(JSON.stringify(doc)).length;
    if (bytes > MAX_DOC_BYTES) err("", `The doc is ${(bytes / 1048576).toFixed(1)} MB; the cloud keeps docs up to 4 MB.`);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Clips shorter than one timeline frame at their speed (e.g. 1 source frame at 4x). The cloud and
 * the CLI accept them (they render nothing), so validateDoc does too; Studio's edits must not make
 * new ones (the controller compares this count before and after an edit).
 */
export function subFrameClips(doc: CutDoc): number {
  let n = 0;
  for (const c of doc.clips) if (isInt(c.in) && isInt(c.out) && c.out > c.in && clipDuration(c) < 1) n++;
  return n;
}

/** one readable line for a toast or a 422-style message */
export function describeErrors(r: ValidationResult, max = 3): string {
  if (r.ok) return "";
  const head = r.errors.slice(0, max).map((e) => e.message);
  const more = r.errors.length - head.length;
  return head.join(" ") + (more > 0 ? ` (+${more} more)` : "");
}

function clipLabel(c: Partial<Clip>): string {
  return c.name ? `Clip "${c.name}"` : `Clip ${c.id ?? "?"}`;
}

function trackName(tracks: unknown[], id: string): string {
  const t = tracks.find((x): x is CutDoc["tracks"][number] => isObj(x) && x.id === id);
  return t?.name ?? id;
}
