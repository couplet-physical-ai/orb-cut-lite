/**
 * How the registry becomes `ocl` commands: pure derivation of command specs (path, usage,
 * positionals, flags with types) from a capability's CLI shape and its zod input schema. The CLI
 * parser (cli/argv.ts) and the CLI reference generator (scripts/gen-docs.ts) both use THIS, so the
 * documented flags are the parsed flags. Owned by worker B (the CLI).
 *
 * Rules (CONTRACT.md §10.3):
 * - every input field is a flag `--kebab-name` (overrides in `cli.flags`); positionals are another
 *   way to give the same fields;
 * - booleans: `--x` / `--no-x`; nullable fields: `--no-x` sends null ("clear it"); numbers:
 *   parsed; time-like unions (frames | string): digits are sent as integers, anything else as the
 *   string; enums: one of the choices (`-` may stand for `_`: `--preset lower-third`);
 * - arrays of scalars: a repeatable flag (`--clip a --clip b`, or one JSON array), and a comma list
 *   where the values cannot hold a comma (`--tracks A1,V1`, `--at 1s,3s`; `CommaRule`, decided per
 *   field from its item schema); objects and
 *   arrays of objects: JSON (`--style '{"color":"#fff"}'`), and `@file` / `@-` (stdin) work for
 *   every JSON flag and for string fields listed in `cli.files`; an object field's scalar
 *   properties are flags of their own too (`--style-color '#fff'`, `--no-style-bg`);
 * - `--full` (alias `--wide`) is added to every list command (its input has `cursor`): no cell is
 *   cut short on a terminal;
 * - `--timeout SECONDS` is added to every command whose input has `wait_seconds` (how long the
 *   CLI's `--wait` keeps asking; exit 8 when it gives up while the job goes on); `--out/-o` and
 *   `--force/-f` to commands that can answer an image without a transfer shape (`poster`);
 * - global flags (GLOBAL_FLAGS) are reserved: no field may take their names.
 */
import { z } from "zod";
import { cliShapes } from "./index";
import { OP_CLI_ALIASES, OP_INFO, OP_SCHEMAS, type OpName } from "./ops";
import { ChapterRef, ClipRef, MarkerRef, SceneRef, TrackRef } from "./refs";
import type { CapabilityDef, CliShape, Group, Positional } from "./types";

export type FlagType = "string" | "boolean" | "number" | "time" | "enum" | "list" | "json";

export interface FlagSpec {
  /** without dashes: "fade-in" */
  name: string;
  /** the input field (a dotted path for an object's property: "style.color"), or null for a client-side flag */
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
  /** the field takes null: `--no-<name>` sends null (clears it) */
  nullable?: boolean;
  /** list flags: how a comma in a value reads (`--tracks A1,V1`); none = one value per flag */
  comma?: CommaRule;
}

/**
 * How a list flag reads a comma, decided per field from its item schema (`commaRule`):
 * - "split": the values cannot hold a comma (numbers, choices, emails, ids, track refs): every
 *   comma separates (`--tracks A1,V1`, `--emails a@x.com,b@x.com`);
 * - "times": times and positions: every comma separates (`--at 1s,3s`), except that a piece that is
 *   not a time stays with the one before it, so an anchor's name may hold one ("clip:Hello, world");
 * - "clip" | "scene" | "chapter" | "marker": refs that may be names (names and title texts can hold
 *   commas): a comma separates, unless the whole value is the exact name of one in the cut (the CLI
 *   reads the cut once to tell, and only when a piece is not an id or a pattern like V1@2s or #2);
 * - no rule (free text): never split.
 * The JSON form (`--clips '["Hello, world", "c_ab12"]'`) and repeating the flag always work.
 */
export type CommaRule = "split" | "times" | "clip" | "scene" | "chapter" | "marker";

export interface CommandSpec {
  capability: string;
  group: Group;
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

type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  description?: string;
  format?: string;
  pattern?: string;
};

interface Kind {
  type: FlagType;
  choices?: string[];
  item?: FlagType;
  nullable?: boolean;
  /** constant strings a number|string union also takes ("latest") */
  consts?: string[];
  /** lists: how a comma reads */
  comma?: CommaRule;
}

function classify(s: JsonSchema): Kind {
  const alts = s.anyOf ?? s.oneOf;
  if (alts) {
    const nullable = alts.some((p) => p.type === "null");
    const parts = alts.filter((p) => p.type !== "null");
    if (parts.length === 1) return { ...classify(parts[0]), ...(nullable ? { nullable } : {}) };
    const scalar = parts.every((p) => p.type === "integer" || p.type === "number" || p.type === "string" || "const" in p);
    if (!scalar) return { type: "json", ...(nullable ? { nullable } : {}) };
    const consts = parts.filter((p) => "const" in p).map((p) => String(p.const));
    return { type: "time", ...(consts.length ? { consts } : {}), ...(nullable ? { nullable } : {}) };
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
      if (it.type === "json" || it.type === "list") return { type: "json" };
      const comma = commaRule(s.items);
      return { type: "list", item: it.type, ...(it.choices ? { choices: it.choices } : {}), ...(comma ? { comma } : {}) };
    }
    default:
      return { type: "json" };
  }
}

/** a regex `pattern` (JSON Schema) that could match a comma: ".", "[^…]", \W \S \D or a literal comma */
export function patternMayHoldComma(pattern: string): boolean {
  // escaped punctuation (\. \-) and quantifiers ({1,40}) are not commas
  const bare = pattern.replace(/\\[^A-Za-z0-9]/g, "").replace(/\{\d*,\d*\}/g, "");
  return /[.,]|\[\^|\\[WSD]/.test(bare);
}

/** the comma rule of a list's item schema (see CommaRule) */
export function commaRule(item: JsonSchema | undefined): CommaRule | undefined {
  if (!item) return undefined;
  const k = classify(item);
  if (k.type === "time") return "times";
  if (k.type === "number" || k.type === "boolean") return "split";
  if (k.type === "enum") return k.choices?.some((c) => c.includes(",")) ? undefined : "split";
  if (k.type !== "string") return undefined;
  const s = (item.anyOf ?? item.oneOf ?? [item]).find((p) => p.type === "string") ?? item;
  const d = s.description ?? item.description;
  if (d && d === TrackRef.description) return "split";
  if (d && d === ClipRef.description) return "clip";
  if (d && d === SceneRef.description) return "scene";
  if (d && d === ChapterRef.description) return "chapter";
  if (d && d === MarkerRef.description) return "marker";
  if (s.format === "email" || s.format === "uuid") return "split";
  if (typeof s.pattern === "string" && !patternMayHoldComma(s.pattern)) return "split";
  return undefined;
}

/** how `--help` (and the CLI reference) states a list flag's comma rule; "" for other flags */
export function commaNote(f: Pick<FlagSpec, "type" | "comma">): string {
  if (f.type !== "list") return "";
  switch (f.comma) {
    case undefined:
      return "repeatable; one value each, commas included";
    case "split":
      return "repeatable, or comma-separated: a,b";
    case "times":
      return "repeatable, or comma-separated: 1s,3s";
    default:
      return `repeatable, or comma-separated: a,b; the exact name of a ${f.comma} in the cut stays whole: "Hello, world"`;
  }
}

const ARG: Record<FlagType, string> = { string: "<text>", boolean: "", number: "<n>", time: "<time>", enum: "<choice>", list: "<value>", json: "<json>" };

/** choices as typed on a command line: `top-right` for `top_right` (both are accepted) */
const kebabChoices = (choices: readonly string[]) => choices.map((c) => c.replace(/_/g, "-")).join("|");

function argOf(field: string, k: Kind): string {
  // short choice lists inline; long ones (positions) as <choice>, listed in the help text
  if ((k.type === "enum" || k.type === "list") && k.choices) return kebabChoices(k.choices).length > 32 ? "<choice>" : `<${kebabChoices(k.choices)}>`;
  if (k.type === "time" && k.consts?.length) return `<n|${k.consts.join("|")}>`;
  if (field === "cut") return "<cut>";
  if (k.type === "list" && k.item === "time") return "<time>";
  return ARG[k.type];
}

/** the input schema as JSON Schema (draft 2020-12), as MCP clients see it */
export function inputJsonSchema(c: CapabilityDef): JsonSchema {
  return z.toJSONSchema(c.input, { io: "input", unrepresentable: "any" }) as JsonSchema;
}

/**
 * Short names the command line adds for some flags, when nothing else on the command has them:
 * `--x`/`--y` for a clip's transform (`--transform-x`), `--access` for general access.
 */
export const CLI_FLAG_ALIASES: Record<string, string[]> = {
  "transform-x": ["x"],
  "transform-y": ["y"],
  "general-access": ["access"],
};

function addAliases(flags: FlagSpec[]): FlagSpec[] {
  const taken = new Set(flags.flatMap((f) => [f.name, ...f.aliases]));
  for (const f of flags) {
    for (const a of CLI_FLAG_ALIASES[f.name] ?? []) {
      if (taken.has(a) || a in GLOBAL_FLAGS) continue;
      f.aliases = [...f.aliases, a];
      taken.add(a);
    }
  }
  return flags;
}

function fieldFlags(schema: JsonSchema, shape: Pick<CliShape, "flags" | "files" | "derived">, positionals: Positional[], presets: Record<string, unknown>): FlagSpec[] {
  const props = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const out: FlagSpec[] = [];
  const taken = new Set<string>();
  for (const [field, s] of Object.entries(props)) {
    if (field in presets) continue;
    const o = shape.flags?.[field] ?? {};
    const k = classify(s);
    const posi = positionals.find((p) => p.field === field && !p.local);
    const name = o.name ?? kebab(field);
    taken.add(name);
    for (const a of o.aliases ?? []) taken.add(a);
    out.push({
      name,
      field,
      type: k.type,
      ...(k.item ? { item: k.item } : {}),
      ...(k.choices ? { choices: k.choices } : {}),
      ...(o.short ? { short: o.short } : {}),
      aliases: o.aliases ?? [],
      required: required.has(field) && !posi && !shape.derived?.includes(field),
      help: s.description ?? "",
      arg: argOf(field, k),
      hidden: !!o.hidden,
      fromFile: k.type === "json" || !!shape.files?.includes(field),
      ...(k.nullable ? { nullable: true } : {}),
      ...(k.comma ? { comma: k.comma } : {}),
    });
  }
  // an object field's scalar properties as flags of their own: --style-color, --style-size
  for (const [field, s] of Object.entries(props)) {
    if (field in presets) continue;
    const obj = (s.anyOf ?? s.oneOf ?? [s]).find((p) => p.type === "object" && p.properties);
    if (!obj?.properties) continue;
    const parent = shape.flags?.[field]?.name ?? kebab(field);
    for (const [prop, ps] of Object.entries(obj.properties)) {
      const k = classify(ps);
      if (k.type === "json" || k.type === "list") continue;
      const name = `${parent}-${kebab(prop)}`;
      if (taken.has(name)) continue;
      out.push({
        name,
        field: `${field}.${prop}`,
        type: k.type,
        ...(k.choices ? { choices: k.choices } : {}),
        aliases: [],
        required: false,
        help: `${field}.${prop}: ${ps.description ?? ""}`.replace(/: $/, ""),
        arg: argOf(prop, k),
        hidden: !!shape.flags?.[field]?.hidden,
        fromFile: false,
        ...(k.nullable ? { nullable: true } : {}),
      });
    }
  }
  return addAliases(out);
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

/** `--timeout` for commands that can wait (their input has wait_seconds) */
export const TIMEOUT_FLAG: FlagSpec = {
  name: "timeout",
  field: null,
  type: "string",
  aliases: [],
  required: false,
  help: "with --wait: stop waiting after this many seconds (exit 8; the job goes on). Default: no limit",
  arg: "<seconds>",
  hidden: false,
  fromFile: false,
};

/** `--full` for list commands (their input is paged): long cells are never cut on a terminal */
export const FULL_FLAG: FlagSpec = {
  name: "full",
  field: null,
  type: "boolean",
  aliases: ["wide"],
  required: false,
  help: "print every cell in full on a terminal (summaries, prompts, messages); pipes and agents always get it all",
  arg: "",
  hidden: false,
  fromFile: false,
};

/** `--out` / `--force` for commands that can answer an image without a `transfer` (media_get --poster) */
export const OUT_FLAGS: FlagSpec[] = [
  { name: "out", field: null, type: "string", short: "o", aliases: [], required: false, help: "where to save the image (default: a name in the current directory; - writes to stdout)", arg: "<file>", hidden: false, fromFile: false },
  { name: "force", field: null, type: "boolean", short: "f", aliases: [], required: false, help: "overwrite --out when it exists", arg: "", hidden: false, fromFile: false },
];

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
  const canWait = !!schema.properties && "wait_seconds" in schema.properties;
  return cliShapes(c).map((shape) => {
    const positionals = shape.positionals ?? [];
    const presets = shape.presets ?? {};
    const flags = [...fieldFlags(schema, shape, positionals, presets), ...localFlags(shape)];
    if (canWait && !flags.some((f) => f.name === TIMEOUT_FLAG.name)) flags.push({ ...TIMEOUT_FLAG });
    if (schema.properties && "cursor" in schema.properties && !flags.some((f) => f.name === FULL_FLAG.name)) flags.push({ ...FULL_FLAG, aliases: [...FULL_FLAG.aliases] });
    if (schema.properties && "poster" in schema.properties) for (const o of OUT_FLAGS) if (!flags.some((f) => f.name === o.name || f.short === o.short)) flags.push({ ...o });
    return {
      capability: c.name,
      group: c.group,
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

/** one field of a capability's JSON answer (`--json prints …` in the CLI's help) */
export interface OutputField {
  name: string;
  /** the keys of the object it holds (`audio_levels` -> lufs, peak_db, mean_db), else [] */
  keys: string[];
  /** it holds a list of those objects */
  list: boolean;
  /** its description in the registry ("" when it has none) */
  help: string;
}

/** the output as JSON Schema (what `--json` prints and MCP structuredContent carries) */
export function outputJsonSchema(c: CapabilityDef): JsonSchema {
  return z.toJSONSchema(c.output, { io: "output", unrepresentable: "any" }) as JsonSchema;
}

/** the object inside a schema (unwrapping null and arrays), or undefined */
function objectOf(s: JsonSchema | undefined): { obj: JsonSchema; list: boolean } | undefined {
  for (const p of s ? (s.anyOf ?? s.oneOf ?? [s]) : []) {
    if (p.type === "object" && p.properties) return { obj: p, list: false };
    if (p.type === "array" && p.items) {
      const inner = objectOf(p.items);
      if (inner) return { obj: inner.obj, list: true };
    }
  }
  return undefined;
}

const describeOf = (s: JsonSchema): string => s.description ?? (s.anyOf ?? s.oneOf ?? []).map((p) => p.description).find((d): d is string => !!d) ?? "";

/**
 * The fields of a capability's answer, from its output schema (so help never drifts from what the
 * server sends): the top level, or the object under `key` ("render"; for a list, its items).
 */
export function outputFields(c: CapabilityDef, key?: string): OutputField[] {
  const root = outputJsonSchema(c);
  const obj = key ? objectOf(root.properties?.[key])?.obj : root;
  return Object.entries(obj?.properties ?? {}).map(([name, s]) => {
    const inner = objectOf(s);
    return { name, keys: inner ? Object.keys(inner.obj.properties ?? {}) : [], list: !!inner?.list, help: describeOf(s) };
  });
}

/** `audio_levels {lufs, peak_db, mean_db}`, `steps [{n, tool}]`, `id` */
export function outputFieldLabel(f: OutputField): string {
  if (!f.keys.length) return f.name;
  const o = `{${f.keys.join(", ")}}`;
  return `${f.name} ${f.list ? `[${o}]` : o}`;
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
  /** one line: the op's description; for an alias (OP_CLI_ALIASES) its own "= delete ripple:true: …" */
  summary: string;
  /** the op's description (the same as summary for an op; the target op's for an alias) */
  opSummary: string;
  /** an OP_CLI_ALIASES name (an op with preset fields), not an op of its own */
  alias: boolean;
  examples: string[];
}

/**
 * Example command lines per `ocl edit` sub-command (op names in kebab case and the OP_CLI_ALIASES).
 * The CLI's `ocl edit <op> --help` and the CLI reference show them; every op has at least one.
 */
export const OP_CLI_EXAMPLES: Record<string, string[]> = {
  "add-clip": [
    "ocl edit add-clip intro.mp4 --at 0 --duration 8s",
    "ocl edit add-clip ./logo.png --position top-right --scale 0.15 --at 2s --duration 3s --track V2",
    "ocl edit add-clip music.wav --track A1 --at 0 --end end --target-lufs -16",
    "ocl edit add-clip --solid '#14161B' --at end --duration 2s",
  ],
  title: [
    'ocl edit title "Hello" --at 0.5s --duration 2s',
    'ocl edit title "Ada Lovelace" --subtitle "Engineering" --preset lower-third --at 4s',
    'ocl edit title "Week one" --position top-left --scale 0.6 --at 0 --duration 3s',
    'ocl edit title "Chapter one" --style-size 96 --style-color "#FFD000" --backing --placement overwrite',
  ],
  trim: ["ocl edit trim Intro --duration 8s --ripple", "ocl edit trim c_ab12 --edge start --by -0.5s", "ocl edit trim V1@0:12 --out 10s"],
  move: ["ocl edit move Intro --at 4s", "ocl edit move c_ab12 c_cd34 --by +1s --track V2", "ocl edit move Logo --track-shift 1"],
  split: ["ocl edit split 4s", "ocl edit split 0:02;15 Intro"],
  delete: ["ocl edit delete c_ab12 --ripple", "ocl edit delete V1@0:12"],
  "delete-range": ["ocl edit delete-range 10s 12s --ripple"],
  "set-clip": [
    "ocl edit set-clip Intro --fade-in 0.5s --fade-out 0.5s --volume 0.8",
    "ocl edit set-clip Logo --x 0.85 --y 0.15 --scale 0.2",
    "ocl edit set-clip Logo --position bottom-right --margin 0.06",
    "ocl edit set-clip Logo --no-transform",
    "ocl edit set-clip music.wav --target-lufs -16",
    "ocl edit set-clip Intro --gain-db -6",
    "ocl edit set-clip Intro --media intro-v2.mp4",
    "ocl edit set-clip c_title1 --text 'New text' --align top --style-size 48",
    "ocl edit set-clip c_title1 --no-style-bg",
    "ocl edit set-clip Intro --speed 2 --no-ripple",
  ],
  duplicate: ["ocl edit duplicate Intro", "ocl edit duplicate c_ab12 --at 10s --track V2"],
  roll: ["ocl edit roll c_cd34 --by -6f", "ocl edit roll V1#2 --to 4s"],
  transition: ["ocl edit transition c_cd34 --kind crossfade --duration 0.5s", "ocl edit transition c_cd34 --kind crossfade --duration 0.5s --mode extend", "ocl edit transition --after Intro --kind dip-black --mode overlap"],
  "remove-transition": ["ocl edit remove-transition c_cd34"],
  "add-track": ["ocl edit add-track overlay --name Logos", "ocl edit add-track audio"],
  "set-track": ["ocl edit set-track A1 --muted", "ocl edit set-track V2 --name B-roll --locked"],
  "remove-track": ["ocl edit remove-track V3", "ocl edit remove-track Logos --with-clips"],
  "move-track": ["ocl edit move-track Titles --to 1", "ocl edit move-track V2 --above Titles"],
  "add-scene": ['ocl edit add-scene 0s 8s --name "Cold open"'],
  "split-scene": ["ocl edit split-scene 12s"],
  "set-scene": ['ocl edit set-scene "Cold open" --end 10s --roll', "ocl edit set-scene '#2' --color '#2E86DE' --notes 'needs music'"],
  "delete-scenes": ["ocl edit delete-scenes '#3' '#4'"],
  "scenes-from-clips": ["ocl edit scenes-from-clips --track V1 --replace"],
  "reorder-scene": [`ocl edit reorder-scene "Outro" --before '#1'`],
  "group-chapter": [`ocl edit group-chapter '#1' '#3' --name "Act one"`],
  "set-chapter": ['ocl edit set-chapter "Act one" --name "Opening"'],
  "ungroup-chapter": ['ocl edit ungroup-chapter "Act one"'],
  "reorder-chapter": ['ocl edit reorder-chapter "Act two" --before "Act one"'],
  "move-range": ["ocl edit move-range 20s 30s --to 5s"],
  "add-marker": ['ocl edit add-marker 12s --name Beat'],
  "set-marker": ["ocl edit set-marker Beat --at 12s", "ocl edit set-marker '#1' --no-color"],
  "delete-markers": ["ocl edit delete-markers Beat '#2'"],
  "set-sequence": ["ocl edit set-sequence --width 1080 --height 1920", "ocl edit set-sequence --background '#101010'", "ocl edit set-sequence --loudness -14 --true-peak -1", "ocl edit set-sequence --no-loudness"],
  "ripple-delete": ["ocl edit ripple-delete c_ab12 V1@0:12"],
  lift: ["ocl edit lift c_ab12"],
  insert: ["ocl edit insert b-roll.mp4 --at 4s"],
  overwrite: ["ocl edit overwrite b-roll.mp4 --at 4s --duration 2s"],
  append: ["ocl edit append outro.mp4", "ocl edit append ./outro.mp4 --track V1"],
  blade: ["ocl edit blade 4s"],
  nudge: ["ocl edit nudge Intro --by -1f", "ocl edit nudge c_ab12 c_cd34 --by +2f"],
  crossfade: ["ocl edit crossfade c_cd34 --duration 0.5s", "ocl edit crossfade c_cd34 --duration 0.5s --mode extend"],
  "dip-black": ["ocl edit dip-black c_cd34 --duration 1s"],
};

export function opCommandSpecs(): OpCommandSpec[] {
  const one = (name: string, op: OpName, presets: Record<string, unknown>, aliasSummary?: string): OpCommandSpec => {
    const info = OP_INFO[op];
    const schema = z.toJSONSchema(OP_SCHEMAS[op], { io: "input", unrepresentable: "any" }) as JsonSchema;
    const props = { ...(schema.properties ?? {}) };
    delete props.op;
    const flags = fieldFlags({ ...schema, properties: props }, { flags: Object.fromEntries(Object.entries(info.flagAliases ?? {}).map(([alias, field]) => [field, { aliases: [alias] }])) }, info.positionals, presets);
    const pos = info.positionals.map((p) => {
      const l = `${p.label}${p.variadic ? "…" : ""}`;
      return p.optional ? `[${l}]` : l;
    });
    const req = flags.filter((f) => f.required).map((f) => `--${f.name} ${f.arg}`.trim());
    return {
      name,
      op,
      presets,
      positionals: info.positionals,
      flags,
      usage: ["ocl", "edit", "[CUT]", name, ...pos, ...req, "[options]"].join(" "),
      summary: aliasSummary ? aliasSummary.trim().replace(/\.?$/, ".") : (OP_SCHEMAS[op].description ?? ""),
      opSummary: OP_SCHEMAS[op].description ?? "",
      alias: aliasSummary !== undefined,
      examples: OP_CLI_EXAMPLES[name] ?? [],
    };
  };
  const out = (Object.keys(OP_SCHEMAS) as OpName[]).map((op) => one(kebab(op), op, {}));
  for (const [name, a] of Object.entries(OP_CLI_ALIASES)) out.push(one(name, a.op, a.presets, a.summary || `= ${a.op} ${JSON.stringify(a.presets)}`));
  return out;
}
