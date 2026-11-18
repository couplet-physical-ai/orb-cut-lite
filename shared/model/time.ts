/**
 * Frames <-> timecode. Timeline positions are integer frames at `doc.fps`; timecode is
 * non-drop-frame `HH:MM:SS:FF` (the sequence fps is an integer: 24, 25, 30, 50, 60…).
 */

export function framesToSeconds(frames: number, fps: number): number {
  return frames / fps;
}

/** nearest frame for a time in seconds */
export function secondsToFrames(seconds: number, fps: number): number {
  return Math.round(seconds * fps);
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}

/** `01:02:03:04` (HH:MM:SS:FF); negative frames get a leading `-` */
export function timecode(frames: number, fps: number): string {
  const f = Math.round(frames);
  const sign = f < 0 ? "-" : "";
  const a = Math.abs(f);
  const r = Math.max(1, Math.round(fps));
  const ff = a % r;
  const totalS = Math.floor(a / r);
  const s = totalS % 60;
  const m = Math.floor(totalS / 60) % 60;
  const h = Math.floor(totalS / 3600);
  return `${sign}${pad(h)}:${pad(m)}:${pad(s)}:${pad(ff, String(r - 1).length)}`;
}

/** short ruler/duration label: `1:02:03`, `2:03`, `0:03`; frames appended with `;FF` when `withFrames` */
export function shortTime(frames: number, fps: number, withFrames = false): string {
  const f = Math.max(0, Math.round(frames));
  const r = Math.max(1, Math.round(fps));
  const totalS = Math.floor(f / r);
  const s = totalS % 60;
  const m = Math.floor(totalS / 60) % 60;
  const h = Math.floor(totalS / 3600);
  const base = h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  return withFrames ? `${base};${pad(f % r, String(r - 1).length)}` : base;
}

/** seconds with at most one decimal: "26.5", "7" (a whole number prints without ".0") */
function secs1(sec: number): string {
  return (Math.round(sec * 10) / 10).toFixed(1).replace(/\.0$/, "");
}

/**
 * human duration, the ONE duration format of every output: seconds with one decimal under a
 * minute (`4.5 s`, `26.5 s`, `7 s` when exact), `1 min 12 s` / `1 min 26.5 s` under an hour,
 * `1 h 02 min` past it. Never rounds 26.5 s to "27 s".
 */
export function durationLabel(frames: number, fps: number): string {
  const sec = Math.round((frames / fps) * 10) / 10;
  if (sec < 60) return `${secs1(sec)} s`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = Math.round((sec - m * 60) * 10) / 10;
    return s ? `${m} min ${secs1(s)} s` : `${m} min`;
  }
  const totalS = Math.round(sec);
  const h = Math.floor(totalS / 3600);
  const m = Math.floor(totalS / 60) % 60;
  return `${h} h ${pad(m)} min`;
}

/**
 * Parse what people type in a timecode field. Accepts `HH:MM:SS:FF`, `MM:SS:FF`, `SS:FF`
 * (`;` or `.` as the frame separator too), `+12`/`-12` (relative frames, needs `relativeTo`),
 * `90f` (frames), `4.5s` (seconds) and a bare number (frames). Returns null when it can't.
 */
export function parseTimecode(input: string, fps: number, relativeTo?: number): number | null {
  const s = input.trim().toLowerCase();
  if (!s) return null;
  const r = Math.max(1, Math.round(fps));
  const rel = /^([+-])\s*(.+)$/.exec(s);
  if (rel && relativeTo !== undefined) {
    const v = parseTimecode(rel[2], fps);
    if (v === null) return null;
    return rel[1] === "+" ? relativeTo + v : relativeTo - v;
  }
  let m = /^(\d+(?:\.\d+)?)\s*s$/.exec(s);
  if (m) return Math.round(Number(m[1]) * fps);
  m = /^(\d+)\s*f$/.exec(s);
  if (m) return Number(m[1]);
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(/[:;.]/);
  if (parts.length < 2 || parts.length > 4 || parts.some((p) => !/^\d+$/.test(p))) return null;
  const nums = parts.map(Number);
  while (nums.length < 4) nums.unshift(0);
  const [h, mi, se, ff] = nums;
  if (ff >= r && parts.length > 1) return null;
  return ((h * 60 + mi) * 60 + se) * r + ff;
}

/**
 * A "nice" ruler step for a zoom level: the smallest step (in frames) from a ladder of
 * frame/second/minute steps whose spacing is at least `minPx` pixels.
 */
export function rulerStep(pxPerFrame: number, fps: number, minPx = 80): { major: number; minor: number } {
  const r = Math.max(1, Math.round(fps));
  const ladder = [1, 2, 5, 10, r / 2, r, 2 * r, 5 * r, 10 * r, 15 * r, 30 * r, 60 * r, 120 * r, 300 * r, 600 * r, 900 * r, 1800 * r, 3600 * r].filter(
    (v, i, a) => Number.isInteger(v) && v > 0 && a.indexOf(v) === i,
  );
  ladder.sort((a, b) => a - b);
  const major = ladder.find((st) => st * pxPerFrame >= minPx) ?? ladder[ladder.length - 1];
  const idx = ladder.indexOf(major);
  let minor = major;
  for (let i = idx - 1; i >= 0; i--) {
    const c = ladder[i];
    if (major % c === 0 && c * pxPerFrame >= 8 && major / c <= 10) {
      minor = c;
      break;
    }
  }
  return { major, minor };
}
