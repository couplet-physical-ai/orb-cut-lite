/** media_list, media_get, media_upload, media_import, media_update, media_delete, media_download, media_frame */
import { randomUUID } from "node:crypto";
import * as media from "../../../shared/capabilities/media";
import { CapabilityError } from "../../../shared/capabilities/errors";
import { parseTime } from "../../../shared/capabilities/time";
import { MAX_UPLOAD_BYTES, mediaKindOf, type CreateMediaResponse, type Media } from "../../../shared/protocol/media";
import { commitOps } from "../../agent/edit";
import { capitalize, durLabel } from "../../agent/format";
import { query } from "../../db";
import { levelsLabel } from "../../../shared/model/loudness";
import { importInline, startUrlImport, waitImport } from "../../media/import";
import { backfillLevels } from "../../media/levels";
import { expirePlaceholders, isStreaming, pendingUpload, PLACEHOLDER_GRACE_SECONDS, setPlaceholderExpiry } from "../../media/upload";
import { publishJob } from "../../media/jobs";
import { getMediaRow, toMedia, type MediaRow } from "../../media/rows";
import { services } from "../../services";
import { storage } from "../../storage";
import { mintTransfer, TRANSFER_TTL } from "../../transfer";
import { recordBatch } from "../batches";
import type { ServerContext } from "../context";
import { handler, needCut, type Resolved } from "../define";
import { liveDoc, mediaContext } from "../live";
import { changesOut, mediaOut, tcOf, usedBy } from "../out";
import { pageOf } from "../paging";
import { imageSize } from "../../render/storyboard";
import { originOf, viaSuffix } from "./timeline";

const SETTLED = new Set(["ready", "failed"]);

function needMedia(r: Resolved): MediaRow {
  if (!r.media) throw new Error("capability: no resolved media");
  return r.media;
}

async function mediaFor(m: MediaRow | Media) {
  const doc = await liveDoc(m.cut_id).catch(() => null);
  const row = "content_url" in m ? m : toMedia(m);
  return mediaOut(row, doc?.fps ?? null, usedBy(doc, m.id));
}

/** poll a media row (1 s) until ready/failed or `seconds` pass */
export async function waitMedia(id: string, seconds: number, signal?: AbortSignal): Promise<MediaRow | null> {
  const until = Date.now() + seconds * 1000;
  let row = await getMediaRow(id);
  while (row && !SETTLED.has(row.status) && Date.now() < until && !signal?.aborted) {
    await new Promise((res) => setTimeout(res, Math.min(1000, Math.max(50, until - Date.now()))));
    row = await getMediaRow(id);
  }
  return row;
}

/** ready media with sound whose loudness is not measured yet: measure them in the background */
function kickLevels(rows: readonly { status: string; has_audio?: boolean | null; kind?: string; audio_levels?: unknown }[]): void {
  if (rows.some((m) => m.status === "ready" && m.has_audio && m.kind !== "image" && (m.audio_levels ?? null) === null)) void backfillLevels();
}

function levelsNote(m: { has_audio?: boolean | null; kind?: string; status: string; audio_levels?: Parameters<typeof levelsLabel>[0] }): string {
  if (!m.has_audio || m.kind === "image" || m.status !== "ready") return "";
  const l = levelsLabel(m.audio_levels);
  return l ? ` Sound: ${l}.` : " Its loudness is being measured.";
}

function statusLine(m: { name: string; status: string; error: string | null }): string {
  if (m.status === "ready") return `“${m.name}” is ready.`;
  if (m.status === "failed") return `“${m.name}” failed: ${m.error ?? "unknown error"}.`;
  return `“${m.name}” is ${m.status}.`;
}

const filenameOf = (name: string, part: "original" | "proxy" | "poster") => (part === "original" ? name : part === "proxy" ? `${name.replace(/\.[^.]+$/, "")}.proxy.mp4` : `${name.replace(/\.[^.]+$/, "")}.poster.jpg`);

async function readAll(key: string): Promise<Buffer | null> {
  const s = await storage().getStream(key);
  if (!s) return null;
  const chunks: Buffer[] = [];
  for await (const c of s) chunks.push(Buffer.from(c as Uint8Array));
  return Buffer.concat(chunks);
}

/** media_upload's files: `files`, or the one name/size/mime (exactly one form); bad types / sizes refused before any is declared */
function uploadFiles(input: { name?: string; size?: number; mime?: string; files?: { name: string; size: number; mime?: string }[] }): { name: string; size: number; mime?: string }[] {
  const single = input.name !== undefined || input.size !== undefined || input.mime !== undefined;
  if (input.files && single) throw new CapabilityError("invalid_input", "Give files, or name + size (+ mime), not both.", { details: { errors: [{ path: "files", message: "files or name/size, not both" }] } });
  if (!input.files) {
    const missing = [...(input.name === undefined ? ["name"] : []), ...(input.size === undefined ? ["size"] : [])];
    if (missing.length) throw new CapabilityError("invalid_input", `media_upload needs ${missing.join(" and ")} (or files: [{name, size, mime?}]).`, { details: { errors: missing.map((p) => ({ path: p, message: "required" })) } });
  }
  const files = input.files ?? [{ name: input.name!, size: input.size!, ...(input.mime ? { mime: input.mime } : {}) }];
  const errors: { path: string; message: string }[] = [];
  files.forEach((f, i) => {
    const at = input.files ? `files[${i}]` : "name";
    if (!mediaKindOf(f.mime ?? "", f.name)) errors.push({ path: at, message: `“${f.name}” is not a video, audio or image file` });
    else if (f.size > MAX_UPLOAD_BYTES) errors.push({ path: input.files ? `files[${i}].size` : "size", message: `“${f.name}” is larger than ${MAX_UPLOAD_BYTES / 1024 ** 3} GiB` });
  });
  if (errors.length) {
    const code = errors.every((e) => e.path.endsWith("size")) ? "too_large" : "unsupported_media_type";
    throw new CapabilityError(code, errors.length === 1 ? `${errors[0].message}.` : `${errors.length} files can't be uploaded: ${errors.map((e) => e.message).join("; ")}. Nothing was declared.`, { details: { errors } });
  }
  return files;
}

function transferClaims(ctx: ServerContext) {
  return { sub: ctx.caller.email.toLowerCase(), ak: ctx.caller.auth === "key" ? (ctx.caller.keyId ?? null) : null };
}

export const MEDIA_HANDLERS = [
  handler(media.media_list, async (input, _ctx, r) => {
    const cut = needCut(r);
    await expirePlaceholders(cut.id);
    const m = await mediaContext(cut.id);
    if (!m.mediaKnown) throw new CapabilityError("unavailable", "The media service is not available right now.", { retry_after: 30 });
    const doc = await liveDoc(cut.id);
    const q = input.query?.toLowerCase();
    kickLevels(m.list as Media[]);
    let rows = (m.list as Media[]).map((x) => mediaOut(x, doc.fps, usedBy(doc, x.id)));
    rows = rows.filter((x) => (!input.kind || x.kind === input.kind) && (!input.status || x.status === input.status) && (!q || x.name.toLowerCase().includes(q)) && (!input.unused || x.used_by.length === 0));
    const page = pageOf(rows, input.cursor, input.limit ?? 100);
    const text = page.items
      .map((x) => `${x.id}  “${x.name}”  ${x.kind}${x.cut_frames != null ? `  ${durLabel(x.cut_frames, doc.fps)}` : ""}${x.width ? `  ${x.width}×${x.height}` : ""}${x.audio_levels ? `  ${levelsLabel(x.audio_levels)}` : ""}  ${x.status}${x.used_by.length ? `  used by ${x.used_by.length} clip${x.used_by.length === 1 ? "" : "s"}` : ""}`)
      .join("\n");
    return { data: { media: page.items, next_cursor: page.next }, message: rows.length ? `${rows.length} media item${rows.length === 1 ? "" : "s"} in “${cut.name}”${page.next ? ` (showing ${page.items.length}; more: cursor ${page.next})` : ""}.` : `No media${q || input.kind || input.status || input.unused ? " matching that" : ""} in “${cut.name}”.`, ...(text ? { text } : {}) };
  }),

  handler(media.media_get, async (input, ctx, r) => {
    let row = needMedia(r);
    if (input.wait_seconds) row = (await waitMedia(row.id, input.wait_seconds, ctx.signal)) ?? row;
    const out = await mediaFor(row);
    kickLevels([out]);
    const images = [];
    if (input.poster && row.poster_key) {
      const buf = await readAll(row.poster_key);
      if (buf) images.push({ mimeType: "image/jpeg" as const, data: buf.toString("base64") });
    }
    const done = SETTLED.has(row.status);
    return { data: { media: out, done }, message: `${statusLine(row)}${levelsNote(out)}${input.poster && !images.length ? " (no poster yet)" : ""}`, ...(images.length ? { images } : {}) };
  }),

  handler(media.media_upload, async (input, ctx, r) => {
    const cut = needCut(r);
    const files = uploadFiles(input);
    // expired placeholders of this cut go first (they never make a name ambiguous)
    await expirePlaceholders(cut.id);
    const uploads: { media: Awaited<ReturnType<typeof mediaFor>>; upload: Awaited<ReturnType<typeof mintTransfer>>; reused: boolean }[] = [];
    const lines: string[] = [];
    for (const f of files) {
      // the same name + size declared by the same person, bytes not sent yet: that one, with a fresh URL
      const pending = await pendingUpload(cut.id, ctx.caller.email, f.name, f.size);
      const busy = pending ? isStreaming(pending.id) : false;
      const m: MediaRow | Media = pending ?? (await ctx.rest<CreateMediaResponse>("POST", `/api/cuts/${cut.id}/media`, { name: f.name, size: f.size, ...(f.mime ? { mime: f.mime } : {}) })).media;
      await setPlaceholderExpiry(m.id, TRANSFER_TTL.upload);
      const upload = await mintTransfer({ m: "PUT", o: "media", id: m.id, part: "original", c: cut.id, ...transferClaims(ctx), n: f.size, ct: m.mime }, TRANSFER_TTL.upload, ctx.origin, m.name);
      uploads.push({ media: await mediaFor(m), upload, reused: !!pending });
      const head = pending ? `“${m.name}” (${m.id}) was already declared by you and is still waiting for its bytes: here is a fresh URL for it (no second copy)${busy ? "; its bytes are arriving right now, so a second PUT is refused until that one ends" : ""}` : `Declared “${m.name}” (${m.id}, ${f.size} bytes)`;
      lines.push(`${head}. PUT its bytes within ${Math.round(TRANSFER_TTL.upload / 60)} min (content-type ${m.mime}).`);
    }
    const tail = ` Then media_get with wait_seconds. Placeholders that never get their bytes are removed ${Math.round((TRANSFER_TTL.upload + PLACEHOLDER_GRACE_SECONDS) / 3600)} h after the last declare.`;
    const message = files.length === 1 ? `${lines[0]}${tail}` : `${files.length} uploads declared in “${cut.name}” (${uploads.filter((u) => u.reused).length} reused):\n${lines.map((l, i) => `${i + 1}. ${l}`).join("\n")}\n${tail.trim()}`;
    return { data: { media: uploads[0].media, upload: uploads[0].upload, reused: uploads[0].reused, uploads }, message };
  }),

  handler(media.media_import, async (input, ctx, r) => {
    const cut = needCut(r);
    if (!input.url === !input.data) throw new CapabilityError("invalid_input", "Give exactly one of url or data.", { details: { errors: [{ path: input.url ? "data" : "url", message: "exactly one of url, data" }] } });
    let row: MediaRow | Media;
    let deduped = false;
    const until = Date.now() + (input.wait_seconds ?? 0) * 1000;
    if (input.url) {
      row = await startUrlImport(cut.id, { email: ctx.caller.email, name: ctx.caller.name }, { url: input.url, ...(input.name ? { name: input.name } : {}), ...(input.mime ? { mime: input.mime } : {}) });
      if (input.wait_seconds) {
        // the fetch first (its outcome says dedupe or why it failed), then processing below
        const res = await waitImport(row.id, until - Date.now());
        if (res?.error) throw new CapabilityError(res.error.code, res.error.message, { ...(res.error.hint ? { hint: res.error.hint } : {}), ...(res.error.details ? { details: res.error.details } : {}), ...(res.error.retry_after !== undefined ? { retry_after: res.error.retry_after } : {}) });
        if (res?.media) {
          row = res.media;
          deduped = res.deduped;
        }
      }
    } else {
      if (!input.name) throw new CapabilityError("invalid_input", "name is required with data (the file name with its extension).", { details: { errors: [{ path: "name", message: "required with data" }] } });
      const got = await importInline(cut.id, { email: ctx.caller.email, name: ctx.caller.name }, { name: input.name, data: input.data!, ...(input.mime ? { mime: input.mime } : {}) });
      row = got.media;
      deduped = got.deduped;
    }
    let final: MediaRow | null = await getMediaRow(row.id);
    if (input.wait_seconds && final) final = (await waitMedia(final.id, Math.max(0, (until - Date.now()) / 1000), ctx.signal)) ?? final;
    const out = final ? await mediaFor(final) : await mediaFor(row);
    const done = SETTLED.has(out.status);
    return { data: { media: out, deduped, done }, message: `${deduped ? `Already in the cut: “${out.name}”` : input.url ? `Importing “${out.name}” from the URL` : `Added “${out.name}”`}; ${statusLine(out).replace(/\.$/, "")}${done ? "." : " (media_get with wait_seconds waits for it)."}` };
  }),

  handler(media.media_update, async (input, _ctx, r) => {
    const row = needMedia(r);
    const name = input.name.trim();
    if (name !== row.name) {
      await query(`update media set name = $2, updated_at = now() where id = $1`, [row.id, name]);
      // open bins refetch when the (id, state) of a media job changes: a fresh, finished job does it
      await publishJob(row.cut_id, { id: `rename:${randomUUID()}`, kind: "media", label: `Renamed · ${name}`, done: 0, total: 0, state: "done" }, true);
    }
    const after = (await getMediaRow(row.id)) ?? row;
    return { data: { media: await mediaFor(after) }, message: name === row.name ? `“${name}” already has that name.` : `Renamed “${row.name}” to “${name}”.` };
  }),

  handler(media.media_delete, async (input, ctx, r) => {
    const row = needMedia(r);
    const cut = needCut(r);
    const doc = await liveDoc(cut.id);
    const clips = usedBy(doc, row.id);
    if (clips.length && !input.force) throw new CapabilityError("in_use", `“${row.name}” is used by ${clips.length} clip${clips.length === 1 ? "" : "s"} on the timeline.`, { details: { clips } });
    if (input.dry_run) return { data: { deleted: false, id: row.id, name: row.name, clips_removed: clips, batch_id: null }, message: `Dry run: would delete “${row.name}”${clips.length ? ` and ${clips.length} clip${clips.length === 1 ? "" : "s"} that use it` : ""}.` };
    let batchId: string | null = null;
    let changes: ReturnType<typeof changesOut>["changes"] = [];
    if (clips.length) {
      const m = await mediaContext(cut.id);
      const res = await commitOps(cut.id, [{ op: "delete", clips }], originOf(ctx), { media: m.media, mediaKnown: m.mediaKnown }, { summarySuffix: viaSuffix(ctx) });
      if (!res.ok) throw new CapabilityError("invalid_edit", `Could not remove the clips that use “${row.name}”: ${res.errors[0]?.message ?? "refused"}`, { details: { errors: res.errors } });
      if (res.changed) batchId = await recordBatch({ cutId: cut.id, by: ctx.caller, via: ctx.via, capability: "media_delete", summary: res.summary + viaSuffix(ctx), ops: res.ops, logId: res.log?.id ?? null });
      changes = changesOut(doc, await liveDoc(cut.id), m.media).changes;
    }
    await ctx.rest("DELETE", `/api/media/${row.id}?force=1`);
    return { data: { deleted: true, id: row.id, name: row.name, clips_removed: clips, batch_id: batchId, changes }, message: `Deleted “${row.name}”${clips.length ? ` and the ${clips.length} clip${clips.length === 1 ? "" : "s"} that used it (cut_undo ${batchId} brings the clips back)` : ""}.` };
  }),

  handler(media.media_download, async (input, ctx, r) => {
    const row = needMedia(r);
    const cut = needCut(r);
    const part = input.part ?? "original";
    if (part === "original" && (row.status === "uploading" || !row.original_key)) throw new CapabilityError("media_not_ready", `“${row.name}” is not uploaded yet.`, { details: { status: row.status } });
    if (part === "proxy" && (row.proxy_status !== "ready" || !row.proxy_key)) throw new CapabilityError(row.kind === "video" ? "media_not_ready" : "not_found", row.kind === "video" ? `“${row.name}” has no edit proxy yet (${row.proxy_status}).` : `“${row.name}” is ${row.kind}: only videos have proxies.`, { details: { proxy_status: row.proxy_status } });
    if (part === "poster" && !row.poster_key) throw new CapabilityError("media_not_ready", `“${row.name}” has no poster yet.`, { details: { status: row.status } });
    const name = filenameOf(row.name, part);
    const download = await mintTransfer({ m: "GET", o: "media", id: row.id, part, c: cut.id, ...transferClaims(ctx) }, TRANSFER_TTL.download, ctx.origin, name);
    const mime = part === "original" ? row.mime : part === "proxy" ? "video/mp4" : "image/jpeg";
    return { data: { download, name, size: part === "original" ? Number(row.size) : null, mime }, message: `Signed download URL for “${name}” (valid ${Math.round(TRANSFER_TTL.download / 60)} min; Range works).` };
  }),

  handler(media.media_frame, async (input, ctx, r) => {
    const row = needMedia(r);
    const cut = needCut(r);
    if (row.kind === "audio") throw new CapabilityError("unsupported_media_type", `“${row.name}” is audio: it has no picture.`, { hint: "Use video or image media (media_list kind video)." });
    if (row.status !== "ready") throw new CapabilityError("media_not_ready", `“${row.name}” is ${row.status}.`, { hint: "media_get with wait_seconds waits for it.", details: { status: row.status } });
    const doc = await liveDoc(cut.id);
    const width = input.width ?? 480;
    const frames = [];
    const images = [];
    for (let i = 0; i < input.at.length; i++) {
      const f = parseTime(input.at[i], doc.fps, { what: `at[${i}]` });
      const jpeg = await services.mediaFrameJpeg(row.id, f / doc.fps, { width });
      const size = imageSize(jpeg) ?? { width, height: row.width && row.height ? Math.round((width * row.height) / row.width) : width };
      frames.push({ frame: f, tc: tcOf(doc, f), width: size.width, height: size.height, mime: "image/jpeg" as const, bytes: jpeg.length });
      images.push({ mimeType: "image/jpeg" as const, data: jpeg.toString("base64") });
    }
    void ctx;
    return { data: { frames }, message: `${capitalize(`${frames.length} frame${frames.length === 1 ? "" : "s"}`)} of “${row.name}” at ${frames.map((f) => f.tc).join(", ")}.`, images };
  }),
];
