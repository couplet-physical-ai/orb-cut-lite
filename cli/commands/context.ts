/** use, open: the current cut, and a cut's editor link. */
import { bool, type Command } from "../command";
import { cutUrl } from "../context";
import { UsageError } from "../http";
import { isUuid } from "../positionals";
import { call } from "../run";

type Obj = Record<string, unknown>;

export const use: Command = {
  name: "use",
  async run(ctx, args) {
    if (args.pos.length > 1) throw new UsageError(`ocl use takes one CUT; got ${args.pos.length} words (quote a name with spaces).`);
    if (bool(args, "clear")) {
      if (args.pos.length) throw new UsageError("ocl use --clear takes no CUT.");
      const had = ctx.config.cuts?.[ctx.url];
      if (had) ctx.setCurrentCut(null);
      if (ctx.flags.json) return void ctx.out.json({ cut: null, source: null, cleared: !!had });
      ctx.out.line(had ? `Forgot the current cut for ${ctx.url}.` : `No current cut for ${ctx.url}.`);
      if (ctx.env.OCL_CUT?.trim()) ctx.out.info(ctx.out.ec.dim("Note: OCL_CUT is set and still picks a cut."));
      return;
    }
    if (args.pos.length) {
      const r = await call(ctx, "cut_get", { cut: args.pos[0], detail: "summary" });
      const cut = (r.structuredContent?.cut ?? {}) as Obj;
      if (typeof cut.id !== "string") throw new UsageError(`The server did not say which cut “${args.pos[0]}” is.`);
      const where = ctx.setCurrentCut(cut.id);
      if (ctx.flags.json) return void ctx.out.json({ cut, source: "config" });
      ctx.out.line(`Using “${String(cut.name)}” (${cut.id}) on ${ctx.url}.`);
      ctx.out.info(ctx.out.ec.dim(`Commands with [CUT] use it when you leave CUT out. Saved to ${where}.${ctx.env.OCL_CUT?.trim() ? " Note: OCL_CUT is set and wins over it." : ""}`));
      return;
    }
    const cur = ctx.currentCut();
    if (!cur) {
      if (ctx.flags.json) return void ctx.out.json({ cut: null, source: null });
      ctx.out.line(`No current cut for ${ctx.url}.`);
      ctx.out.info(ctx.out.ec.dim("Set one with: ocl use CUT (an id, id prefix, link or exact name; `ocl ls` lists them)."));
      return;
    }
    let cut: Obj = { id: cur.cut };
    try {
      const r = await call(ctx, "cut_get", { cut: cur.cut, detail: "summary" });
      cut = (r.structuredContent?.cut ?? cut) as Obj;
    } catch (err) {
      if (ctx.flags.json) throw err;
      ctx.out.warn(`the current cut ${cur.cut} can't be read (${(err as Error).message}).`);
    }
    if (ctx.flags.json) return void ctx.out.json({ cut, source: cur.source });
    ctx.out.line(`${String(cut.name ?? cur.cut)}  ${String(cut.id ?? cur.cut)}`);
    ctx.out.info(ctx.out.ec.dim(cur.source === "env" ? "from OCL_CUT" : `from ocl use (ocl use --clear forgets it)`));
  },
};

export const open: Command = {
  name: "open",
  async run(ctx, args) {
    if (args.pos.length > 1) throw new UsageError(`ocl open takes one CUT; got ${args.pos.length} words (quote a name with spaces).`);
    const ref = args.pos[0] ?? ctx.needCut("ocl open");
    let id = isUuid(ref) ? ref.toLowerCase() : null;
    let url = id ? cutUrl(ctx, id) : null;
    if (!url) {
      const r = await call(ctx, "cut_get", { cut: ref, detail: "summary" });
      const cut = (r.structuredContent?.cut ?? {}) as Obj;
      id = String(cut.id);
      url = typeof cut.url === "string" ? cut.url : cutUrl(ctx, id);
    }
    if (ctx.flags.json) return void ctx.out.json({ url, id });
    ctx.out.line(url);
    await ctx.open(url);
  },
};
