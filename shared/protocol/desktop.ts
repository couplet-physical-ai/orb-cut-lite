/**
 * Orb Cut Lite for Mac (desktop/, a Tauri shell): the browser sign-in that mints a personal key
 * for one Mac, and what the app's loopback server tells the web app it serves.
 *
 * Sign-in (PKCE-style, the key never appears in a URL):
 *   1. the app opens `<server>/desktop/connect?state&port&challenge&device` in the system browser;
 *   2. the signed-in person confirms: `POST /api/desktop/codes` -> a one-time code (120 s) and the
 *      redirect `http://127.0.0.1:<port>/auth/callback?code&state` back to the app;
 *   3. the app checks `state` and exchanges the code with its `verifier`:
 *      `POST /api/desktop/exchange` (no session; the code is the credential) -> the key's secret.
 */
import type { IsoTime } from "./common";
import type { ApiKey } from "./keys";

/** `state`: the app's per-attempt CSRF value (echoed back in the redirect) */
export const DESKTOP_STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;
/** `challenge`: base64url(sha256(verifier)) without padding */
export const DESKTOP_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** `verifier`: RFC 7636 code verifier characters */
export const DESKTOP_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
/** the one-time code: 32 random bytes, base64url without padding */
export const DESKTOP_CODE_RE = /^[A-Za-z0-9_-]{43}$/;
/** a code lives this long after it is made */
export const DESKTOP_CODE_TTL_S = 120;
/** the device name's length limit */
export const DESKTOP_DEVICE_MAX = 64;
/**
 * characters a device name may not contain: control characters, line / paragraph separators and
 * bidi overrides (they would make the key's name read differently from what it is)
 */
export const DESKTOP_DEVICE_BAD_CHARS = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
/** the app's loopback port range */
export const DESKTOP_PORT_MIN = 1024;
export const DESKTOP_PORT_MAX = 65535;
/** codes one person may make per window (429 `too_many_codes` beyond) */
export const DESKTOP_CODES_PER_WINDOW = 10;
export const DESKTOP_CODES_WINDOW_S = 600;

/** the personal key the Mac app gets: one per Mac (a new sign-in on that Mac revokes the old one) */
export function desktopKeyName(device: string): string {
  return `Orb Cut Lite for Mac (${device})`;
}

/** `POST /api/desktop/codes` (SSO in the browser; a key caller gets 403 `key_cannot_manage_keys`) */
export interface CreateDesktopCodeRequest {
  state: string;
  challenge: string;
  /** the app's loopback port (1024-65535) */
  port: number;
  /** the Mac's name, shown on the connect page and in the key name (1-64 printable characters) */
  device: string;
}

export interface CreateDesktopCodeResponse {
  code: string;
  /** `http://127.0.0.1:<port>/auth/callback?code=<code>&state=<state>` */
  redirect_url: string;
  expires_at: IsoTime;
}

/** `POST /api/desktop/exchange` (no session: the code is the credential) */
export interface DesktopExchangeRequest {
  code: string;
  state: string;
  verifier: string;
}

export interface DesktopExchangeResponse {
  /** the personal key's secret (`ocl_…`): kept by the app in a 0600 file, never shown */
  secret: string;
  key: ApiKey;
  email: string;
  name: string;
}

/** `GET /desktop.json`, answered only by the Mac app's loopback server */
export interface DesktopInfo {
  desktop: true;
  platform: "macos";
  app_version: string;
  /** the server the app talks to, e.g. https://orb-cut-lite.apps.exowatt.com */
  server: string;
  account: { email: string; name: string; key_name: string } | null;
}

/** `GET /desktop/downloads/:id` (loopback) */
export interface DesktopDownload {
  id: string;
  /** the name asked for */
  name: string;
  /** the file's name in ~/Downloads (made unique) */
  file_name: string;
  state: "running" | "done" | "failed";
  received: number;
  total: number | null;
  error: string | null;
}
