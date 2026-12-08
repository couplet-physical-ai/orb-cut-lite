/**
 * Compact, model-friendly text of a cut: what `get_timeline` (agent) and `cut_get` (MCP) return.
 * Every position is an integer frame at the doc's fps with its timecode, ids are given so the
 * reader can address clips, and only non-default clip properties are listed (short is better
 * for a model). Pure.
 */
import { loudnessLabel } from "../../shared/model/loudness";
import { chapterRange, sequenceDuration, trackClips } from "../../shared/model/doc";
import { CLIP_DEFAULTS, clipEnd, type Clip, type CutDoc, type CutMedia, type TitleGenerator } from "../../shared/model/types";
import { layerSize, presetOf } from "../../shared/model/transform";
import { normalizeAwareness, type AwarenessState } from "../../shared/protocol/awareness";
import { durLabel, pct, tc, truncate } from "./format";

export interface TimelineTextOptions {
  name?: string;
  media?: ReadonlyMap<string, CutMedia>;
  /** awareness states of the people (and agents) in the cut right now */
  presence?: readonly unknown[];
  /** only clips that overlap [from, to) */
  from?: number;
  to?: number;
  /** clip lines at most (the rest is summarized) */
  maxClips?: number;
  /** only these tracks' clips (ids); the others print "(n clips, not shown)" */
  tracks?: readonly string[];
}

const round4 = (v: number) => Math.round(v * 10000) / 10000;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const range = (a: number, b: number, fps: number) => `${a}–${b} (${tc(a, fps)}–${tc(b, fps)}, ${durLabel(b - a, fps)})`;

function clipLine(c: Clip, doc: CutDoc, media?: ReadonlyMap<string, CutMedia>): string {
  const fps = doc.fps;
  const end = clipEnd(c);
  const parts: string[] = [`${c.id}  ${range(c.start, end, fps)}`];
  const g = c.generator as (TitleGenerator & { color?: string }) | null;
  if (c.media) {
    const m = media?.get(c.media);
    parts.push(`media ${c.media}${m ? ` “${m.name}”` : ""} src ${c.in}–${c.out}`);
  } else if (g?.kind === "title") {
    // POLISH 10: a placed title shows where it is ("top left, 100% size"), never its unused align
    const where = c.transform ? placementWords(c, doc, media) : (g.align ?? "center");
    parts.push(`title “${truncate(g.text ?? "", 80)}”${g.subtitle ? ` / “${truncate(g.subtitle, 60)}”` : ""} (${where}${g.style && Object.keys(g.style).length ? `, style ${JSON.stringify(g.style)}` : ""})`);
  } else if (g?.kind === "solid") {
    parts.push(`solid ${g.color}`);
  } else if (g) {
    parts.push(`generator ${String(g.kind)}`);
  }
  if (c.name) parts.push(`name “${c.name}”`);
  const props: string[] = [];
  if (c.speed !== CLIP_DEFAULTS.speed) props.push(`speed ${c.speed}×`);
  if (c.volume !== CLIP_DEFAULTS.volume) props.push(`volume ${pct(c.volume)}`);
  if (c.opacity !== CLIP_DEFAULTS.opacity) props.push(`opacity ${pct(c.opacity)}`);
  if (c.fit !== CLIP_DEFAULTS.fit) props.push(`fit ${c.fit}`);
  // placement (D1): the layer's centre as a fraction of the frame and its scale (absent = full frame);
  // a media/solid layer on a preset says it ("top right, 15% size") before the numbers
  if (c.transform) props.push(`${g?.kind === "title" ? "" : `${placementWords(c, doc, media)}: `}transform x ${round4(c.transform.x)} y ${round4(c.transform.y)} scale ${round4(c.transform.scale)}`);
  if (c.fade_in) props.push(`fade in ${c.fade_in} f`);
  if (c.fade_out) props.push(`fade out ${c.fade_out} f`);
  if (c.transition_in) props.push(`${c.transition_in.kind === "dip_black" ? "dip to black" : "crossfade"} in ${c.transition_in.frames} f`);
  if (c.color) props.push(`color ${c.color}`);
  if (props.length) parts.push(`[${props.join(", ")}]`);
  return parts.join("  ");
}

/** a placed clip's position in words: "top left, 100% size" (a preset), else "placed at x 0.3, y 0.2, 50% size" */
export function placementWords(c: Clip, doc: CutDoc, media?: ReadonlyMap<string, CutMedia>): string {
  const t = c.transform;
  if (!t) return "full frame";
  const m = c.media ? media?.get(c.media) : null;
  const p = presetOf(t, { doc, size: layerSize(doc, c, m) });
  const size = `${pct(t.scale)} size`;
  if (p) return `${p === "center" ? "centred" : p.replace("_", " ")}, ${size}`;
  return `placed at x ${round4(t.x)}, y ${round4(t.y)}, ${size}`;
}

/** where people are: "Alice Ortiz (alice@…, human) at 120 (00:00:04:00), selected c_a" */
export function presenceLines(presence: readonly unknown[], fps: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of presence) {
    const s = normalizeAwareness(raw) as AwarenessState | null;
    if (!s?.user?.email) continue;
    const key = `${s.user.email}:${s.run_id ?? s.agent?.key ?? ""}:${s.frame}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const sel = s.selection?.length ? `, selected ${s.selection.slice(0, 8).join(", ")}${s.selection.length > 8 ? "…" : ""}` : "";
    // a person's agent: "Felipe's agent (via MCP)", never its key's name (user text, not for the model)
    const who = s.agent ? `${s.user.name} (via ${s.agent.via.toUpperCase()})` : s.user.name;
    out.push(`${who} (${s.user.email}, ${s.user.kind}) at ${Math.round(s.frame)} (${tc(s.frame, fps)})${s.playing ? ", playing" : ""}${sel}`);
  }
  return out;
}

export function timelineText(doc: CutDoc, opts: TimelineTextOptions = {}): string {
  const fps = doc.fps;
  const dur = sequenceDuration(doc);
  const L: string[] = [];
  const loud = loudnessLabel(doc);
  L.push(`Cut${opts.name ? ` “${opts.name}”` : ""}: ${doc.width}×${doc.height}, ${fps} fps, duration ${range(0, dur, fps)}, background ${doc.background}${loud ? `, master loudness ${loud}` : ""}.`);
  const counts = [plural(doc.clips.length, "clip"), plural(doc.scenes.length, "scene"), plural(doc.chapters.length, "chapter"), plural(doc.markers.length, "marker")];
  L.push(`${counts.join(", ")}. Times are integer frames at ${fps} fps, labelled M:SS;FF ("0:02;15" = 2 s 15 f; the time grammar reads them back); ranges are [start, end) (end exclusive). Tracks are listed top layer first.`);
  const from = opts.from ?? 0;
  const to = opts.to ?? Number.POSITIVE_INFINITY;
  const filtered = opts.from !== undefined || opts.to !== undefined;
  if (filtered) L.push(`Showing clips that overlap ${from}–${Number.isFinite(to) ? to : "end"} (${tc(from, fps)}–${Number.isFinite(to) ? tc(to, fps) : "end"}).`);
  const only = opts.tracks ? new Set(opts.tracks) : null;
  if (only) L.push(`Showing the clips of ${doc.tracks.filter((t) => only.has(t.id)).map((t) => t.name).join(", ") || "no track"} only.`);
  let budget = opts.maxClips ?? 400;
  L.push("");
  L.push("Tracks:");
  const visual = doc.tracks.filter((t) => t.kind !== "audio").reverse();
  const audio = doc.tracks.filter((t) => t.kind === "audio");
  for (const t of [...visual, ...audio]) {
    const all = trackClips(doc, t.id);
    const flags = [t.kind, t.muted ? "muted" : "", t.hidden ? "hidden" : "", t.locked ? "locked" : ""].filter(Boolean).join(", ");
    if (only && !only.has(t.id)) {
      L.push(`${t.name} (${t.id}, ${flags}): ${all.length ? `${plural(all.length, "clip")} (not shown)` : "empty"}`);
      continue;
    }
    const list = all.filter((c) => clipEnd(c) > from && c.start < to);
    L.push(`${t.name} (${t.id}, ${flags}): ${all.length ? plural(all.length, "clip") : "empty"}`);
    let shown = 0;
    for (const c of list) {
      if (budget <= 0) break;
      L.push(`  ${clipLine(c, doc, opts.media)}`);
      budget--;
      shown++;
    }
    if (shown < list.length) L.push(`  … ${list.length - shown} more clips on ${t.name} (ask with from/to for a range)`);
  }
  if (doc.scenes.length) {
    L.push("");
    L.push("Scenes:");
    for (const s of [...doc.scenes].sort((a, b) => a.start - b.start)) {
      const ch = doc.chapters.find((c) => c.scenes.includes(s.id));
      L.push(`  ${s.id} “${s.name}” ${range(s.start, s.end, fps)}${ch ? ` in chapter “${ch.name}” (${ch.id})` : ""}${s.notes ? ` notes: ${truncate(s.notes, 120)}` : ""}`);
    }
  }
  if (doc.chapters.length) {
    L.push("");
    L.push("Chapters:");
    for (const ch of doc.chapters) {
      const r = chapterRange(doc, ch);
      L.push(`  ${ch.id} “${ch.name}” ${r ? range(r.start, r.end, fps) : "(no scenes)"}: scenes ${ch.scenes.join(", ")}`);
    }
  }
  if (doc.markers.length) {
    L.push("");
    L.push("Markers:");
    for (const m of [...doc.markers].sort((a, b) => a.frame - b.frame)) L.push(`  ${m.id} “${m.name}” at ${m.frame} (${tc(m.frame, fps)})`);
  }
  if (opts.presence) {
    const p = presenceLines(opts.presence, fps);
    L.push("");
    L.push(p.length ? "In the cut now:" : "Nobody else is in the cut right now.");
    for (const x of p) L.push(`  ${x}`);
  }
  return L.join("\n");
}

/** the media bin as text: id, name, kind, length, size, audio, status */
export function mediaText(list: readonly CutMedia[], docFps: number): string {
  if (!list.length) return "No media in this cut yet (people upload it in the bin).";
  const L = [`${list.length} media item${list.length === 1 ? "" : "s"} (lengths in frames at the sequence's ${docFps} fps):`];
  for (const m of list) {
    const parts = [`${m.id}  “${m.name}”  ${m.kind}`];
    if (m.duration_frames != null && m.kind !== "image") {
      const f = Math.floor((m.duration_frames * docFps) / (m.fps || docFps) + 1e-6);
      parts.push(`${f} f (${durLabel(f, docFps)}${m.fps && m.fps !== docFps ? `, source ${m.fps} fps` : ""})`);
    }
    if (m.width && m.height) parts.push(`${m.width}×${m.height}`);
    if (m.kind !== "image") parts.push(m.has_audio ? "audio" : "no audio");
    if (m.status !== "ready") parts.push(`status ${m.status}`);
    L.push(`  ${parts.join("  ")}`);
  }
  return L.join("\n");
}

/** a few words about a doc for summaries: "3 clips, 7 s" */
export function docGist(doc: CutDoc): string {
  const n = doc.clips.length;
  return `${n} clip${n === 1 ? "" : "s"}, ${durLabel(sequenceDuration(doc), doc.fps)}`;
}

