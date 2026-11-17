/**
 * In production (no dev identities) the paths the platform treats as public answer without any
 * caller: /api/health (liveness; 503 only when the database is down, never 401), /preview (the
 * catalog card) and /api/openapi.json. Everything else under /api still needs a caller. No database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

describe("public paths in production", () => {
  let app: Awaited<ReturnType<typeof import("../../server/app").createApp>>;

  beforeAll(async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DATABASE_URL", "");
    vi.resetModules();
    const { config } = await import("../../server/config");
    expect(config.devAuth).toBe(false);
    app = (await import("../../server/app")).createApp();
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("/api/health answers anonymously (never 401)", async () => {
    const r = await app.request("/api/health");
    expect([200, 503]).toContain(r.status);
    expect(await r.json()).toMatchObject({ service: "orb-cut-lite" });
  });

  it("/preview is a self-contained HTML card that may be framed", async () => {
    const r = await app.request("/preview");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/text\/html/);
    expect(r.headers.get("x-frame-options")).toBeNull();
    const html = await r.text();
    expect(html).toContain("Orb Cut Lite");
    expect(html).not.toMatch(/\/api\//);
  });

  it("/api/openapi.json is public; the rest of /api is not, and dev identities are ignored", async () => {
    expect((await app.request("/api/openapi.json")).status).toBe(200);
    expect((await app.request("/api/me")).status).toBe(401);
    expect((await app.request("/api/me?as=alice@exowatt.com")).status).toBe(401);
    expect((await app.request("/api/me", { headers: { "x-dev-user": "alice@exowatt.com" } })).status).toBe(401);
    expect((await app.request("/api/cuts")).status).toBe(401);
  });
});
