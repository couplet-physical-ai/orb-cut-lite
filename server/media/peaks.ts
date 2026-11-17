/**
 * Waveform peaks: ffmpeg decodes the first audio stream to 32-bit float samples (24 kHz; mono stays
 * mono, anything wider is mixed to stereo, so a mono track keeps its level) on a pipe; this folds
 * them into (low, high) pairs, PEAKS_PER_SECOND a second, min/max over the channels, written as
 * float32 little-endian (the bay's `BackendPeaks` file). Streams both ways: buckets go to the file
 * as they are made (a 64 KB buffer, with backpressure), so memory stays flat whatever the length.
 * Audio longer than MEDIA_PEAKS_MAX_SECONDS (default 6 h) is refused: ffmpeg is killed and the
 * partial file removed.
 */
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";
import { PEAKS_PER_SECOND } from "../../shared/protocol/media";
import { childEnv, humanMs, killGroup, spawnChild } from "./child";
import { envNum, ffmpegBin, ffprobeBin } from "./util";

const RATE = 24_000;
/** buckets per write (x 2 floats x 4 bytes = 64 KB) */
const BUCKETS_PER_WRITE = 8192;

/** channels of the first audio stream (2 when unknown) */
async function channelsOf(src: string): Promise<number> {
  try {
    const r = await promisify(execFile)(ffprobeBin(), ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "csv=p=0", src], {
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
      env: childEnv(),
    });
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

/** the longest audio peaks are made for (s): MEDIA_PEAKS_MAX_SECONDS, default 6 h */
export function peaksMaxSeconds(): number {
  return envNum("MEDIA_PEAKS_MAX_SECONDS", 6 * 3600);
}

/** compute peaks of `src` into `out` (float32 LE pairs); rejects when ffmpeg fails (no file left then) */
export async function computePeaks(src: string, out: string, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<PeaksResult> {
  if (opts.signal?.aborted) throw new Error("cancelled");
  const CHANNELS = (await channelsOf(src)) >= 2 ? 2 : 1;
  const maxFrames = Math.floor(peaksMaxSeconds() * RATE);
  const result = await new Promise<PeaksResult>((resolve, reject) => {
    const args = ["-v", "error", "-nostdin", "-i", src, "-map", "0:a:0", "-vn", "-ac", String(CHANNELS), "-ar", String(RATE), "-f", "f32le", "-acodec", "pcm_f32le", "pipe:1"];
    const child = spawnChild(ffmpegBin(), args);
    const file = createWriteStream(out);
    const perBucket = RATE / PEAKS_PER_SECOND; // frames (sample pairs) per bucket
    const cur = new Float32Array(BUCKETS_PER_WRITE * 2);
    let n = 0; // pairs in cur
    let buckets = 0;
    let lo = 0;
    let hi = 0;
    let inBucket = 0;
    let frames = 0;
    let carry = Buffer.alloc(0);
    let stderr = "";
    let failure: Error | null = null;
    let settled = false;
    const frameBytes = 4 * CHANNELS;

    const done = (err: Error | null, value?: PeaksResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) {
        killGroup(child.pid);
        file.destroy();
        reject(err);
      } else resolve(value!);
    };
    /** stop ffmpeg; the close handler reports `err` */
    const abort = (err: Error) => {
      failure ??= err;
      killGroup(child.pid);
    };

    const flush = () => {
      if (!n) return;
      // float32 little-endian on every platform we run on (x86-64, arm64); a copy: `cur` is reused
      const chunk = Buffer.from(cur.buffer.slice(0, n * 8));
      n = 0;
      if (!file.write(chunk)) {
        child.stdout!.pause();
        file.once("drain", () => child.stdout!.resume());
      }
    };

    const push = () => {
      cur[n * 2] = Math.max(-1, lo);
      cur[n * 2 + 1] = Math.min(1, hi);
      n++;
      buckets++;
      lo = 0;
      hi = 0;
      inBucket = 0;
      if (n >= BUCKETS_PER_WRITE) flush();
    };

    child.stdout!.on("data", (d: Buffer) => {
      if (failure) return;
      try {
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
        if (frames > maxFrames) abort(new Error(`the audio is longer than ${humanMs(peaksMaxSeconds() * 1000)}: no waveform for it`));
      } catch (err) {
        abort(err as Error);
      }
    });
    child.stderr!.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-4096);
    });
    let closed = false;
    file.on("error", (err) => {
      const e = new Error(`could not write the peaks: ${err.message}`);
      if (closed) done(e);
      else abort(e);
    });

    const onAbort = () => abort(new Error("cancelled"));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = opts.timeoutMs ? setTimeout(() => abort(new Error(`reading the sound took too long (over ${humanMs(opts.timeoutMs!)})`)), opts.timeoutMs) : null;

    child.on("error", (err) => done(new Error(`ffmpeg could not start: ${err.message}`)));
    child.on("close", (code) => {
      closed = true;
      try {
        if (opts.signal?.aborted) return done(new Error("cancelled"));
        if (failure) return done(failure);
        if (code !== 0) return done(new Error(`ffmpeg could not read the audio: ${stderr.trim().split("\n").slice(-1)[0] || `exit ${code}`}`));
        if (inBucket > 0) push();
        flush();
        file.end(() => done(null, { buckets, per_second: PEAKS_PER_SECOND, duration: frames / RATE }));
      } catch (err) {
        done(err as Error);
      }
    });
  }).catch(async (err: Error) => {
    await rm(out, { force: true }).catch(() => {});
    throw err;
  });
  return result;
}
