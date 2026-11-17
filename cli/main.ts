/**
 * `orb-cut-lite` / `ocl`: the Orb Cut Lite command line. `main(argv, io)` parses the global flags
 * (anywhere on the line), dispatches to a command and returns the exit code; bin.ts runs it.
 */
import { parseArgs } from "node:util";
import type { Args, Command, OptionSpec } from "./command";
import { ask } from "./commands/ask";
import { login, logout, mcp, whoami } from "./commands/auth";
import { create, ls, open, show } from "./commands/cuts";
import { edit } from "./commands/edit";
import { exportCmd, frame } from "./commands/export";
import { serve } from "./commands/serve";
import { upload } from "./commands/upload";
import { ConfigError, DEFAULT_URL } from "./config";
import { Ctx } from "./context";
import { CliError, UsageError } from "./http";
import { processIo, type Io } from "./output";
import { VERSION } from "./version";

export const COMMANDS: Command[] = [open, login, logout, whoami, ls, show, create, upload, edit, ask, exportCmd, frame, mcp, serve];

const GLOBAL: Record<string, OptionSpec> = {
  url: { type: "string", arg: "<url>", help: `server (default ${DEFAULT_URL}; env ORB_CUT_LITE_URL)` },
  json: { type: "boolean", help: "machine-readable output" },
  as: { type: "string", arg: "<email>", help: "act as this person on a local dev server (x-dev-user)" },
  help: { type: "boolean", short: "h", help: "help" },
  version: { type: "boolean", short: "v", help: "print the version" },
};

export function findCommand(name: string): Command | undefined {
  return COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
}

function optLine(name: string, o: OptionSpec): string {
  const flag = `${o.short ? `-${o.short}, ` : "    "}--${name}${o.arg ? ` ${o.arg}` : ""}`;
  return `  ${flag.padEnd(30)} ${o.help}`;
}

export function helpText(cmd?: Command): string {
  if (cmd) {
    const lines = [`${cmd.summary}.`, "", `Usage: ${cmd.usage}`];
    if (cmd.details) lines.push("", cmd.details);
    const opts = Object.entries(cmd.options ?? {});
    if (opts.length) lines.push("", "Options:", ...opts.map(([n, o]) => optLine(n, o)));
    lines.push("", "Global:", ...Object.entries(GLOBAL).filter(([n]) => n !== "version" && (n !== "json" || cmd.json)).map(([n, o]) => optLine(n, o)));
    return lines.join("\n");
  }
  const w = Math.max(...COMMANDS.map((c) => c.name.length)) + 2;
  return [
    `orb-cut-lite (ocl) ${VERSION}: Orb Cut Lite, the collaborative, agent-driven video editor, from the terminal.`,
    "",
    "Usage: ocl <command> [args] [--url URL] [--json]",
    "",
    "Commands:",
    ...COMMANDS.map((c) => `  ${c.name.padEnd(w)}${c.summary}`),
    "",
    "Global options:",
    ...Object.entries(GLOBAL).map(([n, o]) => optLine(n, o)),
    "",
    "Start: `ocl login` (paste a key from <server>/settings/keys), then `ocl ls`. Local editor: `ocl serve`.",
    "`ocl <command> --help` for details. CUT is a cut id, unique id prefix, URL or exact name.",
  ].join("\n");
}

function parse(argv: string[], cmd: Command | undefined): { args: Args; global: { url?: string; as?: string; json: boolean; help: boolean; version: boolean } } {
  const specs: Record<string, OptionSpec> = { ...GLOBAL, ...(cmd?.options ?? {}) };
  const options = Object.fromEntries(Object.entries(specs).map(([n, o]) => [n, { type: o.type, ...(o.short ? { short: o.short } : {}), ...(o.multiple ? { multiple: true } : {}) }]));
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (err) {
    const msg = (err as Error).message.replace(/\. To specify a positional argument.*$/s, ".");
    throw new UsageError(`${msg}${cmd ? ` (ocl ${cmd.name} --help)` : " (ocl --help)"}`);
  }
  const v = parsed.values as Record<string, string | boolean | string[] | undefined>;
  const global = {
    url: typeof v.url === "string" ? v.url : undefined,
    as: typeof v.as === "string" ? v.as : undefined,
    json: v.json === true,
    help: v.help === true,
    version: v.version === true,
  };
  const flags = { ...v };
  for (const k of Object.keys(GLOBAL)) delete flags[k];
  return { args: { flags, pos: parsed.positionals }, global };
}

export async function main(argv: string[], io: Io = processIo(), fetchImpl: typeof fetch = fetch): Promise<number> {
  // the first positional names the command; flags may come before it
  const nameAt = argv.findIndex((a, i) => !a.startsWith("-") && !(i > 0 && ["--url", "--as"].includes(argv[i - 1])));
  const name = nameAt >= 0 ? argv[nameAt] : undefined;
  const cmd = name === "help" ? undefined : name ? findCommand(name) : undefined;
  const rest = nameAt >= 0 ? [...argv.slice(0, nameAt), ...argv.slice(nameAt + 1)] : argv;
  const errOut = (s: string) => io.stderr.write(`${s}\n`);
  try {
    if (name === "help") {
      const topic = rest.find((a) => !a.startsWith("-"));
      io.stdout.write(`${helpText(topic ? findCommand(topic) : undefined)}\n`);
      return 0;
    }
    if (name && !cmd) throw new UsageError(`Unknown command “${name}”. Commands: ${COMMANDS.map((c) => c.name).join(", ")} (ocl --help).`);
    const { args, global } = parse(rest, cmd);
    if (global.version) {
      io.stdout.write(`orb-cut-lite ${VERSION}\n`);
      return 0;
    }
    if (global.help || !cmd) {
      io.stdout.write(`${helpText(cmd)}\n`);
      return 0;
    }
    const ctx = new Ctx(io, { url: global.url, as: global.as, json: global.json }, fetchImpl);
    const code = await cmd.run(ctx, args);
    return typeof code === "number" ? code : 0;
  } catch (err) {
    if (err instanceof CliError) {
      errOut(`ocl: ${err.message}`);
      return err.exit;
    }
    if (err instanceof ConfigError) {
      errOut(`ocl: ${err.message}`);
      return 1;
    }
    if ((err as Error)?.name === "AbortError") {
      errOut("ocl: cancelled.");
      return 130;
    }
    errOut(`ocl: unexpected error: ${(err as Error)?.stack ?? String(err)}`);
    return 1;
  }
}
