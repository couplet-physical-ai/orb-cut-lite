/**
 * Writing an ops batch (server/agent/ops.ts) to a cut's live Y.Doc, for the agent and MCP.
 *
 * The batch is built on the LIVE doc inside the same Y transaction that writes it (read with
 * `ydocToCutDoc`, applied with the model, validated, committed with `commitCutDoc` + one log entry
 * via `logEntryFor`): exactly what `writeCutDoc(cutId, next, origin, summary)` does, except that
 * `next` cannot be stale, so an edit someone made a moment earlier is never overwritten.
 * Invalid batches write nothing.
 */
import { createHash } from "node:crypto";
import { normalizeDoc } from "../../shared/model/doc";
import { diffDocs, type Op } from "../../shared/model/ops";
import type { CutDoc, CutMedia } from "../../shared/model/types";
import type { LogEntry } from "../../shared/protocol/collab";
import { commitCutDoc, lastLog, stableJson, ydocToCutDoc } from "../../shared/ydoc";
import { logEntryFor, withCutDoc, type ServerOrigin } from "../collab";
import { services } from "../services";
import { applyBatch, type OpError, type OpResult, type OpsContext } from "./ops";

export type CommitResult =
  | {
      ok: true;
      /** false: the batch changed nothing (nothing written, no log entry) */
      changed: boolean;
      summary: string;
      results: OpResult[];
      clips: string[];
      frame: number | null;
      /** the live doc before and after the write */
      before: CutDoc;
      after: CutDoc;
      /** the model ops of this write (`diffDocs(before, after)`), for revert */
      ops: Op[];
      log: LogEntry | null;
      /** the seed of the ids this batch made (POLISH 3): the same ops on the same live cut make the same ids */
      planId: string;
    }
  | { ok: false; errors: OpError[] };

/** the cut's media for the ops (`mediaKnown: false` when the media service is down) */
export async function mediaContext(cutId: string): Promise<{ media: Map<string, CutMedia>; mediaKnown: boolean; list: CutMedia[] }> {
  try {
    const list = (await services.listCutMedia(cutId)) as CutMedia[];
    return { media: new Map(list.map((m) => [m.id, m])), mediaKnown: true, list };
  } catch {
    return { media: new Map(), mediaKnown: false, list: [] };
  }
}

/**
 * The seed of a batch's new ids (POLISH 3): the cut, where its history stands (the newest activity
 * entry) and its timeline, plus the ops. A dry run and the write that follows it with the same ops
 * make the same track, clip, scene, chapter and marker ids; `plan_id` (a dry run's answer) pins them
 * even when the cut changed in between.
 */
export function planIdFor(cutId: string, lastLogId: string | null, doc: CutDoc, ops: unknown): string {
  const h = createHash("sha256").update(`${cutId}\n${lastLogId ?? ""}\n${stableJson(doc)}\n${stableJson(ops)}`).digest("hex");
  return `p_${h.slice(0, 20)}`;
}

/**
 * Apply `ops` to the live doc of `cutId` and write the result in one transaction, attributed to
 * `origin`. `summaryPrefix` is prepended to the log summary (e.g. "via MCP: ").
 * `dryRun` builds and validates the batch on the live doc but writes nothing. `planId` seeds the
 * new ids (default: planIdFor the live cut and these ops).
 */
export async function commitOps(cutId: string, ops: unknown, origin: ServerOrigin, ctx: OpsContext, opts: { dryRun?: boolean; summarySuffix?: string; planId?: string } = {}): Promise<CommitResult> {
  return withCutDoc(
    cutId,
    origin,
    (ydoc): CommitResult => {
      const before = normalizeDoc(ydocToCutDoc(ydoc));
      const planId = opts.planId ?? planIdFor(cutId, lastLog(ydoc)?.id ?? null, before, ops);
      const r = applyBatch(before, ops, { ...ctx, idSeed: planId });
      if (!r.ok) return r;
      const base = { ok: true as const, summary: r.summary, results: r.results, clips: r.clips, frame: r.frame, before, planId };
      if (!r.changed || opts.dryRun) return { ...base, changed: r.changed, after: r.doc, ops: r.changed ? diffDocs(before, r.doc) : [], log: null };
      const w = commitCutDoc(ydoc, r.doc, { origin, log: logEntryFor(origin, r.summary + (opts.summarySuffix ?? "")) });
      return { ...base, changed: true, after: w.doc, ops: diffDocs(before, w.doc), log: w.log };
    },
    { persist: "now" },
  );
}
