/**
 * What `ocl serve` needs on this machine, checked with a clear fix for each gap: the installed
 * package (built server, web, renderer, migrations), Node >= 22.12, ffmpeg + ffprobe, Python >= 3.11
 * (+ Pillow for titles), native PostgreSQL (never Docker) and a free port.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import pg from "pg";

export type Level = "ok" | "warn" | "fail";

export interface Check {
  name: string;
  level: Level;
  detail: string;
  /** the command (or step) that fixes it */
  fix?: string;
}

const mac = process.platform === "darwin";
const hasBrew = () => mac || existsSync("/home/linuxbrew/.linuxbrew/bin/brew");

function run(cmd: string, args: string[], timeoutMs = 15_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code ?? 1) : 127) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** `a` >= `b` for dotted versions */
export function versionAtLeast(a: string, b: string): boolean {
  const pa = a.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, name))) return join(dir, name);
  }
  return null;
}

// ---------------------------------------------------------------- install + node

export const REQUIRED_FILES = ["dist/server/index.js", "dist/web/index.html", "migrations", "renderer/cutrender/__main__.py"];

export function checkInstall(root: string): Check {
  const missing = REQUIRED_FILES.filter((f) => !existsSync(join(root, f)));
  if (!missing.length) return { name: "package", level: "ok", detail: root };
  const dev = existsSync(join(root, ".git"));
  return {
    name: "package",
    level: "fail",
    detail: `${root} lacks ${missing.join(", ")}`,
    fix: dev ? "npm run build (this is a source checkout)" : mac ? "brew reinstall orb-cut-lite" : "re-run the installer (install.sh)",
  };
}

export function checkNode(version = process.versions.node): Check {
  if (versionAtLeast(version, "22.12.0")) return { name: "node", level: "ok", detail: version };
  return { name: "node", level: "fail", detail: `${version} (needs 22.12 or newer)`, fix: mac ? "brew install node" : "install Node 22 LTS or newer (https://nodejs.org)" };
}

// ---------------------------------------------------------------- ffmpeg

/** the ffmpeg the server will use: ORB_FFMPEG, else PATH, else Homebrew's (same order as the server) */
export function findFfmpeg(env: NodeJS.ProcessEnv): string | null {
  const pinned = env.ORB_FFMPEG?.trim();
  if (pinned) return pinned;
  const p = onPath("ffmpeg", env);
  if (p) return p;
  for (const c of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/home/linuxbrew/.linuxbrew/bin/ffmpeg", "/usr/bin/ffmpeg"]) if (existsSync(c)) return c;
  return null;
}

export async function checkFfmpeg(env: NodeJS.ProcessEnv): Promise<{ checks: Check[]; ffmpeg: string | null; drawtext: boolean }> {
  const fix = mac || hasBrew() ? "brew install ffmpeg" : "sudo apt install ffmpeg (or your distro's ffmpeg with libx264)";
  const ff = findFfmpeg(env);
  if (!ff) return { checks: [{ name: "ffmpeg", level: "fail", detail: "not found", fix }], ffmpeg: null, drawtext: false };
  const v = await run(ff, ["-hide_banner", "-version"]);
  if (v.code !== 0) return { checks: [{ name: "ffmpeg", level: "fail", detail: `${ff} doesn't run (${v.stderr.trim().split("\n")[0] || `exit ${v.code}`})`, fix }], ffmpeg: null, drawtext: false };
  const version = /ffmpeg version (\S+)/.exec(v.stdout)?.[1] ?? "?";
  const checks: Check[] = [{ name: "ffmpeg", level: "ok", detail: `${version} (${ff})` }];
  const probe = ff.includes("/") ? join(dirname(ff), "ffprobe") : "ffprobe";
  const p = await run(probe, ["-hide_banner", "-version"]);
  checks.push(p.code === 0 ? { name: "ffprobe", level: "ok", detail: probe } : { name: "ffprobe", level: "fail", detail: `not found beside ${ff}`, fix });
  const enc = await run(ff, ["-hide_banner", "-encoders"]);
  if (!/\blibx264\b/.test(enc.stdout)) checks.push({ name: "libx264", level: "fail", detail: `${ff} has no libx264 encoder (exports need it)`, fix });
  const filters = await run(ff, ["-hide_banner", "-filters"]);
  return { checks, ffmpeg: ff, drawtext: /\sdrawtext\s/.test(filters.stdout) };
}

// ---------------------------------------------------------------- python

const PY_MIN = "3.11";

async function pyVersion(py: string): Promise<string | null> {
  const r = await run(py, ["-c", "import sys; print('%d.%d.%d' % sys.version_info[:3])"]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** the python for the renderer: OCL_PYTHON / PYTHON when set (as given), else the first >= 3.11 found */
export async function findPython(env: NodeJS.ProcessEnv): Promise<{ python: string | null; version: string | null; pinned: boolean; tried: string[] }> {
  const pinned = env.OCL_PYTHON?.trim() || env.PYTHON?.trim();
  if (pinned) return { python: pinned, version: await pyVersion(pinned), pinned: true, tried: [pinned] };
  const names = ["python3", "python3.14", "python3.13", "python3.12", "python3.11"];
  const candidates = [
    ...names.map((n) => onPath(n, env)).filter((p): p is string => !!p),
    ...["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"].flatMap((d) => names.slice(1).map((n) => join(d, n))).filter((p) => existsSync(p)),
  ];
  const tried: string[] = [];
  let first: { python: string; version: string } | null = null;
  for (const c of [...new Set(candidates)]) {
    tried.push(c);
    const v = await pyVersion(c);
    if (!v) continue;
    first ??= { python: c, version: v };
    if (versionAtLeast(v, PY_MIN)) return { python: c, version: v, pinned: false, tried };
  }
  return { python: first?.python ?? null, version: first?.version ?? null, pinned: false, tried };
}

export async function checkPython(env: NodeJS.ProcessEnv, drawtext: boolean): Promise<{ checks: Check[]; python: string | null }> {
  const fix = mac || hasBrew() ? "brew install python@3.14 pillow" : "sudo apt install python3 python3-pil (Python 3.11 or newer)";
  const found = await findPython(env);
  if (!found.python || !found.version) {
    const what = found.pinned ? `${found.python} doesn't run` : "no python3 found";
    return { checks: [{ name: "python", level: "fail", detail: what, fix: found.pinned ? `fix OCL_PYTHON, or ${fix}` : fix }], python: null };
  }
  if (!versionAtLeast(found.version, PY_MIN)) {
    return { checks: [{ name: "python", level: "fail", detail: `${found.version} (${found.python}); the renderer needs ${PY_MIN} or newer`, fix: found.pinned ? `point OCL_PYTHON at a newer python, or ${fix}` : fix }], python: null };
  }
  const checks: Check[] = [{ name: "python", level: "ok", detail: `${found.version} (${found.python})` }];
  const pil = await run(found.python, ["-c", "import PIL; print(PIL.__version__)"]);
  if (pil.code === 0) checks.push({ name: "pillow", level: "ok", detail: pil.stdout.trim() });
  else
    checks.push({
      name: "pillow",
      level: "warn",
      detail: drawtext ? "not installed; titles fall back to ffmpeg drawtext" : "not installed and ffmpeg has no drawtext: titles are left out of exports",
      fix: mac || hasBrew() ? "brew install pillow (for brew's python), or: python3 -m pip install Pillow" : "sudo apt install python3-pil",
    });
  return { checks, python: found.python };
}

// ---------------------------------------------------------------- postgres

export type PgState = "ok" | "missing-db" | "unreachable" | "auth" | "error";

export interface PgProbe {
  state: PgState;
  detail: string;
  version?: string;
}

export function pgFix(): string {
  if (mac) return "brew install postgresql@17 && brew services start postgresql@17";
  return "sudo apt install postgresql && sudo -u postgres createuser -s \"$USER\"  (or brew install postgresql@17)";
}

/** a password-free description of a database URL */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    return u.toString();
  } catch {
    return "(invalid URL)";
  }
}

export async function probePostgres(url: string): Promise<PgProbe> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 4000 });
  client.on("error", () => {});
  try {
    await client.connect();
    const r = await client.query<{ v: string }>("select current_setting('server_version') as v");
    return { state: "ok", detail: `PostgreSQL ${r.rows[0]?.v ?? "?"}`, version: r.rows[0]?.v };
  } catch (err) {
    const e = err as { code?: string; message?: string };
    if (e.code === "3D000") return { state: "missing-db", detail: "the database doesn't exist yet (ocl serve creates it)" };
    if (e.code === "ECONNREFUSED" || e.code === "ENOENT" || /ECONNREFUSED|timeout/i.test(e.message ?? "")) return { state: "unreachable", detail: `nothing answers at ${hostPort(url)}` };
    if (e.code === "28P01" || e.code === "28000") return { state: "auth", detail: e.message ?? "authentication failed" };
    return { state: "error", detail: e.message ?? String(err) };
  } finally {
    await client.end().catch(() => {});
  }
}

function hostPort(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname || "localhost"}:${u.port || "5432"}`;
  } catch {
    return url;
  }
}

/** the database name of a URL, checked to be a plain identifier (it is interpolated into CREATE DATABASE) */
export function databaseName(url: string): string {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(name)) throw new Error(`the database name "${name}" must be letters, digits, _ or - (e.g. orb_cut_lite)`);
  return name;
}

/** CREATE DATABASE through the server's maintenance database (postgres, else template1) */
export async function createDatabase(url: string): Promise<void> {
  const name = databaseName(url);
  let lastErr: unknown = null;
  for (const maintenance of ["postgres", "template1"]) {
    const u = new URL(url);
    u.pathname = `/${maintenance}`;
    const client = new pg.Client({ connectionString: u.toString(), connectionTimeoutMillis: 4000 });
    client.on("error", () => {});
    try {
      await client.connect();
      await client.query(`create database "${name.replace(/"/g, '""')}"`);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "42P04") return; // created meanwhile
      lastErr = err;
      if (code !== "3D000") break;
    } finally {
      await client.end().catch(() => {});
    }
  }
  const e = lastErr as { code?: string; message?: string };
  if (e?.code === "42501") throw new Error(`your PostgreSQL role may not create databases: run \`createdb ${name}\` once (as a role that can), or pass --database-url`);
  throw new Error(`couldn't create the database ${name}: ${e?.message ?? String(lastErr)}`);
}

// ---------------------------------------------------------------- port

export function portFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)));
  });
}
