/**
 * One frame of a media file as a JPEG with ffmpeg (filmstrip thumbs, `mediaFrameJpeg`): accurate
 * input seek to the frame, scaled to a height or a width (even), full-range JFIF like the
 * renderer's frames so browsers show the colours the MP4 has.
 */
import { stat } from "node:fs/promises";
import { killGroup, spawnChild } from "./child";
import { ffmpegBin } from "./util";

export interface GrabOptions {
  /** where in the source (s); ignored for stills */
  seconds: number;
  still?: boolean;
  height?: number;
  width?: number;
  /** ffmpeg JPEG q (2 best .. 31); default 5 */
  quality?: number;
  timeoutMs?: number;
}

function run(args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnChild(ffmpegBin(), args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", (d: Buffer) => (stderr = (stderr + d.toString("utf8")).slice(-4096)));
    const timer = setTimeout(() => killGroup(child.pid), timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg could not start: ${err.message}`));
    });
    child.on("close", (code, sig) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(sig === "SIGKILL" ? "ffmpeg took too long" : `ffmpeg failed: ${stderr.trim().split("\n").slice(-1)[0] || `exit ${code}`}`));
    });
  });
}

/** write one frame of `src` to `out` (JPEG) */
export async function grabFrame(src: string, out: string, o: GrabOptions): Promise<void> {
  const scale = o.width ? `scale=${Math.max(2, Math.round(o.width / 2) * 2)}:-2` : `scale=-2:${Math.max(2, Math.round((o.height ?? 90) / 2) * 2)}`;
  const vf = `${scale}:flags=bicubic:out_range=pc,format=yuvj420p`;
  const tail = ["-frames:v", "1", "-vf", vf, "-q:v", String(o.quality ?? 5), "-color_range", "pc", "-f", "image2", "-c:v", "mjpeg", out];
  const timeout = o.timeoutMs ?? 20_000;
  const seek = o.still || !(o.seconds > 0) ? [] : ["-ss", o.seconds.toFixed(4)];
  await run(["-v", "error", "-nostdin", "-y", ...seek, "-i", src, ...tail], timeout);
  let size = 0;
  try {
    size = (await stat(out)).size;
  } catch {
    /* no file */
  }
  // a seek at (or past) the very end gives no frame: take the last one there is
  if (!size && seek.length) await run(["-v", "error", "-nostdin", "-y", "-sseof", "-0.5", "-i", src, "-update", "1", ...tail], timeout);
}
