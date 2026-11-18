/**
 * Reverting an agent run: undo what the run changed, except what somebody changed since.
 *
 * It is the model's three-way merge (shared/model/merge.ts) with base = the doc the run left
 * (post), local = the doc before it (pre), remote = the live doc now: the local side's changes
 * (= the inverse of the run) are replayed onto the live doc with `rebaseOnto` (last-writer-wins
 * per entity field, then `repairDoc`). One refinement makes it safe to press after other people
 * kept working: an undo op is kept only for the fields whose live value is still the one the run
 * wrote. Coupled fields travel together (a clip's timing: track/start/in/out/speed/transition_in;
 * a scene's range), entities the run added are removed only if nobody changed them since, and
 * entities the run deleted come back only if nothing took their id.
 *
 * One exception to "changed since = left alone": when the run only SHIFTED a clip or a scene (a
 * ripple moved it: start, or a scene's start and end, by the same delta, nothing else) and
 * somebody then changed it (trimmed it, moved it), the shift is undone as a shift: the delta is
 * applied to the live values and the person's change rides along. Without this, reverting a
 * ripple-trim after someone trimmed a later clip would leave that clip (and its scene) where the
 * run had pulled them, overlapping what the revert restores, and the repair would drop them.
 *
 * A run that wrote several times is reverted write by write, newest first, so a human edit made
 * between two of the run's writes is never mistaken for part of the run.
 */
import { normalizeDoc } from "../../shared/model/doc";
import { diffDocs, invertOps, type Op } from "../../shared/model/ops";
import { rebaseOnto } from "../../shared/model/merge";
import type { Collection, CutDoc } from "../../shared/model/types";

type Fields = Record<string, unknown>;

const ATOMIC: Partial<Record<Collection, string[]>> = {
  clips: ["track", "start", "in", "out", "speed", "transition_in"],
  scenes: ["start", "end"],
};

/** JSON with sorted keys: the run's ops come back from Postgres `jsonb`, which reorders keys */
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return x;
    const o = x as Fields;
    const out: Fields = {};
    for (const k of Object.keys(o).sort()) out[k] = o[k];
    return out;
  });
}

const same = (a: unknown, b: unknown): boolean => a === b || stable(a) === stable(b);

function entityOf(doc: CutDoc, coll: Collection, id: string): Fields | undefined {
  return (doc[coll] as unknown as Fields[]).find((e) => e.id === id);
}

/** fields a ripple can shift (numbers moved by one delta) */
const SHIFTABLE = new Set(["start", "end"]);

/**
 * When the run's change to a coupled group was a pure shift (only start, or a scene's start and
 * end, all moved by one delta), the undo of that shift applied to the live values; else null.
 */
function groupShift(cur: Fields, op: { set: Fields; prevSet: Fields }, group: string[]): Fields | null {
  const keys = group.filter((k) => k in op.set);
  // in an undo op, set = before the run, prevSet = as the run left it
  const changed = keys.filter((k) => !same(op.set[k], op.prevSet[k]));
  if (!changed.length || !changed.every((k) => SHIFTABLE.has(k))) return null;
  if (group.includes("end") && changed.length !== 2) return null; // a scene: one end alone is a resize
  const deltas = changed.map((k) => (typeof op.set[k] === "number" && typeof op.prevSet[k] === "number" ? (op.set[k] as number) - (op.prevSet[k] as number) : NaN));
  if (!deltas.every(Number.isFinite) || new Set(deltas).size !== 1) return null;
  const out: Fields = {};
  for (const k of changed) {
    const v = cur[k];
    if (typeof v !== "number") return null;
    out[k] = v + deltas[0];
  }
  return out;
}

/** the field patch of a set/doc undo op restricted to fields still holding the run's value */
function keepUnchanged(cur: Fields, op: { set: Fields; unset?: string[]; prevSet: Fields; prevUnset?: string[] }, group?: string[]): { set: Fields; unset: string[]; prevSet: Fields; prevUnset: string[]; dropped: number; droppedKeys: string[] } {
  // in an undo op, prevSet/prevUnset describe the doc as the run left it
  const runValue = (k: string): { has: boolean; v: unknown } => (op.prevUnset?.includes(k) ? { has: false, v: undefined } : { has: k in op.prevSet, v: op.prevSet[k] });
  const untouched = (k: string): boolean => {
    const rv = runValue(k);
    const has = Object.prototype.hasOwnProperty.call(cur, k);
    return rv.has ? has && same(cur[k], rv.v) : !has;
  };
  const keys = [...Object.keys(op.set), ...(op.unset ?? [])];
  const groupOk = !group || group.filter((k) => keys.includes(k)).every(untouched);
  const out = { set: {} as Fields, unset: [] as string[], prevSet: {} as Fields, prevUnset: [] as string[], dropped: 0, droppedKeys: [] as string[] };
  // the group changed since, but the run only shifted it: undo the shift on the live values
  const shift = group && !groupOk ? groupShift(cur, op, group) : null;
  for (const k of keys) {
    if (shift && group!.includes(k)) {
      if (k in shift) {
        out.set[k] = shift[k];
        out.prevSet[k] = cur[k];
      }
      continue; // the group's other fields: the run left them as they were, keep the live ones
    }
    const ok = group?.includes(k) ? groupOk : untouched(k);
    if (!ok) {
      out.dropped++;
      out.droppedKeys.push(k);
      continue;
    }
    if (k in op.set) out.set[k] = op.set[k];
    else out.unset.push(k);
    const rv = runValue(k);
    if (rv.has) out.prevSet[k] = rv.v;
    else out.prevUnset.push(k);
  }
  return out;
}

/** "clip", "scene", … for a collection (keptFields) */
const NOUN: Record<Collection, string> = { tracks: "track", clips: "clip", scenes: "scene", chapters: "chapter", markers: "marker" };

/**
 * undo ops (already inverted) filtered against `cur`; `kept` counts changes left alone and
 * `keptFields` names them: "clip c_ab12 start", "scene s_x end", "doc width", or the entity alone
 * ("clip c_ab12") when the run added it and it changed since, or deleted it and its id is taken.
 */
export function filterUndo(undo: readonly Op[], cur: CutDoc): { ops: Op[]; kept: number; keptFields: string[] } {
  const ops: Op[] = [];
  const keptFields: string[] = [];
  for (const op of undo) {
    switch (op.t) {
      case "remove": {
        // the run added this entity: remove it only if it is still exactly as the run left it
        const e = entityOf(cur, op.coll, op.entity.id);
        if (!e) continue;
        if (same(e, op.entity)) ops.push(op);
        else keptFields.push(`${NOUN[op.coll]} ${op.entity.id}`);
        break;
      }
      case "add": {
        // the run deleted this entity: bring it back unless its id is taken again
        if (entityOf(cur, op.coll, op.entity.id)) keptFields.push(`${NOUN[op.coll]} ${op.entity.id}`);
        else ops.push(op);
        break;
      }
      case "set": {
        const e = entityOf(cur, op.coll, op.id);
        if (!e) {
          keptFields.push(`${NOUN[op.coll]} ${op.id}`);
          continue;
        }
        const r = keepUnchanged(e, op, ATOMIC[op.coll]);
        for (const k of r.droppedKeys) keptFields.push(`${NOUN[op.coll]} ${op.id} ${k}`);
        if (Object.keys(r.set).length || r.unset.length) {
          const next: Op = { t: "set", coll: op.coll, id: op.id, set: r.set, prevSet: r.prevSet };
          if (r.unset.length) next.unset = r.unset;
          if (r.prevUnset.length) next.prevUnset = r.prevUnset;
          ops.push(next);
        }
        break;
      }
      case "doc": {
        const r = keepUnchanged(cur as unknown as Fields, op);
        for (const k of r.droppedKeys) keptFields.push(`doc ${k}`);
        if (Object.keys(r.set).length || r.unset.length) {
          const next: Op = { t: "doc", set: r.set, prevSet: r.prevSet };
          if (r.unset.length) next.unset = r.unset;
          if (r.prevUnset.length) next.prevUnset = r.prevUnset;
          ops.push(next);
        }
        break;
      }
      case "move": {
        if (entityOf(cur, op.coll, op.id)) ops.push(op);
        break;
      }
    }
  }
  return { ops, kept: keptFields.length, keptFields };
}

export interface RevertResult {
  doc: CutDoc;
  /** undo ops applied */
  reverted: number;
  /** run changes left alone because someone changed them since */
  kept: number;
  /** which: "clip c_ab12 start", "scene s_x end", "doc width" (newest write first) */
  keptFields: string[];
  /** the result is valid by the model's rules */
  ok: boolean;
}

/**
 * Revert a run's writes (`writes[i]` = the model ops of its i-th write, oldest first) on the live
 * doc `current`.
 */
export function revertWrites(current: CutDoc, writes: readonly (readonly Op[])[]): RevertResult {
  let doc = current;
  let reverted = 0;
  const keptFields: string[] = [];
  let ok = true;
  for (let i = writes.length - 1; i >= 0; i--) {
    const f = filterUndo(invertOps(writes[i]), doc);
    keptFields.push(...f.keptFields);
    if (!f.ops.length) continue;
    const m = rebaseOnto(doc, f.ops);
    reverted += f.ops.length - m.skipped.length;
    doc = m.doc;
    ok = m.ok;
  }
  return { doc, reverted, kept: keptFields.length, keptFields, ok };
}

/**
 * The model ops of each write of a run, oldest first (`edit_ops`; older runs only kept the docs
 * before and after: one write, their diff). What `revertWrites` takes.
 */
export function runWrites(row: { edit_ops?: Op[][] | null; pre_doc?: unknown; post_doc?: unknown }): Op[][] {
  if (row.edit_ops?.length) return row.edit_ops;
  if (row.pre_doc && row.post_doc) return [diffDocs(normalizeDoc(row.pre_doc), normalizeDoc(row.post_doc))];
  return [];
}
