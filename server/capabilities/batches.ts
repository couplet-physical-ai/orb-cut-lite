/**
 * Edit batches (CONTRACT §8, table `edit_batches`, migration 0006): one row per timeline write made
 * through MCP or the CLI, holding the model ops it wrote, so `cut_undo` can revert exactly that
 * write field by field (server/agent/revert.ts `revertWrites`: the agent's revert), keeping what
 * anyone changed since. An undo is a batch too (`undoes`), so undoing an undo is a redo.
 */
import { normalizeDoc } from "../../shared/model/doc";
import { canonJson, changeText } from "./out";
import { diffDocs, type Op } from "../../shared/model/ops";
import type { CutDoc } from "../../shared/model/types";
import { CapabilityError } from "../../shared/capabilities/errors";
import * as yd from "../../shared/ydoc";
import { revertWrites } from "../agent/revert";
import { logEntryFor, withCutDoc, type ServerOrigin } from "../collab";
import { maybeOne, query } from "../db";

export type BatchCapability = "cut_edit" | "cut_doc_put" | "cut_undo" | "version_restore" | "media_delete";

export interface BatchRow {
  id: string;
  cut_id: string;
  by_email: string;
  by_name: string;
  via: "mcp" | "cli";
  capability: BatchCapability;
  summary: string;
  ops: Op[];
  log_id: string | null;
  undoes: string | null;
  undone_at: Date | null;
  undone_by: string | null;
  undone_batch: string | null;
  created_at: Date;
}

/** record one write; returns its id (null when it wrote nothing) */
export async function recordBatch(p: { cutId: string; by: { email: string; name: string }; via: "mcp" | "cli"; capability: BatchCapability; summary: string; ops: readonly Op[]; logId: string | null; undoes?: string | null }): Promise<string | null> {
  if (!p.ops.length) return null;
  const row = await maybeOne<{ id: string }>(
    `insert into edit_batches (cut_id, by_email, by_name, via, capability, summary, ops, log_id, undoes) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [p.cutId, p.by.email.toLowerCase(), p.by.name, p.via, p.capability, p.summary.slice(0, 1000), JSON.stringify(p.ops), p.logId, p.undoes ?? null],
  );
  return row?.id ?? null;
}

/** batches of a cut by their log entry id (cut_activity) */
export async function batchesByLog(cutId: string, logIds: string[]): Promise<Map<string, { id: string; undone: boolean; undoes: string | null }>> {
  if (!logIds.length) return new Map();
  const rows = await query<{ id: string; log_id: string; undone_at: Date | null; undoes: string | null }>(`select id, log_id, undone_at, undoes from edit_batches where cut_id = $1 and log_id = any($2::text[])`, [cutId, logIds]);
  return new Map(rows.map((r) => [r.log_id, { id: r.id, undone: !!r.undone_at, undoes: r.undoes ?? null }]));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The caller's batches on a cut, newest first, with their undo depth: 0 = an edit (cut_edit,
 * cut_doc_put, version_restore, media_delete), 1 = an undo of an edit, 2 = a redo (an undo of an
 * undo), and so on. Plain SQL in one statement (pooler-safe).
 */
async function myBatches(cutId: string, email: string): Promise<(BatchRow & { depth: number })[]> {
  return query<BatchRow & { depth: number }>(
    `with recursive d (id, depth) as (
       select id, 0 from edit_batches where cut_id = $1 and undoes is null
       union all
       select b.id, d.depth + 1 from edit_batches b join d on b.undoes = d.id where b.cut_id = $1 and d.depth < 1000
     )
     select b.*, d.depth from edit_batches b join d using (id)
     where b.cut_id = $1 and b.by_email = $2
     order by b.created_at desc, b.id desc limit 500`,
    [cutId, email.toLowerCase()],
  );
}

/**
 * A batch ref on a cut: an id, a unique prefix, "last" or "redo".
 * - "last": your newest batch that is not undone and is not itself an undo (an edit or a redo), so
 *   undoing "last" twice steps back two edits, like the editor's Undo.
 * - "redo": your newest undo that is not undone yet, as long as no edit of yours is newer (a new
 *   edit ends the redo chain); undoing it redoes what it undid.
 */
export async function findBatch(cutId: string, ref: string | undefined, email: string): Promise<BatchRow> {
  const r = (ref ?? "last").trim();
  const key = r.toLowerCase();
  if (!r || key === "last") {
    const row = (await myBatches(cutId, email)).find((b) => !b.undone_at && b.depth % 2 === 0);
    if (!row) throw new CapabilityError("nothing_to_undo", "You have no edit batch on this cut that can still be undone.", { hint: 'cut_activity lists batches (batch_id) and whether they are undone; batch "redo" redoes your last undo.', details: { cut: cutId } });
    return row;
  }
  if (key === "redo") {
    let row: (BatchRow & { depth: number }) | undefined;
    for (const b of await myBatches(cutId, email)) {
      if (b.depth === 0) break; // an edit of yours is newer than any undo left: nothing to redo
      if (!b.undone_at && b.depth % 2 === 1) {
        row = b;
        break;
      }
    }
    if (!row) throw new CapabilityError("nothing_to_undo", "Nothing to redo: you have no undo on this cut since your last edit (a new edit ends the redo chain).", { hint: 'batch "last" undoes your newest edit; cut_activity lists every batch.', details: { cut: cutId, ref: "redo" } });
    return row;
  }
  let row: BatchRow | null = null;
  if (UUID.test(r)) row = await maybeOne<BatchRow>(`select * from edit_batches where cut_id = $1 and id = $2`, [cutId, r.toLowerCase()]);
  else if (/^[0-9a-f-]{6,36}$/i.test(r)) {
    const rows = await query<BatchRow>(`select * from edit_batches where cut_id = $1 and id::text like $2 order by created_at desc limit 5`, [cutId, `${r.toLowerCase()}%`]);
    if (rows.length > 1) throw new CapabilityError("ambiguous_ref", `${rows.length} batches start with “${r}”.`, { details: { kind: "batch", ref: r, candidates: rows.map((b) => ({ id: b.id, label: b.summary })) } });
    row = rows[0] ?? null;
  }
  if (!row) throw new CapabilityError("not_found", `No edit batch “${r}” on this cut.`, { hint: 'cut_activity lists batch ids; "last" is your newest one.', details: { kind: "batch", ref: r, nearest: [] } });
  return row;
}

export interface UndoOutcome {
  written: boolean;
  dryRun: boolean;
  undone: BatchRow;
  batchId: string | null;
  summary: string;
  kept: string[];
  change: string;
  before: CutDoc;
  after: CutDoc;
  logId: string | null;
}

/**
 * Undo `target` on the live doc (as `origin`): field-level revert, later edits by others kept. The
 * original is claimed first (`undone_at`), so two undos never revert one batch twice; a failed
 * write gives the claim back. `dryRun` computes the same result and writes nothing.
 */
export async function undoBatch(target: BatchRow, origin: ServerOrigin, via: "mcp" | "cli", opts: { dryRun: boolean; suffix: string }): Promise<UndoOutcome> {
  if (target.undone_at) throw new CapabilityError("already_reverted", `That batch (“${target.summary}”) was already undone${target.undone_by ? ` by ${target.undone_by}` : ""}.`, { details: { batch: target.id, undone_by: target.undone_by, undone_batch: target.undone_batch } });
  const summary = `undid “${target.summary.replace(/ \(via (MCP|CLI)\)$/, "")}”`;
  if (!opts.dryRun) {
    const claimed = await query<{ id: string }>(`update edit_batches set undone_at = now(), undone_by = $2 where id = $1 and undone_at is null returning id`, [target.id, origin.by]);
    if (!claimed.length) throw new CapabilityError("already_reverted", `That batch (“${target.summary}”) was already undone.`, { details: { batch: target.id } });
  }
  let out: { before: CutDoc; after: CutDoc; kept: string[]; written: boolean; logId: string | null; ops: Op[] };
  try {
    out = await withCutDoc(target.cut_id, origin, (ydoc) => {
      const before = normalizeDoc(yd.ydocToCutDoc(ydoc));
      const r = revertWrites(before, [target.ops]);
      const kept = (r as { keptFields?: string[] }).keptFields ?? [];
      if (!r.reverted) return { before, after: before, kept, written: false, logId: null, ops: [] };
      if (opts.dryRun) return { before, after: r.doc, kept, written: false, logId: null, ops: diffDocs(canonJson(before), canonJson(r.doc)) };
      const w = yd.commitCutDoc(ydoc, r.doc, { origin, log: logEntryFor(origin, summary + opts.suffix) });
      return { before, after: w.doc, kept, written: !!w.log, logId: w.log?.id ?? null, ops: diffDocs(canonJson(before), canonJson(w.doc)) };
    });
  } catch (err) {
    if (!opts.dryRun) await query(`update edit_batches set undone_at = null, undone_by = null where id = $1`, [target.id]).catch(() => {});
    throw err;
  }
  let batchId: string | null = null;
  if (!opts.dryRun) {
    if (out.written) {
      batchId = await recordBatch({ cutId: target.cut_id, by: { email: origin.by, name: origin.name }, via, capability: "cut_undo", summary: summary + opts.suffix, ops: out.ops, logId: out.logId, undoes: target.id });
      await query(`update edit_batches set undone_batch = $2 where id = $1`, [target.id, batchId]);
    } else {
      // nothing left to revert (everything was changed since): the batch counts as undone
      await query(`update edit_batches set undone_batch = null where id = $1`, [target.id]);
    }
  }
  return { written: out.written, dryRun: opts.dryRun, undone: target, batchId, summary, kept: out.kept, change: changeText(out.before, out.after) || "nothing (everything it changed was changed again since)", before: out.before, after: out.after, logId: out.logId };
}
