/**
 * Output shapes (MCP structuredContent and `ocl … --json`). Stable: fields are only ever added.
 * Objects are loose (a newer server may add fields; clients ignore what they do not know). Times
 * come as frames (`*_frames`, `start`, `end`, `frame`) AND as a label (`*_tc`: "0:02;15") so an
 * agent can quote them back (the time grammar reads both).
 */
import { z } from "zod";

const iso = z.string().describe("ISO-8601 time (UTC)");
const nullable = <T extends z.ZodType>(t: T) => t.nullable();

export const PersonOut = z.looseObject({ email: z.string().describe("their email address"), name: z.string().describe("display name"), picture: z.string().nullable().describe("photo URL, or null") });
export const RoleOut = z.enum(["owner", "editor", "viewer"]);
export const AccessOut = z.enum(["edit", "view", "none"]);

/** pagination: pass `next_cursor` back as `cursor` until it is null */
export const PageOut = { next_cursor: z.string().nullable().describe("pass back as cursor for the next page; null when this page is the last (everything fit: no more pages)") };

export const CutSummaryOut = z.looseObject({
  id: z.string().describe("the cut's id (UUID)"),
  name: z.string(),
  description: z.string(),
  role: RoleOut.describe("your role on it: owner, editor (may edit) or viewer (read-only)"),
  owner: PersonOut,
  general_access: AccessOut.describe("what everyone else at Exowatt gets: edit, view or none"),
  updated_at: iso,
  duration_frames: z.number().int().nullable().describe("its length in frames (null: not known yet)"),
  fps: z.number().int().nullable().describe("frames per second"),
  url: z.string().describe("the editor link"),
  live: z.number().int().describe("people in it right now"),
});

export const CutOut = CutSummaryOut.extend({
  created_at: iso,
  can_edit: z.boolean().describe("you may change the timeline (owner or editor)"),
  width: z.number().int().nullable().describe("frame width in px"),
  height: z.number().int().nullable().describe("frame height in px"),
  member_count: z.number().int().describe("people with access by name (the owner included)"),
});

export const TrackOut = z.looseObject({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["video", "overlay", "audio"]).describe("video (pictures), overlay (titles and graphics over the video) or audio"),
  index: z.number().int().describe("1-based position in this list (1 = the bottom of the picture stack)"),
  muted: z.boolean().describe("its audio is off"),
  hidden: z.boolean().describe("its picture is off"),
  locked: z.boolean().describe("no edit touches it until unlocked"),
  clips: z.number().int().describe("how many clips it holds"),
});

export const ClipOut = z.looseObject({
  id: z.string().describe("the clip's id (c_…), for cut_edit"),
  track: z.string().describe("track id"),
  track_name: z.string(),
  kind: z.enum(["media", "title", "solid", "generator"]).describe("media (a file from the bin), title (text), solid (a color) or another generator"),
  start: z.number().int().describe("where it starts on the timeline, in frames at the cut's fps"),
  end: z.number().int().describe("where it ends, exclusive, in frames"),
  duration: z.number().int().describe("its length on the timeline, in frames"),
  start_tc: z.string().describe('start as "M:SS;FF" (the time grammar reads it back)'),
  end_tc: z.string().describe('end as "M:SS;FF"'),
  media: z.string().nullable().describe("the media id it plays (null for titles and solids)"),
  media_name: z.string().nullable().describe("that media's file name"),
  in: z.number().int().describe("source in (frames at the cut's fps)"),
  out: z.number().int().describe("source out, exclusive"),
  speed: z.number().describe("playback speed: 1 normal, 2 twice as fast, 0.5 half"),
  volume: z.number().describe("audio gain: 1 unchanged, 0 silent, up to 16"),
  opacity: z.number().describe("0 (invisible) to 1 (opaque)"),
  fit: z.enum(["contain", "cover", "fill"]).describe("how the picture fills the frame: contain (letterbox), cover (crop) or fill (stretch)"),
  fade_in: z.number().int().describe("fade from black / silence at its start, in frames"),
  fade_out: z.number().int().describe("fade to black / silence at its end, in frames"),
  transition_in: z
    .looseObject({
      kind: z.enum(["crossfade", "dip_black"]),
      frames: z.number().int(),
      made: z.looseObject({ head: z.number().int(), tail: z.number().int(), slide: z.number().int() }).optional().describe("how the overlap was made (frames): head/tail handles used, slide = clips moved earlier; removing gives that back"),
    })
    .nullable()
    .describe("the transition from the clip before it on the track, or null"),
  name: z.string().nullable().describe("its own name, if someone named it"),
  color: z.string().nullable().describe("label color"),
  title: z
    .looseObject({ text: z.string(), subtitle: z.string().optional(), align: z.string().optional().describe("center, lower_third or top"), style: z.record(z.string(), z.unknown()).optional().describe("color, bg (the box behind the text), size") })
    .nullable()
    .describe("title clips: the text and its look"),
  solid: z.string().nullable().describe("solid clips: the fill color"),
  transform: z
    .object({ x: z.number(), y: z.number(), scale: z.number() })
    .nullable()
    .optional()
    .describe("where the layer sits: centre x/y (0..1 of the frame), scale (x its fitted size); null = full frame"),
});

export const SceneOut = z.looseObject({ id: z.string().describe("s_…"), name: z.string(), start: z.number().int().describe("frames"), end: z.number().int().describe("frames, exclusive"), start_tc: z.string(), color: z.string(), notes: z.string(), chapter: z.string().nullable().describe("the chapter it belongs to (ch_…), or null") });
export const ChapterOut = z.looseObject({ id: z.string().describe("ch_…"), name: z.string(), color: z.string(), notes: z.string(), scenes: z.array(z.string()).describe("its scenes (ids), in order"), start: z.number().int().nullable().describe("its first scene's start, in frames"), end: z.number().int().nullable().describe("its last scene's end, exclusive") });
export const MarkerOut = z.looseObject({ id: z.string().describe("k_…"), name: z.string(), frame: z.number().int().describe("where it is, in frames"), tc: z.string().describe('"M:SS;FF"'), color: z.string().nullable() });

export const PresenceOut = z.looseObject({
  email: z.string(),
  name: z.string(),
  kind: z.enum(["human", "agent"]).describe("a person, or an agent: the cut's agent (a run) or someone's agent through MCP / the CLI"),
  me: z.boolean().describe("this is you (in a browser)"),
  frame: z.number().int().describe("their playhead; an agent's: where it last worked (the first frame its last edit changed, or the frame it looked at)"),
  tc: z.string(),
  selection: z.array(z.string()).describe("selected clip / scene / chapter / marker ids; an agent's: the clips its last edit touched"),
  playing: z.boolean().describe("their player is running"),
  run_id: z.string().nullable().describe("the cut's agent: the run"),
  via: z.enum(["mcp", "cli"]).nullable().optional().describe("someone's agent: how it connects (MCP or the ocl CLI, with their personal key); null otherwise"),
  client: z.string().nullable().optional().describe("someone's agent: its key's name (\"phi on my laptop\"); `name` reads \"Felipe's agent · phi on my laptop\""),
  doing: z.string().nullable().optional().describe("someone's agent: what its last call did (editing, looking, exporting, …)"),
  this_key: z.boolean().optional().describe("this is the agent of the key you are calling with (you)"),
});

/** measured loudness (R2, FIXES item 5) */
export const AudioLevelsOut = z
  .object({
    lufs: z.number().nullable().describe("integrated loudness, LUFS (EBU R128; null: silent)"),
    peak_db: z.number().nullable().describe("sample peak, dBFS"),
    mean_db: z.number().nullable().describe("mean volume, dB"),
    true_peak_db: z.number().nullable().optional().describe("true peak, dBTP (ebur128 peak=true; absent on files measured before 0.4.1)"),
  })
  .nullable();

export const MediaOut = z.looseObject({
  id: z.string().describe("the media id (UUID), for add_clip"),
  cut_id: z.string(),
  name: z.string().describe("the file name"),
  kind: z.enum(["video", "audio", "image"]),
  mime: z.string().describe("content type"),
  size: z.number().int().describe("bytes"),
  status: z.enum(["uploading", "processing", "ready", "failed"]).describe("uploading (bytes not in yet), processing (being probed; placeable once its length is known), ready, failed (see error)"),
  error: z.string().nullable().describe("why it failed"),
  proxy_status: z.string().describe("the small edit copy of a video: none, queued, processing, ready or failed (it plays from the original meanwhile)"),
  duration_frames: z.number().int().nullable().describe("at the media's fps"),
  duration_seconds: z.number().nullable(),
  cut_frames: z.number().int().nullable().describe("its length in frames at the CUT's fps (what clip in/out use)"),
  fps: z.number().nullable().describe("the file's own frame rate"),
  width: z.number().int().nullable().describe("picture width in px (video, image)"),
  height: z.number().int().nullable().describe("picture height in px"),
  has_audio: z.boolean().nullable().describe("it has a sound track"),
  audio_levels: AudioLevelsOut.optional().describe("its sound's measured loudness (null: no audio or not measured yet); add_clip target_lufs uses it"),
  used_by: z.array(z.string()).describe("ids of the clips that use it"),
  created_by: z.string().describe("who added it (email)"),
  created_at: iso,
});

export const RenderOut = z.looseObject({
  id: z.string(),
  cut_id: z.string(),
  preset: z.enum(["preview", "final", "master"]).describe("preview (fast, small), final (full quality) or master (upload quality)"),
  status: z.enum(["queued", "rendering", "uploading", "ready", "failed", "cancelled"]).describe("queued (waiting its turn), rendering, uploading (storing the file), ready (download it), failed (see error) or cancelled"),
  done: z.boolean().describe("ready, failed or cancelled"),
  progress: z.looseObject({ step: z.number(), steps: z.number(), label: z.string(), done: z.number(), total: z.number(), unit: z.string(), percent: z.number().nullable() }).nullable(),
  chapter: z.string().nullable().describe("only this chapter (id)"),
  start: z.number().int().nullable().describe("range start, frames"),
  end: z.number().int().nullable().describe("range end, exclusive"),
  error: z.string().nullable().describe("why it failed"),
  size: z.number().int().nullable().describe("the MP4's bytes, once ready"),
  duration_frames: z.number().int().nullable().describe("the export's length in frames"),
  audio_levels: AudioLevelsOut.optional().describe("the mix's measured loudness, once ready"),
  reused_frames: z.number().int().nullable().optional().describe("once ready: frames reused from earlier exports of this cut (unchanged chunks) instead of rendered again; duration_frames - reused_frames were rendered"),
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
  done: z.boolean().describe("done, failed or cancelled"),
  summary: z.string().nullable().describe("the agent's own summary of what it did"),
  error: z.string().nullable(),
  edits: z.number().int().describe("timeline writes it made"),
  can_edit: z.boolean().describe("it had the edit tools (the asker could edit); false: it only answered"),
  can_revert: z.boolean().describe("finished with edits and not reverted yet (agent_run_revert)"),
  via: z.enum(["app", "mcp", "cli"]).describe("where it was asked: the Agent panel, MCP or the CLI"),
  steps: z.number().int().describe("tool calls so far"),
  queue_position: z.number().int().nullable().describe("queued runs: how many are ahead (0 = next)"),
  reverted_at: iso.nullable(),
  created_at: iso,
  finished_at: iso.nullable(),
});

export const VersionOut = z.looseObject({ n: z.number().int().describe("the version number (version_get, version_restore)"), kind: z.string().describe("auto (saved while people edit), manual (a document write or version_save), restore or import"), summary: z.string().describe("what changed since the version before"), by: PersonOut.nullable().describe("who made most of those changes"), created_at: iso });
export const LogOut = z.looseObject({
  id: z.string().describe("the entry id (cut_activity since)"),
  at: iso,
  by: z.string().describe("who (email; the agent's own address for agent edits)"),
  name: z.string(),
  kind: z.enum(["human", "agent", "system"]).or(z.string()),
  summary: z.string().describe("what changed, past tense"),
  on_behalf_of: z.string().nullable().describe("agent edits: who asked"),
  run_id: z.string().nullable().describe("agent edits: the run"),
  batch_id: z.string().nullable().describe("MCP/CLI edits: pass to cut_undo"),
  undone: z.boolean().describe("that batch was undone (cut_undo)"),
  undoes: z.string().nullable().optional().describe("an undo: the batch it undid (undoing an undo redoes it)"),
});
export const ChatOut = z.looseObject({ id: z.string(), role: z.enum(["user", "agent", "tool"]).describe("user (a person's request), agent (its reply) or tool (one of its steps)"), by: z.string(), name: z.string(), text: z.string(), at: iso, run_id: z.string().nullable(), status: z.string().describe("pending, streaming (still being written), done or error"), tool: z.string().nullable().describe("steps: which tool") });
export const MemberOut = PersonOut.extend({ role: RoleOut, added_by: z.string().nullable().describe("who shared it with them"), added_at: iso.nullable() });
export const KeyOut = z.looseObject({ id: z.string(), name: z.string(), prefix: z.string().describe("the start of the key (ocl_3fa9…), never the secret"), created_at: iso, last_used_at: iso.nullable().describe("within a minute"), revoked_at: iso.nullable().describe("set once revoked: it no longer works"), current: z.boolean().optional().describe("true: the key making this call") });
export const PersonHitOut = PersonOut.extend({ title: z.string().nullable().describe("job title (directory)"), department: z.string().nullable(), source: z.enum(["users", "bingo"]).describe("users: signed in here before; bingo: from the Exowatt directory") });

/** a signed, single-object, expiring transfer URL */
export const TransferOut = z.looseObject({
  url: z.string().describe("absolute; needs no Authorization header; never log or share it"),
  method: z.enum(["PUT", "GET"]),
  headers: z.record(z.string(), z.string()).describe("headers the request must send (PUT: content-type)"),
  expires_at: iso,
  max_bytes: z.number().int().nullable().describe("PUT: the most bytes the server takes (the declared size)"),
  curl: z.string().describe('a ready command, e.g. curl -fT ./a.mp4 -H "content-type: video/mp4" "<url>"'),
});

/** one concrete change of a write (shared/model/changes.ts `Change`) */
const ChangeRangeOut = z.looseObject({ start: z.number().int(), end: z.number().int(), track: z.string().optional(), in: z.number().int().optional(), out: z.number().int().optional() });
export const ChangeOut = z.looseObject({
  kind: z.enum(["clip", "track", "scene", "chapter", "marker", "sequence"]),
  id: z.string(),
  name: z.string(),
  action: z.enum(["created", "removed", "moved", "trimmed", "extended", "retimed", "changed"]),
  before: ChangeRangeOut.nullable().optional().describe("frames [start, end); clips add track and source in/out"),
  after: ChangeRangeOut.nullable().optional(),
  fields: z.array(z.looseObject({ field: z.string(), from: z.unknown(), to: z.unknown() })).optional().describe('other fields old -> new ("volume", "generator.text")'),
  text: z.string().describe("one line with the id and before -> after"),
});
export const ChangesOut = z.array(ChangeOut).describe("every touched clip/track/scene/chapter/marker/sequence, complete");

/** the per-op result lines of an edit */
export const OpResultOut = z.looseObject({ index: z.number().int().describe("the op's place in the batch, from 0"), op: z.string(), summary: z.string().describe("what it did, past tense"), clips: z.array(z.string()).describe("clips it created or changed"), frame: nullable(z.number().int()).describe("where it happened"), changed: z.boolean().describe("false: it was already so"), changes: ChangesOut.optional() });

export const EditResultOut = z.looseObject({
  written: z.boolean().describe("false for dry runs and batches that changed nothing"),
  dry_run: z.boolean(),
  batch_id: z.string().nullable().describe("pass to cut_undo to revert this batch; null when nothing was written"),
  summary: z.string().describe("the whole batch in words (where things ended up), as the activity feed shows it"),
  plan_id: z.string().optional().describe("seed of the ids this batch makes: a dry run's ids are the write's; pass it to the write to keep them even if the cut changed"),
  results: z.array(OpResultOut).describe("one line per op"),
  changes: ChangesOut,
  clips: z.array(z.string()).describe("clips created or changed"),
  duration_frames: z.number().int().describe("the cut's length after the batch, frames"),
  duration_tc: z.string(),
  log_id: z.string().nullable().describe("its activity entry"),
  audit_id: z.string().describe("this call's id in the server's audit log"),
});

export const FrameImageOut = z.looseObject({
  frame: z.number().int().describe("the frame shown"),
  tc: z.string().describe('the same as "M:SS;FF"'),
  width: z.number().int().describe("image width, px"),
  height: z.number().int().describe("image height, px"),
  mime: z.enum(["image/jpeg", "image/png"]),
  bytes: z.number().int().describe("the image's size"),
});
