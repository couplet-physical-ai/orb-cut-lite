/**
 * Comma lists of refs that may be names (`--clips "Hello, world"`, `--markers Beat,Drop`): the
 * values were split at their commas (cli/values.ts `CommaHold`); a value that is the exact name of a
 * clip (its name, title text or media file name), scene, chapter or marker in the cut is put back
 * whole. One `cut_get` per command, and only when some piece is not an id or a ref pattern. When the
 * cut can't be read the split stands (the server's answer then names what it could not find).
 */
import type { Ctx } from "./context";
import type { CommaHold } from "./values";

type Obj = Record<string, unknown>;

const norm = (s: unknown): string | null => (typeof s === "string" && s.trim() ? s.trim().toLowerCase() : null);
const stripExt = (s: string) => s.replace(/\.[a-z0-9]{1,5}$/i, "");

/** the names (lower case) a cut_get answer has for one kind of thing */
export function namesOf(sc: Obj, kind: CommaHold["kind"]): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => {
    const n = norm(v);
    if (n) out.add(n);
  };
  const list = (k: string) => (Array.isArray(sc[k]) ? (sc[k] as Obj[]) : []);
  if (kind === "clip") {
    for (const c of list("clips")) {
      add(c.id);
      add(c.name);
      add((c.title as Obj | null | undefined)?.text);
      add(c.media_name);
      if (typeof c.media_name === "string") add(stripExt(c.media_name));
    }
  } else {
    for (const x of list(`${kind}s`)) {
      add(x.id);
      add(x.name);
    }
  }
  return out;
}

/**
 * Put back whole every held value that names one thing in the cut (in place: `target[field]` is the
 * list the pieces went into). Returns how many were put back.
 */
export async function settleCommaHolds(ctx: Pick<Ctx, "mcp">, cut: unknown, target: Obj, holds: readonly CommaHold[]): Promise<number> {
  if (!holds.length || cut === undefined) return 0;
  let sc: Obj;
  try {
    const r = await ctx.mcp.call("cut_get", { cut, max_clips: 2000 });
    if (r.isError) return 0;
    sc = (r.structuredContent ?? {}) as Obj;
  } catch {
    return 0;
  }
  const names = new Map<CommaHold["kind"], Set<string>>();
  let n = 0;
  // later pieces first, so the earlier holds' places stay right
  for (const h of [...holds].sort((a, b) => b.at - a.at)) {
    const list = target[h.field];
    if (!Array.isArray(list)) continue;
    let set = names.get(h.kind);
    if (!set) names.set(h.kind, (set = namesOf(sc, h.kind)));
    const whole = norm(h.whole);
    if (whole && set.has(whole)) {
      list.splice(h.at, h.count, h.whole);
      n++;
    }
  }
  return n;
}
