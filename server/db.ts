/**
 * Postgres: one lazy pg Pool (DATABASE_URL) and small helpers. Native Postgres only.
 *
 *   const cut = await maybeOne<CutRow>("select * from cuts where id = $1", [id]);
 *   await tx(async (q) => { await q.query(...); await q.query(...); });
 *
 * The platform's DATABASE_URL is a TRANSACTION-MODE PgBouncer shared with other apps, not Postgres
 * itself. Through it every statement outside an explicit transaction may run on a different server
 * connection, and a server connection serves other apps' clients next. So:
 * - no server startup parameters (`statement_timeout`, `lock_timeout`, `options=-c ...`,
 *   `search_path`, ...): the pooler refuses the connection ("unsupported startup parameter");
 * - never a session `SET` / `RESET` / `DISCARD`, session advisory lock, LISTEN, named prepared
 *   statement, temp table or WITH HOLD cursor: they stay on the pooled server connection after we
 *   let go of it (another app inherits our GUCs) or vanish between our own statements;
 * - work that needs one backend (row locks, several statements that must see each other) goes in
 *   `tx()`: a transaction stays on one server connection until COMMIT/ROLLBACK. Server settings
 *   go there too, as `SET LOCAL` (ends with the transaction).
 * tests/server/pooler-safety.test.ts guards these rules.
 *
 * Timeouts: a connection attempt gives up after 10 s (`connectionTimeoutMillis`) and the client
 * gives up on any query after 30 s (`query_timeout`, client-side: the pooled connection is then
 * dropped, never reused). Inside `tx()` Postgres itself cancels a statement after 25 s
 * (`SET LOCAL statement_timeout`), before the client gives up, so a stuck `for update` frees its
 * locks and the connection comes back clean. Nothing the app does legitimately takes that long
 * (row reads/writes, one Y.Doc state of at most 32 MB, `for update` on one cut row, `skip locked`
 * queue claims). Migrations use their own connection without these limits (server/migrate.ts).
 */
import pg from "pg";
import { config } from "./config";

export type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;

let pool: pg.Pool | null = null;

/** give up on a connection attempt after this long */
export const DB_CONNECT_TIMEOUT_MS = 10_000;
/** the client gives up on any query after this long (node-pg `query_timeout`, client-side) */
export const DB_QUERY_TIMEOUT_MS = 30_000;
/** inside `tx()`: Postgres cancels a statement after this long (`SET LOCAL`); below the client's limit */
export const DB_TX_STATEMENT_TIMEOUT_MS = 25_000;

export function dbConfigured(): boolean {
  return !!config.databaseUrl;
}

/**
 * Options of one connection (server/migrate.ts) and the base of the pool's. Client-side settings
 * only: nothing here may become a server startup parameter (`statement_timeout`, `lock_timeout`,
 * `idle_in_transaction_session_timeout`, `options`, ...): see the header.
 */
export function connectOptions(connectionString: string): pg.ClientConfig {
  return { connectionString, connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS };
}

/** the app pool's options: `connectOptions` plus the pool size and the client-side query limit */
export function poolOptions(connectionString: string): pg.PoolConfig {
  return { ...connectOptions(connectionString), max: 10, idleTimeoutMillis: 30_000, query_timeout: DB_QUERY_TIMEOUT_MS };
}

export function getPool(): pg.Pool {
  if (!pool) {
    if (!config.databaseUrl) throw new Error("DATABASE_URL is not set");
    pool = new pg.Pool(poolOptions(config.databaseUrl));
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

/** node-pg's error when `query_timeout` passes: the query may still be running on the server */
function clientTimedOut(err: unknown): boolean {
  return err instanceof Error && err.message === "Query read timeout";
}

/**
 * Run `fn` in a transaction (BEGIN/COMMIT, ROLLBACK on throw) on one connection: the only place
 * for statements that must share a backend (see the header). Statements in it are cancelled by
 * Postgres after `DB_TX_STATEMENT_TIMEOUT_MS` (`SET LOCAL`: this transaction only).
 */
export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  // set when the connection must not go back to the pool: dropping it ends the transaction
  let broken: Error | undefined;
  try {
    // one round trip; SET LOCAL ends with the transaction, never a session SET
    await client.query(`BEGIN; SET LOCAL statement_timeout = ${DB_TX_STATEMENT_TIMEOUT_MS}`);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    // after a client-side timeout the server may still be busy with the statement: a ROLLBACK
    // would queue behind it, so drop the connection instead (the server rolls back)
    if (clientTimedOut(err)) broken = err as Error;
    else await client.query("ROLLBACK").catch((e: Error) => (broken = e));
    throw err;
  } finally {
    client.release(broken);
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
