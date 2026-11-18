/** Versions, the activity feed and the agent thread. */
import { z } from "zod";
import { ADD, CHANGE, capability, cursor, cut, dryRun, idempotencyKey, limit, READ } from "./define";
import { ChangesOut, ChatOut, LogOut, PageOut, VersionOut } from "./outputs";
import { VersionRef } from "./refs";

export const version_list = capability({
  name: "version_list",
  group: "versions",
  title: "List versions",
  summary: "List a cut's saved versions, newest first",
  description:
    "The cut's saved versions, newest first: number, kind (auto, manual, restore, import), who, when, what changed. Paged.\n\nExample: `{\"cut\": \"Launch teaser\", \"limit\": 10}`.",
  input: z.strictObject({ cut, limit: limit(200, 25), cursor }),
  output: z.looseObject({ versions: z.array(VersionOut), ...PageOut }),
  annotations: READ,
  role: "viewer",
  errors: [],
  rest: ["GET /api/cuts/:id/versions"],
  cli: { path: ["version", "ls"], aliases: [["versions"], ["version", "list"]], positionals: [{ field: "cut", label: "CUT", optional: true }] },
  examples: [{ title: "Recent versions", mcp: { cut: "Launch teaser" }, cli: "ocl versions" }],
});

export const version_get = capability({
  name: "version_get",
  group: "versions",
  title: "Look at a version",
  summary: "Look at a saved version: its document, and what differs from the cut now",
  description:
    "One saved version: who, when, why, length, counts; `since` and `changes` (ids, before -> after): what changed between it and the live cut, what a restore would undo; include_doc adds its orb-cut/1 document.\n\nExample: `{\"cut\": \"Launch teaser\", \"version\": 12}`.",
  input: z.strictObject({ cut, version: VersionRef, include_doc: z.boolean().optional().describe("include the version's whole orb-cut/1 document (default false)") }),
  output: z.looseObject({
    version: VersionOut,
    duration_frames: z.number().int().describe("its length, frames"),
    counts: z.looseObject({ clips: z.number().int(), scenes: z.number().int(), chapters: z.number().int(), markers: z.number().int() }).describe("how many of each it has"),
    since: z.string().describe("what changed from this version to the live cut, in words (\"\" when they match)"),
    changes: ChangesOut.describe("each change from this version (before) to the live cut (after)"),
    doc: z.record(z.string(), z.unknown()).optional().describe("with include_doc: its whole orb-cut/1 document"),
  }),
  annotations: READ,
  role: "viewer",
  errors: [],
  rest: ["GET /api/cuts/:id/versions/:n"],
  cli: { path: ["version", "show"], aliases: [["version", "get"]], positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "version", label: "N" }], flags: { version: { name: "number" } } },
  examples: [{ title: "What would restoring version 12 undo", mcp: { cut: "Launch teaser", version: 12 }, cli: "ocl version show 12" }],
});

export const version_save = capability({
  name: "version_save",
  group: "versions",
  title: "Save a version",
  summary: "Save the cut as it is now as a named version (a checkpoint to come back to)",
  description:
    "Save a version of the live timeline now, with your words as its summary (editor role): a checkpoint before a risky batch, restorable with version_restore. When nothing changed since the latest version it still saves a version with your summary (same timeline; `same_as` names the identical one), so the name is always there to find. The editor saves versions automatically; this one is explicit.\n\nExample: `{\"cut\": \"Launch teaser\", \"summary\": \"before re-timing to the new music\"}`.",
  input: z.strictObject({ cut, summary: z.string().trim().min(1).max(300).describe("what this version is, in words"), idempotency_key: idempotencyKey }),
  output: z.looseObject({ version: VersionOut, created: z.boolean().describe("true when a version was saved (false only for a cut without a timeline)"), same_as: z.number().int().nullable().describe("the earlier version with the same timeline, when nothing changed since it; else null") }),
  annotations: ADD,
  role: "editor",
  errors: [],
  cli: { path: ["version", "save"], aliases: [["save"]], positionals: [{ field: "cut", label: "CUT", optional: true }], flags: { summary: { short: "m" } } },
  examples: [{ title: "Checkpoint", mcp: { cut: "Launch teaser", summary: "before re-timing" }, cli: 'ocl version save -m "before re-timing"' }],
});

export const version_restore = capability({
  name: "version_restore",
  group: "versions",
  title: "Restore a version",
  summary: "Restore a saved version: everyone's timeline changes to it at once (the restore is itself a new version)",
  description:
    "Put the cut back to a saved version (editor role). Everyone's open editor changes at once; the current state is saved first, and the restore is a new version, so it can be undone by restoring the one before (or with cut_undo, batch_id). `dry_run` lists what would change (`changes`).\n\nExample: `{\"cut\": \"Launch teaser\", \"version\": 12}`.",
  input: z.strictObject({ cut, version: VersionRef, dry_run: dryRun, idempotency_key: idempotencyKey }),
  output: z.looseObject({ written: z.boolean().describe("false for a dry run, or when nothing changed"), dry_run: z.boolean().describe("true: a dry run, nothing was written"), version: z.number().int().describe("the new version the restore made"), restored: z.number().int().describe("the version restored"), change: z.string().describe("what changed, in words"), changes: ChangesOut, batch_id: z.string().nullable() }),
  annotations: CHANGE,
  role: "editor",
  errors: [],
  rest: ["POST /api/cuts/:id/versions/:n/restore"],
  cli: { path: ["version", "restore"], aliases: [["restore"]], positionals: [{ field: "cut", label: "CUT", optional: true }, { field: "version", label: "N" }], flags: { version: { name: "number" }, dry_run: { short: "n" } }, confirm: true },
  examples: [{ title: "Go back to version 12", mcp: { cut: "Launch teaser", version: 12 }, cli: "ocl version restore 12 --yes" }],
});

export const cut_activity = capability({
  name: "cut_activity",
  group: "versions",
  title: "Read the activity feed",
  summary: "Read the cut's activity feed: who changed what, when (people, agents, MCP/CLI batches with their batch_id)",
  description:
    "The cut's activity feed, newest first: who, what (\"trimmed “Intro” to 8 s\"), when; MCP/CLI writes carry their batch_id (and whether undone), agent edits their run_id; sharing changes too. Last 500 entries; paged (`next_cursor` null: no more pages); `since` (an entry id, batch_id, run id or ISO time) gives only newer ones.\n\nExample: `{\"cut\": \"Launch teaser\", \"limit\": 2}`, then again with `cursor`.",
  input: z.strictObject({ cut, since: z.string().trim().max(100).optional().describe("only newer entries than this entry id, batch_id, agent run id or ISO time"), limit: limit(500, 50), cursor }),
  output: z.looseObject({ entries: z.array(LogOut), ...PageOut }),
  annotations: READ,
  role: "viewer",
  errors: [],
  cli: { path: ["activity"], aliases: [["log"], ["cut", "activity"]], positionals: [{ field: "cut", label: "CUT", optional: true }] },
  examples: [
    { title: "What happened lately", mcp: { cut: "Launch teaser", limit: 20 }, cli: "ocl activity --limit 20" },
    { title: "Page through it two at a time: pass next_cursor back as cursor until it is null", mcp: { cut: "Launch teaser", limit: 2 }, cli: "ocl activity --limit 2" },
  ],
});

export const chat_list = capability({
  name: "chat_list",
  group: "versions",
  title: "Read the agent thread",
  summary: "Read the cut's shared agent thread: people's requests, the agent's replies and its steps",
  description:
    "The cut's chat with its agent, oldest first: requests, replies (streamed while running) and tool steps, each with its run_id; agent_ask posts. `since`: only newer; `run`: one run's.\n\nExample: `{\"cut\": \"Launch teaser\", \"limit\": 30}`.",
  input: z.strictObject({
    cut,
    run: z.string().trim().max(100).optional().describe("only this agent run's messages (id)"),
    include_steps: z.boolean().optional().describe("include the agent's tool steps (default true)"),
    since: z.string().trim().max(100).optional().describe("only messages after this message id"),
    limit: limit(1000, 100),
    cursor,
  }),
  output: z.looseObject({ messages: z.array(ChatOut), ...PageOut }),
  annotations: READ,
  role: "viewer",
  errors: [],
  cli: { path: ["chat"], aliases: [["chat", "ls"], ["agent", "chat"]], positionals: [{ field: "cut", label: "CUT", optional: true }] },
  examples: [{ title: "The thread", mcp: { cut: "Launch teaser" }, cli: "ocl chat" }],
});
