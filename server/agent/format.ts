/**
 * Small, shared wording helpers for the agent and MCP: times as people read them, clip labels,
 * and reading the time strings the model writes (the shared grammar: shared/capabilities/time.ts).
 */
import { CapabilityError, type ErrorCode } from "../../shared/capabilities/errors";
import { parseTime, TIME_HELP as SHARED_TIME_HELP, timeLabel } from "../../shared/capabilities/time";
import { durationLabel, timecode } from "../../shared/model/time";
import type { Clip, CutMedia } from "../../shared/model/types";

/** a frame count or a time string; resolved with the doc's fps */
export type TimeInput = number | string;

/**
 * A request the agent can fix: shown to the model (and MCP callers) as is. `code` (a capability
 * error code: bad_time, not_found, ambiguous_ref, not_in_cut), `hint` and `nearest` travel to
 * `OpError`; without a code the batch error is plain `invalid_edit`.
 */
export class OpFail extends Error {
  code?: ErrorCode;
  hint?: string;
  nearest?: string[];
  constructor(message: string, extra: { code?: ErrorCode; hint?: string; nearest?: string[] } = {}) {
    super(message);
    this.name = "OpFail";
    if (extra.code) this.code = extra.code;
    if (extra.hint) this.hint = extra.hint;
    if (extra.nearest?.length) this.nearest = extra.nearest;
  }
}

/** the time grammar in one line (for tool descriptions and the agent's prompt) */
export const TIME_HELP = SHARED_TIME_HELP;

/**
 * Timeline (or source) frames for a number of frames or a time string, read with the shared
 * grammar (`parseTime`: "0:02" is 2 s, "1.5" is refused). `signed` accepts "+…"/"-…" deltas.
 * Throws `OpFail` (code bad_time, the grammar in the hint).
 */
export function toFrames(v: TimeInput, fps: number, what: string, opts: { signed?: boolean } = {}): number {
  try {
    return parseTime(v, fps, { signed: opts.signed, what });
  } catch (err) {
    if (err instanceof CapabilityError) throw new OpFail(err.message, { code: err.body.code, hint: err.body.hint });
    throw err;
  }
}

/** "0:02" on whole seconds, else "0:02;15" (frames after the semicolon) */
export function atLabel(frame: number, fps: number): string {
  return timeLabel(frame, fps);
}

/** "2 s", "0.5 s", "1 min 12 s"; under a tenth of a second, frames ("1 frame", "2 frames"), never "0 s" */
export function durLabel(frames: number, fps: number): string {
  if (frames > 0 && frames / fps < 0.05) return frames === 1 ? "1 frame" : `${frames} frames`;
  return durationLabel(frames, fps);
}

/** the one display format for a frame: "0:02;15" (= atLabel; the time grammar reads it back) */
export function tc(frame: number, fps: number): string {
  return timeLabel(frame, fps);
}

/** SMPTE "00:00:02:15", only where a timecode is explicitly asked for (exports, EDL-like text) */
export function smpte(frame: number, fps: number): string {
  return timecode(frame, fps);
}

/** how a clip is called in summaries: its name, its title text, its media's name, or its id */
export function clipLabel(c: Pick<Clip, "id" | "name" | "media" | "generator">, media?: ReadonlyMap<string, CutMedia> | null): string {
  if (c.name && c.name.trim()) return `“${c.name.trim()}”`;
  const g = c.generator as { kind?: string; text?: unknown; color?: unknown } | null;
  if (g?.kind === "title" && typeof g.text === "string" && g.text.trim()) return `title “${truncate(g.text.trim(), 40)}”`;
  if (g?.kind === "solid") return `solid ${typeof g.color === "string" ? g.color : "color"}`;
  const m = c.media ? media?.get(c.media) : null;
  if (m?.name) return `“${m.name}”`;
  return c.id;
}

/** "“A”", "“A” and “B”", "“A”, “B” and “C”", "5 clips" */
export function listLabel(labels: string[], noun = "clips", max = 3): string {
  if (labels.length === 0) return `no ${noun}`;
  if (labels.length > max) return `${labels.length} ${noun}`;
  if (labels.length === 1) return labels[0];
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/** join past-tense phrases: "a", "a and b", "a, b and c", "a, b, c and 2 more edits" */
export function joinPhrases(parts: string[], max = 4): string {
  const p = parts.filter(Boolean);
  if (!p.length) return "";
  if (p.length === 1) return p[0];
  if (p.length > max) return `${p.slice(0, max - 1).join(", ")} and ${p.length - (max - 1)} more edits`;
  return `${p.slice(0, -1).join(", ")} and ${p[p.length - 1]}`;
}

export function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1)).trimEnd()}…`;
}

/** a sentence that ends exactly once: "Added a title.." -> "Added a title."; adds "." when it has no end (null stays null) */
export function endOnce<T extends string | null>(s: T): T {
  if (s === null) return s;
  const t = s.trim().replace(/\s*\.{2,}$/, ".").replace(/([!?])\.+$/, "$1");
  if (!t) return t as T;
  return (/[.!?…]$/.test(t) ? t : `${t}.`) as T;
}

export function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** "50%" */
export function pct(v: number): string {
  return `${Math.round(v * 100)}%`;
}
