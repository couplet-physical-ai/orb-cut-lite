/** Exports: queue, follow, list, cancel, download. */
import { z } from "zod";
import { ADD, capability, cursor, cut, FORCE_FLAG, idempotencyKey, limit, OUT_FLAG, READ, REMOVE, waitSeconds } from "./define";
import { PageOut, RenderOut, TransferOut } from "./outputs";
import { ChapterRef, RenderRef } from "./refs";
import { Position } from "./time";

export const render_create = capability({
  name: "render_create",
  group: "renders",
  title: "Export a cut",
  summary: "Export a cut to MP4 (the whole cut, a range, or a chapter); optionally wait for it",
  description: [
    "Queue an MP4 export of the live timeline (editor role): the whole cut, a range (start/end) or one chapter. One render runs at a time; everyone sees the progress. `wait_seconds` waits, else render_get; then render_download.",
    "",
    'Example: `{"cut": "Launch teaser", "preset": "final", "chapter": "Intro", "wait_seconds": 120}`.',
  ].join("\n"),
  input: z.strictObject({
    cut,
    preset: z.enum(["preview", "final", "master"]).optional().describe("preview (default; fast, small), final (full quality) or master (upload quality, slowest)"),
    start: Position.optional().describe("range start (default the beginning)"),
    end: Position.optional().describe("range end, exclusive (default the end)"),
    chapter: ChapterRef.optional().describe("export only this chapter (instead of start/end)"),
    wait_seconds: waitSeconds(120, "it to finish"),
    idempotency_key: idempotencyKey,
  }),
  output: z.looseObject({ render: RenderOut }),
  annotations: ADD,
  role: "editor",
  errors: ["empty_range", "not_in_cut", "media_missing", "media_not_ready", "unavailable"],
  legacyNames: ["cut_render"],
  rest: ["POST /api/cuts/:id/renders"],
  cli: {
      path: ["render", "new"],
      aliases: [["export"], ["render"], ["render", "create"]],
      summary: "Export to MP4, follow the progress and save it: `ocl export [CUT] [--final | --master] [--chapter C] [--start T --end T] [-o FILE] [--no-wait]`",
      positionals: [{ field: "cut", label: "CUT", optional: true }],
      flags: { chapter: { short: "c" } },
      transfer: "download",
      local: {
        ...OUT_FLAG,
        ...FORCE_FLAG,
        final: { type: "boolean", help: "same as --preset final" },
        master: { type: "boolean", help: "same as --preset master (upload quality for X / YouTube)" },
        preview: { type: "boolean", help: "same as --preset preview (the default)" },
        "no-wait": { type: "boolean", help: "queue it and print the render id; do not wait or download" },
      },
  },
  examples: [
    { title: "Export the final cut and save it", mcp: { cut: "Launch teaser", preset: "final", wait_seconds: 120 }, cli: "ocl export --final -o teaser.mp4" },
    { title: "Just the intro chapter, preview", mcp: { cut: "Launch teaser", chapter: "Intro" }, cli: "ocl export --chapter Intro --no-wait --json" },
    { title: "An upload master for X or YouTube, queued", mcp: { cut: "Launch teaser", preset: "master" }, cli: "ocl export --master --no-wait" },
  ],
  today: { mcp: "cut_render", cli: "ocl export" },
});

export const render_get = capability({
  name: "render_get",
  group: "renders",
  title: "Check an export",
  summary: "Check an export's status and progress; optionally wait for it to finish",
  description:
    "One render: status (queued, rendering, uploading, ready, failed, cancelled), progress (step, percent), error, size, the mix's measured loudness (`audio_levels`), the watch page. `wait_seconds` waits until it is done.\n\nExample: `{\"render\": \"5c0e…\", \"wait_seconds\": 120}`.",
  input: z.strictObject({ render: RenderRef, wait_seconds: waitSeconds(120, "it to finish") }),
  output: z.looseObject({ render: RenderOut }),
  annotations: READ,
  role: "viewer",
  errors: [],
  legacyNames: ["cut_render_status"],
  rest: ["GET /api/renders/:rid"],
  cli: { path: ["render", "show"], aliases: [["render", "get"], ["render", "status"]], positionals: [{ field: "render", label: "RENDER" }], local: { wait: { type: "boolean", short: "w", help: "wait until it is done (progress on a terminal)" } } },
  examples: [{ title: "Wait for a render", mcp: { render: "5c0e2a91", wait_seconds: 120 }, cli: "ocl render show 5c0e2a91 --wait" }],
  today: { mcp: "cut_render_status" },
});

export const render_list = capability({
  name: "render_list",
  group: "renders",
  title: "List exports",
  summary: "List a cut's exports, newest first",
  description: "The cut's renders, newest first: id, preset, range or chapter, status, progress, who, when, size. Paged.\n\nExample: `{\"cut\": \"Launch teaser\", \"status\": \"ready\"}`.",
  input: z.strictObject({
    cut,
    status: z.enum(["queued", "rendering", "uploading", "ready", "failed", "cancelled"]).optional().describe("only this status"),
    limit: limit(100, 25),
    cursor,
  }),
  output: z.looseObject({ renders: z.array(RenderOut), ...PageOut }),
  annotations: READ,
  role: "viewer",
  errors: [],
  rest: ["GET /api/cuts/:id/renders"],
  cli: { path: ["render", "ls"], aliases: [["renders"], ["render", "list"]], positionals: [{ field: "cut", label: "CUT", optional: true }] },
  examples: [{ title: "Finished exports", mcp: { cut: "Launch teaser", status: "ready" }, cli: "ocl render ls --status ready" }],
});

export const render_cancel = capability({
  name: "render_cancel",
  group: "renders",
  title: "Cancel an export",
  summary: "Cancel a queued or running export",
  description: "Stop a render that is queued or running (editor role); a finished one is answered unchanged.\n\nExample: `{\"render\": \"5c0e…\"}`.",
  input: z.strictObject({ render: RenderRef }),
  output: z.looseObject({ render: RenderOut }),
  annotations: REMOVE,
  role: "editor",
  errors: [],
  rest: ["POST /api/renders/:rid/cancel"],
  cli: { path: ["render", "cancel"], positionals: [{ field: "render", label: "RENDER" }] },
  examples: [{ title: "Cancel", mcp: { render: "5c0e2a91" }, cli: "ocl render cancel 5c0e2a91" }],
});

export const render_download = capability({
  name: "render_download",
  group: "renders",
  title: "Download an export",
  summary: "Get a short-lived signed URL to download a finished export (MP4)",
  description:
    "A signed GET URL for a ready render's MP4 (no Authorization header; valid 15 min; Range works; named after the cut), plus the watch page link to share with people (it needs sign-in). Viewer role. The CLI saves it: `ocl render download RENDER -o out.mp4`.\n\nExample: `{\"render\": \"5c0e…\"}`.",
  input: z.strictObject({ render: RenderRef }),
  output: z.looseObject({ download: TransferOut, name: z.string().describe("the file name to save it as (the cut's name .mp4)"), size: z.number().int().nullable().describe("bytes"), watch_url: z.string().describe("the watch page (needs sign-in)") }),
  annotations: READ,
  role: "viewer",
  errors: ["media_not_ready"],
  rest: ["GET /api/renders/:rid/content"],
  cli: { path: ["render", "download"], aliases: [["render", "pull"]], positionals: [{ field: "render", label: "RENDER" }], transfer: "download", summary: "Download a finished export (MP4) to a file (--url-only prints the signed URL)", local: { ...OUT_FLAG, ...FORCE_FLAG, "url-only": { type: "boolean", help: "print the signed URL instead of downloading" } } },
  examples: [{ title: "Save a render", mcp: { render: "5c0e2a91" }, cli: "ocl render download 5c0e2a91 -o teaser.mp4" }],
});
