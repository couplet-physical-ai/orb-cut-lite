/**
 * The error model shared by the MCP tools and the `ocl` CLI: a stable `code`, the HTTP-equivalent
 * status, the CLI exit code, and a default hint. A failure is ALWAYS
 *
 *   { error: { code, message, hint?, status, details?, retry_after? } }
 *
 * (MCP: `isError: true` with that object as structuredContent and "message\nHint: hint" as text;
 * CLI `--json`: that object on stdout, the human line on stderr, the exit code below). Codes the
 * REST API already answers keep their names (shared/protocol: `in_use`, `too_many_runs`, …).
 */
import type { CapabilityErrorBody } from "./types";

export interface ErrorCodeDef {
  status: number;
  /** process exit code of `ocl` */
  exit: ExitCode;
  meaning: string;
  /** the default hint (handlers say something more specific when they can) */
  hint: string;
}

/** `ocl` exit codes: scripts branch on these */
export const EXIT_CODES = {
  ok: 0,
  /** something unexpected (500, a bug): report it */
  error: 1,
  /** the command line or the input is wrong: fix the call (400, unknown command/flag, bad JSON, bad time) */
  usage: 2,
  /** the cut / clip / media / … does not exist, you can't see it, or the name matches several */
  not_found: 3,
  /** not signed in, or your role is too low (401, 403) */
  denied: 4,
  /** the request is fine but the state refuses it: a stale version, an invalid edit, media in use (409, 422) */
  rejected: 5,
  /** a size, type or storage limit (413, 415, 416, 507) */
  limit: 6,
  /** busy or unreachable right now: retry later (429, 502, 503, network) */
  retry: 7,
  /** `--wait` gave up but the job goes on (render, agent run, media processing): check it later */
  still_running: 8,
  /** cancelled with Ctrl-C */
  cancelled: 130,
} as const;
export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

const E = (status: number, exit: ExitCode, meaning: string, hint: string): ErrorCodeDef => ({ status, exit, meaning, hint });

export const ERROR_CODES = {
  // input
  invalid_input: E(400, 2, "A field is missing, unknown, or of the wrong type or range.", "details.errors names each field; details.errors[].nearest suggests the field you meant."),
  bad_time: E(400, 2, "A time could not be read.", 'Times are frames (90) or strings: "3s", "1.5s", "45f", "0:02" (M:SS), "0:02;15" (M:SS;FF), "00:00:02:15" (timecode).'),
  ambiguous_ref: E(400, 3, "A name matches more than one thing.", "Use one of details.candidates (ids)."),
  idempotency_mismatch: E(409, 2, "This idempotency_key was already used with different arguments.", "Use a new idempotency_key for a different change."),
  url_not_allowed: E(400, 2, "The URL to import is not allowed (not https, not port 443, or a private/loopback/link-local address).", "Import from a public https URL, or download the file and upload it."),
  // who
  unauthenticated: E(401, 4, "Not signed in.", "Set OCL_KEY (a personal key from <server>/settings/keys) or run `ocl login`; MCP clients send Authorization: Bearer ocl_…"),
  forbidden: E(403, 4, "Your role on this cut is too low for that.", "details.role is yours, details.need the role it takes; ask the owner (share_get lists them)."),
  key_cannot_manage_keys: E(403, 4, "A personal key cannot create or revoke keys.", "Manage keys in the browser at <server>/settings/keys."),
  cross_site: E(403, 4, "A browser page on another site may not change anything here.", "Call from the CLI, an MCP client or the app itself."),
  expired: E(403, 4, "The signed transfer URL has expired.", "Ask for a new one (media_upload, media_download, render_download)."),
  bad_signature: E(403, 4, "The signed transfer URL is not valid (altered or for another object or method).", "Ask for a new one; use it exactly as given."),
  // what
  not_found: E(404, 3, "It does not exist, or you cannot see it.", "details.nearest lists close matches; the list tools (cut_list, media_list, …) list what exists."),
  not_in_cut: E(409, 5, '"playhead" or "@selection" was used but you do not have the cut open in the editor.', "Give a time or ids instead (cut_get lists them)."),
  // state
  conflict: E(409, 5, "The cut changed since the version you based this on.", "details.version and details.doc are the current state: rebase onto them and retry with that base_version."),
  in_use: E(409, 5, "The media is used by clips on the timeline.", "Delete those clips (details.clips) first, or pass force: true to delete them with it."),
  media_not_ready: E(409, 5, "The media is still uploading or processing.", "Wait for media_get status ready (wait_seconds), then try again."),
  run_active: E(409, 5, "The agent run is still queued or running.", "Wait for it (agent_run_get wait_seconds) or cancel it first."),
  no_edits: E(409, 5, "There is nothing to revert: it made no edits.", ""),
  already_reverted: E(409, 5, "It was already reverted or undone.", "cut_activity shows who undid it."),
  nothing_to_undo: E(409, 5, "You have no edit batch on this cut that can still be undone.", "cut_activity lists batches (batch_id) and whether they are undone."),
  too_many_keys: E(409, 5, "You already have the most active keys allowed (25).", "Revoke one first (key_revoke)."),
  invalid_edit: E(422, 5, "The edit was refused; nothing was written.", "details.errors says which op (index) and what to fix; dry_run: true checks a batch without writing."),
  invalid_doc: E(422, 5, "The document is not a valid orb-cut/1 timeline and could not be repaired.", "details.errors lists the problems."),
  media_missing: E(422, 5, "The timeline uses media that is not in this cut.", "details.media lists the ids; upload them or remove those clips."),
  empty_range: E(422, 5, "The range is empty (end is not after start, or nothing is there).", ""),
  // limits
  too_large: E(413, 6, "Too large.", "details.max is the limit in bytes."),
  unsupported_media_type: E(415, 6, "Not a type this accepts (media: video, audio or image files).", ""),
  range_not_satisfiable: E(416, 6, "The byte range is outside the file.", ""),
  insufficient_storage: E(507, 6, "The server's disk is too full for this upload.", "Try a smaller file later, or ask the app's owner."),
  // later
  busy: E(429, 7, "The server is busy with other uploads.", "Retry after retry_after seconds."),
  too_many_runs: E(429, 7, "You already have 3 agent runs queued or running.", "Wait for one to finish (agent_run_list) or cancel one."),
  fetch_failed: E(502, 7, "The URL to import could not be fetched (error, timeout or too large).", "details.reason says why; check the URL in a browser."),
  unavailable: E(503, 7, "That part of the server is not available right now.", "Retry in a minute."),
  // server
  render_failed: E(500, 1, "The frame could not be drawn.", "Check that the clips' media is ready (media_list)."),
  internal: E(500, 1, "Something went wrong on the server.", "Retry; if it keeps failing, report it with details.request_id."),
} as const satisfies Record<string, ErrorCodeDef>;

export type ErrorCode = keyof typeof ERROR_CODES;
export const ERROR_CODE_NAMES = Object.keys(ERROR_CODES) as ErrorCode[];

/**
 * REST `code`s (shared/protocol, server/http.ts) that the capability layer reports under another
 * name. Every other REST code IS an ErrorCode.
 */
export const REST_CODE_MAP: Record<string, ErrorCode> = {
  bad_request: "invalid_input",
  no_route: "not_found",
  not_member: "not_found",
  not_uploaded: "media_not_ready",
  no_peaks: "not_found",
};

/** the error code for an HTTP status when the body has no known code */
export function codeForStatus(status: number): ErrorCode {
  if (status === 400) return "invalid_input";
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 413) return "too_large";
  if (status === 415) return "unsupported_media_type";
  if (status === 416) return "range_not_satisfiable";
  if (status === 422) return "invalid_edit";
  if (status === 429) return "busy";
  if (status === 503) return "unavailable";
  if (status === 507) return "insufficient_storage";
  if (status === 502 || status === 504) return "fetch_failed";
  return "internal";
}

/** the exit code `ocl` uses for an error code */
export function exitCodeFor(code: string): ExitCode {
  const def = (ERROR_CODES as Record<string, ErrorCodeDef>)[code] ?? (ERROR_CODES as Record<string, ErrorCodeDef>)[REST_CODE_MAP[code] ?? ""];
  return def?.exit ?? EXIT_CODES.error;
}

/** a failure a handler throws; the dispatcher turns it into the error envelope */
export class CapabilityError extends Error {
  readonly body: CapabilityErrorBody;
  constructor(code: ErrorCode, message: string, extra: Partial<Omit<CapabilityErrorBody, "code" | "message">> = {}) {
    super(message);
    this.name = "CapabilityError";
    const hint = extra.hint ?? (ERROR_CODES[code].hint || undefined);
    this.body = {
      code,
      message,
      status: extra.status ?? ERROR_CODES[code].status,
      ...(hint ? { hint } : {}),
      ...(extra.details ? { details: extra.details } : {}),
      ...(extra.retry_after !== undefined ? { retry_after: extra.retry_after } : {}),
    };
  }
}
