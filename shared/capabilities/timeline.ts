/** Editing the timeline: the op batch, undo, and the raw document. */
import { z } from "zod";
import { AGENT_LIMITS } from "../protocol/agent";
import { CHANGE, capability, cut, dryRun, idempotencyKey, READ, OUT_FLAG, FORCE_FLAG } from "./define";
import { EditOpsSchema } from "./ops";
import { ChangesOut, EditResultOut, OpResultOut } from "./outputs";
import { BatchRef } from "./refs";

export const cut_edit = capability({
  name: "cut_edit",
  group: "timeline",
  title: "Edit a cut's timeline",
  summary: "Edit the timeline: an atomic batch of ops (add clips and titles, trim, move, split, delete, fades, transitions, tracks, scenes, markers, format)",
  description: [
    `Change a cut's live timeline (editor role): a batch of 1-${AGENT_LIMITS.maxOpsPerEdit} ops applied in order and atomically (all or nothing), shown live to everyone as ONE change under your name. Each op sees what the earlier ones did; give new clips an \`id\` to refer to them. The answer's \`changes\` lists every clip, track, scene, chapter and marker touched, before -> after. On failure nothing is written and details.errors says which op and what to fix; one cause = that code (bad_time, not_found, ambiguous_ref, not_in_cut), else invalid_edit. Read the timeline with cut_get first.`,
    "",
    "`dry_run: true` describes the result without writing; a write with the same ops makes the same ids (or pass its `plan_id`). `idempotency_key` makes a retry safe; `sync_lock: true` makes ripple edits also shift scenes, markers and other unlocked tracks. cut_undo reverts the answer's `batch_id`, keeping other people's edits.",
    "",
    'Example: `{"cut": "Launch teaser", "ops": [{"op": "add_clip", "media": "intro.mp4", "start": 0, "id": "c_intro"}, {"op": "title", "text": "Hello", "start": "0.5s", "duration": "2s", "preset": "lower_third", "subtitle": "Exowatt"}, {"op": "trim", "clip": "c_intro", "duration": "8s"}, {"op": "set_clip", "clips": ["c_intro"], "fade_out": "0.5s"}]}`',
  ].join("\n"),
  input: z.strictObject({
    cut,
    ops: EditOpsSchema,
    dry_run: dryRun,
    sync_lock: z.boolean().optional().describe("ripple edits also shift scenes, markers and other unlocked tracks (default false)"),
    plan_id: z.string().max(80).optional().describe("a dry run's plan_id: keep its new ids"),
    idempotency_key: idempotencyKey,
  }),
  output: EditResultOut,
  annotations: CHANGE,
  role: "editor",
  errors: ["invalid_edit", "bad_time", "not_found", "ambiguous_ref", "not_in_cut"],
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
    "Revert one MCP/CLI edit batch: a `batch_id` (cut_edit, cut_doc_put, cut_activity), \"last\" (your newest edit not undone; undo twice = two steps back) or \"redo\" (your newest undo since your last edit). Field by field: what it changed goes back unless someone changed that field since (theirs stays); clips it only shifted shift back. The undo is a batch too (undoing it redoes). Editors may undo anyone's batch. `dry_run` lists the `changes`.",
    "",
    'Example: `{"cut": "Launch teaser", "batch": "last"}`.',
  ].join("\n"),
  input: z.strictObject({ cut, batch: BatchRef.optional().describe('the batch to undo (default "last"; "redo" redoes)'), dry_run: dryRun, idempotency_key: idempotencyKey }),
  output: z.looseObject({
    written: z.boolean().describe("false for a dry run, or when nothing changed"),
    dry_run: z.boolean().describe("true: a dry run, nothing was written"),
    undone: z.string().describe("the batch that was undone"),
    batch_id: z.string().nullable().describe("this undo's own batch (undo it to redo)"),
    summary: z.string().describe("what the undo did, in words"),
    kept: z.array(z.string()).describe("fields left alone because someone changed them since, as \"clip c_ab12 start\""),
    results: z.array(OpResultOut).optional(),
    change: z.string().optional().describe("what the undo changes on the timeline, in words"),
    changes: ChangesOut,
    duration_frames: z.number().int().describe("the cut's length after the undo, frames"),
    duration_tc: z.string(),
  }),
  annotations: CHANGE,
  role: "editor",
  errors: ["nothing_to_undo", "already_reverted"],
  cli: { path: ["undo"], aliases: [["edit", "undo"]], positionals: [{ field: "cut", label: "CUT", optional: true }], flags: { dry_run: { short: "n" } } },
  examples: [
    { title: "Undo my last batch", mcp: { cut: "Launch teaser", batch: "last" }, cli: "ocl undo" },
    { title: "Redo what I just undid", mcp: { cut: "Launch teaser", batch: "redo" }, cli: "ocl undo --batch redo" },
    { title: "Undo a specific batch", mcp: { cut: "Launch teaser", batch: "9a1c…" }, cli: "ocl undo --batch 9a1c…" },
  ],
});

export const cut_doc_get = capability({
  name: "cut_doc_get",
  group: "timeline",
  title: "Get the raw document",
  summary: "Get the cut's whole timeline as raw orb-cut/1 JSON, with its version",
  description:
    "The live timeline as the orb-cut/1 JSON document (schema, fps, size, tracks, clips, scenes, chapters, markers; every field) and the version it is exactly (pass it as base_version to cut_doc_put). For bulk transforms in code; for edits prefer cut_edit.\n\nExample: `{\"cut\": \"Launch teaser\"}` -> `{\"doc\": {\"schema\": \"orb-cut/1\", …}, \"version\": 42}`.",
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
    "Write a whole orb-cut/1 document over the live timeline (editor role), diffed field by field (people see only what changed), as a new version. Pass base_version (cut_doc_get): if the cut moved on, nothing is written and `conflict` carries the current doc and version to rebase on. Broken docs are repaired when possible (`repaired`), else invalid_doc. `dry_run` lists the changes; cut_undo undoes it. Unknown keys are kept and listed in `ignored_fields` (a clip's place and size is `transform`).",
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
  output: z.looseObject({ written: z.boolean().describe("false for a dry run, or when nothing changed"), dry_run: z.boolean().describe("true: a dry run, nothing was written"), version: z.number().int().describe("the cut's version after the write"), repaired: z.boolean().describe("the server fixed small problems in the doc before writing it"), change: z.string().describe("what changed, in words"), changes: ChangesOut, ignored_fields: z.array(z.string()).describe('keys the model does not know, kept but unused: "clips[2].position"'), batch_id: z.string().nullable() }),
  annotations: CHANGE,
  role: "editor",
  errors: ["conflict", "invalid_doc", "too_large"],
  rest: ["PUT /api/cuts/:id/doc"],
  cli: { path: ["doc", "put"], aliases: [["doc", "push"]], positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "doc", label: "FILE|-" }], stdin: "doc", flags: { dry_run: { short: "n" } } },
  examples: [{ title: "Write a transformed document back", mcp: { cut: "Launch teaser", doc: { schema: "orb-cut/1" }, base_version: 42, summary: "re-timed the titles" }, cli: 'ocl doc put teaser.cut.json --base-version 42 --summary "re-timed the titles"' }],
});
