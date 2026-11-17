/**
 * The CLI's settings: `~/.config/orb-cut-lite/config.json` (`$XDG_CONFIG_HOME` honoured, `OCL_CONFIG_DIR`
 * overrides the directory), mode 0600 in a 0700 directory, written atomically. Never the macOS
 * keychain: the personal key is a bearer secret the user can revoke at /settings/keys.
 *
 *   { "url": "https://…",                       // default server (optional)
 *     "servers": { "<origin>": { "key": "ocl_…", "email": "…", "saved_at": "…" },
 *                  "http://127.0.0.1:8790": { "dev_user": "you@exowatt.com" } } }
 *
 * Which server: `--url` > `ORB_CUT_LITE_URL` > config `url` > the hosted app.
 * Which identity for it: `--as` > `ORB_CUT_LITE_KEY` > the saved key > `ORB_CUT_LITE_AS` > the saved
 * `dev_user` (a local `ocl serve`; dev servers honour `x-dev-user`) > nobody.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { looksLikeApiKey } from "../shared/protocol/keys";

export const DEFAULT_URL = "https://orb-cut-lite.apps.exowatt.com";

export interface ServerEntry {
  key?: string;
  email?: string;
  name?: string;
  saved_at?: string;
  /** a local dev server: act as this person (`x-dev-user`) */
  dev_user?: string;
}

export interface ConfigData {
  url?: string;
  servers?: Record<string, ServerEntry>;
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OCL_CONFIG_DIR?.trim();
  if (override) return override;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return join(xdg || join(env.HOME?.trim() || homedir(), ".config"), "orb-cut-lite");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "config.json");
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ConfigData {
  const p = configPath(env);
  if (!existsSync(p)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    throw new ConfigError(`${p} is not valid JSON (${(err as Error).message}); fix or delete it.`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const d = raw as ConfigData;
  return { url: typeof d.url === "string" ? d.url : undefined, servers: d.servers && typeof d.servers === "object" ? d.servers : {} };
}

/** write atomically (temp file + rename), 0600, directory 0700 */
export function saveConfig(data: ConfigData, env: NodeJS.ProcessEnv = process.env): string {
  const p = configPath(env);
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirname(p), 0o700);
  } catch {}
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
  return p;
}

/** "localhost:8790" -> "http://localhost:8790"; "https://x.y/c/123" -> "https://x.y" */
export function normalizeUrl(input: string): string {
  let s = input.trim();
  if (!s) throw new ConfigError("The server URL is empty.");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const host = s.split(/[/:]/)[0].toLowerCase();
    s = `${host === "localhost" || /^127\.|^\[?::1\]?$|^0\.0\.0\.0$|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(host) ? "http" : "https"}://${s}`;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new ConfigError(`Not a URL: ${input}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ConfigError(`Only http(s) servers are supported: ${input}`);
  return u.origin;
}

export function isLoopback(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return h === "localhost" || h === "::1" || h.startsWith("127.");
  } catch {
    return false;
  }
}

export function resolveServerUrl(flag: string | undefined, env: NodeJS.ProcessEnv, cfg: ConfigData): string {
  return normalizeUrl(flag || env.ORB_CUT_LITE_URL?.trim() || cfg.url || DEFAULT_URL);
}

export type Identity =
  | { kind: "key"; key: string; source: "env" | "config" }
  | { kind: "dev"; email: string; source: "flag" | "env" | "config" }
  | { kind: "none" };

export function resolveIdentity(url: string, asFlag: string | undefined, env: NodeJS.ProcessEnv, cfg: ConfigData): Identity {
  if (asFlag?.trim()) return { kind: "dev", email: asFlag.trim().toLowerCase(), source: "flag" };
  const envKey = env.ORB_CUT_LITE_KEY?.trim();
  if (envKey) return { kind: "key", key: envKey, source: "env" };
  const entry = cfg.servers?.[url];
  if (entry?.key && looksLikeApiKey(entry.key)) return { kind: "key", key: entry.key, source: "config" };
  const envAs = env.ORB_CUT_LITE_AS?.trim();
  if (envAs) return { kind: "dev", email: envAs.toLowerCase(), source: "env" };
  if (entry?.dev_user) return { kind: "dev", email: entry.dev_user, source: "config" };
  return { kind: "none" };
}

export function authHeaders(id: Identity): Record<string, string> {
  if (id.kind === "key") return { authorization: `Bearer ${id.key}` };
  if (id.kind === "dev") return { "x-dev-user": id.email };
  return {};
}

/** "ocl_3fa9c2b1…" (never the whole secret) */
export function keyHint(key: string): string {
  return `${key.slice(0, 12)}…`;
}
