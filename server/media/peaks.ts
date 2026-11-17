/**
 * Waveform peaks: ffmpeg decodes the first audio stream to 32-bit float samples (24 kHz; mono stays
 * mono, anything wider is mixed to stereo, so a mono track keeps its level) on a pipe; this folds
 * them into (low, high) pairs, PEAKS_PER_SECOND a second, min/max over the channels, written as
 * float32 little-endian (the bay's `BackendPeaks` file). Streams: memory is the output only
 * (~1 KB per second of audio).
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { PEAKS_PER_SECOND } from "../../shared/protocol/media";
import { ffmpegBin, ffprobeBin } from "./util";

const RATE = 24_000;

/** channels of the first audio stream (2 when unknown) */
async function channelsOf(src: string): Promise<number> {
  try {
    const r = await promisify(execFile)(ffprobeBin(), ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "csv=p=0", src], { encoding: "utf8", timeout: 30_000 });
    const n = Number.parseInt(r.stdout.trim(), 10);
    return Number.isFinite(n) && n > 0 ? n : 2;
  } catch {
    return 2;
  }
}

export interface PeaksResult {
  buckets: number;
  per_second: number;
  duration: number;
}

/** compute peaks of `src` into `out` (float32 LE pairs); rejects when ffmpeg fails */
export async function computePeaks(src: string, out: string, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<PeaksResult> {
  const CHANNELS = (await channelsOf(src)) >= 2 ? 2 : 1;
  return new Promise((resolve, reject) => {
    const args = ["-v", "error", "-nostdin", "-i", src, "-map", "0:a:0", "-vn", "-ac", String(CHANNELS), "-ar", String(RATE), "-f", "f32le", "-acodec", "pcm_f32le", "pipe:1"];
    const child = spawn(ffmpegBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
    const perBucket = RATE / PEAKS_PER_SECOND; // frames (sample pairs) per bucket
    const chunks: Float32Array[] = [];
    let cur = new Float32Array(4096 * 2);
    let n = 0; // pairs in cur
    let lo = 0;
    let hi = 0;
    let inBucket = 0;
    let frames = 0;
    let carry = Buffer.alloc(0);
    let stderr = "";
    const frameBytes = 4 * CHANNELS;

    const push = () => {
      if (n * 2 >= cur.length) {
        chunks.push(cur);
        cur = new Float32Array(cur.length);
        n = 0;
      }
      cur[n * 2] = Math.max(-1, lo);
      cur[n * 2 + 1] = Math.min(1, hi);
      n++;
      lo = 0;
      hi = 0;
      inBucket = 0;
    };

    child.stdout.on("data", (d: Buffer) => {
      const buf = carry.length ? Buffer.concat([carry, d]) : d;
      const whole = buf.length - (buf.length % frameBytes);
      // a float view of the samples (little-endian hosts); copied when the chunk is not 4-aligned
      const f = buf.byteOffset % 4 === 0 ? new Float32Array(buf.buffer, buf.byteOffset, whole / 4) : new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + whole));
      for (let i = 0; i < f.length; i += CHANNELS) {
        for (let ch = 0; ch < CHANNELS; ch++) {
          const v = f[i + ch];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        frames++;
        if (++inBucket >= perBucket) push();
      }
      carry = whole < buf.length ? Buffer.from(buf.subarray(whole)) : Buffer.alloc(0);
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-4096);
    });

    const onAbort = () => child.kill("SIGKILL");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = opts.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs) : null;

    child.on("error", (err) => reject(new Error(`ffmpeg could not start: ${err.message}`)));
    child.on("close", async (code) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (opts.signal?.aborted) return reject(new Error("cancelled"));
      if (code !== 0) return reject(new Error(`ffmpeg could not read the audio: ${stderr.trim().split("\n").slice(-1)[0] || `exit ${code}`}`));
      if (inBucket > 0) push();
      const total = chunks.length * (cur.length / 2) + n;
      const outArr = new Float32Array(total * 2);
      let at = 0;
      for (const c of chunks) {
        outArr.set(c, at);
        at += c.length;
      }
      outArr.set(cur.subarray(0, n * 2), at);
      try {
        // float32 little-endian on every platform we run on (x86-64, arm64)
        await writeFile(out, Buffer.from(outArr.buffer, outArr.byteOffset, outArr.byteLength));
        resolve({ buckets: total, per_second: PEAKS_PER_SECOND, duration: frames / RATE });
      } catch (err) {
        reject(err as Error);
      }
    });
  });
}
