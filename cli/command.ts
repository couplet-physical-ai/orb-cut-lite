/** The shape of a CLI command (cli/commands/*.ts) and its parsed arguments. */
import type { Ctx } from "./context";

export interface OptionSpec {
  type: "string" | "boolean";
  short?: string;
  multiple?: boolean;
  /** shown in help: "<file>" etc. */
  arg?: string;
  help: string;
}

export interface Args {
  flags: Record<string, string | boolean | string[] | undefined>;
  pos: string[];
}

export interface Command {
  name: string;
  aliases?: string[];
  summary: string;
  /** "ocl ls [options]" */
  usage: string;
  /** extra help text (examples, notes) */
  details?: string;
  options?: Record<string, OptionSpec>;
  /** prints JSON with --json */
  json?: boolean;
  run(ctx: Ctx, args: Args): Promise<number | void>;
}

export function str(args: Args, name: string): string | undefined {
  const v = args.flags[name];
  return typeof v === "string" ? v : undefined;
}

export function bool(args: Args, name: string): boolean {
  return args.flags[name] === true;
}
