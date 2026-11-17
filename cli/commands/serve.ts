/**
 * serve: run the whole editor on this machine from the installed package (built server + web +
 * renderer + migrations), for solo/offline work or a session on the local network. Native
 * PostgreSQL only (never Docker): the database is created on first run. Media and scratch space
 * live in the user's data folder. Identity is the local single-user one (`NODE_ENV=development`:
 * the server takes `?as=` / `x-dev-user`); `--lan` binds every interface so guests join as
 * themselves with `?as=their@email`.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { bool, str, type Command } from "../command";
import type { Ctx } from "../context";
import { checkFfmpeg, checkInstall, checkNode, checkPython, createDatabase, databaseName, pgFix, portFree, probePostgres, redactUrl, type Check } from "../doctor";
import { CliError, UsageError } from "../http";
import { packageRoot } from "../root";
import { VERSION } from "../version";

export const DEFAULT_PORT = 8790;
export const DEFAULT_DATABASE_URL = "postgresql://localhost:5432/orb_cut_lite";

/** ~/Library/Application Support/Orb Cut Lite (macOS), $XDG_DATA_HOME/orb-cut-lite (else) */
export function defaultDataDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const home = env.HOME?.trim() || homedir();
  if (platform === "darwin") return join(home, "Library", "Application Support", "Orb Cut Lite");
  return join(env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"), "orb-cut-lite");
}

/** the person `ocl serve` acts as: --user, else git's user.email, else $USER@localhost */
export function defaultUser(env: NodeJS.ProcessEnv): string {
  try {
    const e = execFileSync("git", ["config", "--get", "user.email"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (/^[^@\s]+@[^@\s]+$/.test(e)) return e.toLowerCase();
  } catch {}
  return `${(env.USER || env.LOGNAME || "me").toLowerCase()}@localhost`;
}

export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) out.push(a.address);
  }
  return out;
}

export interface ServeOptions {
  root: string;
  port: number;
  lan: boolean;
  user: string;
  databaseUrl: string;
  dataDir: string;
  python: string | null;
  ffmpeg: string | null;
}

/** env vars a parent shell may carry that must not leak into a local editor (cloud storage, SSO, another app's DB) */
const STRIP = /^(DATABASE_URL|S3_[A-Z_]+|EXOWATT_AUTH_[A-Z_]+|EXOWATT_APP_HOSTNAMES|DEV_USER_EMAIL|MIGRATE_ON_START|WEB_DIR|MIGRATIONS_DIR|RENDERER_DIR|STORAGE_DIR|WORK_DIR|APP_BASE_URL|HOST|PORT|NODE_ENV|APP_VERSION)$/;

/** the server's environment (pure, for tests): LLM_* / ANTHROPIC_* / BINGO_API_KEY pass through */
export function serveEnv(base: NodeJS.ProcessEnv, o: ServeOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!STRIP.test(k)) env[k] = v;
  const domain = o.user.split("@")[1]?.toLowerCase();
  Object.assign(env, {
    NODE_ENV: "development",
    APP_VERSION: VERSION,
    HOST: o.lan ? "0.0.0.0" : "127.0.0.1",
    PORT: String(o.port),
    APP_BASE_URL: `http://${o.lan ? (lanAddresses()[0] ?? "127.0.0.1") : "127.0.0.1"}:${o.port}`,
    DATABASE_URL: o.databaseUrl,
    MIGRATE_ON_START: "1",
    STORAGE_DIR: join(o.dataDir, "storage"),
    WORK_DIR: join(o.dataDir, "work"),
    WEB_DIR: join(o.root, "dist", "web"),
    MIGRATIONS_DIR: join(o.root, "migrations"),
    RENDERER_DIR: join(o.root, "renderer"),
    EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS: [...new Set(["exowatt.com", ...(domain && domain !== "localhost" ? [domain] : [])])].join(","),
  });
  // single user: requests without ?as= are this person. On the LAN everyone picks themselves.
  if (!o.lan) env.DEV_USER_EMAIL = o.user;
  if (o.python) env.OCL_PYTHON = o.python;
  if (o.ffmpeg) env.ORB_FFMPEG = o.ffmpeg;
  return env;
}

export function agentConfigured(env: NodeJS.ProcessEnv): string | null {
  if (env.ANTHROPIC_API_KEY?.trim()) return env.ANTHROPIC_BASE_URL?.trim() || "Anthropic API";
  if (env.LLM_GATEWAY_URL?.trim() && env.LLM_API_KEY?.trim()) return env.LLM_GATEWAY_URL.trim();
  return null;
}

function mark(ctx: Ctx, c: Check): string {
  const e = ctx.out.ec;
  const tag = c.level === "ok" ? e.green("✓") : c.level === "warn" ? e.yellow("!") : e.red("✗");
  return `  ${tag} ${c.name.padEnd(9)} ${c.detail}${c.fix && c.level !== "ok" ? `\n${" ".repeat(14)}${e.dim(`fix: ${c.fix}`)}` : ""}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const serve: Command = {
  name: "serve",
  summary: "Run the whole editor locally (native PostgreSQL, your data folder)",
  usage: "ocl serve [--port 8790] [--database-url URL] [--user EMAIL] [--lan] [--data-dir DIR] [--no-open] [--check]",
  details: [
    `Database: ${DEFAULT_DATABASE_URL} unless --database-url (or ORB_CUT_LITE_DATABASE_URL); created on first`,
    "run. Never Docker: install PostgreSQL natively (macOS: brew install postgresql@17 && brew services start postgresql@17).",
    `Media and scratch files: ${defaultDataDir(process.env)} (--data-dir).`,
    "You are --user (default: git config user.email). --lan listens on every interface so people on your",
    "network join at http://<your-ip>:PORT/?as=their@email (anyone who can reach it can claim any name).",
    "The agent works when LLM_GATEWAY_URL + LLM_API_KEY (or ANTHROPIC_API_KEY) are set in the environment.",
    "--check only checks this machine (exit 1 when something required is missing; PostgreSQL is reported).",
  ].join("\n"),
  options: {
    port: { type: "string", short: "p", arg: "<port>", help: `port (default ${DEFAULT_PORT})` },
    "database-url": { type: "string", arg: "<url>", help: `PostgreSQL URL (default ${DEFAULT_DATABASE_URL})` },
    user: { type: "string", arg: "<email>", help: "who you are in the editor (default: git config user.email)" },
    lan: { type: "boolean", help: "listen on the local network; guests join with ?as=their@email" },
    "data-dir": { type: "string", arg: "<dir>", help: "where media and scratch files go" },
    "no-open": { type: "boolean", help: "don't open the browser" },
    check: { type: "boolean", help: "check this machine and exit" },
  },
  async run(ctx, args) {
    const env = ctx.env;
    const port = Number(str(args, "port") ?? env.ORB_CUT_LITE_PORT ?? DEFAULT_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError("--port is 1..65535");
    const lan = bool(args, "lan");
    const user = (str(args, "user") ?? env.ORB_CUT_LITE_USER ?? defaultUser(env)).trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(user)) throw new UsageError(`--user must be an email address, got “${user}”`);
    const databaseUrl = (str(args, "database-url") ?? env.ORB_CUT_LITE_DATABASE_URL ?? DEFAULT_DATABASE_URL).trim();
    try {
      databaseName(databaseUrl);
    } catch (err) {
      throw new UsageError(`--database-url: ${(err as Error).message}`);
    }
    const dataDir = str(args, "data-dir") ?? env.ORB_CUT_LITE_DATA_DIR ?? defaultDataDir(env);
    const root = packageRoot(env);

    // ---- checks
    const checks: Check[] = [checkInstall(root), checkNode()];
    const ff = await checkFfmpeg(env);
    checks.push(...ff.checks);
    const py = await checkPython(env, ff.drawtext);
    checks.push(...py.checks);
    const pgp = await probePostgres(databaseUrl);
    const pgCheck: Check =
      pgp.state === "ok"
        ? { name: "postgres", level: "ok", detail: `${pgp.detail} (${redactUrl(databaseUrl)})` }
        : pgp.state === "missing-db"
          ? { name: "postgres", level: "ok", detail: `${redactUrl(databaseUrl)}: ${pgp.detail}` }
          : { name: "postgres", level: bool(args, "check") ? "warn" : "fail", detail: `${redactUrl(databaseUrl)}: ${pgp.detail}`, fix: pgp.state === "auth" ? "pass --database-url with a role that can log in" : pgFix() };
    checks.push(pgCheck);
    const host = lan ? "0.0.0.0" : "127.0.0.1";
    const free = await portFree(port, host);
    checks.push(free ? { name: "port", level: "ok", detail: `${host}:${port}` } : { name: "port", level: bool(args, "check") ? "warn" : "fail", detail: `${host}:${port} is in use (another ocl serve?)`, fix: "stop it, or pass --port" });
    const agent = agentConfigured(env);
    checks.push(agent ? { name: "agent", level: "ok", detail: `LLM via ${agent}` } : { name: "agent", level: "warn", detail: "off: no LLM_GATEWAY_URL + LLM_API_KEY or ANTHROPIC_API_KEY in the environment", fix: "export them before ocl serve to use the Agent panel" });

    const failed = checks.filter((c) => c.level === "fail");
    if (bool(args, "check")) {
      if (ctx.flags.json) ctx.out.json({ version: VERSION, root, ok: !failed.length, checks });
      else {
        ctx.out.line(`orb-cut-lite ${VERSION}: ${failed.length ? ctx.out.c.red("not ready") : ctx.out.c.green("ready to serve")}`);
        for (const c of checks) ctx.out.line(mark(ctx, c));
      }
      return failed.length ? 1 : 0;
    }
    if (failed.length) {
      for (const c of checks.filter((x) => x.level !== "ok")) ctx.out.info(mark(ctx, c));
      throw new CliError(`Can't start: ${failed.map((c) => c.name).join(", ")} (fixes above).`);
    }
    for (const c of checks.filter((x) => x.level === "warn")) ctx.out.info(mark(ctx, c));

    // ---- database + folders
    if (pgp.state === "missing-db") {
      ctx.out.info(`Creating the database ${databaseName(databaseUrl)}…`);
      await createDatabase(databaseUrl).catch((err: Error) => {
        throw new CliError(err.message);
      });
    }
    for (const d of [dataDir, join(dataDir, "storage"), join(dataDir, "work")]) mkdirSync(d, { recursive: true, mode: 0o700 });

    // ---- remember the local server for `ocl --url http://127.0.0.1:PORT …`
    try {
      const cfg = ctx.config;
      const servers = { ...(cfg.servers ?? {}) };
      for (const u of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) servers[u] = { ...servers[u], dev_user: user };
      ctx.saveConfig({ ...cfg, servers });
    } catch {}

    // ---- run
    const o: ServeOptions = { root, port, lan, user, databaseUrl, dataDir, python: py.python, ffmpeg: ff.ffmpeg };
    const child = spawn(process.execPath, [join(root, "dist", "server", "index.js")], { env: serveEnv(env, o), cwd: dataDir, stdio: ["ignore", "inherit", "inherit"] });
    let exited: number | null = null;
    const exit = new Promise<number>((resolve) => {
      child.on("exit", (code, signal) => {
        exited = code ?? (signal ? 0 : 1);
        resolve(exited);
      });
      child.on("error", (err) => {
        ctx.out.info(`can't start the server: ${err.message}`);
        exited = 1;
        resolve(1);
      });
    });
    let stopping = false;
    const stop = (signal: NodeJS.Signals) => {
      if (stopping) return;
      stopping = true;
      // Ctrl-C already reached the server (same process group); a SIGTERM to ocl alone is forwarded
      if (signal !== "SIGINT" && exited === null) child.kill("SIGTERM");
      const kill = setTimeout(() => exited === null && child.kill("SIGKILL"), 15_000);
      kill.unref();
    };
    const onInt = () => stop("SIGINT");
    const onTerm = () => stop("SIGTERM");
    const onHup = () => stop("SIGHUP");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    process.on("SIGHUP", onHup);
    try {
      const local = `http://127.0.0.1:${port}`;
      const up = await Promise.race([waitHealthy(`${local}/api/health`, 120_000), exit.then(() => false)]);
      if (!up) {
        if (exited !== null) throw new CliError(`The server stopped during start-up (exit ${exited}); see its log above.`);
        throw new CliError(`The server didn't answer ${local}/api/health within 2 minutes.`);
      }
      const open = `${local}/?as=${encodeURIComponent(user)}`;
      const e = ctx.out.ec;
      ctx.out.info("");
      ctx.out.info(`${e.bold("Orb Cut Lite")} ${VERSION} is running: ${e.bold(local)}  (you: ${user})`);
      if (lan) {
        const ips = lanAddresses();
        ctx.out.info(`On your network: ${ips.length ? ips.map((ip) => `http://${ip}:${port}/?as=their@email`).join("  ") : "(no LAN address found)"}`);
        ctx.out.info(e.yellow("LAN mode: anyone who can reach this port can join under any name. Use it on networks you trust."));
      }
      ctx.out.info(e.dim(`Data: ${dataDir} · database ${redactUrl(databaseUrl)} · Ctrl-C stops it`));
      ctx.out.info(e.dim(`CLI against it: ocl --url ${local} ls`));
      ctx.out.info("");
      if (!bool(args, "no-open")) await ctx.open(open);
      return await exit;
    } finally {
      if (exited === null && !stopping) child.kill("SIGTERM");
      await Promise.race([exit, sleep(15_000)]);
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      process.off("SIGHUP", onHup);
    }
  },
};

async function waitHealthy(url: string, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (r.ok) return true;
    } catch {}
    await sleep(400);
  }
  return false;
}
