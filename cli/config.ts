/**
 * The CLI's settings: `~/.config/orb-cut-lite/config.json` (`$XDG_CONFIG_HOME` honoured, `OCL_CONFIG_DIR`
 * overrides the directory), mode 0600 in a 0700 directory, written atomically. Never the macOS
 * keychain: the personal key is a bearer secret the user can revoke at /settings/keys.
 *
 *   { "url": "https://…",                       // default server (optional)
 *     "servers": { "<origin>": { "key": "ocl_…", "email": "…", "saved_at": "…" },
 *                  "http://127.0.0.1:8790": { "dev_user": "you@exowatt.com" } } }
 *
 *     "cuts": { "<origin>": "<cut id>" } }      // `ocl use CUT`: the current cut per server
 *
 * Which server: `--url` > `OCL_URL` > `ORB_CUT_LITE_URL` > config `url` > the hosted app.
 * Which identity for it: `--as` > `OCL_KEY` > `ORB_CUT_LITE_KEY` > the saved key > `OCL_AS` >
 * `ORB_CUT_LITE_AS` > the saved `dev_user` (a local `ocl serve`; dev servers honour `x-dev-user`)
 * > nobody. Keys are never accepted as flags (argv shows in `ps`).
 * Which cut, when a command needs one and none is given: `OCL_CUT` > the `ocl use` cut.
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
  /** the server's capability registry version, last seen (whoami, tools) */
  registry_version?: number;
}

export interface ConfigData {
  url?: string;
  servers?: Record<string, ServerEntry>;
  /** `ocl use`: the current cut (id) per server origin */
  cuts?: Record<string, string>;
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
  return {
    url: typeof d.url === "string" ? d.url : undefined,
    servers: d.servers && typeof d.servers === "object" ? d.servers : {},
    ...(d.cuts && typeof d.cuts === "object" && !Array.isArray(d.cuts) ? { cuts: d.cuts } : {}),
  };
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
  return normalizeUrl(flag || env.OCL_URL?.trim() || env.ORB_CUT_LITE_URL?.trim() || cfg.url || DEFAULT_URL);
}

/** the environment variables that hold a key, in the order they win */
export const KEY_ENVS = ["OCL_KEY", "ORB_CUT_LITE_KEY"] as const;
export const AS_ENVS = ["OCL_AS", "ORB_CUT_LITE_AS"] as const;

export type Identity =
  | { kind: "key"; key: string; source: "env" | "config"; env?: string }
  | { kind: "dev"; email: string; source: "flag" | "env" | "config"; env?: string }
  | { kind: "none" };

/** the key in the environment (OCL_KEY, else ORB_CUT_LITE_KEY), and which variable held it */
export function envKey(env: NodeJS.ProcessEnv): { key: string; env: string } | null {
  for (const name of KEY_ENVS) {
    const v = env[name]?.trim();
    if (v) return { key: v, env: name };
  }
  return null;
}

export function resolveIdentity(url: string, asFlag: string | undefined, env: NodeJS.ProcessEnv, cfg: ConfigData): Identity {
  if (asFlag?.trim()) return { kind: "dev", email: asFlag.trim().toLowerCase(), source: "flag" };
  const ek = envKey(env);
  if (ek) return { kind: "key", key: ek.key, source: "env", env: ek.env };
  const entry = cfg.servers?.[url];
  if (entry?.key && looksLikeApiKey(entry.key)) return { kind: "key", key: entry.key, source: "config" };
  for (const name of AS_ENVS) {
    const v = env[name]?.trim();
    if (v) return { kind: "dev", email: v.toLowerCase(), source: "env", env: name };
  }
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
