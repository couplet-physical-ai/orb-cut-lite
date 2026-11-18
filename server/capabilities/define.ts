/**
 * How server handlers are written: `handler(def, fn)` binds a registry entry to its implementation
 * with the input/output types of that entry. `Resolved` holds the refs the dispatcher resolved
 * and role-checked before the handler runs (`cut`, `media`, `render`, `run`).
 */
import type { z } from "zod";
import type { CapabilityDef, CapabilityResult } from "../../shared/capabilities/types";
import type { MediaRow } from "../media/rows";
import type { RenderRow } from "../render/rows";
import type { ServerContext } from "./context";
import type { ResolvedCut } from "./resolve";

export interface Resolved {
  /** the cut of the call (its `cut` input, or the cut of its media / render / run) */
  cut?: ResolvedCut;
  media?: MediaRow;
  render?: RenderRow;
  runId?: string;
}

export type ServerHandler<I extends z.ZodObject, O extends z.ZodType> = (input: z.output<I>, ctx: ServerContext, r: Resolved) => Promise<CapabilityResult<z.output<O>>>;

export interface HandlerEntry {
  def: CapabilityDef;
  fn: (input: Record<string, unknown>, ctx: ServerContext, r: Resolved) => Promise<CapabilityResult<unknown>>;
}

export function handler<I extends z.ZodObject, O extends z.ZodType>(def: CapabilityDef<I, O>, fn: ServerHandler<I, O>): HandlerEntry {
  return { def: def as unknown as CapabilityDef, fn: fn as unknown as HandlerEntry["fn"] };
}

/** the resolved cut, or a bug (the dispatcher resolves `cut` for every tool that has one) */
export function needCut(r: Resolved): ResolvedCut {
  if (!r.cut) throw new Error("capability: no resolved cut");
  return r.cut;
}
