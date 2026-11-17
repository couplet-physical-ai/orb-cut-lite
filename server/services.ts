/**
 * Cross-module services, so wave-2 modules call each other without importing each other.
 *
 * The media/render module (server/routes/{media,renders}.ts, server/media/**, server/render/**)
 * installs the providers inside `registerMediaRoutes` / `registerRenderRoutes`; the agent and MCP
 * module (server/agent/**, server/mcp.ts) only calls the functions below. Calling one before its
 * provider is installed throws a 503 `{code: "unavailable"}`.
 *
 * Every function checks nothing about the caller: the caller of a service has already checked the
 * asker's role on the cut (viewer for reads, editor for renders).
 */
import type { Media } from "../shared/protocol/media";
import type { CreateRenderRequest, Render } from "../shared/protocol/renders";
import { apiError } from "./http";

export interface FrameOptions {
  /** output width in px (64..1920; default 640) */
  width?: number;
  /** a doc to draw instead of the cut's live doc (e.g. an agent's proposed edit) */
  doc?: Record<string, unknown>;
}

export interface MediaServices {
  /** the cut's media, as `GET /api/cuts/:id/media` answers */
  listCutMedia(cutId: string): Promise<Media[]>;
  /** the composited timeline frame `frame` of the cut as a JPEG (what an export would show) */
  renderFrameJpeg(cutId: string, frame: number, opts?: FrameOptions): Promise<Buffer>;
  /** one frame of one media item (source frame at the media's own fps) as a JPEG */
  mediaFrameJpeg(mediaId: string, seconds: number, opts?: { width?: number }): Promise<Buffer>;
  /** queue an export of the cut, as `POST /api/cuts/:id/renders` does for `byEmail` */
  startRender(cutId: string, byEmail: string, req: CreateRenderRequest): Promise<Render>;
  /** a render's current state */
  getRender(renderId: string): Promise<Render | null>;
}

let media: MediaServices | null = null;

/** media/render installs its implementation (once, in its register function) */
export function setMediaServices(impl: MediaServices): void {
  media = impl;
}

/** for tests: install a fake, or `null` to clear */
export function setMediaServicesForTests(impl: MediaServices | null): void {
  media = impl;
}

function need(): MediaServices {
  if (!media) throw apiError(503, "media services are not available", { code: "unavailable" });
  return media;
}

export const services = {
  listCutMedia: (cutId: string) => need().listCutMedia(cutId),
  renderFrameJpeg: (cutId: string, frame: number, opts?: FrameOptions) => need().renderFrameJpeg(cutId, frame, opts),
  mediaFrameJpeg: (mediaId: string, seconds: number, opts?: { width?: number }) => need().mediaFrameJpeg(mediaId, seconds, opts),
  startRender: (cutId: string, byEmail: string, req: CreateRenderRequest) => need().startRender(cutId, byEmail, req),
  getRender: (renderId: string) => need().getRender(renderId),
  available: () => media !== null,
};
