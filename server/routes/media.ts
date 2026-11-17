/**
 * Media (contract: shared/protocol/media.ts): uploads (streamed), probing, edit proxies,
 * posters, filmstrip thumbs, waveform peaks, Range-aware content.
 *
 * Foundation: every endpoint is a 501 stub. The media-render wave implements them here (plus
 * server/media/**, migrations/0003_*), registering real handlers in `registerMediaRoutes` and
 * removing them from MEDIA_STUBS. Helpers to use: `storage()` / `serveObject()` (server/storage.ts),
 * `requireCutRole()` (server/access.ts), `setJob()` (server/collab.ts) for live progress.
 */
import type { Hono } from "hono";
import type { Endpoint } from "../../shared/protocol";
import type { AppEnv } from "../auth";
import { registerStubs } from "./stubs";

/** endpoints of this module that are still 501 (media-render wave: implement and remove) */
export const MEDIA_STUBS: readonly Endpoint[] = [
  "GET /api/cuts/:id/media",
  "POST /api/cuts/:id/media",
  "PUT /api/media/:mid/content",
  "GET /api/media/:mid",
  "DELETE /api/media/:mid",
  "GET /api/media/:mid/content",
  "GET /api/media/:mid/proxy",
  "GET /api/media/:mid/poster",
  "GET /api/media/:mid/thumb",
  "GET /api/media/:mid/peaks",
  "GET /api/media/:mid/peaks.bin",
];

export function registerMediaRoutes(app: Hono<AppEnv>): void {
  registerStubs(app, MEDIA_STUBS);
}
