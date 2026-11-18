/**
 * `orb-cut-lite` / `ocl`: the Orb Cut Lite command line. `main(argv, io)` finds the command (the
 * longest known run of leading words: a generated capability command, `ocl edit <op>`, or a local
 * command), parses its flags and the global ones (anywhere on the line), runs it and returns the
 * exit code; bin.ts runs it. Errors print `ocl: message` + `Hint: …` on stderr (and
 * `{"error": {…}}` on stdout with --json); the exit code follows the error code
 * (shared/capabilities/errors.ts).
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { GLOBAL_FLAGS, type FlagSpec } from "../shared/capabilities/cli";
import { REGISTRY_VERSION } from "../shared/capabilities/index";
import { EXIT_CODES } from "../shared/capabilities/errors";
import { emptyGlobals, leadingWords, nearest, parseArgv, type Globals, type Parsed } from "./argv";
import type { Args, Command } from "./command";
import { login, logout, mcp } from "./commands/auth";
import { open, use } from "./commands/context";
import { redo } from "./commands/redo";
import { serve } from "./commands/serve";
import { callCmd, guide, tools } from "./commands/tools";
import { ConfigError } from "./config";
import { Ctx } from "./context";
import { editEntry, findOp, opSuggestions, parseSugar, runEdit, sugarFlags } from "./edit";
import { allCommandWords, commandHelp, editHelp, groupHelp, localHelp, mainHelp, opHelp } from "./help";
import { cliText, detailLines, scalarDetails } from "./hints";
import { CliError, UsageError } from "./http";
import { localCommand, LOCAL_COMMANDS } from "./local-commands";
import { Out, processIo, type Io } from "./output";
import { matchCommand, parseFor, prepare, runCapability } from "./run";
import { VERSION } from "./version";

export { LOCAL_COMMANDS };

const LOCAL: Record<string, Command> = { login, logout, use, open, redo, mcp, tools, call: callCmd, guide, serve };

/** global flags anywhere on the line, without failing on unknown ones (for errors before parsing) */
export function scanGlobals(argv: readonly string[]): Globals {
  const g = emptyGlobals();
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--") break;
    if (t === "--json") g.json = true;
    else if (t === "--quiet" || t === "-q") g.quiet = true;
    else if (t === "--help" || t === "-h") g.help = true;
    else if (t === "--version" || t === "-v") g.version = true;
    else if (t === "--yes" || t === "-y") g.yes = true;
    else if (t === "--url" || t === "--as") g[t.slice(2) as "url" | "as"] = argv[++i];
    else if (t.startsWith("--url=") || t.startsWith("--as=")) g[t.slice(2, t.indexOf("=")) as "url" | "as"] = t.slice(t.indexOf("=") + 1);
  }
  return g;
}

function localFlags(name: string): FlagSpec[] {
  const spec = localCommand(name);
  return (spec?.flags ?? []).map((f) => ({ name: f.name, field: null, type: f.arg ? "string" : "boolean", ...(f.short ? { short: f.short } : {}), aliases: [], required: false, help: f.help, arg: f.arg ?? "", hidden: false, fromFile: false }));
}

function argsOf(p: Parsed): Args {
  const flags: Args["flags"] = {};
  for (const [k, v] of p.values) {
    const last = v[v.length - 1];
    flags[k] = last === null ? false : last;
  }
  return { flags, pos: p.positionals };
}

function printVersion(io: Io, json: boolean): number {
  return print(io, json ? JSON.stringify({ name: "orb-cut-lite", version: VERSION, registry_version: REGISTRY_VERSION }) : `orb-cut-lite ${VERSION}`);
}

function print(io: Io, text: string): number {
  io.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  return 0;
}

/** `ocl help WORDS…` / `ocl WORDS… --help` */
async function helpFor(io: Io, words: string[]): Promise<number> {
  if (!words.length) return print(io, mainHelp());
  if (words[0] === "edit" && words[1] !== "undo") {
    const op = words[1] ? findOp(words[1]) : undefined;
    if (op) return print(io, await opHelp(op, sugarFlags(op).filter((f) => !op.flags.includes(f))));
    return print(io, editHelp(editEntry()));
  }
  const local = localCommand(words[0]);
  if (local) {
    const extra = LOCAL[words[0]]?.details;
    return print(io, extra ? `${localHelp(local)}\n\n${extra}` : localHelp(local));
  }
  const m = matchCommand(words);
  if (m) return print(io, commandHelp(m.entry));
  const g = groupHelp(words[0]);
  if (g) return print(io, g);
  throw unknownCommand(words);
}

function unknownCommand(words: string[]): UsageError {
  const said = words.slice(0, 2).join(" ");
  const near = nearest(said, allCommandWords()).concat(said !== words[0] ? nearest(words[0], allCommandWords()) : []);
  const uniq = [...new Set(near)].slice(0, 3);
  const g = groupHelp(words[0]);
  return new UsageError(
    `Unknown command “${said}”.${uniq.length ? ` Did you mean ${uniq.map((n) => `\`ocl ${n}\``).join(" or ")}?` : ""}`,
    g ? `ocl ${words[0]} has: ${g.split("\n").filter((l) => l.startsWith("  ocl ")).map((l) => l.trim().split(/\s{2,}/)[0]).join(", ")}.` : "`ocl --help` lists the commands.",
  );
}

/** print an error the way the command line promised: stderr line + hint; JSON on stdout with --json */
export function reportError(io: Io, flags: Pick<Globals, "json">, err: unknown): number {
  const out = new Out(io, flags.json);
  if (err instanceof CliError) {
    const body = err.body();
    let lines: string[] = [];
    if (err.fromServer) {
      // the server speaks MCP (tools, fields, details.X): say it in commands and flags
      const scope = err.scope ?? {};
      const shown = flags.json ? { lines: [], printed: new Set<string>() } : detailLines(body.message, body.hint, body.details, scope);
      lines = shown.lines;
      const sc = { ...scope, json: flags.json, printed: shown.printed, values: scalarDetails(body.details) };
      body.message = cliText(body.message, sc);
      if (body.hint) body.hint = cliText(body.hint, sc);
    }
    if (flags.json) out.json({ error: body });
    out.error(`ocl: ${body.message}`);
    if (body.hint) out.error(out.ec.dim(`Hint: ${body.hint}`));
    for (const l of lines) out.error(l);
    return err.exit;
  }
  if (err instanceof ConfigError) {
    const e = new CliError(err.message, { code: "invalid_input", exit: 1, hint: "Fix or delete the config file (ocl login writes a new one)." });
    return reportError(io, flags, e);
  }
  if ((err as Error)?.name === "AbortError") {
    if (flags.json) out.json({ error: { code: "cancelled", message: "Cancelled.", status: 499 } });
    out.error("ocl: cancelled.");
    return EXIT_CODES.cancelled;
  }
  if (flags.json) out.json({ error: { code: "internal", message: String((err as Error)?.message ?? err), status: 500 } });
  out.error(`ocl: unexpected error: ${(err as Error)?.stack ?? String(err)}`);
  out.error("Hint: this is a bug in ocl; report it with the command line (without keys).");
  return EXIT_CODES.error;
}

export async function main(argv: string[], io: Io = processIo(), fetchImpl: typeof fetch = fetch): Promise<number> {
  let flags: Globals = scanGlobals(argv);
  try {
    const { words, at } = leadingWords(argv);
    if (!words.length) {
      if (flags.version) return printVersion(io, flags.json);
      // only global flags (or nothing): the overview; anything else is a mistake
      const stray = argv.find((t) => t.startsWith("-") && !(t.replace(/^-+/, "").split("=")[0] in GLOBAL_FLAGS) && !["-h", "-v", "-q", "-y"].includes(t));
      if (stray) throw new UsageError(`Unknown option ${stray}: give a command first (\`ocl --help\` lists them).`);
      return print(io, mainHelp());
    }
    const first = words[0];
    const without = (n: number) => argv.filter((_, i) => !at.slice(0, n).includes(i));
    if (first === "help") return await helpFor(io, words.slice(1));

    // local commands
    if (LOCAL[first]) {
      const parsed = parseArgv(without(1), localFlags(first), `ocl ${first}`);
      flags = parsed.globals;
      if (flags.version) return printVersion(io, flags.json);
      if (flags.help) return await helpFor(io, [first]);
      const ctx = new Ctx(io, flags, fetchImpl);
      const code = await LOCAL[first].run(ctx, argsOf(parsed));
      return typeof code === "number" ? code : 0;
    }

    // ocl edit (not `ocl edit undo`): one op from flags, or a batch
    if (first === "edit" && words[1] !== "undo") {
      const rest = without(1);
      const sugar = parseSugar(rest);
      let parsed: Parsed | null = null;
      if (sugar) flags = sugar.parsed.globals;
      else {
        parsed = parseFor(editEntry(), rest);
        flags = parsed.globals;
        const unknown = unknownOp(parsed.positionals, (w) => existsSync(resolve(io.cwd, w)));
        if (unknown && !flags.help) throw new UsageError(`Unknown edit op “${unknown}”.${opSuggestions(unknown).length ? ` Did you mean ${opSuggestions(unknown).join(" or ")}?` : ""}`, "`ocl edit --help` lists the ops; a batch file is OPS.json or - (stdin).");
      }
      if (flags.version) return printVersion(io, flags.json);
      if (flags.help) return await helpFor(io, sugar ? ["edit", sugar.op.name] : ["edit"]);
      const ctx = new Ctx(io, flags, fetchImpl);
      return await runEdit(ctx, rest, parsed, sugar);
    }

    // generated capability commands
    const m = matchCommand(words);
    if (!m) {
      const g = groupHelp(first);
      if (g && words.length === 1) {
        if (flags.json) throw new UsageError(`ocl ${first} needs a command: ${g.split("\n").filter((l) => l.startsWith("  ocl ")).map((l) => l.trim().split(/\s{2,}/)[0]).join(", ")}.`);
        return print(io, g);
      }
      throw unknownCommand(words);
    }
    // `ocl media uplod x`: a near miss of a sibling verb is a typo, not an argument
    if (m.used < words.length && words.length > m.used) {
      const next = words[m.used];
      const verbs = allCommandWords().filter((w) => w.startsWith(`${words.slice(0, m.used).join(" ")} `)).map((w) => w.split(" ").slice(m.used).join(" "));
      if (!verbs.includes(next) && nearest(next, verbs).length && !/[./@:]/.test(next) && !/^[0-9a-f-]{8,}$/i.test(next)) throw unknownCommand(words.slice(0, m.used + 1));
    }
    const parsed = parseFor(m.entry, without(m.used));
    flags = parsed.globals;
    if (flags.version) return printVersion(io, flags.json);
    if (flags.help) return print(io, commandHelp(m.entry));
    const ctx = new Ctx(io, flags, fetchImpl);
    const p = await prepare(ctx, m.entry, parsed);
    return await runCapability(ctx, p);
  } catch (err) {
    return reportError(io, flags, err);
  }
}

/** a batch-mode word that is neither a file, `-` nor JSON where the op would be: a mistyped op */
function unknownOp(pos: readonly string[], exists: (w: string) => boolean): string | null {
  const isOps = (w: string) => w === "-" || /^\s*[[{@]/.test(w) || /\.json$/i.test(w) || exists(w);
  const word = (w: string) => /^[a-z][a-z_-]*$/i.test(w) && !isOps(w);
  if (pos.length === 2 && !isOps(pos[1])) {
    if (word(pos[1])) return pos[1];
    if (word(pos[0]) && opSuggestions(pos[0]).length) return pos[0];
  }
  if (pos.length === 1 && word(pos[0]) && opSuggestions(pos[0]).length) return pos[0];
  if (pos.length > 2 && word(pos[0]) && opSuggestions(pos[0]).length) return pos[0];
  return null;
}
