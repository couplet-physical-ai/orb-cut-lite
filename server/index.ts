/**
 * Orb Cut Lite server: one Node process, one port (PORT, default 8000).
 *   HTTP       Hono app (server/app.ts): /api/*, /mcp, /preview, the SPA (dist/web)
 *   WebSocket  /collab (and /api/collab, the same socket for Bearer keys) -> Hocuspocus (server/collab.ts)
 * Migrations run first (idempotent; MIGRATE_ON_START=0 skips), then WORK_DIR is created
 * (server/workdir.ts). SIGTERM/SIGINT stop agent runs (each closes its chat message; queued runs
 * wait for the next boot), persist pending Y.Doc stores and close cleanly.
 */
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { abortAllRuns, idleAgent } from "./agent/runner";
import { createApp } from "./app";
import { closeCollab, handleCollabUpgrade, isCollabUpgrade } from "./collab";
import { config, storageKind } from "./config";
import { closeDb, dbConfigured } from "./db";
import { migrate } from "./migrate";
import { ensureWorkDirs } from "./workdir";

async function main(): Promise<void> {
  if (!config.devAuth && !config.production) console.warn(`[server] NODE_ENV is ${config.nodeEnv ? `"${config.nodeEnv}"` : "unset"}: dev identities are off (set NODE_ENV=development for ?as= / x-dev-user)`);
  if (!dbConfigured()) console.warn("[server] DATABASE_URL is not set: /api will fail until it is");
  else if (config.migrateOnStart) await migrate();
  await ensureWorkDirs();

  const app = createApp();
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    console.log(`[server] orb-cut-lite listening on http://${info.address}:${info.port} (${config.nodeEnv || "NODE_ENV unset"}, storage ${storageKind()}, work ${config.workDir}${config.devAuth ? ", dev auth" : ""})`);
  }) as Server;
  // uploads stream for as long as they take; the edge proxy owns timeouts
  server.requestTimeout = 0;

  server.on("upgrade", (req, socket, head) => {
    if (!isCollabUpgrade(req)) {
      socket.destroy();
      return;
    }
    handleCollabUpgrade(req, socket, head).catch((err) => {
      console.error("[collab] upgrade failed:", err);
      socket.destroy();
    });
  });

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[server] ${signal}: shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      // a run in progress stops at its next step and still finishes its chat message ("stopped")
      // and its job row while the live docs can still persist; then the docs close
      abortAllRuns();
      await idleAgent(5000);
      // final: the live layer stays closed while server.close() waits for in-flight requests, so a
      // late write gets a 503 instead of a fresh, never-persisted document
      await closeCollab({ final: true });
      await new Promise<void>((r) => server.close(() => r()));
      await closeDb();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

// last line of defence: a promise someone forgot to handle is logged, never fatal (Node's default
// would kill the process and every live session with it)
process.on("unhandledRejection", (reason) => {
  console.error("[server] unhandled rejection (kept running):", reason);
});

main().catch((err) => {
  console.error("[server] failed to start:", err);
  process.exit(1);
});
