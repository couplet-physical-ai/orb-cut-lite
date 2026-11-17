/**
 * Compact, model-friendly text of a cut: what `get_timeline` (agent) and `cut_get` (MCP) return.
 * Every position is an integer frame at the doc's fps with its timecode, ids are given so the
 * reader can address clips, and only non-default clip properties are listed (short is better
 * for a model). Pure.
 */
import { sequenceDuration, trackClips } from "../../shared/model/doc";
import { CLIP_DEFAULTS, clipEnd, type Clip, type CutDoc, type CutMedia, type TitleGenerator } from "../../shared/model/types";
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
}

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
    parts.push(`title “${truncate(g.text ?? "", 80)}”${g.subtitle ? ` / “${truncate(g.subtitle, 60)}”` : ""} (${g.align ?? "center"}${g.style && Object.keys(g.style).length ? `, style ${JSON.stringify(g.style)}` : ""})`);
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
  if (c.fade_in) props.push(`fade in ${c.fade_in} f`);
  if (c.fade_out) props.push(`fade out ${c.fade_out} f`);
  if (c.transition_in) props.push(`${c.transition_in.kind === "dip_black" ? "dip to black" : "crossfade"} in ${c.transition_in.frames} f`);
  if (c.color) props.push(`color ${c.color}`);
  if (props.length) parts.push(`[${props.join(", ")}]`);
  return parts.join("  ");
}

/** where people are: "Alice Ortiz (alice@…, human) at 120 (00:00:04:00), selected c_a" */
export function presenceLines(presence: readonly unknown[], fps: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of presence) {
    const s = normalizeAwareness(raw) as AwarenessState | null;
    if (!s?.user?.email) continue;
    const key = `${s.user.email}:${s.run_id ?? ""}:${s.frame}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const sel = s.selection?.length ? `, selected ${s.selection.slice(0, 8).join(", ")}${s.selection.length > 8 ? "…" : ""}` : "";
    out.push(`${s.user.name || s.user.email} (${s.user.email}, ${s.user.kind}) at ${Math.round(s.frame)} (${tc(s.frame, fps)})${s.playing ? ", playing" : ""}${sel}`);
  }
  return out;
}

export function timelineText(doc: CutDoc, opts: TimelineTextOptions = {}): string {
  const fps = doc.fps;
  const dur = sequenceDuration(doc);
  const L: string[] = [];
  L.push(`Cut${opts.name ? ` “${opts.name}”` : ""}: ${doc.width}×${doc.height}, ${fps} fps, duration ${range(0, dur, fps)}, background ${doc.background}.`);
  L.push(`Times are integer frames at ${fps} fps; ranges are [start, end) (end exclusive). Tracks are listed top layer first.`);
  const from = opts.from ?? 0;
  const to = opts.to ?? Number.POSITIVE_INFINITY;
  const filtered = opts.from !== undefined || opts.to !== undefined;
  if (filtered) L.push(`Showing clips that overlap ${from}–${Number.isFinite(to) ? to : "end"}.`);
  let budget = opts.maxClips ?? 400;
  L.push("");
  L.push("Tracks:");
  const visual = doc.tracks.filter((t) => t.kind !== "audio").reverse();
  const audio = doc.tracks.filter((t) => t.kind === "audio");
  for (const t of [...visual, ...audio]) {
    const all = trackClips(doc, t.id);
    const flags = [t.kind, t.muted ? "muted" : "", t.hidden ? "hidden" : "", t.locked ? "locked" : ""].filter(Boolean).join(", ");
    const list = all.filter((c) => clipEnd(c) > from && c.start < to);
    L.push(`${t.name} (${t.id}, ${flags}): ${all.length ? `${all.length} clip${all.length === 1 ? "" : "s"}` : "empty"}`);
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
    for (const s of [...doc.scenes].sort((a, b) => a.start - b.start)) L.push(`  ${s.id} “${s.name}” ${range(s.start, s.end, fps)}${s.notes ? ` notes: ${truncate(s.notes, 120)}` : ""}`);
  }
  if (doc.chapters.length) {
    L.push("");
    L.push("Chapters:");
    for (const ch of doc.chapters) L.push(`  ${ch.id} “${ch.name}”: scenes ${ch.scenes.join(", ")}`);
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

