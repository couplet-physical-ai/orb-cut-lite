/** render_create, render_get, render_list, render_cancel, render_download */
import * as renders from "../../../shared/capabilities/renders";
import { CapabilityError } from "../../../shared/capabilities/errors";
import { resolveChapter } from "../../../shared/capabilities/resolve";
import { sequenceDuration } from "../../../shared/model/doc";
import type { Render } from "../../../shared/protocol/renders";
import { levelsLabel } from "../../../shared/model/loudness";
import { durLabel } from "../../agent/format";
import { getRenderRow, toRender } from "../../render/rows";
import { mintTransfer, TRANSFER_TTL } from "../../transfer";
import type { ServerContext } from "../context";
import { handler, needCut } from "../define";
import { framePosition, liveDoc, refContext } from "../live";
import { renderOut } from "../out";
import { pageOf } from "../paging";

const FINISHED = new Set(["ready", "failed", "cancelled"]);

/** poll a render (1 s) until it is finished or `seconds` pass */
export async function waitRender(id: string, seconds: number, signal?: AbortSignal): Promise<Render | null> {
  const until = Date.now() + seconds * 1000;
  let row = await getRenderRow(id);
  while (row && !FINISHED.has(row.status) && Date.now() < until && !signal?.aborted) {
    await new Promise((res) => setTimeout(res, Math.min(1000, Math.max(50, until - Date.now()))));
    row = await getRenderRow(id);
  }
  return row ? toRender(row) : null;
}

/** incremental export: "re-rendered 210 of 1891 frames (1681 unchanged, reused)"; nothing for older renders */
export function reusedFacts(r: { reused_frames?: number | null; duration_frames?: number | null }): string[] {
  const reused = r.reused_frames;
  const total = r.duration_frames;
  if (typeof reused !== "number" || reused <= 0 || typeof total !== "number" || total <= 0) return [];
  return [`re-rendered ${Math.max(0, total - reused)} of ${total} frames (${reused} unchanged, reused)`];
}

function renderLine(r: ReturnType<typeof renderOut>): string {
  if (r.status === "ready") {
    const mix = levelsLabel(r.audio_levels);
    const facts = [...(r.size ? [`${(r.size / 1024 ** 2).toFixed(1)} MB`] : []), ...(mix ? [`sound ${mix}`] : []), ...reusedFacts(r)];
    return `Render ${r.id} is ready${facts.length ? ` (${facts.join("; ")})` : ""}: render_download gives a signed URL.`;
  }
  if (r.status === "failed") return `Render ${r.id} failed: ${r.error ?? "unknown error"}.`;
  if (r.status === "cancelled") return `Render ${r.id} was cancelled.`;
  return `Render ${r.id} is ${r.status}${r.progress?.percent != null ? ` (${r.progress.label} ${r.progress.percent}%)` : ""}.`;
}

/** "Launch film: v2" -> "Launch film v2.mp4" (as the REST download names it) */
export function renderFilename(cutName: string): string {
  const base = cutName
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${base || "Orb Cut"}.mp4`;
}

async function oneRender(ctx: ServerContext, id: string) {
  return renderOut(await ctx.rest<Render>("GET", `/api/renders/${id}`), ctx.origin);
}

export const RENDER_HANDLERS = [
  handler(renders.render_create, async (input, ctx, r) => {
    const cut = needCut(r);
    const doc = await liveDoc(cut.id);
    const ref = refContext(cut.id, ctx.caller.email);
    if (input.chapter && (input.start !== undefined || input.end !== undefined)) throw new CapabilityError("invalid_input", "Give chapter, or start/end, not both.", { details: { errors: [{ path: "chapter", message: "chapter or start/end" }] } });
    const body: Record<string, unknown> = { preset: input.preset ?? "preview" };
    if (input.chapter) body.chapter = resolveChapter(doc, input.chapter, { ...ref, what: "chapter" }).id;
    if (input.start !== undefined) body.start = framePosition(doc, input.start, ref, "start");
    if (input.end !== undefined) body.end = framePosition(doc, input.end, ref, "end");
    if (typeof body.start === "number" && typeof body.end === "number" && body.end <= body.start) throw new CapabilityError("empty_range", `end (${body.end}) must be after start (${body.start}).`);
    let render = await ctx.rest<Render>("POST", `/api/cuts/${cut.id}/renders`, body);
    if (input.wait_seconds) render = (await waitRender(render.id, input.wait_seconds, ctx.signal)) ?? render;
    const out = renderOut(render, ctx.origin);
    const what = body.chapter ? "one chapter" : body.start !== undefined || body.end !== undefined ? "a range" : `the whole cut (${durLabel(sequenceDuration(doc), doc.fps)})`;
    return { data: { render: out }, message: `${out.done ? "" : `Queued a ${out.preset} export of ${what}. `}${renderLine(out)}${out.done ? "" : " render_get with wait_seconds follows it."}` };
  }),

  handler(renders.render_get, async (input, ctx, r) => {
    const id = r.render!.id;
    if (input.wait_seconds) await waitRender(id, input.wait_seconds, ctx.signal);
    const out = await oneRender(ctx, id);
    return { data: { render: out }, message: renderLine(out) };
  }),

  handler(renders.render_list, async (input, ctx, r) => {
    const cut = needCut(r);
    const all = (await ctx.rest<Render[]>("GET", `/api/cuts/${cut.id}/renders`)).filter((x) => !input.status || x.status === input.status);
    const page = pageOf(all, input.cursor, input.limit ?? 25);
    const rows = page.items.map((x) => renderOut(x, ctx.origin));
    const text = rows.map((x) => `${x.id}  ${x.preset}  ${x.status}  ${x.created_at}  ${x.by.name}`).join("\n");
    return { data: { renders: rows, next_cursor: page.next }, message: all.length ? `${all.length} render${all.length === 1 ? "" : "s"} of “${cut.name}”.` : `No renders of “${cut.name}”${input.status ? ` that are ${input.status}` : ""} yet.`, ...(text ? { text } : {}) };
  }),

  handler(renders.render_cancel, async (_input, ctx, r) => {
    const id = r.render!.id;
    const out = renderOut(await ctx.rest<Render>("POST", `/api/renders/${id}/cancel`), ctx.origin);
    return { data: { render: out }, message: out.status === "cancelled" ? `Cancelled render ${id}.` : `Render ${id} had already finished (${out.status}).` };
  }),

  handler(renders.render_download, async (_input, ctx, r) => {
    const row = r.render!;
    const cut = needCut(r);
    if (row.status !== "ready" || !row.storage_key) throw new CapabilityError(row.status === "failed" || row.status === "cancelled" ? "not_found" : "media_not_ready", row.status === "failed" || row.status === "cancelled" ? `Render ${row.id} ${row.status === "failed" ? "failed" : "was cancelled"}: there is nothing to download.` : `Render ${row.id} is not finished yet (${row.status}).`, { hint: row.status === "failed" || row.status === "cancelled" ? "Start a new one with render_create." : "render_get with wait_seconds waits for it.", details: { status: row.status } });
    const name = renderFilename(cut.name);
    const download = await mintTransfer({ m: "GET", o: "render", id: row.id, c: cut.id, sub: ctx.caller.email.toLowerCase(), ak: ctx.caller.auth === "key" ? (ctx.caller.keyId ?? null) : null }, TRANSFER_TTL.download, ctx.origin, name);
    const out = renderOut(toRender(row), ctx.origin);
    return { data: { download, name, size: out.size, watch_url: out.watch_url }, message: `Signed download URL for “${name}” (valid ${Math.round(TRANSFER_TTL.download / 60)} min; Range works).` };
  }),
];
