/**
 * The time grammar every capability and edit op accepts (MCP, CLI and the in-app agent:
 * server/agent/format.ts `toFrames` delegates to `parseTime`). Frames are integers at the cut's
 * fps; every string form is resolved with that fps.
 *
 * WHY a new grammar: the server PRINTS times as clock labels ("0:02" = 2 s, "0:02;15" = 2 s 15 f,
 * shared/model/time.ts `shortTime`), but the old parser (`parseTimecode`) read a 2-part "0:02" as
 * SS:FF (2 frames). An agent feeding back what it was shown got the wrong frame. Here a value
 * means what the server prints: 2-part colon = M:SS.
 *
 * TIME (a point or a length):
 *   90                 integer: frames                       (JSON number; negative only when signed)
 *   "90"               digits: frames
 *   "45f" "45 frames"  frames
 *   "3s" "1.5s" "2 sec" seconds, rounded to the nearest frame
 *   "1m" "1m30s" "1m 2.5s" minutes and seconds
 *   "0:02" "12:30"     M:SS (seconds < 60)
 *   "1:02:03"          H:MM:SS
 *   "2;15"             S;FF (frames after ";", FF < fps)
 *   "0:02;15"          M:SS;FF
 *   "00:00:02:15" "1:02:03;10"  timecode H:MM:SS:FF (":" or ";" before FF)
 *   "1.5"              REFUSED (ambiguous): write "1.5s" or frames
 * SIGNED (a delta: move by, trim by, offsets): any TIME with a leading "+" or "-": "-12f", "+0.5s", -12.
 * POSITION (where on the timeline) = TIME, or:
 *   "start" (0)  "end" (the sequence end)  "append" (the end of the target track)
 *   "playhead"   your playhead in the editor (you must have the cut open; else `not_in_cut`)
 *   anchors:     "clip:<ref>" "clip:<ref>:end" "scene:<ref>" "scene:<ref>:end"
 *                "chapter:<ref>" "chapter:<ref>:end" "marker:<ref>"   (refs as in refs.ts)
 *   with an offset: "<anchor or keyword> + <TIME>" / " - <TIME>" (spaces around the sign):
 *                "marker:Beat + 12f", "clip:Intro:end - 0.5s", "end - 2s"
 */
import { z } from "zod";
import { shortTime } from "../model/time";
import { CapabilityError } from "./errors";

export const TIME_HELP = 'frames (an integer, e.g. 90) or a string: "3s", "1.5s", "45f", "1m30s", "0:02" (M:SS), "0:02;15" (M:SS;FF), "00:00:02:15" (timecode)';
export const SIGNED_HELP = `${TIME_HELP}, with "+" or "-" for a direction ("-12f", "+0.5s", -12)`;
export const POSITION_HELP = `${TIME_HELP}; or "start", "end", "append" (end of the target track), "playhead" (yours in the open editor); or an anchor "clip:<ref>[:end]", "scene:<ref>[:end]", "chapter:<ref>[:end]", "marker:<ref>", optionally "+ <time>" / "- <time>" ("marker:Beat + 12f")`;

const timeString = z.string().trim().min(1).max(60);

/** a point or a length: frames or a time string */
export const Time = z.union([z.number().int().min(0), timeString]).describe('A time: frames (90) or "3s", "1.5s", "45f", "0:02", "0:02;15".');
/** a delta that may be negative */
export const SignedTime = z.union([z.number().int(), timeString]).describe('A signed offset: "+12f", "-0.5s", -12 (frames).');
/** a timeline position: a time, a keyword or an anchor */
export const Position = z
  .union([z.number().int().min(0), z.string().trim().min(1).max(260)])
  .describe('Where: a time, "start", "end", "append", "playhead", or "clip:<ref>[:end]", "scene:…", "chapter:…", "marker:…", ± a time ("end - 2s").');

/**
 * The ref and time grammar, ONCE (tools/list keeps per-field text short and points here):
 * cut_edit's description carries it (server/mcp.ts adds it when the registry text lacks it), and
 * the docs and `ocl guide` quote it.
 */
export const REFS_AND_TIMES = [
  "Refs and times (every tool):",
  '- time: frames (90) or "3s", "1.5s", "45f", "1m30s", "0:02" (M:SS), "0:02;15" (M:SS;FF), "00:00:02:15"; a bare "1.5" is refused. ±time: "+12f", "-0.5s".',
  '- position: a time, "start", "end", "append" (end of the target track), "playhead" (yours, in the open editor), or "clip:<ref>[:end]", "scene:<ref>[:end]", "chapter:<ref>[:end]", "marker:<ref>", each ± a time ("marker:Beat + 12f").',
  '- clip: id ("c_…"), exact name, title text, or its media\'s name when one clip uses it; "V1@2s" (the clip on V1 at 2 s), "V1#3" (V1\'s 3rd clip), "@selection" (selected in your open editor).',
  '- track: id, name ("V1", "Titles", "A1") or "#n". scene / chapter / marker: id, exact name, "#n" (n-th in time order) or "@<time>"; scenes and chapters also "@selection".',
  "- cut: id, id prefix (8+), editor URL or exact (unique) name. media: id, id prefix (8+) or file name, with or without its extension.",
  '- Output times are M:SS;FF ("0:19;07" = 19 s 7 f; "0:02" on whole seconds; H:MM:SS;FF past an hour) and read back exactly.',
].join("\n");

export type TimeInput = z.infer<typeof Time>;
export type PositionInput = z.infer<typeof Position>;

// ---------------------------------------------------------------- the parser

const UNIT_FRAMES = /^(?:f|fr|frm|frames?)$/;
const UNIT_SECONDS = /^(?:s|sec|secs|seconds?)$/;
const UNIT_MINUTES = /^(?:m|min|mins|minutes?)$/;
const UNIT_HOURS = /^(?:h|hr|hrs|hours?)$/;
const UNIT_MS = /^(?:ms|msec|millis|milliseconds?)$/;

function badTime(what: string, input: unknown, why: string, signed: boolean): CapabilityError {
  const shown = typeof input === "string" ? `“${input}”` : String(input);
  return new CapabilityError("bad_time", `${what}: ${shown} ${why}`, { hint: `Times are ${signed ? SIGNED_HELP : TIME_HELP}.`, details: { field: what, input } });
}

/** the nominal frames per second of timecode and clock labels (29.97 counts 30 per second) */
function nominal(fps: number): number {
  return Math.max(1, Math.round(fps));
}

/**
 * Frames for a time (a JSON number of frames, or one of the strings in the grammar above) at
 * `fps`. Unit forms ("1.5s", "1m") are real time rounded to the nearest frame; clock forms
 * ("0:02", "0:02;15", timecode) count nominal frames, exactly as `timeLabel` prints them.
 * `signed` accepts a leading "+" / "-" (offsets); otherwise a time is never negative.
 * Throws `CapabilityError("bad_time")` with the grammar in the hint.
 */
export function parseTime(input: number | string, fps: number, opts: { signed?: boolean; what?: string } = {}): number {
  const what = opts.what ?? "time";
  const signed = !!opts.signed;
  if (typeof input === "number") {
    if (!Number.isFinite(input)) throw badTime(what, input, "is not a number of frames.", signed);
    if (!Number.isInteger(input)) throw badTime(what, input, `is not a whole number of frames; write seconds as a string like "${input}s".`, signed);
    if (input < 0 && !signed) throw badTime(what, input, "can't be negative.", signed);
    if (!Number.isSafeInteger(input)) throw badTime(what, input, "is too large.", signed);
    return input;
  }
  if (typeof input !== "string") throw badTime(what, input, "is not a time.", signed);
  let s = input.trim().toLowerCase();
  if (!s) throw badTime(what, input, "is empty.", signed);
  let sign = 1;
  if (/^[+-]/.test(s)) {
    if (!signed) throw badTime(what, input, s[0] === "-" ? "can't be negative." : 'takes no "+" here (only offsets such as `by` are signed).', signed);
    if (s[0] === "-") sign = -1;
    s = s.slice(1).trim();
  }
  const frames = parseUnsigned(s, fps);
  if (typeof frames === "string") throw badTime(what, input, frames, signed);
  if (!Number.isSafeInteger(frames)) throw badTime(what, input, "is too large.", signed);
  return frames === 0 ? 0 : sign * frames;
}

/** frames, or why the string is not a time */
function parseUnsigned(s: string, fps: number): number | string {
  const r = nominal(fps);
  // digits: frames
  if (/^\d+$/.test(s)) return Number(s);
  // "1.5": seconds or SS.FF? refuse
  if (/^\d*\.\d+$/.test(s) || /^\d+\.$/.test(s)) return `is ambiguous: write "${s}s" for seconds, or a whole number of frames.`;
  // clock forms: M:SS, H:MM:SS, S;FF, M:SS;FF, H:MM:SS;FF, H:MM:SS:FF
  if (/^[\d:;]+$/.test(s)) return parseClock(s, r);
  // unit forms: "45f", "3s", "1m30s", "1h 2m", "500ms", "2s 15f"
  const parts: RegExpExecArray[] = [];
  const unitRe = /(\d+(?:\.\d+)?|\.\d+)\s*([a-z]+)\s*/y;
  while (unitRe.lastIndex < s.length) {
    const p = unitRe.exec(s);
    if (!p) return "is not a time.";
    parts.push(p);
  }
  if (!parts.length) return "is not a time.";
  let seconds = 0;
  let frames = 0;
  const order = ["h", "m", "s", "ms", "f"];
  let last = -1;
  for (const p of parts) {
    const v = Number(p[1]);
    const unit = p[2];
    let k: string;
    if (UNIT_FRAMES.test(unit)) k = "f";
    else if (UNIT_MS.test(unit)) k = "ms";
    else if (UNIT_SECONDS.test(unit)) k = "s";
    else if (UNIT_MINUTES.test(unit)) k = "m";
    else if (UNIT_HOURS.test(unit)) k = "h";
    else return `has an unknown unit “${unit}”.`;
    const i = order.indexOf(k);
    if (i <= last) return "repeats a unit or has them out of order (write hours, minutes, seconds, frames).";
    last = i;
    if (k === "f") {
      if (!Number.isInteger(v)) return "has a fraction of a frame.";
      frames += v;
    } else seconds += v * (k === "h" ? 3600 : k === "m" ? 60 : k === "ms" ? 0.001 : 1);
  }
  return Math.round(seconds * fps + 1e-9) + frames;
}

function parseClock(s: string, r: number): number | string {
  const frameDigits = (ff: string) => {
    const n = Number(ff);
    return n < r ? n : null;
  };
  const ffErr = `has frames past the second (at this frame rate frames go 0-${r - 1}).`;
  let m = /^(\d+);(\d+)$/.exec(s);
  if (m) {
    const ff = frameDigits(m[2]);
    return ff === null ? ffErr : Number(m[1]) * r + ff;
  }
  m = /^(\d+):(\d{1,2})(?:;(\d+))?$/.exec(s);
  if (m) {
    const [mi, se] = [Number(m[1]), Number(m[2])];
    if (se >= 60) return "has 60 seconds or more (M:SS needs seconds below 60).";
    const ff = m[3] !== undefined ? frameDigits(m[3]) : 0;
    if (ff === null) return ffErr;
    return (mi * 60 + se) * r + ff;
  }
  m = /^(\d+):(\d{1,2}):(\d{1,2})(?:[:;](\d+))?$/.exec(s);
  if (m) {
    const [h, mi, se] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (mi >= 60 || se >= 60) return "has 60 minutes or seconds or more (H:MM:SS needs both below 60).";
    const ff = m[4] !== undefined ? frameDigits(m[4]) : 0;
    if (ff === null) return ffErr;
    return ((h * 60 + mi) * 60 + se) * r + ff;
  }
  return "is not a time (clock times are M:SS, H:MM:SS, S;FF, M:SS;FF or timecode H:MM:SS:FF).";
}

/**
 * The label every output uses for a frame: "0:02" on whole seconds, else "0:02;15" ("1:02:03"
 * past an hour). `parseTime` reads it back exactly. Negative frames (offsets) get a "-".
 */
export function timeLabel(frame: number, fps: number): string {
  const f = Math.round(frame);
  if (f < 0) return `-${timeLabel(-f, fps)}`;
  return shortTime(f, fps, f % nominal(fps) !== 0);
}

export const POSITION_KEYWORDS = ["start", "end", "append", "playhead"] as const;
export const ANCHOR_KINDS = ["clip", "scene", "chapter", "marker"] as const;

/**
 * Test vectors for `parseTime(input, fps, {signed})`: the expected frames, or null for a
 * `bad_time` refusal. tests/capabilities/time.test.ts iterates over these.
 */
export const TIME_EXAMPLES: readonly { input: number | string; fps: number; signed?: boolean; frames: number | null; why?: string }[] = [
  { input: 90, fps: 30, frames: 90 },
  { input: "90", fps: 30, frames: 90 },
  { input: "45f", fps: 30, frames: 45 },
  { input: "45 frames", fps: 30, frames: 45 },
  { input: "3s", fps: 30, frames: 90 },
  { input: "1.5s", fps: 30, frames: 45 },
  { input: "1.5s", fps: 24, frames: 36 },
  { input: "2 sec", fps: 25, frames: 50 },
  { input: "1m30s", fps: 30, frames: 2700 },
  { input: "1m", fps: 24, frames: 1440 },
  { input: "0:02", fps: 30, frames: 60, why: "M:SS, as the server prints it" },
  { input: "1:30", fps: 30, frames: 2700 },
  { input: "1:02:03", fps: 30, frames: 111690, why: "H:MM:SS" },
  { input: "2;15", fps: 30, frames: 75, why: "S;FF" },
  { input: "0:02;15", fps: 30, frames: 75, why: "M:SS;FF, as the server prints frames" },
  { input: "00:00:02:15", fps: 30, frames: 75, why: "timecode" },
  { input: "1:02:03;10", fps: 30, frames: 111700 },
  { input: " 3S ", fps: 30, frames: 90, why: "case and spaces" },
  { input: "1.5", fps: 30, frames: null, why: "ambiguous: seconds or SS.FF" },
  { input: "0:75", fps: 30, frames: null, why: "seconds must be < 60" },
  { input: "00:00:01:30", fps: 30, frames: null, why: "frames must be < fps" },
  { input: 1.5, fps: 30, frames: null, why: "a JSON number is frames and must be whole" },
  { input: -12, fps: 30, frames: null, why: "negative only where a signed offset is asked for" },
  { input: "-12f", fps: 30, signed: true, frames: -12 },
  { input: "+0.5s", fps: 30, signed: true, frames: 15 },
  { input: -12, fps: 30, signed: true, frames: -12 },
  { input: "-0:01", fps: 30, signed: true, frames: -30 },
  { input: "soon", fps: 30, frames: null },
];
