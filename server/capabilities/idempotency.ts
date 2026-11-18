/**
 * Persistent idempotency keys (CONTRACT §5.6, table `idempotency_keys`, migration 0006).
 *
 * Scope = caller email + capability (+ cut when the tool has one). The first call inserts a
 * `running` row; a retry with the same key and the same arguments gets the stored result of the
 * first call (`done`) or `busy` while it still runs; other arguments are `idempotency_mismatch`.
 * Success stores the result; a failure deletes the row (the key may be used again). Rows older
 * than 24 h are swept on insert. Plain statements only (pooler-safe).
 */
import { createHash } from "node:crypto";
import { CapabilityError } from "../../shared/capabilities/errors";
import { query } from "../db";

export const IDEMPOTENCY_TTL_HOURS = 24;
/** a `running` row older than this is a crashed call: a retry takes it over */
const STALE_RUNNING_MS = 10 * 60 * 1000;

let lastSweep = 0;

/** a stable hash of the arguments (keys sorted; the key itself and dry_run left out) */
export function argsHash(args: Record<string, unknown>): string {
  const strip = { ...args };
  delete strip.idempotency_key;
  return createHash("sha256").update(stable(strip)).digest("hex");
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export type Claim<T> = { kind: "new" } | { kind: "replay"; result: T };

/** claim `key` in `scope` for these arguments: new (go ahead), or the stored result */
export async function claimKey<T>(scope: string, key: string, hash: string): Promise<Claim<T>> {
  const now = Date.now();
  if (now - lastSweep > 10 * 60 * 1000) {
    lastSweep = now;
    await query(`delete from idempotency_keys where created_at < now() - make_interval(hours => $1)`, [IDEMPOTENCY_TTL_HOURS]).catch(() => {});
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const ins = await query<{ key: string }>(`insert into idempotency_keys (scope, key, args_hash) values ($1, $2, $3) on conflict (scope, key) do nothing returning key`, [scope, key, hash]);
    if (ins.length) return { kind: "new" };
    const rows = await query<{ args_hash: string; state: string; result: T | null }>(`select args_hash, state, result from idempotency_keys where scope = $1 and key = $2`, [scope, key]);
    const row = rows[0];
    if (!row) continue; // deleted between the two statements (a failure): try the insert again
    if (row.args_hash !== hash) throw new CapabilityError("idempotency_mismatch", `idempotency_key “${key}” was already used with different arguments.`, { details: { key } });
    if (row.state === "done" && row.result !== null) return { kind: "replay", result: row.result };
    // a `running` row this old is a call that died: take it over (one taker: the row's age is checked in the update)
    const taken = await query<{ key: string }>(`update idempotency_keys set created_at = now() where scope = $1 and key = $2 and state = 'running' and created_at < now() - make_interval(secs => $3) returning key`, [scope, key, STALE_RUNNING_MS / 1000]);
    if (taken.length) return { kind: "new" };
    throw new CapabilityError("busy", `A call with idempotency_key “${key}” is still running.`, { hint: "Retry after retry_after seconds to get its result.", retry_after: 2, details: { key } });
  }
  throw new CapabilityError("busy", "Could not claim the idempotency key; retry.", { retry_after: 1 });
}

export async function storeResult(scope: string, key: string, result: unknown): Promise<void> {
  await query(`update idempotency_keys set state = 'done', result = $3 where scope = $1 and key = $2`, [scope, key, JSON.stringify(result)]);
}

export async function releaseKey(scope: string, key: string): Promise<void> {
  await query(`delete from idempotency_keys where scope = $1 and key = $2 and state = 'running'`, [scope, key]).catch(() => {});
}
