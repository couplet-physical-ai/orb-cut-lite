/**
 * The parity map: every action a person can take in the app -> the capability (and edit op) an
 * agent uses for it, or an exemption with its reason. tests/capabilities/parity.test.ts parses the
 * editor's builtin command ids (web/cut/bay/builtins.ts), its tools (web/cut/bay/tools.ts), the
 * REST endpoints (shared/protocol ENDPOINTS) and the agent's ops (server/agent/ops.ts) and fails
 * when one is neither mapped nor exempt, or when a mapping names a capability, op or field that
 * does not exist. New editor feature => new row here (and usually a new op or capability).
 *
 * Exemption reasons (the only ones allowed):
 * - playback: playing, stepping, seeking: a viewer's transport, no state an agent can change
 * - view: zoom, panels, toggles of the local view, tool modes, the palette and help
 * - selection: selecting and deselecting; capabilities take explicit refs (or "@selection")
 * - marks: in/out marks are local to one browser; capabilities take explicit start/end
 * - local: state of one browser only (offline cache, downloads, the clipboard, saving to the server)
 * - security: deliberately not reachable with a personal key (still reachable from an SSO session)
 */
import type { CapabilityName } from "./index";
import type { OpName } from "./ops";

export type ExemptReason = "playback" | "view" | "selection" | "marks" | "local" | "security";

export type Mapping =
  | {
      capability: CapabilityName;
      /** the cut_edit op, when the capability is cut_edit */
      op?: OpName;
      /** the op's (or capability's) fields this action sets */
      fields?: string[];
      note?: string;
    }
  | { exempt: ExemptReason; note: string };

const edit = (op: OpName, fields?: string[], note?: string): Mapping => ({ capability: "cut_edit", op, ...(fields ? { fields } : {}), ...(note ? { note } : {}) });
const cap = (capability: CapabilityName, fields?: string[], note?: string): Mapping => ({ capability, ...(fields ? { fields } : {}), ...(note ? { note } : {}) });
const exempt = (why: ExemptReason, note: string): Mapping => ({ exempt: why, note });

/** web/cut/bay/builtins.ts command ids (every one; the test parses the file) */
export const EDITOR_COMMANDS: Record<string, Mapping> = {
  "play.toggle": exempt("playback", "play / pause"),
  "play.shuttle": exempt("playback", "J/K/L shuttle"),
  "play.reverse": exempt("playback", "play backward"),
  "play.forward": exempt("playback", "play forward faster"),
  "play.step": exempt("playback", "step frames; agents look at any frame with cut_frame"),
  "play.stepBack": exempt("playback", "back one frame"),
  "play.stepFwd": exempt("playback", "forward one frame"),
  "play.prevEdit": exempt("playback", "seek to the previous edit point; cut_get lists every clip edge"),
  "play.nextEdit": exempt("playback", "seek to the next edit point"),
  "play.start": exempt("playback", "seek to the start"),
  "play.end": exempt("playback", "seek to the end"),
  "play.prevScene": exempt("playback", "seek to the previous scene"),
  "play.nextScene": exempt("playback", "seek to the next scene"),
  "play.loop": exempt("playback", "loop playback"),
  "play.mute": exempt("playback", "mute the preview's sound (not the cut: tracks mute with set_track)"),
  "marks.in": exempt("marks", "mark in; give start explicitly"),
  "marks.out": exempt("marks", "mark out; give end explicitly"),
  "marks.clearIn": exempt("marks", "clear in"),
  "marks.clearOut": exempt("marks", "clear out"),
  "marks.clear": exempt("marks", "clear both"),
  "marks.clip": exempt("marks", "mark a clip's range; cut_get gives its start/end"),
  "marks.goIn": exempt("marks", "seek to in"),
  "marks.goOut": exempt("marks", "seek to out"),
  "edit.undo": cap("cut_undo", ["batch"], "the editor undoes per person; agents undo a batch by id (\"last\" = your newest)"),
  "edit.redo": cap("cut_undo", ["batch"], "redo = undo the undo batch"),
  "edit.copy": edit("duplicate", ["clips", "at"], "copy + paste is one duplicate op (the clipboard is local)"),
  "edit.cut": edit("move", ["clips", "start", "track"], "cut + paste is a move; cut alone is delete"),
  "edit.paste": edit("duplicate", ["clips", "at", "track"]),
  "edit.duplicate": edit("duplicate", ["clips"], "at defaults to right after the clips, like ⌘D"),
  "edit.selectAll": exempt("selection", "select every clip"),
  "edit.deselect": exempt("selection", "deselect"),
  "edit.delete": edit("delete", ["clips", "ripple"], "with markers/scenes/chapters selected: delete_markers / delete_scenes / ungroup_chapter; with in/out marks: delete_range"),
  "edit.rippleDelete": edit("delete", ["clips", "ripple"], "ripple: true"),
  "edit.lift": edit("delete", ["clips", "ripple"], "ripple: false"),
  "edit.insert": edit("add_clip", ["media", "start", "in", "out", "mode"], "mode: insert"),
  "edit.overwrite": edit("add_clip", ["media", "start", "in", "out", "mode"], "mode: overwrite"),
  "edit.append": edit("add_clip", ["media", "start"], 'start: "append"'),
  "file.save": exempt("local", "flushes this browser's pending changes; MCP/CLI writes are stored at once"),
  "clip.split": edit("split", ["at", "clips"]),
  "clip.splitAll": edit("split", ["at"], "no clips: every track"),
  "clip.nudge": edit("move", ["clips", "by"], "markers: set_marker at"),
  "clip.nudgeLeft": edit("move", ["clips", "by"], 'by: "-1f"'),
  "clip.nudgeRight": edit("move", ["clips", "by"], 'by: "+1f"'),
  "clip.trackUp": edit("move", ["clips", "track_shift"], "track_shift: 1"),
  "clip.trackDown": edit("move", ["clips", "track_shift"], "track_shift: -1"),
  "clip.trimStart": edit("trim", ["clip", "edge", "to"], 'edge: "start", to: a time ("playhead" works)'),
  "clip.trimEnd": edit("trim", ["clip", "edge", "to"], 'edge: "end"'),
  "clip.crossfade": edit("transition", ["clip", "kind", "duration"], "kind: crossfade"),
  "clip.dipBlack": edit("transition", ["clip", "kind", "duration"], "kind: dip_black"),
  "clip.removeTransition": edit("remove_transition", ["clip"]),
  "clip.matchFrame": cap("media_frame", ["media", "at"], "the source frame under a clip: its media at in + (t - start) × speed (cut_get gives in/speed)"),
  "clip.rename": edit("set_clip", ["clips", "name"]),
  "clip.setName": edit("set_clip", ["clips", "name"]),
  "scene.setName": edit("set_scene", ["scene", "name"]),
  "chapter.setName": edit("set_chapter", ["chapter", "name"]),
  "marker.setName": edit("set_marker", ["marker", "name"]),
  "scene.atPlayhead": edit("split_scene", ["at", "add_if_none"]),
  "scene.new": edit("add_scene", ["start", "end"]),
  "scene.auto": edit("scenes_from_clips", ["track", "replace", "name_from_clips"]),
  "chapter.group": edit("group_chapter", ["scenes", "name", "color"]),
  "chapter.ungroup": edit("ungroup_chapter", ["chapters"]),
  "chapter.ungroupIds": edit("ungroup_chapter", ["chapters"]),
  "marker.add": edit("add_marker", ["at", "name", "color"]),
  "tool.use": exempt("view", "pick a pointer tool; each tool's gestures are mapped in EDITOR_TOOLS"),
  "view.zoomIn": exempt("view", "timeline zoom"),
  "view.zoomOut": exempt("view", "timeline zoom"),
  "view.fit": exempt("view", "timeline zoom"),
  "view.snapping": exempt("view", "snapping helps a pointer; agents give exact frames"),
  "view.ripple": exempt("view", "the editor's ripple mode on V1; agents pass ripple per op"),
  "view.syncLock": exempt("view", "the editor's sync lock; agents pass cut_edit sync_lock"),
  "view.waveforms": exempt("view", "show waveforms"),
  "view.thumbs": exempt("view", "show filmstrips"),
  "view.palette": exempt("view", "command palette"),
  "view.help": exempt("view", "keyboard shortcuts"),
  "view.activity": cap("cut_activity", [], "the readiness/activity popover; jobs: render_list, media_list, agent_run_list"),
  "view.timelineViewer": exempt("view", "viewer shows the timeline"),
  "view.sourceViewer": exempt("view", "viewer shows the source"),
  "view.story": exempt("view", "left panel: chapters and scenes"),
  "view.media": exempt("view", "left panel: media bin"),
  "track.addVideo": edit("add_track", ["kind"], "kind: video"),
  "track.addOverlay": edit("add_track", ["kind"], "kind: overlay"),
  "track.addAudio": edit("add_track", ["kind"], "kind: audio"),
};

/** web/cut/bay/tools.ts tools and the pointer gestures they carry */
export const EDITOR_TOOLS: Record<string, Mapping> = {
  select: edit("move", ["clips", "start", "by", "track", "magnetic"], "drag moves (⌘ magnetic), ⌥-drag duplicates (duplicate), edges trim (trim), marquee selects (exempt), ruler scrubs (exempt), scene lane: set_scene / reorder_scene, fade handles: set_clip fade_in/fade_out, markers: set_marker at"),
  trim: edit("trim", ["clip", "edge", "to", "ripple"], "edges ripple-trim (ripple: true); a cut between touching clips rolls (roll)"),
  blade: edit("split", ["at", "clips"], "⇧: every track (no clips)"),
  hand: exempt("view", "pans the timeline"),
  "gesture:roll": edit("roll", ["clip", "to", "by"]),
  "gesture:alt-drag": edit("duplicate", ["clips", "at", "track"]),
  "gesture:edge-trim": edit("trim", ["clip", "edge", "to", "ripple"]),
  "gesture:fade-handle": edit("set_clip", ["clips", "fade_in", "fade_out"]),
  "gesture:marker-drag": edit("set_marker", ["marker", "at"]),
  "gesture:scene-edge": edit("set_scene", ["scene", "start", "end", "roll"]),
  "gesture:scene-move": edit("reorder_scene", ["scene", "before"]),
  "gesture:marquee": exempt("selection", "rubber-band selection"),
  "gesture:scrub": exempt("playback", "drag the playhead"),
  "gesture:delete-in-out": edit("delete_range", ["start", "end", "ripple"], "Delete (or ⇧Delete) with nothing selected and in/out marks set"),
  "gesture:bin-drop": edit("add_clip", ["media", "track", "start", "mode"], "⌘ toggles insert/overwrite"),
};

/** every editable field of the inspectors (web/cut/bay/inspectors/*.svelte) and the other bay panels */
export const INSPECTOR_FIELDS: Record<string, Mapping> = {
  "clip.name": edit("set_clip", ["name"]),
  "clip.speed": edit("set_clip", ["speed", "ripple"]),
  "clip.opacity": edit("set_clip", ["opacity"]),
  "clip.framing": edit("set_clip", ["fit"]),
  "clip.position_preset": edit("set_clip", ["position", "margin"], "the 3 x 3 pad: position keeps the clip's scale; margin 0.04 of the short side"),
  "clip.position_xy": edit("set_clip", ["transform"], "X / Y %: transform.x / transform.y (where the layer's centre sits)"),
  "clip.scale": edit("set_clip", ["scale"], "Scale %: a multiple of the fitted size (0.05..4)"),
  "clip.position_reset": edit("set_clip", ["transform"], "Reset: transform null (full frame)"),
  "clip.volume": edit("set_clip", ["volume"], "the inspector shows dB; volume is linear (0.5 ≈ −6 dB)"),
  "clip.fade_in": edit("set_clip", ["fade_in"]),
  "clip.fade_out": edit("set_clip", ["fade_out"]),
  "clip.transition.kind": edit("transition", ["clip", "kind"]),
  "clip.transition.length": edit("transition", ["clip", "duration"]),
  "clip.transition.remove": edit("remove_transition", ["clip"]),
  "clip.transition.add": edit("transition", ["clip", "kind"]),
  "clip.label_color": edit("set_clip", ["color"]),
  "title.text": edit("set_clip", ["text"]),
  "title.subtitle": edit("set_clip", ["subtitle"]),
  "title.layout": edit("set_clip", ["align"], "the title's look: center / top / lower_third (Position moves the block)"),
  "title.size": edit("set_clip", ["style"], "style.size"),
  "title.color": edit("set_clip", ["style"], "style.color"),
  "title.backing": edit("set_clip", ["backing", "style"], "backing: true/false (or style.bg / null)"),
  "solid.color": edit("set_clip", ["solid"]),
  "scene.name": edit("set_scene", ["name"]),
  "scene.start": edit("set_scene", ["start"]),
  "scene.end": edit("set_scene", ["end"]),
  "scene.color": edit("set_scene", ["color"]),
  "scene.notes": edit("set_scene", ["notes"]),
  "scene.remove": edit("delete_scenes", ["scenes"]),
  "scene.group": edit("group_chapter", ["scenes"]),
  "chapter.name": edit("set_chapter", ["name"]),
  "chapter.color": edit("set_chapter", ["color"]),
  "chapter.notes": edit("set_chapter", ["notes"]),
  "chapter.ungroup": edit("ungroup_chapter", ["chapters"]),
  "marker.name": edit("set_marker", ["name"]),
  "marker.time": edit("set_marker", ["at"]),
  "marker.color": edit("set_marker", ["color"]),
  "marker.remove": edit("delete_markers", ["markers"]),
  "sequence.format": edit("set_sequence", ["width", "height"]),
  "sequence.background": edit("set_sequence", ["background"]),
  "track.rename": edit("set_track", ["name"]),
  "track.mute": edit("set_track", ["muted"]),
  "track.hide": edit("set_track", ["hidden"]),
  "track.lock": edit("set_track", ["locked"]),
  "track.delete": edit("remove_track", ["track", "with_clips"]),
  "track.target": exempt("view", "the target track for paste/insert; ops take track explicitly"),
  "story.scene_drag": edit("reorder_scene", ["scene", "before"]),
  "story.chapter_drag": edit("reorder_chapter", ["chapter", "before"]),
  "story.add_scene": edit("split_scene", ["at"]),
  "story.auto_scenes": edit("scenes_from_clips", []),
  "bin.import": cap("media_upload", ["name", "size", "mime"], "or media_import (URL / base64)"),
  "bin.drop_files": cap("media_upload", ["name", "size", "mime"]),
  "bin.title_presets": edit("title", ["preset", "text", "subtitle"]),
  "bin.solid": edit("add_clip", ["solid"]),
  "bin.select": exempt("selection", "pick a bin item for insert/overwrite; add_clip names the media"),
  "bin.view": exempt("view", "grid / list"),
  "bin.kind_filter": cap("media_list", ["kind"]),
  "bin.retry_download": exempt("local", "this browser's media cache"),
  "bin.offline": exempt("local", "keep files on this computer"),
  "bin.cancel_downloads": exempt("local", "this browser's media cache"),
  "viewer.source": cap("media_frame", ["media", "at"], "look into a source file"),
};

/** the editor bar, the dialogs and panels (web/editor/**), and the other pages (web/routes/**) */
export const APP_ACTIONS: Record<string, Mapping> = {
  "home.list": cap("cut_list", ["scope"]),
  "home.scope": cap("cut_list", ["scope"]),
  "home.open": cap("cut_get", ["cut"], "the editor link is cut.url"),
  "home.new_cut": cap("cut_create", ["name", "fps", "format"]),
  "editor.rename": cap("cut_update", ["name"]),
  "editor.undo": cap("cut_undo", ["batch"]),
  "editor.redo": cap("cut_undo", ["batch"]),
  "editor.presence": cap("cut_presence", [], "who is here and where their playhead is"),
  "editor.jump_to_person": exempt("playback", "moves your playhead to theirs; cut_presence gives it"),
  "editor.job_chip": cap("render_list", [], "and media_list / agent_run_list"),
  "editor.palette": exempt("view", "command palette"),
  "editor.shortcuts": exempt("view", "keyboard help"),
  "share.people_search": cap("people_search", ["query"]),
  "share.add": cap("share_set", ["people", "emails", "role"]),
  "share.change_role": cap("share_set", ["people"]),
  "share.make_owner": cap("share_set", ["people"], 'role: "owner"'),
  "share.remove": cap("share_remove", ["emails"]),
  "share.leave": cap("share_remove", ["emails"], "your own email"),
  "share.general_access": cap("share_set", ["general_access"]),
  "share.copy_link": cap("share_get", [], "url"),
  "export.start": cap("render_create", ["preset", "start", "end", "chapter"]),
  "export.list": cap("render_list", []),
  "export.cancel": cap("render_cancel", ["render"]),
  "export.download": cap("render_download", ["render"]),
  "export.copy_watch_link": cap("render_get", ["render"], "render.watch_url"),
  "versions.list": cap("version_list", []),
  "versions.open": cap("version_get", ["version"]),
  "versions.restore": cap("version_restore", ["version"]),
  "versions.activity": cap("cut_activity", []),
  "agent.model": cap("agent_ask", ["model"]),
  "agent.send": cap("agent_ask", ["prompt"]),
  "agent.starters": cap("agent_ask", ["prompt"]),
  "agent.cancel": cap("agent_run_cancel", ["run"]),
  "agent.revert": cap("agent_run_revert", ["run"]),
  "agent.thread": cap("chat_list", []),
  "agent.runs": cap("agent_run_list", []),
  "keys.list": cap("key_list", []),
  "keys.create": exempt("security", "minting a long-lived key stays a person's action in the browser (SSO); agents never create credentials"),
  "keys.revoke": cap("key_revoke", ["key"], "SSO sessions only"),
  "keys.copy_mcp_config": exempt("local", "copies a config snippet; `ocl mcp` prints it"),
  "watch.play": exempt("playback", "plays a render; render_download gets the file"),
  "watch.download": cap("render_download", ["render"]),
  "watch.copy_link": cap("render_get", ["render"], "render.watch_url"),
};

/**
 * REST endpoints (shared/protocol ENDPOINTS, plus routes outside it) -> capability. The web app
 * keeps using REST; agents use the capabilities (MCP, `ocl`).
 */
export const REST_ROUTES: Record<string, Mapping> = {
  "GET /api/health": cap("whoami", [], "server version and storage"),
  "GET /api/me": cap("whoami"),
  "GET /api/cuts": cap("cut_list"),
  "POST /api/cuts": cap("cut_create"),
  "GET /api/cuts/:id": cap("cut_get"),
  "PATCH /api/cuts/:id": cap("cut_update", ["name", "description"], "general_access: share_set"),
  "DELETE /api/cuts/:id": cap("cut_delete"),
  "GET /api/cuts/:id/members": cap("share_get"),
  "PUT /api/cuts/:id/members": cap("share_set"),
  "DELETE /api/cuts/:id/members/:email": cap("share_remove"),
  "GET /api/cuts/:id/doc": cap("cut_doc_get"),
  "PUT /api/cuts/:id/doc": cap("cut_doc_put"),
  "GET /api/cuts/:id/versions": cap("version_list"),
  "GET /api/cuts/:id/versions/:n": cap("version_get"),
  "POST /api/cuts/:id/versions/:n/restore": cap("version_restore"),
  "GET /api/people": cap("people_search"),
  "GET /api/cuts/:id/media": cap("media_list"),
  "POST /api/cuts/:id/media": cap("media_upload"),
  "PUT /api/media/:mid/content": cap("media_upload", [], "agents PUT to the signed upload_url instead"),
  "GET /api/media/:mid": cap("media_get"),
  "DELETE /api/media/:mid": cap("media_delete"),
  "GET /api/media/:mid/content": cap("media_download", ["part"], "part: original"),
  "GET /api/media/:mid/proxy": cap("media_download", ["part"], "part: proxy"),
  "GET /api/media/:mid/poster": cap("media_get", ["poster"], "or media_download part: poster"),
  "GET /api/media/:mid/thumb": cap("media_frame", ["at", "width"]),
  "GET /api/media/:mid/peaks": exempt("view", "waveform drawing data for the timeline; media_get has has_audio and length"),
  "GET /api/media/:mid/peaks.bin": exempt("view", "waveform drawing data"),
  "POST /api/cuts/:id/renders": cap("render_create"),
  "GET /api/cuts/:id/renders": cap("render_list"),
  "GET /api/renders/:rid": cap("render_get"),
  "POST /api/renders/:rid/cancel": cap("render_cancel"),
  "GET /api/renders/:rid/content": cap("render_download"),
  "GET /api/cuts/:id/frame": cap("cut_frame"),
  "POST /api/cuts/:id/agent/runs": cap("agent_ask"),
  "GET /api/cuts/:id/agent/runs": cap("agent_run_list"),
  "POST /api/agent/runs/:rid/cancel": cap("agent_run_cancel"),
  "POST /api/agent/runs/:rid/revert": cap("agent_run_revert"),
  "GET /api/keys": cap("key_list"),
  "POST /api/keys": exempt("security", "key minting: browser (SSO) only, see APP_ACTIONS keys.create"),
  "DELETE /api/keys/:id": cap("key_revoke"),
  "GET /api/openapi.json": exempt("view", "the REST description for FluxBots and the catalog; MCP clients use tools/list"),
  "WS /collab": exempt("local", "the live document socket the browser edits through; cut_edit / cut_doc_put write the same doc"),
};

/** capabilities no app action maps to, with why they exist (agent ergonomics, not new features) */
export const AGENT_ONLY: Partial<Record<CapabilityName, string>> = {
  version_save: "a named checkpoint before a risky batch (the editor saves versions automatically)",
  media_import: "agents have URLs and generated bytes, not a file picker",
  media_update: "rename a bin item so it can be referred to by a clear name",
  cut_storyboard: "agents see a whole edit in one image",
  cut_doc_get: "bulk transforms in code (also the REST doc endpoint)",
  cut_doc_put: "bulk transforms in code (also the REST doc endpoint)",
  agent_run_get: "follow one run (the Agent panel shows it live)",
};
