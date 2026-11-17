/** upload: add media files to a cut's bin, streamed with progress. */
import { stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { MAX_UPLOAD_BYTES, mediaKindOf, type CreateMediaResponse, type Media } from "../../shared/protocol/media";
import { bool, type Command } from "../command";
import { resolveCut } from "../context";
import { CliError, UsageError } from "../http";
import { bytes } from "../output";

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export function mimeFor(file: string): string | null {
  const mime = MIME[extname(file).toLowerCase()];
  return mime && mediaKindOf(mime, file) ? mime : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const upload: Command = {
  name: "upload",
  summary: "Upload video, audio or images to a cut's media bin",
  usage: "ocl upload CUT FILE... [--wait] [--json]",
  details: [
    "Each file is streamed (never read into memory) with a progress bar. The server then probes it and",
    "makes a poster, waveform and, for video, a frame-accurate edit proxy. --wait waits until each file",
    "is ready (or failed). Takes mp4/mov/m4v/webm/mkv, mp3/m4a/wav/aac/flac/ogg, png/jpg/webp/gif.",
  ].join("\n"),
  json: true,
  options: { wait: { type: "boolean", help: "wait until the server has processed each file" } },
  async run(ctx, args) {
    const [cutRef, ...files] = args.pos;
    if (!files.length) throw new UsageError("ocl upload CUT FILE... (at least one file)");
    // check every file before uploading any
    const plan: { path: string; name: string; size: number; mime: string }[] = [];
    for (const f of files) {
      const path = resolve(ctx.io.cwd, f);
      const s = await stat(path).catch(() => null);
      if (!s?.isFile()) throw new CliError(`${f}: no such file.`);
      const mime = mimeFor(path);
      if (!mime) throw new CliError(`${f}: not a media type Orb Cut Lite takes (video, audio or image: ${Object.keys(MIME).join(" ")}).`);
      if (s.size === 0) throw new CliError(`${f} is empty.`);
      if (s.size > MAX_UPLOAD_BYTES) throw new CliError(`${f} is ${bytes(s.size)}; the limit is ${bytes(MAX_UPLOAD_BYTES)}.`);
      plan.push({ path, name: basename(path), size: s.size, mime });
    }
    const { id } = await resolveCut(ctx, cutRef);
    const results: Media[] = [];
    for (const f of plan) {
      const created = await ctx.api.post<CreateMediaResponse>(`/api/cuts/${id}/media`, { name: f.name, size: f.size, mime: f.mime });
      const bar = ctx.out.progress(`Uploading ${f.name}`);
      let media: Media;
      try {
        media = await ctx.api.putFile<Media>(created.upload_url, f.path, f.size, f.mime, (sent) => bar.update(sent, f.size));
        bar.update(f.size, f.size, "bytes", true);
      } finally {
        bar.done();
      }
      if (bool(args, "wait")) media = await waitReady(ctx, media);
      results.push(media);
      if (!ctx.flags.json) {
        const state = media.status === "ready" ? ctx.out.c.green("ready") : media.status === "failed" ? ctx.out.c.red(`failed: ${media.error ?? "?"}`) : media.status;
        ctx.out.line(`${f.name}  ${bytes(f.size)}  ${state}  ${ctx.out.c.dim(media.id)}`);
      }
    }
    if (ctx.flags.json) return ctx.out.json(results);
    if (!bool(args, "wait") && results.some((m) => m.status !== "ready")) ctx.out.info(ctx.out.ec.dim("The server is processing them; they appear in the bin when ready (--wait waits)."));
    return results.some((m) => m.status === "failed") ? 1 : 0;
  },
};

async function waitReady(ctx: Parameters<Command["run"]>[0], m: Media): Promise<Media> {
  const bar = ctx.out.progress(`Processing ${m.name}`);
  let cur = m;
  try {
    for (let i = 0; cur.status !== "ready" && cur.status !== "failed"; i++) {
      bar.status(cur.status);
      await sleep(Math.min(3000, 500 + i * 250));
      cur = await ctx.api.get<Media>(`/api/media/${m.id}`);
    }
    // a video is playable when ready; its edit proxy follows (frame-accurate scrubbing)
    for (let i = 0; cur.status === "ready" && (cur.proxy_status === "queued" || cur.proxy_status === "processing"); i++) {
      bar.status(`making the edit proxy (${cur.proxy_status})`);
      await sleep(Math.min(3000, 500 + i * 250));
      cur = await ctx.api.get<Media>(`/api/media/${m.id}`);
    }
  } finally {
    bar.done();
  }
  return cur;
}
