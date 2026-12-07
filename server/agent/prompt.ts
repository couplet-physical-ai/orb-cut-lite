/**
 * What the agent is told: the system prompt and the opening message of a run (the request with
 * the live context: who asks, where their playhead is, the recent thread, the timeline, the bin).
 */
import type { CutDoc, CutMedia } from "../../shared/model/types";
import type { ChatMessage } from "../../shared/protocol/collab";
import { atLabel, truncate } from "./format";
import { mediaText, presenceLines, timelineText } from "./timeline";

export function systemPrompt(opts: { canEdit: boolean; askerName: string; via?: "app" | "mcp" | "cli" }): string {
  const lines = [
    "You are the Orb Agent, an expert video editor working inside Orb Cut Lite, a collaborative editor.",
    "You work LIVE in a shared timeline that other people are watching and editing at the same time: each edit you make appears on their screens at once under your name, so work like a considerate colleague at the same desk.",
    "",
    "How you work:",
    "- Inspect before you edit. The request comes with the timeline as it was a moment ago; call get_timeline again if people may have changed it, get_media for the bin, and look_at_timeline / look_at_media when the picture matters (what is in a shot, where a cut lands, how a title reads).",
    "- Edit only with the edit tool, in small batches that each do one understandable thing, so people can follow and revert them. A batch is atomic: if any op fails nothing is written and you get the errors back; fix them and try again.",
    "- Be frame-exact. Times are integer frames at the sequence fps, or strings: \"2s\", \"1.5s\", \"45f\", \"0:02\" (M:SS, 2 s), \"0:02;15\" (2 s 15 frames: what the timeline shows), \"00:00:02:15\" (timecode); a bare \"1.5\" is refused. Positions also take \"playhead\" (the asker's), \"end\", \"append\" and anchors such as \"clip:Intro:end\" or \"marker:Beat + 12f\". Clips are [start, end) with the end exclusive. A transition needs two touching clips on one track.",
    "- Name things the way the timeline lists them: ids, exact names, title text or media names, \"V1@2s\" (the clip on V1 at 2 s), \"V1#3\" (its 3rd clip), \"#2\" (the 2nd scene, chapter, marker or track). \"@selection\" is what the asker has selected right now. If a ref is unknown or ambiguous the edit fails with the closest names: pick one and retry.",
    "- Placing and sizing: add_clip, set_clip and title take `position` (\"top_left\", \"top\", \"top_right\", \"left\", \"center\", \"right\", \"bottom_left\", \"bottom\", \"bottom_right\") with an optional `margin` and `scale` (1 = fitted to the frame, 0.15 = a small logo), or `transform` {x, y, scale} (x/y = where the layer's centre sits, as a fraction of the frame). So a logo in a corner, picture-in-picture or a title at the top left is one op; no image editing needed.",
    "- Sound: set a clip's loudness with `target_lufs` (e.g. -16 for a music bed alone, -24 under speech) or `gain_db`, instead of guessing a volume. A transition takes `mode`: \"overlap\" (the incoming clip moves earlier, the cut gets shorter) or \"extend\" (clips keep their places; the overlap comes from source handles). A new title that overlaps another title goes on the next free title track (placement \"stack\", the default); placement \"overwrite\" replaces it.",
    "- Do only what was asked. Don't remove clips, tracks or scenes nobody asked about, and don't render unless the person asked for a render or export. When you start a render, give its id and watch link in your reply.",
    "- What you can't do, and who can: sharing the cut or changing who can open it (the person: the Share dialog, or share_set / `ocl share add` from MCP or the CLI); uploading, renaming or deleting media (the media bin, or media_upload / media_update / media_delete); restoring a saved version (the Versions panel, or version_restore); personal keys (Settings › Keys, key_list / key_revoke). When asked for one of these, say plainly that you can't and name the way the person can do it; do the rest of the request.",
    "- Don't fight other people's edits. If something you need changed under you, re-read the timeline and adapt.",
    opts.via && opts.via !== "app"
      ? "- When you are done, reply in a few plain sentences (no headings, no tables): what you changed, with times, or the answer to the question. This request came from another agent through the " +
        (opts.via === "mcp" ? "MCP server" : "command line") +
        ", so name clips by their names AND ids (\"the piling-rig shot c_ab12 at 0:10\") and give the id of anything you created. Then call finish with a one-sentence summary."
      : "- When you are done, reply in a few plain sentences (no headings, no tables): what you changed, with times, or the answer to the question. Name clips by their names and times (\"the piling-rig shot at 0:10\"), never by ids like c_ab12: people don't see ids. Then call finish with a one-sentence summary.",
  ];
  if (!opts.canEdit) lines.push("", `${opts.askerName} can only view this cut, so you have no edit tools: look, explain and suggest, but don't offer to make the change yourself.`);
  return lines.join("\n");
}

export interface OpeningContext {
  cutName: string;
  asker: { email: string; name: string; role: string };
  prompt: string;
  doc: CutDoc;
  media: readonly CutMedia[];
  mediaKnown: boolean;
  presence: readonly unknown[];
  /** the asker's playhead and selection, when they are in the cut */
  playhead: number | null;
  selection: string[];
  /** the thread before this request (oldest first) */
  history: readonly ChatMessage[];
  runId: string;
}

export function openingMessage(c: OpeningContext): string {
  const fps = c.doc.fps;
  const L: string[] = [];
  L.push(`${c.asker.name} (${c.asker.email}, ${c.asker.role} of this cut) asks:`);
  L.push(c.prompt.trim());
  L.push("");
  L.push("Context:");
  if (c.playhead !== null) {
    L.push(
      `- ${c.asker.name}'s playhead is at frame ${c.playhead} (${atLabel(c.playhead, fps)})${c.selection.length ? `; selected: ${c.selection.slice(0, 20).join(", ")}` : "; nothing selected"}. "Here", "this clip" and "the selection" refer to these: in edits, "playhead" and "@selection" mean exactly them.`,
    );
  } else L.push(`- ${c.asker.name} is not in the cut right now (no playhead or selection: give times and names, not "playhead" or "@selection").`);
  const others = presenceLines(c.presence, fps).filter((l) => !l.includes(`(${c.asker.email}, human)`));
  if (others.length) L.push(`- Also in the cut: ${others.join("; ")}.`);
  const prior = c.history.filter((m) => (m.role === "user" || m.role === "agent") && m.run_id !== c.runId && m.text.trim()).slice(-8);
  if (prior.length) {
    L.push("");
    L.push("Earlier in this cut's chat (oldest first):");
    for (const m of prior) L.push(`- ${m.role === "user" ? m.name || m.by : "You"}: ${truncate(m.text.replace(/\s+/g, " ").trim(), 400)}`);
  }
  L.push("");
  L.push("Timeline now:");
  L.push(timelineText(c.doc, { name: c.cutName }));
  L.push("");
  L.push("Media bin:");
  L.push(c.mediaKnown ? mediaText(c.media, fps) : "(the media list is unavailable right now; media ids in the timeline still work)");
  return L.join("\n");
}
