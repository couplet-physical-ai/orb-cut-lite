/** version_list, version_get, version_save, version_restore, cut_activity, chat_list */
import * as versions from "../../../shared/capabilities/versions";
import { CapabilityError } from "../../../shared/capabilities/errors";
import { normalizeDoc, sequenceDuration } from "../../../shared/model/doc";
import { diffDocs } from "../../../shared/model/ops";
import type { CutDoc } from "../../../shared/model/types";
import type { LogEntry } from "../../../shared/protocol/collab";
import type { Version, VersionWithDoc } from "../../../shared/protocol/cuts";
import * as yd from "../../../shared/ydoc";
import { capitalize } from "../../agent/format";
import { readCutYDoc, snapshotCut, writeCutDocVersion } from "../../collab";
import { maybeOne, query } from "../../db";
import { batchesByLog, recordBatch } from "../batches";
import type { ServerContext } from "../context";
import { handler, needCut } from "../define";
import { liveDoc } from "../live";
import { canonJson, changeLinesText, changesOut, chatOut, logOut, versionOut } from "../out";
import { mediaContext } from "../../agent/edit";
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

/** the concrete changes from `from` to `to` (media names from the cut), for version answers */
async function versionChanges(cutId: string, from: CutDoc, to: CutDoc) {
  const m = await mediaContext(cutId);
  return changesOut(from, to, m.media);
}

/** the cut's sharing changes (routes/cuts.ts `logShare`) as activity entries, id "sh_<uuid>" */
async function shareEvents(cutId: string): Promise<LogEntry[]> {
  const rows = await query<{ id: string; by_email: string; by_name: string; summary: string; created_at: Date }>(
    `select id, by_email, by_name, summary, created_at from share_events where cut_id = $1 order by created_at desc limit 200`,
    [cutId],
  );
  return rows.map((r) => ({ id: `sh_${r.id}`, by: r.by_email, name: r.by_name || r.by_email, summary: r.summary, at: r.created_at.getTime(), kind: "human" }));
}

/** the timeline log and the sharing changes, newest first (a stable merge by time; the log keeps its own order) */
function withShareEvents(log: readonly LogEntry[], shares: readonly LogEntry[]): LogEntry[] {
  const out: LogEntry[] = [];
  const timeline = [...log].reverse();
  let i = 0;
  let j = 0;
  while (i < timeline.length || j < shares.length) {
    if (j >= shares.length || (i < timeline.length && timeline[i].at >= shares[j].at)) out.push(timeline[i++]);
    else out.push(shares[j++]);
  }
  return out;
}

/**
 * cut_activity `since`: the index (newest-first list) of the entry it names, so the entries
 * before it are the newer ones. It may be an entry id, the batch_id of an MCP/CLI write, an agent
 * run id (its newest entry), or an ISO time (the index of the first entry at or before it).
 */
async function sinceIndex(cutId: string, newestFirst: readonly LogEntry[], since: string): Promise<number> {
  const ref = since.trim();
  let idx = newestFirst.findIndex((e) => e.id === ref);
  if (idx >= 0) return idx;
  if (/^[0-9a-f-]{8,36}$/i.test(ref)) {
    const lower = ref.toLowerCase();
    const batch = await maybeOne<{ log_id: string | null }>(`select log_id from edit_batches where cut_id = $1 and id::text like $2 order by created_at desc limit 1`, [cutId, `${lower}%`]);
    if (batch?.log_id) {
      idx = newestFirst.findIndex((e) => e.id === batch.log_id);
      if (idx >= 0) return idx;
    }
    idx = newestFirst.findIndex((e) => !!e.run_id && e.run_id.toLowerCase().startsWith(lower));
    if (idx >= 0) return idx;
  }
  const t = Date.parse(ref);
  if (Number.isFinite(t) && /\d{4}-\d{2}-\d{2}/.test(ref)) {
    const i = newestFirst.findIndex((e) => e.at <= t);
    return i < 0 ? newestFirst.length : i;
  }
  throw new CapabilityError("invalid_input", `since: “${ref}” is not an entry id, batch id or agent run id in this cut's activity, nor an ISO time.`, {
    hint: "Pass an id from cut_activity's lines (entry …, batch …, agent run …) or an ISO time like 2026-11-18T07:00:00Z.",
    details: { errors: [{ path: "since", message: "unknown entry, batch or run id" }] },
  });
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
    const rep = await versionChanges(cut.id, doc, live);
    const since = rep.change;
    const data = {
      version: versionOut(v),
      duration_frames: sequenceDuration(doc),
      counts: { clips: doc.clips.length, scenes: doc.scenes.length, chapters: doc.chapters.length, markers: doc.markers.length },
      since,
      changes: rep.changes,
      ...(input.include_doc ? { doc: v.doc as unknown as Record<string, unknown> } : {}),
    };
    const block = changeLinesText(rep.lines, "Since then (version -> live cut):");
    return { data, message: `v${n} (${v.kind ?? "auto"}, ${v.created_at}${v.by ? `, ${v.by.name}` : ""}): ${v.summary}. ${since ? `Since then: ${since}.` : "The live cut is the same."}`, ...(block ? { text: block } : {}) };
  }),

  handler(versions.version_save, async (input, ctx, r) => {
    const cut = needCut(r);
    const before = await maybeOne<{ n: number }>(`select coalesce(max(n), 0)::int as n from cut_versions where cut_id = $1`, [cut.id]);
    // D5: a version with this name always exists afterwards; unchanged since the latest = a manual copy of it
    const snap = await snapshotCut(cut.id, { kind: "manual", summary: input.summary, by: { email: ctx.caller.email, name: ctx.caller.name }, force: true });
    const created = snap.created && snap.n !== (before?.n ?? 0);
    const v = await versionDoc(ctx, cut.id, snap.n);
    const same = snap.sameAs ?? null;
    const message = !created
      ? `Nothing to save: “${cut.name}” has no timeline yet (version ${snap.n}).`
      : same !== null
        ? `Saved version ${snap.n} of “${cut.name}”: ${input.summary}. Nothing changed since version ${same}, so it has the same timeline (version_restore either one).`
        : `Saved version ${snap.n} of “${cut.name}”: ${input.summary}.`;
    return { data: { version: versionOut(v), created, same_as: same }, message };
  }),

  handler(versions.version_restore, async (input, ctx, r) => {
    const cut = needCut(r);
    const n = await versionNumber(cut.id, input.version);
    const v = await versionDoc(ctx, cut.id, n);
    const target = yd.canonicalCutDoc(normalizeDoc(v.doc));
    if (input.dry_run) {
      const live = await liveDoc(cut.id);
      const rep = await versionChanges(cut.id, live, target);
      const change = rep.change || "nothing (the cut is already that version)";
      const latest = await maybeOne<{ n: number }>(`select coalesce(max(n), 0)::int as n from cut_versions where cut_id = $1`, [cut.id]);
      const block = changeLinesText(rep.lines, "Changes it would make:");
      return { data: { written: false, dry_run: true, version: latest?.n ?? 0, restored: n, change, changes: rep.changes, batch_id: null }, message: `Dry run: restoring version ${n} would change: ${change}.`, ...(block ? { text: block } : {}) };
    }
    const summary = `restored version ${n}`;
    const out = await writeCutDocVersion(cut.id, target, originOf(ctx), { kind: "restore", summary: summary + viaSuffix(ctx), by: { email: ctx.caller.email, name: ctx.caller.name } });
    if (!out.ok) throw new Error("restore: unexpected version conflict");
    const before = normalizeDoc(out.written.before);
    const ops = diffDocs(canonJson(before), canonJson(out.written.doc));
    const batchId = await recordBatch({ cutId: cut.id, by: ctx.caller, via: ctx.via, capability: "version_restore", summary: summary + viaSuffix(ctx), ops, logId: out.written.log?.id ?? null });
    const rep = await versionChanges(cut.id, before, out.written.doc);
    const change = rep.change || "nothing (the cut was already that version)";
    const block = changeLinesText(rep.lines);
    return { data: { written: ops.length > 0, dry_run: false, version: out.version.n, restored: n, change, changes: rep.changes, batch_id: batchId }, message: ops.length ? `${capitalize(summary)} of “${cut.name}” (now version ${out.version.n}): ${change}.` : `“${cut.name}” already is version ${n}: nothing to restore.`, ...(block ? { text: block } : {}) };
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
    let entries = withShareEvents(log, await shareEvents(cut.id));
    if (input.since) {
      const idx = await sinceIndex(cut.id, entries, input.since);
      entries = entries.slice(0, idx);
    }
    const page = pageOf(entries, input.cursor, input.limit ?? 50);
    const batches = await batchesByLog(cut.id, page.items.map((e) => e.id));
    const rows = page.items.map((e) => logOut(e, batches.get(e.id)));
    const text = rows
      .map((e) => {
        const ids = [`entry ${e.id}`, e.batch_id ? `batch ${e.batch_id}${e.undone ? " (undone)" : ""}` : null, e.run_id ? `agent run ${e.run_id}` : null].filter(Boolean).join(", ");
        return `${e.at}  ${e.name}${e.on_behalf_of ? ` (for ${e.on_behalf_of})` : ""}: ${e.summary}  [${ids}]`;
      })
      .join("\n");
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
