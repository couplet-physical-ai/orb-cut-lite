/** ls, show, new, open: the cuts you can open. */
import { normalizeDoc, sequenceDuration } from "../../shared/model/doc";
import type { CutMedia } from "../../shared/model/types";
import type { Cut, CutDocResponse, CutSummary } from "../../shared/protocol/cuts";
import type { Media } from "../../shared/protocol/media";
import { timelineText } from "../../server/agent/timeline";
import { bool, str, type Command } from "../command";
import { cutUrl, isUuid, resolveCut, cutIdFromUrl } from "../context";
import { UsageError } from "../http";
import { ago, bytes, clock, table, truncate } from "../output";

const SCOPES = ["all", "mine", "shared"] as const;

export const ls: Command = {
  name: "ls",
  aliases: ["list"],
  summary: "List the cuts you can open",
  usage: "ocl ls [--scope all|mine|shared] [--json]",
  json: true,
  options: { scope: { type: "string", arg: "<scope>", help: "all (default), mine (you own), shared (shared with you)" } },
  async run(ctx, args) {
    const scope = str(args, "scope") ?? "all";
    if (!(SCOPES as readonly string[]).includes(scope)) throw new UsageError(`--scope is one of ${SCOPES.join(", ")}`);
    const cuts = await ctx.api.get<CutSummary[]>("/api/cuts", { scope });
    if (ctx.flags.json) return ctx.out.json(cuts);
    if (!cuts.length) {
      ctx.out.line(scope === "all" ? "No cuts yet. Make one with `ocl new NAME`." : `No ${scope} cuts.`);
      return;
    }
    const c = ctx.out.c;
    const rows = cuts.map((x) => [truncate(x.name, 40), x.role, clock(x.duration_frames, x.fps), ago(x.updated_at), c.dim(x.id)]);
    for (const l of table(rows, ["NAME", "ROLE", "LENGTH", "UPDATED", "ID"].map((h) => c.dim(h)))) ctx.out.line(l);
  },
};

export const show: Command = {
  name: "show",
  summary: "A cut's timeline: tracks, clips, scenes, chapters, markers",
  usage: "ocl show CUT [--json]",
  details: "CUT is an id, a unique id prefix, a cut URL or an exact name.",
  json: true,
  async run(ctx, args) {
    const { id } = await resolveCut(ctx, args.pos[0]);
    const [cut, doc, media] = await Promise.all([
      ctx.api.get<Cut>(`/api/cuts/${id}`),
      ctx.api.get<CutDocResponse>(`/api/cuts/${id}/doc`),
      ctx.api.get<Media[]>(`/api/cuts/${id}/media`).catch(() => [] as Media[]),
    ]);
    if (ctx.flags.json) return ctx.out.json({ cut, version: doc.version, doc: doc.doc, media });
    const d = normalizeDoc(doc.doc);
    const c = ctx.out.c;
    const people = cut.members.map((m) => `${m.name} (${m.role})`).join(", ");
    ctx.out.line(`${c.bold(cut.name)}  ${c.dim(cut.id)}`);
    if (cut.description) ctx.out.line(cut.description);
    ctx.out.line(c.dim(`${cutUrl(ctx, cut.id)} · you: ${cut.role} · general access: ${cut.general_access} · version ${doc.version}`));
    ctx.out.line(c.dim(`${d.width}×${d.height} @ ${d.fps} fps · ${clock(sequenceDuration(d), d.fps)} · ${people}`));
    if (media.length) {
      const total = media.reduce((s, m) => s + (m.size || 0), 0);
      const pending = media.filter((m) => m.status !== "ready").length;
      ctx.out.line(c.dim(`media: ${media.length} (${bytes(total)})${pending ? `, ${pending} not ready` : ""}`));
    }
    ctx.out.line();
    const map = new Map<string, CutMedia>(media.map((m) => [m.id, m]));
    ctx.out.line(timelineText(d, { name: cut.name, media: map, maxClips: 400 }));
  },
};

export const create: Command = {
  name: "new",
  aliases: ["create"],
  summary: "Make a new, empty cut",
  usage: 'ocl new NAME [--description TEXT] [--open] [--json]',
  json: true,
  options: {
    description: { type: "string", short: "d", arg: "<text>", help: "a description" },
    open: { type: "boolean", help: "open it in the browser" },
  },
  async run(ctx, args) {
    const name = args.pos.join(" ").trim();
    if (!name) throw new UsageError('Give the cut a name: ocl new "Launch teaser"');
    const cut = await ctx.api.post<Cut>("/api/cuts", { name, ...(str(args, "description") ? { description: str(args, "description") } : {}) });
    const url = cutUrl(ctx, cut.id);
    if (bool(args, "open")) await ctx.open(url);
    if (ctx.flags.json) return ctx.out.json(cut);
    ctx.out.line(`Created “${cut.name}”  ${cut.id}`);
    ctx.out.line(url);
  },
};

export const open: Command = {
  name: "open",
  summary: "Open the editor (or a cut) in the browser",
  usage: "ocl open [CUT]",
  async run(ctx, args) {
    const ref = args.pos[0];
    let url = ctx.url;
    if (ref) {
      const id = isUuid(ref) ? ref.toLowerCase() : (cutIdFromUrl(ref) ?? (await resolveCut(ctx, ref)).id);
      url = cutUrl(ctx, id);
    }
    // a local dev server: open it as the same person the CLI acts as
    const who = ctx.identity;
    if (who.kind === "dev") url += `?as=${encodeURIComponent(who.email)}`;
    const opened = await ctx.open(url);
    ctx.out.line(url);
    if (!opened) ctx.out.info(ctx.out.ec.dim("(couldn't start a browser: open the URL yourself)"));
  },
};
