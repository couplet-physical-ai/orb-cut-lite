/**
 * CLI-native wording for what the server says. The server speaks MCP: its errors and texts name
 * tools (`share_get lists them`), input fields (`pass force: true`, `base_version`) and the
 * error's own details (`details.clips`). The CLI user types commands and flags, so every server
 * message and hint is rewritten from the registry (no hand-kept table):
 *
 * - a tool name becomes its command: `share_get` -> `ocl share`, `media_list kind video` ->
 *   `ocl media ls --kind video` (a field right after the tool is read as that command's flag);
 * - an op name with an underscore becomes its `ocl edit` command: `set_track` -> `ocl edit set-track`;
 * - `field: value` becomes the flag: `force: true` -> `--force`, `locked: false` -> `--no-locked`,
 *   `per: scene` -> `--per scene` (only when the field is an input of the command in scope, or of
 *   any command, and the value fits its type);
 * - a bare snake_case input field becomes its flag: `base_version` -> `--base-version`,
 *   `wait_seconds` -> `--wait` (the CLI keeps asking);
 * - `details.X` points at what the CLI printed below the error (text) or keeps the JSON path.
 *
 * Text in “curly quotes” (names people typed), URLs and `ocl …` commands are never touched.
 */
import { commandSpecs, kebab, opCommandSpecs, type FlagSpec } from "../shared/capabilities/cli";
import { CAPABILITIES } from "../shared/capabilities/index";
import type { CapabilityDef } from "../shared/capabilities/types";

type Obj = Record<string, unknown>;

interface Target {
  /** "ocl media ls" */
  command: string;
  /** its flags by input field ("style.color" too) */
  flags: Map<string, FlagSpec>;
  /** local switches the command has (wait, force, …) */
  local: Set<string>;
}

let INDEX: { tools: Map<string, Target>; ops: Map<string, Target>; fields: Map<string, FlagSpec> } | null = null;

function byField(flags: readonly FlagSpec[]): Map<string, FlagSpec> {
  const m = new Map<string, FlagSpec>();
  for (const f of flags) if (f.field !== null && !m.has(f.field)) m.set(f.field, f);
  return m;
}

function index() {
  if (INDEX) return INDEX;
  const tools = new Map<string, Target>();
  const fields = new Map<string, FlagSpec>();
  for (const cap of CAPABILITIES as readonly CapabilityDef[]) {
    const specs = commandSpecs(cap);
    if (!specs.length) continue;
    const spec = specs[0];
    tools.set(cap.name, { command: `ocl ${spec.path.join(" ")}`, flags: byField(spec.flags), local: new Set(spec.flags.filter((f) => f.field === null).map((f) => f.name)) });
    for (const f of spec.flags) if (f.field !== null && f.field !== "cut" && !fields.has(f.field)) fields.set(f.field, f);
  }
  const ops = new Map<string, Target>();
  for (const o of opCommandSpecs()) {
    if (ops.has(o.op)) continue; // the op itself comes before its CLI aliases
    ops.set(o.op, { command: `ocl edit ${o.name}`, flags: byField(o.flags), local: new Set() });
    for (const f of o.flags) if (f.field !== null && !fields.has(f.field)) fields.set(f.field, f);
  }
  INDEX = { tools, ops, fields };
  return INDEX;
}

/** the `ocl …` command for a tool name, or null (no CLI command) */
export function commandForTool(name: string): string | null {
  return index().tools.get(name)?.command ?? null;
}

export interface HintScope {
  /** the capability that answered */
  capability?: string;
  /** the edit op the message is about */
  op?: string;
  /** an `ocl edit` batch (JSON ops): op names and op fields stay JSON */
  batch?: boolean;
  /** --json: keep `details.X` paths as they are */
  json?: boolean;
  /** details keys the CLI printed under the error (text mode) */
  printed?: ReadonlySet<string>;
  /** where the CLI saved a detail (`doc` -> its file) */
  saved?: Readonly<Record<string, string>>;
  /** scalar details, said inline (`details.role` -> "role (viewer)") */
  values?: Readonly<Record<string, string>>;
}

const VALUE = String.raw`(true|false|-?\d+(?:\.\d+)?[sf]?|"[^"\n]*"|'[^'\n]*'|[a-z][a-z0-9_-]*)`;

/** does `value` (as written in a hint) fit the flag? */
function fits(f: FlagSpec, value: string): boolean {
  const quoted = /^["']/.test(value);
  const v = value.replace(/^["']|["']$/g, "");
  switch (f.type) {
    case "boolean":
      return value === "true" || value === "false";
    case "number":
      return /^-?\d+(\.\d+)?$/.test(value);
    case "enum":
      return !!f.choices?.some((c) => c === v || c === v.replace(/-/g, "_"));
    case "list":
      return quoted || !!f.choices?.some((c) => c === v || c === v.replace(/-/g, "_"));
    case "time":
      return quoted || /^-?\d/.test(value) || !!f.choices?.includes(v) || v === "end" || v === "last" || v === "latest";
    case "string":
      return quoted;
    default:
      return false;
  }
}

function flagFor(f: FlagSpec, value: string | null, local: ReadonlySet<string>): string {
  if (f.field === "wait_seconds" && local.has("wait")) return "--wait";
  if (value === null) return `--${f.name}`;
  if (f.type === "boolean") return value === "true" ? `--${f.name}` : `--no-${f.name}`;
  const shown = f.type === "enum" ? value.replace(/^["']|["']$/g, "").replace(/_/g, "-") : value;
  return `--${f.name} ${shown}`;
}

/** rewrite one stretch of plain text (no quotes, URLs or commands inside) */
function rewritePlain(text: string, scope: HintScope): string {
  const ix = index();
  let current: Target | null = (scope.op && ix.ops.get(scope.op)) || (scope.capability && ix.tools.get(scope.capability)) || null;
  const lookup = (field: string): { f: FlagSpec; local: ReadonlySet<string> } | null => {
    const own = current?.flags.get(field);
    if (own) return { f: own, local: current!.local };
    if (scope.batch) return null;
    const any = ix.fields.get(field);
    return any ? { f: any, local: field === "wait_seconds" ? new Set(["wait"]) : new Set() } : null;
  };
  const word = /([a-z][a-z0-9]*(?:_[a-z0-9]+)*)(?:(\[\])?\.[a-z_]+(?:\[\])?)*/g;
  let out = "";
  let at = 0;
  for (let m = word.exec(text); m; m = word.exec(text)) {
    const start = m.index;
    if (start < at) continue;
    const prev = text[start - 1] ?? "";
    if (/[\w./@#-]/.test(prev)) continue; // inside a path, an id or a flag
    const token = m[0];
    const name = m[1];
    const after = text.slice(start + token.length);
    let replacement: string | null = null;
    let used = token.length;
    // details.X: what the CLI printed, or the JSON path
    if (name === "details" && token.startsWith("details.")) {
      const key = token.slice("details.".length).split(/[.[]/)[0];
      if (scope.saved?.[key]) replacement = `the file ${scope.saved[key]}`;
      else if (scope.json) replacement = null;
      else if (scope.values?.[key] !== undefined && token === `details.${key}`) replacement = `${key.replace(/_/g, " ")} (${scope.values[key]})`;
      else if (scope.printed?.has(key)) replacement = `the ${key.replace(/_/g, " ")} listed below`;
      else replacement = `\`.error.${token}\` (--json)`;
    } else if (token !== name) {
      replacement = null;
    } else if (name.includes("_") || name === "whoami") {
      const tool = ix.tools.get(name);
      // "op #4 (index 3, add_clip)" names the op in the batch: it stays as it is
      const inBatchRef = /index \d+, $/.test(text.slice(0, start));
      const op = tool || scope.batch || inBatchRef ? null : ix.ops.get(name);
      if (tool || op) {
        current = (tool ?? op)!;
        const cmd = current.command;
        replacement = prev === "`" ? cmd : `\`${cmd}\``;
        // `media_list kind video`, `set_track locked: false`, `media_get with wait_seconds`
        const pair = new RegExp(String.raw`^(\s+with)?\s+([a-z][a-z0-9_]*)(:)?\s+${VALUE}`).exec(after);
        if (pair) {
          const f = current.flags.get(pair[2]);
          if (f && f.field !== "cut" && fits(f, pair[4])) {
            replacement += ` ${flagFor(f, pair[4], current.local)}`;
            used += pair[0].length;
          }
        }
        if (prev === "`" && replacement.startsWith("`")) replacement = replacement.slice(1);
      }
    }
    if (replacement === null && token === name && !(name === "details")) {
      // field: value
      const kv = new RegExp(String.raw`^:\s+${VALUE}`).exec(after);
      const hit = lookup(name);
      if (hit && hit.f.field !== "cut" && kv && fits(hit.f, kv[1])) {
        replacement = flagFor(hit.f, kv[1], hit.local);
        used += kv[0].length;
      } else if (hit && hit.f.field !== "cut" && name.includes("_")) replacement = flagFor(hit.f, null, hit.local);
      else {
        // `placement "overwrite"`: a field of the command in scope with one of its choices
        const own = current?.flags.get(name);
        const q = /^ "([a-z][a-z0-9_]*)"/.exec(after);
        if (own && q && own.type === "enum" && fits(own, q[1])) {
          replacement = flagFor(own, q[1], current!.local);
          used += q[0].length;
        }
      }
    }
    if (replacement === null) continue;
    out += text.slice(at, start) + replacement;
    at = start + used;
    word.lastIndex = at;
  }
  return out + text.slice(at);
}

/** the server's wording, for the command line (see the file comment) */
export function cliText(text: string, scope: HintScope = {}): string {
  if (!text) return text;
  // names in curly quotes, URLs, `ocl …` commands and JSON examples stay as they are
  const keep = /“[^”]*”|https?:\/\/\S+|`ocl [^`]*`|`\{[^`]*`|\{"[^}]*\}/g;
  let out = "";
  let at = 0;
  for (const m of text.matchAll(keep)) {
    out += rewritePlain(text.slice(at, m.index), scope) + m[0];
    at = m.index! + m[0].length;
  }
  return out + rewritePlain(text.slice(at), scope);
}

// ---------------------------------------------------------------- details under an error

const SKIP_DETAILS = new Set(["doc", "kind", "ref", "status", "render", "uploaded"]);

function label(o: Obj): string {
  const id = o.id ?? o.clip ?? o.email ?? "";
  const rest = o.label ?? o.name ?? o.summary ?? o.text ?? "";
  return [id, rest].map(String).filter(Boolean).join("  ");
}

/**
 * The error's details as lines for people (text mode): the per-op problems of an edit, the
 * candidates of an ambiguous name, close matches, the clips that use media, … Returns the lines
 * and the keys it showed (hints then say "listed below").
 */
export function detailLines(message: string, hint: string | undefined, details: Obj | undefined, scope: HintScope = {}): { lines: string[]; printed: Set<string> } {
  const lines: string[] = [];
  const printed = new Set<string>();
  if (!details) return { lines, printed };
  const seen = `${message}\n${hint ?? ""}`;
  for (const [key, v] of Object.entries(details)) {
    if (SKIP_DETAILS.has(key) || v === null || v === undefined) continue;
    if (key === "errors" && Array.isArray(v)) {
      const errs = v as Obj[];
      const show = errs.filter((e) => errs.length > 1 || (Array.isArray(e.nearest) && e.nearest.length) || (e.path && !seen.includes(String(e.path))) || (typeof e.hint === "string" && e.hint !== hint));
      if (!show.length) continue;
      printed.add(key);
      lines.push(errs.length > 1 ? `Problems (${errs.length}):` : "Problem:");
      for (const e of errs.slice(0, 10)) {
        const where = typeof e.index === "number" ? `op #${e.index + 1}${e.op ? ` (${String(e.op)})` : ""}` : e.path ? String(e.path) : "";
        const field = typeof e.index === "number" && e.path ? ` ${String(e.path)}` : "";
        const op = typeof e.op === "string" ? e.op : scope.op;
        lines.push(`  ${where}${field}${where ? ": " : ""}${cliText(String(e.message ?? ""), { ...scope, op })}`);
        if (Array.isArray(e.nearest) && e.nearest.length) lines.push(`    Did you mean: ${e.nearest.map(String).join(", ")}?`);
        if (typeof e.hint === "string" && e.hint && e.hint !== hint) lines.push(`    Hint: ${cliText(e.hint, { ...scope, op })}`);
      }
      if (errs.length > 10) lines.push(`  … and ${errs.length - 10} more (--json lists them all)`);
      continue;
    }
    if (typeof v !== "object") continue; // scalars are said inline (scalarDetails)
    if (Array.isArray(v)) {
      if (!v.length) continue;
      if (v.every((x) => typeof x !== "object" || x === null)) {
        const items = v.map(String);
        if (items.every((x) => seen.includes(x))) continue;
        printed.add(key);
        lines.push(`${capitalize(key.replace(/_/g, " "))}: ${items.slice(0, 20).join(", ")}${items.length > 20 ? ` … (${items.length})` : ""}`);
      } else {
        const ids = (v as Obj[]).map((o) => (o && typeof o === "object" ? String(o.id ?? "") : ""));
        if (ids.every((id) => id && seen.includes(id))) continue; // the message already names them
        printed.add(key);
        lines.push(`${capitalize(key.replace(/_/g, " "))}:`);
        for (const o of (v as Obj[]).slice(0, 20)) lines.push(`  ${typeof o === "object" && o ? label(o) : String(o)}`);
        if (v.length > 20) lines.push(`  … and ${v.length - 20} more (--json lists them all)`);
      }
    }
  }
  return { lines, printed };
}

/** the scalar details (`role: "viewer"`), for hints that point at them */
export function scalarDetails(details: Obj | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(details ?? {})) if (v !== null && v !== undefined && typeof v !== "object") out[k] = String(v);
  return out;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** a field name as its flag (`fade_in` -> `--fade-in`), for messages built here */
export const flagName = (field: string): string => `--${kebab(field)}`;
