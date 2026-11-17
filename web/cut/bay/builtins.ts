/**
 * Everything the bay does out of the box, registered through the public registries (so the
 * command palette, menus and shortcut help list them, and a feature can override any of them by
 * registering the same id later).
 */
import { autoScenes, clipById, sceneAt, sceneOrder, setChapter, setClips, setMarker, setScene, setTransition, trimClip, type Edit } from "../../../shared/model";
import { clipEnd } from "../../../shared/model/types";
import { lastWhere, type BayController } from "./controller.svelte";
import { allTools, registerCommand, registerInspector, registerShortcut, type CommandDef, type ShortcutDef } from "./registry.svelte";
import { registerBuiltinTools } from "./tools";
import { ACTIVITY_EVENT } from "../lib/shortcuts";
import ClipInspector from "./inspectors/ClipInspector.svelte";
import GeneratorInspector from "./inspectors/GeneratorInspector.svelte";
import SceneInspector from "./inspectors/SceneInspector.svelte";
import ChapterInspector from "./inspectors/ChapterInspector.svelte";
import MarkerInspector from "./inspectors/MarkerInspector.svelte";
import SequenceInspector from "./inspectors/SequenceInspector.svelte";

let done = false;
type Named = { id: string; name: string };

const hasClips = (c: BayController) => c.sel.clips.length > 0;
const one = (c: BayController) => (c.sel.clips.length === 1 ? clipById(c.doc, c.sel.clips[0]) : undefined);

/** the clip for clip commands: the selection, else what is under the playhead on the target track */
function focusClip(c: BayController) {
  return one(c) ?? c.clipsAtPlayhead().find((x) => !c.targetTrack || x.track === c.targetTrack) ?? c.clipsAtPlayhead()[0];
}

function trimToPlayhead(c: BayController, edge: "start" | "end") {
  const clip = focusClip(c);
  if (!clip) return;
  const f = c.frame + (edge === "end" ? 1 : 0);
  if (edge === "start" ? f <= clip.start || f >= clipEnd(clip) : f <= clip.start || f >= clipEnd(clip)) return c.toast("The playhead isn't inside that clip.", "info");
  c.commit(trimClip(c.doc, clip.id, edge, f, { ...c.editOpts(), ripple: c.rippleFor([clip.track]) }));
}

/** ⌘T: a 15-frame crossfade into the selected clip (or the cut nearest the playhead) */
function addTransition(c: BayController, kind: "crossfade" | "dip_black" = "crossfade") {
  let target = one(c);
  if (!target) {
    const f = c.frame;
    const cand = c.doc.clips
      .filter((x) => !c.targetTrack || x.track === c.targetTrack)
      .filter((x) => c.doc.clips.some((p) => p.track === x.track && p.id !== x.id && clipEnd(p) >= x.start && p.start < x.start))
      .sort((a, b) => Math.abs(a.start - f) - Math.abs(b.start - f));
    target = cand[0];
  }
  if (!target) return c.toast("Select the clip a transition leads into.", "info");
  const frames = Math.round(c.doc.fps / 2);
  const e: Edit | null = setTransition(c.doc, target.id, { kind, frames }, c.editOpts());
  if (!c.commit(e, { quiet: true })) c.toast("No room for a transition there: the clips need handles or a clip before it.", "warn");
}

export function registerBuiltins(): void {
  if (done) return;
  done = true;
  registerBuiltinTools();

  const cmds: CommandDef[] = [
    // playback (read-only safe)
    { id: "play.toggle", title: "Play / pause", group: "Playback", readonly: true, run: (c) => c.togglePlay() },
    { id: "play.shuttle", title: "Shuttle", group: "Playback", readonly: true, hidden: true, run: (c, a) => c.shuttle(a as -1 | 0 | 1) },
    { id: "play.reverse", title: "Play backward (J)", group: "Playback", readonly: true, run: (c) => c.shuttle(-1) },
    { id: "play.forward", title: "Play forward faster (L)", group: "Playback", readonly: true, run: (c) => c.shuttle(1) },
    { id: "play.step", title: "Step", group: "Playback", readonly: true, hidden: true, run: (c, a) => (c.viewerMode === "source" && c.sourceEngine ? c.sourceEngine.step(Number(a)) : c.step(Number(a))) },
    { id: "play.stepBack", title: "Back one frame", group: "Playback", readonly: true, run: (c) => c.step(-1) },
    { id: "play.stepFwd", title: "Forward one frame", group: "Playback", readonly: true, run: (c) => c.step(1) },
    { id: "play.prevEdit", title: "Previous edit point", group: "Playback", readonly: true, run: (c) => c.goToEdit(-1) },
    { id: "play.nextEdit", title: "Next edit point", group: "Playback", readonly: true, run: (c) => c.goToEdit(1) },
    { id: "play.start", title: "Go to start", group: "Playback", readonly: true, run: (c) => (c.seek(0), c.revealFrame?.(0)) },
    { id: "play.end", title: "Go to end", group: "Playback", readonly: true, run: (c) => (c.seek(c.duration - 1), c.revealFrame?.(c.frame)) },
    {
      id: "play.prevScene", title: "Previous scene", group: "Playback", readonly: true,
      run: (c) => {
        const s = lastWhere(sceneOrder(c.doc), (x) => x.start < c.frame);
        if (s) c.seek(s.start), c.revealFrame?.(s.start);
      },
    },
    {
      id: "play.nextScene", title: "Next scene", group: "Playback", readonly: true,
      run: (c) => {
        const s = sceneOrder(c.doc).find((x) => x.start > c.frame);
        if (s) c.seek(s.start), c.revealFrame?.(s.start);
      },
    },
    { id: "play.loop", title: "Loop playback", group: "Playback", readonly: true, checked: (c) => c.loop, run: (c) => (c.loop = !c.loop) },
    { id: "play.mute", title: "Mute preview audio", group: "Playback", readonly: true, checked: (c) => c.muted, run: (c) => (c.muted = !c.muted) },

    // marks
    { id: "marks.in", title: "Mark in", group: "Marks", readonly: true, run: (c) => c.setMark("in", c.viewerMode === "source" && c.source ? c.source.frame : c.frame) },
    { id: "marks.out", title: "Mark out", group: "Marks", readonly: true, run: (c) => c.setMark("out", c.viewerMode === "source" && c.source ? c.source.frame : c.frame) },
    { id: "marks.clearIn", title: "Clear in", group: "Marks", readonly: true, run: (c) => c.setMark("in", null) },
    { id: "marks.clearOut", title: "Clear out", group: "Marks", readonly: true, run: (c) => c.setMark("out", null) },
    { id: "marks.clear", title: "Clear in and out", group: "Marks", readonly: true, run: (c) => c.clearMarks() },
    { id: "marks.clip", title: "Mark clip", group: "Marks", readonly: true, run: (c) => c.markClip() },
    { id: "marks.goIn", title: "Go to in", group: "Marks", readonly: true, enabled: (c) => c.marks.in !== null, run: (c) => c.seek(c.marks.in!) },
    { id: "marks.goOut", title: "Go to out", group: "Marks", readonly: true, enabled: (c) => c.marks.out !== null, run: (c) => c.seek(c.marks.out! - 1) },

    // edit
    { id: "edit.undo", title: "Undo", group: "Edit", enabled: (c) => !!c.undoLabel, run: (c) => c.undo() },
    { id: "edit.redo", title: "Redo", group: "Edit", enabled: (c) => !!c.redoLabel, run: (c) => c.redo() },
    { id: "edit.copy", title: "Copy", group: "Edit", readonly: true, enabled: hasClips, run: (c) => void c.copy() },
    { id: "edit.cut", title: "Cut", group: "Edit", enabled: hasClips, run: (c) => c.cut() },
    { id: "edit.paste", title: "Paste at playhead", group: "Edit", run: (c) => c.paste() },
    { id: "edit.duplicate", title: "Duplicate after selection", group: "Edit", enabled: hasClips, run: (c) => c.duplicate() },
    { id: "edit.selectAll", title: "Select all clips", group: "Edit", readonly: true, run: (c) => c.selectAll() },
    { id: "edit.deselect", title: "Deselect", group: "Edit", readonly: true, run: (c) => c.deselect() },
    { id: "edit.delete", title: "Delete (ripple on V1 when ripple is on)", group: "Edit", run: (c) => c.deleteSelection() },
    { id: "edit.rippleDelete", title: "Ripple delete", group: "Edit", keywords: "extract close gap", run: (c) => c.deleteSelection(true) },
    { id: "edit.lift", title: "Lift (leave a gap)", group: "Edit", keywords: "delete gap", run: (c) => c.deleteSelection(false) },
    { id: "edit.insert", title: "Insert from source", group: "Edit", keywords: "source bin", run: (c) => c.editFromSource("insert") },
    { id: "edit.overwrite", title: "Overwrite from source", group: "Edit", keywords: "source bin", run: (c) => c.editFromSource("overwrite") },
    { id: "edit.append", title: "Append to the end", group: "Edit", keywords: "source bin", run: (c) => c.editFromSource("append") },
    { id: "file.save", title: "Save now", group: "Edit", readonly: true, run: (c) => void c.flush() },

    // clip
    { id: "clip.split", title: "Split clip at playhead", group: "Clip", keywords: "blade cut razor", run: (c) => c.splitAtPlayhead() },
    { id: "clip.splitAll", title: "Split all tracks at playhead", group: "Clip", keywords: "blade cut razor", run: (c) => (c.deselect(), c.splitAtPlayhead()) },
    { id: "clip.nudge", title: "Nudge", group: "Clip", hidden: true, run: (c, a) => c.nudge(Number(a)) },
    { id: "clip.nudgeLeft", title: "Nudge left one frame", group: "Clip", enabled: (c) => hasClips(c) || c.sel.markers.length > 0, run: (c) => c.nudge(-1) },
    { id: "clip.nudgeRight", title: "Nudge right one frame", group: "Clip", enabled: (c) => hasClips(c) || c.sel.markers.length > 0, run: (c) => c.nudge(1) },
    { id: "clip.trackUp", title: "Move to the track above", group: "Clip", enabled: hasClips, run: (c) => c.shiftTracks(1) },
    { id: "clip.trackDown", title: "Move to the track below", group: "Clip", enabled: hasClips, run: (c) => c.shiftTracks(-1) },
    { id: "clip.trimStart", title: "Trim start to playhead", group: "Clip", run: (c) => trimToPlayhead(c, "start") },
    { id: "clip.trimEnd", title: "Trim end to playhead", group: "Clip", run: (c) => trimToPlayhead(c, "end") },
    { id: "clip.crossfade", title: "Add crossfade", group: "Clip", keywords: "transition dissolve", run: (c) => addTransition(c, "crossfade") },
    { id: "clip.dipBlack", title: "Add dip to black", group: "Clip", keywords: "transition fade", run: (c) => addTransition(c, "dip_black") },
    {
      id: "clip.removeTransition", title: "Remove transition", group: "Clip", enabled: (c) => !!one(c)?.transition_in,
      run: (c) => void c.commit(setTransition(c.doc, one(c)!.id, null, c.editOpts())),
    },
    {
      id: "clip.matchFrame", title: "Match frame (open in source viewer)", group: "Clip", readonly: true,
      run: (c) => {
        const clip = focusClip(c);
        if (!clip?.media) return;
        const local = Math.max(0, c.frame - clip.start);
        c.openSource(clip.media);
        const f = Math.round(clip.in + local * (clip.speed || 1));
        c.source = { mediaId: clip.media, frame: f, in: clip.in, out: clip.out };
      },
    },
    { id: "clip.rename", title: "Rename clip", group: "Clip", enabled: (c) => !!one(c), run: (c) => (c.renaming = { kind: "clip", id: c.sel.clips[0] }) },
    { id: "clip.setName", title: "Set clip name", group: "Clip", hidden: true, run: (c, a) => void c.commit(setClips(c.doc, [(a as Named).id], { name: (a as Named).name }, "Rename clip")) },
    { id: "scene.setName", title: "Set scene name", group: "Story", hidden: true, run: (c, a) => void c.commit(setScene(c.doc, (a as Named).id, { name: (a as Named).name })) },
    { id: "chapter.setName", title: "Set chapter name", group: "Story", hidden: true, run: (c, a) => void c.commit(setChapter(c.doc, (a as Named).id, { name: (a as Named).name })) },
    { id: "marker.setName", title: "Set marker name", group: "Story", hidden: true, run: (c, a) => void c.commit(setMarker(c.doc, (a as Named).id, { name: (a as Named).name })) },

    // story
    { id: "scene.atPlayhead", title: "Split scene at playhead (or add one)", group: "Story", keywords: "scene cut", run: (c) => c.sceneAtPlayhead() },
    { id: "scene.new", title: "New scene from in/out", group: "Story", run: (c) => c.newScene() },
    {
      id: "scene.auto", title: "Make scenes from the V1 cuts", group: "Story", keywords: "auto detect",
      run: (c) => {
        if (!c.commit(autoScenes(c.doc, { nameOf: (x) => x.name || undefined }), { quiet: true })) c.toast("Every cut already has a scene.", "info");
      },
    },
    { id: "chapter.group", title: "Group scenes into a chapter", group: "Story", run: (c) => c.groupSelectedScenes() },
    {
      id: "chapter.ungroup", title: "Ungroup chapter", group: "Story", enabled: (c) => c.sel.chapters.length > 0 || !!sceneAt(c.doc, c.frame),
      run: (c) => {
        const ids = c.sel.chapters.length ? c.sel.chapters : c.doc.chapters.filter((ch) => ch.scenes.includes(sceneAt(c.doc, c.frame)?.id ?? "")).map((ch) => ch.id);
        c.run("chapter.ungroupIds", ids);
      },
    },
    { id: "chapter.ungroupIds", title: "Ungroup", group: "Story", hidden: true, run: (c, a) => void c.deleteChapters(a as string[]) },
    { id: "marker.add", title: "Add marker", group: "Story", run: (c) => c.addMarkerHere() },

    // tools & view
    { id: "tool.use", title: "Tool", group: "Tools", hidden: true, readonly: true, run: (c, a) => void (c.tool = String(a)) },
    { id: "view.zoomIn", title: "Zoom in", group: "View", readonly: true, run: (c) => c.zoomBy(1.6) },
    { id: "view.zoomOut", title: "Zoom out", group: "View", readonly: true, run: (c) => c.zoomBy(1 / 1.6) },
    { id: "view.fit", title: "Zoom to fit", group: "View", readonly: true, run: (c) => c.zoomToFit() },
    { id: "view.snapping", title: "Snapping", group: "View", readonly: true, checked: (c) => c.snapping, run: (c) => (c.snapping = !c.snapping) },
    { id: "view.ripple", title: "Ripple editing on V1", group: "View", keywords: "magnetic", checked: (c) => c.ripple, readonly: true, run: (c) => (c.ripple = !c.ripple) },
    { id: "view.syncLock", title: "Sync lock (ripples move other tracks, scenes and markers)", group: "View", checked: (c) => c.syncLock, readonly: true, run: (c) => (c.syncLock = !c.syncLock) },
    { id: "view.waveforms", title: "Show waveforms", group: "View", readonly: true, checked: (c) => c.showWaveforms, run: (c) => (c.showWaveforms = !c.showWaveforms) },
    { id: "view.thumbs", title: "Show filmstrips", group: "View", readonly: true, checked: (c) => c.showThumbs, run: (c) => (c.showThumbs = !c.showThumbs) },
    { id: "view.palette", title: "Command palette", group: "View", readonly: true, hidden: true, run: (c) => (c.paletteOpen = !c.paletteOpen) },
    { id: "view.help", title: "Keyboard shortcuts", group: "View", readonly: true, run: (c) => (c.helpOpen = !c.helpOpen) },
    // the cut header's readiness popover (CutWorkspace listens for the event; ⌘⇧A works on every tab)
    {
      id: "view.activity", title: "Show readiness and activity", group: "View", readonly: true, keywords: "activity downloads progress jobs status publish ready",
      run: () => void (typeof window !== "undefined" && window.dispatchEvent(new CustomEvent(ACTIVITY_EVENT))),
    },
    { id: "view.timelineViewer", title: "Show the timeline in the viewer", group: "View", readonly: true, run: (c) => (c.viewerMode = "timeline") },
    { id: "view.sourceViewer", title: "Show the source in the viewer", group: "View", readonly: true, enabled: (c) => !!c.source, run: (c) => (c.viewerMode = "source") },
    { id: "view.story", title: "Show chapters and scenes", group: "View", readonly: true, run: (c) => (c.leftTab = "story") },
    { id: "view.media", title: "Show the media bin", group: "View", readonly: true, run: (c) => (c.leftTab = "media") },

    // tracks
    { id: "track.addVideo", title: "Add video track", group: "Track", run: (c) => c.addTrackOf("video") },
    { id: "track.addOverlay", title: "Add titles track", group: "Track", run: (c) => c.addTrackOf("overlay") },
    { id: "track.addAudio", title: "Add audio track", group: "Track", run: (c) => c.addTrackOf("audio") },
  ];
  for (const c of cmds) registerCommand(c);

  const keys: ShortcutDef[] = [
    { keys: "space", command: "play.toggle" },
    { keys: "j", command: "play.shuttle", args: -1 },
    { keys: "k", command: "play.shuttle", args: 0 },
    { keys: "l", command: "play.shuttle", args: 1 },
    { keys: "left", command: "play.step", args: -1, repeat: true },
    { keys: "right", command: "play.step", args: 1, repeat: true },
    { keys: "shift+left", command: "play.step", args: -10, repeat: true },
    { keys: "shift+right", command: "play.step", args: 10, repeat: true },
    { keys: "up", command: "play.prevEdit", repeat: true },
    { keys: "down", command: "play.nextEdit", repeat: true },
    { keys: "home", command: "play.start" },
    { keys: "end", command: "play.end" },
    { keys: "[", command: "play.prevScene" },
    { keys: "]", command: "play.nextScene" },
    { keys: "mod+l", command: "play.loop" },
    { keys: "i", command: "marks.in" },
    { keys: "o", command: "marks.out" },
    { keys: "alt+i", command: "marks.clearIn" },
    { keys: "alt+o", command: "marks.clearOut" },
    { keys: "alt+x", command: "marks.clear" },
    { keys: "x", command: "marks.clip" },
    { keys: "shift+i", command: "marks.goIn" },
    { keys: "shift+o", command: "marks.goOut" },
    { keys: "mod+z", command: "edit.undo", repeat: true },
    { keys: ["mod+shift+z", "mod+y"], command: "edit.redo", repeat: true },
    { keys: "mod+c", command: "edit.copy" },
    { keys: "mod+x", command: "edit.cut" },
    { keys: "mod+v", command: "edit.paste" },
    { keys: "mod+d", command: "edit.duplicate" },
    { keys: "mod+a", command: "edit.selectAll" },
    // ⌘⇧A is the cut's Activity popover (A3 §3.6); Esc deselects
    { keys: "esc", command: "edit.deselect" },
    { keys: ["backspace", "delete"], command: "edit.delete" },
    { keys: ["shift+backspace", "shift+delete"], command: "edit.rippleDelete" },
    { keys: ["alt+backspace", "alt+delete"], command: "edit.lift" },
    { keys: ",", command: "edit.insert" },
    { keys: ".", command: "edit.overwrite" },
    { keys: "e", command: "edit.append" },
    { keys: "mod+s", command: "file.save" },
    { keys: "mod+b", command: "clip.split" },
    { keys: "mod+shift+b", command: "clip.splitAll" },
    { keys: "alt+left", command: "clip.nudge", args: -1, repeat: true },
    { keys: "alt+right", command: "clip.nudge", args: 1, repeat: true },
    { keys: "alt+shift+left", command: "clip.nudge", args: -10, repeat: true },
    { keys: "alt+shift+right", command: "clip.nudge", args: 10, repeat: true },
    { keys: "alt+up", command: "clip.trackUp" },
    { keys: "alt+down", command: "clip.trackDown" },
    { keys: "alt+[", command: "clip.trimStart" },
    { keys: "alt+]", command: "clip.trimEnd" },
    { keys: "mod+t", command: "clip.crossfade" },
    { keys: "f", command: "clip.matchFrame" },
    { keys: "enter", command: "clip.rename", when: (c) => c.sel.clips.length === 1 },
    { keys: "s", command: "scene.atPlayhead" },
    { keys: "shift+s", command: "scene.new" },
    { keys: "mod+g", command: "chapter.group" },
    { keys: "mod+shift+g", command: "chapter.ungroup" },
    { keys: "m", command: "marker.add" },
    { keys: ["=", "mod+="], command: "view.zoomIn", repeat: true },
    { keys: ["-", "mod+-"], command: "view.zoomOut", repeat: true },
    { keys: ["shift+z", "\\"], command: "view.fit" },
    { keys: "n", command: "view.snapping" },
    { keys: "p", command: "view.ripple" },
    { keys: "mod+k", command: "view.palette" },
    { keys: ["shift+/", "shift+?"], command: "view.help" },
    { keys: "mod+shift+a", command: "view.activity" },
  ];
  for (let i = keys.length - 1; i >= 0; i--) registerShortcut(keys[i]);
  for (const t of allTools()) if (t.key) registerShortcut({ keys: t.key, command: "tool.use", args: t.id });

  registerInspector({ id: "clip", title: (c) => (c.sel.clips.length > 1 ? `${c.sel.clips.length} clips` : "Clip"), order: 10, applies: (c) => c.selKind === "clips", component: ClipInspector });
  registerInspector({
    id: "generator", title: "Generator", order: 20, component: GeneratorInspector,
    applies: (c) => c.selKind === "clips" && c.sel.clips.length === 1 && !!clipById(c.doc, c.sel.clips[0])?.generator,
  });
  registerInspector({ id: "scene", title: (c) => (c.sel.scenes.length > 1 ? `${c.sel.scenes.length} scenes` : "Scene"), order: 30, applies: (c) => c.selKind === "scenes", component: SceneInspector });
  registerInspector({ id: "chapter", title: "Chapter", order: 40, applies: (c) => c.selKind === "chapters", component: ChapterInspector });
  registerInspector({ id: "marker", title: "Marker", order: 50, applies: (c) => c.selKind === "markers", component: MarkerInspector });
  registerInspector({ id: "sequence", title: "Sequence", order: 90, applies: (c) => c.selKind === "none", component: SequenceInspector });
}
