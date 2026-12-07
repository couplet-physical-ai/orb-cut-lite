/** cut_frame, cut_storyboard, cut_presence */
import * as look from "../../../shared/capabilities/look";
import { CapabilityError } from "../../../shared/capabilities/errors";
import { resolveTrack } from "../../../shared/capabilities/resolve";
import { STORYBOARD_LIMITS } from "../../../shared/capabilities/look";
import { presenceOf } from "../../collab";
import { imageSize, pickStoryboardFrames, renderStoryboard } from "../../render/storyboard";
import { services } from "../../services";
import { handler, needCut } from "../define";
import { framePosition, liveDoc, mediaContext, refContext } from "../live";
import { presenceOut, tcOf } from "../out";
import { keyTag } from "../presence";

export const LOOK_HANDLERS = [
  handler(look.cut_frame, async (input, ctx, r) => {
    const cut = needCut(r);
    const doc = await liveDoc(cut.id);
    const f = framePosition(doc, input.at, refContext(cut.id, ctx.caller.email), "at");
    const jpeg = await services.renderFrameJpeg(cut.id, f, { width: input.width ?? 640, doc: doc as unknown as Record<string, unknown> });
    const size = imageSize(jpeg) ?? { width: input.width ?? 640, height: Math.round(((input.width ?? 640) * doc.height) / doc.width) };
    const data = { frame: f, tc: tcOf(doc, f), width: size.width, height: size.height, mime: "image/jpeg" as const, bytes: jpeg.length };
    return { data, message: `Frame ${f} (${tcOf(doc, f)}) of “${cut.name}”, ${size.width}×${size.height}.`, images: [{ mimeType: "image/jpeg", data: jpeg.toString("base64") }] };
  }),

  handler(look.cut_storyboard, async (input, ctx, r) => {
    const cut = needCut(r);
    const doc = await liveDoc(cut.id);
    const m = await mediaContext(cut.id);
    const ref = refContext(cut.id, ctx.caller.email, m.media);
    const modes = [input.count !== undefined, input.at !== undefined, input.per !== undefined].filter(Boolean).length;
    if (modes > 1) throw new CapabilityError("invalid_input", "Pick the frames with ONE of count, at or per.", { details: { errors: [{ path: input.at ? "at" : "per", message: "use one of count, at, per" }] } });
    if ((input.track || input.pick) && !input.per) throw new CapabilityError("invalid_input", "track and pick go with per.", { details: { errors: [{ path: input.track ? "track" : "pick", message: "only with per" }] } });
    const from = input.from !== undefined ? framePosition(doc, input.from, ref, "from") : undefined;
    const to = input.to !== undefined ? framePosition(doc, input.to, ref, "to") : undefined;
    const at = input.at?.map((a, i) => framePosition(doc, a, ref, `at[${i}]`));
    const trackId = input.track ? resolveTrack(doc, input.track, { ...ref, what: "track" }).id : null;
    const cells = pickStoryboardFrames(doc, { count: input.count ?? (at || input.per ? undefined : STORYBOARD_LIMITS.defaultCount), at, per: input.per, trackId, pick: input.pick, from, to, media: m.media });
    const board = await renderStoryboard(cut.id, doc, cells, { cellWidth: input.cell_width, columns: input.columns, labels: input.labels, format: input.format, signal: ctx.signal });
    const failed = board.cells.filter((c) => c.error).length;
    const data = {
      width: board.width,
      height: board.height,
      columns: board.columns,
      rows: board.rows,
      mime: board.mime,
      bytes: board.bytes,
      cells: board.cells.map((c) => ({ index: c.index, frame: c.frame, tc: c.tc, label: c.label, clips: c.clips, layers: c.layers ?? [], scene: c.scene, error: c.error })),
    };
    // each cell: its label, then every layer drawn there (top first) so titles and overlays are named too
    const layerText = (c: (typeof board.cells)[number]) => {
      const ls = c.layers ?? [];
      if (ls.length < 2) return "";
      return ` [${ls.map((l) => `${l.track_name} ${l.name ? `“${l.name}”` : l.kind} (${l.clip})${l.transition ? ` ${l.transition.role}` : ""}`).join("; ")}]`;
    };
    const text = board.cells.map((c) => `${c.index + 1}. ${c.label}${layerText(c)}${c.error ? ` (placeholder: ${c.error})` : ""}`).join("\n");
    return {
      data,
      message: `Storyboard of “${cut.name}”: ${board.cells.length} frame${board.cells.length === 1 ? "" : "s"} in ${board.columns}×${board.rows} (${board.width}×${board.height})${failed ? `; ${failed} placeholder${failed === 1 ? "" : "s"}` : ""}.`,
      text,
      images: [{ mimeType: board.mime, data: board.image.toString("base64") }],
    };
  }),

  handler(look.cut_presence, async (_input, ctx, r) => {
    const cut = needCut(r);
    const doc = await liveDoc(cut.id);
    const people = presenceOut(presenceOf(cut.id), doc.fps, ctx.caller.email, { keyTag: ctx.caller.keyId ? keyTag(ctx.caller.keyId) : null });
    const sel = (ids: string[]) => {
      const names = ids.map((id) => doc.clips.find((c) => c.id === id)?.name ?? id);
      return names.length ? ` with ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} selected` : "";
    };
    const tagOf = (p: (typeof people)[number]) => (p.me ? " (you)" : p.this_key ? " (agent; you, by this key)" : p.kind === "agent" ? " (agent)" : "");
    const text = people.map((p) => `${p.name}${tagOf(p)} at ${p.tc}${p.playing ? ", playing" : ""}${p.doing ? `, ${p.doing}` : ""}${sel(p.selection)}`).join("\n");
    return { data: { people }, message: people.length ? `${people.length} in “${cut.name}” now: ${people.map((p) => `${p.name}${p.me ? " (you)" : p.this_key ? " (you, by this key)" : ""} at ${p.tc}`).join("; ")}.` : `Nobody has “${cut.name}” open right now.`, ...(text ? { text } : {}) };
  }),
];
