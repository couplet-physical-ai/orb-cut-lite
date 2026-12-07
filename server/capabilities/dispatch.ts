/**
 * One call of a capability (CONTRACT §9): legacy name/argument rewrite -> strict input validation
 * (`invalid_input` with paths, valid values and the nearest field names) -> refs resolved and the
 * role checked (a cut you cannot open is `not_found`, a role too low is `forbidden`) ->
 * idempotency (persisted keys) -> the handler -> one audit line for every write -> the result, or
 * the error envelope `{error: CapabilityErrorBody}`. MCP (server/mcp.ts) and the tests call this.
 * A personal key's call on a cut shows the key's agent in that cut (presence.ts `agentVisit`).
 */
import { z } from "zod";
import { CAPABILITIES, capabilityByName, LEGACY_ARGS, LEGACY_TOOL_NAMES } from "../../shared/capabilities";
import { CapabilityError } from "../../shared/capabilities/errors";
import { nearest } from "../../shared/capabilities/resolve";
import type { CapabilityDef, CapabilityErrorBody, CapabilityResult } from "../../shared/capabilities/types";
import type { ServerContext } from "./context";
import { toCapabilityError } from "./context";
import type { HandlerEntry, Resolved } from "./define";
import { HANDLERS } from "./handlers";
import { argsHash, claimKey, releaseKey, storeResult } from "./idempotency";
import { agentVisit, type AgentVisit } from "./presence";
import { gate, resolveCut, resolveMedia, resolveRender, resolveRun } from "./resolve";

export type CallOutcome = { ok: true; name: string; result: CapabilityResult<unknown> } | { ok: false; name: string; error: CapabilityErrorBody };

const BY_NAME = new Map<string, HandlerEntry>(HANDLERS.map((h) => [h.def.name, h]));

/** every registry entry has a handler (tests assert it; the MCP layer lists only these) */
export function handlerFor(name: string): HandlerEntry | undefined {
  return BY_NAME.get(name);
}

export function implementedCapabilities(): CapabilityDef[] {
  return (CAPABILITIES as readonly CapabilityDef[]).filter((c) => BY_NAME.has(c.name));
}

// ---------------------------------------------------------------- input

/** rename v0.1 arguments (`cut_id` -> `cut`, per tool `frame` -> `at`, `render_id` -> `render`) */
export function rewriteLegacyArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const map: Record<string, string> = { ...LEGACY_ARGS.all, ...((LEGACY_ARGS.byTool as Record<string, Record<string, string>>)[name] ?? {}) };
  const def = capabilityByName(name);
  const fields = def ? Object.keys(def.input.shape) : [];
  const out: Record<string, unknown> = { ...args };
  for (const [old, now] of Object.entries(map)) {
    if (!(old in out) || fields.includes(old) || !fields.includes(now)) continue;
    if (now in out) throw new CapabilityError("invalid_input", `Give ${now} only (${old} is its old name).`, { details: { errors: [{ path: old, message: `old name of ${now}; pass ${now} alone` }] } });
    out[now] = out[old];
    delete out[old];
  }
  return out;
}

function expectedOf(schema: z.ZodType | undefined): string | undefined {
  if (!schema) return undefined;
  try {
    const j = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as { type?: string; anyOf?: { type?: string }[]; enum?: unknown[] };
    if (j.enum) return j.enum.map((v) => JSON.stringify(v)).join(" | ");
    if (j.type) return j.type;
    if (j.anyOf) return j.anyOf.map((x) => x.type ?? "?").join(" | ");
  } catch {
    /* no hint */
  }
  return undefined;
}

/** zod issues as details.errors: path, message, expected, valid values, nearest field names */
export function inputErrors(def: CapabilityDef, error: z.ZodError): { path: string; message: string; expected?: string; valid?: unknown[]; nearest?: string[] }[] {
  const shape = def.input.shape as Record<string, z.ZodType>;
  const fields = Object.keys(shape);
  const out: { path: string; message: string; expected?: string; valid?: unknown[]; nearest?: string[] }[] = [];
  for (const issue of error.issues.slice(0, 12)) {
    const path = issue.path.map(String).join(".");
    if (issue.code === "unrecognized_keys") {
      for (const k of issue.keys) {
        const at = path ? `${path}.${k}` : k;
        const near = path ? [] : nearest(k, fields, 3);
        out.push({ path: at, message: `unknown field ${k}${near.length ? `; did you mean ${near.join(" or ")}?` : ""}`, ...(near.length ? { nearest: near } : {}), ...(!path ? { valid: fields } : {}) });
      }
      continue;
    }
    const e: { path: string; message: string; expected?: string; valid?: unknown[] } = { path, message: `${path ? `${path}: ` : ""}${issue.message}` };
    if (issue.code === "invalid_value" && "values" in issue) e.valid = (issue as { values: unknown[] }).values;
    const top = issue.path[0];
    if (issue.path.length === 1 && typeof top === "string") {
      const exp = expectedOf(shape[top]);
      if (exp) e.expected = exp;
    }
    out.push(e);
  }
  return out;
}

/** cut_edit: per-op problems are reported by the batch (`invalid_edit` with op hints), not here */
const OPS_DEFERRED = new Set(["cut_edit"]);

function parseInput(def: CapabilityDef, args: Record<string, unknown>): Record<string, unknown> {
  let schema = def.input;
  if (OPS_DEFERRED.has(def.name) && Array.isArray(args.ops)) schema = def.input.extend({ ops: z.array(z.unknown()).min(1).max(50) }) as typeof schema;
  const r = schema.safeParse(args);
  if (r.success) return r.data as Record<string, unknown>;
  const errors = inputErrors(def, r.error);
  const first = errors[0];
  throw new CapabilityError("invalid_input", first ? `${first.message}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ""}.`.replace(/\.\./g, ".") : "The arguments are not valid.", {
    hint: first?.nearest?.length ? `Did you mean ${first.nearest.join(" or ")}? The fields are: ${Object.keys(def.input.shape).join(", ")}.` : `The fields are: ${Object.keys(def.input.shape).join(", ")} (tools/list has the schema).`,
    details: { errors },
  });
}

// ---------------------------------------------------------------- refs and roles

async function resolveRefs(def: CapabilityDef, input: Record<string, unknown>, ctx: ServerContext): Promise<Resolved> {
  const email = ctx.caller.email;
  const r: Resolved = {};
  if (def.role === "sso" && ctx.caller.auth === "key") throw new CapabilityError("key_cannot_manage_keys", "A personal key can't create or revoke keys; sign in to Orb Cut Lite in the browser to manage your keys.", { hint: `Manage keys in the browser at ${ctx.origin}/settings/keys.` });
  if (typeof input.cut === "string") r.cut = await resolveCut(input.cut, email);
  if (typeof input.media === "string") {
    const m = await resolveMedia(input.media, email, r.cut ?? null);
    r.media = m.media;
    r.cut = m.cut;
  }
  if (typeof input.render === "string") {
    const x = await resolveRender(input.render, email, r.cut ?? null);
    r.render = x.render;
    r.cut = x.cut;
  }
  if (typeof input.run === "string") {
    const x = await resolveRun(input.run, email, r.cut ?? null);
    r.runId = x.runId;
    r.cut = x.cut;
  }
  if (r.cut) gate(r.cut, def.role);
  return r;
}

// ---------------------------------------------------------------- audit

function audit(ctx: ServerContext, tool: string, cut: string | null, outcome: string, extra: Record<string, unknown> = {}): void {
  console.info(JSON.stringify({ audit: "capability", tool, via: ctx.via, caller: ctx.caller.email, auth: ctx.caller.auth, cut, outcome, audit_id: ctx.requestId, ...extra, at: new Date().toISOString() }));
}

// ---------------------------------------------------------------- the call

/**
 * Call capability `rawName` with `rawArgs` as `ctx.caller`. Never throws: failures come back as
 * `{ok: false, error}` (unexpected ones as `internal` with the request id, logged).
 */
export async function callCapability(rawName: string, rawArgs: unknown, ctx: ServerContext): Promise<CallOutcome> {
  const name = LEGACY_TOOL_NAMES[rawName] ?? rawName;
  const entry = BY_NAME.get(name);
  if (!entry) {
    const near = nearest(rawName, [...BY_NAME.keys()], 3);
    return { ok: false, name, error: new CapabilityError("not_found", `No tool ${rawName}.${near.length ? ` Did you mean ${near.join(" or ")}?` : ""}`, { hint: "tools/list lists every tool.", details: { kind: "tool", ref: rawName, nearest: near } }).body };
  }
  const def = entry.def;
  const write = !def.annotations.readOnly;
  let cutId: string | null = null;
  let scope: string | null = null;
  let key: string | null = null;
  let visit: AgentVisit | null = null;
  try {
    if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) throw new CapabilityError("invalid_input", "The arguments must be a JSON object.");
    const args = rewriteLegacyArgs(name, (rawArgs ?? {}) as Record<string, unknown>);
    const input = parseInput(def, args);
    const resolved = await resolveRefs(def, input, ctx);
    cutId = resolved.cut?.id ?? null;
    const dry = input.dry_run === true;
    if (cutId) visit = agentVisit(ctx, cutId, name, { write, dry });
    if (typeof input.idempotency_key === "string" && !dry) {
      scope = `${ctx.caller.email.toLowerCase()}|${name}|${cutId ?? ""}`;
      key = input.idempotency_key;
      const claim = await claimKey<CapabilityResult<unknown>>(scope, key, argsHash(input));
      if (claim.kind === "replay") {
        audit(ctx, name, cutId, "replayed");
        visit?.done(null); // a replay changed nothing now: the agent stays where it is
        return { ok: true, name, result: replayed(claim.result) };
      }
    }
    const result = withPaging(tidy(await entry.fn(input, ctx, resolved)), input);
    checkOutput(def, result);
    if (scope && key) await storeResult(scope, key, { ...result, images: undefined });
    if (write) audit(ctx, name, cutId, dry ? "dry_run" : "ok", batchOf(result));
    visit?.done(result);
    return { ok: true, name, result };
  } catch (err) {
    if (scope && key) await releaseKey(scope, key);
    const e = withOrigin(await toCapabilityError(err, ctx.requestId), ctx.origin);
    if (e.body.code === "internal") console.error(`[capability] ${name} failed (request ${ctx.requestId}):`, err);
    if (write) audit(ctx, name, cutId, `error:${e.body.code}`);
    return { ok: false, name, error: e.body };
  } finally {
    visit?.done(null); // no-op after done(result); never leaves the agent in flight
  }
}

/**
 * An idempotent replay: the first call's stored result, marked `replayed: true` in data and said
 * in the text, so a caller never mistakes it for a second change.
 */
export function replayed(r: CapabilityResult<unknown>): CapabilityResult<unknown> {
  const data = r.data && typeof r.data === "object" && !Array.isArray(r.data) ? { ...(r.data as Record<string, unknown>), replayed: true } : r.data;
  const note = "Replayed: this idempotency_key already did that; the answer is the first call's and nothing changed now.";
  return { ...r, data, message: r.message.includes("Replayed:") ? r.message : `${r.message} ${note}` };
}

/** the one-line message ends sentences with one period: a summary that already had one never prints "done.." (text, which may quote people, is left alone) */
export function tidy(r: CapabilityResult<unknown>): CapabilityResult<unknown> {
  return { ...r, message: r.message.replace(/(?<!\.)\.\.(?=\s|$|\))/g, ".") };
}

const PAGE_NOUNS: Record<string, [string, string]> = { cuts: ["cut", "cuts"], media: ["media item", "media items"], renders: ["render", "renders"], versions: ["version", "versions"], entries: ["entry", "entries"], messages: ["message", "messages"], runs: ["agent run", "agent runs"] };

/**
 * Paged answers say the next cursor in their text too ("more: pass cursor …"), not only in data;
 * when everything fit (POLISH 13) they say so: "all 3 entries (no more pages)", or "last page: 2
 * entries (no more pages)" after a cursor.
 */
export function withPaging(r: CapabilityResult<unknown>, input?: unknown): CapabilityResult<unknown> {
  const data = r.data as Record<string, unknown> | null;
  if (!data || typeof data !== "object" || !("next_cursor" in data)) return r;
  const next = data.next_cursor;
  if (next === null) {
    const key = Object.keys(data).find((k) => Array.isArray(data[k]));
    const n = key ? (data[key] as unknown[]).length : 0;
    if (!key || !n) return r;
    const [one, many] = PAGE_NOUNS[key] ?? ["item", "items"];
    const paged = !!(input && typeof input === "object" && (input as { cursor?: unknown }).cursor);
    const line = paged ? `last page: ${n} ${n === 1 ? one : many} (no more pages)` : n === 1 ? `1 ${one} (no more pages)` : `all ${n} ${many} (no more pages)`;
    if (r.message.includes("(no more pages)") || r.text?.includes("(no more pages)")) return r;
    return { ...r, text: r.text ? `${r.text}\n${line}` : line };
  }
  if (typeof next !== "string" || !next) return r;
  const line = `more: pass cursor ${next}`;
  if (r.message.includes(line) || r.text?.includes(line)) return r;
  return { ...r, text: r.text ? `${r.text}\n${line}` : line };
}

/** hints written before the origin is known say "<server>": the real address instead */
export function withOrigin(e: CapabilityError, origin: string): CapabilityError {
  const b = e.body as { message: string; hint?: string };
  if (b.hint?.includes("<server>")) b.hint = b.hint.replaceAll("<server>", origin);
  if (b.message.includes("<server>")) b.message = b.message.replaceAll("<server>", origin);
  return e;
}

function batchOf(result: CapabilityResult<unknown>): Record<string, unknown> {
  const d = result.data as { batch_id?: unknown } | null;
  return d && typeof d.batch_id === "string" ? { batch_id: d.batch_id } : {};
}

/** the result must match the registry's output (MCP clients validate structuredContent) */
function checkOutput(def: CapabilityDef, result: CapabilityResult<unknown>): void {
  const r = def.output.safeParse(result.data);
  if (r.success) return;
  const where = r.error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".")}: ${i.message}`)
    .join("; ");
  console.error(`[capability] ${def.name}: output does not match the registry: ${where}`);
  if (process.env.VITEST || process.env.NODE_ENV === "test") throw new Error(`${def.name} output does not match the registry: ${where}`);
}
