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
 * A run that wrote several times is reverted write by write, newest first, so a human edit made
 * between two of the run's writes is never mistaken for part of the run.
 */
import { invertOps, type Op } from "../../shared/model/ops";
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

/** the field patch of a set/doc undo op restricted to fields still holding the run's value */
function keepUnchanged(cur: Fields, op: { set: Fields; unset?: string[]; prevSet: Fields; prevUnset?: string[] }, group?: string[]): { set: Fields; unset: string[]; prevSet: Fields; prevUnset: string[]; dropped: number } {
  // in an undo op, prevSet/prevUnset describe the doc as the run left it
  const runValue = (k: string): { has: boolean; v: unknown } => (op.prevUnset?.includes(k) ? { has: false, v: undefined } : { has: k in op.prevSet, v: op.prevSet[k] });
  const untouched = (k: string): boolean => {
    const rv = runValue(k);
    const has = Object.prototype.hasOwnProperty.call(cur, k);
    return rv.has ? has && same(cur[k], rv.v) : !has;
  };
  const keys = [...Object.keys(op.set), ...(op.unset ?? [])];
  const groupOk = !group || group.filter((k) => keys.includes(k)).every(untouched);
  const out = { set: {} as Fields, unset: [] as string[], prevSet: {} as Fields, prevUnset: [] as string[], dropped: 0 };
  for (const k of keys) {
    const ok = group?.includes(k) ? groupOk : untouched(k);
    if (!ok) {
      out.dropped++;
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

/** undo ops (already inverted) filtered against `cur`; `kept` counts changes left alone */
export function filterUndo(undo: readonly Op[], cur: CutDoc): { ops: Op[]; kept: number } {
  const ops: Op[] = [];
  let kept = 0;
  for (const op of undo) {
    switch (op.t) {
      case "remove": {
        // the run added this entity: remove it only if it is still exactly as the run left it
        const e = entityOf(cur, op.coll, op.entity.id);
        if (!e) continue;
        if (same(e, op.entity)) ops.push(op);
        else kept++;
        break;
      }
      case "add": {
        // the run deleted this entity: bring it back unless its id is taken again
        if (entityOf(cur, op.coll, op.entity.id)) kept++;
        else ops.push(op);
        break;
      }
      case "set": {
        const e = entityOf(cur, op.coll, op.id);
        if (!e) {
          kept++;
          continue;
        }
        const r = keepUnchanged(e, op, ATOMIC[op.coll]);
        kept += r.dropped;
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
        kept += r.dropped;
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
  return { ops, kept };
}

export interface RevertResult {
  doc: CutDoc;
  /** undo ops applied */
  reverted: number;
  /** run changes left alone because someone changed them since */
  kept: number;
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
  let kept = 0;
  let ok = true;
  for (let i = writes.length - 1; i >= 0; i--) {
    const f = filterUndo(invertOps(writes[i]), doc);
    kept += f.kept;
    if (!f.ops.length) continue;
    const m = rebaseOnto(doc, f.ops);
    reverted += f.ops.length - m.skipped.length;
    doc = m.doc;
    ok = m.ok;
  }
  return { doc, reverted, kept, ok };
}
