/**
 * Rebase / three-way merge for collaborative saves.
 *
 * The cloud answers a stale `PUT /doc` with 409 and the current remote doc. The client then
 * replays its pending local change on top of the remote doc:
 *
 *   merged = repair( rebase( remote, diff(base, local) ) )
 *
 * where `base` is the doc version the local edits started from. Replay is last-writer-wins
 * per entity field (the local change is the later write), entities deleted remotely stay
 * deleted, entities added on either side are kept; `repair` then restores the doc rules
 * (overlaps nudged apart, scenes sorted, chapters consecutive).
 */
import { applyEdit, diffDocs, editsOps, rebaseOps, type Edit, type Op } from "./ops";
import { repairDoc } from "./edits";
import type { CutDoc } from "./types";
import { validateDoc } from "./validate";

export interface MergeResult {
  doc: CutDoc;
  /** local ops that could not apply (their entity was deleted remotely) */
  skipped: Op[];
  /** true when repair had to change something */
  repaired: boolean;
  /** the merge is valid by the doc rules */
  ok: boolean;
}

export function rebaseOnto(remote: CutDoc, ops: readonly Op[]): MergeResult {
  const r = rebaseOps(remote, ops);
  const fix = repairDoc(r.doc);
  const doc = fix ? applyEdit(r.doc, fix) : r.doc;
  return { doc, skipped: r.skipped, repaired: !!fix, ok: validateDoc(doc).ok };
}

/** re-apply pending local edits (the op log since the last saved version) on a remote doc */
export function rebaseEdits(remote: CutDoc, pending: readonly Edit[]): MergeResult {
  return rebaseOnto(remote, editsOps(pending));
}

/** merge a local doc and a remote doc that both descend from `base` */
export function threeWayMerge(base: CutDoc, local: CutDoc, remote: CutDoc): MergeResult {
  if (local === base) return { doc: remote, skipped: [], repaired: false, ok: validateDoc(remote).ok };
  if (remote === base) return { doc: local, skipped: [], repaired: false, ok: validateDoc(local).ok };
  return rebaseOnto(remote, diffDocs(base, local));
}
