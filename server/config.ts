/**
 * Environment -> typed config, read once. Everything the platform injects (see PLAN.md
 * "Platform") plus local-dev knobs. Paths are resolved relative to the repo root, which is found
 * from this module's own location (works for `tsx server/index.ts` and the bundled
 * `dist/server/index.js` alike), so nothing absolute is baked into the build.
 */
import { existsSync } from "node:fs";

/** Set by scripts/build-server.mjs from package.json; undefined when run from source (tsx, vitest). */
declare const __OCL_SERVER_VERSION__: string | undefined;
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function findRoot(start: string): string {
  let d = start;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(d, "package.json")) && existsSync(join(d, "migrations"))) return d;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return process.cwd();
}

const env = process.env;
const str = (k: string, dflt = ""): string => (env[k] ?? "").trim() || dflt;
const int = (k: string, dflt: number): number => {
  const n = Number.parseInt(str(k), 10);
  return Number.isFinite(n) ? n : dflt;
};
const list = (k: string): string[] => [
  ...new Set(
    str(k)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];

export const ROOT = findRoot(dirname(fileURLToPath(import.meta.url)));
const path = (k: string, dflt: string) => {
  const v = str(k, dflt);
  return isAbsolute(v) ? v : resolve(ROOT, v);
};

/** "" when unset: an unset or misspelt NODE_ENV is NOT development (dev identities stay off) */
const nodeEnv = str("NODE_ENV");
/** "true", "1", "yes", "on" (any case) */
const flag = (k: string): boolean => ["true", "1", "yes", "on"].includes(str(k).toLowerCase());

export const config = {
  nodeEnv,
  production: nodeEnv === "production",
  /**
   * dev overrides (`?as=`, `x-dev-user`, DEV_USER_EMAIL, loopback page origins) are honoured only
   * when NODE_ENV is exactly `development` or `test`; unset or anything else fails closed
   */
  devAuth: nodeEnv === "development" || nodeEnv === "test",
  host: str("HOST", "0.0.0.0"),
  port: int("PORT", 8000),
  baseUrl: str("APP_BASE_URL", ""),
  version: str("APP_VERSION", str("npm_package_version", typeof __OCL_SERVER_VERSION__ === "string" ? __OCL_SERVER_VERSION__ : "0.0.0-dev")),

  databaseUrl: str("DATABASE_URL"),
  /** run migrations when the server starts (idempotent; the platform also runs them pre-start) */
  migrateOnStart: str("MIGRATE_ON_START", "1") !== "0",

  s3: {
    endpoint: str("S3_ENDPOINT_URL"),
    accessKeyId: str("S3_ACCESS_KEY_ID"),
    secretAccessKey: str("S3_SECRET_ACCESS_KEY"),
    bucket: str("S3_BUCKET"),
    region: str("S3_REGION", "us-east-1"),
  },
  /** filesystem storage when S3_* is unset */
  storageDir: path("STORAGE_DIR", "storage"),

  auth: {
    /** accepted Google ID token audiences (comma-separated in the env; never pass the raw string to jose) */
    audiences: list("EXOWATT_AUTH_AUDIENCE"),
    allowedDomains: list("EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS").length ? list("EXOWATT_AUTH_ALLOWED_EMAIL_DOMAINS").map((d) => d.toLowerCase()) : ["exowatt.com"],
    /** trust X-Auth-Request-Email without a Bearer (only behind an edge that strips client copies) */
    trustHeadersWithoutJwt: flag("EXOWATT_AUTH_TRUST_HEADERS_WITHOUT_JWT"),
    devUserEmail: str("DEV_USER_EMAIL"),
  },

  llm: {
    gatewayUrl: str("LLM_GATEWAY_URL"),
    apiKey: str("LLM_API_KEY"),
    anthropicBaseUrl: str("ANTHROPIC_BASE_URL"),
    anthropicApiKey: str("ANTHROPIC_API_KEY"),
  },

  /** python for the renderer (OCL_PYTHON from the manifest, else PYTHON, else python3) */
  python: str("OCL_PYTHON", str("PYTHON", "python3")),
  rendererDir: path("RENDERER_DIR", "renderer"),
  /** where the built SPA is (vite build output) */
  webDir: path("WEB_DIR", "dist/web"),
  migrationsDir: path("MIGRATIONS_DIR", "migrations"),
  /**
   * scratch space and capped caches for media/render jobs (server/workdir.ts). Production: /var/tmp
   * (never /tmp); dev and tests: $TMPDIR.
   */
  workDir: path("WORK_DIR", nodeEnv === "production" ? "/var/tmp/orb-cut-lite" : join(str("TMPDIR", "/tmp"), "orb-cut-lite")),

  collab: {
    /** ms between a change and its persistence (Hocuspocus debounce) */
    storeDebounceMs: int("COLLAB_STORE_DEBOUNCE_MS", 2000),
    storeMaxDebounceMs: int("COLLAB_STORE_MAX_DEBOUNCE_MS", 10000),
    /** close a socket after this long without a message or pong */
    timeoutMs: int("COLLAB_TIMEOUT_MS", 30000),
  },
} as const;

export type Config = typeof config;

export function storageKind(): "s3" | "fs" {
  const s = config.s3;
  return s.endpoint && s.bucket && s.accessKeyId && s.secretAccessKey ? "s3" : "fs";
}
