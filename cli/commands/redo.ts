/**
 * `ocl redo [CUT]`: undo your newest undo on the cut (MCP `cut_undo` with that undo's batch id).
 *
 * An undo is an edit batch of its own ("undid “…”"), so redoing is undoing it. Which one: walking
 * your MCP/CLI batches on the cut newest first (the activity feed), skipping what is already undone
 * and the redos you already made, the first undo that is still in place; a fresh edit of yours
 * before any such undo means there is nothing to redo (a new edit ends the redo chain, as in the
 * editor). Undo batches nest their summaries ("undid “undid “…””"): an odd depth is an undo, an
 * even one a redo.
 */
import { randomUUID } from "node:crypto";
import { bool, str, type Command } from "../command";
import { CliError, UsageError } from "../http";
import { resultMessage } from "../mcp";
import { present } from "../present";
import { call } from "../run";

type Obj = Record<string, unknown>;

/** how many "undid “" a summary starts with (0: an edit, odd: an undo, even > 0: a redo) */
export function undoDepth(summary: string): number {
  return /^(?:undid “)*/.exec(summary)![0].length / "undid “".length;
}

/** the summary without the undo wrapping and the (via …) suffix: what the original edit did */
export function innerSummary(summary: string): string {
  const d = undoDepth(summary);
  let s = summary.replace(/ \(via (MCP|CLI)\)$/, "");
  s = s.slice(d * "undid “".length);
  for (let i = 0; i < d; i++) s = s.replace(/”$/, "");
  return s;
}

/**
 * The newest undo of `me` that can be redone, from activity entries (newest first): an entry,
 * "edited" (a fresh edit of theirs came first: the chain ended), "redone" (only redos and
 * undone batches before their last edit), or null (no batch of theirs in these entries).
 */
export function redoTarget(entries: readonly Obj[], me: string): Obj | "edited" | "redone" | null {
  let sawAny = false;
  for (const e of entries) {
    if (typeof e.batch_id !== "string" || String(e.by).toLowerCase() !== me) continue;
    const d = undoDepth(String(e.summary ?? ""));
    if (e.undone === true) {
      sawAny = true;
      continue;
    }
    if (d % 2 === 1) return e;
    if (d === 0) return sawAny ? "redone" : "edited";
    sawAny = true;
  }
  return null;
}

/**
 * What `ocl undo` (no --batch) undoes: the newest batch of `me` that is still in place and is
 * an edit or a redo, never a plain undo (undoing that would be a redo). So `ocl undo; ocl undo`
 * goes back two steps, like the editor.
 */
export function undoTarget(entries: readonly Obj[], me: string): Obj | null {
  for (const e of entries) {
    if (typeof e.batch_id !== "string" || String(e.by).toLowerCase() !== me || e.undone === true) continue;
    if (undoDepth(String(e.summary ?? "")) % 2 === 0) return e;
  }
  return null;
}

/** my batches on a cut, newest first (activity pages until `pick` decides) */
export async function findMine<T>(ctx: Parameters<Command["run"]>[0], cut: string, pick: (entries: readonly Obj[], me: string) => T | null): Promise<T | null> {
  const who = await call(ctx, "whoami", {});
  const me = String(who.structuredContent?.email ?? "").toLowerCase();
  const all: Obj[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const r = await call(ctx, "cut_activity", { cut, limit: 100, ...(cursor ? { cursor } : {}) });
    const sc = (r.structuredContent ?? {}) as Obj;
    all.push(...((sc.entries as Obj[] | undefined) ?? []));
    const hit = pick(all, me);
    cursor = typeof sc.next_cursor === "string" && sc.next_cursor ? sc.next_cursor : undefined;
    if (hit !== null || !cursor) return hit;
  }
  return pick(all, me);
}

export const redo: Command = {
  name: "redo",
  async run(ctx, args) {
    if (args.pos.length > 1) throw new UsageError(`ocl redo takes one CUT; got ${args.pos.length} words (quote a name with spaces).`);
    const given = args.pos[0] ?? str(args, "cut");
    const cut = given ?? ctx.needCut("ocl redo");
    const dry = bool(args, "dry-run");
    ctx.noticeFromConfig();
    const target = await findMine(ctx, cut, redoTarget);
    if (!target || typeof target === "string") {
      const why = target === "edited" ? "you edited the cut after your last undo (a new edit ends the redo chain)" : target === "redone" ? "your undos are all redone already" : "you have no undo on this cut that is still in place";
      throw new CliError(`Nothing to redo: ${why}.`, { code: "nothing_to_undo", hint: "`ocl activity` lists the batches (BATCH) and which are undone; `ocl undo --batch ID` undoes any of them, an undo included." });
    }
    const batch = String(target.batch_id);
    const what = innerSummary(String(target.summary ?? ""));
    const r = await call(ctx, "cut_undo", { cut, batch, ...(dry ? { dry_run: true } : {}), idempotency_key: `ocl-${randomUUID()}` });
    const sc = (r.structuredContent ?? {}) as Obj;
    if (ctx.flags.json) return void ctx.out.json({ ...sc, redone: what, undo_batch: batch });
    if (dry) {
      ctx.out.line(`Dry run, nothing written: would redo “${what}” (by undoing undo batch ${batch}).`);
      const more = resultMessage(r);
      if (more) ctx.out.info(ctx.out.ec.dim(more));
      return;
    }
    ctx.out.line(sc.written === false ? `Nothing changed: “${what}” is already back (everything it touched was changed since).` : `Redid “${what}”${typeof sc.batch_id === "string" ? ` (batch ${sc.batch_id})` : ""}.`);
    if (Array.isArray(sc.kept) && sc.kept.length) present(ctx, "cut_undo", { content: [{ type: "text", text: `Left alone (changed since): ${(sc.kept as string[]).join(", ")}` }] });
    if (typeof sc.batch_id === "string") ctx.out.note(ctx.out.ec.dim("Undo it again: ocl undo"));
  },
};
