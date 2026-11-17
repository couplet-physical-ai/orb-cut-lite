/**
 * Writing an ops batch (server/agent/ops.ts) to a cut's live Y.Doc, for the agent and MCP.
 *
 * The batch is built on the LIVE doc inside the same Y transaction that writes it (read with
 * `ydocToCutDoc`, applied with the model, validated, committed with `commitCutDoc` + one log entry
 * via `logEntryFor`): exactly what `writeCutDoc(cutId, next, origin, summary)` does, except that
 * `next` cannot be stale, so an edit someone made a moment earlier is never overwritten.
 * Invalid batches write nothing.
 */
import { normalizeDoc } from "../../shared/model/doc";
import { diffDocs, type Op } from "../../shared/model/ops";
import type { CutDoc, CutMedia } from "../../shared/model/types";
import type { LogEntry } from "../../shared/protocol/collab";
import { commitCutDoc, ydocToCutDoc } from "../../shared/ydoc";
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
 * Apply `ops` to the live doc of `cutId` and write the result in one transaction, attributed to
 * `origin`. `summaryPrefix` is prepended to the log summary (e.g. "via MCP: ").
 * `dryRun` builds and validates the batch on the live doc but writes nothing.
 */
export async function commitOps(cutId: string, ops: unknown, origin: ServerOrigin, ctx: OpsContext, opts: { dryRun?: boolean; summarySuffix?: string } = {}): Promise<CommitResult> {
  return withCutDoc(
    cutId,
    origin,
    (ydoc): CommitResult => {
      const before = normalizeDoc(ydocToCutDoc(ydoc));
      const r = applyBatch(before, ops, ctx);
      if (!r.ok) return r;
      const base = { ok: true as const, summary: r.summary, results: r.results, clips: r.clips, frame: r.frame, before };
      if (!r.changed || opts.dryRun) return { ...base, changed: r.changed, after: r.doc, ops: r.changed ? diffDocs(before, r.doc) : [], log: null };
      const w = commitCutDoc(ydoc, r.doc, { origin, log: logEntryFor(origin, r.summary + (opts.summarySuffix ?? "")) });
      return { ...base, changed: true, after: w.doc, ops: diffDocs(before, w.doc), log: w.log };
    },
    { persist: "now" },
  );
}
