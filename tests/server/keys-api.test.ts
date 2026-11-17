/**
 * Personal API keys (`ocl_…`): create (secret once), list, revoke; Bearer keys authenticate as
 * their owner on /api; revoked and unknown keys are refused; a key never mints or revokes a key.
 * Postgres (skipped without DATABASE_URL). The key format helpers run without a database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashSecret, newSecret } from "../../server/routes/keys";
import { looksLikeApiKey, type ApiKey, type CreateApiKeyResponse, type Me } from "../../shared/protocol";

const DB = !!process.env.DATABASE_URL;

describe("key format", () => {
  it("makes ocl_ + 40 base62 characters, distinct every time, hashed with sha256", () => {
    const a = newSecret();
    const b = newSecret();
    expect(a).toMatch(/^ocl_[0-9A-Za-z]{40}$/);
    expect(a).not.toBe(b);
    expect(looksLikeApiKey(a)).toBe(true);
    expect(hashSecret(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSecret(a)).not.toBe(hashSecret(b));
  });
});

describe.skipIf(!DB)("personal API keys (Postgres)", () => {
  let app: ReturnType<typeof import("../../server/app")["createApp"]>;
  const tag = `k${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  const maya = `maya.${tag}@exowatt.com`;
  const ravi = `ravi.${tag}@exowatt.com`;

  beforeAll(async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    app = (await import("../../server/app")).createApp();
  });

  afterAll(async () => {
    const { closeDb } = await import("../../server/db");
    await closeDb();
  });

  const call = async <T>(method: string, path: string, h: { as?: string; key?: string; body?: unknown } = {}): Promise<{ status: number; body: T }> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (h.as) headers["x-dev-user"] = h.as;
    if (h.key) headers.authorization = `Bearer ${h.key}`;
    const r = await app.request(path, { method, headers, body: h.body === undefined ? undefined : JSON.stringify(h.body) });
    const t = await r.text();
    return { status: r.status, body: (t ? JSON.parse(t) : null) as T };
  };

  it("creates a key (secret shown once), lists it without the secret, and the key acts as its owner", async () => {
    const made = await call<CreateApiKeyResponse>("POST", "/api/keys", { as: maya, body: { name: "phi on my laptop" } });
    expect(made.status).toBe(201);
    expect(made.body.secret).toMatch(/^ocl_[0-9A-Za-z]{40}$/);
    expect(made.body.key).toMatchObject({ name: "phi on my laptop", prefix: made.body.secret.slice(0, 12), last_used_at: null, revoked_at: null });

    const list = await call<ApiKey[]>("GET", "/api/keys", { as: maya });
    expect(list.status).toBe(200);
    expect(list.body.map((k) => k.id)).toContain(made.body.key.id);
    expect(JSON.stringify(list.body)).not.toContain(made.body.secret);
    expect((await call<ApiKey[]>("GET", "/api/keys", { as: ravi })).body.map((k) => k.id)).not.toContain(made.body.key.id);

    const me = await call<Me>("GET", "/api/me", { key: made.body.secret });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ email: maya, auth: "key" });

    // the key can read its owner's keys, and last_used_at was recorded
    const viaKey = await call<ApiKey[]>("GET", "/api/keys", { key: made.body.secret });
    expect(viaKey.status).toBe(200);
    const { query } = await import("../../server/db");
    // last_used_at is written fire-and-forget after auth: poll for it rather than racing the write
    const rows = await vi.waitFor(
      async () => {
        const r = await query<{ last_used_at: Date | null; key_hash: string }>("select last_used_at, key_hash from api_keys where id = $1", [made.body.key.id]);
        expect(r[0].last_used_at).not.toBeNull();
        return r;
      },
      { timeout: 3000, interval: 50 },
    );
    expect(rows[0].key_hash).toBe(hashSecret(made.body.secret));
  });

  it("a key can't mint or revoke keys", async () => {
    const made = await call<CreateApiKeyResponse>("POST", "/api/keys", { as: maya, body: { name: "scripts" } });
    const mint = await call<{ code: string }>("POST", "/api/keys", { key: made.body.secret, body: { name: "child" } });
    expect(mint.status).toBe(403);
    expect(mint.body.code).toBe("key_cannot_manage_keys");
    expect((await call("DELETE", `/api/keys/${made.body.key.id}`, { key: made.body.secret })).status).toBe(403);
  });

  it("revokes: the key stops working at once; other people can't revoke it; unknown keys are refused", async () => {
    const made = await call<CreateApiKeyResponse>("POST", "/api/keys", { as: maya, body: { name: "temp" } });
    expect((await call("GET", "/api/me", { key: made.body.secret })).status).toBe(200);
    expect((await call("DELETE", `/api/keys/${made.body.key.id}`, { as: ravi })).status).toBe(404);
    expect((await call("DELETE", `/api/keys/${made.body.key.id}`, { as: maya })).status).toBe(204);
    expect((await call("DELETE", `/api/keys/${made.body.key.id}`, { as: maya })).status).toBe(204);
    expect((await call("GET", "/api/me", { key: made.body.secret })).status).toBe(401);
    const list = await call<ApiKey[]>("GET", "/api/keys", { as: maya });
    expect(list.body.find((k) => k.id === made.body.key.id)?.revoked_at).toBeTruthy();
    expect((await call("GET", "/api/me", { key: newSecret() })).status).toBe(401);
    expect((await call("GET", "/api/me", { key: `${made.body.secret.slice(0, -1)}x` })).status).toBe(401);
    expect((await call("DELETE", "/api/keys/not-a-uuid", { as: maya })).status).toBe(404);
  });

  it("validates the name", async () => {
    expect((await call("POST", "/api/keys", { as: maya, body: { name: "" } })).status).toBe(400);
    expect((await call("POST", "/api/keys", { as: maya, body: { name: "x".repeat(81) } })).status).toBe(400);
    expect((await call("POST", "/api/keys", { body: { name: "anon" } })).status).toBe(401);
  });
});
