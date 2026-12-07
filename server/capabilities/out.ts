/**
 * Server objects -> the registry's output shapes (shared/capabilities/outputs.ts). Every time is
 * frames AND a label (`atLabel`: "0:02;15") that the time grammar reads back exactly.
 */
import { normalizeAwareness, participantLabel } from "../../shared/protocol/awareness";
import type { AgentRun } from "../../shared/protocol/agent";
import type { ChatMessage, LogEntry } from "../../shared/protocol/collab";
import type { Person } from "../../shared/protocol/common";
import type { CutSummary, Cut, Member, Version } from "../../shared/protocol/cuts";
import type { Media } from "../../shared/protocol/media";
import type { Render } from "../../shared/protocol/renders";
import { sequenceDuration } from "../../shared/model/doc";
import { describeOps } from "../../shared/model/describe";
import { changeReport, changeSummary, type Change } from "../../shared/model/changes";
import { diffDocs } from "../../shared/model/ops";
import { drawTransform } from "../../shared/model/resolve";
import { transitionMade } from "../../shared/model/edits";
import { stableJson } from "../../shared/ydoc";
import { clipEnd, type Chapter, type Clip, type CutDoc, type Marker, type Scene, type Track, type TransitionMade } from "../../shared/model/types";
import { atLabel } from "../agent/format";
import { livePeopleCount } from "../collab";

export const personOut = (p: Person) => ({ email: p.email, name: p.name, picture: p.picture ?? null });

export function cutUrl(origin: string, id: string): string {
  return `${origin}/c/${id}`;
}

export function cutSummaryOut(s: CutSummary, origin: string) {
  return {
    id: s.id,
    name: s.name,
    description: s.description ?? "",
    role: s.role,
    owner: personOut(s.owner),
    general_access: s.general_access,
    updated_at: s.updated_at,
    duration_frames: s.duration_frames ?? null,
    fps: s.fps ?? null,
    url: cutUrl(origin, s.id),
    live: typeof s.live === "number" ? s.live : livePeopleCount(s.id),
  };
}

export function cutOut(c: Cut, origin: string, doc?: CutDoc | null) {
  return {
    ...cutSummaryOut(c, origin),
    created_at: c.created_at,
    can_edit: c.can_edit,
    width: doc?.width ?? null,
    height: doc?.height ?? null,
    member_count: c.members?.length ?? c.member_count ?? 1,
    ...(doc ? { duration_frames: sequenceDuration(doc), fps: doc.fps } : {}),
  };
}

/** cut_get track order: index 1 = the bottom of the picture stack (doc.tracks order) */
export function trackOut(doc: CutDoc, t: Track, i: number) {
  return { id: t.id, name: t.name, kind: t.kind, index: i + 1, muted: !!t.muted, hidden: !!t.hidden, locked: !!t.locked, clips: doc.clips.filter((c) => c.track === t.id).length };
}

type Gen = { kind?: string; text?: string; subtitle?: string; align?: string; style?: Record<string, unknown>; color?: string } | null;

export function clipOut(doc: CutDoc, c: Clip, media: ReadonlyMap<string, { name: string }>) {
  const g = c.generator as Gen;
  const fps = doc.fps;
  const end = clipEnd(c);
  const kind: "media" | "title" | "solid" | "generator" = c.media ? "media" : g?.kind === "title" ? "title" : g?.kind === "solid" ? "solid" : "generator";
  return {
    id: c.id,
    track: c.track,
    track_name: doc.tracks.find((t) => t.id === c.track)?.name ?? c.track,
    kind,
    start: c.start,
    end,
    duration: end - c.start,
    start_tc: atLabel(c.start, fps),
    end_tc: atLabel(end, fps),
    media: c.media ?? null,
    media_name: c.media ? (media.get(c.media)?.name ?? null) : null,
    in: c.in,
    out: c.out,
    speed: c.speed ?? 1,
    volume: c.volume ?? 1,
    opacity: c.opacity ?? 1,
    fit: c.fit ?? "contain",
    fade_in: c.fade_in ?? 0,
    fade_out: c.fade_out ?? 0,
    transition_in: c.transition_in ? { kind: c.transition_in.kind, frames: c.transition_in.frames, ...(transitionMade(c.transition_in) ? { made: { ...transitionMade(c.transition_in)! } as Record<string, unknown> & TransitionMade } : {}) } : null,
    name: c.name ?? null,
    color: c.color ?? null,
    title: g?.kind === "title" ? { text: g.text ?? "", ...(g.subtitle ? { subtitle: g.subtitle } : {}), ...(g.align ? { align: g.align } : {}), ...(g.style ? { style: g.style } : {}) } : null,
    solid: g?.kind === "solid" ? (g.color ?? null) : null,
    transform: drawTransform(c), // R1 (D1): {x, y, scale} with defaults filled, or null (full frame)
  };
}

export function sceneOut(doc: CutDoc, s: Scene) {
  const ch = doc.chapters.find((x) => x.scenes.includes(s.id));
  return { id: s.id, name: s.name, start: s.start, end: s.end, start_tc: atLabel(s.start, doc.fps), color: s.color ?? "", notes: s.notes ?? "", chapter: ch?.id ?? null };
}

export function chapterOut(doc: CutDoc, ch: Chapter) {
  const scenes = doc.scenes.filter((s) => ch.scenes.includes(s.id));
  return {
    id: ch.id,
    name: ch.name,
    color: ch.color ?? "",
    notes: ch.notes ?? "",
    scenes: ch.scenes,
    start: scenes.length ? Math.min(...scenes.map((s) => s.start)) : null,
    end: scenes.length ? Math.max(...scenes.map((s) => s.end)) : null,
  };
}

export function markerOut(doc: CutDoc, m: Marker) {
  return { id: m.id, name: m.name, frame: m.frame, tc: atLabel(m.frame, doc.fps), color: m.color ?? null };
}

/** awareness states -> people (humans and agents), the caller's own browser marked `me`, the calling key's own agent `this_key` (`opts.keyTag`, presence.ts `keyTag`) */
export function presenceOut(states: readonly unknown[], fps: number, email: string, opts: { keyTag?: string | null } = {}) {
  const out: { email: string; name: string; kind: "human" | "agent"; me: boolean; frame: number; tc: string; selection: string[]; playing: boolean; run_id: string | null; via: "mcp" | "cli" | null; client: string | null; doing: string | null; this_key: boolean; at: number }[] = [];
  for (const raw of states) {
    const s = normalizeAwareness(raw);
    if (!s?.user?.email) continue;
    const frame = Math.max(0, Math.round(s.frame ?? 0));
    const ext = s.user.kind === "agent" ? (s.agent ?? null) : null;
    out.push({
      email: s.user.email,
      name: participantLabel(s),
      kind: s.user.kind === "agent" ? "agent" : "human",
      me: s.user.kind !== "agent" && s.user.email.toLowerCase() === email.toLowerCase(),
      frame,
      tc: atLabel(frame, fps),
      selection: [...(s.selection ?? [])],
      playing: !!s.playing,
      run_id: s.run_id ?? null,
      via: ext?.via ?? null,
      client: ext?.client ?? null,
      doing: ext ? (s.tool ?? null) : null,
      this_key: !!ext && !!opts.keyTag && ext.key === opts.keyTag,
      at: s.at ?? 0,
    });
  }
  return out.sort((a, b) => b.at - a.at).map(({ at: _at, ...p }) => p);
}

/** the caller's own live editor state (newest first): playhead and selection, or nulls */
export function callerPresence(states: readonly unknown[], email: string): { playhead: number | null; selection: string[] | null } {
  let best: { frame: number; selection: string[]; at: number } | null = null;
  for (const raw of states) {
    const s = normalizeAwareness(raw);
    if (!s?.user || s.user.kind === "agent" || s.user.email.toLowerCase() !== email.toLowerCase()) continue;
    const at = s.at ?? 0;
    if (!best || at > best.at) best = { frame: Math.max(0, Math.round(s.frame ?? 0)), selection: [...(s.selection ?? [])], at };
  }
  return best ? { playhead: best.frame, selection: best.selection } : { playhead: null, selection: null };
}

export function mediaOut(m: Media, cutFps: number | null, usedBy: string[]) {
  const fps = m.fps ?? null;
  const cutFrames = m.duration_frames != null && m.kind !== "image" && cutFps ? Math.floor((m.duration_frames * cutFps) / (fps || cutFps) + 1e-6) : null;
  return {
    id: m.id,
    cut_id: m.cut_id ?? "",
    name: m.name,
    kind: m.kind,
    mime: m.mime ?? "",
    size: Number(m.size ?? 0),
    status: m.status,
    error: m.error ?? null,
    proxy_status: m.proxy_status ?? "none",
    duration_frames: m.duration_frames ?? null,
    duration_seconds: m.duration_seconds ?? null,
    cut_frames: cutFrames,
    fps,
    width: m.width ?? null,
    height: m.height ?? null,
    has_audio: m.has_audio ?? null,
    audio_levels: m.has_audio ? (m.audio_levels ?? null) : null,
    used_by: usedBy,
    created_by: m.created_by ?? "",
    created_at: m.created_at ?? "",
  };
}

export function usedBy(doc: CutDoc | null, mediaId: string): string[] {
  return doc ? doc.clips.filter((c) => c.media === mediaId).map((c) => c.id) : [];
}

const FINISHED_RENDER = new Set(["ready", "failed", "cancelled"]);

export function renderOut(r: Render, origin: string) {
  const p = r.progress as { step?: number; steps?: number; label?: string; done?: number; total?: number; unit?: string } | null;
  return {
    id: r.id,
    cut_id: r.cut_id,
    preset: r.preset,
    status: r.status,
    done: FINISHED_RENDER.has(r.status),
    progress: p
      ? {
          step: p.step ?? 0,
          steps: p.steps ?? 0,
          label: p.label ?? "",
          done: p.done ?? 0,
          total: p.total ?? 0,
          unit: p.unit ?? "",
          percent: p.total ? Math.round((1000 * (p.done ?? 0)) / p.total) / 10 : null,
        }
      : null,
    chapter: r.chapter ?? null,
    start: r.start ?? null,
    end: r.end ?? null,
    error: r.error ?? null,
    size: r.size ?? null,
    duration_frames: r.duration_frames ?? null,
    audio_levels: r.audio_levels ?? null,
    reused_frames: r.reused_frames ?? null,
    watch_url: `${origin}${r.watch_url}`,
    by: personOut(r.by),
    created_at: r.created_at,
    finished_at: r.finished_at ?? null,
  };
}

const FINISHED_RUN = new Set(["done", "failed", "cancelled"]);

export function runOut(r: AgentRun) {
  return {
    id: r.id,
    cut_id: r.cut_id,
    by: personOut(r.by),
    prompt: r.prompt,
    model: r.model,
    status: r.status,
    done: FINISHED_RUN.has(r.status),
    summary: r.summary ?? null,
    error: r.error ?? null,
    edits: r.edits ?? 0,
    can_edit: !!r.can_edit,
    can_revert: !!r.can_revert,
    via: (r.via ?? "app") as "app" | "mcp" | "cli",
    steps: r.steps ?? 0,
    queue_position: r.queue_position ?? null,
    reverted_at: r.reverted_at ?? null,
    created_at: r.created_at,
    finished_at: r.finished_at ?? null,
  };
}

export const versionOut = (v: Version) => ({ n: v.n, kind: v.kind ?? "auto", summary: v.summary, by: v.by ? personOut(v.by) : null, created_at: v.created_at });

export function logOut(e: LogEntry, batch?: { id: string; undone: boolean; undoes?: string | null }) {
  return { id: e.id, at: new Date(e.at).toISOString(), by: e.by, name: e.name, kind: e.kind, summary: e.summary, on_behalf_of: e.on_behalf_of ?? null, run_id: e.run_id ?? null, batch_id: batch?.id ?? null, undone: !!batch?.undone, undoes: batch?.undoes ?? null };
}

export const chatOut = (m: ChatMessage) => ({ id: m.id, role: m.role, by: m.by, name: m.name, text: m.text, at: new Date(m.at).toISOString(), run_id: m.run_id ?? null, status: m.status, tool: m.tool ?? null });

export const memberOut = (m: Member) => ({ email: m.email, name: m.name, picture: m.picture ?? null, role: m.role, added_by: m.added_by ?? null, added_at: m.added_at ?? null });

/** `v` with every object's keys sorted: the model's diff compares JSON text, and jsonb reorders keys */
export function canonJson<T>(v: T): T {
  return JSON.parse(stableJson(v)) as T;
}

/**
 * what changed from `before` to `after`, in words, every part counted ("moved 3 clips, trimmed a
 * clip and created a marker"; never "and more"); "" when nothing did
 */
export function changeText(before: CutDoc, after: CutDoc): string {
  const ops = diffDocs(canonJson(before), canonJson(after));
  if (!ops.length) return "";
  return changeSummary(changeReport(before, after).changes) || describeOps(ops);
}

/**
 * The concrete change list of a write (shared/model/changes.ts): `changes` for the data (complete),
 * `lines` for the text (capped at 40 with "and N more (see changes)"), `change` one sentence.
 */
export function changesOut(before: CutDoc, after: CutDoc, media?: ReadonlyMap<string, { name: string }>): { changes: Change[]; lines: string[]; change: string } {
  const r = changeReport(before, after, media);
  return { changes: r.changes, lines: r.text, change: changeSummary(r.changes) };
}

/** "\nChanges:\n- …" for an answer's text ("" when nothing changed) */
export function changeLinesText(lines: readonly string[], head = "Changes:"): string {
  return lines.length ? `${head}\n${lines.map((l) => `- ${l}`).join("\n")}` : "";
}

/** "0:02;15" for a frame of `doc` */
export const tcOf = (doc: Pick<CutDoc, "fps">, f: number) => atLabel(f, doc.fps);
