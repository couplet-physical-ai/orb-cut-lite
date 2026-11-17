/**
 * Plain-language summaries of what changed between two docs, for collaborators' toasts
 * ("Felipe moved 3 clips") when a remote save arrives without a summary.
 */
import { diffDocs, type Op } from "./ops";
import type { CutDoc } from "./types";

const n = (k: number, one: string, many = `${one}s`) => `${k === 1 ? "a" : k} ${k === 1 ? one : many}`;

export function describeOps(ops: readonly Op[]): string {
  const counts = new Map<string, Set<string>>();
  const bump = (key: string, id: string) => {
    const s = counts.get(key) ?? new Set<string>();
    s.add(id);
    counts.set(key, s);
  };
  for (const op of ops) {
    if (op.t === "doc") {
      bump("doc", "doc");
      continue;
    }
    const noun = { clips: "clip", tracks: "track", scenes: "scene", chapters: "chapter", markers: "marker" }[op.coll];
    if (op.t === "add") bump(`added ${noun}`, op.entity.id);
    else if (op.t === "remove") bump(`deleted ${noun}`, op.entity.id);
    else if (op.t === "move") bump(`reordered ${noun}`, op.id);
    else {
      const keys = Object.keys(op.set)
        .filter((k) => !(k in op.prevSet) || JSON.stringify(op.prevSet[k]) !== JSON.stringify(op.set[k]))
        .concat(op.unset ?? []);
      if (!keys.length) continue;
      let verb = "changed";
      if (op.coll === "clips") {
        if (keys.every((k) => k === "start" || k === "track")) verb = "moved";
        else if (keys.some((k) => k === "in" || k === "out")) verb = "trimmed";
        else if (keys.includes("speed")) verb = "retimed";
      } else if (keys.includes("name") && keys.length === 1) verb = "renamed";
      else if (keys.includes("color") && keys.length === 1) verb = "recolored";
      else if (op.coll === "scenes" && keys.every((k) => k === "start" || k === "end")) verb = "adjusted";
      bump(`${verb} ${noun}`, op.id);
    }
  }
  // an entity added or deleted is not also "changed"
  const added = new Set([...counts].filter(([k]) => k.startsWith("added") || k.startsWith("deleted")).flatMap(([, s]) => [...s]));
  const parts: { text: string; size: number }[] = [];
  for (const [key, ids] of counts) {
    if (key === "doc") {
      parts.push({ text: "changed the sequence settings", size: 1 });
      continue;
    }
    const own = key.startsWith("added") || key.startsWith("deleted") ? ids : new Set([...ids].filter((id) => !added.has(id)));
    if (!own.size) continue;
    const [verb, noun] = key.split(" ");
    parts.push({ text: `${verb} ${n(own.size, noun)}`, size: own.size });
  }
  if (!parts.length) return "made changes";
  parts.sort((a, b) => b.size - a.size);
  return parts.slice(0, 2).map((p) => p.text).join(" and ") + (parts.length > 2 ? " and more" : "");
}

export function describeChange(before: CutDoc, after: CutDoc): string {
  return describeOps(diffDocs(before, after));
}
