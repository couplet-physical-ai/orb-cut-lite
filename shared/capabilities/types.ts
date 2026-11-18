/**
 * The capability registry's types: ONE definition per thing a person can do in Orb Cut Lite, from
 * which the MCP tools (server), the `ocl` commands (cli) and the reference docs (scripts/gen-docs)
 * are generated. Definitions only: no handlers, no I/O. Pure TypeScript + zod (no DOM, no Node).
 *
 * Contract: ~/exowatt/reports/2026-11-17-orb-cut-lite/agent-surface/CONTRACT.md.
 */
import type { z } from "zod";
import type { ErrorCode } from "./errors";

/** groups, in the order the docs and `ocl --help` list them */
export const GROUPS = ["account", "cuts", "timeline", "look", "versions", "share", "media", "renders", "agent"] as const;
export type Group = (typeof GROUPS)[number];

export const GROUP_TITLES: Record<Group, string> = {
  account: "You, the server, people and keys",
  cuts: "Cuts",
  timeline: "Editing the timeline",
  look: "Seeing the cut",
  versions: "Versions, activity and chat",
  share: "Sharing",
  media: "Media",
  renders: "Exports",
  agent: "The cut's agent",
};

/**
 * The least a caller needs. `signed_in`: any caller; `sso`: an SSO (or dev) session, never a
 * personal key (key management); cut roles as in shared/protocol/cuts.ts.
 */
export type MinRole = "signed_in" | "sso" | "viewer" | "editor" | "owner";

/** MCP tool annotations (spec names minus the `Hint` suffix) */
export interface Annotations {
  /** reads only; never changes anything */
  readOnly: boolean;
  /** may delete or overwrite (destructive), as opposed to only adding */
  destructive: boolean;
  /** calling it twice with the same input has no further effect */
  idempotent: boolean;
  /** reaches outside the app (e.g. fetches a URL you give it) */
  openWorld: boolean;
}

/**
 * implementation state: `done` once the generated MCP tool (status-server.ts, worker A) / `ocl`
 * command (status-cli.ts, worker B) implements the definition; `pending` before
 */
export type ImplState = "done" | "pending";

export interface Positional {
  /** the input field this positional fills */
  field: string;
  /** shown in usage, e.g. "CUT" */
  label: string;
  /** may be left out (the cut comes from `ocl use` / OCL_CUT; other fields have defaults) */
  optional?: boolean;
  /** takes the rest of the positionals (an array field) */
  variadic?: boolean;
  /** handled by the CLI itself, not an input field (`ocl upload FILE…`) */
  local?: boolean;
}

/**
 * How a capability looks on the command line. The generator (shared/capabilities/cli.ts) derives
 * flags from the input schema: field `fade_in` -> `--fade-in`; overrides go in `flags`.
 */
export interface CliShape {
  /** command path: ["media", "upload"] -> `ocl media upload` */
  path: string[];
  /** other paths that run the same command (legacy and short forms): [["upload"]] */
  aliases?: string[][];
  positionals?: Positional[];
  /** per input field: another flag name, a short letter, extra names */
  flags?: Record<string, { name?: string; short?: string; aliases?: string[]; hidden?: boolean }>;
  /** fixed input values this command passes (several shapes of one capability) */
  presets?: Record<string, unknown>;
  /** the input field a positional `-` (or a missing positional on a pipe) reads from stdin */
  stdin?: string;
  /** string fields whose value may be `@path` (read the file) or `@-` (stdin); JSON fields always may */
  files?: string[];
  /**
   * client-side work the CLI does around the call:
   * upload: stream the local FILE(s) to the returned `upload_url` (signed PUT), then optionally wait;
   * download: save the returned signed `url` to `--out`; image: write the image content to `--out`.
   */
  transfer?: "upload" | "download" | "image";
  /** destructive: needs `--yes` (a TTY asks instead; a pipe never prompts and fails with exit 2) */
  confirm?: boolean;
  /** input fields the CLI fills itself (from the FILE it uploads: name, size, mime); their flags stay as overrides */
  derived?: string[];
  /** flags the CLI handles itself (never sent): `--out FILE`, `--open`, `--url-only` */
  local?: Record<string, { type: "boolean" | "string"; help: string; short?: string; arg?: string }>;
  /** one line for `ocl --help` when it differs from the capability summary */
  summary?: string;
}

export interface Example {
  /** what it does, one line */
  title: string;
  /** MCP arguments */
  mcp: Record<string, unknown>;
  /** the same through the CLI */
  cli: string;
}

export interface CapabilityDef<I extends z.ZodObject = z.ZodObject, O extends z.ZodType = z.ZodType> {
  /** the MCP tool name: `<resource>_<verb>`, snake_case */
  name: string;
  group: Group;
  /** MCP title */
  title: string;
  /** one line, imperative, ends without a period: "Upload a file into a cut's media bin" */
  summary: string;
  /** what it does, when to use it, what it returns, with a concrete example (Markdown) */
  description: string;
  /** strict input schema; EVERY field has a `.describe()` */
  input: I;
  /** the structured result (MCP structuredContent, `--json` output) */
  output: O;
  annotations: Annotations;
  role: MinRole;
  /**
   * the error codes specific to this tool that its handler can answer (beyond the ones every tool
   * may: invalid_input, unauthenticated, forbidden, not_found / ambiguous_ref for refs, bad_time
   * for times, idempotency_mismatch / busy for idempotency keys, internal); the docs list them
   */
  errors?: ErrorCode[];
  /** returns image content (MCP `image`; the CLI writes a file) */
  image?: boolean;
  /** older MCP names still accepted on `tools/call` (rewritten before dispatch, not listed) */
  legacyNames?: string[];
  /** the REST endpoints this capability covers (`"GET /api/cuts"`), for the parity matrix */
  rest?: string[];
  cli: CliShape | CliShape[];
  examples: Example[];
  /** what covers it before this registry (v0.1.1): the MCP tool and `ocl` command, when any */
  today?: { mcp?: string; cli?: string };
}

/** what a handler knows about the request (no Node or Hono types here) */
export interface CapabilityContext {
  caller: { email: string; name: string; picture: string | null; auth: "sso" | "key" | "dev"; keyId?: string | null };
  /** `cli` when the request carries `x-ocl-client: ocl/<version>`, else `mcp` */
  via: "mcp" | "cli";
  /** absolute origin for links ("https://orb-cut-lite.apps.exowatt.com") */
  origin: string;
  /** one id per call, logged with the audit line */
  requestId: string;
  signal?: AbortSignal;
}

/** an image a handler returns next to its data (MCP image content; the CLI saves it) */
export interface CapabilityImage {
  mimeType: "image/jpeg" | "image/png";
  /** base64, no data: prefix */
  data: string;
}

/** what a handler returns: the structured data, ONE short human line, optional longer text and images */
export interface CapabilityResult<O> {
  data: O;
  /** one line, past tense or a fact: "Added title “Hello” at 0:00 for 3 s." */
  message: string;
  /** optional longer human text (the timeline view of cut_get) shown after `message` */
  text?: string;
  images?: CapabilityImage[];
}

/** a handler: validated input in, result out; failures throw `CapabilityError` */
export type CapabilityHandler<I, O> = (input: I, ctx: CapabilityContext) => Promise<CapabilityResult<O>>;

/** the handler type for one registry entry */
export type HandlerOf<C> = C extends CapabilityDef<infer I, infer O> ? CapabilityHandler<z.output<I>, z.output<O>> : never;

/** what goes wrong, said so an agent can fix it (see errors.ts for the codes) */
export interface CapabilityErrorBody {
  code: ErrorCode;
  /** what was wrong, one or two sentences */
  message: string;
  /** how to fix it: the next call to make, the valid values */
  hint?: string;
  /** the HTTP-equivalent status (drives the CLI exit code) */
  status: number;
  /** machine detail: { field, valid: [...], nearest: [...], candidates: [...], errors: [...] } */
  details?: Record<string, unknown>;
  /** seconds to wait before retrying (busy, too_many_runs, unavailable) */
  retry_after?: number;
}
