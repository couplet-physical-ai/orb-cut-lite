/**
 * The Hono app: /api/* (route modules), /mcp, /transfer/* (signed transfer URLs, server/transfer.ts), /preview, the SPA. Built by `createApp()` so tests
 * can drive it with `app.request(...)` without a socket; server/index.ts serves it and wires the
 * /collab (and /api/collab) WebSocket upgrade.
 *
 * Route modules (server/routes/*.ts, server/mcp.ts) each export one `registerXRoutes(app)`; this
 * file mounts them once and never needs editing when a module grows.
 *
 * Before any route, /api/* and /mcp get:
 * - the same-origin rule (server/http.ts `sameOriginOnly`): a non-GET/HEAD/OPTIONS request from
 *   another site (Sec-Fetch-Site, Origin) is 403 `cross_site`; clients without those headers (CLI,
 *   MCP clients, curl) pass;
 * - a 9 MB request-body cap (`MAX_BODY_BYTES`, 413 `too_large`), counted while streaming so a
 *   chunked body cannot dodge it; the raw upload `PUT /api/media/:mid/content` is exempt (it
 *   streams to storage with its own limits). JSON bodies must say `content-type:
 *   application/json` (415 `unsupported_media_type`, `readJson`).
 */
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { Health, Me } from "../shared/protocol";
import type { ApiError } from "../shared/protocol/common";
import { authMiddleware, requireCaller, type AppEnv } from "./auth";
import { config, storageKind } from "./config";
import { dbHealthy } from "./db";
import { sameOriginOnly } from "./http";
import { registerMcp } from "./mcp";
import { openApiDocument } from "./openapi";
import { registerAgentRoutes } from "./routes/agent";
import { registerCutRoutes } from "./routes/cuts";
import { registerDesktopRoutes } from "./routes/desktop";
import { registerKeyRoutes } from "./routes/keys";
import { registerMediaRoutes } from "./routes/media";
import { registerRenderRoutes } from "./routes/renders";
import { previewCard, serveSpa } from "./static";
import { registerTransferRoutes } from "./transfer";

const started = Date.now();

/** request bodies under /api (except the raw upload) and /mcp */
export const MAX_BODY_BYTES = 9 * 1024 * 1024;

/** the raw media upload: streamed to storage, not JSON, not capped here */
const RAW_UPLOAD = /^\/api\/media\/[^/]+\/content\/?$/;

function capBodies(): MiddlewareHandler<AppEnv> {
  const limit = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => {
      const body: ApiError = { detail: `The request body is limited to ${MAX_BODY_BYTES / (1024 * 1024)} MB.`, code: "too_large" };
      return c.json(body, 413);
    },
  });
  return async (c, next) => {
    if (c.req.method === "PUT" && RAW_UPLOAD.test(c.req.path)) return next();
    return limit(c, next);
  };
}

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // security headers (the catalog's /preview card may be framed)
  app.use("*", async (c, next) => {
    await next();
    c.res.headers.set("x-content-type-options", "nosniff");
    // a route may be stricter (signed /transfer URLs: no-referrer)
    if (!c.res.headers.has("referrer-policy")) c.res.headers.set("referrer-policy", "same-origin");
    if (c.req.path !== "/preview" && !c.res.headers.has("x-frame-options")) c.res.headers.set("x-frame-options", "DENY");
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error(`[api] ${c.req.method} ${c.req.path}:`, err);
    return c.json({ detail: "Something went wrong on the server.", code: "internal" }, 500);
  });

  // browsers on other sites may not change anything (CSRF); bodies are capped
  const cap = capBodies();
  for (const path of ["/api/*", "/mcp", "/mcp/*"]) {
    app.use(path, sameOriginOnly);
    app.use(path, cap);
  }

  // no auth: liveness for the platform
  app.get("/api/health", async (c) => {
    const db = await dbHealthy();
    const body: Health = { ok: db, service: "orb-cut-lite", version: config.version, uptime_s: Math.round((Date.now() - started) / 1000), db: db ? "ok" : "error", storage: storageKind() };
    return c.json(body, db ? 200 : 503);
  });
  app.get("/preview", (c) => previewCard(c));
  app.get("/api/openapi.json", (c) => c.json(openApiDocument()));

  // everything else under /api and /mcp knows its caller (c.var.caller, null when anonymous)
  app.use("/api/*", authMiddleware);
  app.use("/mcp", authMiddleware);
  app.use("/mcp/*", authMiddleware);

  app.get("/api/me", (c) => {
    const caller = requireCaller(c);
    const me: Me = { email: caller.email, name: caller.name, picture: caller.picture, auth: caller.auth, dev: config.devAuth };
    return c.json(me);
  });

  registerCutRoutes(app);
  registerMediaRoutes(app);
  registerRenderRoutes(app);
  registerAgentRoutes(app);
  registerKeyRoutes(app);
  // Orb Cut Lite for Mac's browser sign-in (/api/desktop/exchange needs no session)
  registerDesktopRoutes(app);
  registerMcp(app);
  // signed transfer URLs: outside /api (token-only, no session, no body cap), before the SPA
  registerTransferRoutes(app);

  app.all("/api/*", (c) => c.json({ detail: `No such endpoint: ${c.req.method} ${c.req.path}`, code: "no_route" }, 404));
  app.on(["GET", "HEAD"], "*", (c) => serveSpa(c));
  app.notFound((c) => c.json({ detail: "Not found.", code: "not_found" }, 404));
  return app;
}
