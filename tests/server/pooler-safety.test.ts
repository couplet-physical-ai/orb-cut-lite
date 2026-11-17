/**
 * Transaction-mode pooler safety. The platform's DATABASE_URL is a TRANSACTION-MODE PgBouncer
 * shared with other apps (the first deploy failed with "unsupported startup parameter:
 * statement_timeout", 2026-11-17). Never session-level SET through it: session GUCs stay on the
 * pooled server connection after we disconnect and the next tenant inherits them. So:
 * - the pool and the migration connection send no server startup parameter;
 * - no session SET/RESET/DISCARD, session advisory lock, LISTEN/NOTIFY, named prepared statement,
 *   temp table or WITH HOLD cursor anywhere in server/ shared/ tests/ (BEGIN + SET LOCAL is fine);
 * - every migration can run inside the one migration transaction;
 * - with a database: migrate() is idempotent, serializes concurrent runs, rolls a failing run back
 *   whole, and neither it nor tx() leaves a session setting on any connection we can reach.
 * CI runs the whole suite through a transaction-mode PgBouncer (scripts/with-pgbouncer.mjs).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { connectOptions, DB_CONNECT_TIMEOUT_MS, DB_QUERY_TIMEOUT_MS, poolOptions } from "../../server/db";

const DB = !!process.env.DATABASE_URL;
const SELF_PATH = fileURLToPath(import.meta.url);
const ROOT = join(dirname(SELF_PATH), "..", "..");
const SELF = relative(ROOT, SELF_PATH);

/** the startup packet node-pg would send for these options (PG* env that adds to it cleared) */
function startupParams(opts: pg.ClientConfig): Record<string, string> {
  const saved: Record<string, string | undefined> = {};
  for (const k of ["PGOPTIONS", "PGAPPNAME", "PGREPLICATION"]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    return (new pg.Client(opts) as unknown as { getStartupConf(): Record<string, string> }).getStartupConf();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  }
}

const SERVER_PARAMS = ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout", "options", "search_path", "replication"];

describe("connection options", () => {
  const url = "postgresql://someone@pooler.example:5432/app";

  it("the pool sends only user and database at startup; its limits are client-side", () => {
    const o = poolOptions(url);
    for (const k of SERVER_PARAMS) expect(o, k).not.toHaveProperty(k);
    expect(Object.keys(startupParams(o)).sort()).toEqual(["database", "user"]);
    expect(o.query_timeout).toBe(DB_QUERY_TIMEOUT_MS);
    expect(o.connectionTimeoutMillis).toBe(DB_CONNECT_TIMEOUT_MS);
    // what the pool hands to each client it makes
    const pool = new pg.Pool(o);
    expect(Object.keys(startupParams(pool.options as pg.ClientConfig)).sort()).toEqual(["database", "user"]);
    void pool.end();
  });

  it("the migration connection sends only user and database at startup", () => {
    const o = connectOptions(url);
    for (const k of SERVER_PARAMS) expect(o, k).not.toHaveProperty(k);
    expect(Object.keys(startupParams(o)).sort()).toEqual(["database", "user"]);
  });
});

function sources(dir: string): string[] {
  return (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
    .filter((f) => /\.(ts|mts|js|mjs|svelte)$/.test(f) && !f.includes("node_modules"))
    .map((f) => join(dir, f))
    .filter((f) => f !== SELF);
}

/** [rule, pattern] pairs that break or leak through a transaction-mode pooler */
const CODE_RULES: [string, RegExp][] = [
  // SQL strings that start with a session statement ("set x = ..", "reset x", "discard all", ..)
  ["session SET", /[`"']\s*set\s+(session\s+)?(?!local\b|transaction\b|constraints\b)[a-z_][\w.]*\s*(=|to\b)/gi],
  ["session RESET", /[`"']\s*reset\s+(all|[a-z_][\w.]*)\s*[`"';]/gi],
  ["DISCARD", /[`"']\s*discard\s+(all|plans|sequences|temp|temporary)\b/gi],
  ["LISTEN/UNLISTEN/NOTIFY", /[`"']\s*(listen|unlisten|notify)\s+("[^"]+"|[a-z_]\w*|\*)\s*[`"';,]/gi],
  ["PREPARE/DEALLOCATE", /[`"']\s*(prepare\s+\w+\s*(\(|as\b)|deallocate\s+(prepare\s+)?(all|\w+)\s*[`"';])/gi],
  // ... or one right after BEGIN; in a multi-statement string
  ["session SET after BEGIN", /\bbegin\s*;\s*(set|reset)\s+(?!local\b|transaction\b|constraints\b)/gi],
  ["session advisory lock", /pg_(try_)?advisory_(lock|unlock|lock_shared|unlock_shared|unlock_all)\s*\(/gi],
  ["set_config(.., .., false) (session)", /set_config\s*\([^)]*,\s*false\s*\)/gi],
  ["temp table", /create\s+(temp|temporary)\s+table/gi],
  ["WITH HOLD cursor", /\bcursor\s+with\s+hold\b/gi],
  ["named prepared statement", /\.query(?:<[^>]*>)?\(\s*\{[^}]*\bname\s*:/g],
];

describe("no session state through the pooler", () => {
  it("server/, shared/, cli/ and tests/ use no session-level SQL", () => {
    const hits: string[] = [];
    for (const file of ["server", "shared", "cli", "tests"].flatMap(sources)) {
      const text = readFileSync(join(ROOT, file), "utf8");
      for (const [rule, re] of CODE_RULES) {
        for (const m of text.matchAll(re)) hits.push(`${file}:${text.slice(0, m.index).split("\n").length} ${rule}: ${m[0].trim()}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("the rules catch what they are for", () => {
    const bad = [
      `await c.query("set statement_timeout = 0")`,
      "await c.query(`reset statement_timeout`)",
      `q("SET search_path TO app")`,
      `q("discard all")`,
      `q("listen jobs")`,
      `q("notify jobs, 'x'")`,
      `q("prepare get_cut (uuid) as select 1")`,
      `q("set session statement_timeout to 0")`,
      `q("BEGIN; SET statement_timeout = 0")`,
      `q("select pg_advisory_lock($1)")`,
      `q("select pg_try_advisory_lock(1)")`,
      `q("select pg_advisory_unlock($1)")`,
      `q("select set_config('statement_timeout', '0', false)")`,
      `q("create temp table t (x int)")`,
      `q("declare c cursor with hold for select 1")`,
      `client.query({ name: "get-cut", text: "select 1" })`,
    ];
    for (const s of bad) expect(CODE_RULES.some(([, re]) => new RegExp(re.source, re.flags).test(s)), s).toBe(true);
    const fine = [
      `q("BEGIN; SET LOCAL statement_timeout = 25000")`,
      `q("set local lock_timeout = '5s'")`,
      `q("set transaction isolation level serializable")`,
      `q("update media set owner = null where id = $1")`,
      `q("select pg_advisory_xact_lock($1)")`,
      `q("select set_config('statement_timeout', '0', true)")`,
      `const s = new Set(["a"])`,
      "said.push(`set scene ${name} to ${at}`)",
      `help: "listen on this port"`,
      `log("reset the timer")`,
    ];
    for (const s of fine) expect(CODE_RULES.some(([, re]) => new RegExp(re.source, re.flags).test(s)), s).toBe(false);
  });
});

/** what cannot run inside the one migration transaction, or leaks through the pooler */
const MIGRATION_RULES: [string, RegExp][] = [
  ["CONCURRENTLY (not in a transaction)", /\bconcurrently\b/i],
  ["VACUUM (not in a transaction)", /\bvacuum\b/i],
  ["own BEGIN/COMMIT/ROLLBACK (migrate.ts owns the transaction)", /^\s*(begin|commit|rollback|end|start\s+transaction|abort)\b/im],
  ["ALTER TYPE .. ADD VALUE (unusable in the same transaction; use text + check)", /\badd\s+value\b/i],
  ["CREATE/DROP DATABASE, ALTER SYSTEM", /\b(create|drop)\s+database\b|\balter\s+system\b/i],
  ["session SET/RESET/DISCARD/LISTEN", /^\s*(set|reset|discard|listen|notify)\s+(?!local\b|transaction\b|constraints\b)/im],
  ["session advisory lock", /pg_(try_)?advisory_(lock|unlock)/i],
  ["ALTER DATABASE/ROLE .. SET (changes every session, other apps' too)", /\balter\s+(database|role|user)\b[^;]*\bset\b/i],
];

describe("migrations run inside one transaction", () => {
  it("every migrations/*.sql is transaction- and pooler-safe", () => {
    const dir = join(ROOT, "migrations");
    const hits: string[] = [];
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql"))) {
      const sql = readFileSync(join(dir, f), "utf8").replace(/--.*$/gm, "");
      for (const [rule, re] of MIGRATION_RULES) if (re.test(sql)) hits.push(`${f}: ${rule}`);
    }
    expect(hits).toEqual([]);
  });
});

describe.skipIf(!DB)("through the database (and the pooler when DATABASE_URL is one)", () => {
  const tag = `p${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const dirs: string[] = [];
  const migrationsDir = (files: Record<string, string>): string => {
    const d = mkdtempSync(join(tmpdir(), "ocl-migrate-"));
    dirs.push(d);
    for (const [name, sql] of Object.entries(files)) writeFileSync(join(d, name), sql);
    return d;
  };
  const okFile = `9000_pooler_ok_${tag}.sql`;
  const badFile = `9001_pooler_bad_${tag}.sql`;

  afterAll(async () => {
    const { query, closeDb } = await import("../../server/db");
    await query(`drop table if exists pooler_ok_${tag}, pooler_bad_${tag}`).catch(() => {});
    await query("delete from schema_migrations where name = any($1)", [[okFile, badFile]]).catch(() => {});
    await closeDb();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  /** session-level settings on the backend this connection lands on (pooler-tracked ones aside) */
  const SESSION_SETTINGS = `select name, setting from pg_settings where source = 'session'
    and lower(name) <> all(array['application_name', 'client_encoding', 'datestyle', 'timezone', 'standard_conforming_strings', 'intervalstyle'])`;

  it("migrate() is idempotent, and concurrent runs apply a file exactly once", async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    expect((await migrate({ log: () => {} })).applied).toEqual([]);
    const dir = migrationsDir({ [okFile]: `create table pooler_ok_${tag} (id int primary key);\ninsert into pooler_ok_${tag} values (1);\n` });
    const runs = await Promise.all([1, 2, 3, 4].map(() => migrate({ dir, log: () => {} })));
    expect(runs.flatMap((r) => r.applied)).toEqual([okFile]);
    expect(runs.filter((r) => r.skipped.includes(okFile))).toHaveLength(3);
    const { query } = await import("../../server/db");
    expect(await query(`select id from pooler_ok_${tag}`)).toEqual([{ id: 1 }]);
  });

  it("a failing migration rolls the whole run back", async () => {
    const { migrate } = await import("../../server/migrate");
    const { query } = await import("../../server/db");
    await query("delete from schema_migrations where name = $1", [okFile]);
    await query(`drop table if exists pooler_ok_${tag}`);
    const dir = migrationsDir({
      [okFile]: `create table pooler_ok_${tag} (id int primary key);\n`,
      [badFile]: `create table pooler_bad_${tag} (id int);\nselect 1 / 0;\n`,
    });
    await expect(migrate({ dir, log: () => {} })).rejects.toThrow(`migration ${badFile} failed: division by zero`);
    const [row] = await query<{ ok: string | null; bad: string | null }>(`select to_regclass('pooler_ok_${tag}')::text as ok, to_regclass('pooler_bad_${tag}')::text as bad`);
    expect(row).toEqual({ ok: null, bad: null });
    expect(await query("select name from schema_migrations where name = any($1)", [[okFile, badFile]])).toEqual([]);
  });

  it("tx() limits its statements with SET LOCAL, which ends with the transaction", async () => {
    const { getPool, query, tx } = await import("../../server/db");
    const inside = await tx(async (q) => (await q.query<{ t: string }>("select current_setting('statement_timeout') as t")).rows[0].t);
    expect(inside).toBe("25s");
    // the pool's next query (on the same connection when nothing else is running) is back to the default
    for (let i = 0; i < 3; i++) {
      const [s] = await query<{ setting: string; reset_val: string }>("select setting, reset_val from pg_settings where name = 'statement_timeout'", [], getPool());
      expect(s.setting).toBe(s.reset_val);
    }
  });

  it("no session setting is left on the connections we reach after migrate() and tx()", async () => {
    const { migrate } = await import("../../server/migrate");
    const { tx } = await import("../../server/db");
    await migrate({ log: () => {} });
    await tx(async (q) => q.query("select 1"));
    for (let i = 0; i < 10; i++) {
      const c = new pg.Client(connectOptions(process.env.DATABASE_URL!));
      await c.connect();
      try {
        expect((await c.query(SESSION_SETTINGS)).rows).toEqual([]);
      } finally {
        await c.end();
      }
    }
  });
});
