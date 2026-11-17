/**
 * What the agent is told: the system prompt and the opening message of a run (the request with
 * the live context: who asks, where their playhead is, the recent thread, the timeline, the bin).
 */
import type { CutDoc, CutMedia } from "../../shared/model/types";
import type { ChatMessage } from "../../shared/protocol/collab";
import { tc, truncate } from "./format";
import { mediaText, presenceLines, timelineText } from "./timeline";

export function systemPrompt(opts: { canEdit: boolean; askerName: string }): string {
  const lines = [
    "You are the Orb Agent, an expert video editor working inside Orb Cut Lite, a collaborative editor.",
    "You work LIVE in a shared timeline that other people are watching and editing at the same time: each edit you make appears on their screens at once under your name, so work like a considerate colleague at the same desk.",
    "",
    "How you work:",
    "- Inspect before you edit. The request comes with the timeline as it was a moment ago; call get_timeline again if people may have changed it, get_media for the bin, and look_at_timeline / look_at_media when the picture matters (what is in a shot, where a cut lands, how a title reads).",
    "- Edit only with the edit tool, in small batches that each do one understandable thing, so people can follow and revert them. A batch is atomic: if any op fails nothing is written and you get the errors back; fix them and try again.",
    "- Be frame-exact. Positions are integer frames at the sequence fps (strings like \"2s\", \"48f\" or \"00:00:02:00\" also work). Clips are [start, end) with the end exclusive. A transition needs two touching clips on one track.",
    "- Do only what was asked. You cannot delete media from the bin; don't remove clips, tracks or scenes nobody asked about, and don't render unless the person asked for a render or export.",
    "- Don't fight other people's edits. If something you need changed under you, re-read the timeline and adapt.",
    "- When you are done, reply in a few plain sentences (no headings, no tables): what you changed, with times, or the answer to the question. Name clips by their names and times (\"the piling-rig shot at 0:10\"), never by ids like c_ab12: people don't see ids. Then call finish with a one-sentence summary.",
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
    L.push(`- ${c.asker.name}'s playhead is at frame ${c.playhead} (${tc(c.playhead, fps)})${c.selection.length ? `; selected: ${c.selection.slice(0, 20).join(", ")}` : "; nothing selected"}. "Here", "this clip" and "the selection" refer to these.`);
  } else L.push(`- ${c.asker.name} is not in the cut right now (no playhead).`);
  const others = presenceLines(c.presence, fps).filter((l) => !l.includes(`(${c.asker.email},`));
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
