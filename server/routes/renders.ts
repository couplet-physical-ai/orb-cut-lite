/**
 * Renders and timeline frames (contract: shared/protocol/renders.ts): queue a frame-exact MP4
 * export with the vendored renderer (renderer/cli.py), progress live in the Y.Doc `jobs` map,
 * Range-aware download, and `GET /api/cuts/:id/frame` (one composited frame as JPEG).
 *
 * Foundation: every endpoint is a 501 stub. The media-render wave implements them here (plus
 * server/render/**, migrations/0003_*), registering real handlers in `registerRenderRoutes` and
 * removing them from RENDER_STUBS. Read the live doc with `readCutDoc()` (server/collab.ts).
 */
import type { Hono } from "hono";
import type { Endpoint } from "../../shared/protocol";
import type { AppEnv } from "../auth";
import { registerStubs } from "./stubs";

/** endpoints of this module that are still 501 (media-render wave: implement and remove) */
export const RENDER_STUBS: readonly Endpoint[] = [
  "POST /api/cuts/:id/renders",
  "GET /api/cuts/:id/renders",
  "GET /api/renders/:rid",
  "POST /api/renders/:rid/cancel",
  "GET /api/renders/:rid/content",
  "GET /api/cuts/:id/frame",
];

export function registerRenderRoutes(app: Hono<AppEnv>): void {
  registerStubs(app, RENDER_STUBS);
}
