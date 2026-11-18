/**
 * Which capabilities the server implements as defined in this registry (generated MCP tool with
 * this input, output and error model). Worker A (server) adds a name when its handler, MCP
 * registration and tests land. tests/capabilities/parity.test.ts reports the rest as pending;
 * tests/capabilities/server-tools.test.ts checks every name here has a server handler.
 */
import type { CapabilityName } from "./index";

export const SERVER_DONE: readonly CapabilityName[] = [
  "whoami",
  "cut_list",
  "cut_get",
  "cut_create",
  "cut_update",
  "cut_delete",
  "cut_edit",
  "cut_undo",
  "cut_doc_get",
  "cut_doc_put",
  "cut_frame",
  "cut_storyboard",
  "cut_presence",
  "version_list",
  "version_get",
  "version_save",
  "version_restore",
  "cut_activity",
  "chat_list",
  "share_get",
  "share_set",
  "share_remove",
  "people_search",
  "media_list",
  "media_get",
  "media_upload",
  "media_import",
  "media_update",
  "media_delete",
  "media_download",
  "media_frame",
  "render_create",
  "render_get",
  "render_list",
  "render_cancel",
  "render_download",
  "agent_ask",
  "agent_run_list",
  "agent_run_get",
  "agent_run_cancel",
  "agent_run_revert",
  "key_list",
  "key_revoke",
];
