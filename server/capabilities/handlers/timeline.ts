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
import { capitalize } from "../../agent/format";
import { snapshotCut, writeCutDocVersion, type ServerOrigin } from "../../collab";
import { invalidDoc } from "../../routes/cuts";
import { findBatch, recordBatch, undoBatch } from "../batches";
import type { ServerContext } from "../context";
import { handler, needCut } from "../define";
import { liveDoc, mediaContext } from "../live";
import { callerPresence, canonJson, changeText, tcOf } from "../out";
import { presenceOf } from "../../collab";

export const viaSuffix = (ctx: Pick<ServerContext, "via">) => (ctx.via === "cli" ? " (via CLI)" : " (via MCP)");
export const originOf = (ctx: ServerContext): ServerOrigin => ({ by: ctx.caller.email.toLowerCase(), name: ctx.caller.name, kind: "human" });

export const TIMELINE_HANDLERS = [
  handler(timeline.cut_edit, async (input, ctx, r) => {
    const cut = needCut(r);
    const dry = !!input.dry_run;
    const m = await mediaContext(cut.id);
    const pres = callerPresence(presenceOf(cut.id), ctx.caller.email);
    const res = await commitOps(cut.id, input.ops, originOf(ctx), { media: m.media, mediaKnown: m.mediaKnown, playhead: pres.playhead, selection: pres.selection, sync: !!input.sync_lock }, { dryRun: dry, summarySuffix: viaSuffix(ctx) });
    if (!res.ok) {
      const errors = res.errors.map((e) => ({ index: e.index, op: e.op, ...(e.path ? { path: e.path } : {}), message: e.message, ...(e.hint ? { hint: e.hint } : {}), ...(e.nearest?.length ? { nearest: e.nearest } : {}), ...(e.code ? { code: e.code } : {}) }));
      const first = res.errors[0];
      const where = first?.index !== null && first?.index !== undefined ? `op ${first.index}${first.op ? ` (${first.op})` : ""}: ` : "";
      throw new CapabilityError("invalid_edit", `Nothing was written. ${where}${first?.message ?? "the batch was refused"}${res.errors.length > 1 ? ` (and ${res.errors.length - 1} more problem${res.errors.length > 2 ? "s" : ""})` : ""}`, {
        ...(first?.hint ? { hint: first.hint } : {}),
        details: { errors },
      });
    }
    let batchId: string | null = null;
    if (!dry && res.changed) batchId = await recordBatch({ cutId: cut.id, by: ctx.caller, via: ctx.via, capability: "cut_edit", summary: res.summary + viaSuffix(ctx), ops: res.ops, logId: res.log?.id ?? null });
    const dur = sequenceDuration(res.after);
    const data = {
      written: !dry && res.changed,
      dry_run: dry,
      batch_id: batchId,
      summary: res.summary,
      results: res.results.map((x) => ({ index: x.index, op: x.op, summary: x.summary, clips: x.clips, frame: x.frame, changed: x.changed })),
      clips: res.clips,
      duration_frames: dur,
      duration_tc: tcOf(res.after, dur),
      log_id: res.log?.id ?? null,
      audit_id: ctx.requestId,
    };
    const lines = res.results.map((x) => `- ${capitalize(x.summary)}${x.clips.length ? ` [${x.clips.join(", ")}]` : ""}`);
    const head = dry ? "Dry run, nothing written. This would:" : res.changed ? "Done; everyone in the cut sees it now:" : "Nothing changed:";
    return { data, message: `${dry ? "Dry run, nothing written. It would have: " : res.changed ? "" : "Nothing changed: "}${dry ? res.summary : capitalize(res.summary)}.${batchId ? ` (batch ${batchId})` : ""}`, text: `${head}\n${lines.join("\n")}\nDuration: ${dur} frames (${tcOf(res.after, dur)}).` };
  }),

  handler(timeline.cut_undo, async (input, ctx, r) => {
    const cut = needCut(r);
    const dry = !!input.dry_run;
    const target = await findBatch(cut.id, input.batch, ctx.caller.email);
    const u = await undoBatch(target, originOf(ctx), ctx.via, { dryRun: dry, suffix: viaSuffix(ctx) });
    const data = {
      written: u.written,
      dry_run: dry,
      undone: target.id,
      batch_id: u.batchId,
      summary: u.summary,
      kept: u.kept,
      results: [{ index: 0, op: "undo", summary: u.summary, clips: [], frame: null, changed: u.written || (dry && u.change !== "") }],
      change: u.change,
    };
    const keptNote = u.kept.length ? ` Left alone (changed since): ${u.kept.slice(0, 6).join(", ")}${u.kept.length > 6 ? ` and ${u.kept.length - 6} more` : ""}.` : "";
    const message = dry ? `Dry run, nothing written. The undo would change: ${u.change}.${keptNote}` : u.written ? `${capitalize(u.summary)}: ${u.change}.${keptNote}${u.batchId ? ` (undo it with batch ${u.batchId} to redo)` : ""}` : `Nothing to revert: everything that batch changed was changed again since.${keptNote}`;
    return { data, message };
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
    const doc = normalizeDoc(input.doc as unknown as CutDoc);
    const v = validateDoc(doc);
    if (!v.ok) throw invalidDoc(v.errors);
    const summary = input.summary?.trim() || "edited the cut";
    if (dry) {
      const snap = await snapshotCut(cut.id);
      if (input.base_version !== undefined && input.base_version !== snap.n) throw new CapabilityError("conflict", `The cut changed since version ${input.base_version}: it is version ${snap.n} now.`, { details: { version: snap.n, doc: snap.doc ?? (await liveDoc(cut.id)) } });
      const live = snap.doc ?? (await liveDoc(cut.id));
      const fixed = repairCutDoc(doc);
      const change = changeText(normalizeDoc(live), fixed.doc) || "nothing (the timeline is already exactly that)";
      return { data: { written: false, dry_run: true, version: snap.n, repaired: fixed.repaired, change, batch_id: null }, message: `Dry run, nothing written. Replacing the timeline would change: ${change}.` };
    }
    const out = await writeCutDocVersion(cut.id, doc, originOf(ctx), { kind: "manual", summary: summary + viaSuffix(ctx), by: { email: ctx.caller.email, name: ctx.caller.name }, ifVersion: input.base_version });
    if (!out.ok) throw new CapabilityError("conflict", `The cut changed since version ${input.base_version}: it is version ${out.current.n} now. Rebase your change onto it and retry.`, { details: { version: out.current.n, doc: out.current.doc ?? (await liveDoc(cut.id)) } });
    const before = normalizeDoc(out.written.before);
    const ops = diffDocs(canonJson(before), canonJson(out.written.doc));
    const batchId = await recordBatch({ cutId: cut.id, by: ctx.caller, via: ctx.via, capability: "cut_doc_put", summary: summary + viaSuffix(ctx), ops, logId: out.written.log?.id ?? null });
    const change = changeText(before, out.written.doc) || "nothing";
    return { data: { written: ops.length > 0, dry_run: false, version: out.version.n, repaired: out.written.repaired, change, batch_id: batchId }, message: ops.length ? `Replaced the timeline (version ${out.version.n}): ${change}.` : `The timeline was already exactly that (version ${out.version.n}).` };
  }),
];
