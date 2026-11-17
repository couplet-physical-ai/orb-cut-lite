/**
 * Apply migrations/*.sql in name order, once each. Idempotent and safe to run concurrently:
 * a session advisory lock serializes runners, `schema_migrations` records what ran, and each
 * file runs in its own transaction. `node dist/server/migrate.js` (platform pre-start hook),
 * `npm run migrate:dev` locally, and the server on start (MIGRATE_ON_START, default on).
 *
 * Files are plain SQL named NNNN_name.sql; each wave adds its own file and never edits another's.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "./config";
import { closeDb, getPool } from "./db";

/** arbitrary constant: pg_advisory_lock key for migrations */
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
  const client = await getPool().connect();
  const result: MigrateResult = { applied: [], skipped: [] };
  try {
    // the pool's 30 s statement_timeout (server/db.ts) is for app queries: waiting for another
    // runner's lock or a long DDL must not fail a migration
    await client.query("set statement_timeout = 0");
    await client.query("select pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(`create table if not exists schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )`);
    const done = new Set((await client.query<{ name: string }>("select name from schema_migrations")).rows.map((r) => r.name));
    for (const file of migrationFiles(dir)) {
      if (done.has(file)) {
        result.skipped.push(file);
        continue;
      }
      const sql = readFileSync(join(dir, file), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`migration ${file} failed: ${(err as Error).message}`, { cause: err });
      }
      result.applied.push(file);
      log(`applied ${file}`);
    }
    if (!result.applied.length) log(`up to date (${result.skipped.length} applied before)`);
    return result;
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    // back to the pool's default before the connection is reused
    await client.query("reset statement_timeout").catch(() => {});
    client.release();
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
