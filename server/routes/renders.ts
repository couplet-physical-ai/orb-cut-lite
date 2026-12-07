/**
 * Renders and timeline frames (contract: shared/protocol/renders.ts): queue a frame-exact MP4
 * export with the vendored renderer (renderer/, `python -m cutrender render`), progress live in
 * the Y.Doc `jobs` map, Range-aware download, and `GET /api/cuts/:id/frame` (one composited frame
 * as JPEG).
 *
 *   POST /api/cuts/:id/renders        editor  {preset, chapter? | start?/end?} -> 201 Render (queued)
 *   GET  /api/cuts/:id/renders        viewer  Render[] newest first
 *   GET  /api/renders/:rid            viewer  Render
 *   POST /api/renders/:rid/cancel     editor  Render (cancelled, or unchanged when already done)
 *   GET  /api/renders/:rid/content    viewer  video/mp4, Range; ?download=1 -> attachment "<cut>.mp4"
 *   GET  /api/cuts/:id/frame?f=&w=    viewer  image/jpeg
 *
 * The queue and worker live in server/render/queue.ts, frames in server/render/frame.ts.
 */
import type { Hono } from "hono";
import { z } from "zod";
import type { Endpoint } from "../../shared/protocol";
import { RENDER_PRESETS, type Render, type RenderPreset } from "../../shared/protocol/renders";
import { requireCutRole } from "../access";
import { requireCaller, type AppEnv } from "../auth";
import { apiError, readJson, uuidParam } from "../http";
import { installMediaServices } from "../media/services";
import { clampWidth, renderFrameJpeg } from "../render/frame";
import { cancelRender, startRender, startRenderWorker } from "../render/queue";
import { getRenderRow, listRenderRows, toRender, type RenderRow } from "../render/rows";
import { serveObject } from "../storage";
import { registerStubs } from "./stubs";

/** endpoints of this module that are still 501 (media-render wave: implement and remove) */
export const RENDER_STUBS: readonly Endpoint[] = [];

const createSchema = z
  .object({
    preset: z.enum(RENDER_PRESETS as [RenderPreset, ...RenderPreset[]]).default("final"),
    chapter: z.string().trim().min(1).max(200).optional(),
    start: z.number().int().min(0).optional(),
    end: z.number().int().min(1).optional(),
  })
  .refine((r) => r.start === undefined || r.end === undefined || r.end > r.start, { message: "end must be after start", path: ["end"] });

/** a render and its cut when the caller has at least `min` on the cut (404 when invisible) */
async function requireRenderRole(rid: string, email: string, min: "viewer" | "editor"): Promise<RenderRow> {
  const r = await getRenderRow(rid);
  if (!r) throw apiError(404, "No such render.", { code: "not_found" });
  try {
    await requireCutRole(r.cut_id, email, min);
  } catch (err) {
    if ((err as { status?: number }).status === 404) throw apiError(404, "No such render.", { code: "not_found" });
    throw err;
  }
  return r;
}

/** "Launch film: v2" -> "Launch film v2.mp4" */
function downloadName(cutName: string | null): string {
  const base = (cutName ?? "")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${base || "Orb Cut"}.mp4`;
}

export function registerRenderRoutes(app: Hono<AppEnv>): void {
  installMediaServices();
  startRenderWorker();

  app.post("/api/cuts/:id/renders", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "editor");
    const body = await readJson(c, createSchema);
    const render = await startRender(cut.id, caller.email, body);
    return c.json(render satisfies Render, 201);
  });

  app.get("/api/cuts/:id/renders", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");
    const rows = await listRenderRows(cut.id);
    return c.json(rows.map(toRender));
  });

  app.get("/api/renders/:rid", async (c) => {
    const caller = requireCaller(c);
    const r = await requireRenderRole(uuidParam(c, "rid", "render"), caller.email, "viewer");
    return c.json(toRender(r));
  });

  app.post("/api/renders/:rid/cancel", async (c) => {
    const caller = requireCaller(c);
    const r = await requireRenderRole(uuidParam(c, "rid", "render"), caller.email, "editor");
    if (r.status === "ready" || r.status === "failed" || r.status === "cancelled") return c.json(toRender(r));
    const after = await cancelRender(r.id);
    return c.json(toRender(after ?? r));
  });

  app.get("/api/renders/:rid/content", async (c) => {
    const caller = requireCaller(c);
    const r = await requireRenderRole(uuidParam(c, "rid", "render"), caller.email, "viewer");
    if (r.status !== "ready" || !r.storage_key) throw apiError(404, r.status === "failed" || r.status === "cancelled" ? `This render ${r.status === "failed" ? "failed" : "was cancelled"}.` : "This render is not finished yet.", { code: "not_ready", status: r.status });
    const download = ["1", "true", "yes"].includes((c.req.query("download") ?? "").toLowerCase());
    let name: string | undefined;
    if (download) {
      const { cut } = await requireCutRole(r.cut_id, caller.email, "viewer");
      name = downloadName(cut.name);
    }
    const res = await serveObject(r.storage_key, c.req.raw, { contentType: "video/mp4", downloadName: name, cacheControl: "private, max-age=31536000, immutable" });
    if (res.status === 200 || res.status === 206) res.headers.set("content-security-policy", "sandbox");
    return res;
  });

  app.get("/api/cuts/:id/frame", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");
    const fText = c.req.query("f");
    const f = Number(fText);
    if (fText === undefined || fText === "" || !Number.isInteger(f) || f < 0) throw apiError(400, "f must be a whole frame (>= 0).", { code: "bad_request" });
    const wText = c.req.query("w");
    const width = clampWidth(wText === undefined || wText === "" ? undefined : Number(wText));
    const jpeg = await renderFrameJpeg(cut.id, f, { width });
    return new Response(new Uint8Array(jpeg), { headers: { "content-type": "image/jpeg", "content-length": String(jpeg.length), "cache-control": "private, no-cache" } });
  });

  registerStubs(app, RENDER_STUBS);
}
