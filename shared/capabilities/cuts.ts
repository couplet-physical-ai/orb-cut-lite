/** Cuts: list, read, create, rename, archive. */
import { z } from "zod";
import { ADD, capability, cursor, cut, idempotencyKey, limit, READ, REMOVE, SET } from "./define";
import { ChapterOut, ClipOut, CutOut, CutSummaryOut, MarkerOut, PageOut, PresenceOut, SceneOut, TrackOut } from "./outputs";
import { TrackRef } from "./refs";
import { Time } from "./time";

export const cut_list = capability({
  name: "cut_list",
  group: "cuts",
  title: "List cuts",
  summary: "List the cuts you can open, newest activity first",
  description: [
    "The cuts you can open, newest activity first: id, name, your role, owner, length, who is in it, the link. Paged; `query` filters by name.",
    "",
    'Example: `{"scope": "mine", "query": "teaser"}` -> "3d31b3c1-…  “Launch teaser”  owner · 0:42 · 2 people in it".',
  ].join("\n"),
  input: z.strictObject({
    scope: z.enum(["all", "mine", "shared"]).optional().describe("all (default): everything you can open; mine: you own; shared: shared with you by name"),
    query: z.string().trim().max(200).optional().describe("only cuts whose name contains this (case-insensitive)"),
    limit: limit(100, 25),
    cursor,
  }),
  output: z.looseObject({ cuts: z.array(CutSummaryOut), ...PageOut }),
  annotations: READ,
  role: "signed_in",
  errors: [],
  legacyNames: [],
  rest: ["GET /api/cuts"],
  cli: { path: ["cut", "ls"], aliases: [["ls"], ["list"], ["cut", "list"], ["cuts"]], positionals: [{ field: "query", label: "QUERY", optional: true }] },
  examples: [
    { title: "Your own cuts", mcp: { scope: "mine" }, cli: "ocl ls --scope mine" },
    { title: "Find a cut by name", mcp: { query: "teaser" }, cli: "ocl ls teaser --json" },
  ],
  today: { mcp: "cut_list", cli: "ocl ls" },
});

export const cut_get = capability({
  name: "cut_get",
  group: "cuts",
  title: "Read a cut",
  summary: "Read a cut: its details and its timeline (tracks, clips, titles, scenes, chapters, markers) with ids and times",
  description: [
    "One cut as text and data: format, length, every track and clip (id, [start, end) in frames and \"0:02;15\", media, source in/out, every property), scenes, chapters, markers and who is in it now. Its ids go into cut_edit.",
    "",
    "`from` / `to` / `tracks` narrow the clips; `detail: \"summary\"` skips the clip list (cheap).",
    "",
    'Example: `{"cut": "Launch teaser", "from": "0s", "to": "10s"}`.',
  ].join("\n"),
  input: z.strictObject({
    cut,
    detail: z.enum(["timeline", "summary"]).optional().describe("timeline (default): everything; summary: details, tracks and counts, no clips"),
    from: Time.optional().describe("only clips that end after this time"),
    to: Time.optional().describe("only clips that start before this time"),
    tracks: z.array(TrackRef).max(50).optional().describe("only clips on these tracks"),
    max_clips: z.number().int().min(1).max(2000).optional().describe("at most this many clips (default 500); clips_truncated says when more exist"),
  }),
  output: z.looseObject({
    cut: CutOut,
    fps: z.number().int().describe("frames per second: every frame number is at this rate"),
    width: z.number().int().describe("frame width, px"),
    height: z.number().int().describe("frame height, px"),
    background: z.string().describe("what shows where no clip covers the frame (#RRGGBB)"),
    loudness: z
      .object({ lufs: z.number().describe("integrated loudness target, LUFS"), true_peak_db: z.number().describe("true-peak ceiling, dBTP") })
      .nullable()
      .optional()
      .describe("the master loudness target every export masters its mix to (set_sequence loudness_lufs / true_peak_db); null: off, the mix is exported as it is"),
    duration_frames: z.number().int().describe("the cut's length: the end of its last clip, frames"),
    duration_tc: z.string().describe('the same as "M:SS;FF"'),
    tracks: z.array(TrackOut).describe("bottom of the picture stack first (index 1)"),
    clips: z.array(ClipOut).describe("in time order (the matching ones, with from/to/tracks)"),
    clips_truncated: z.boolean().describe("more clips match than max_clips: narrow from/to/tracks"),
    scenes: z.array(SceneOut),
    chapters: z.array(ChapterOut),
    markers: z.array(MarkerOut),
    people: z.array(PresenceOut).describe("who is in the cut now"),
    version: z.number().int().describe("the latest saved version (cut_doc_put base_version)"),
  }),
  annotations: READ,
  role: "viewer",
  errors: ["not_in_cut"],
  rest: ["GET /api/cuts/:id"],
  cli: { path: ["cut", "show"], aliases: [["show"], ["cut", "get"]], positionals: [{ field: "cut", label: "CUT", optional: true }] },
  examples: [
    { title: "Read the whole timeline", mcp: { cut: "Launch teaser" }, cli: 'ocl show "Launch teaser"' },
    { title: "Just the first 10 seconds of V1", mcp: { cut: "3d31b3c1", to: "10s", tracks: ["V1"] }, cli: "ocl show 3d31b3c1 --to 10s --tracks V1 --json" },
  ],
  today: { mcp: "cut_get", cli: "ocl show" },
});

export const cut_create = capability({
  name: "cut_create",
  group: "cuts",
  title: "Create a cut",
  summary: "Create a new, empty cut (or one seeded from an orb-cut/1 document)",
  description: [
    "Make a cut you own (a name, a format or even width × height, a frame rate), with empty tracks V1, V2, Titles and A1. New cuts are collaborative: everyone at Exowatt with the link can EDIT them (general_access \"edit\", the default); pass `general_access: \"view\"` or `\"none\"`, or use share_set later. `doc` seeds it from an orb-cut/1 document (its media must then be uploaded into THIS cut). Returns the cut and its editor link.",
    "",
    'Example: `{"name": "Launch teaser", "format": "1080x1920", "fps": 30}`.',
  ].join("\n"),
  input: z.strictObject({
    name: z.string().trim().min(1).max(200).describe("the cut's name"),
    description: z.string().trim().max(2000).optional().describe("what it is for"),
    format: z.enum(["1920x1080", "1080x1920", "3840x2160", "1080x1080"]).optional().describe("frame size (default 1920x1080, landscape HD)"),
    width: z.number().int().min(16).max(8192).optional().describe("custom width (even), instead of format"),
    height: z.number().int().min(16).max(8192).optional().describe("custom height (even), instead of format"),
    fps: z.number().int().min(1).max(240).optional().describe("frame rate (default 30; the editor offers 30, 24, 25, 60); fixed once clips exist"),
    background: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("background color, #RRGGBB (default #000000)"),
    doc: z.record(z.string(), z.unknown()).optional().describe("a whole orb-cut/1 document to start from (overrides format/fps/background); validated, 422 invalid_doc when broken"),
    general_access: z.enum(["edit", "view", "none"]).optional().describe("what everyone else at Exowatt gets: edit (default), view, or none (only people you share it with)"),
    idempotency_key: idempotencyKey,
  }),
  output: z.looseObject({ cut: CutOut }),
  annotations: ADD,
  role: "signed_in",
  errors: ["invalid_doc", "too_large"],
  rest: ["POST /api/cuts"],
  cli: {
    path: ["cut", "new"],
    aliases: [["new"], ["create"], ["cut", "create"]],
    positionals: [{ field: "name", label: "NAME" }],
    flags: { description: { short: "d" } },
    files: ["description"],
    local: { open: { type: "boolean", help: "open it in the browser" }, use: { type: "boolean", help: "make it the current cut (like `ocl use`)" } },
  },
  examples: [
    { title: "A vertical cut", mcp: { name: "Launch teaser", format: "1080x1920" }, cli: 'ocl new "Launch teaser" --format 1080x1920 --use' },
    { title: "A private cut (only people you share it with)", mcp: { name: "Board draft", general_access: "none" }, cli: 'ocl new "Board draft" --general-access none' },
    { title: "From a document", mcp: { name: "Copy of titles", doc: { schema: "orb-cut/1", "…": "…" } }, cli: 'ocl new "Copy of titles" --doc @titles.cut.json' },
  ],
  today: { cli: "ocl new" },
});

export const cut_update = capability({
  name: "cut_update",
  group: "cuts",
  title: "Rename a cut",
  summary: "Rename a cut or change its description",
  description:
    "Change a cut's name and/or description (editor role). Everyone in it sees the new name at once. Who can open it is share_set's job (members, general access).\n\nExample: `{\"cut\": \"Untitled cut\", \"name\": \"Launch teaser\"}`.",
  input: z.strictObject({
    cut,
    name: z.string().trim().min(1).max(200).optional().describe("the cut's new name"),
    description: z.string().trim().max(2000).optional().describe("new description (\"\" clears it)"),
  }),
  output: z.looseObject({ cut: CutOut }),
  annotations: SET,
  role: "editor",
  errors: [],
  rest: ["PATCH /api/cuts/:id"],
  cli: { path: ["cut", "update"], aliases: [["cut", "rename"], ["rename"]], positionals: [{ field: "cut", label: "CUT", optional: true }], flags: { description: { short: "d" } }, files: ["description"] },
  examples: [{ title: "Rename", mcp: { cut: "Untitled cut", name: "Launch teaser" }, cli: 'ocl cut update "Untitled cut" --name "Launch teaser"' }],
});

export const cut_delete = capability({
  name: "cut_delete",
  group: "cuts",
  title: "Delete (archive) a cut",
  summary: "Archive a cut you own: it disappears for everyone and open editors close",
  description:
    "Archive a cut (owner only): it leaves everyone's list, every open editor and connection to it closes, and nobody can open it any more. The document, versions and media are kept on the server (an admin can restore it); there is no un-archive tool.\n\nExample: `{\"cut\": \"Old draft\"}`.",
  input: z.strictObject({ cut }),
  output: z.looseObject({ id: z.string(), name: z.string(), archived_at: z.string().describe("when it was archived (ISO-8601)") }),
  annotations: REMOVE,
  role: "owner",
  errors: [],
  rest: ["DELETE /api/cuts/:id"],
  cli: { path: ["cut", "rm"], aliases: [["cut", "delete"], ["cut", "archive"]], positionals: [{ field: "cut", label: "CUT" }], confirm: true },
  examples: [{ title: "Archive a draft", mcp: { cut: "Old draft" }, cli: 'ocl cut rm "Old draft" --yes' }],
});
