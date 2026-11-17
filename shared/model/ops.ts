/**
 * The op log. Every edit to a doc is a list of primitive ops on its entity collections — add,
 * remove, set (a field patch), move (reorder) — plus `doc` for top-level fields. Each op carries
 * what it replaced, so its inverse is exact (undo/redo), and each op addresses an entity by id,
 * so a list of ops can be replayed on a *different* doc (rebase onto a remote doc after a 409):
 * replay is last-writer-wins per entity field, and ops whose entity is gone are skipped.
 *
 * Docs are immutable: applying ops returns a new doc that shares every untouched entity.
 * The edit builders (move, trim, split, ripple, scenes, chapters…) live in `edits.ts` and are
 * re-exported here.
 */
import type { Collection, CutDoc, Entity } from "./types";

export const COLLECTIONS: Collection[] = ["tracks", "clips", "scenes", "chapters", "markers"];

type Fields = Record<string, unknown>;

export type Op =
  | { t: "add"; coll: Collection; entity: Entity; index: number }
  | { t: "remove"; coll: Collection; entity: Entity; index: number }
  | { t: "set"; coll: Collection; id: string; set: Fields; unset?: string[]; prevSet: Fields; prevUnset?: string[] }
  | { t: "move"; coll: Collection; id: string; from: number; to: number }
  | { t: "doc"; set: Fields; unset?: string[]; prevSet: Fields; prevUnset?: string[] };

/** a user-level edit: what the undo menu and the save summary call it, and its ops */
export interface Edit {
  /** semantic op name, e.g. `clip.move`, `scene.split`, `chapter.group` */
  kind: string;
  /** imperative, for menus: "Move 3 clips" (Undo Move 3 clips) */
  label: string;
  /** past tense, for save summaries and collaborators' toasts: "moved 3 clips" */
  summary: string;
  ops: Op[];
  /** consecutive edits with the same key within the coalesce window merge into one undo step */
  coalesce?: string;
  /** entities to select after the edit (the bay applies this) */
  select?: { clips?: string[]; scenes?: string[]; chapters?: string[] };
  at?: number;
}

export class OpError extends Error {}

export type ApplyMode = "strict" | "tolerant";

/** Mutable working copy used to apply many ops with one array copy per touched collection. */
export class Working {
  private base: CutDoc;
  private colls: Partial<Record<Collection, Entity[]>> = {};
  private idx: Partial<Record<Collection, Map<string, number> | null>> = {};
  private top: Fields | null = null;
  private cached: CutDoc | null = null;

  constructor(doc: CutDoc) {
    this.base = doc;
    this.cached = doc;
  }

  read(coll: Collection): Entity[] {
    return (this.colls[coll] ?? (this.base[coll] as Entity[])) as Entity[];
  }

  private write(coll: Collection): Entity[] {
    let a = this.colls[coll];
    if (!a) {
      a = [...(this.base[coll] as Entity[])];
      this.colls[coll] = a;
    }
    this.cached = null;
    return a;
  }

  indexOf(coll: Collection, id: string): number {
    let m = this.idx[coll];
    if (!m) {
      m = new Map();
      const a = this.read(coll);
      for (let i = 0; i < a.length; i++) m.set(a[i].id, i);
      this.idx[coll] = m;
    }
    return m.get(id) ?? -1;
  }

  get(coll: Collection, id: string): Entity | undefined {
    const i = this.indexOf(coll, id);
    return i < 0 ? undefined : this.read(coll)[i];
  }

  insert(coll: Collection, entity: Entity, index: number): void {
    const a = this.write(coll);
    a.splice(Math.max(0, Math.min(index, a.length)), 0, entity);
    this.idx[coll] = null;
  }

  replace(coll: Collection, i: number, entity: Entity): void {
    const a = this.write(coll);
    a[i] = entity;
    // ids never change through replace, the index stays valid
  }

  removeAt(coll: Collection, i: number): Entity {
    const a = this.write(coll);
    const [e] = a.splice(i, 1);
    this.idx[coll] = null;
    return e;
  }

  moveTo(coll: Collection, from: number, to: number): void {
    const a = this.write(coll);
    const [e] = a.splice(from, 1);
    a.splice(Math.max(0, Math.min(to, a.length)), 0, e);
    this.idx[coll] = null;
  }

  readTop(): Fields {
    return (this.top ?? this.base) as unknown as Fields;
  }

  writeTop(set: Fields, unset?: string[]): void {
    const t: Fields = { ...(this.top ?? (this.base as unknown as Fields)) };
    for (const k of unset ?? []) delete t[k];
    Object.assign(t, set);
    this.top = t;
    this.cached = null;
  }

  result(): CutDoc {
    if (this.cached) return this.cached;
    const out = { ...((this.top ?? this.base) as unknown as CutDoc) } as CutDoc;
    for (const c of COLLECTIONS) {
      const a = this.colls[c];
      if (a) (out as unknown as Record<string, unknown>)[c] = a;
      else (out as unknown as Record<string, unknown>)[c] = this.base[c];
    }
    this.cached = out;
    return out;
  }
}

function patchEntity<T extends object>(e: T, set: Fields, unset?: string[]): T {
  const n: Fields = { ...(e as Fields) };
  for (const k of unset ?? []) delete n[k];
  Object.assign(n, set);
  return n as T;
}

/** apply one op to a working copy; returns false when the op was skipped (tolerant mode) */
export function applyOpTo(w: Working, op: Op, mode: ApplyMode = "strict"): boolean {
  const fail = (msg: string) => {
    if (mode === "strict") throw new OpError(msg);
    return false;
  };
  switch (op.t) {
    case "add": {
      const i = w.indexOf(op.coll, op.entity.id);
      if (i >= 0) {
        if (mode === "strict") throw new OpError(`add: ${op.coll} ${op.entity.id} already exists`);
        w.replace(op.coll, i, op.entity);
        return true;
      }
      w.insert(op.coll, op.entity, op.index);
      return true;
    }
    case "remove": {
      const i = w.indexOf(op.coll, op.entity.id);
      if (i < 0) return fail(`remove: ${op.coll} ${op.entity.id} not found`);
      w.removeAt(op.coll, i);
      return true;
    }
    case "set": {
      const i = w.indexOf(op.coll, op.id);
      if (i < 0) return fail(`set: ${op.coll} ${op.id} not found`);
      w.replace(op.coll, i, patchEntity(w.read(op.coll)[i], op.set, op.unset));
      return true;
    }
    case "move": {
      const i = w.indexOf(op.coll, op.id);
      if (i < 0) return fail(`move: ${op.coll} ${op.id} not found`);
      w.moveTo(op.coll, i, op.to);
      return true;
    }
    case "doc": {
      w.writeTop(op.set, op.unset);
      return true;
    }
  }
}

export function applyOps(doc: CutDoc, ops: readonly Op[], mode: ApplyMode = "strict"): CutDoc {
  if (!ops.length) return doc;
  const w = new Working(doc);
  for (const op of ops) applyOpTo(w, op, mode);
  return w.result();
}

export function applyOp(doc: CutDoc, op: Op, mode: ApplyMode = "strict"): CutDoc {
  return applyOps(doc, [op], mode);
}

export function invertOp(op: Op): Op {
  switch (op.t) {
    case "add":
      return { t: "remove", coll: op.coll, entity: op.entity, index: op.index };
    case "remove":
      return { t: "add", coll: op.coll, entity: op.entity, index: op.index };
    case "set":
      return { t: "set", coll: op.coll, id: op.id, set: op.prevSet, unset: op.prevUnset, prevSet: op.set, prevUnset: op.unset };
    case "move":
      return { t: "move", coll: op.coll, id: op.id, from: op.to, to: op.from };
    case "doc":
      return { t: "doc", set: op.prevSet, unset: op.prevUnset, prevSet: op.set, prevUnset: op.unset };
  }
}

export function invertOps(ops: readonly Op[]): Op[] {
  const out: Op[] = [];
  for (let i = ops.length - 1; i >= 0; i--) out.push(invertOp(ops[i]));
  return out;
}

export function applyEdit(doc: CutDoc, edit: Edit, mode: ApplyMode = "strict"): CutDoc {
  return applyOps(doc, edit.ops, mode);
}

export function invertEdit(edit: Edit): Edit {
  return { ...edit, ops: invertOps(edit.ops) };
}

// ---------------------------------------------------------------- building ops

const same = (a: unknown, b: unknown): boolean => a === b || (typeof a === "object" && a !== null && typeof b === "object" && b !== null && JSON.stringify(a) === JSON.stringify(b));

/**
 * A field patch for an entity: `undefined` values delete the key. Returns null when the patch
 * changes nothing.
 */
export function makeSet(coll: Collection, entity: Entity, patch: Fields, keepSame = false): Op | null {
  const set: Fields = {};
  const unset: string[] = [];
  const prevSet: Fields = {};
  const prevUnset: string[] = [];
  const e = entity as unknown as Fields;
  for (const [k, v] of Object.entries(patch)) {
    if (k === "id") continue;
    const had = Object.prototype.hasOwnProperty.call(e, k);
    if (v === undefined) {
      if (!had) continue;
      unset.push(k);
      prevSet[k] = e[k];
    } else {
      if (had && same(e[k], v) && !keepSame) continue;
      set[k] = v;
      if (had) prevSet[k] = e[k];
      else prevUnset.push(k);
    }
  }
  if (!Object.keys(set).length && !unset.length) return null;
  if (keepSame && !unset.length && Object.keys(set).every((k) => same(e[k], set[k]) && Object.prototype.hasOwnProperty.call(e, k))) return null;
  const op: Op = { t: "set", coll, id: entity.id, set, prevSet };
  if (unset.length) op.unset = unset;
  if (prevUnset.length) op.prevUnset = prevUnset;
  return op;
}

/**
 * A draft accumulates ops against a working doc so an edit can be built in steps that each see
 * the state the previous ones left (split, then shift, then add…).
 */
export class Draft {
  readonly ops: Op[] = [];
  private w: Working;
  readonly start: CutDoc;

  constructor(doc: CutDoc) {
    this.start = doc;
    this.w = new Working(doc);
  }

  get doc(): CutDoc {
    return this.w.result();
  }

  list<C extends Collection>(coll: C): CutDoc[C] {
    return this.w.read(coll) as CutDoc[C];
  }

  get<C extends Collection>(coll: C, id: string): CutDoc[C][number] | undefined {
    return this.w.get(coll, id) as CutDoc[C][number] | undefined;
  }

  private push(op: Op): void {
    applyOpTo(this.w, op, "strict");
    this.ops.push(op);
  }

  add<C extends Collection>(coll: C, entity: CutDoc[C][number], index?: number): void {
    const n = this.w.read(coll).length;
    this.push({ t: "add", coll, entity, index: index === undefined ? n : Math.max(0, Math.min(index, n)) });
  }

  remove(coll: Collection, id: string): void {
    const i = this.w.indexOf(coll, id);
    if (i < 0) return;
    this.push({ t: "remove", coll, entity: this.w.read(coll)[i], index: i });
  }

  set<C extends Collection>(coll: C, id: string, patch: Partial<Record<keyof CutDoc[C][number], unknown>> & Fields): void {
    const e = this.w.get(coll, id);
    if (!e) return;
    const op = makeSet(coll, e, patch);
    if (op) this.push(op);
  }

  move(coll: Collection, id: string, to: number): void {
    const from = this.w.indexOf(coll, id);
    if (from < 0) return;
    const n = this.w.read(coll).length;
    const t = Math.max(0, Math.min(to, n - 1));
    if (t === from) return;
    this.push({ t: "move", coll, id, from, to: t });
  }

  setDoc(patch: Fields): void {
    const top = this.w.readTop();
    const set: Fields = {};
    const unset: string[] = [];
    const prevSet: Fields = {};
    const prevUnset: string[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if ((COLLECTIONS as string[]).includes(k)) continue;
      const had = Object.prototype.hasOwnProperty.call(top, k);
      if (v === undefined) {
        if (!had) continue;
        unset.push(k);
        prevSet[k] = top[k];
      } else {
        if (had && same(top[k], v)) continue;
        set[k] = v;
        if (had) prevSet[k] = top[k];
        else prevUnset.push(k);
      }
    }
    if (!Object.keys(set).length && !unset.length) return;
    const op: Op = { t: "doc", set, prevSet };
    if (unset.length) op.unset = unset;
    if (prevUnset.length) op.prevUnset = prevUnset;
    this.push(op);
  }

  finish(kind: string, label: string, summary: string, extra: Partial<Edit> = {}): Edit | null {
    if (!this.ops.length) return null;
    return { kind, label, summary, ops: this.ops, ...extra };
  }
}

// ---------------------------------------------------------------- diff, rebase, merge

function entityMap(list: readonly Entity[]): Map<string, Entity> {
  const m = new Map<string, Entity>();
  for (const e of list) m.set(e.id, e);
  return m;
}

/**
 * Ops that turn `a` into `b` (entity-level). Clip/scene/chapter/marker order is not semantic
 * (scenes are re-sorted by `repairDoc`), track order is: tracks get move ops.
 */
/** fields that only make sense together (timing of a clip, the range of a scene) */
const ATOMIC: Partial<Record<Collection, string[]>> = {
  clips: ["track", "start", "in", "out", "speed", "transition_in"],
  scenes: ["start", "end"],
};

export function diffDocs(a: CutDoc, b: CutDoc): Op[] {
  const w = new Working(a);
  const ops: Op[] = [];
  const push = (op: Op) => {
    applyOpTo(w, op, "strict");
    ops.push(op);
  };
  // top-level fields
  {
    const ta = a as unknown as Fields;
    const tb = b as unknown as Fields;
    const set: Fields = {};
    const unset: string[] = [];
    const prevSet: Fields = {};
    const prevUnset: string[] = [];
    for (const k of new Set([...Object.keys(ta), ...Object.keys(tb)])) {
      if ((COLLECTIONS as string[]).includes(k)) continue;
      const ha = k in ta;
      const hb = k in tb;
      if (ha && hb && same(ta[k], tb[k])) continue;
      if (hb) {
        set[k] = tb[k];
        if (ha) prevSet[k] = ta[k];
        else prevUnset.push(k);
      } else {
        unset.push(k);
        prevSet[k] = ta[k];
      }
    }
    if (Object.keys(set).length || unset.length) {
      const op: Op = { t: "doc", set, prevSet };
      if (unset.length) op.unset = unset;
      if (prevUnset.length) op.prevUnset = prevUnset;
      push(op);
    }
  }
  for (const coll of COLLECTIONS) {
    const la = a[coll] as Entity[];
    const lb = b[coll] as Entity[];
    const mb = entityMap(lb);
    const ma = entityMap(la);
    // removals (from the end so recorded indices stay valid on replay)
    for (let i = la.length - 1; i >= 0; i--) {
      if (!mb.has(la[i].id)) push({ t: "remove", coll, entity: la[i], index: w.indexOf(coll, la[i].id) });
    }
    // changes
    for (const eb of lb) {
      const ea = ma.get(eb.id);
      if (!ea || ea === eb) continue;
      const patch: Fields = {};
      const fa = ea as unknown as Fields;
      const fb = eb as unknown as Fields;
      for (const k of new Set([...Object.keys(fa), ...Object.keys(fb)])) {
        if (!same(fa[k], fb[k]) || k in fa !== k in fb) patch[k] = k in fb ? fb[k] : undefined;
      }
      // coupled fields travel together, so a merge never mixes one side's in with the other's out
      const group = ATOMIC[coll];
      if (group && group.some((k) => k in patch)) for (const k of group) if (k in fb) patch[k] = fb[k];
      const op = makeSet(coll, ea, patch, true);
      if (op) push(op);
    }
    // additions, at b's index
    lb.forEach((eb, i) => {
      if (!ma.has(eb.id)) push({ t: "add", coll, entity: eb, index: i });
    });
    if (coll === "tracks") {
      lb.forEach((eb, i) => {
        const from = w.indexOf(coll, eb.id);
        if (from !== i && from >= 0) push({ t: "move", coll, id: eb.id, from, to: i });
      });
    }
  }
  return ops;
}

export interface RebaseResult {
  doc: CutDoc;
  applied: number;
  skipped: Op[];
}

/** replay ops on another doc, last-writer-wins per entity field; ops on vanished entities are skipped */
export function rebaseOps(remote: CutDoc, ops: readonly Op[]): RebaseResult {
  const w = new Working(remote);
  const skipped: Op[] = [];
  let applied = 0;
  for (const op of ops) {
    if (applyOpTo(w, op, "tolerant")) applied++;
    else skipped.push(op);
  }
  return { doc: w.result(), applied, skipped };
}

/** ops of several edits, in order */
export function editsOps(edits: readonly Edit[]): Op[] {
  return edits.flatMap((e) => e.ops);
}

// ---------------------------------------------------------------- history

export interface HistoryEntry {
  edit: Edit;
  at: number;
}

/**
 * Undo/redo stacks of edits. Pure (no framework): the bay wraps it and bumps a counter for
 * reactivity. Undo of an edit after a remote merge applies its inverse tolerantly (an entity
 * the remote removed stays removed).
 */
export class History {
  undoStack: HistoryEntry[] = [];
  redoStack: HistoryEntry[] = [];
  constructor(
    public limit = 500,
    public coalesceMs = 900,
  ) {}

  push(edit: Edit, now = Date.now()): void {
    const top = this.undoStack[this.undoStack.length - 1];
    if (top && edit.coalesce && top.edit.coalesce === edit.coalesce && now - top.at < this.coalesceMs) {
      top.edit = { ...edit, ops: [...top.edit.ops, ...edit.ops] };
      top.at = now;
    } else {
      this.undoStack.push({ edit, at: now });
      if (this.undoStack.length > this.limit) this.undoStack.shift();
    }
    this.redoStack = [];
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }
  get undoLabel(): string | null {
    return this.undoStack[this.undoStack.length - 1]?.edit.label ?? null;
  }
  get redoLabel(): string | null {
    return this.redoStack[this.redoStack.length - 1]?.edit.label ?? null;
  }

  undo(doc: CutDoc): { doc: CutDoc; edit: Edit } | null {
    const e = this.undoStack.pop();
    if (!e) return null;
    this.redoStack.push(e);
    const inv = invertEdit(e.edit);
    return { doc: applyOps(doc, inv.ops, "tolerant"), edit: inv };
  }

  redo(doc: CutDoc): { doc: CutDoc; edit: Edit } | null {
    const e = this.redoStack.pop();
    if (!e) return null;
    this.undoStack.push(e);
    return { doc: applyOps(doc, e.edit.ops, "tolerant"), edit: e.edit };
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }
}
