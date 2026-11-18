/**
 * Output shapes (MCP structuredContent and `ocl … --json`). Stable: fields are only ever added.
 * Objects are loose (a newer server may add fields; clients ignore what they do not know). Times
 * come as frames (`*_frames`, `start`, `end`, `frame`) AND as a label (`*_tc`: "0:02;15") so an
 * agent can quote them back (the time grammar reads both).
 */
import { z } from "zod";

const iso = z.string().describe("ISO-8601 time (UTC)");
const nullable = <T extends z.ZodType>(t: T) => t.nullable();

export const PersonOut = z.looseObject({ email: z.string(), name: z.string(), picture: z.string().nullable() });
export const RoleOut = z.enum(["owner", "editor", "viewer"]);
export const AccessOut = z.enum(["edit", "view", "none"]);

/** pagination: pass `next_cursor` back as `cursor` until it is null */
export const PageOut = { next_cursor: z.string().nullable().describe("pass back as cursor for the next page; null at the end") };

export const CutSummaryOut = z.looseObject({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  role: RoleOut.describe("your role on it"),
  owner: PersonOut,
  general_access: AccessOut,
  updated_at: iso,
  duration_frames: z.number().int().nullable(),
  fps: z.number().int().nullable(),
  url: z.string().describe("the editor link"),
  live: z.number().int().describe("people in it right now"),
});

export const CutOut = CutSummaryOut.extend({
  created_at: iso,
  can_edit: z.boolean(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  member_count: z.number().int(),
});

export const TrackOut = z.looseObject({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["video", "overlay", "audio"]),
  index: z.number().int().describe("1-based position in this list (1 = the bottom of the picture stack)"),
  muted: z.boolean(),
  hidden: z.boolean(),
  locked: z.boolean(),
  clips: z.number().int(),
});

export const ClipOut = z.looseObject({
  id: z.string(),
  track: z.string().describe("track id"),
  track_name: z.string(),
  kind: z.enum(["media", "title", "solid", "generator"]),
  start: z.number().int(),
  end: z.number().int().describe("exclusive"),
  duration: z.number().int(),
  start_tc: z.string(),
  end_tc: z.string(),
  media: z.string().nullable(),
  media_name: z.string().nullable(),
  in: z.number().int().describe("source in (frames at the cut's fps)"),
  out: z.number().int().describe("source out, exclusive"),
  speed: z.number(),
  volume: z.number(),
  opacity: z.number(),
  fit: z.enum(["contain", "cover", "fill"]),
  fade_in: z.number().int(),
  fade_out: z.number().int(),
  transition_in: z.looseObject({ kind: z.enum(["crossfade", "dip_black"]), frames: z.number().int() }).nullable(),
  name: z.string().nullable(),
  color: z.string().nullable().describe("label color"),
  title: z.looseObject({ text: z.string(), subtitle: z.string().optional(), align: z.string().optional(), style: z.record(z.string(), z.unknown()).optional() }).nullable(),
  solid: z.string().nullable().describe("solid clips: the fill color"),
});

export const SceneOut = z.looseObject({ id: z.string(), name: z.string(), start: z.number().int(), end: z.number().int(), start_tc: z.string(), color: z.string(), notes: z.string(), chapter: z.string().nullable() });
export const ChapterOut = z.looseObject({ id: z.string(), name: z.string(), color: z.string(), notes: z.string(), scenes: z.array(z.string()), start: z.number().int().nullable(), end: z.number().int().nullable() });
export const MarkerOut = z.looseObject({ id: z.string(), name: z.string(), frame: z.number().int(), tc: z.string(), color: z.string().nullable() });

export const PresenceOut = z.looseObject({
  email: z.string(),
  name: z.string(),
  kind: z.enum(["human", "agent"]),
  me: z.boolean().describe("this is you (in a browser)"),
  frame: z.number().int().describe("their playhead"),
  tc: z.string(),
  selection: z.array(z.string()).describe("selected clip / scene / chapter / marker ids"),
  playing: z.boolean(),
  run_id: z.string().nullable(),
});

export const MediaOut = z.looseObject({
  id: z.string(),
  cut_id: z.string(),
  name: z.string(),
  kind: z.enum(["video", "audio", "image"]),
  mime: z.string(),
  size: z.number().int().describe("bytes"),
  status: z.enum(["uploading", "processing", "ready", "failed"]),
  error: z.string().nullable(),
  proxy_status: z.string(),
  duration_frames: z.number().int().nullable().describe("at the media's fps"),
  duration_seconds: z.number().nullable(),
  cut_frames: z.number().int().nullable().describe("its length in frames at the CUT's fps (what clip in/out use)"),
  fps: z.number().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  has_audio: z.boolean().nullable(),
  used_by: z.array(z.string()).describe("ids of the clips that use it"),
  created_by: z.string(),
  created_at: iso,
});

export const RenderOut = z.looseObject({
  id: z.string(),
  cut_id: z.string(),
  preset: z.enum(["preview", "final"]),
  status: z.enum(["queued", "rendering", "uploading", "ready", "failed", "cancelled"]),
  done: z.boolean().describe("ready, failed or cancelled"),
  progress: z.looseObject({ step: z.number(), steps: z.number(), label: z.string(), done: z.number(), total: z.number(), unit: z.string(), percent: z.number().nullable() }).nullable(),
  chapter: z.string().nullable(),
  start: z.number().int().nullable(),
  end: z.number().int().nullable(),
  error: z.string().nullable(),
  size: z.number().int().nullable(),
  duration_frames: z.number().int().nullable(),
  watch_url: z.string().describe("the watch page (absolute; needs sign-in)"),
  by: PersonOut,
  created_at: iso,
  finished_at: iso.nullable(),
});

export const RunOut = z.looseObject({
  id: z.string(),
  cut_id: z.string(),
  by: PersonOut,
  prompt: z.string(),
  model: z.enum(["sonnet", "opus"]),
  status: z.enum(["queued", "running", "done", "failed", "cancelled"]),
  done: z.boolean(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  edits: z.number().int(),
  can_edit: z.boolean(),
  can_revert: z.boolean(),
  via: z.enum(["app", "mcp", "cli"]),
  steps: z.number().int(),
  queue_position: z.number().int().nullable(),
  reverted_at: iso.nullable(),
  created_at: iso,
  finished_at: iso.nullable(),
});

export const VersionOut = z.looseObject({ n: z.number().int(), kind: z.string(), summary: z.string(), by: PersonOut.nullable(), created_at: iso });
export const LogOut = z.looseObject({
  id: z.string(),
  at: iso,
  by: z.string(),
  name: z.string(),
  kind: z.enum(["human", "agent", "system"]).or(z.string()),
  summary: z.string(),
  on_behalf_of: z.string().nullable(),
  run_id: z.string().nullable(),
  batch_id: z.string().nullable().describe("MCP/CLI edits: pass to cut_undo"),
  undone: z.boolean(),
});
export const ChatOut = z.looseObject({ id: z.string(), role: z.enum(["user", "agent", "tool"]), by: z.string(), name: z.string(), text: z.string(), at: iso, run_id: z.string().nullable(), status: z.string(), tool: z.string().nullable() });
export const MemberOut = PersonOut.extend({ role: RoleOut, added_by: z.string().nullable(), added_at: iso.nullable() });
export const KeyOut = z.looseObject({ id: z.string(), name: z.string(), prefix: z.string(), created_at: iso, last_used_at: iso.nullable(), revoked_at: iso.nullable() });
export const PersonHitOut = PersonOut.extend({ title: z.string().nullable(), department: z.string().nullable(), source: z.enum(["users", "bingo"]) });

/** a signed, single-object, expiring transfer URL */
export const TransferOut = z.looseObject({
  url: z.string().describe("absolute; needs no Authorization header; never log or share it"),
  method: z.enum(["PUT", "GET"]),
  headers: z.record(z.string(), z.string()).describe("headers the request must send (PUT: content-type)"),
  expires_at: iso,
  max_bytes: z.number().int().nullable().describe("PUT: the most bytes the server takes (the declared size)"),
  curl: z.string().describe('a ready command, e.g. curl -fT ./a.mp4 -H "content-type: video/mp4" "<url>"'),
});

/** the per-op result lines of an edit */
export const OpResultOut = z.looseObject({ index: z.number().int(), op: z.string(), summary: z.string(), clips: z.array(z.string()), frame: nullable(z.number().int()), changed: z.boolean() });

export const EditResultOut = z.looseObject({
  written: z.boolean().describe("false for dry runs and batches that changed nothing"),
  dry_run: z.boolean(),
  batch_id: z.string().nullable().describe("pass to cut_undo to revert this batch; null when nothing was written"),
  summary: z.string(),
  results: z.array(OpResultOut),
  clips: z.array(z.string()).describe("clips created or changed"),
  duration_frames: z.number().int(),
  duration_tc: z.string(),
  log_id: z.string().nullable(),
  audit_id: z.string(),
});

export const FrameImageOut = z.looseObject({
  frame: z.number().int(),
  tc: z.string(),
  width: z.number().int(),
  height: z.number().int(),
  mime: z.enum(["image/jpeg", "image/png"]),
  bytes: z.number().int(),
});
