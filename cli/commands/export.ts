/** export (render an MP4 and download it) and frame (one composited timeline frame as a JPEG). */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { toFrames } from "../../server/agent/format";
import { normalizeDoc } from "../../shared/model/doc";
import type { Cut, CutDocResponse } from "../../shared/protocol/cuts";
import { RENDER_DONE, type CreateRenderRequest, type Render } from "../../shared/protocol/renders";
import { bool, str, type Command } from "../command";
import { resolveCut, type Ctx } from "../context";
import { CliError, UsageError } from "../http";
import { bytes } from "../output";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** "Launch teaser: v2!" -> "launch-teaser-v2" */
export function slug(s: string): string {
  return (
    s
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "cut"
  );
}

/** a frame from "120", "2s", "48f", "00:00:02:00" at the doc's fps */
function frameArg(v: string, fps: number, what: string): number {
  const t = /^-?\d+$/.test(v.trim()) ? Number(v) : v;
  try {
    return toFrames(t, fps, what);
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

async function docOf(ctx: Ctx, id: string) {
  const r = await ctx.api.get<CutDocResponse>(`/api/cuts/${id}/doc`);
  return normalizeDoc(r.doc);
}

function target(ctx: Ctx, out: string | undefined, fallback: string, force: boolean): string {
  const path = resolve(ctx.io.cwd, out || fallback);
  if (existsSync(path) && !force && !out) throw new CliError(`${path} exists; pass --out FILE or --force to overwrite it.`);
  return path;
}

export const exportCmd: Command = {
  name: "export",
  aliases: ["render"],
  summary: "Render a cut to MP4 (frame-exact) and download it",
  usage: "ocl export CUT [--final] [--chapter C] [--start T --end T] [--out FILE] [--no-wait] [--json]",
  details: [
    "Queues a render on the server (preview by default: fast and small; --final: full quality), shows",
    "its progress (everyone in the cut sees it too) and downloads the MP4. Ctrl-C cancels the render.",
    "--chapter takes a chapter id or exact name; --start/--end take frames or times (\"2s\", \"00:00:02:00\").",
    "--no-wait queues it and prints the render id; the file stays downloadable from the app's Export panel.",
  ].join("\n"),
  json: true,
  options: {
    final: { type: "boolean", help: "full quality (default: preview)" },
    chapter: { type: "string", short: "c", arg: "<chapter>", help: "only this chapter (id or exact name)" },
    start: { type: "string", arg: "<time>", help: "range start" },
    end: { type: "string", arg: "<time>", help: "range end (exclusive)" },
    out: { type: "string", short: "o", arg: "<file>", help: "where to save the MP4 (default <cut>-<preset>.mp4)" },
    force: { type: "boolean", short: "f", help: "overwrite the default output file" },
    "no-wait": { type: "boolean", help: "queue it and return" },
  },
  async run(ctx, args) {
    const { id } = await resolveCut(ctx, args.pos[0]);
    const cut = await ctx.api.get<Cut>(`/api/cuts/${id}`);
    const preset = bool(args, "final") ? "final" : "preview";
    const req: CreateRenderRequest = { preset };
    const chapterRef = str(args, "chapter");
    let chapterName: string | null = null;
    if (chapterRef || str(args, "start") || str(args, "end")) {
      const doc = await docOf(ctx, id);
      if (chapterRef) {
        const ch = doc.chapters.find((c) => c.id === chapterRef) ?? doc.chapters.find((c) => c.name.trim().toLowerCase() === chapterRef.trim().toLowerCase());
        if (!ch) throw new CliError(`No chapter “${chapterRef}” in “${cut.name}”${doc.chapters.length ? ` (chapters: ${doc.chapters.map((c) => c.name).join(", ")})` : " (it has none)"}.`);
        req.chapter = ch.id;
        chapterName = ch.name;
      } else {
        if (str(args, "start")) req.start = frameArg(str(args, "start")!, doc.fps, "start");
        if (str(args, "end")) req.end = frameArg(str(args, "end")!, doc.fps, "end");
      }
    }
    const dest = bool(args, "no-wait") ? null : target(ctx, str(args, "out"), `${slug(cut.name)}${chapterName ? `-${slug(chapterName)}` : ""}-${preset}.mp4`, bool(args, "force"));
    let r = await ctx.api.post<Render>(`/api/cuts/${id}/renders`, req);
    if (!dest) {
      if (ctx.flags.json) return ctx.out.json(r);
      ctx.out.line(`Render ${r.id} is ${r.status} (${preset}). Watch: ${ctx.url}${r.watch_url}`);
      return;
    }

    let interrupted = false;
    const onSigint = () => {
      if (interrupted) process.exit(130);
      interrupted = true;
    };
    process.on("SIGINT", onSigint);
    const bar = ctx.out.progress(`Rendering “${cut.name}” (${preset})`);
    try {
      while (!RENDER_DONE.includes(r.status)) {
        if (interrupted) {
          bar.done();
          await ctx.api.post<Render>(`/api/renders/${r.id}/cancel`).catch(() => null);
          ctx.out.info("Cancelled the render.");
          return 130;
        }
        const p = r.progress;
        if (r.status === "queued") bar.status("queued");
        else if (p && p.total > 0) bar.status(`${p.label}${p.steps > 1 ? ` (${p.step}/${p.steps})` : ""}  ${Math.floor((100 * p.done) / p.total)}%`);
        else bar.status(p?.label ?? r.status);
        await sleep(1000);
        r = await ctx.api.get<Render>(`/api/renders/${r.id}`);
      }
    } finally {
      bar.done();
      process.off("SIGINT", onSigint);
    }
    if (r.status !== "ready") {
      if (ctx.flags.json) ctx.out.json(r);
      throw new CliError(r.status === "failed" ? `The render failed: ${r.error ?? "unknown error"}` : "The render was cancelled.");
    }
    const dl = ctx.out.progress(`Downloading ${r.size ? bytes(r.size) : ""}`.trim());
    try {
      await ctx.api.download(`/api/renders/${r.id}/content`, dest, (done, total) => dl.update(done, total || r.size || 0), { download: 1 });
    } finally {
      dl.done();
    }
    if (ctx.flags.json) return ctx.out.json({ ...r, file: dest });
    ctx.out.line(dest);
    ctx.out.info(ctx.out.ec.dim(`${r.size ? bytes(r.size) : ""}${r.width ? ` · ${r.width}×${r.height}` : ""}${r.fps ? ` @ ${r.fps} fps` : ""} · watch: ${ctx.url}${r.watch_url}`));
  },
};

export const frame: Command = {
  name: "frame",
  summary: "Save one composited timeline frame as a JPEG",
  usage: "ocl frame CUT FRAME [-o FILE] [-w WIDTH]",
  details: 'FRAME is a frame number or a time ("2s", "48f", "00:00:02:00"). Width 64-1920 px (default 1280).',
  options: {
    out: { type: "string", short: "o", arg: "<file>", help: "output file (default frame-<n>.jpg)" },
    width: { type: "string", short: "w", arg: "<px>", help: "image width (default 1280)" },
    force: { type: "boolean", short: "f", help: "overwrite the default output file" },
  },
  async run(ctx, args) {
    const [cutRef, at] = args.pos;
    if (at === undefined) throw new UsageError("ocl frame CUT FRAME [-o FILE]");
    const { id } = await resolveCut(ctx, cutRef);
    const w = Number(str(args, "width") ?? 1280);
    if (!Number.isInteger(w) || w < 64 || w > 1920) throw new UsageError("--width is 64..1920");
    const f = /^\d+$/.test(at.trim()) ? Number(at) : frameArg(at, (await docOf(ctx, id)).fps, "frame");
    const dest = target(ctx, str(args, "out"), `frame-${f}.jpg`, bool(args, "force"));
    await ctx.api.download(`/api/cuts/${id}/frame`, dest, undefined, { f, w });
    ctx.out.line(dest);
  },
};
