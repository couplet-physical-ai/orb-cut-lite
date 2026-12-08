/** cut_list, cut_get, cut_create, cut_update, cut_delete */
import { loudnessLabel, sequenceLoudness } from "../../../shared/model/loudness";
import * as cuts from "../../../shared/capabilities/cuts";
import { CapabilityError } from "../../../shared/capabilities/errors";
import { resolveTrack } from "../../../shared/capabilities/resolve";
import { emptyDoc, normalizeDoc, sequenceDuration } from "../../../shared/model/doc";
import { clipEnd, type CutDoc } from "../../../shared/model/types";
import type { Cut, CutSummary } from "../../../shared/protocol/cuts";
import { durLabel } from "../../agent/format";
import { timelineText } from "../../agent/timeline";
import { presenceOf, snapshotCut } from "../../collab";
import { createCut } from "../../routes/cuts";
import { handler, needCut } from "../define";
import { framePosition, liveDoc, mediaContext, refContext } from "../live";
import { clipOut, cutOut, cutSummaryOut, markerOut, presenceOut, chapterOut, sceneOut, tcOf, trackOut } from "../out";
import { keyTag } from "../presence";
import { pageOf } from "../paging";

const FORMATS: Record<string, [number, number]> = { "1920x1080": [1920, 1080], "1080x1920": [1080, 1920], "3840x2160": [3840, 2160], "1080x1080": [1080, 1080] };

export async function cutWithDoc(ctx: { rest: <T>(m: "GET", p: string) => Promise<T>; origin: string }, id: string, doc?: CutDoc | null) {
  const c = await ctx.rest<Cut>("GET", `/api/cuts/${id}`);
  return cutOut(c, ctx.origin, doc ?? (await liveDoc(id).catch(() => null)));
}

/** who can open a new cut, said in every create answer (D4) */
export function accessSentence(access: "edit" | "view" | "none"): string {
  if (access === "edit") return 'Anyone at Exowatt with the link can edit it (general access "edit"); share_set general_access "view" or "none" to change that.';
  if (access === "view") return 'Anyone at Exowatt with the link can view it; only you (and people you share it with as editors) can edit. share_set changes that.';
  return "Only you can open it until you share it (share_set).";
}

export const CUT_HANDLERS = [
  handler(cuts.cut_list, async (input, ctx) => {
    const all = await ctx.rest<CutSummary[]>("GET", `/api/cuts?scope=${input.scope ?? "all"}`);
    const q = input.query?.toLowerCase();
    const list = q ? all.filter((c) => c.name.toLowerCase().includes(q)) : all;
    const page = pageOf(list, input.cursor, input.limit ?? 25);
    const rows = page.items.map((s) => cutSummaryOut(s, ctx.origin));
    const me = ctx.caller.email.toLowerCase();
    const text = rows
      .map((x) => {
        // "yours" when you own it, else your role and whose it is
        const whose = x.owner.email.toLowerCase() === me ? "yours" : `${x.role} · owner ${x.owner.name} <${x.owner.email}>`;
        return `${x.id}  “${x.name}”  ${whose}${x.duration_frames != null && x.fps ? ` · ${durLabel(x.duration_frames, x.fps)}` : ""}${x.live ? ` · ${x.live} ${x.live === 1 ? "person" : "people"} in it` : ""}`;
      })
      .join("\n");
    const total = list.length;
    return {
      data: { cuts: rows, next_cursor: page.next },
      message: total ? `${total} cut${total === 1 ? "" : "s"}${q ? ` matching “${input.query}”` : ""}${page.next ? `; showing ${rows.length}` : ""}.` : `No cuts${q ? ` matching “${input.query}”` : ""}.`,
      ...(text ? { text } : {}),
    };
  }),

  handler(cuts.cut_get, async (input, ctx, r) => {
    const cut = needCut(r);
    const doc = await liveDoc(cut.id);
    const m = await mediaContext(cut.id);
    const ref = refContext(cut.id, ctx.caller.email, m.media);
    const from = input.from !== undefined ? framePosition(doc, input.from, ref, "from") : undefined;
    const to = input.to !== undefined ? framePosition(doc, input.to, ref, "to") : undefined;
    const trackIds = input.tracks?.map((t) => resolveTrack(doc, t, { ...ref, what: "tracks" }).id);
    const presence = presenceOf(cut.id);
    const snap = await snapshotCut(cut.id).catch(() => null);
    const max = input.max_clips ?? 500;
    const summaryOnly = input.detail === "summary";
    const matching = doc.clips.filter((c) => (from === undefined || clipEnd(c) > from) && (to === undefined || c.start < to) && (!trackIds || trackIds.includes(c.track)));
    const sorted = [...matching].sort((a, b) => a.start - b.start || a.track.localeCompare(b.track));
    const clips = summaryOnly ? [] : sorted.slice(0, max).map((c) => clipOut(doc, c, m.media));
    const dur = sequenceDuration(doc);
    const data = {
      cut: await cutWithDoc(ctx, cut.id, doc),
      fps: doc.fps,
      width: doc.width,
      height: doc.height,
      background: doc.background,
      loudness: sequenceLoudness(doc),
      duration_frames: dur,
      duration_tc: tcOf(doc, dur),
      tracks: doc.tracks.map((t, i) => trackOut(doc, t, i)),
      clips,
      clips_truncated: !summaryOnly && sorted.length > max,
      scenes: doc.scenes.map((s) => sceneOut(doc, s)),
      chapters: doc.chapters.map((ch) => chapterOut(doc, ch)),
      markers: doc.markers.map((k) => markerOut(doc, k)),
      people: presenceOut(presence, doc.fps, ctx.caller.email, { keyTag: ctx.caller.keyId ? keyTag(ctx.caller.keyId) : null }),
      version: snap?.n ?? 0,
    };
    const text = summaryOnly ? undefined : timelineText(doc, { name: cut.name, media: m.media, presence, from, to, maxClips: max, ...(trackIds ? { tracks: trackIds } : {}) });
    const n = (k: number, w: string) => `${k} ${w}${k === 1 ? "" : "s"}`;
    const message = `“${cut.name}”: ${doc.width}×${doc.height} at ${doc.fps} fps, ${durLabel(dur, doc.fps)} (${tcOf(doc, dur)}), ${n(doc.clips.length, "clip")} on ${n(doc.tracks.length, "track")}, ${n(doc.scenes.length, "scene")}, ${n(doc.chapters.length, "chapter")}, ${n(doc.markers.length, "marker")}${loudnessLabel(doc) ? `, master loudness ${loudnessLabel(doc)}` : ""}; you are ${cut.role === "owner" ? "the owner" : `an ${cut.role}`.replace("an viewer", "a viewer")}.`;
    return { data, message, ...(text ? { text } : {}) };
  }),

  handler(cuts.cut_create, async (input, ctx) => {
    let doc: unknown = input.doc ?? null;
    if (!doc) {
      let [w, h] = FORMATS[input.format ?? "1920x1080"];
      if (input.width !== undefined || input.height !== undefined) {
        if (input.format) throw new CapabilityError("invalid_input", "Give format, or width and height, not both.", { details: { errors: [{ path: "format", message: "format or width/height" }] } });
        w = input.width ?? w;
        h = input.height ?? h;
      }
      if (w % 2 || h % 2) throw new CapabilityError("invalid_input", `The frame size must be even (${w}×${h}); video encoders need it.`, { details: { errors: [{ path: w % 2 ? "width" : "height", message: "must be even" }] } });
      doc = emptyDoc({ width: w, height: h, fps: input.fps ?? 30, background: input.background ?? "#000000" });
    }
    const row = await createCut(ctx.who, { name: input.name, description: input.description, doc, imported: !!input.doc, general_access: input.general_access });
    const out = await cutWithDoc(ctx, row.id, normalizeDoc(doc as CutDoc));
    return { data: { cut: out }, message: `Created “${out.name}” (${out.width}×${out.height}, ${out.fps} fps): ${out.url}. ${accessSentence(out.general_access)}` };
  }),

  handler(cuts.cut_update, async (input, ctx, r) => {
    const cut = needCut(r);
    if (input.name === undefined && input.description === undefined) throw new CapabilityError("invalid_input", "Give name and/or description to change.", { details: { errors: [{ path: "name", message: "nothing to change" }] } });
    await ctx.rest<Cut>("PATCH", `/api/cuts/${cut.id}`, { ...(input.name !== undefined ? { name: input.name } : {}), ...(input.description !== undefined ? { description: input.description } : {}) });
    const out = await cutWithDoc(ctx, cut.id);
    const said = [input.name !== undefined && input.name !== cut.name ? `renamed “${cut.name}” to “${out.name}”` : null, input.description !== undefined ? "updated the description" : null].filter(Boolean);
    return { data: { cut: out }, message: said.length ? `${said.join(" and ").replace(/^./, (s) => s.toUpperCase())}.` : `“${out.name}” was already like that.` };
  }),

  handler(cuts.cut_delete, async (_input, ctx, r) => {
    const cut = needCut(r);
    await ctx.rest("DELETE", `/api/cuts/${cut.id}`);
    return { data: { id: cut.id, name: cut.name, archived_at: new Date().toISOString() }, message: `Archived “${cut.name}”: it left everyone's list and its live connections closed.` };
  }),
];
