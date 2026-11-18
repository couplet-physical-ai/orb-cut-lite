/**
 * The time grammar every capability and edit op accepts (MCP, CLI, and the in-app agent once
 * worker A switches server/agent/format.ts `toFrames` to it). Frames are integers at the cut's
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

export const TIME_HELP = 'frames (an integer, e.g. 90) or a string: "3s", "1.5s", "45f", "1m30s", "0:02" (M:SS), "0:02;15" (M:SS;FF), "00:00:02:15" (timecode)';
export const SIGNED_HELP = `${TIME_HELP}, with "+" or "-" for a direction ("-12f", "+0.5s", -12)`;
export const POSITION_HELP = `${TIME_HELP}; or "start", "end", "append" (end of the target track), "playhead" (yours in the open editor); or an anchor "clip:<ref>[:end]", "scene:<ref>[:end]", "chapter:<ref>[:end]", "marker:<ref>", optionally "+ <time>" / "- <time>" ("marker:Beat + 12f")`;

const timeString = z.string().trim().min(1).max(60);

/** a point or a length: frames or a time string */
export const Time = z.union([z.number().int().min(0), timeString]).describe(`A time: ${TIME_HELP}.`);
/** a delta that may be negative */
export const SignedTime = z.union([z.number().int(), timeString]).describe(`A signed offset: ${SIGNED_HELP}.`);
/** a timeline position: a time, a keyword or an anchor */
export const Position = z.union([z.number().int().min(0), z.string().trim().min(1).max(260)]).describe(`Where on the timeline: ${POSITION_HELP}.`);

export type TimeInput = z.infer<typeof Time>;
export type PositionInput = z.infer<typeof Position>;

export const POSITION_KEYWORDS = ["start", "end", "append", "playhead"] as const;
export const ANCHOR_KINDS = ["clip", "scene", "chapter", "marker"] as const;

/**
 * Test vectors for the parser worker A writes (`parseTime(input, fps, {signed})` in
 * shared/capabilities/time.ts): [input, fps, expected frames | "error:<code>"]. Errors are
 * `bad_time` unless noted. tests/capabilities/time.test.ts (A) iterates over these.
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
