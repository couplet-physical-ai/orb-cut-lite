/**
 * The public CLI installer and the PWA's service worker: GET /install.sh answers anonymously with
 * <root>/scripts/install.sh (root = two levels above WEB_DIR) as text, and /pwa/sw.js carries
 * Service-Worker-Allowed so it may control the whole app. No database.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

describe("installer and service worker", () => {
  let app: Awaited<ReturnType<typeof import("../../server/app").createApp>>;
  let root: string;
  const script = "#!/bin/sh\necho installing\n";

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "ocl-install-route-"));
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "dist", "web", "pwa"), { recursive: true });
    writeFileSync(join(root, "scripts", "install.sh"), script);
    writeFileSync(join(root, "dist", "web", "pwa", "sw.js"), "self.addEventListener('fetch', () => {});\n");
    writeFileSync(join(root, "dist", "web", "pwa", "manifest.webmanifest"), "{}\n");
    writeFileSync(join(root, "dist", "web", "index.html"), "<!doctype html><title>x</title>\n");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("WEB_DIR", join(root, "dist", "web"));
    vi.resetModules();
    app = (await import("../../server/app")).createApp();
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(root, { recursive: true, force: true });
  });

  it("serves scripts/install.sh to anyone, as text, never cached", async () => {
    const r = await app.request("/install.sh");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expect(await r.text()).toBe(script);
    const head = await app.request("/install.sh", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(script.length));
  });

  it("lets the service worker control the whole app; the manifest has its type", async () => {
    const sw = await app.request("/pwa/sw.js");
    expect(sw.status).toBe(200);
    expect(sw.headers.get("service-worker-allowed")).toBe("/");
    expect(sw.headers.get("content-type")).toMatch(/^text\/javascript/);
    const m = await app.request("/pwa/manifest.webmanifest");
    expect(m.headers.get("content-type")).toBe("application/manifest+json");
    expect(m.headers.get("service-worker-allowed")).toBeNull();
  });

  it("answers 404 with a script that fails loudly when there is no installer", async () => {
    rmSync(join(root, "scripts", "install.sh"));
    const r = await app.request("/install.sh");
    expect(r.status).toBe(404);
    expect(await r.text()).toContain("exit 1");
  });
});
