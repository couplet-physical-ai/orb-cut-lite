/** Helpers for writing registry entries: the common fields and annotation presets. */
import { z } from "zod";
import { CutRef } from "./refs";
import type { Annotations, CapabilityDef } from "./types";

/** identity with types: `capability({...})` keeps the input/output types for handlers */
export function capability<I extends z.ZodObject, O extends z.ZodType>(def: CapabilityDef<I, O>): CapabilityDef<I, O> {
  return def;
}

export const READ: Annotations = { readOnly: true, destructive: false, idempotent: true, openWorld: false };
/** adds something new (a cut, a render, a version, a run); repeating adds another */
export const ADD: Annotations = { readOnly: false, destructive: false, idempotent: false, openWorld: false };
/** sets a value; repeating changes nothing more */
export const SET: Annotations = { readOnly: false, destructive: false, idempotent: true, openWorld: false };
/** changes or removes what is there */
export const CHANGE: Annotations = { readOnly: false, destructive: true, idempotent: false, openWorld: false };
/** removes something; repeating is harmless */
export const REMOVE: Annotations = { readOnly: false, destructive: true, idempotent: true, openWorld: false };

/** the cut a tool works on */
export const cut = CutRef;

export const limit = (max = 100, def = 25) => z.number().int().min(1).max(max).optional().describe(`page size, default ${def}, max ${max}`);
export const cursor = z.string().trim().min(1).max(200).optional().describe("next_cursor from the previous page");
export const dryRun = z.boolean().optional().describe("describe the result, write nothing (default false)");
export const idempotencyKey = z
  .string()
  .trim()
  .min(8)
  .max(100)
  .optional()
  .describe("retry key (a UUID per change): a retry with the same key + arguments answers the first result");
/** server-side waits are capped at 120 s per call (proxies and MCP clients time out); call again to keep waiting */
export const waitSeconds = (max: number, what: string) => z.number().int().min(0).max(max).optional().describe(`seconds to wait for ${what} (default 0, max ${max}); call again while not done`);

/** `--out FILE` for commands that save something */
export const OUT_FLAG = { out: { type: "string" as const, short: "o", arg: "<file>", help: "where to save it (default: a name in the current directory; - writes to stdout)" } };
export const FORCE_FLAG = { force: { type: "boolean" as const, short: "f", help: "overwrite --out when it exists" } };
