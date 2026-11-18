/**
 * Help, generated from the registry (the same specs the parser uses, so help never drifts):
 * `ocl --help` (the command tree by group), `ocl <command> --help` (usage, arguments, every flag
 * with its type and choices, aliases, examples, the JSON it prints), `ocl edit --help` (the ops),
 * `ocl edit <op> --help`. Local commands come from LOCAL_COMMANDS.
 */
import { GLOBAL_FLAGS, type CommandSpec, type FlagSpec, type OpCommandSpec } from "../shared/capabilities/cli";
import { EXIT_CODES } from "../shared/capabilities/errors";
import { GROUP_TITLES, GROUPS, type Group } from "../shared/capabilities/types";
import { OP_SCHEMAS } from "../shared/capabilities/ops";
import { DEFAULT_URL } from "./config";
import { opTable } from "./edit";
import { LOCAL_COMMANDS, type LocalCommandSpec } from "./local-commands";
import { commandTable, schemaOf, type Entry } from "./run";
import { VERSION } from "./version";

const pad = (s: string, n: number) => (s.length >= n ? `${s}  ` : s + " ".repeat(n - s.length));

/** "  -o, --out <file>" */
function flagLabel(f: { name: string; short?: string; arg?: string; type?: string; nullable?: boolean; aliases?: string[] }): string {
  const arg = f.type === "boolean" ? "" : f.arg ? ` ${f.arg}` : "";
  const alias = (f.aliases ?? []).map((a) => `, --${a}`).join("");
  return `${f.short ? `-${f.short}, ` : "    "}--${f.name}${alias}${arg}`;
}

const CUT_HELP = "the cut: id, id prefix (8+), editor link or exact name; default the current cut (ocl use / OCL_CUT)";

function flagHelp(f: FlagSpec): string {
  const bits: string[] = [];
  if (f.field === "cut") bits.push(CUT_HELP);
  else if (f.help) bits.push(f.help.replace(/\s+/g, " ").trim());
  if (f.nullable && f.type !== "boolean") bits.push(`(--no-${f.name} clears it)`);
  if (f.type === "list") bits.push("(repeatable)");
  if (f.type === "json") bits.push("(JSON, @file or - for stdin)");
  else if (f.fromFile) bits.push("(@file or @- reads it)");
  if (f.type === "time" && !/time|frame/i.test(f.help)) bits.push("(a time: 90, 3s, 0:02;15, …)");
  if (f.required) bits.push("[required]");
  return bits.join(" ");
}

function flagLines(flags: readonly FlagSpec[]): string[] {
  const shown = flags.filter((f) => !f.hidden);
  const w = Math.min(44, Math.max(...shown.map((f) => flagLabel(f).length), 10) + 2);
  return shown.map((f) => `  ${pad(flagLabel(f), w)}${flagHelp(f)}`);
}

function globalLines(): string[] {
  const g = Object.entries(GLOBAL_FLAGS).map(([name, x]) => ({ name, short: x.short, arg: x.arg, type: x.arg ? "string" : "boolean", help: x.help }));
  const w = Math.max(...g.map((f) => flagLabel({ ...f, type: f.arg ? "string" : "x" }).length)) + 2;
  return g.map((f) => `  ${pad(flagLabel({ ...f, type: f.arg ? "string" : "x" }), w)}${f.help}`);
}

const firstSentence = (s: string) => s.replace(/\s+/g, " ").trim();
const SWITCHES = "Switches turn off with --no-<name>; flags may come in any order, before or after arguments.";

/** the JSON keys a capability prints with --json */
function outputKeys(e: Entry): string {
  const shape = (e.cap.output as unknown as { shape?: Record<string, unknown> }).shape;
  const keys = shape ? Object.keys(shape) : [];
  const extra = e.spec.transfer === "image" ? ["file (or files)"] : e.spec.transfer === "download" ? ["file"] : [];
  if (e.cap.name === "media_upload") return "{uploads: [{file, media}]} (with --url-only: {media, upload})";
  if (e.cap.name === "render_create") return "{render, file, name, size} (with --no-wait: {render})";
  return `{${[...keys, ...extra].join(", ")}}`;
}

export function commandHelp(e: Entry): string {
  const { spec, cap } = e;
  const L: string[] = [`${spec.summary.replace(/\.$/, "")}.`, "", `Usage: ${spec.usage}`];
  if (spec.aliases.length) L.push(`Also:  ${spec.aliases.map((a) => `ocl ${a.join(" ")}`).join(", ")}`);
  L.push("", firstSentence(cap.description));
  const pos = spec.positionals;
  if (pos.length) {
    L.push("", "Arguments:");
    const w = Math.max(...pos.map((p) => p.label.length)) + 4;
    for (const p of pos) {
      const f = spec.flags.find((x) => x.field === p.field);
      const where = p.local ? "local files" : f ? `same as --${f.name}` : p.field;
      const note = p.field === "cut" ? (p.optional ? "default: the current cut (ocl use / OCL_CUT)" : "required here (never the current cut)") : p.field === spec.stdin ? "- reads stdin" : p.local ? "streamed from disk" : "";
      L.push(`  ${pad(p.label + (p.variadic ? "…" : ""), w)}${[where, note].filter(Boolean).join("; ")}${p.optional ? " (optional)" : ""}`);
    }
  }
  const own = spec.flags.filter((f) => f.field !== null);
  const local = spec.flags.filter((f) => f.field === null);
  if (own.length) L.push("", "Options:", ...flagLines(own));
  if (local.length) L.push("", "This CLI:", ...flagLines(local));
  if (spec.presets && Object.keys(spec.presets).length) L.push("", `Sends: ${JSON.stringify(spec.presets)}`);
  L.push("", SWITCHES);
  if (spec.confirm) L.push("Asks before it changes anything on a terminal; pass --yes (-y) when there is none (scripts, agents).");
  const ex = cap.examples.filter((x) => x.cli);
  if (ex.length) L.push("", "Examples:", ...ex.map((x) => `  ${x.cli}${x.title ? `    # ${x.title}` : ""}`));
  L.push("", `--json prints ${outputKeys(e)}; errors {"error": {code, message, hint, …}}.`);
  L.push(`MCP tool: ${cap.name} (ocl call ${cap.name} '{…}' sends raw arguments).`);
  const siblings = commandTable().filter((x) => x !== e && x.spec.path[0] === spec.path[0] && x.spec.path.length > 1);
  if (siblings.length && spec.path.length > 1) L.push(`Related: ${siblings.map((x) => `ocl ${x.spec.path.join(" ")}`).join(", ")}`);
  L.push("", "Global options:", ...globalLines());
  return L.join("\n");
}

export function editHelp(e: Entry): string {
  const ops = [...opTable().values()];
  const w = Math.max(...ops.map((o) => o.name.length)) + 2;
  const L = [
    "Edit the timeline as you: one op from flags, or a batch of ops (atomic: all or nothing).",
    "",
    "Usage: ocl edit [CUT] <op> ARGS… [--field value…] [--dry-run] [--sync-lock]",
    "       ocl edit [CUT] OPS.json|-        (or --ops '[…]' | @file | -)",
    "",
    "Every op is shown live to everyone in the cut as one change under your name. `ocl undo` reverts",
    "your last batch (--batch ID for another). Times: frames (90), 3s, 1.5s, 45f, 0:02 (M:SS),",
    "0:02;15 (M:SS;FF), clip:Intro:end+0.5s, scene:#2, marker:Beat, end. Refs: ids (c_…, t_…), exact",
    "names, V1@2s (the clip on V1 at 2 s), V1#3 (3rd clip on V1), #2 (2nd scene/marker), @selection.",
    "",
    "Ops (`ocl edit <op> --help` for each):",
    ...ops.map((o) => `  ${pad(o.name, w)}${firstSentence(o.summary).split(/(?<=\.)\s/)[0]}`),
    "",
    "Options (with every op):",
    ...flagLines(e.spec.flags.filter((f) => f.field !== null)),
    "",
    "Examples:",
    "  ocl edit add-clip ./logo.png --at 2s --duration 3s --track V2   # ./logo.png is uploaded first",
    '  ocl edit title "Hello" --preset lower-third --subtitle "Exowatt" --at 0.5s',
    "  ocl edit ripple-delete c_ab12 V1@0:12",
    "  ocl edit set-clip Intro --fade-out 0.5s --volume 0.8",
    "  ocl edit split 4s",
    "  ocl edit --ops ops.json --dry-run",
    `  echo '[{"op":"split","at":"4s"}]' | ocl edit -`,
    "",
    `--json prints ${outputKeys(e)}; errors {"error": {code, message, hint, details.errors[]}}.`,
    "",
    "Global options:",
    ...globalLines(),
  ];
  return L.join("\n");
}

export function opHelp(o: OpCommandSpec, editFlags: readonly FlagSpec[]): string {
  const L = [`${firstSentence(o.summary)}`, "", `Usage: ${o.usage}`];
  if (Object.keys(o.presets).length) L.push(`Is: ${o.op} with ${JSON.stringify(o.presets)}`);
  else L.push(`Op: {"op": "${o.op}", …} in a batch`);
  if (o.positionals.length) {
    L.push("", "Arguments:");
    const w = Math.max(...o.positionals.map((p) => p.label.length)) + 4;
    for (const p of o.positionals) {
      const f = o.flags.find((x) => x.field === p.field);
      L.push(`  ${pad(p.label + (p.variadic ? "…" : ""), w)}${f ? `same as --${f.name}` : p.field}${p.optional ? " (optional)" : ""}`);
    }
  }
  L.push("", "Options:", ...flagLines([...o.flags, ...editFlags]));
  L.push("", SWITCHES);
  if (o.flags.some((f) => f.field === "media")) L.push("MEDIA may be a local file (./logo.png, or a file here the bin has no media of that name for): it is uploaded first.");
  if (o.examples.length) L.push("", "Examples:", ...o.examples.map((x) => `  ${x}`));
  void OP_SCHEMAS;
  L.push("", "Global options:", ...globalLines());
  return L.join("\n");
}

export function localHelp(c: LocalCommandSpec): string {
  const L = [`${c.summary.replace(/\.$/, "")}.`, "", `Usage: ${c.usage}`];
  if (c.details) L.push("", c.details);
  if (c.flags.length) {
    const w = Math.max(...c.flags.map((f) => flagLabel({ ...f, type: f.arg ? "string" : "boolean" }).length)) + 2;
    L.push("", "Options:", ...c.flags.map((f) => `  ${pad(flagLabel({ ...f, type: f.arg ? "string" : "boolean" }), w)}${f.help}`));
  }
  if (c.examples.length) L.push("", "Examples:", ...c.examples.map((x) => `  ${x}`));
  L.push("", "Global options:", ...globalLines());
  return L.join("\n");
}

/** the commands of a group (`ocl cut`, `ocl media --help` on a bare group word) */
export function groupHelp(word: string): string | null {
  const entries = commandTable().filter((e) => e.spec.path[0] === word && e.spec.path.length > 1);
  if (!entries.length) return null;
  const w = Math.max(...entries.map((e) => e.spec.path.join(" ").length)) + 6;
  return [`ocl ${word} <command>:`, "", ...entries.map((e) => `  ${pad(`ocl ${e.spec.path.join(" ")}`, w)}${shortSummary(e.spec)}`), "", `\`ocl ${word} <command> --help\` for each.`].join("\n");
}

function shortSummary(spec: CommandSpec, max = 200): string {
  let t = spec.summary.replace(/:\s*`ocl .*$/, "").replace(/\.$/, "");
  if (spec.transfer === "download") t = t.replace(/^Get a short-lived signed URL to download /, "Download ").replace(/$/, " to a file (--url-only: the signed URL)");
  return t.length > max ? `${t.slice(0, max - 1).replace(/\s+\S*$/, "")}…` : t;
}

/** "media upload [CUT] FILE…" */
function synopsis(spec: CommandSpec): string {
  const req = spec.flags.filter((f) => f.required).map((f) => `${f.short ? `-${f.short}` : `--${f.name}`} ${f.arg.replace(/[<>]/g, "").toUpperCase()}`.trim());
  return [...spec.path, ...spec.positionals.map((p) => `${p.optional ? "[" : ""}${p.label}${p.variadic ? "…" : ""}${p.optional ? "]" : ""}`), ...req].join(" ");
}

/** `ocl --help`: every command by group, the local ones, global flags, exit codes */
export function mainHelp(): string {
  const table = commandTable();
  const rows = (g: Group) => table.filter((e) => e.cap.group === g);
  const w = Math.min(34, Math.max(...table.map((e) => synopsis(e.spec).length), ...LOCAL_COMMANDS.map((c) => c.name.length)) + 2);
  const L = [
    `orb-cut-lite (ocl) ${VERSION}: Orb Cut Lite, the collaborative video editor, from the terminal and from agents.`,
    "",
    "Usage: ocl <command> [args] [options]      ocl <command> --help shows its flags and examples",
    "",
    "Start: ocl login (a key from <server>/settings/keys, or set OCL_KEY) · ocl ls · ocl use CUT · ocl show",
    "Agents: run `ocl guide` first (the whole workflow, recipes, the time grammar and refs).",
  ];
  for (const g of GROUPS) {
    const entries = rows(g);
    if (!entries.length) continue;
    L.push("", `${GROUP_TITLES[g]}:`);
    for (const e of entries) {
      const alias = e.spec.aliases.find((a) => a.length === 1);
      L.push(`  ${pad(synopsis(e.spec), w)}${shortSummary(e.spec, 90)}${alias ? ` (ocl ${alias[0]})` : ""}`);
    }
    if (g === "timeline") L.push(`  ${pad("edit [CUT] <op> …", w)}one edit op from flags: add-clip, title, trim, split, … (\`ocl edit --help\` lists all ${opTable().size})`);
  }
  L.push("", "This CLI:");
  for (const c of LOCAL_COMMANDS) L.push(`  ${pad(c.usage.replace(/^ocl /, "").replace(/ \[--.*$/, ""), w)}${c.summary}`);
  L.push(
    "",
    "Global options:",
    ...globalLines(),
    "",
    "CUT: an id, unique id prefix, editor link or exact name; optional where shown [CUT]: the current cut",
    "(ocl use CUT, or OCL_CUT) is used. Times: 90 (frames), 3s, 0:02 (M:SS), 0:02;15, clip:Intro:end, end.",
    `Server: --url > OCL_URL > ORB_CUT_LITE_URL > ocl login --default > ${DEFAULT_URL}.`,
    "Key: OCL_KEY > ORB_CUT_LITE_KEY > the saved key (ocl login). Never a flag.",
    `Exit codes: ${Object.entries(EXIT_CODES)
      .map(([k, v]) => `${v} ${k.replace(/_/g, " ")}`)
      .join(" · ")}.`,
    "Output: results on stdout, progress and notes on stderr (terminal only); --json prints one JSON document.",
  );
  return L.join("\n");
}

/** what a command name could have meant */
export function allCommandWords(): string[] {
  const words = new Set<string>();
  for (const e of commandTable()) for (const p of [e.spec.path, ...e.spec.aliases]) words.add(p.join(" "));
  for (const c of LOCAL_COMMANDS) words.add(c.name);
  return [...words];
}

export function requiredOf(e: Entry): string[] {
  return schemaOf(e.cap).required;
}
