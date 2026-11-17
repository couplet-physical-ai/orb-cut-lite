import { describe, expect, it } from "vitest";
import { createApp } from "../../server/app";
import { ENDPOINTS } from "../../shared/protocol";

describe("GET /api/openapi.json", () => {
  it("lists every contract endpoint, without auth", async () => {
    const r = await createApp().request("/api/openapi.json");
    expect(r.status).toBe(200);
    const doc = (await r.json()) as { openapi: string; paths: Record<string, Record<string, { summary: string }>> };
    expect(doc.openapi).toBe("3.1.0");
    const listed = new Set(Object.values(doc.paths).flatMap((ops) => Object.values(ops).map((o) => o.summary)));
    for (const e of ENDPOINTS) expect(listed.has(e), e).toBe(true);
    expect(doc.paths["/api/cuts/{id}/versions/{n}"]?.get).toBeTruthy();
  });

  it("answers unknown /api paths with a JSON 404 and the SPA paths with HTML or a build hint", async () => {
    const app = createApp();
    const r = await app.request("/api/nope", { headers: { "x-dev-user": "a@exowatt.com" } });
    expect(r.status).toBe(404);
    expect(((await r.json()) as { code: string }).code).toBe("no_route");
    const spa = await app.request("/c/some-cut");
    expect([200, 503]).toContain(spa.status);
  });
});
