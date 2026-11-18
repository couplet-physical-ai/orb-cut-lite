/**
 * /desktop/connect (in the browser): the pure parts. Read and check the link's query
 * (`state`, `port`, `challenge`, `device`), make the one-time code (`POST /api/desktop/codes`),
 * and only ever send the browser back to the Mac app's own loopback callback.
 */
import { errorDetail } from "../../shared/protocol";
import {
  DESKTOP_CHALLENGE_RE,
  DESKTOP_DEVICE_MAX,
  DESKTOP_STATE_RE,
  type CreateDesktopCodeRequest,
  type CreateDesktopCodeResponse,
} from "../../shared/protocol/desktop";
import { ApiFailure, apiHeaders } from "./api";

export type ConnectParams = CreateDesktopCodeRequest;

/** the link's query -> the request body, or null when anything is missing or malformed */
export function parseConnectParams(search: string | URLSearchParams): ConnectParams | null {
  const q = typeof search === "string" ? new URLSearchParams(search) : search;
  const state = q.get("state") ?? "";
  const challenge = q.get("challenge") ?? "";
  const portText = q.get("port") ?? "";
  const device = (q.get("device") ?? "").trim();
  if (!DESKTOP_STATE_RE.test(state) || !DESKTOP_CHALLENGE_RE.test(challenge)) return null;
  if (!/^[1-9]\d{3,4}$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  const chars = [...device];
  if (chars.length < 1 || chars.length > DESKTOP_DEVICE_MAX) return null;
  if (chars.some((c) => isControl(c.charCodeAt(0)))) return null;
  return { state, challenge, port, device };
}

const isControl = (n: number) => n < 32 || (n >= 127 && n < 160);

/** the app's callback prefix: everything the browser may be sent to */
export const callbackPrefix = (port: number): string => `http://127.0.0.1:${port}/auth/callback?`;

/** true only for the app's own loopback callback on this port */
export function isSafeRedirect(url: unknown, port: number): url is string {
  return typeof url === "string" && url.startsWith(callbackPrefix(port)) && !/[\s\\]/.test(url);
}

/** where Cancel goes: the app learns the person said no */
export function cancelUrl(port: number, state: string): string {
  return `${callbackPrefix(port)}error=cancelled&state=${encodeURIComponent(state)}`;
}

/** `POST /api/desktop/codes` (a plain fetch: the same headers and errors as `api()`) */
export async function createDesktopCode(body: ConnectParams, fetchImpl: typeof fetch = fetch): Promise<CreateDesktopCodeResponse> {
  const res = await fetchImpl("/api/desktop/codes", {
    method: "POST",
    headers: apiHeaders({ "content-type": "application/json" }),
    body: JSON.stringify(body),
    credentials: "same-origin",
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const code = parsed && typeof parsed === "object" && typeof (parsed as { code?: unknown }).code === "string" ? (parsed as { code: string }).code : null;
    throw new ApiFailure(res.status, errorDetail(parsed, `${res.status} ${res.statusText}`), code);
  }
  return parsed as CreateDesktopCodeResponse;
}

/** a failed Connect, in words for the page */
export function connectErrorText(err: unknown): string {
  if (!(err instanceof ApiFailure)) return "Couldn't reach Orb Cut Lite. Check your connection and try again.";
  if (err.code === "key_cannot_manage_keys") return "Open this link in your browser, not in the app.";
  if (err.status === 429) return "Too many sign-in attempts. Wait a few minutes, then start again from Orb Cut Lite for Mac.";
  if (err.status === 404 || err.status === 501) return "This server can't connect Orb Cut Lite for Mac yet.";
  return err.detail || "Couldn't connect. Start again from Orb Cut Lite for Mac.";
}
