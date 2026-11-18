/** The shape of a local CLI command (cli/commands/*.ts: not a capability) and its parsed arguments. */
import type { LocalFlagSpec } from "./local-commands";
import type { Ctx } from "./context";

export interface Args {
  flags: Record<string, string | boolean | undefined>;
  pos: string[];
}

export interface Command {
  name: string;
  /** extra lines for `--help` (serve lists what it needs) */
  details?: string;
  /** more flags than LOCAL_COMMANDS lists (none today) */
  options?: Record<string, LocalFlagSpec>;
  summary?: string;
  usage?: string;
  run(ctx: Ctx, args: Args): Promise<number | void>;
}

export function str(args: Args, name: string): string | undefined {
  const v = args.flags[name];
  return typeof v === "string" ? v : undefined;
}

export function bool(args: Args, name: string): boolean {
  return args.flags[name] === true;
}
