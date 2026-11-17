// Run a command (default `vitest run`) with DATABASE_URL pointing at a throwaway TRANSACTION-MODE
// PgBouncer in front of the real DATABASE_URL: the platform's DATABASE_URL is such a pooler, and
// what works on a direct connection can fail there ("unsupported startup parameter") or leak
// session state into other apps (server/db.ts). CI runs the suite this way (`npm run test:pooled`).
//
//   DATABASE_URL=postgresql://u:pw@host:5432/db node scripts/with-pgbouncer.mjs [cmd args...]
//
// PgBouncer is `pgbouncer` on PATH (or /usr/sbin, or $PGBOUNCER): `brew install pgbouncer`, or
// the apt package in CI. Configured like the platform's: pool_mode transaction, no
// ignore_startup_parameters (an untracked startup parameter fails the connection), no reset query
// between clients, and a small pool (OCL_PGBOUNCER_POOL_SIZE, default 5) so server connections
// are really shared. It gets its own temp dir and a free port on 127.0.0.1, runs in the
// foreground as this script's child (as `nobody` when we are root: pgbouncer refuses root), and
// is stopped by its pid, its dir removed, when the command ends. Without DATABASE_URL the command
// runs as is (the DB tests skip). Native only: never a container.
import { spawn } from "node:child_process";
import { chmodSync, chownSync, createWriteStream, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import pg from "pg";

const say = (m) => console.error(`[with-pgbouncer] ${m}`);
const cmd = process.argv.slice(2);
if (!cmd.length) cmd.push("vitest", "run");

/** run argv with inherited stdio; resolves the exit code */
function run(argv, env) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: "inherit", env });
    const forward = (sig) => child.kill(sig);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    child.on("error", (err) => {
      say(`${argv[0]}: ${err.message}`);
      resolve(127);
    });
    child.on("exit", (code, signal) => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      if (signal) say(`${argv[0]} ended by ${signal}`);
      resolve(code ?? 1);
    });
  });
}

const upstream = process.env.DATABASE_URL;
if (!upstream) {
  say("DATABASE_URL is not set: running without a pooler");
  process.exit(await run(cmd, process.env));
}

function findPgbouncer() {
  if (process.env.PGBOUNCER) return process.env.PGBOUNCER;
  const dirs = [...(process.env.PATH ?? "").split(delimiter), "/usr/sbin", "/usr/local/sbin", "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of dirs) if (dir && existsSync(join(dir, "pgbouncer"))) return join(dir, "pgbouncer");
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** uid/gid of a user from /etc/passwd (null when absent) */
function passwdEntry(name) {
  try {
    for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
      const f = line.split(":");
      if (f[0] === name) return { uid: Number(f[2]), gid: Number(f[3]) };
    }
  } catch {
    /* no /etc/passwd */
  }
  return null;
}

const bin = findPgbouncer();
if (!bin) {
  say("pgbouncer not found (PATH, /usr/sbin, $PGBOUNCER): brew install pgbouncer / apt install pgbouncer");
  process.exit(1);
}

const u = new URL(upstream);
const host = u.hostname.replace(/^\[|\]$/g, "") || "127.0.0.1";
const port = u.port || "5432";
const user = decodeURIComponent(u.username) || process.env.PGUSER || userInfo().username;
const password = decodeURIComponent(u.password) || process.env.PGPASSWORD || "";
const database = decodeURIComponent(u.pathname.replace(/^\//, "")) || user;
const sslmode = u.searchParams.get("sslmode") || "prefer";
const poolSize = Number(process.env.OCL_PGBOUNCER_POOL_SIZE) > 0 ? Number(process.env.OCL_PGBOUNCER_POOL_SIZE) : 5;
const listen = await freePort();

// connection-string values in single quotes ('' escapes one); userlist values in double quotes
const cq = (v) => `'${String(v).replace(/'/g, "''")}'`;
const uq = (v) => `"${String(v).replace(/"/g, '""')}"`;
const dir = mkdtempSync(join(tmpdir(), "ocl-pgbouncer-"));
const ini = join(dir, "pgbouncer.ini");
const users = join(dir, "userlist.txt");
writeFileSync(
  ini,
  [
    "[databases]",
    `* = host=${cq(host)} port=${cq(port)} user=${cq(user)}${password ? ` password=${cq(password)}` : ""}`,
    "",
    "[pgbouncer]",
    "listen_addr = 127.0.0.1",
    `listen_port = ${listen}`,
    "unix_socket_dir =",
    "auth_type = trust",
    `auth_file = ${users}`,
    `admin_users = ${user}`,
    "pool_mode = transaction",
    `default_pool_size = ${poolSize}`,
    "min_pool_size = 0",
    "reserve_pool_size = 0",
    "max_client_conn = 1000",
    "ignore_startup_parameters =",
    `server_tls_sslmode = ${sslmode}`,
    "",
  ].join("\n"),
  { mode: 0o600 },
);
writeFileSync(users, `${uq(user)} ""\n`, { mode: 0o600 });
const args = [];
if (process.getuid?.() === 0) {
  // pgbouncer refuses to run as root: it switches to nobody, which must read its files
  const nobody = passwdEntry("nobody");
  if (!nobody) {
    say("running as root and there is no `nobody` user for pgbouncer");
    process.exit(1);
  }
  for (const f of [dir, ini, users]) chownSync(f, nobody.uid, nobody.gid);
  chmodSync(dir, 0o700);
  args.push("-u", "nobody");
}
args.push(ini);

const logPath = join(dir, "pgbouncer.log");
const log = createWriteStream(logPath);
const bouncer = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
bouncer.stdout.pipe(log, { end: false });
bouncer.stderr.pipe(log, { end: false });
let exited = null;
const gone = new Promise((resolve) =>
  bouncer.on("exit", (code, signal) => {
    exited = { code, signal };
    resolve();
  }),
);
bouncer.on("error", (err) => {
  exited = { code: 127, signal: null };
  say(`${bin}: ${err.message}`);
});

const pooled = `postgresql://${encodeURIComponent(user)}@127.0.0.1:${listen}/${encodeURIComponent(database)}`;
const adminUrl = `postgresql://${encodeURIComponent(user)}@127.0.0.1:${listen}/pgbouncer`;
const logText = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");

let code;
try {
  // ready once a query goes through it to the real database
  const t0 = Date.now();
  for (;;) {
    if (exited) throw new Error(`pgbouncer exited (${exited.code ?? exited.signal}) before it was ready`);
    const c = new pg.Client({ connectionString: pooled, connectionTimeoutMillis: 2000 });
    c.on("error", () => {});
    try {
      await c.connect();
      await c.query("select 1");
      await c.end();
      break;
    } catch (err) {
      await c.end().catch(() => {});
      if (Date.now() - t0 > 30_000) throw new Error(`pgbouncer not ready after 30 s: ${err.message}`, { cause: err });
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  say(`pgbouncer ${bouncer.pid} (transaction mode, pool ${poolSize}) on 127.0.0.1:${listen} -> ${host}:${port}/${database}`);
  code = await run(cmd, { ...process.env, DATABASE_URL: pooled });
  // what went through it (admin console: simple protocol only)
  const a = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 2000 });
  a.on("error", () => {});
  try {
    await a.connect();
    const s = (await a.query("SHOW STATS")).rows.find((r) => r.database === database);
    if (s) say(`through pgbouncer: ${s.total_xact_count} transactions, ${s.total_query_count} queries`);
  } catch (err) {
    say(`stats: ${err.message}`);
  } finally {
    await a.end().catch(() => {});
  }
  const refused = logText().match(/unsupported startup parameter[^\n]*/g);
  if (refused) say(`pgbouncer refused startup parameters: ${[...new Set(refused)].join("; ")}`);
} catch (err) {
  say(err.message);
  say(`pgbouncer log:\n${logText().slice(-4000)}`);
  code = 1;
} finally {
  if (!exited) {
    // SIGINT: "safe shutdown" in every version (1.23+ made SIGTERM wait for clients to leave)
    bouncer.kill("SIGINT");
    const killer = setTimeout(() => bouncer.kill("SIGKILL"), 10_000);
    await gone;
    clearTimeout(killer);
  }
  log.end();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code ?? 1);
