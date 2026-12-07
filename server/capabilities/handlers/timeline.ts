/** cut_edit, cut_undo, cut_doc_get, cut_doc_put */
import * as timeline from "../../../shared/capabilities/timeline";
import { CapabilityError } from "../../../shared/capabilities/errors";
import { normalizeDoc, sequenceDuration } from "../../../shared/model/doc";
import { diffDocs } from "../../../shared/model/ops";
import type { CutDoc } from "../../../shared/model/types";
import { validateDoc } from "../../../shared/model/validate";
import { COLLAB_LIMITS } from "../../../shared/protocol/collab";
import type { CutDocResponse } from "../../../shared/protocol/cuts";
import { repairCutDoc } from "../../../shared/ydoc";
import { commitOps } from "../../agent/edit";
import { agentKeyOf } from "../../auth";
import { capitalize } from "../../agent/format";
import { snapshotCut, writeCutDocVersion, type ServerOrigin } from "../../collab";
import { invalidDoc } from "../../routes/cuts";
import { findBatch, recordBatch, undoBatch } from "../batches";
import type { ServerContext } from "../context";
import { handler, needCut } from "../define";
import { liveDoc, mediaContext } from "../live";
import { callerPresence, canonJson, changeLinesText, changesOut, tcOf } from "../out";
import { unknownDocFields, type Change } from "../../../shared/model/changes";
import type { ErrorCode } from "../../../shared/capabilities/errors";
import type { OpError } from "../../agent/ops";
import { presenceOf } from "../../collab";

export const viaSuffix = (ctx: Pick<ServerContext, "via">) => (ctx.via === "cli" ? " (via CLI)" : " (via MCP)");
export const originOf = (ctx: ServerContext): ServerOrigin => {
  const agentKey = agentKeyOf(ctx.who);
  return { by: ctx.caller.email.toLowerCase(), name: ctx.caller.name, kind: "human", ...(agentKey ? { agent_key: agentKey } : {}) };
};

/**
 * An undo's summary in words: the stored summary nests ("undid “undid “trimmed “Intro”””", which the
 * activity feed and the CLI's redo walk keep), the answer says "redid “trimmed “Intro””".
 */
export function undoWords(summary: string): string {
  let inner = summary;
  let depth = 0;
  for (let m = /^undid “(.*)”$/.exec(inner); m; m = /^undid “(.*)”$/.exec(inner)) {
    inner = m[1];
    depth++;
  }
  return depth === 0 ? summary : `${depth % 2 ? "undid" : "redid"} “${inner}”`;
}

export const TIMELINE_HANDLERS = [
  handler(timeline.cut_edit, async (input, ctx, r) => {
    const cut = needCut(r);
    const dry = !!input.dry_run;
    const m = await mediaContext(cut.id);
    const pres = callerPresence(presenceOf(cut.id), ctx.caller.email);
    const res = await commitOps(cut.id, input.ops, originOf(ctx), { media: m.media, mediaKnown: m.mediaKnown, playhead: pres.playhead, selection: pres.selection, sync: !!input.sync_lock }, { dryRun: dry, summarySuffix: viaSuffix(ctx), ...(input.plan_id ? { planId: input.plan_id } : {}) });
    if (!res.ok) throw batchError(res.errors);
    let batchId: string | null = null;
    if (!dry && res.changed) batchId = await recordBatch({ cutId: cut.id, by: ctx.caller, via: ctx.via, capability: "cut_edit", summary: res.summary + viaSuffix(ctx), ops: res.ops, logId: res.log?.id ?? null });
    const dur = sequenceDuration(res.after);
    const rep = changesOut(res.before, res.after, m.media);
    const data = {
      written: !dry && res.changed,
      dry_run: dry,
      batch_id: batchId,
      summary: res.summary,
      plan_id: res.planId,
      results: res.results.map((x) => {
        const per = (x as { changes?: Change[] }).changes;
        return { index: x.index, op: x.op, summary: x.summary, clips: x.clips, frame: x.frame, changed: x.changed, ...(per ? { changes: per } : {}) };
      }),
      changes: rep.changes,
      clips: res.clips,
      duration_frames: dur,
      duration_tc: tcOf(res.after, dur),
      log_id: res.log?.id ?? null,
      audit_id: ctx.requestId,
    };
    const lines = res.results.map((x) => `- ${capitalize(x.summary)}${x.clips.length ? ` [${x.clips.join(", ")}]` : ""}`);
    const head = dry ? "Dry run, nothing written. This would:" : res.changed ? "Done; everyone in the cut sees it now:" : "Nothing changed:";
    const changeBlock = changeLinesText(rep.lines, dry ? "Changes it would make:" : "Changes:");
    return {
      data,
      message: `${dry ? "Dry run, nothing written. It would have: " : res.changed ? "" : "Nothing changed: "}${dry ? res.summary : capitalize(res.summary)}.${batchId ? ` (batch ${batchId})` : ""}`,
      text: `${head}\n${lines.join("\n")}${changeBlock ? `\n${changeBlock}` : ""}\nDuration: ${dur} frames (${tcOf(res.after, dur)}).${dry && res.changed ? `\nplan_id ${res.planId}: the write with the same ops makes these same ids (pass plan_id to keep them even if the cut changes first).` : ""}`,
    };
  }),

  handler(timeline.cut_undo, async (input, ctx, r) => {
    const cut = needCut(r);
    const dry = !!input.dry_run;
    const target = await findBatch(cut.id, input.batch, ctx.caller.email);
    const u = await undoBatch(target, originOf(ctx), ctx.via, { dryRun: dry, suffix: viaSuffix(ctx) });
    const m = await mediaContext(cut.id);
    const rep = changesOut(u.before, u.after, m.media);
    const dur = sequenceDuration(u.after);
    const data = {
      written: u.written,
      dry_run: dry,
      undone: target.id,
      batch_id: u.batchId,
      summary: u.summary,
      kept: u.kept,
      results: [{ index: 0, op: "undo", summary: u.summary, clips: [], frame: null, changed: u.written || (dry && rep.changes.length > 0), changes: rep.changes }],
      change: u.change,
      changes: rep.changes,
      duration_frames: dur,
      duration_tc: tcOf(u.after, dur),
    };
    const keptNote = u.kept.length ? ` Left alone (changed since): ${u.kept.slice(0, 6).join(", ")}${u.kept.length > 6 ? ` and ${u.kept.length - 6} more` : ""}.` : "";
    const message = dry
      ? `Dry run, nothing written. The undo would change: ${u.change}.${keptNote}`
      : u.written
        ? `${capitalize(undoWords(u.summary))}: ${u.change}.${keptNote}${u.batchId ? (target.undoes ? ` (batch ${u.batchId}; batch "last" undoes it again)` : ` (batch ${u.batchId}; batch "redo" redoes it)`) : ""}`
        : `Nothing to revert: everything that batch changed was changed again since.${keptNote}`;
    const block = changeLinesText(rep.lines, dry ? "Changes it would make:" : "Changes:");
    return { data, message, text: `${block ? `${block}\n` : ""}Duration: ${dur} frames (${tcOf(u.after, dur)}).` };
  }),

  handler(timeline.cut_doc_get, async (_input, ctx, r) => {
    const cut = needCut(r);
    const res = await ctx.rest<CutDocResponse>("GET", `/api/cuts/${cut.id}/doc`);
    return { data: { doc: res.doc as unknown as Record<string, unknown>, version: res.version, updated_at: res.updated_at }, message: `“${cut.name}” version ${res.version}: ${res.doc.clips.length} clips, ${res.doc.tracks.length} tracks (orb-cut/1).` };
  }),

  handler(timeline.cut_doc_put, async (input, ctx, r) => {
    const cut = needCut(r);
    const dry = !!input.dry_run;
    if (JSON.stringify(input.doc).length > COLLAB_LIMITS.maxUpdateBytes) throw new CapabilityError("too_large", `The document is larger than ${COLLAB_LIMITS.maxUpdateBytes} bytes.`, { details: { max: COLLAB_LIMITS.maxUpdateBytes } });
    const ignored = unknownDocFields(input.doc);
    const doc = normalizeDoc(input.doc as unknown as CutDoc);
    const v = validateDoc(doc);
    if (!v.ok) throw invalidDoc(v.errors);
    const summary = input.summary?.trim() || "edited the cut";
    const m = await mediaContext(cut.id);
    const ignoredNote = ignoredText(ignored);
    if (dry) {
      const snap = await snapshotCut(cut.id);
      if (input.base_version !== undefined && input.base_version !== snap.n) throw new CapabilityError("conflict", `The cut changed since version ${input.base_version}: it is version ${snap.n} now.`, { details: { version: snap.n, doc: snap.doc ?? (await liveDoc(cut.id)) } });
      const live = normalizeDoc(snap.doc ?? (await liveDoc(cut.id)));
      const fixed = repairCutDoc(doc);
      const rep = changesOut(live, fixed.doc, m.media);
      const change = rep.change || "nothing (the timeline is already exactly that)";
      const block = changeLinesText(rep.lines, "Changes it would make:");
      return {
        data: { written: false, dry_run: true, version: snap.n, repaired: fixed.repaired, change, changes: rep.changes, ignored_fields: ignored, batch_id: null },
        message: `Dry run, nothing written. Replacing the timeline would change: ${change}.${ignoredNote}`,
        ...(block ? { text: block } : {}),
      };
    }
    const out = await writeCutDocVersion(cut.id, doc, originOf(ctx), { kind: "manual", summary: summary + viaSuffix(ctx), by: { email: ctx.caller.email, name: ctx.caller.name }, ifVersion: input.base_version });
    if (!out.ok) throw new CapabilityError("conflict", `The cut changed since version ${input.base_version}: it is version ${out.current.n} now. Rebase your change onto it and retry.`, { details: { version: out.current.n, doc: out.current.doc ?? (await liveDoc(cut.id)) } });
    const before = normalizeDoc(out.written.before);
    const ops = diffDocs(canonJson(before), canonJson(out.written.doc));
    const batchId = await recordBatch({ cutId: cut.id, by: ctx.caller, via: ctx.via, capability: "cut_doc_put", summary: summary + viaSuffix(ctx), ops, logId: out.written.log?.id ?? null });
    const rep = changesOut(before, out.written.doc, m.media);
    const change = rep.change || "nothing";
    const block = changeLinesText(rep.lines);
    return {
      data: { written: ops.length > 0, dry_run: false, version: out.version.n, repaired: out.written.repaired, change, changes: rep.changes, ignored_fields: ignored, batch_id: batchId },
      message: (ops.length ? `Replaced the timeline (version ${out.version.n}): ${change}.` : `The timeline was already exactly that (version ${out.version.n}).`) + ignoredNote,
      ...(block ? { text: block } : {}),
    };
  }),
];

/** " Kept but ignored (not orb-cut/1 fields): clips[2].position, …" with a pointer for layout keys */
function ignoredText(paths: readonly string[]): string {
  if (!paths.length) return "";
  const shown = paths.slice(0, 8).join(", ") + (paths.length > 8 ? ` and ${paths.length - 8} more (see ignored_fields)` : "");
  const layout = paths.some((p) => /\.(position|scale|x|y|left|top|size|rotation)$/.test(p) && !p.includes(".transform."));
  return ` Kept but ignored (not orb-cut/1 fields, nothing reads them): ${shown}.${layout ? " A clip's place and size is `transform: {x, y, scale}` (x/y = its centre as a fraction of the frame)." : ""}`;
}

/**
 * The error of a refused batch. One reason (one error, or every error with the same code) keeps
 * that code at the top (bad_time stays bad_time, so the CLI exit code is the input error's);
 * mixed reasons are invalid_edit. Ops are counted from 1 in the message ("op #4 (index 3,
 * add_clip)"); details.errors keeps every error (0-based `index`), and the first error's
 * candidates / nearest come up to details.candidates / details.nearest.
 */
export function batchError(opErrors: readonly OpError[]): CapabilityError {
  const errors = opErrors.map((e) => ({
    index: e.index,
    op: e.op,
    ...(e.path ? { path: e.path } : {}),
    message: e.message,
    ...(e.hint ? { hint: e.hint } : {}),
    ...(e.nearest?.length ? { nearest: e.nearest } : {}),
    ...(e.candidates?.length ? { candidates: e.candidates } : {}),
    ...(e.code ? { code: e.code } : {}),
  }));
  const first = opErrors[0];
  const codes = new Set(opErrors.map((e) => e.code ?? "invalid_edit"));
  const code: ErrorCode = codes.size === 1 ? [...codes][0] : "invalid_edit";
  const where = first && first.index !== null && first.index !== undefined ? `op #${first.index + 1} (index ${first.index}${first.op ? `, ${first.op}` : ""}): ` : "";
  const more = opErrors.length > 1 ? ` (and ${opErrors.length - 1} more problem${opErrors.length > 2 ? "s" : ""}: details.errors)` : "";
  const candidates = opErrors.find((e) => e.candidates?.length)?.candidates;
  const nearest = opErrors.find((e) => e.nearest?.length)?.nearest;
  return new CapabilityError(code, `Nothing was written. ${where}${first?.message ?? "the batch was refused"}${more}`, {
    ...(first?.hint ? { hint: first.hint } : {}),
    details: { errors, ...(candidates ? { candidates } : {}), ...(nearest ? { nearest } : {}) },
  });
}
