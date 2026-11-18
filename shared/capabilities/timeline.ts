/** Editing the timeline: the op batch, undo, and the raw document. */
import { z } from "zod";
import { AGENT_LIMITS } from "../protocol/agent";
import { CHANGE, capability, cut, dryRun, idempotencyKey, READ, OUT_FLAG, FORCE_FLAG } from "./define";
import { OP_NAMES } from "./ops";
import { EditOpsSchema } from "./ops";
import { EditResultOut, OpResultOut } from "./outputs";
import { BatchRef } from "./refs";

export const cut_edit = capability({
  name: "cut_edit",
  group: "timeline",
  title: "Edit a cut's timeline",
  summary: "Edit the timeline: an atomic batch of ops (add clips and titles, trim, move, split, delete, fades, transitions, tracks, scenes, markers, format)",
  description: [
    `Change a cut's live timeline as you (editor role): a batch of 1-${AGENT_LIMITS.maxOpsPerEdit} operations applied in order and atomically (all or nothing), checked by the editor's own rules, and shown live to everyone in the cut as ONE change under your name (activity: "(via MCP)" / "(via CLI)"). On failure nothing is written and details.errors says which op and what to fix. Each later op sees what the earlier ones did; give new clips an \`id\` to refer to them in the same batch.`,
    "",
    `Ops: ${OP_NAMES.join(", ")}. Read the timeline with cut_get first. Refs take ids, exact names or \"V1@2s\"; times take frames or strings (\"2s\", \"0:02;15\", \"clip:Intro:end\").`,
    "",
    "`dry_run: true` validates and describes the result without writing. `idempotency_key` makes a retry safe. `sync_lock: true` makes ripple edits also shift scenes, markers and the other unlocked tracks (the editor's Sync lock). The answer has a `batch_id`: cut_undo reverts exactly this batch later, keeping other people's edits.",
    "",
    'Example: `{"cut": "Launch teaser", "ops": [{"op": "add_clip", "media": "intro.mp4", "start": 0, "id": "c_intro"}, {"op": "title", "text": "Hello", "start": "0.5s", "duration": "2s", "preset": "lower_third", "subtitle": "Exowatt"}, {"op": "trim", "clip": "c_intro", "duration": "8s"}, {"op": "set_clip", "clips": ["c_intro"], "fade_out": "0.5s"}]}`',
  ].join("\n"),
  input: z.strictObject({
    cut,
    ops: EditOpsSchema,
    dry_run: dryRun,
    sync_lock: z.boolean().optional().describe("ripple edits also shift scenes, markers and other unlocked tracks (default false)"),
    idempotency_key: idempotencyKey,
  }),
  output: EditResultOut,
  annotations: CHANGE,
  role: "editor",
  errors: ["invalid_edit"],
  cli: {
    path: ["edit"],
    positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "ops", label: "OPS.json|-", optional: true }],
    flags: { dry_run: { short: "n" } },
    stdin: "ops",
    summary: "Edit the timeline: `ocl edit [CUT] <op> …` (one op with flags) or `--ops FILE|-` (a batch)",
  },
  examples: [
    { title: "Add a logo at 2 s on V2 for 3 s", mcp: { cut: "Launch teaser", ops: [{ op: "add_clip", media: "logo.png", start: "2s", duration: "3s", track: "V2" }] }, cli: "ocl edit add-clip logo.png --at 2s --duration 3s --track V2" },
    { title: "Ripple-delete two clips", mcp: { cut: "Launch teaser", ops: [{ op: "delete", clips: ["c_ab12", "V1@0:12"], ripple: true }] }, cli: "ocl edit ripple-delete c_ab12 V1@0:12" },
    { title: "A batch from a file, checked first", mcp: { cut: "Launch teaser", ops: [{ op: "split", at: "4s" }], dry_run: true }, cli: "ocl edit --ops @ops.json --dry-run" },
  ],
  today: { mcp: "cut_edit", cli: "ocl edit CUT OPS.json|-" },
});

export const cut_undo = capability({
  name: "cut_undo",
  group: "timeline",
  title: "Undo an edit batch",
  summary: "Undo one of your edit batches (cut_edit / cut_doc_put / an earlier undo), keeping everyone else's later edits",
  description: [
    "Revert one edit batch made through MCP or the CLI (`batch_id` from cut_edit, cut_doc_put or cut_activity; or \"last\": your newest batch on this cut that is not undone). Field by field, like reverting an agent run: what the batch changed is put back unless somebody changed that field since (their edit stays); a clip it only shifted (ripple) is shifted back. Logged as one change \"undid …\" with its own batch_id, so undoing an undo is redo. Editors may undo anyone's batch (the editor's own Undo is per person; this is per batch). `dry_run` says what it would change.",
    "",
    'Example: `{"cut": "Launch teaser", "batch": "last"}`.',
  ].join("\n"),
  input: z.strictObject({ cut, batch: BatchRef.optional().describe('the batch to undo (default "last")'), dry_run: dryRun, idempotency_key: idempotencyKey }),
  output: z.looseObject({
    written: z.boolean().describe("false for a dry run, or when nothing changed"),
    dry_run: z.boolean().describe("true: a dry run, nothing was written"),
    undone: z.string().describe("the batch that was undone"),
    batch_id: z.string().nullable().describe("this undo's own batch (undo it to redo)"),
    summary: z.string().describe("what the undo did, in words"),
    kept: z.array(z.string()).describe("fields left alone because someone changed them since, as \"clip c_ab12 start\""),
    results: z.array(OpResultOut).optional(),
    change: z.string().optional().describe("what the undo changes on the timeline, in words"),
  }),
  annotations: CHANGE,
  role: "editor",
  errors: ["nothing_to_undo", "already_reverted"],
  cli: { path: ["undo"], aliases: [["edit", "undo"]], positionals: [{ field: "cut", label: "CUT", optional: true }], flags: { dry_run: { short: "n" } } },
  examples: [
    { title: "Undo my last batch", mcp: { cut: "Launch teaser", batch: "last" }, cli: "ocl undo" },
    { title: "Undo a specific batch", mcp: { cut: "Launch teaser", batch: "9a1c…" }, cli: "ocl undo --batch 9a1c…" },
  ],
});

export const cut_doc_get = capability({
  name: "cut_doc_get",
  group: "timeline",
  title: "Get the raw document",
  summary: "Get the cut's whole timeline as raw orb-cut/1 JSON, with its version",
  description:
    "The live timeline as the orb-cut/1 JSON document (schema, fps, size, tracks, clips, scenes, chapters, markers; every field) and the version it is exactly (pass it as base_version to cut_doc_put). For bulk transforms in code; for edits prefer cut_edit. Read-only.\n\nExample: `{\"cut\": \"Launch teaser\"}` -> `{\"doc\": {\"schema\": \"orb-cut/1\", …}, \"version\": 42}`.",
  input: z.strictObject({ cut }),
  output: z.looseObject({ doc: z.record(z.string(), z.unknown()).describe("orb-cut/1"), version: z.number().int().describe("the version this doc is exactly (pass it back as base_version)"), updated_at: z.string().nullable() }),
  annotations: READ,
  role: "viewer",
  errors: [],
  rest: ["GET /api/cuts/:id/doc"],
  cli: { path: ["doc", "get"], aliases: [["doc", "pull"]], positionals: [{ field: "cut", label: "CUT", optional: true }], local: { ...OUT_FLAG, ...FORCE_FLAG } },
  examples: [{ title: "Save the document to a file", mcp: { cut: "Launch teaser" }, cli: "ocl doc get -o teaser.cut.json" }],
});

export const cut_doc_put = capability({
  name: "cut_doc_put",
  group: "timeline",
  title: "Replace the raw document",
  summary: "Replace the whole timeline with an orb-cut/1 document (optimistic concurrency with base_version)",
  description: [
    "Write a whole orb-cut/1 document over the live timeline (editor role): the server diffs it field by field, so collaborators see only what changed, logs `summary`, saves a version, and answers the new version. Pass base_version (from cut_doc_get): when the cut moved on since, nothing is written and the error `conflict` carries the current doc and version to rebase on. Invalid docs are repaired when possible (`repaired: true`), else 422 invalid_doc. Undo with cut_undo (batch_id). `dry_run` validates and describes the change.",
    "",
    'Example: `{"cut": "Launch teaser", "doc": {…}, "base_version": 42, "summary": "re-timed every title to the beat"}`.',
  ].join("\n"),
  input: z.strictObject({
    cut,
    doc: z.record(z.string(), z.unknown()).describe("the whole orb-cut/1 document"),
    base_version: z.number().int().min(0).optional().describe("the version your doc is based on; omit to overwrite whatever is there (not recommended)"),
    summary: z.string().trim().min(1).max(300).optional().describe('past tense, for the activity log: "re-timed the titles" (default "edited the cut")'),
    dry_run: dryRun,
    idempotency_key: idempotencyKey,
  }),
  output: z.looseObject({ written: z.boolean().describe("false for a dry run, or when nothing changed"), dry_run: z.boolean().describe("true: a dry run, nothing was written"), version: z.number().int().describe("the cut's version after the write"), repaired: z.boolean().describe("the server fixed small problems in the doc before writing it"), change: z.string().describe("what changed, in words"), batch_id: z.string().nullable() }),
  annotations: CHANGE,
  role: "editor",
  errors: ["conflict", "invalid_doc", "too_large"],
  rest: ["PUT /api/cuts/:id/doc"],
  cli: { path: ["doc", "put"], aliases: [["doc", "push"]], positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "doc", label: "FILE|-" }], stdin: "doc", flags: { dry_run: { short: "n" } } },
  examples: [{ title: "Write a transformed document back", mcp: { cut: "Launch teaser", doc: { schema: "orb-cut/1" }, base_version: 42, summary: "re-timed the titles" }, cli: 'ocl doc put teaser.cut.json --base-version 42 --summary "re-timed the titles"' }],
});
