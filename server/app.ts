/**
 * The Hono app: /api/* (route modules), /mcp, /preview, the SPA. Built by `createApp()` so tests
 * can drive it with `app.request(...)` without a socket; server/index.ts serves it and wires the
 * /collab WebSocket upgrade.
 *
 * Route modules (server/routes/*.ts, server/mcp.ts) each export one `registerXRoutes(app)`; this
 * file mounts them once and never needs editing when a module grows.
 */
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Health, Me } from "../shared/protocol";
import { authMiddleware, requireCaller, type AppEnv } from "./auth";
import { config, storageKind } from "./config";
import { dbHealthy } from "./db";
import { registerMcp } from "./mcp";
import { openApiDocument } from "./openapi";
import { registerAgentRoutes } from "./routes/agent";
import { registerCutRoutes } from "./routes/cuts";
import { registerKeyRoutes } from "./routes/keys";
import { registerMediaRoutes } from "./routes/media";
import { registerRenderRoutes } from "./routes/renders";
import { previewCard, serveSpa } from "./static";

const started = Date.now();

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // security headers (the catalog's /preview card may be framed)
  app.use("*", async (c, next) => {
    await next();
    c.res.headers.set("x-content-type-options", "nosniff");
    c.res.headers.set("referrer-policy", "same-origin");
    if (c.req.path !== "/preview" && !c.res.headers.has("x-frame-options")) c.res.headers.set("x-frame-options", "DENY");
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error(`[api] ${c.req.method} ${c.req.path}:`, err);
    return c.json({ detail: "Something went wrong on the server.", code: "internal" }, 500);
  });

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
  registerMcp(app);

  app.all("/api/*", (c) => c.json({ detail: `No such endpoint: ${c.req.method} ${c.req.path}`, code: "no_route" }, 404));
  app.on(["GET", "HEAD"], "*", (c) => serveSpa(c));
  app.notFound((c) => c.json({ detail: "Not found.", code: "not_found" }, 404));
  return app;
}
