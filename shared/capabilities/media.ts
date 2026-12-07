/** Media: the bin, uploads (signed), imports (URL / base64), rename, delete, downloads, source frames. */
import { z } from "zod";
import { MAX_UPLOAD_BYTES } from "../protocol/media";
import { ADD, capability, cursor, cut, dryRun, FORCE_FLAG, idempotencyKey, limit, OUT_FLAG, READ, REMOVE, SET, waitSeconds } from "./define";
import { ChangesOut, FrameImageOut, MediaOut, PageOut, TransferOut } from "./outputs";
import { MediaRef } from "./refs";
import { Time } from "./time";

/** transfer and import limits (the server enforces them; whoami reports them) */
export const MEDIA_LIMITS = {
  maxUploadBytes: MAX_UPLOAD_BYTES,
  /** decoded bytes of an inline base64 upload (the request body cap is 9 MB) */
  maxInlineBytes: 6 * 1024 * 1024,
  /** a URL import */
  maxImportBytes: 2 * 1024 ** 3,
  importTimeoutMs: 10 * 60 * 1000,
  importIdleMs: 30_000,
  importMaxRedirects: 5,
  uploadUrlSeconds: 3600,
  downloadUrlSeconds: 900,
  /** an MCP/CLI upload placeholder without bytes is removed this long after its upload URL expires */
  placeholderGraceSeconds: 3600,
  /** media_upload `files` */
  maxFilesPerUpload: 50,
} as const;

const UploadFile = z.strictObject({
  name: z.string().trim().min(1).max(255).describe("the file name with its extension"),
  size: z.number().int().min(1).max(MAX_UPLOAD_BYTES).describe("its size in bytes"),
  mime: z.string().trim().max(200).optional().describe("its content type; default from the extension"),
});

const cutForName = cut.optional().describe("the cut (needed when `media` is a name rather than an id)");

export const media_list = capability({
  name: "media_list",
  group: "media",
  title: "List a cut's media",
  summary: "List a cut's media bin: files with their kind, length, size, status and the clips that use them",
  description:
    "The cut's media bin by name: id, file name, kind (video, audio, image), status (uploading, processing, ready, failed), length (seconds, frames at the media's fps and at the cut's fps), size, picture size, audio, and which clips use it. Paged; filter by kind, status or name.\n\nExample: `{\"cut\": \"Launch teaser\", \"kind\": \"video\"}`.",
  input: z.strictObject({
    cut,
    kind: z.enum(["video", "audio", "image"]).optional().describe("only this kind"),
    status: z.enum(["uploading", "processing", "ready", "failed"]).optional().describe("only this status"),
    query: z.string().trim().max(200).optional().describe("only names containing this (case-insensitive)"),
    unused: z.boolean().optional().describe("only media no clip uses"),
    limit: limit(500, 100),
    cursor,
  }),
  output: z.looseObject({ media: z.array(MediaOut), ...PageOut }),
  annotations: READ,
  role: "viewer",
  errors: ["unavailable"],
  legacyNames: ["cut_media"],
  rest: ["GET /api/cuts/:id/media"],
  cli: { path: ["media", "ls"], aliases: [["media"], ["media", "list"]], positionals: [{ field: "cut", label: "CUT", optional: true }] },
  examples: [{ title: "The bin", mcp: { cut: "Launch teaser" }, cli: "ocl media ls" }],
  today: { mcp: "cut_media" },
});

export const media_get = capability({
  name: "media_get",
  group: "media",
  title: "Get one media item",
  summary: "Get one media item's details; optionally wait until it is processed",
  description:
    "One media item: status, error, length, size, fps, picture size, audio and its measured loudness (`audio_levels`: integrated LUFS, peak dBFS, mean dB; add_clip `target_lufs` uses it), proxy state, the clips using it. `wait_seconds` waits until it is ready or failed (the usual step after an upload or import). `poster: true` adds its poster frame as an image.\n\nExample: `{\"media\": \"8e2f…\", \"wait_seconds\": 120}`.",
  input: z.strictObject({
    media: MediaRef,
    cut: cutForName,
    wait_seconds: waitSeconds(120, "ready or failed"),
    poster: z.boolean().optional().describe("also return its poster frame as an image (default false)"),
  }),
  output: z.looseObject({ media: MediaOut, done: z.boolean().describe("ready or failed") }),
  annotations: READ,
  role: "viewer",
  errors: [],
  rest: ["GET /api/media/:mid", "GET /api/media/:mid/poster"],
  cli: { path: ["media", "show"], aliases: [["media", "get"]], positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "media", label: "MEDIA" }], local: { wait: { type: "boolean", short: "w", help: "wait until it is ready (the CLI keeps asking with --wait-seconds 120 until it is done)" } } },
  examples: [{ title: "Wait for an upload to finish processing", mcp: { media: "8e2f0c1a", wait_seconds: 120 }, cli: "ocl media show 8e2f0c1a --wait" }],
});

export const media_upload = capability({
  name: "media_upload",
  group: "media",
  title: "Upload a file",
  summary: "Start an upload into a cut's bin: get a signed URL to PUT the file's bytes to (no auth header needed)",
  description: [
    `Declare a file (name, size, mime) or several (\`files\`: one \`uploads\` entry each) and get a signed URL per file: PUT the raw bytes to it (no Authorization header, ${MEDIA_LIMITS.uploadUrlSeconds / 60} min, up to ${MAX_UPLOAD_BYTES / 1024 ** 3} GiB) or run its \`curl\`; then media_get with wait_seconds until \`ready\`. Declaring the same name + size again answers the pending item (\`reused: true\`); placeholders without bytes go after ${(MEDIA_LIMITS.uploadUrlSeconds + MEDIA_LIMITS.placeholderGraceSeconds) / 3600} h. Bytes already in the cut: the PUT answers that media. Editor role.`,
    "",
    'Example: `{"cut": "Launch teaser", "name": "intro.mp4", "size": 48213302}` -> `curl -fT intro.mp4 -H "content-type: video/mp4" "https://…/transfer/upload/…"`.',
  ].join("\n"),
  input: z.strictObject({
    cut,
    name: z.string().trim().min(1).max(255).optional().describe("the file name, with its extension (\"intro.mp4\"); or use files"),
    size: z.number().int().min(1).max(MAX_UPLOAD_BYTES).optional().describe("the file's size in bytes (the PUT must send exactly this many)"),
    mime: z.string().trim().max(200).optional().describe("its content type (\"video/mp4\"); default from the extension. video/*, audio/* and image/* only"),
    files: z.array(UploadFile).min(1).max(MEDIA_LIMITS.maxFilesPerUpload).optional().describe(`several files at once (instead of name/size/mime), at most ${MEDIA_LIMITS.maxFilesPerUpload}`),
    idempotency_key: idempotencyKey,
  }),
  output: z.looseObject({
    media: MediaOut.describe("the first file's media"),
    upload: TransferOut.describe("the first file's upload: PUT the bytes here, with exactly these headers and no Authorization header"),
    reused: z.boolean().optional().describe("the first file was already declared (same name + size, bytes not sent): its pending media"),
    uploads: z.array(z.looseObject({ media: MediaOut, upload: TransferOut, reused: z.boolean() })).optional().describe("one per file, in order"),
  }),
  annotations: ADD,
  role: "editor",
  errors: ["too_large", "unsupported_media_type", "insufficient_storage", "busy"],
  rest: ["POST /api/cuts/:id/media", "PUT /api/media/:mid/content"],
  cli: {
    path: ["media", "upload"],
    aliases: [["upload"]],
    summary: "Upload files into the bin (streamed, with progress on a terminal): `ocl upload [CUT] FILE…`",
    positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "files", label: "FILE", variadic: true, local: true }],
    transfer: "upload",
    derived: ["name", "size", "mime"],
    // `files` (declare several in one call) is the MCP form: the CLI declares each FILE argument itself
    flags: { files: { hidden: true } },
    local: {
      wait: { type: "boolean", short: "w", help: "wait until each file is processed (ready)" },
      "url-only": { type: "boolean", help: "only print the signed upload URL (needs --name/--size); upload it yourself" },
    },
  },
  examples: [
    { title: "Upload two files and wait until they are usable", mcp: { cut: "Launch teaser", name: "intro.mp4", size: 48213302, mime: "video/mp4" }, cli: "ocl upload intro.mp4 logo.png --wait" },
  ],
  today: { cli: "ocl upload CUT FILE…" },
});

export const media_import = capability({
  name: "media_import",
  group: "media",
  title: "Import media from a URL or inline bytes",
  summary: "Add media to a cut's bin from a public https URL (the server fetches it) or from base64 bytes (small files)",
  description: [
    `Bring a file into the bin without uploading it yourself. Give exactly one of:`,
    `- \`url\`: a public https URL the server downloads (private and metadata addresses refused; ${MEDIA_LIMITS.maxImportBytes / 1024 ** 3} GiB, ${MEDIA_LIMITS.importTimeoutMs / 60000} min); in the background unless wait_seconds.`,
    `- \`data\`: base64 bytes with a \`name\`, for small generated files (< ~1 MB; cap ${MEDIA_LIMITS.maxInlineBytes / 1024 ** 2} MB). Prefer media_upload for anything bigger or on disk.`,
    "Processed like an upload; bytes already in the cut answer that media (`deduped: true`). Editor role.",
    "",
    'Example: `{"cut": "Launch teaser", "url": "https://example.com/b-roll.mp4", "wait_seconds": 120}`, or `{"cut": "Launch teaser", "name": "logo.png", "data": "iVBORw0KGgo…"}`.',
  ].join("\n"),
  input: z.strictObject({
    cut,
    url: z.string().trim().url().max(4000).optional().describe("a public https URL to fetch"),
    data: z.string().max(Math.ceil((MEDIA_LIMITS.maxInlineBytes * 4) / 3) + 4).optional().describe("base64 bytes (no data: prefix), small generated files only (< ~1 MB)"),
    name: z.string().trim().min(1).max(255).optional().describe("the file name with extension; required with data; default from the URL"),
    mime: z.string().trim().max(200).optional().describe("its content type; default from the response / the extension"),
    wait_seconds: waitSeconds(120, "it to be processed"),
    idempotency_key: idempotencyKey,
  }),
  output: z.looseObject({ media: MediaOut, deduped: z.boolean().describe("the same bytes were already in the cut: this is that media"), done: z.boolean().describe("ready or failed") }),
  annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: true },
  role: "editor",
  errors: ["url_not_allowed", "fetch_failed", "too_large", "unsupported_media_type", "insufficient_storage", "busy"],
  cli: {
    path: ["media", "import"],
    aliases: [["import"]],
    positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "url", label: "URL" }],
    flags: { url: { name: "from-url" } },
    files: ["data"],
    local: { wait: { type: "boolean", short: "w", help: "wait until it is ready (the CLI keeps asking with --wait-seconds 120 until it is done)" } },
  },
  examples: [
    { title: "Fetch a clip from the web", mcp: { cut: "Launch teaser", url: "https://example.com/b-roll.mp4", wait_seconds: 120 }, cli: "ocl import https://example.com/b-roll.mp4 --wait" },
    { title: "Inline a small image", mcp: { cut: "Launch teaser", name: "logo.png", data: "iVBORw0KGgo…" }, cli: "ocl media import --name logo.png --data @logo.b64" },
  ],
});

export const media_update = capability({
  name: "media_update",
  group: "media",
  title: "Rename media",
  summary: "Rename a media item in the bin",
  description: "Rename a media item (editor role); clips keep using it. Names must be unique to work as refs.\n\nExample: `{\"cut\": \"Launch teaser\", \"media\": \"IMG_2231.MOV\", \"name\": \"drone-wide.mov\"}`.",
  input: z.strictObject({ media: MediaRef, cut: cutForName, name: z.string().trim().min(1).max(255).describe("the new name") }),
  output: z.looseObject({ media: MediaOut }),
  annotations: SET,
  role: "editor",
  errors: [],
  cli: { path: ["media", "rename"], aliases: [["media", "update"]], positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "media", label: "MEDIA" }, { field: "name", label: "NAME" }] },
  examples: [{ title: "Rename", mcp: { cut: "Launch teaser", media: "IMG_2231.MOV", name: "drone-wide.mov" }, cli: "ocl media rename IMG_2231.MOV drone-wide.mov" }],
});

export const media_delete = capability({
  name: "media_delete",
  group: "media",
  title: "Delete media",
  summary: "Delete a media item from the bin (refused while clips use it, unless force removes those clips too)",
  description:
    "Remove a media item and its files (editor role). While clips on the timeline use it the answer is `in_use` with their ids; `force: true` first removes those clips (one change, undoable with cut_undo) and then the media. `dry_run` says what would go.\n\nExample: `{\"cut\": \"Launch teaser\", \"media\": \"old-take.mp4\", \"force\": true}`.",
  input: z.strictObject({ media: MediaRef, cut: cutForName, force: z.boolean().optional().describe("also remove the clips that use it (default false: refuse)"), dry_run: dryRun }),
  output: z.looseObject({ deleted: z.boolean().describe("false for a dry run"), id: z.string(), name: z.string(), clips_removed: z.array(z.string()).describe("clips removed with it (force)"), batch_id: z.string().nullable().describe("the clip removal's batch (cut_undo brings the clips back)"), changes: ChangesOut.optional().describe("the clips removed (a real delete)") }),
  annotations: REMOVE,
  role: "editor",
  errors: ["in_use", "invalid_edit"],
  rest: ["DELETE /api/media/:mid"],
  cli: { path: ["media", "rm"], aliases: [["media", "delete"]], positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "media", label: "MEDIA" }], flags: { dry_run: { short: "n" } }, confirm: true },
  examples: [{ title: "Delete an unused take", mcp: { cut: "Launch teaser", media: "old-take.mp4" }, cli: "ocl media rm old-take.mp4 --yes" }],
});

export const media_download = capability({
  name: "media_download",
  group: "media",
  title: "Download media",
  summary: "Get a short-lived signed URL to download a media item's original (or its proxy or poster)",
  description: `A signed GET URL (no Authorization; ${MEDIA_LIMITS.downloadUrlSeconds / 60} min; Range works) for a media file: the original (default), the edit proxy or the poster.\n\nExample: \`{"cut": "Launch teaser", "media": "intro.mp4"}\`.`,
  input: z.strictObject({ media: MediaRef, cut: cutForName, part: z.enum(["original", "proxy", "poster"]).optional().describe("which file (default original)") }),
  output: z.looseObject({ download: TransferOut, name: z.string().describe("the file name to save it as"), size: z.number().int().nullable().describe("bytes (the original; null for proxy and poster)"), mime: z.string() }),
  annotations: READ,
  role: "viewer",
  errors: ["media_not_ready"],
  rest: ["GET /api/media/:mid/content", "GET /api/media/:mid/proxy"],
  cli: {
    path: ["media", "download"],
    aliases: [["media", "pull"]],
    positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "media", label: "MEDIA" }],
    transfer: "download",
    summary: "Download a media item's original (or its proxy or poster) to a file (--url-only prints the signed URL)",
    local: { ...OUT_FLAG, ...FORCE_FLAG, "url-only": { type: "boolean", help: "print the signed URL instead of downloading" } },
  },
  examples: [{ title: "Save the original", mcp: { cut: "Launch teaser", media: "intro.mp4" }, cli: "ocl media download intro.mp4 -o intro.mp4" }],
});

export const media_frame = capability({
  name: "media_frame",
  group: "media",
  title: "See a media frame",
  summary: "See frames of a source file (not the timeline) as images, at times into the file",
  description:
    "Frames of one media item at source times (time into the file, e.g. to choose in/out points before add_clip), as images: up to 6 at once. Images return themselves. Video and image media only. For the timeline's picture use cut_frame / cut_storyboard.\n\nExample: `{\"cut\": \"Launch teaser\", \"media\": \"drone-wide.mov\", \"at\": [\"0s\", \"5s\", \"10s\"]}`.",
  input: z.strictObject({
    media: MediaRef,
    cut: cutForName,
    at: z.array(Time).min(1).max(6).describe("source times into the file (at the cut's fps when frames)"),
    width: z.number().int().min(64).max(1280).optional().describe("image width in px (default 480)"),
  }),
  output: z.looseObject({ frames: z.array(FrameImageOut) }),
  annotations: READ,
  role: "viewer",
  errors: ["media_not_ready", "unsupported_media_type", "render_failed", "unavailable"],
  image: true,
  rest: ["GET /api/media/:mid/thumb"],
  cli: { path: ["media", "frame"], positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "media", label: "MEDIA" }], flags: { width: { short: "w" } }, transfer: "image", local: { ...OUT_FLAG, ...FORCE_FLAG } },
  examples: [{ title: "Three looks into a file", mcp: { cut: "Launch teaser", media: "drone-wide.mov", at: ["0s", "5s", "10s"] }, cli: "ocl media frame drone-wide.mov --at 0s --at 5s --at 10s -o look.jpg" }],
});
