/**
 * Media (contract: shared/protocol/media.ts): uploads (streamed), probing, edit proxies,
 * posters, filmstrip thumbs, waveform peaks, Range-aware content.
 *
 *   POST   /api/cuts/:id/media          editor  declare {name, size, mime} -> {media, upload_url}
 *   PUT    /api/media/:mid/content      editor  the raw bytes, streamed to storage (sha256 dedupe)
 *   GET    /api/cuts/:id/media          viewer  Media[] by name
 *   GET    /api/media/:mid              viewer  Media
 *   DELETE /api/media/:mid              editor  409 while live-doc clips use it, unless ?force=1
 *   GET    /api/media/:mid/{content,proxy}  Range (200/206/416), immutable cache
 *   GET    /api/media/:mid/poster       jpeg;  /thumb?t=&h= jpeg;  /peaks json;  /peaks.bin
 *
 * Processing runs in server/media/queue.ts (one job at a time, persistent); live progress and the
 * "media changed" signal go through the cut's Y.Doc `jobs` map (see shared/protocol/media.ts).
 */
import { Readable } from "node:stream";
import type { Hono } from "hono";
import { z } from "zod";
import type { Endpoint } from "../../shared/protocol";
import { PEAKS_PER_SECOND, type CreateMediaResponse, type Media, type MediaInUseError, type PeaksMeta } from "../../shared/protocol/media";
import { requireCutRole } from "../access";
import { requireCaller, type AppEnv } from "../auth";
import { readCutDoc } from "../collab";
import { query } from "../db";
import { apiError, readJson, uuidParam } from "../http";
import { FileCache } from "../media/filecache";
import { mediaCache, thumbCache } from "../media/files";
import { publishJob } from "../media/jobs";
import { cancelMediaJob, startMediaWorker } from "../media/queue";
import { listMediaRows, mediaKeys, requireMediaRole, toMedia, type MediaRow } from "../media/rows";
import { installMediaServices } from "../media/services";
import { clampHeight, mediaJpeg } from "../media/thumbs";
import { declareUpload, receiveUpload } from "../media/upload";
import { storeId } from "../media/util";
import { serveObject, storage } from "../storage";
import { registerStubs } from "./stubs";

/** endpoints of this module that are still 501 (media-render wave: implement and remove) */
export const MEDIA_STUBS: readonly Endpoint[] = [];

const IMMUTABLE = "private, max-age=31536000, immutable";
const DAY = "private, max-age=86400";

const createSchema = z.object({
  name: z.string().trim().min(1, "name is required").max(1000),
  size: z.number().int().min(1, "size must be at least 1 byte"),
  mime: z.string().max(200).default(""),
});

/** content-disposition for stored bytes: inline for playable types, a download for anything else */
function disposition(mime: string, name: string): string {
  const kind = /^(video|audio|image)\//.test(mime) ? "inline" : "attachment";
  return `${kind}; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** serveObject + the headers every stored-bytes answer gets */
async function serveStored(req: Request, key: string | null, contentType: string, cacheControl: string, extra: Record<string, string> = {}): Promise<Response> {
  if (!key) throw apiError(404, "Not made yet.", { code: "not_found" });
  const res = await serveObject(key, req, { contentType, cacheControl });
  if (res.status === 200 || res.status === 206 || res.status === 416) {
    res.headers.set("content-security-policy", "sandbox");
    for (const [k, v] of Object.entries(extra)) res.headers.set(k, v);
  }
  return res;
}

/** the clips of the live doc that use `mid` */
async function clipsUsing(cutId: string, mid: string): Promise<string[]> {
  const doc = await readCutDoc(cutId);
  return doc.clips.filter((c) => c.media === mid).map((c) => c.id);
}

export function registerMediaRoutes(app: Hono<AppEnv>): void {
  installMediaServices();
  startMediaWorker();

  // ---------------------------------------------------------------- list / declare / upload

  app.get("/api/cuts/:id/media", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");
    const rows = await listMediaRows(cut.id);
    return c.json(rows.map(toMedia) satisfies Media[]);
  });

  app.post("/api/cuts/:id/media", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "editor");
    const body = await readJson(c, createSchema);
    const row = await declareUpload(cut.id, caller.email, storeId(), body);
    const media = toMedia(row);
    const res: CreateMediaResponse = { media, upload_url: media.content_url };
    return c.json(res, 201);
  });

  app.put("/api/media/:mid/content", async (c) => {
    const caller = requireCaller(c);
    const { media } = await requireMediaRole(uuidParam(c, "mid", "media"), caller.email, "editor");
    return c.json(await receiveUpload(media, c.req.raw));
  });

  // ---------------------------------------------------------------- one media

  app.get("/api/media/:mid", async (c) => {
    const caller = requireCaller(c);
    const { media } = await requireMediaRole(uuidParam(c, "mid", "media"), caller.email, "viewer");
    return c.json(toMedia(media));
  });

  app.delete("/api/media/:mid", async (c) => {
    const caller = requireCaller(c);
    const { media } = await requireMediaRole(uuidParam(c, "mid", "media"), caller.email, "editor");
    const force = ["1", "true", "yes"].includes((c.req.query("force") ?? "").toLowerCase());
    if (!force) {
      const clips = await clipsUsing(media.cut_id, media.id);
      if (clips.length) {
        const body: MediaInUseError = {
          detail: `${media.name} is used by ${clips.length} clip${clips.length === 1 ? "" : "s"} on the timeline. Remove ${clips.length === 1 ? "it" : "them"} first, or delete with force.`,
          code: "in_use",
          clips,
        };
        return c.json(body, 409);
      }
    }
    await removeMedia(media);
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------- bytes

  app.get("/api/media/:mid/content", async (c) => {
    const caller = requireCaller(c);
    const { media } = await requireMediaRole(uuidParam(c, "mid", "media"), caller.email, "viewer");
    if (media.status === "uploading" || !media.original_key) throw apiError(404, "This media is not uploaded yet.", { code: "not_uploaded" });
    return serveStored(c.req.raw, media.original_key, media.mime, IMMUTABLE, { "content-disposition": disposition(media.mime, media.name) });
  });

  app.get("/api/media/:mid/proxy", async (c) => {
    const caller = requireCaller(c);
    const { media } = await requireMediaRole(uuidParam(c, "mid", "media"), caller.email, "viewer");
    if (media.proxy_status !== "ready" || !media.proxy_key) throw apiError(404, "This media has no edit proxy (yet).", { code: "no_proxy", proxy_status: media.proxy_status });
    return serveStored(c.req.raw, media.proxy_key, "video/mp4", IMMUTABLE);
  });

  app.get("/api/media/:mid/poster", async (c) => {
    const caller = requireCaller(c);
    const { media } = await requireMediaRole(uuidParam(c, "mid", "media"), caller.email, "viewer");
    if (!media.poster_key) throw apiError(404, "This media has no poster (yet).", { code: "no_poster" });
    return serveStored(c.req.raw, media.poster_key, "image/jpeg", DAY);
  });

  app.get("/api/media/:mid/thumb", async (c) => {
    const caller = requireCaller(c);
    const { media } = await requireMediaRole(uuidParam(c, "mid", "media"), caller.email, "viewer");
    const tText = c.req.query("t");
    const t = Number(tText);
    if (tText === undefined || tText === "" || !Number.isFinite(t) || t < 0) throw apiError(400, "t must be a time in seconds (>= 0).", { code: "bad_request" });
    const hText = c.req.query("h");
    const h = clampHeight(hText === undefined || hText === "" ? undefined : Number(hText));
    const f = await mediaJpeg(media, t, { height: h });
    const headers = { "content-type": "image/jpeg", "content-length": String(f.size), "cache-control": DAY };
    if (c.req.method === "HEAD") {
      f.release();
      return new Response(null, { headers });
    }
    return new Response(Readable.toWeb(FileCache.stream(f)) as unknown as ReadableStream<Uint8Array>, { headers });
  });

  app.get("/api/media/:mid/peaks", async (c) => {
    const caller = requireCaller(c);
    const { media } = await requireMediaRole(uuidParam(c, "mid", "media"), caller.email, "viewer");
    if (media.status !== "ready") throw apiError(409, "This media is still processing.", { code: "not_ready" });
    const meta = media.peaks_meta;
    if (!meta) throw apiError(404, "No waveform could be made for this media.", { code: "no_peaks" });
    const body: PeaksMeta = meta.has_audio && media.peaks_key
      ? { has_audio: true, buckets: meta.buckets, per_second: meta.per_second || PEAKS_PER_SECOND, duration: meta.duration, url: `/api/media/${media.id}/peaks.bin` }
      : { has_audio: false, buckets: 0, per_second: PEAKS_PER_SECOND, duration: meta.duration ?? media.duration_seconds ?? 0, url: null };
    c.header("cache-control", DAY);
    return c.json(body);
  });

  app.get("/api/media/:mid/peaks.bin", async (c) => {
    const caller = requireCaller(c);
    const { media } = await requireMediaRole(uuidParam(c, "mid", "media"), caller.email, "viewer");
    if (!media.peaks_key) throw apiError(404, "This media has no waveform.", { code: "no_peaks" });
    return serveStored(c.req.raw, media.peaks_key, "application/octet-stream", IMMUTABLE);
  });

  registerStubs(app, MEDIA_STUBS);
}

/** delete a media item: stop its job, its stored files, cached copies, the row; tell everyone */
export async function removeMedia(media: MediaRow): Promise<void> {
  await cancelMediaJob(media.id);
  const keys = [media.original_key ?? mediaKeys.original(media.cut_id, media.id), mediaKeys.proxy(media.cut_id, media.id), mediaKeys.poster(media.cut_id, media.id), mediaKeys.peaks(media.cut_id, media.id)];
  await query("delete from media where id = $1", [media.id]);
  for (const k of keys) await storage().delete(k).catch((err) => console.warn(`[media] could not delete ${k}:`, (err as Error).message));
  await thumbCache().dropPrefix(`${media.id}/`);
  await mediaCache().dropPrefix(`${mediaKeys.dir(media.cut_id, media.id)}/`);
  await publishJob(media.cut_id, { id: media.id, kind: "media", label: `Removed · ${media.name}`, done: 0, total: 0, state: "cancelled" }, true);
}
