/** tools, call, guide: the server's tool list, any tool by name with raw JSON, and the agent guide. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CAPABILITIES, REGISTRY_VERSION } from "../../shared/capabilities/index";
import { GROUP_TITLES, GROUPS, type CapabilityDef } from "../../shared/capabilities/types";
import { bool, str, type Command } from "../command";
import { extForMime, imageTarget } from "../files";
import { CliError, UsageError } from "../http";
import { resultText } from "../mcp";
import { table, truncate } from "../output";
import { packageRoot } from "../root";
import { commandTable } from "../run";
import { checkTarget } from "../transfer";
import { jsonValue } from "../values";
import { VERSION } from "../version";

/** the CLI command for each tool this ocl knows */
function commandFor(name: string): string | null {
  const e = commandTable().find((x) => x.cap.name === name);
  return e ? `ocl ${e.spec.path.join(" ")}` : null;
}

export const tools: Command = {
  name: "tools",
  async run(ctx) {
    const list = await ctx.mcp.listTools();
    const known = new Set((CAPABILITIES as readonly CapabilityDef[]).map((c) => c.name));
    const rows = list.map((t) => ({
      name: t.name,
      title: t.title ?? (t.annotations?.title as string | undefined) ?? "",
      summary: (t.description ?? "").split(/\n/)[0].replace(/\s+/g, " ").trim(),
      known: known.has(t.name),
      command: commandFor(t.name),
    }));
    const fresh = rows.filter((r) => !r.known);
    if (ctx.flags.json) return void ctx.out.json({ tools: rows, registry_version: REGISTRY_VERSION, cli_version: VERSION });
    for (const l of table(
      rows.map((r) => [r.name, r.command ?? "(new) ocl call", truncate(r.summary, 70)]),
      ["TOOL", "COMMAND", "SUMMARY"],
    ))
      ctx.out.line(l);
    if (fresh.length) ctx.out.info(ctx.out.ec.dim(`${fresh.length} tool${fresh.length === 1 ? " is" : "s are"} newer than this ocl: run ${fresh.length === 1 ? "it" : "them"} with \`ocl call TOOL '{…}'\`, or update ocl.`));
  },
};

export const callCmd: Command = {
  name: "call",
  async run(ctx, args) {
    const [name, raw, ...extra] = args.pos;
    if (!name) throw new UsageError("ocl call TOOL [ARGS_JSON|@file|-]: name the tool.", "`ocl tools` lists them.");
    if (extra.length) throw new UsageError(`ocl call takes one JSON argument; got ${args.pos.length - 1} (quote the JSON).`);
    let input: unknown = {};
    if (raw !== undefined) input = await jsonValue(raw, "ARGS_JSON", ctx.inputs);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new UsageError("ARGS_JSON must be a JSON object of the tool's arguments.", `Example: ocl call cut_get '{"cut": "Launch teaser"}'`);
    ctx.noticeFromConfig();
    const r = await ctx.mcp.callRaw(name, input as Record<string, unknown>);
    if (r.isError) {
      const { toolError } = await import("../mcp");
      // raw arguments in, the server's own words out (no CLI rewording)
      const e = toolError(name, r);
      e.fromServer = false;
      throw e;
    }
    const images = r.content.filter((c) => c.type === "image" && typeof c.data === "string");
    const out = str(args, "out");
    const files: string[] = [];
    if (images.length && out) {
      for (const [i, img] of images.entries()) {
        const path = imageTarget(out, (x) => ctx.inputs.path(x), `${name}-${i + 1}${extForMime(img.mimeType)}`, i, images.length);
        checkTarget(path, bool(args, "force"));
        await mkdir(dirname(path), { recursive: true });
        writeFileSync(path, Buffer.from(img.data!, "base64"));
        files.push(path);
      }
    }
    if (ctx.flags.json) return void ctx.out.json({ ...(r.structuredContent ?? {}), ...(files.length === 1 ? { file: files[0] } : files.length ? { files } : {}) });
    const text = resultText(r).trim();
    if (text) ctx.out.line(text);
    else if (r.structuredContent) ctx.out.line(JSON.stringify(r.structuredContent, null, 2));
    for (const f of files) ctx.out.line(f);
    if (images.length && !out) ctx.out.info(ctx.out.ec.dim(`${images.length} image${images.length === 1 ? "" : "s"} in the answer; save with -o FILE.`));
  },
};

/** where the agent guide is: docs/agents.md in the package (the release tree, or the repo) */
export function guidePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(packageRoot(env), "docs", "agents.md");
}

/** a short guide built from the registry, for a tree without docs/agents.md */
export function builtinGuide(): string {
  const L = [
    "# Use Orb Cut Lite from your agent",
    "",
    "(The full guide, docs/agents.md, is not in this install: https://orb-cut-lite.docs.exowatt.com/agents/)",
    "",
    "1. Sign in: set OCL_KEY (a personal key from <server>/settings/keys) or run `ocl login`.",
    "2. Pick a cut: `ocl ls`, then `ocl use CUT` (commands with [CUT] use it).",
    "3. Read before editing: `ocl show` (tracks, clips with ids and times).",
    "4. Edit: `ocl edit <op> …` (`ocl edit --help` lists the ops), or a batch: `ocl edit --ops ops.json --dry-run`.",
    "5. Look: `ocl storyboard`, `ocl frame 2s`. Undo: `ocl undo`.",
    "6. Export: `ocl export -o out.mp4`.",
    "",
    "Every command: `--json` for one JSON document on stdout, `--help` for flags and examples. Errors say what",
    "to do next (`hint`) and set the exit code (2 input, 3 not found, 4 denied, 5 state, 6 limit, 7 retry, 8 still running).",
    "",
  ];
  for (const g of GROUPS) {
    const rows = commandTable().filter((e) => e.cap.group === g);
    if (!rows.length) continue;
    L.push(`## ${GROUP_TITLES[g]}`, "");
    for (const e of rows) L.push(`- \`${e.spec.usage}\`: ${e.spec.summary.replace(/:\s*`ocl .*$/, "")}`);
    L.push("");
  }
  return L.join("\n");
}

export const guide: Command = {
  name: "guide",
  async run(ctx, args) {
    const path = guidePath(ctx.env);
    const has = existsSync(path);
    if (bool(args, "path")) {
      if (!has) throw new CliError(`The guide is not installed here (${path}).`, { code: "not_found", hint: "Read it online: https://orb-cut-lite.docs.exowatt.com/agents/" });
      ctx.out.line(path);
      return;
    }
    const text = has ? readFileSync(path, "utf8") : builtinGuide();
    if (ctx.flags.json) return void ctx.out.json({ path: has ? path : null, markdown: text });
    ctx.out.write(text.endsWith("\n") ? text : `${text}\n`);
  },
};
