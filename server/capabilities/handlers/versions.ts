/** version_list, version_get, version_save, version_restore, cut_activity, chat_list */
import * as versions from "../../../shared/capabilities/versions";
import { CapabilityError } from "../../../shared/capabilities/errors";
import { normalizeDoc, sequenceDuration } from "../../../shared/model/doc";
import { diffDocs } from "../../../shared/model/ops";
import type { CutDoc } from "../../../shared/model/types";
import type { Version, VersionWithDoc } from "../../../shared/protocol/cuts";
import * as yd from "../../../shared/ydoc";
import { capitalize } from "../../agent/format";
import { readCutYDoc, snapshotCut, writeCutDocVersion } from "../../collab";
import { maybeOne } from "../../db";
import { batchesByLog, recordBatch } from "../batches";
import type { ServerContext } from "../context";
import { handler, needCut } from "../define";
import { liveDoc } from "../live";
import { canonJson, changeText, chatOut, logOut, versionOut } from "../out";
import { pageOf } from "../paging";
import { originOf, viaSuffix } from "./timeline";

async function versionNumber(cutId: string, v: number | "latest"): Promise<number> {
  if (v !== "latest") return v;
  const row = await maybeOne<{ n: number }>(`select coalesce(max(n), 0)::int as n from cut_versions where cut_id = $1`, [cutId]);
  if (!row?.n) throw new CapabilityError("not_found", "This cut has no saved versions yet.", { details: { kind: "version", ref: "latest", nearest: [] } });
  return row.n;
}

async function versionDoc(ctx: ServerContext, cutId: string, n: number): Promise<VersionWithDoc> {
  return ctx.rest<VersionWithDoc>("GET", `/api/cuts/${cutId}/versions/${n}`);
}

function sinceText(from: CutDoc, to: CutDoc): string {
  return changeText(from, to);
}

export const VERSION_HANDLERS = [
  handler(versions.version_list, async (input, ctx, r) => {
    const cut = needCut(r);
    const all = await ctx.rest<Version[]>("GET", `/api/cuts/${cut.id}/versions`);
    const page = pageOf(all, input.cursor, input.limit ?? 25);
    const rows = page.items.map(versionOut);
    const text = rows.map((v) => `v${v.n}  ${v.kind}  ${v.created_at}  ${v.by?.name ?? "—"}: ${v.summary}`).join("\n");
    return { data: { versions: rows, next_cursor: page.next }, message: all.length ? `“${cut.name}” has ${all.length} saved version${all.length === 1 ? "" : "s"}; the latest is v${all[0].n}.` : `“${cut.name}” has no saved versions yet.`, ...(text ? { text } : {}) };
  }),

  handler(versions.version_get, async (input, ctx, r) => {
    const cut = needCut(r);
    const n = await versionNumber(cut.id, input.version);
    const v = await versionDoc(ctx, cut.id, n);
    const doc = normalizeDoc(v.doc);
    const live = await liveDoc(cut.id);
    const since = sinceText(doc, live);
    const data = {
      version: versionOut(v),
      duration_frames: sequenceDuration(doc),
      counts: { clips: doc.clips.length, scenes: doc.scenes.length, chapters: doc.chapters.length, markers: doc.markers.length },
      since,
      ...(input.include_doc ? { doc: v.doc as unknown as Record<string, unknown> } : {}),
    };
    return { data, message: `v${n} (${v.kind ?? "auto"}, ${v.created_at}${v.by ? `, ${v.by.name}` : ""}): ${v.summary}. ${since ? `Since then: ${since}.` : "The live cut is the same."}` };
  }),

  handler(versions.version_save, async (input, ctx, r) => {
    const cut = needCut(r);
    const before = await maybeOne<{ n: number }>(`select coalesce(max(n), 0)::int as n from cut_versions where cut_id = $1`, [cut.id]);
    const snap = await snapshotCut(cut.id, { kind: "manual", summary: input.summary, by: { email: ctx.caller.email, name: ctx.caller.name } });
    const created = snap.created && snap.n !== (before?.n ?? 0);
    const v = await versionDoc(ctx, cut.id, snap.n);
    return { data: { version: versionOut(v), created }, message: created ? `Saved version ${snap.n} of “${cut.name}”: ${input.summary}.` : `Nothing changed since version ${snap.n} (“${v.summary}”); that is the version to come back to.` };
  }),

  handler(versions.version_restore, async (input, ctx, r) => {
    const cut = needCut(r);
    const n = await versionNumber(cut.id, input.version);
    const v = await versionDoc(ctx, cut.id, n);
    const target = yd.canonicalCutDoc(normalizeDoc(v.doc));
    if (input.dry_run) {
      const live = await liveDoc(cut.id);
      const change = sinceText(live, target) || "nothing (the cut is already that version)";
      const latest = await maybeOne<{ n: number }>(`select coalesce(max(n), 0)::int as n from cut_versions where cut_id = $1`, [cut.id]);
      return { data: { written: false, dry_run: true, version: latest?.n ?? 0, restored: n, change, batch_id: null }, message: `Dry run: restoring version ${n} would change: ${change}.` };
    }
    const summary = `restored version ${n}`;
    const out = await writeCutDocVersion(cut.id, target, originOf(ctx), { kind: "restore", summary: summary + viaSuffix(ctx), by: { email: ctx.caller.email, name: ctx.caller.name } });
    if (!out.ok) throw new Error("restore: unexpected version conflict");
    const before = normalizeDoc(out.written.before);
    const ops = diffDocs(canonJson(before), canonJson(out.written.doc));
    const batchId = await recordBatch({ cutId: cut.id, by: ctx.caller, via: ctx.via, capability: "version_restore", summary: summary + viaSuffix(ctx), ops, logId: out.written.log?.id ?? null });
    const change = changeText(before, out.written.doc) || "nothing (the cut was already that version)";
    return { data: { written: ops.length > 0, dry_run: false, version: out.version.n, restored: n, change, batch_id: batchId }, message: ops.length ? `${capitalize(summary)} of “${cut.name}” (now version ${out.version.n}): ${change}.` : `“${cut.name}” already is version ${n}: nothing to restore.` };
  }),

  handler(versions.cut_activity, async (input, _ctx, r) => {
    const cut = needCut(r);
    const y = await readCutYDoc(cut.id);
    let log;
    try {
      log = yd.readLog(y);
    } finally {
      y.destroy();
    }
    let entries = [...log].reverse();
    if (input.since) {
      const idx = entries.findIndex((e) => e.id === input.since);
      if (idx >= 0) entries = entries.slice(0, idx);
      else {
        const t = Date.parse(input.since);
        if (!Number.isFinite(t)) throw new CapabilityError("invalid_input", `since: “${input.since}” is neither an entry id from this feed nor an ISO time.`, { details: { errors: [{ path: "since", message: "unknown entry id" }] } });
        entries = entries.filter((e) => e.at > t);
      }
    }
    const page = pageOf(entries, input.cursor, input.limit ?? 50);
    const batches = await batchesByLog(cut.id, page.items.map((e) => e.id));
    const rows = page.items.map((e) => logOut(e, batches.get(e.id)));
    const text = rows.map((e) => `${e.at}  ${e.name}${e.on_behalf_of ? ` (for ${e.on_behalf_of})` : ""}: ${e.summary}${e.batch_id ? `  [batch ${e.batch_id}${e.undone ? ", undone" : ""}]` : ""}`).join("\n");
    return { data: { entries: rows, next_cursor: page.next }, message: rows.length ? `${entries.length} entr${entries.length === 1 ? "y" : "ies"} in “${cut.name}”'s activity${input.since ? " since then" : ""}; newest: ${rows[0].name} ${rows[0].summary}.` : `No activity${input.since ? " since then" : ""}.`, ...(text ? { text } : {}) };
  }),

  handler(versions.chat_list, async (input, _ctx, r) => {
    const cut = needCut(r);
    const y = await readCutYDoc(cut.id);
    let chat;
    try {
      chat = yd.readChat(y);
    } finally {
      y.destroy();
    }
    let msgs = chat.filter((m) => (!input.run || m.run_id === (r.runId ?? input.run)) && (input.include_steps !== false || m.role !== "tool"));
    if (input.since) {
      const idx = msgs.findIndex((m) => m.id === input.since);
      if (idx < 0) throw new CapabilityError("invalid_input", `since: no message “${input.since}” in this thread.`, { details: { errors: [{ path: "since", message: "unknown message id" }] } });
      msgs = msgs.slice(idx + 1);
    }
    const page = pageOf(msgs, input.cursor, input.limit ?? 100);
    const rows = page.items.map(chatOut);
    const text = rows.map((m) => `${m.name}${m.role === "tool" ? " (step)" : ""}: ${m.text}`).join("\n");
    return { data: { messages: rows, next_cursor: page.next }, message: msgs.length ? `${msgs.length} message${msgs.length === 1 ? "" : "s"} in “${cut.name}”'s agent thread${input.run ? " for that run" : ""}.` : "No messages.", ...(text ? { text } : {}) };
  }),
];
