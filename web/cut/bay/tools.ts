/**
 * Built-in timeline tools and the drag gestures they share. A tool turns a pointer-down `hit`
 * into a DragSession; the timeline feeds it pointer moves (as hits) until release.
 *
 *   Select (A)  click/⇧/⌘ select, drag to move (⌘ inverts ripple, ⌥ duplicates), edges trim,
 *               empty space draws a marquee, ruler scrubs, lanes select/resize scenes.
 *   Trim (T)    edges always ripple-trim; a cut between two touching clips rolls.
 *   Blade (B)   click splits the clip (⇧: every track) at the snapped frame.
 *   Hand (H)    drag pans the timeline.
 */
import {
  chain, clipById, copyClips, moveClips, moveSceneEdge, pasteClips, reorderScene, sceneOrder, setFades, setMarker, snapEdges, snapFrame, splitClips, trimClip,
  type Edit, type SnapTarget,
} from "../../../shared/model";
import { clipDuration, clipEnd, isVisualTrack, type Clip, type CutDoc } from "../../../shared/model/types";
import { shortTime } from "../../../shared/model/time";
import type { BayController } from "./controller.svelte";
import { registerTool, type DragSession, type TimelineHit } from "./registry.svelte";

const DRAG_PX = 4;
const isMod = (e: { metaKey: boolean; ctrlKey: boolean }) => e.metaKey || e.ctrlKey;

/** "+12f", "−1:04" */
export function deltaLabel(frames: number, fps: number): string {
  if (!frames) return "0";
  const sign = frames > 0 ? "+" : "−";
  const a = Math.abs(frames);
  const r = Math.max(1, Math.round(fps));
  if (a < r) return `${sign}${a}f`;
  const ff = a % r;
  const sec = Math.floor(a / r);
  const f = ff ? ` ${ff}f` : "";
  if (sec < 60) return `${sign}${sec}s${f}`;
  return `${sign}${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s${f}`;
}

// ---------------------------------------------------------------- gestures

/** drag in the ruler: move the playhead (snapping to edits, markers and marks) */
export function scrub(ctl: BayController, hit: TimelineHit): DragSession {
  const targets = ctl.targets([], { playhead: false });
  const go = (h: TimelineHit, e: PointerEvent) => {
    const f = Math.max(0, Math.round(h.exact));
    ctl.seek(ctl.snapping && !e.shiftKey ? snapFrame(targets, f, ctl.snapFrames).frame : f);
  };
  ctl.engine?.pause();
  ctl.viewerMode = "timeline";
  ctl.seek(hit.snapped);
  return { move: go, up: go, cancel() {}, cursor: "ew-resize" };
}

export function markerDrag(ctl: BayController, id: string, hit: TimelineHit, e0: PointerEvent): DragSession {
  const m0 = ctl.doc.markers.find((m) => m.id === id);
  ctl.select({ markers: [id] }, isMod(e0) || e0.shiftKey ? "toggle" : "replace");
  if (!m0) return scrub(ctl, hit);
  const targets = ctl.targets([]).filter((t) => !(t.kind === "marker" && t.id === id));
  let edit: Edit | null = null;
  let moved = false;
  return {
    cursor: "grabbing",
    move(h, e) {
      if (!moved && Math.abs(e.clientX - e0.clientX) < DRAG_PX) return;
      moved = true;
      const f = Math.max(0, Math.round(m0.frame + (h.exact - hit.exact)));
      const s = ctl.snapping && !e.shiftKey ? snapFrame(targets, f, ctl.snapFrames) : { frame: f, target: null };
      edit = setMarker(ctl.doc, id, { frame: s.frame });
      ctl.preview(edit, { label: shortTime(s.frame, ctl.fps, true), snap: s.target });
    },
    up() {
      if (moved) ctl.commit(edit);
      else ctl.seek(m0.frame);
    },
    cancel: () => ctl.clearGhost(),
  };
}

/** move (or ⌥ duplicate) the selected clips, with snapping and track changes */
export function clipMove(ctl: BayController, hit: TimelineHit, e0: PointerEvent): DragSession | null {
  const clip = hit.clip!;
  const wasSelected = ctl.selClips.has(clip.id);
  if (e0.shiftKey || isMod(e0)) ctl.select({ clips: [clip.id] }, "toggle");
  else if (!wasSelected) ctl.select({ clips: [clip.id] });
  if (!ctl.selClips.has(clip.id)) return null; // toggled off
  const ids = ctl.sel.clips.filter((id) => {
    const c = clipById(ctl.doc, id);
    return c && !ctl.trackOf(c)?.locked;
  });
  const clips = ids.map((id) => clipById(ctl.doc, id)!).filter(Boolean);
  if (!clips.length) return null;
  const edges = clips.flatMap((c) => [c.start, clipEnd(c)]);
  const targets = ctl.targets(ids);
  const anchor = ctl.trackOf(clip)!;
  const tracks = [...new Set(clips.map((c) => c.track))];
  let moved = false;
  let edit: Edit | null = null;
  return {
    cursor: "grabbing",
    move(h, e) {
      if (!moved && Math.hypot(e.clientX - e0.clientX, e.clientY - e0.clientY) < DRAG_PX) return;
      moved = true;
      let delta = Math.round(h.exact - hit.exact);
      delta = Math.max(delta, -Math.min(...edges));
      let snap: SnapTarget | null = null;
      if (ctl.snapping && !e.shiftKey) {
        const s = snapEdges(targets, edges.map((x) => x + delta), ctl.snapFrames);
        if (s.target) ((delta += s.delta), (snap = s.target));
      }
      let shift = 0;
      if (h.track && h.track.id !== anchor.id) {
        const cls = ctl.doc.tracks.filter((t) => isVisualTrack(t) === isVisualTrack(anchor));
        const a = cls.findIndex((t) => t.id === anchor.id);
        const b = cls.findIndex((t) => t.id === h.track!.id);
        if (b >= 0) shift = b - a;
      }
      if (e.altKey) {
        const data = copyClips(ctl.doc, ids);
        const target = tracks.length === 1 && h.track && isVisualTrack(h.track) === isVisualTrack(anchor) && !h.track.locked ? h.track.id : undefined;
        edit = data ? pasteClips(ctl.doc, data, Math.min(...edges) + delta, { ...ctl.editOpts(), track: target }) : null;
        if (edit) edit = { ...edit, kind: "clip.duplicate", label: `Duplicate ${ids.length === 1 ? "clip" : `${ids.length} clips`}`, summary: `duplicated ${ids.length === 1 ? "a clip" : `${ids.length} clips`}` };
      } else {
        const magnetic = ctl.rippleFor(tracks, isMod(e));
        edit = moveClips(ctl.doc, ids, delta, shift, { ...ctl.editOpts(), magnetic });
      }
      ctl.preview(edit, { label: `${e.altKey ? "Copy " : ""}${deltaLabel(delta, ctl.fps)}`, snap, blocked: !edit && (delta !== 0 || shift !== 0) });
    },
    up() {
      if (moved) ctl.commit(edit);
      else if (wasSelected && !e0.shiftKey && !isMod(e0)) ctl.select({ clips: [clip.id] });
      ctl.clearGhost();
    },
    cancel: () => ctl.clearGhost(),
  };
}

/**
 * Trim a clip edge. `mode` "auto": ripple per the ripple setting (⌘ inverts); "ripple": always
 * ripple (⌘: plain trim).
 */
export function clipTrim(ctl: BayController, clip: Clip, edge: "start" | "end", e0: PointerEvent, mode: "auto" | "ripple" = "auto"): DragSession {
  ctl.select({ clips: [clip.id] });
  const targets = ctl.targets([clip.id]);
  const orig = edge === "start" ? clip.start : clipEnd(clip);
  let edit: Edit | null = null;
  let moved = false;
  return {
    cursor: edge === "start" ? "w-resize" : "e-resize",
    move(h, e) {
      if (!moved && Math.abs(e.clientX - e0.clientX) < 2) return;
      moved = true;
      let f = Math.max(0, Math.round(h.exact));
      let snap: SnapTarget | null = null;
      if (ctl.snapping && !e.shiftKey) {
        const s = snapFrame(targets, f, ctl.snapFrames);
        f = s.frame;
        snap = s.target;
      }
      const ripple = mode === "ripple" ? !isMod(e) : ctl.rippleFor([clip.track], isMod(e));
      edit = trimClip(ctl.doc, clip.id, edge, f, { ...ctl.editOpts(), ripple });
      ctl.preview(edit, null);
      const c2 = clipById(ctl.view, clip.id) ?? clip;
      const now = edge === "start" ? (ripple ? clip.start + (c2.in - clip.in) / (clip.speed || 1) : c2.start) : clipEnd(c2);
      ctl.ghostInfo = { label: `${ripple ? "Ripple " : ""}${deltaLabel(Math.round(now - orig), ctl.fps)}`, snap };
      ctl.peek = edge === "start" ? c2.start : Math.max(c2.start, clipEnd(c2) - 1);
    },
    up() {
      if (moved) ctl.commit(edit);
      ctl.clearGhost();
    },
    cancel: () => ctl.clearGhost(),
  };
}

/** roll the cut between two touching clips (a ends where b starts) */
export function clipRoll(ctl: BayController, a: Clip, b: Clip, e0: PointerEvent): DragSession {
  const cut = b.start;
  const targets = ctl.targets([a.id, b.id]);
  let edit: Edit | null = null;
  let moved = false;
  const opts = ctl.editOpts();
  return {
    cursor: "col-resize",
    move(h, e) {
      if (!moved && Math.abs(e.clientX - e0.clientX) < 2) return;
      moved = true;
      let f = Math.round(h.exact);
      let snap: SnapTarget | null = null;
      if (ctl.snapping && !e.shiftKey) {
        const s = snapFrame(targets, f, ctl.snapFrames);
        f = s.frame;
        snap = s.target;
      }
      f = Math.max(a.start + 1, Math.min(clipEnd(b) - 1, f));
      const steps: ((d: CutDoc) => Edit | null)[] =
        f > cut ? [(d) => trimClip(d, b.id, "start", f, opts), (d) => trimClip(d, a.id, "end", f, opts)] : [(d) => trimClip(d, a.id, "end", f, opts), (d) => trimClip(d, b.id, "start", f, opts)];
      edit = f === cut ? null : chain(ctl.doc, "clip.roll", "Roll edit", "rolled an edit", steps);
      ctl.preview(edit, { label: `Roll ${deltaLabel(f - cut, ctl.fps)}`, snap });
      ctl.peek = f;
    },
    up() {
      if (moved) ctl.commit(edit);
      ctl.clearGhost();
    },
    cancel: () => ctl.clearGhost(),
  };
}

/** rubber-band selection over the track lanes (⇧ adds) */
export function marquee(ctl: BayController, hit: TimelineHit, e0: PointerEvent): DragSession {
  const base = e0.shiftKey || isMod(e0) ? ctl.sel.clips : [];
  if (!base.length) ctl.select({ clips: [] }, "replace");
  if (hit.track) ctl.targetTrack = hit.track.id;
  let moved = false;
  return {
    cursor: "crosshair",
    move(h, e) {
      if (!moved && Math.hypot(e.clientX - e0.clientX, e.clientY - e0.clientY) < DRAG_PX) return;
      moved = true;
      const m = { x0: e0.clientX, y0: e0.clientY, x1: e.clientX, y1: e.clientY };
      ctl.ghostInfo = { marquee: m };
      const f0 = Math.min(hit.exact, h.exact);
      const f1 = Math.max(hit.exact, h.exact);
      const tracks = new Set(ctl.marqueeTracks?.(Math.min(e0.clientY, e.clientY), Math.max(e0.clientY, e.clientY)) ?? []);
      const ids = ctl.doc.clips.filter((c) => tracks.has(c.track) && c.start < f1 && clipEnd(c) > f0 && !ctl.trackOf(c)?.locked).map((c) => c.id);
      ctl.select({ clips: [...new Set([...base, ...ids])] });
    },
    up() {
      ctl.ghostInfo = null;
    },
    cancel() {
      ctl.ghostInfo = null;
    },
  };
}

/** drag a scene boundary (rolls into the neighbour that touches it; ⌥ leaves a gap instead) */
export function sceneEdge(ctl: BayController, id: string, edge: "start" | "end", e0: PointerEvent): DragSession {
  ctl.select({ scenes: [id] });
  const s0 = ctl.doc.scenes.find((s) => s.id === id)!;
  const targets = ctl.targets([], { excludeScenes: [id] });
  let edit: Edit | null = null;
  let moved = false;
  return {
    cursor: "col-resize",
    move(h, e) {
      if (!moved && Math.abs(e.clientX - e0.clientX) < 2) return;
      moved = true;
      let f = Math.max(0, Math.round(h.exact));
      let snap: SnapTarget | null = null;
      if (ctl.snapping && !e.shiftKey) {
        const s = snapFrame(targets, f, ctl.snapFrames);
        f = s.frame;
        snap = s.target;
      }
      edit = moveSceneEdge(ctl.doc, id, edge, f, { roll: !e.altKey });
      ctl.preview(edit, { label: deltaLabel(f - (edge === "start" ? s0.start : s0.end), ctl.fps), snap, blocked: !edit });
      ctl.peek = edge === "start" ? f : Math.max(0, f - 1);
    },
    up() {
      if (moved) ctl.commit(edit);
      ctl.clearGhost();
    },
    cancel: () => ctl.clearGhost(),
  };
}

/** drag a scene in its lane to reorder it (its whole content moves) */
export function sceneMove(ctl: BayController, id: string, hit: TimelineHit, e0: PointerEvent): DragSession {
  if (e0.shiftKey || isMod(e0)) ctl.select({ scenes: [id] }, "toggle");
  else if (!ctl.selScenes.has(id)) ctl.select({ scenes: [id] });
  let edit: Edit | null = null;
  let moved = false;
  return {
    cursor: "grabbing",
    move(h, e) {
      if (!moved && Math.abs(e.clientX - e0.clientX) < DRAG_PX * 2) return;
      moved = true;
      const order = sceneOrder(ctl.doc).filter((s) => s.id !== id);
      // drop before the first scene whose middle is right of the pointer
      const before = order.find((s) => h.exact < (s.start + s.end) / 2) ?? null;
      edit = reorderScene(ctl.doc, id, before?.id ?? null);
      const at = before ? before.start : Math.max(0, ...order.map((s) => s.end));
      ctl.preview(edit, { label: before ? `Before “${before.name}”` : "To the end", blocked: !edit, snap: { frame: at, kind: "scene-start" } });
    },
    up(h) {
      if (moved) ctl.commit(edit);
      else if (!e0.shiftKey && !isMod(e0)) {
        ctl.select({ scenes: [id] });
        const s = ctl.doc.scenes.find((x) => x.id === id);
        if (s && !(ctl.frame >= s.start && ctl.frame < s.end)) ctl.seek(s.start);
        void h;
      }
      ctl.clearGhost();
    },
    cancel: () => ctl.clearGhost(),
  };
}

/** drag a selected clip's fade handle */
export function fadeDrag(ctl: BayController, clipId: string, which: "in" | "out", e0: PointerEvent): DragSession | null {
  const c0 = clipById(ctl.doc, clipId);
  if (!c0) return null;
  const dur = clipDuration(c0);
  let edit: Edit | null = null;
  let moved = false;
  return {
    cursor: "ew-resize",
    move(h, e) {
      if (!moved && Math.abs(e.clientX - e0.clientX) < 2) return;
      moved = true;
      const local = which === "in" ? h.exact - c0.start : clipEnd(c0) - h.exact;
      const v = Math.max(0, Math.min(dur, Math.round(local)));
      edit = setFades(ctl.doc, [clipId], which === "in" ? { fade_in: v } : { fade_out: v });
      ctl.preview(edit, { label: `Fade ${which} ${deltaLabel(v, ctl.fps).replace("+", "")}` });
    },
    up() {
      if (moved) ctl.commit(edit);
      ctl.clearGhost();
    },
    cancel: () => ctl.clearGhost(),
  };
}

export function pan(ctl: BayController, e0: PointerEvent): DragSession {
  const s0 = ctl.scrollPx;
  return {
    cursor: "grabbing",
    move(_h, e) {
      ctl.setScroll(s0 - (e.clientX - e0.clientX));
    },
    up() {},
    cancel() {},
  };
}

/** blade at a frame: the clip under the pointer, or (⇧) every clip there */
export function blade(ctl: BayController, hit: TimelineHit, e: PointerEvent): void {
  const f = hit.snapped;
  const edit = e.shiftKey ? splitClips(ctl.doc, f) : hit.clip ? splitClips(ctl.doc, f, { ids: [hit.clip.id] }) : null;
  if (!ctl.commit(edit, { quiet: true }) && hit.clip) ctl.toast("Can't split there.", "info");
}

/** shared: what a pointer-down in a non-track area does with any tool */
function laneDown(ctl: BayController, hit: TimelineHit, e: PointerEvent): DragSession | null | undefined {
  if (hit.area === "ruler") {
    if (hit.markerId) return markerDrag(ctl, hit.markerId, hit, e);
    return scrub(ctl, hit);
  }
  if (hit.area === "scenes") {
    if (hit.sceneId && hit.sceneEdge && ctl.canEdit) return sceneEdge(ctl, hit.sceneId, hit.sceneEdge, e);
    if (hit.sceneId) return ctl.canEdit ? sceneMove(ctl, hit.sceneId, hit, e) : (ctl.select({ scenes: [hit.sceneId] }), null);
    ctl.deselect();
    return null;
  }
  if (hit.area === "chapters") {
    if (hit.chapterId) {
      ctl.select({ chapters: [hit.chapterId] }, e.shiftKey || isMod(e) ? "toggle" : "replace");
      const ch = ctl.doc.chapters.find((c) => c.id === hit.chapterId);
      const first = ch && ctl.doc.scenes.find((s) => s.id === ch.scenes[0]);
      if (first && !e.shiftKey && !isMod(e)) ctl.seek(first.start);
    } else ctl.deselect();
    return null;
  }
  return undefined;
}

/** clip edge semantics: trim zone, or the cut between two touching clips */
function touching(ctl: BayController, c: Clip, edge: "start" | "end"): [Clip, Clip] | null {
  const at = edge === "start" ? c.start : clipEnd(c);
  const other = ctl.doc.clips.find((o) => o.track === c.track && o.id !== c.id && (edge === "start" ? clipEnd(o) === at : o.start === at));
  if (!other) return null;
  return edge === "start" ? [other, c] : [c, other];
}

// ---------------------------------------------------------------- tools

export const TOOL_ICONS = {
  select: "M5 3l13 8-6 1.5L9 19z",
  trim: "M8 4v16M16 4v16M8 12H3m18 0h-5M5 9l-3 3 3 3m14-6 3 3-3 3",
  blade: "M5 19 19 5M14 4l6 6M9 15l-4 4",
  hand: "M8 12V6a1.5 1.5 0 0 1 3 0v5m0-6.5a1.5 1.5 0 0 1 3 0V11m0-5a1.5 1.5 0 0 1 3 0v6m0-3a1.5 1.5 0 0 1 3 0v5a7 7 0 0 1-7 7h-1.5a6 6 0 0 1-5-2.7L3.6 13a1.6 1.6 0 0 1 2.6-1.8L8 13.5",
} as const;

export function registerBuiltinTools(): void {
  registerTool({
    id: "select",
    label: "Select",
    key: "a",
    icon: TOOL_ICONS.select,
    hint: "Select and move clips; drag edges to trim",
    readonly: true,
    cursor(hit, ctl) {
      if (hit.area === "scenes" && hit.sceneEdge && ctl.canEdit) return "col-resize";
      if (hit.area === "track" && hit.clip && hit.edge && ctl.canEdit) return hit.edge === "start" ? "w-resize" : "e-resize";
      return null;
    },
    down(ctl, hit, e) {
      const lane = laneDown(ctl, hit, e);
      if (lane !== undefined) return lane;
      if (hit.clip) {
        if (!ctl.canEdit) {
          ctl.select({ clips: [hit.clip.id] }, e.shiftKey || isMod(e) ? "toggle" : "replace");
          return null;
        }
        if (hit.edge && !ctl.trackOf(hit.clip)?.locked) return clipTrim(ctl, hit.clip, hit.edge, e, "auto");
        return clipMove(ctl, hit, e);
      }
      return marquee(ctl, hit, e);
    },
  });

  registerTool({
    id: "trim",
    label: "Trim",
    key: "t",
    icon: TOOL_ICONS.trim,
    hint: "Ripple-trim edges; drag a cut between touching clips to roll it",
    cursor(hit, ctl) {
      if (hit.area === "track" && hit.clip && hit.edge) return touching(ctl, hit.clip, hit.edge) ? "col-resize" : hit.edge === "start" ? "w-resize" : "e-resize";
      if (hit.area === "scenes" && hit.sceneEdge) return "col-resize";
      return null;
    },
    down(ctl, hit, e) {
      const lane = laneDown(ctl, hit, e);
      if (lane !== undefined) return lane;
      if (!hit.clip) return marquee(ctl, hit, e);
      if (ctl.trackOf(hit.clip)?.locked) return null;
      const edge = hit.edge ?? (hit.exact - hit.clip.start < clipEnd(hit.clip) - hit.exact ? "start" : "end");
      const pair = touching(ctl, hit.clip, edge);
      if (pair && !e.altKey && !pair[1].transition_in) return clipRoll(ctl, pair[0], pair[1], e);
      return clipTrim(ctl, hit.clip, edge, e, "ripple");
    },
  });

  registerTool({
    id: "blade",
    label: "Blade",
    key: "b",
    icon: TOOL_ICONS.blade,
    hint: "Click to split a clip; ⇧-click splits every track",
    cursor: (hit) => (hit.area === "track" ? "crosshair" : null),
    guide: (ctl, hit) => (hit.area === "track" || hit.area === "empty" ? hit.snapped : null),
    down(ctl, hit, e) {
      const lane = laneDown(ctl, hit, e);
      if (lane !== undefined) return lane;
      blade(ctl, hit, e);
      return null;
    },
  });

  registerTool({
    id: "hand",
    label: "Hand",
    key: "h",
    icon: TOOL_ICONS.hand,
    hint: "Drag to pan the timeline",
    readonly: true,
    cursor: () => "grab",
    down(ctl, hit, e) {
      if (hit.area === "ruler") return scrub(ctl, hit);
      return pan(ctl, e);
    },
  });
}
