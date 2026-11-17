/**
 * Postgres: one lazy pg Pool (DATABASE_URL) and small helpers. Native Postgres only.
 *
 *   const cut = await maybeOne<CutRow>("select * from cuts where id = $1", [id]);
 *   await tx(async (q) => { await q.query(...); await q.query(...); });
 */
import pg from "pg";
import { config } from "./config";

export type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;

let pool: pg.Pool | null = null;

export function dbConfigured(): boolean {
  return !!config.databaseUrl;
}

export function getPool(): pg.Pool {
  if (!pool) {
    if (!config.databaseUrl) throw new Error("DATABASE_URL is not set");
    pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10, idleTimeoutMillis: 30_000 });
    pool.on("error", (err) => console.error("[db] idle client error:", err.message));
  }
  return pool;
}

/** rows of a query */
export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = [], q: Queryable = getPool()): Promise<T[]> {
  const r = await q.query<T>(sql, params as unknown[]);
  return r.rows;
}

/** the first row or null */
export async function maybeOne<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = [], q: Queryable = getPool()): Promise<T | null> {
  const rows = await query<T>(sql, params, q);
  return rows[0] ?? null;
}

/** exactly one row (throws when none) */
export async function one<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = [], q: Queryable = getPool()): Promise<T> {
  const row = await maybeOne<T>(sql, params, q);
  if (!row) throw new Error("expected a row");
  return row;
}

/** run `fn` in a transaction (BEGIN/COMMIT, ROLLBACK on throw) */
export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** true when the database answers */
export async function dbHealthy(): Promise<boolean> {
  if (!dbConfigured()) return false;
  try {
    await getPool().query("select 1");
    return true;
  } catch {
    return false;
  }
}

export async function closeDb(): Promise<void> {
  const p = pool;
  pool = null;
  if (p) await p.end();
}

/** timestamptz -> ISO string (null-safe) */
export function iso(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}
