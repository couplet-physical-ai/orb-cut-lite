/**
 * The live side of a call: the caller's own editor state (playhead, selection: the "playhead" and
 * "@selection" refs), the cut's doc and media, and positions resolved with the shared grammar.
 */
import { resolvePosition, type RefContext } from "../../shared/capabilities/resolve";
import { normalizeDoc } from "../../shared/model/doc";
import type { CutDoc } from "../../shared/model/types";
import { mediaContext } from "../agent/edit";
import { presenceOf, readCutDoc } from "../collab";
import { callerPresence } from "./out";

/** the caller's ref context on a cut: their playhead and selection when they have it open */
export function refContext(cutId: string, email: string, media?: RefContext["media"]): RefContext {
  const p = callerPresence(presenceOf(cutId), email);
  return { playhead: p.playhead, selection: p.selection, ...(media ? { media } : {}) };
}

export async function liveDoc(cutId: string): Promise<CutDoc> {
  return normalizeDoc(await readCutDoc(cutId));
}

/** a Position input (frames, "2s", "0:02;15", "clip:Intro:end", "playhead", …) -> a frame */
export function framePosition(doc: CutDoc, input: number | string, ref: RefContext, what: string, trackId?: string | null): number {
  return resolvePosition(doc, input, { ...ref, what, trackId: trackId ?? null });
}

export { mediaContext };
