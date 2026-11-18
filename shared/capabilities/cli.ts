/**
 * How the registry becomes `ocl` commands: pure derivation of command specs (path, usage,
 * positionals, flags with types) from a capability's CLI shape and its zod input schema. The CLI
 * parser (worker B, cli/**) and the CLI reference generator (worker C, scripts/gen-docs.mjs) both
 * use THIS, so the documented flags are the parsed flags. Owned by worker B from phase 2 on.
 *
 * Rules (CONTRACT.md "CLI"):
 * - every input field is a flag `--kebab-name` (overrides in `cli.flags`); positionals are another
 *   way to give the same fields;
 * - booleans: `--x` / `--no-x`; numbers: parsed; time-like unions (frames | string): digits are
 *   sent as integers, anything else as the string; enums: one of the choices;
 * - arrays of scalars: a repeatable flag (`--clip a --clip b`); objects and arrays of objects:
 *   JSON (`--style '{"color":"#fff"}'`), and `@file` / `@-` (stdin) work for every JSON flag and
 *   for string fields listed in `cli.files`;
 * - global flags (GLOBAL_FLAGS) are reserved: no field may take their names.
 */
import { z } from "zod";
import { cliShapes } from "./index";
import { OP_CLI_ALIASES, OP_INFO, OP_SCHEMAS, type OpName } from "./ops";
import type { CapabilityDef, CliShape, Positional } from "./types";

export type FlagType = "string" | "boolean" | "number" | "time" | "enum" | "list" | "json";

export interface FlagSpec {
  /** without dashes: "fade-in" */
  name: string;
  /** the input field, or null for a client-side flag */
  field: string | null;
  type: FlagType;
  /** list items' type (list flags) */
  item?: FlagType;
  choices?: string[];
  short?: string;
  aliases: string[];
  required: boolean;
  help: string;
  /** "<time>", "<file>", "<json>" … */
  arg: string;
  hidden: boolean;
  /** the value may be @file / @- */
  fromFile: boolean;
}

export interface CommandSpec {
  capability: string;
  path: string[];
  aliases: string[][];
  summary: string;
  usage: string;
  positionals: Positional[];
  flags: FlagSpec[];
  presets: Record<string, unknown>;
  stdin: string | null;
  transfer: CliShape["transfer"] | null;
  confirm: boolean;
  examples: string[];
}

/** flags every command has; no input field may use these names */
export const GLOBAL_FLAGS: Record<string, { short?: string; arg?: string; help: string }> = {
  url: { arg: "<url>", help: "server (default the hosted app; env OCL_URL / ORB_CUT_LITE_URL)" },
  json: { help: "print the result as JSON on stdout (errors too: {\"error\": {…}})" },
  as: { arg: "<email>", help: "act as this person on a local dev server (x-dev-user)" },
  yes: { short: "y", help: "do destructive things without asking (required when not on a terminal)" },
  quiet: { short: "q", help: "print nothing but errors (and the result with --json)" },
  help: { short: "h", help: "help for the command" },
  version: { short: "v", help: "print the version" },
};

export const kebab = (field: string): string => field.replace(/_/g, "-");

type JsonSchema = { type?: string | string[]; enum?: unknown[]; const?: unknown; anyOf?: JsonSchema[]; oneOf?: JsonSchema[]; items?: JsonSchema; properties?: Record<string, JsonSchema>; required?: string[]; description?: string };

function classify(s: JsonSchema): { type: FlagType; choices?: string[]; item?: FlagType } {
  const alts = s.anyOf ?? s.oneOf;
  if (alts) {
    const parts = alts.filter((p) => p.type !== "null");
    if (parts.length === 1) return classify(parts[0]);
    const scalar = parts.every((p) => p.type === "integer" || p.type === "number" || p.type === "string" || "const" in p);
    return scalar ? { type: "time" } : { type: "json" };
  }
  if (Array.isArray(s.enum)) return { type: "enum", choices: s.enum.map(String) };
  if ("const" in s) return { type: "enum", choices: [String(s.const)] };
  switch (s.type) {
    case "boolean":
      return { type: "boolean" };
    case "integer":
    case "number":
      return { type: "number" };
    case "string":
      return { type: "string" };
    case "array": {
      const it = s.items ? classify(s.items) : { type: "json" as FlagType };
      return it.type === "json" || it.type === "list" ? { type: "json" } : { type: "list", item: it.type, ...(it.choices ? { choices: it.choices } : {}) };
    }
    default:
      return { type: "json" };
  }
}

const ARG: Record<FlagType, string> = { string: "<text>", boolean: "", number: "<n>", time: "<time>", enum: "<choice>", list: "<value>", json: "<json>" };

/** the input schema as JSON Schema (draft 2020-12), as MCP clients see it */
export function inputJsonSchema(c: CapabilityDef): JsonSchema {
  return z.toJSONSchema(c.input, { io: "input", unrepresentable: "any" }) as JsonSchema;
}

function fieldFlags(schema: JsonSchema, shape: Pick<CliShape, "flags" | "files" | "derived">, positionals: Positional[], presets: Record<string, unknown>): FlagSpec[] {
  const props = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const out: FlagSpec[] = [];
  for (const [field, s] of Object.entries(props)) {
    if (field in presets) continue;
    const o = shape.flags?.[field] ?? {};
    const k = classify(s);
    const posi = positionals.find((p) => p.field === field && !p.local);
    out.push({
      name: o.name ?? kebab(field),
      field,
      type: k.type,
      ...(k.item ? { item: k.item } : {}),
      ...(k.choices ? { choices: k.choices } : {}),
      ...(o.short ? { short: o.short } : {}),
      aliases: o.aliases ?? [],
      required: required.has(field) && !posi && !shape.derived?.includes(field),
      help: s.description ?? "",
      arg: k.type === "enum" && k.choices ? `<${k.choices.join("|")}>` : field === "cut" ? "<cut>" : ARG[k.type],
      hidden: !!o.hidden,
      fromFile: k.type === "json" || !!shape.files?.includes(field),
    });
  }
  return out;
}

function localFlags(shape: CliShape): FlagSpec[] {
  return Object.entries(shape.local ?? {}).map(([name, f]) => ({
    name,
    field: null,
    type: f.type,
    ...(f.short ? { short: f.short } : {}),
    aliases: [],
    required: false,
    help: f.help,
    arg: f.arg ?? (f.type === "string" ? "<value>" : ""),
    hidden: false,
    fromFile: false,
  }));
}

function usageOf(path: string[], positionals: Positional[], flags: FlagSpec[]): string {
  const pos = positionals.map((p) => {
    const l = `${p.label}${p.variadic ? "…" : ""}`;
    return p.optional ? `[${l}]` : l;
  });
  const req = flags.filter((f) => f.required).map((f) => `--${f.name} ${f.arg}`.trim());
  return ["ocl", ...path, ...pos, ...req, "[options]"].join(" ");
}

/** every `ocl` command a capability has (one per CLI shape) */
export function commandSpecs(c: CapabilityDef): CommandSpec[] {
  const schema = inputJsonSchema(c);
  return cliShapes(c).map((shape) => {
    const positionals = shape.positionals ?? [];
    const presets = shape.presets ?? {};
    const flags = [...fieldFlags(schema, shape, positionals, presets), ...localFlags(shape)];
    return {
      capability: c.name,
      path: shape.path,
      aliases: shape.aliases ?? [],
      summary: shape.summary ?? c.summary,
      usage: usageOf(shape.path, positionals, flags),
      positionals,
      flags,
      presets,
      stdin: shape.stdin ?? null,
      transfer: shape.transfer ?? null,
      confirm: !!shape.confirm,
      examples: c.examples.map((e) => e.cli),
    };
  });
}

/** `ocl edit [CUT] <op> …`: one sub-command per op (and per CLI op alias) */
export interface OpCommandSpec {
  /** "add-clip", "ripple-delete" */
  name: string;
  op: OpName;
  presets: Record<string, unknown>;
  positionals: { field: string; label: string; variadic?: boolean; optional?: boolean }[];
  flags: FlagSpec[];
  usage: string;
  summary: string;
}

export function opCommandSpecs(): OpCommandSpec[] {
  const one = (name: string, op: OpName, presets: Record<string, unknown>): OpCommandSpec => {
    const info = OP_INFO[op];
    const schema = z.toJSONSchema(OP_SCHEMAS[op], { io: "input", unrepresentable: "any" }) as JsonSchema;
    const props = { ...(schema.properties ?? {}) };
    delete props.op;
    const flags = fieldFlags({ ...schema, properties: props }, { flags: Object.fromEntries(Object.entries(info.flagAliases ?? {}).map(([alias, field]) => [field, { aliases: [alias] }])) }, info.positionals, presets);
    const pos = info.positionals.map((p) => {
      const l = `${p.label}${p.variadic ? "…" : ""}`;
      return p.optional ? `[${l}]` : l;
    });
    return { name, op, presets, positionals: info.positionals, flags, usage: ["ocl", "edit", "[CUT]", name, ...pos, "[options]"].join(" "), summary: OP_SCHEMAS[op].description ?? "" };
  };
  const out = (Object.keys(OP_SCHEMAS) as OpName[]).map((op) => one(kebab(op), op, {}));
  for (const [name, a] of Object.entries(OP_CLI_ALIASES)) out.push(one(name, a.op, a.presets));
  return out;
}
