/**
 * Apply migrations/*.sql in name order, once each. `node dist/server/migrate.js` (platform
 * pre-start hook), `npm run migrate:dev` locally, and the server on start (MIGRATE_ON_START,
 * default on).
 *
 * A run is ONE transaction on its own connection, which makes it idempotent, safe to run
 * concurrently and safe through the platform's transaction-mode PgBouncer (server/db.ts):
 *   BEGIN; SET LOCAL statement_timeout = 0; select pg_advisory_xact_lock(KEY);
 *   create table if not exists schema_migrations ...; <every file it does not list, recorded>;
 *   COMMIT
 * Concurrent runners queue on the transaction-level advisory lock and then find the files already
 * recorded. The lock and the timeout end with the transaction (a transaction stays on one server
 * connection), so nothing outlives the run on a pooled connection: no session SET, no session
 * lock. A failing file rolls the whole run back: the database keeps the schema it had.
 *
 * Files are plain SQL named NNNN_name.sql; each wave adds its own file and never edits another's.
 * They run inside that transaction, so: no BEGIN/COMMIT, no CREATE INDEX CONCURRENTLY, no VACUUM,
 * no ALTER TYPE ... ADD VALUE (use text + a check constraint), no session SET
 * (tests/server/pooler-safety.test.ts checks them).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { config } from "./config";
import { closeDb, connectOptions } from "./db";

/** arbitrary constant: pg_advisory_xact_lock key for migrations */
const LOCK_KEY = 7_331_204_917;

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

export function migrationFiles(dir = config.migrationsDir): string[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_[\w.-]+\.sql$/.test(f))
    .sort();
}

export async function migrate(opts: { dir?: string; log?: (msg: string) => void } = {}): Promise<MigrateResult> {
  const dir = opts.dir ?? config.migrationsDir;
  const log = opts.log ?? ((m: string) => console.log(`[migrate] ${m}`));
  const files = migrationFiles(dir);
  if (!config.databaseUrl) throw new Error("DATABASE_URL is not set");
  // its own connection, not the app pool: the pool's client-side query_timeout (30 s) must not
  // cut off a wait for another runner's lock or a long DDL. No startup parameters (server/db.ts).
  const client = new pg.Client(connectOptions(config.databaseUrl));
  client.on("error", (err) => console.error(`[migrate] connection error: ${err.message}`));
  await client.connect();
  const result: MigrateResult = { applied: [], skipped: [] };
  try {
    await client.query("BEGIN");
    try {
      // lock waits and DDL must not fail on a role or database default; this transaction only
      await client.query("SET LOCAL statement_timeout = 0");
      await client.query("select pg_advisory_xact_lock($1)", [LOCK_KEY]);
      await client.query(`create table if not exists schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )`);
      const done = new Set((await client.query<{ name: string }>("select name from schema_migrations")).rows.map((r) => r.name));
      for (const file of files) {
        if (done.has(file)) {
          result.skipped.push(file);
          continue;
        }
        const sql = readFileSync(join(dir, file), "utf8");
        try {
          await client.query(sql);
        } catch (err) {
          throw new Error(`migration ${file} failed: ${(err as Error).message}`, { cause: err });
        }
        await client.query("insert into schema_migrations (name) values ($1)", [file]);
        result.applied.push(file);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
    for (const file of result.applied) log(`applied ${file}`);
    if (!result.applied.length) log(`up to date (${result.skipped.length} applied before)`);
    return result;
  } finally {
    await client.end().catch(() => {});
  }
}

// CLI: `node dist/server/migrate.js` / `tsx server/migrate.ts`. The name check matters: the
// server bundle (dist/server/index.js) inlines this module, and there import.meta.url is the
// entry file too.
const entry = process.argv[1] ?? "";
const isMain = /migrate\.(?:ts|js|mjs)$/.test(entry) && import.meta.url === pathToFileURL(entry).href;
if (isMain) {
  migrate()
    .then(() => closeDb())
    .then(() => process.exit(0))
    .catch(async (err) => {
      console.error(`[migrate] ${(err as Error).message}`);
      await closeDb().catch(() => {});
      process.exit(1);
    });
}
