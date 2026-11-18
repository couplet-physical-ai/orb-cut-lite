/**
 * In production (no dev identities) the paths the platform treats as public answer without any
 * caller: /api/health (liveness; 503 only when the database is down, never 401), /preview (the
 * catalog card) and /api/openapi.json. Everything else under /api still needs a caller. Signed
 * transfer URLs (/transfer/*, app-manifest allow_paths_unauthenticated) carry their own credential:
 * a forged or expired token is 403, never 401 and never the SPA. So does the Mac app's code
 * exchange (POST /api/desktop/exchange: the code in the body is the credential; a bad one is 400
 * `invalid_code`, never 401), while making a code still needs a caller. No database.
 */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/** the signing key the transfer routes use here (OCL_TRANSFER_SECRET; kid 0) */
const SECRET = "public-paths-test-transfer-secret-0123456789";
/** a token signed like server/transfer.ts signs them */
function token(payload: Record<string, unknown>, secret = SECRET): string {
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${p}.${createHmac("sha256", secret).update(`ocl-transfer-v1.${p}`).digest("base64url")}`;
}

describe("public paths in production", () => {
  let app: Awaited<ReturnType<typeof import("../../server/app").createApp>>;

  beforeAll(async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("OCL_TRANSFER_SECRET", SECRET);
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

  it("/transfer/* answers a forged or expired token with 403 (never 401, never the SPA), uncached and without a referrer", async () => {
    const claims = { v: 1, k: 0, m: "GET", o: "media", id: "6f1c1a52-3b0e-4c1e-9a55-1c2d3e4f5a6b", c: "0b9d6c1e-7a2f-4d3b-8e4c-5f6a7b8c9d0e", sub: "alice@exowatt.com" };
    const forged = token({ ...claims, exp: Math.floor(Date.now() / 1000) + 600 }, "not-the-server-secret-but-just-as-long-0123");
    const expired = token({ ...claims, exp: Math.floor(Date.now() / 1000) - 5 });
    const expect403 = async (r: Response, code: string) => {
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ code });
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    };
    await expect403(await app.request(`/transfer/download/${forged}/clip.mp4`), "bad_signature");
    await expect403(await app.request("/transfer/download/abc.def/clip.mp4"), "bad_signature");
    await expect403(await app.request(`/transfer/download/${expired}/clip.mp4`), "expired");
    expect((await app.request(`/transfer/download/${forged}/clip.mp4`, { method: "HEAD" })).status).toBe(403);
    const put = (t: string) => app.request(`/transfer/upload/${t}`, { method: "PUT", body: "1234", headers: { "content-type": "video/mp4" } });
    await expect403(await put(forged), "bad_signature");
    await expect403(await put(token({ ...claims, m: "PUT", n: 4, ct: "video/mp4", exp: Math.floor(Date.now() / 1000) - 1 })), "expired");
    // a GET token is not a PUT token, even when genuine and current
    await expect403(await put(token({ ...claims, exp: Math.floor(Date.now() / 1000) + 600 })), "bad_signature");
    // nothing else lives under /transfer (no SPA fallback)
    const other = await app.request("/transfer/elsewhere");
    expect(other.status).toBe(404);
    expect(other.headers.get("content-type")).toMatch(/json/);
  });

  it("POST /api/desktop/exchange answers without a session (a bad code is 400 invalid_code); /api/desktop/codes needs a caller", async () => {
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const r = await post("/api/desktop/exchange", { code: "not-a-code", state: "s".repeat(16), verifier: "v".repeat(43) });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ code: "invalid_code" });
    expect((await post("/api/desktop/codes", { state: "s".repeat(16), challenge: "c".repeat(43), port: 4321, device: "Mac" })).status).toBe(401);
    expect((await app.request("/api/keys/self", { method: "DELETE" })).status).toBe(401);
  });

  it("app-manifest.yml lets /transfer/* and the Mac app's code exchange past the platform's sign-in", () => {
    const manifest = readFileSync(new URL("../../app-manifest.yml", import.meta.url), "utf8");
    const block = manifest.split("allow_paths_unauthenticated:")[1] ?? "";
    const paths: string[] = [];
    // the list right under the key
    for (const line of block.split("\n").slice(1)) {
      if (!/^\s+- /.test(line)) break;
      paths.push(line.trim().slice(2).trim());
    }
    expect(paths).toContain("/api/openapi.json");
    expect(paths).toContain("/transfer/*");
    expect(paths).toContain("/api/desktop/exchange");
    // exactly the exchange: making codes and everything else under /api/desktop needs SSO
    expect(paths.filter((p) => p.startsWith("/api/desktop"))).toEqual(["/api/desktop/exchange"]);
  });
});
