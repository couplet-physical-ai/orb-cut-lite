/**
 * The capability registry: everything a person can do in Orb Cut Lite, once. The server registers
 * one MCP tool per entry (worker A: server/capabilities/**), the CLI derives one `ocl` command per
 * CLI shape (worker B: cli/**, shared/capabilities/cli.ts), the docs render both references
 * (worker C: scripts/gen-docs.mjs -> docs/reference/{mcp,cli}.md).
 *
 * Contract: ~/exowatt/reports/2026-11-17-orb-cut-lite/agent-surface/CONTRACT.md.
 */
import * as account from "./account";
import * as agent from "./agent";
import * as cuts from "./cuts";
import * as look from "./look";
import * as media from "./media";
import * as renders from "./renders";
import * as share from "./share";
import * as timeline from "./timeline";
import * as versions from "./versions";
import { CLI_DONE } from "./status-cli";
import { SERVER_DONE } from "./status-server";
import type { CapabilityDef, CliShape, ImplState } from "./types";

export * from "./errors";
export * from "./ops";
export * from "./refs";
export * from "./time";
export * from "./types";
export { MEDIA_LIMITS } from "./media";
export { STORYBOARD_LIMITS } from "./look";

/**
 * Bumped whenever a tool or a field is added, renamed or removed (whoami reports it; the CLI warns
 * when the server's is newer than the one it was built with: use `ocl call` for the new tools).
 */
// 1: the phase-1 registry (fe8683d, never served); 2: the first one served (v0.2): + cut_undo
// `change`, `media_frame` times as --at in the CLI, per-tool `errors`. 3: phase 3 (transform,
// gain, modes, change reports). 4: v0.2.0 polish: cut_edit `plan_id` (in + out), remove_transition
// `mode`, scenes_from_clips `boundary`, clips[].transition_in.made. 5: people's agents in the cut:
// cut_presence / cut_get people[].via, client, doing, this_key. 6: v0.4.1 master loudness:
// set_sequence `loudness_lufs` / `true_peak_db`, cut_get `loudness`, audio_levels `true_peak_db`.
export const REGISTRY_VERSION = 6;

/** every capability, in documentation order */
export const CAPABILITIES = [
  account.whoami,
  cuts.cut_list,
  cuts.cut_get,
  cuts.cut_create,
  cuts.cut_update,
  cuts.cut_delete,
  timeline.cut_edit,
  timeline.cut_undo,
  timeline.cut_doc_get,
  timeline.cut_doc_put,
  look.cut_frame,
  look.cut_storyboard,
  look.cut_presence,
  versions.version_list,
  versions.version_get,
  versions.version_save,
  versions.version_restore,
  versions.cut_activity,
  versions.chat_list,
  share.share_get,
  share.share_set,
  share.share_remove,
  account.people_search,
  media.media_list,
  media.media_get,
  media.media_upload,
  media.media_import,
  media.media_update,
  media.media_delete,
  media.media_download,
  media.media_frame,
  renders.render_create,
  renders.render_get,
  renders.render_list,
  renders.render_cancel,
  renders.render_download,
  agent.agent_ask,
  agent.agent_run_list,
  agent.agent_run_get,
  agent.agent_run_cancel,
  agent.agent_run_revert,
  account.key_list,
  account.key_revoke,
] as const satisfies readonly CapabilityDef[];

export type Capability = (typeof CAPABILITIES)[number];
export type CapabilityName = Capability["name"];

const BY_NAME = new Map<string, CapabilityDef>(CAPABILITIES.map((c) => [c.name, c as unknown as CapabilityDef]));

/** a capability by its MCP name, or by a legacy name (cut_media -> media_list) */
export function capabilityByName(name: string): CapabilityDef | undefined {
  return BY_NAME.get(name) ?? BY_NAME.get(LEGACY_TOOL_NAMES[name] ?? "");
}

/** old MCP tool names (v0.1) still accepted on tools/call, rewritten before dispatch, not listed */
export const LEGACY_TOOL_NAMES: Record<string, CapabilityName> = Object.fromEntries(
  CAPABILITIES.flatMap((c) => ((c as CapabilityDef).legacyNames ?? []).map((l) => [l, c.name] as const)),
) as Record<string, CapabilityName>;

/**
 * Old argument names (v0.1 tools) renamed before validation, for every tool: `{cut_id}` ->
 * `{cut}`. Per tool: `cut_frame {frame}` -> `{at}`, `render_get {render_id}` -> `{render}`.
 * A call that passes both the old and the new name is `invalid_input`.
 */
export const LEGACY_ARGS: { all: Record<string, string>; byTool: Partial<Record<CapabilityName, Record<string, string>>> } = {
  all: { cut_id: "cut" },
  byTool: { cut_frame: { frame: "at" }, render_get: { render_id: "render" } },
};

/** implementation state of a capability: server (MCP tool) and cli (`ocl` command) */
export function statusOf(name: string): { server: ImplState; cli: ImplState } {
  return { server: (SERVER_DONE as readonly string[]).includes(name) ? "done" : "pending", cli: (CLI_DONE as readonly string[]).includes(name) ? "done" : "pending" };
}

/** the CLI shapes of a capability, always as a list */
export function cliShapes(c: CapabilityDef): CliShape[] {
  return Array.isArray(c.cli) ? c.cli : [c.cli];
}

/**
 * The MCP server's `instructions` (sent at initialize): what the app is and how to start. Worker
 * A uses this text; worker C quotes it in docs/agents.md.
 */
export const MCP_INSTRUCTIONS = [
  "Orb Cut Lite is Exowatt's collaborative, frame-accurate video editor. A cut is a timeline (tracks of clips at an integer fps) that people and agents edit live together; everything you do shows up live for everyone in it, under your name.",
  "Start: cut_list (or cut_create), then cut_get to read the timeline (ids, frames, \"0:02;15\" times) and media_list for the bin. SEE the cut with cut_frame (one frame) or cut_storyboard (a labelled grid of frames).",
  "Add media: media_upload gives a signed URL: PUT the file's bytes to it with exactly the returned headers and NO Authorization header (or run the returned curl); media_import takes a public https URL or small base64 data. Then media_get with wait_seconds until ready.",
  "Edit with cut_edit: atomic batches of ops (add_clip, title, trim, move, split, delete, set_clip, duplicate, transition, tracks, scenes, chapters, markers, set_sequence). Refs are ids, exact names or \"V1@2s\"; times are frames or strings (\"2s\", \"0:02;15\", \"clip:Intro:end\"). dry_run checks a batch; cut_undo reverts a batch by its batch_id.",
  "Export with render_create (wait_seconds) and render_download (a signed URL). Share with share_set. Hand a whole task to the cut's own agent with agent_ask.",
  "Errors carry a code, a hint and details (valid values, nearest matches): read them and retry with the fix.",
].join("\n");
