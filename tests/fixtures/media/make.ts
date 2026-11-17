/**
 * Media fixtures for the media/render tests, generated at test time with ffmpeg's lavfi sources
 * (nothing binary is checked in), plus small readers (ffprobe frame counts, JPEG size, average
 * colour). `findTools()` answers null when there is no python >= 3.11 or no ffmpeg, so the tests
 * that need them skip cleanly.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

export interface Tools {
  python: string;
  ffmpeg: string;
  ffprobe: string;
}

function pythonOk(bin: string): boolean {
  const r = spawnSync(bin, ["-c", "import sys; print(sys.version_info[:2] >= (3, 11))"], { encoding: "utf8", timeout: 10_000 });
  return r.status === 0 && r.stdout.trim() === "True";
}

function onPath(name: string): string | null {
  for (const d of (process.env.PATH ?? "").split(delimiter)) if (d && existsSync(join(d, name))) return join(d, name);
  return null;
}

let tools: Tools | null | undefined;

/** python >= 3.11 (OCL_PYTHON, PYTHON, python3.1x, python3) and ffmpeg + ffprobe, or null */
export function findTools(): Tools | null {
  if (tools !== undefined) return tools;
  const pys = [process.env.OCL_PYTHON, process.env.PYTHON, "python3.14", "python3.13", "python3.12", "python3.11", "/opt/homebrew/bin/python3.14", "/opt/homebrew/bin/python3.13", "/opt/homebrew/bin/python3.12", "/usr/bin/python3.11", "python3"].filter(
    (p): p is string => !!p,
  );
  const python = pys.find((p) => (p.includes("/") ? existsSync(p) : !!onPath(p)) && pythonOk(p)) ?? null;
  const ffmpeg = process.env.ORB_FFMPEG || onPath("ffmpeg") || ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find((p) => existsSync(p)) || null;
  const ffprobe = ffmpeg ? join(dirname(ffmpeg), "ffprobe") : null;
  const ok = !!ffmpeg && !!ffprobe && existsSync(ffprobe) && spawnSync(ffmpeg, ["-hide_banner", "-version"], { timeout: 10_000 }).status === 0;
  tools = python && ok ? { python, ffmpeg: ffmpeg!, ffprobe: ffprobe! } : null;
  return tools;
}

function ff(t: Tools, args: string[]): void {
  const r = spawnSync(t.ffmpeg, ["-v", "error", "-y", ...args], { encoding: "utf8", timeout: 120_000 });
  if (r.status !== 0) throw new Error(`ffmpeg ${args.join(" ")} failed: ${r.stderr}`);
}

export interface VideoOpts {
  /** lavfi video source (default testsrc2) */
  source?: string;
  width?: number;
  height?: number;
  fps?: number;
  seconds?: number;
  /** add a sine tone */
  audio?: boolean;
}

/** an H.264 MP4 from a lavfi source (+ an optional 440 Hz tone) */
export function makeVideo(t: Tools, out: string, o: VideoOpts = {}): string {
  const w = o.width ?? 320;
  const h = o.height ?? 180;
  const fps = o.fps ?? 30;
  const secs = o.seconds ?? 2;
  const src = o.source ?? "testsrc2";
  const v = src.startsWith("color=") ? `${src}:size=${w}x${h}:rate=${fps}:duration=${secs}` : `${src}=size=${w}x${h}:rate=${fps}:duration=${secs}`;
  const audio = o.audio === false ? [] : ["-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${secs}`];
  ff(t, ["-f", "lavfi", "-i", v, ...audio, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", ...(audio.length ? ["-c:a", "aac", "-b:a", "96k", "-shortest"] : []), out]);
  return out;
}

/** a WAV tone (volume 0.5) */
export function makeAudio(t: Tools, out: string, seconds = 2): string {
  ff(t, ["-f", "lavfi", "-i", `sine=frequency=330:sample_rate=48000:duration=${seconds}`, "-af", "volume=0.5", "-c:a", "pcm_s16le", out]);
  return out;
}

/** a PNG of one colour */
export function makeImage(t: Tools, out: string, color = "blue", w = 64, h = 48): string {
  ff(t, ["-f", "lavfi", "-i", `color=c=${color}:size=${w}x${h}`, "-frames:v", "1", out]);
  return out;
}

/** frames in a video (decoded count) */
export function countFrames(t: Tools, path: string): number {
  const r = spawnSync(t.ffprobe, ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", path], { encoding: "utf8" });
  return Number(r.stdout.trim());
}

/** frame numbers of the keyframes of a video. JSON, not CSV: ffprobe 5.1 prints a frame's side data
 * (x264's SEI on frame 0) as an extra blank CSV line, which shifted every later index by one. */
export function keyframes(t: Tools, path: string): number[] {
  const r = spawnSync(t.ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=key_frame", "-of", "json", path], { encoding: "utf8" });
  const frames = (JSON.parse(r.stdout || "{}") as { frames?: { key_frame?: number }[] }).frames ?? [];
  return frames.map((f, i) => (f.key_frame === 1 ? i : -1)).filter((i) => i >= 0);
}

/** width/height of a JPEG (its first SOF marker) */
export function jpegSize(buf: Buffer): { width: number; height: number } {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error("not a JPEG");
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) throw new Error("bad JPEG marker");
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  throw new Error("no SOF in JPEG");
}

/** the average RGB of an image (ffmpeg scales it to 1x1) */
export function averageColor(t: Tools, image: Buffer, tmpDir: string): [number, number, number] {
  const p = join(tmpDir, `avg-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
  writeFileSync(p, image);
  const r = spawnSync(t.ffmpeg, ["-v", "error", "-i", p, "-vf", "scale=1:1:flags=area,format=rgb24", "-f", "rawvideo", "pipe:1"], { timeout: 30_000 });
  if (r.status !== 0) throw new Error(`ffmpeg could not read the image: ${r.stderr}`);
  const b = r.stdout as Buffer;
  return [b[0], b[1], b[2]];
}

export const readBytes = (p: string): Buffer => readFileSync(p);
