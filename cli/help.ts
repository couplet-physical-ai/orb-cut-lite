/**
 * Help, generated from the registry (the same specs the parser uses, so help never drifts):
 * `ocl --help` (the command tree by group), `ocl <command> --help` (usage, arguments, every flag
 * with its type and choices, aliases, examples, the JSON it prints), `ocl edit --help` (the ops),
 * `ocl edit <op> --help`. Local commands come from LOCAL_COMMANDS.
 */
import { commaNote, GLOBAL_FLAGS, outputFieldLabel, outputFields, type CommandSpec, type FlagSpec, type OpCommandSpec, type OutputField } from "../shared/capabilities/cli";
import { EXIT_CODES } from "../shared/capabilities/errors";
import { GROUP_TITLES, GROUPS, type Group } from "../shared/capabilities/types";
import { OP_SCHEMAS } from "../shared/capabilities/ops";
import { DEFAULT_URL } from "./config";
import { exampleOp, opTable } from "./edit";
import { cliText } from "./hints";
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
  if (f.choices && f.arg === "<choice>") bits.push(`(one of: ${f.choices.map((c) => c.replace(/_/g, "-")).join(", ")})`);
  if (f.nullable && f.type !== "boolean") bits.push(`(--no-${f.name} clears it)`);
  if (f.type === "list") bits.push(`(${commaNote(f)})`);
  if (f.type === "json") bits.push("(JSON, @file or - for stdin)");
  else if (f.fromFile) bits.push("(@file or @- reads it)");
  if (f.type === "time" && !/time|frame/i.test(f.help)) bits.push("(a time: 90, 3s, 0:02;15, …)");
  if (f.required) bits.push("[required]");
  return bits.join(" ");
}

/** the JSON field a flag sets, when its name doesn't say it (`--at` -> start, `--fade-in` -> fade_in) */
function jsonField(f: FlagSpec): string | null {
  if (f.field === null) return null;
  return f.name !== f.field || f.aliases.length ? f.field : null;
}

function flagLines(flags: readonly FlagSpec[], opts: { json?: ReadonlySet<FlagSpec> } = {}): string[] {
  const shown = flags.filter((f) => !f.hidden);
  const w = Math.min(44, Math.max(...shown.map((f) => flagLabel(f).length), 10) + 2);
  return shown.map((f) => {
    const j = opts.json?.has(f) ? jsonField(f) : null;
    const help = cliText(flagHelp(f));
    return `  ${pad(flagLabel(f), w)}${j ? `[JSON ${j}] ${help.startsWith(`${j}: `) ? help.slice(j.length + 2) : help}` : help}`;
  });
}

/** extra lines in a command's help that only the CLI knows */
const CLI_NOTES: Record<string, string[]> = {
  cut_undo: [
    "Without --batch, ocl undo picks your newest edit (or redo) that is still in place, never an undo: `ocl undo; ocl undo` goes back two steps.",
    "Redo: `ocl redo` undoes your newest undo (an undo is a batch too); `ocl undo` right after it undoes the redo.",
  ],
  cut_doc_get: ["With --json it prints {doc, version, …} and writes no file unless -o says where."],
  cut_doc_put: ["On a conflict (the cut moved on since --base-version) the cut as it is now is saved next to FILE as FILE.vN.json and the error prints the exact `ocl doc put … --base-version N` to run after you redo your change in it."],
};

function globalLines(): string[] {
  const g = Object.entries(GLOBAL_FLAGS).map(([name, x]) => ({ name, short: x.short, arg: x.arg, type: x.arg ? "string" : "boolean", help: x.help }));
  const w = Math.max(...g.map((f) => flagLabel({ ...f, type: f.arg ? "string" : "x" }).length)) + 2;
  return g.map((f) => `  ${pad(flagLabel({ ...f, type: f.arg ? "string" : "x" }), w)}${f.help}`);
}

const firstSentence = (s: string) => s.replace(/\s+/g, " ").trim();
const SWITCHES = "Switches turn off with --no-<name>; flags may come in any order, before or after arguments.";

/** a field table: `  audio_levels {lufs, peak_db, mean_db, true_peak_db}   the mix's measured loudness, once ready` */
function fieldRows(fields: readonly OutputField[]): string[] {
  // long labels ("progress {step, …}") don't widen the column; their text follows after two spaces
  const w = Math.max(...fields.map((f) => outputFieldLabel(f).length).filter((n) => n <= 40), 8) + 2;
  return fields.map((f) => `  ${pad(outputFieldLabel(f), w)}${firstSentence(f.help)}`.trimEnd());
}

/** a key the CLI adds to an answer (`file`) */
const cliField = (name: string, help: string): OutputField => ({ name, keys: [], list: false, help });

/** `{id, cut_id, …, audio_levels {lufs, peak_db, mean_db, true_peak_db}, …}` */
const compactFields = (fields: readonly OutputField[]): string => `{${fields.map(outputFieldLabel).join(", ")}}`;

/** the render object's fields, from the registry (RenderOut, as render_get answers it) */
function renderFields(): OutputField[] {
  const cap = commandTable().find((x) => x.cap.name === "render_get")?.cap;
  return cap ? outputFields(cap, "render") : [];
}

/**
 * Lines under `--json prints …` that spell out an answer's object, generated from the output
 * schema so they never drift: the render's fields (status, range, duration_frames, size,
 * audio_levels {lufs, peak_db, mean_db, true_peak_db}, watch_url, …) on every render command.
 */
function jsonDetail(e: Entry): string[] {
  switch (e.cap.name) {
    case "render_create":
      return [
        ...fieldRows([cliField("file", "where the MP4 was saved"), cliField("name", "the server's file name for it (the cut's name .mp4)"), cliField("size", "its bytes")]),
        "render (the same as `ocl render show RENDER --json`):",
        ...fieldRows(renderFields()),
      ];
    case "render_get":
      return ["render:", ...fieldRows(renderFields())];
    case "render_cancel":
      return [`render: ${compactFields(renderFields())} (\`ocl render show --help\` describes each).`];
    case "render_list":
      return [`renders: [render, …], each ${compactFields(renderFields())} (\`ocl render show --help\` describes each).`];
    case "render_download":
      return [
        ...fieldRows([...outputFields(e.cap), cliField("file", "where it was saved (not with --url-only)")]),
        `The render itself (status, duration_frames, size, audio_levels {lufs, peak_db, mean_db, true_peak_db}): \`ocl render show RENDER --json\` prints {render: ${compactFields(renderFields())}}.`,
      ];
    default:
      return [];
  }
}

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
  const L: string[] = [`${cliText(spec.summary).replace(/\.$/, "")}.`, "", `Usage: ${spec.usage}`];
  if (spec.aliases.length) L.push(`Also:  ${spec.aliases.map((a) => `ocl ${a.join(" ")}`).join(", ")}`);
  L.push("", cliText(firstSentence(cap.description), { capability: cap.name }));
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
  for (const n of CLI_NOTES[cap.name] ?? []) L.push(n);
  const ex = cap.examples.filter((x) => x.cli);
  if (ex.length) L.push("", "Examples:", ...ex.map((x) => `  ${x.cli}${x.title ? `    # ${x.title}` : ""}`));
  L.push("", `--json prints ${outputKeys(e)}; errors {"error": {code, message, hint, …}}.`);
  L.push(...jsonDetail(e));
  L.push(`MCP tool: ${cap.name} (ocl call ${cap.name} '{…}' sends raw arguments).`);
  const siblings = commandTable().filter((x) => x !== e && x.spec.path[0] === spec.path[0] && x.spec.path.length > 1);
  if (siblings.length && spec.path.length > 1) L.push(`Related: ${siblings.map((x) => `ocl ${x.spec.path.join(" ")}`).join(", ")}`);
  L.push("", "Global options:", ...globalLines());
  return L.join("\n");
}

/** an op's line in `ocl edit --help`: the first sentence of the op, or the alias's own line */
const opLine = (o: OpCommandSpec): string => (o.alias ? firstSentence(o.summary) : firstSentence(o.summary).split(/(?<=\.)\s/)[0]);

export function editHelp(e: Entry): string {
  const all = [...opTable().values()];
  const ops = all.filter((o) => !o.alias);
  const shortcuts = all.filter((o) => o.alias);
  const w = Math.max(...all.map((o) => o.name.length)) + 2;
  const L = [
    "Edit the timeline as you: one op from flags, or a batch of ops (atomic: all or nothing).",
    "",
    "Usage: ocl edit [CUT] <op> ARGS… [--field value…] [--dry-run] [--sync-lock]",
    "       ocl edit [CUT] OPS.json|-        (or --ops '[…]' | @file | -)",
    "",
    "Every op is shown live to everyone in the cut as one change under your name. `ocl undo`",
    "reverts your last batch (--batch ID for another), `ocl redo` brings it back. Times: frames (90),",
    "3s, 1.5s, 45f, 0:02 (M:SS), 0:02;15 (M:SS;FF), clip:Intro:end+0.5s, scene:#2, marker:Beat, end.",
    "Refs: ids (c_…, t_…), exact names, V1@2s (the clip on V1 at 2 s), V1#3 (3rd clip on V1), #2 (2nd",
    "scene/marker), @selection. Lists: repeat the flag or use commas (ocl edit ripple-delete c_ab12,c_cd34,",
    '--tracks V1,A1); the exact name of a clip, scene, chapter or marker stays whole ("Hello, world").',
    "",
    "Flags and JSON ops are the same fields: --fade-in is fade_in, --at is start, --style-color is",
    "style.color, --x is transform.x (each op's --help shows the [JSON name] and one JSON op).",
    "",
    "Ops (`ocl edit <op> --help` for each):",
    ...ops.map((o) => `  ${pad(o.name, w)}${opLine(o)}`),
    "",
    "Shortcuts (an op with some fields set; same flags as that op):",
    ...shortcuts.map((o) => `  ${pad(o.name, w)}${opLine(o)}`),
    "",
    "Options (with every op):",
    ...flagLines(e.spec.flags.filter((f) => f.field !== null)),
    "",
    "Examples:",
    "  ocl edit add-clip ./logo.png --position top-right --scale 0.15 --at 2s --duration 3s --track V2   # uploaded first",
    "  ocl edit add-clip music.wav --track A1 --at 0 --end end --target-lufs -16",
    '  ocl edit title "Hello" --preset lower-third --subtitle "Exowatt" --at 0.5s',
    "  ocl edit ripple-delete c_ab12 V1@0:12",
    "  ocl edit set-clip Intro --fade-out 0.5s --gain-db -6",
    "  ocl edit set-clip Logo --x 0.85 --y 0.15 --scale 0.2",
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

export async function opHelp(o: OpCommandSpec, editFlags: readonly FlagSpec[]): Promise<string> {
  // a shortcut: its own line first ("ocl edit insert = add_clip mode:insert: …"), then the op's
  const L = o.alias ? [`ocl edit ${o.name} ${firstSentence(o.summary)}`, "", `${o.op}: ${firstSentence(o.opSummary)}`, "", `Usage: ${o.usage}`] : [`${firstSentence(o.summary)}`, "", `Usage: ${o.usage}`];
  if (Object.keys(o.presets).length) L.push(`Is: ${o.op} with ${JSON.stringify(o.presets)}`);
  else L.push(`Op: {"op": "${o.op}", …} in a batch`);
  const example = o.examples.length ? await exampleOp(o.examples[0]).catch(() => null) : null;
  if (example) L.push("", "As a JSON op (an --ops file or `ocl edit -`; fields are the [JSON …] names below):", `  ${o.examples[0]}`, `  = ${JSON.stringify(example)}`);
  if (o.positionals.length) {
    L.push("", "Arguments:");
    const w = Math.max(...o.positionals.map((p) => p.label.length)) + 4;
    for (const p of o.positionals) {
      const f = o.flags.find((x) => x.field === p.field);
      L.push(`  ${pad(p.label + (p.variadic ? "…" : ""), w)}${f ? `same as --${f.name}` : p.field}${p.optional ? " (optional)" : ""}`);
    }
  }
  L.push("", "Options:", ...flagLines([...o.flags, ...editFlags], { json: new Set(o.flags) }));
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
  let t = cliText(spec.summary.replace(/:\s*`ocl .*$/, "").replace(/\.$/, "")).replace(/`/g, "");
  if (spec.transfer === "download" && /^Get a short-lived signed URL to download /.test(t)) t = t.replace(/^Get a short-lived signed URL to download /, "Download ").replace(/$/, " to a file (--url-only: the signed URL)");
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
      const summary = e.cap.name === "cut_edit" ? "Edit the timeline: a batch of ops (a JSON file, - for stdin, or --ops); atomic" : shortSummary(e.spec, 80);
      L.push(`  ${pad(synopsis(e.spec), w)}${summary}${alias ? ` (ocl ${alias[0]})` : ""}`);
      const redo = e.cap.name === "cut_undo" ? LOCAL_COMMANDS.find((c) => c.name === "redo") : undefined;
      if (redo) L.push(`  ${pad(redo.usage.replace(/^ocl /, "").replace(/ \[--.*$/, ""), w)}${redo.summary}`);
    }
    if (g === "timeline") {
      L.push(`  ${pad("edit [CUT] <op> …", w)}one edit op from flags: add-clip, title, trim, split, … (\`ocl edit --help\` lists all ${opTable().size})`);
    }
  }
  L.push("", "This CLI:");
  for (const c of LOCAL_COMMANDS) if (c.name !== "redo") L.push(`  ${pad(c.usage.replace(/^ocl /, "").replace(/ \[--.*$/, ""), w)}${c.summary}`);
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
