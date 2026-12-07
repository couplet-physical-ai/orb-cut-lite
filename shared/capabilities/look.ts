/** Seeing the cut: a frame, a storyboard, who is in it. */
import { z } from "zod";
import { capability, cut, FORCE_FLAG, OUT_FLAG, READ } from "./define";
import { FrameImageOut, PresenceOut } from "./outputs";
import { TrackRef } from "./refs";
import { Position, Time } from "./time";

/** storyboard limits (the server enforces them) */
export const STORYBOARD_LIMITS = {
  maxCells: 48,
  defaultCount: 12,
  cellWidth: { min: 96, max: 640, default: 320 },
  /** the whole image, longest side */
  maxSide: 4096,
  /** bytes of the encoded image (MCP image content stays small) */
  maxBytes: 4 * 1024 * 1024,
  /** wall clock for the whole board; cells not drawn by then come back as placeholders */
  timeoutMs: 60_000,
} as const;

export const cut_frame = capability({
  name: "cut_frame",
  group: "look",
  title: "See a frame",
  summary: "See one frame of the timeline as an image (what the export shows at that time)",
  description: [
    "One composited frame of the live timeline as an image, exactly as an export draws it (tracks, titles, transform, fades, transitions). Check edits with it; overview: cut_storyboard; a source file: media_frame.",
    "",
    'Example: `{"cut": "Launch teaser", "at": "0:02;15", "width": 960}`.',
  ].join("\n"),
  input: z.strictObject({
    cut,
    at: Position.describe("the timeline time to show (a time, \"end - 1f\", \"clip:Intro\", \"marker:Beat\", \"playhead\", …)"),
    width: z.number().int().min(64).max(1920).optional().describe("image width in px (default 640; the height follows the cut's aspect); a JPEG"),
  }),
  output: FrameImageOut,
  annotations: READ,
  role: "viewer",
  errors: ["not_in_cut", "media_not_ready", "media_missing", "render_failed", "unavailable"],
  image: true,
  rest: ["GET /api/cuts/:id/frame"],
  cli: { path: ["frame"], aliases: [["cut", "frame"]], positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "at", label: "TIME" }], flags: { width: { short: "w" } }, transfer: "image", local: { ...OUT_FLAG, ...FORCE_FLAG } },
  examples: [
    { title: "Look at 2.5 s", mcp: { cut: "Launch teaser", at: "2.5s" }, cli: "ocl frame 2.5s -o look.jpg" },
    { title: "The first frame of a clip", mcp: { cut: "Launch teaser", at: "clip:Intro" }, cli: "ocl frame clip:Intro" },
  ],
  today: { mcp: "cut_frame (frame, width ≤ 1280)", cli: "ocl frame CUT FRAME" },
});

export const cut_storyboard = capability({
  name: "cut_storyboard",
  group: "look",
  title: "See a storyboard",
  summary: "See many frames of the timeline at once: one image with a labelled grid of frames (evenly spaced, at given times, or one per clip / scene / chapter / marker)",
  description: [
    `The cheapest way to SEE a whole edit: one image, a grid of composited frames, each labelled in a strip BELOW it (time and clip or scene; in a transition "“A” -> “B” (crossfade)"); \`cells[].layers\` lists every layer in each frame, top first. Frames: ONE of \`count\` (evenly spaced; default ${STORYBOARD_LIMITS.defaultCount}), \`at\` (times) or \`per\` (one per clip, scene, chapter or marker); at most ${STORYBOARD_LIMITS.maxCells}. Media still processing gives a labelled placeholder (cells[].error).`,
    "",
    'Example: `{"cut": "Launch teaser", "per": "scene"}`, or `{"cut": "Launch teaser", "count": 16, "from": "0s", "to": "30s", "columns": 4}`.',
  ].join("\n"),
  input: z.strictObject({
    cut,
    count: z.number().int().min(1).max(STORYBOARD_LIMITS.maxCells).optional().describe(`this many frames, evenly spaced over the cut or from/to (default ${STORYBOARD_LIMITS.defaultCount}; the mode used when neither at nor per is given)`),
    at: z.array(Position).min(1).max(STORYBOARD_LIMITS.maxCells).optional().describe("these exact times"),
    per: z.enum(["clip", "scene", "chapter", "marker"]).optional().describe("one frame per clip (of `track`), scene, chapter or marker"),
    track: TrackRef.optional().describe("with per: clip, whose clips (default the first video track, V1)"),
    pick: z.enum(["middle", "start"]).optional().describe("with per: which frame of each clip/scene/chapter (default middle)"),
    from: Time.optional().describe("only this part of the cut: start (default 0)"),
    to: Time.optional().describe("only this part of the cut: end, exclusive (default the end)"),
    columns: z.number().int().min(1).max(12).optional().describe("grid columns (default: about square, wider for portrait cuts)"),
    cell_width: z.number().int().min(STORYBOARD_LIMITS.cellWidth.min).max(STORYBOARD_LIMITS.cellWidth.max).optional().describe(`each frame's width in px (default ${STORYBOARD_LIMITS.cellWidth.default})`),
    labels: z.boolean().optional().describe("draw each frame's label in a strip below it (default true)"),
    format: z.enum(["jpeg", "png"]).optional().describe("jpeg (default) or png"),
  }),
  output: z.looseObject({
    width: z.number().int(),
    height: z.number().int(),
    columns: z.number().int(),
    rows: z.number().int(),
    mime: z.enum(["image/jpeg", "image/png"]),
    bytes: z.number().int(),
    cells: z.array(
      z.looseObject({
        index: z.number().int().describe("0-based, left to right, top to bottom"),
        frame: z.number().int(),
        tc: z.string(),
        label: z.string().describe("the full label (the image wraps it to two lines and may drop file extensions)"),
        clips: z.array(z.string()).describe("clips visible there, bottom to top"),
        layers: z
          .array(
            z.object({
              clip: z.string(),
              name: z.string().nullable(),
              track: z.string(),
              track_name: z.string(),
              kind: z.enum(["video", "image", "title", "solid", "missing"]),
              transition: z.object({ kind: z.enum(["crossfade", "dip_black"]), role: z.enum(["outgoing", "incoming"]) }).nullable(),
            }),
          )
          .optional()
          .describe("every layer drawn there, top first"),
        scene: z.string().nullable(),
        error: z.string().nullable().describe("why the cell is a placeholder (media processing, timed out)"),
      }),
    ),
  }),
  annotations: READ,
  role: "viewer",
  errors: ["not_in_cut", "empty_range", "too_large", "unavailable"],
  image: true,
  cli: {
    path: ["storyboard"],
    aliases: [["cut", "storyboard"], ["board"]],
    positionals: [{ field: "cut", label: "CUT", optional: true }],
    flags: { count: { short: "c" } },
    transfer: "image",
    local: { ...OUT_FLAG, ...FORCE_FLAG },
  },
  examples: [
    { title: "One frame per scene", mcp: { cut: "Launch teaser", per: "scene" }, cli: "ocl storyboard --per scene -o scenes.jpg" },
    { title: "16 frames over the first 30 s", mcp: { cut: "Launch teaser", count: 16, to: "30s", columns: 4 }, cli: "ocl storyboard -c 16 --to 30s --columns 4" },
  ],
});

export const cut_presence = capability({
  name: "cut_presence",
  group: "look",
  title: "Who is in the cut",
  summary: "See who has the cut open right now: their playheads and selections (people and agents)",
  description:
    'Everyone in the cut now: people (playhead, selection, playing) and agents (`this_key`: yours via MCP). `me: true` marks your browser session: its playhead and selection are what cut_edit means by "playhead" and "@selection".\n\nExample: `{"cut": "Launch teaser"}` -> "Ada is at 0:12;04 with “Intro” selected; the Orb Agent is at 0:30".',
  input: z.strictObject({ cut }),
  output: z.looseObject({ people: z.array(PresenceOut) }),
  annotations: READ,
  role: "viewer",
  errors: [],
  cli: { path: ["who"], aliases: [["presence"], ["cut", "who"]], positionals: [{ field: "cut", label: "CUT", optional: true }] },
  examples: [{ title: "Who is here", mcp: { cut: "Launch teaser" }, cli: "ocl who" }],
});
