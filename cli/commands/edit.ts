/** edit: apply a batch of edit ops to a cut's live timeline (MCP cut_edit), as you. */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { bool, type Command } from "../command";
import { readAll, resolveCut } from "../context";
import { CliError, UsageError } from "../http";
import { callTool, resultText, type ToolResult } from "../mcp";

/** `[op, …]` or `{ "ops": [op, …] }` from a JSON text */
export function parseOps(text: string, source: string): unknown[] {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (err) {
    throw new CliError(`${source} is not valid JSON: ${(err as Error).message}`);
  }
  const ops = Array.isArray(v) ? v : v && typeof v === "object" && Array.isArray((v as { ops?: unknown }).ops) ? (v as { ops: unknown[] }).ops : null;
  if (!ops) throw new CliError(`${source} must be a JSON array of ops, or {"ops": [...]}.`);
  if (!ops.length) throw new CliError(`${source} has no ops.`);
  return ops;
}

export const edit: Command = {
  name: "edit",
  summary: "Apply a batch of edit ops to a cut's timeline (atomic, live)",
  usage: "ocl edit CUT OPS.json|- [--dry-run] [--json]",
  details: [
    "OPS.json (or - for stdin) is the agent's op batch: a JSON array, or {\"ops\": [...]}, e.g.",
    '  [{"op": "title", "text": "Hello", "start": "0s", "duration": "3s"},',
    '   {"op": "trim", "clip": "Intro", "duration": "8s", "ripple": true}]',
    "Ops apply in order and atomically (all or nothing), validated by the editor's own rules, and land",
    "live for everyone in the cut as one change under your name. --dry-run describes the result without",
    "writing. The op list and fields: the cut_edit tool's schema (`ocl mcp`; docs: MCP).",
  ].join("\n"),
  json: true,
  options: { "dry-run": { type: "boolean", short: "n", help: "validate and describe; write nothing" } },
  async run(ctx, args) {
    const [cutRef, file] = args.pos;
    if (!file) throw new UsageError("ocl edit CUT OPS.json|-");
    const text = file === "-" ? await readAll(ctx.io.stdin) : await readFile(resolve(ctx.io.cwd, file), "utf8").catch(() => {
      throw new CliError(`${file}: can't read it.`);
    });
    const ops = parseOps(text, file === "-" ? "stdin" : file);
    const { id } = await resolveCut(ctx, cutRef);
    const dryRun = bool(args, "dry-run");
    const payload = { cut_id: id, ops, dry_run: dryRun, idempotency_key: `ocl-${randomUUID()}` };
    let r: ToolResult;
    try {
      r = await callTool(ctx.api, "cut_edit", payload);
    } catch (err) {
      // one retry with the same idempotency key: safe even if the first one was applied
      if (!(err instanceof CliError) || /HTTP 4\d\d|not accept|Not signed in/.test(err.message)) throw err;
      r = await callTool(ctx.api, "cut_edit", payload);
    }
    if (ctx.flags.json) {
      ctx.out.json({ ok: !r.isError, ...(r.structuredContent ?? {}), text: resultText(r) });
      return r.isError ? 1 : 0;
    }
    if (r.isError) {
      ctx.out.info(resultText(r));
      return 1;
    }
    ctx.out.line(resultText(r));
  },
};
