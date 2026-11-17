/**
 * Small, shared wording helpers for the agent and MCP: times as people read them, clip labels,
 * and parsing the time strings the model writes ("2s", "75f", "00:00:02:15").
 */
import { durationLabel, parseTimecode, shortTime, timecode } from "../../shared/model/time";
import type { Clip, CutMedia } from "../../shared/model/types";

/** a frame count or a time string; resolved with the doc's fps */
export type TimeInput = number | string;

/** a request the agent can fix: shown to the model (and MCP callers) as is */
export class OpFail extends Error {}

export const TIME_HELP = 'frames (an integer) or a string: "2s" / "2.5s" seconds, "48f" frames, or timecode "00:00:02:00" (HH:MM:SS:FF)';

/**
 * Timeline (or source) frames for a number of frames or a time string. Non-integer numbers are
 * refused (seconds are written as strings: "2.5s"). `signed` accepts "+…"/"-…" deltas.
 */
export function toFrames(v: TimeInput, fps: number, what: string, opts: { signed?: boolean } = {}): number {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || !Number.isInteger(v)) throw new OpFail(`${what}: ${v} is not a whole number of frames; write seconds as a string like "${v}s".`);
    if (v < 0 && !opts.signed) throw new OpFail(`${what} can't be negative (${v}).`);
    return v;
  }
  let s = String(v).trim().toLowerCase();
  let sign = 1;
  if (opts.signed && /^[+-]/.test(s)) {
    if (s[0] === "-") sign = -1;
    s = s.slice(1).trim();
  }
  s = s
    .replace(/\s*(?:secs?|seconds?)$/, "s")
    .replace(/\s*(?:frames?|fr)$/, "f")
    .replace(/^(\d+(?:\.\d+)?)\s+s$/, "$1s");
  // "2.5" would read as timecode SS.FF (2 s 5 frames): ambiguous for a model, so refuse it
  if (/^\d+\.\d+$/.test(s)) throw new OpFail(`${what}: "${v}" is ambiguous; write "${s}s" for seconds or a whole number of frames.`);
  const f = parseTimecode(s, fps);
  if (f === null || !Number.isFinite(f)) throw new OpFail(`${what}: can't read "${v}" as a time; use ${TIME_HELP}.`);
  return sign * f;
}

/** "0:02" on whole seconds, else "0:02;15" (frames after the semicolon) */
export function atLabel(frame: number, fps: number): string {
  const r = Math.max(1, Math.round(fps));
  return shortTime(frame, fps, frame % r !== 0);
}

/** "2 s", "0.5 s", "1 min 12 s"; under a tenth of a second, frames ("1 frame", "2 frames"), never "0 s" */
export function durLabel(frames: number, fps: number): string {
  if (frames > 0 && frames / fps < 0.05) return frames === 1 ? "1 frame" : `${frames} frames`;
  return durationLabel(frames, fps);
}

/** "00:00:02:15" */
export function tc(frame: number, fps: number): string {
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

export function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** "50%" */
export function pct(v: number): string {
  return `${Math.round(v * 100)}%`;
}
