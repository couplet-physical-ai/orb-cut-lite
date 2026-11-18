/**
 * Persisted idempotency keys (server/capabilities/idempotency.ts): first claim, replay of the
 * stored result, `busy` while the first call runs, `idempotency_mismatch` for other arguments, a
 * failure frees the key, argument hashing ignores key order and the key itself, and a crashed
 * call's `running` row is taken over after a while. Postgres (skipped without DATABASE_URL).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DB = !!process.env.DATABASE_URL;

describe.skipIf(!DB)("idempotency keys (Postgres)", () => {
  let idem: typeof import("../../server/capabilities/idempotency");
  let db: typeof import("../../server/db");
  const scope = `ada.${Date.now().toString(36)}@exowatt.com|cut_edit|c1`;

  beforeAll(async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    idem = await import("../../server/capabilities/idempotency");
    db = await import("../../server/db");
  });
  afterAll(async () => {
    await db.query("delete from idempotency_keys where scope = $1", [scope]);
    await db.closeDb();
  });

  it("hashes arguments by value: key order and the key itself do not matter", () => {
    expect(idem.argsHash({ a: 1, b: [1, { c: 2, d: 3 }], idempotency_key: "x" })).toBe(idem.argsHash({ b: [1, { d: 3, c: 2 }], a: 1, idempotency_key: "y" }));
    expect(idem.argsHash({ a: 1 })).not.toBe(idem.argsHash({ a: 2 }));
  });

  it("claims once, answers busy while running, replays when done, refuses other arguments", async () => {
    const h = idem.argsHash({ ops: [1] });
    expect(await idem.claimKey(scope, "k1", h)).toEqual({ kind: "new" });
    await expect(idem.claimKey(scope, "k1", h)).rejects.toMatchObject({ body: { code: "busy", retry_after: 2 } });
    await idem.storeResult(scope, "k1", { data: { ok: true }, message: "done" });
    expect(await idem.claimKey(scope, "k1", h)).toEqual({ kind: "replay", result: { data: { ok: true }, message: "done" } });
    await expect(idem.claimKey(scope, "k1", idem.argsHash({ ops: [2] }))).rejects.toMatchObject({ body: { code: "idempotency_mismatch", status: 409 } });
    // another scope (another person, tool or cut) is another key
    expect(await idem.claimKey(`${scope}x`, "k1", h)).toEqual({ kind: "new" });
    await db.query("delete from idempotency_keys where scope = $1", [`${scope}x`]);
  });

  it("frees the key when the call fails, and takes over a crashed call's row", async () => {
    const h = idem.argsHash({ n: 1 });
    expect((await idem.claimKey(scope, "k2", h)).kind).toBe("new");
    await idem.releaseKey(scope, "k2");
    expect((await idem.claimKey(scope, "k2", h)).kind).toBe("new");
    await db.query("update idempotency_keys set created_at = now() - interval '11 minutes' where scope = $1 and key = 'k2'", [scope]);
    expect((await idem.claimKey(scope, "k2", h)).kind).toBe("new");
    await expect(idem.claimKey(scope, "k2", h)).rejects.toMatchObject({ body: { code: "busy" } });
  });
});
