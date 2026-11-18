/**
 * `ocl edit`: the timeline's edit batch (MCP `cut_edit`), two ways.
 *
 * - Sugar, one op from flags: `ocl edit [CUT] <op> POSITIONALS… [--field value…]` (ops in kebab
 *   case from `opCommandSpecs()`, plus the CLI aliases ripple-delete, lift, insert, overwrite,
 *   append, blade, nudge, crossfade, dip-black). A local file given as media (`./logo.png`, or an
 *   existing file the bin has no media of that name for) is uploaded first and used by id.
 * - A batch: `ocl edit [CUT] OPS.json|-` or `--ops '[…]'|@file|-` (an array of ops, or
 *   `{"ops": […]}`); files are sent as they are (no uploads).
 * Both take `--dry-run/-n`, `--sync-lock`, `--idempotency-key`.
 */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { PassThrough } from "node:stream";
import { GLOBAL_FLAGS, opCommandSpecs, type OpCommandSpec } from "../shared/capabilities/cli";
import { nearest, parseArgv, type Parsed } from "./argv";
import type { Ctx } from "./context";
import { settleCommaHolds } from "./commas";
import { explicitPath } from "./files";
import type { HintScope } from "./hints";
import { CliError, UsageError } from "./http";
import type { ToolResult } from "./mcp";
import { present } from "./present";
import { buildInput, call, commandTable, complete, planFiles, prepare, uploadOne, type Entry } from "./run";
import { Inputs } from "./values";

type Obj = Record<string, unknown>;

let OPS: Map<string, OpCommandSpec> | null = null;
/** the `ocl edit` sub-commands by name (kebab; snake case is accepted too) */
export function opTable(): Map<string, OpCommandSpec> {
  OPS ??= new Map(opCommandSpecs().map((o) => [o.name, o]));
  return OPS;
}

export function findOp(word: string): OpCommandSpec | undefined {
  return opTable().get(word.toLowerCase().replace(/_/g, "-"));
}

export function editEntry(): Entry {
  return commandTable().find((e) => e.cap.name === "cut_edit")!;
}

/** cut_edit's own flags (they work with every op) */
const EDIT_FIELDS = new Set(["cut", "dry_run", "sync_lock", "idempotency_key"]);

/** flags that take a value before the op word (`ocl edit --cut X add-clip …`) */
function takesValue(tok: string): boolean {
  const name = tok.replace(/^-+/, "").split("=")[0];
  if (tok.includes("=")) return false;
  if (name in GLOBAL_FLAGS) return !!GLOBAL_FLAGS[name].arg;
  return ["cut", "ops", "idempotency-key"].includes(name);
}

/** where the op word is (the first or second word), or null for a batch */
export function locateOp(argv: readonly string[]): { at: number; op: OpCommandSpec; cutAt: number | null } | null {
  const words: number[] = [];
  for (let i = 0; i < argv.length && words.length < 2; i++) {
    const t = argv[i];
    if (t === "--") break;
    if (t.startsWith("-") && t !== "-" && !/^-\d/.test(t)) {
      if (takesValue(t)) i++;
      continue;
    }
    words.push(i);
  }
  for (const [k, i] of words.entries()) {
    const op = findOp(argv[i]);
    if (op) return { at: i, op, cutAt: k === 1 ? words[0] : null };
  }
  return null;
}

/** the parse of a sugar command line: op flags + cut_edit's own */
export function sugarFlags(op: OpCommandSpec) {
  return [...op.flags, ...editEntry().spec.flags.filter((f) => f.field !== null && EDIT_FIELDS.has(f.field))];
}

export function parseSugar(argv: readonly string[]): { op: OpCommandSpec; parsed: Parsed; cutWord: string | null } | null {
  const hit = locateOp(argv);
  if (!hit) return null;
  const rest = argv.filter((_, i) => i !== hit.at && i !== hit.cutAt);
  const parsed = parseArgv(rest, sugarFlags(hit.op), `ocl edit ${hit.op.name}`);
  return { op: hit.op, parsed, cutWord: hit.cutAt === null ? null : argv[hit.cutAt] };
}

/** run `ocl edit …` (sugar or batch); argv is everything after `edit` */
export async function runEdit(ctx: Ctx, argv: readonly string[], parsedBatch: Parsed | null, sugar: ReturnType<typeof parseSugar>): Promise<number> {
  if (sugar) return runSugar(ctx, sugar);
  const p = await prepare(ctx, editEntry(), parsedBatch!);
  if (p.input.ops !== undefined) p.input.ops = normalizeOps(p.input.ops);
  complete(ctx, p);
  ctx.noticeFromConfig();
  return finish(ctx, await scoped(call(ctx, "cut_edit", p.input), { capability: "cut_edit", batch: true }), { capability: "cut_edit", batch: true });
}

/** server errors about an edit speak its language: a batch's JSON fields, or one op's flags */
async function scoped<T>(p: Promise<T>, scope: HintScope): Promise<T> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof CliError && err.fromServer) err.scope = { ...err.scope, ...scope };
    throw err;
  }
}

/** `[op, …]`, `{"ops": [op, …]}` or one op object → the ops array */
export function normalizeOps(v: unknown): unknown[] {
  const ops = Array.isArray(v) ? v : v && typeof v === "object" && Array.isArray((v as Obj).ops) ? ((v as Obj).ops as unknown[]) : v && typeof v === "object" && typeof (v as Obj).op === "string" ? [v] : null;
  if (!ops) throw new UsageError("OPS must be a JSON array of ops, {\"ops\": [...]}, or one op object.", "Example: [{\"op\":\"split\",\"at\":\"4s\"}]. `ocl edit --help` lists the ops.");
  if (!ops.length) throw new UsageError("OPS has no ops: give at least one.", "Example: [{\"op\":\"split\",\"at\":\"4s\"}].");
  return ops;
}

async function runSugar(ctx: Ctx, s: NonNullable<ReturnType<typeof parseSugar>>): Promise<number> {
  const { op, parsed } = s;
  const name = `ocl edit ${op.name}`;
  const flags = sugarFlags(op);
  const { input, holds } = await buildInput(ctx, flags, op.positionals, parsed, { name, presets: op.presets });
  const edit: Obj = {};
  const fields: Obj = {};
  for (const [k, v] of Object.entries(input)) (EDIT_FIELDS.has(k) && !(k in op.presets) && !op.flags.some((f) => f.field === k) ? edit : fields)[k] = v;
  if (s.cutWord !== null) {
    if (edit.cut !== undefined) throw new UsageError(`${name}: the cut is given twice (${s.cutWord} and --cut).`);
    edit.cut = s.cutWord;
  }
  if (edit.cut === undefined) edit.cut = ctx.needCut("ocl edit");
  edit.idempotency_key ??= `ocl-${randomUUID()}`;
  ctx.noticeFromConfig();
  // `--clips "Hello, world"`: one clip when the cut has one of that exact name, else two refs
  if (holds.length) await settleCommaHolds(ctx, edit.cut, fields, holds);
  // a local file as media: upload it first (only here, never inside --ops files)
  if (typeof fields.media === "string" && (await isLocalMedia(ctx, edit.cut, fields.media))) {
    const [f] = await planFiles(ctx, [fields.media]);
    ctx.out.note(ctx.out.ec.dim(`Uploading ${f.name} into the bin first…`));
    const media = await uploadOne(ctx, edit.cut, f, { idempotency_key: `${String(edit.idempotency_key)}-media` }, { wait: true, timeout: Number.POSITIVE_INFINITY, label: f.name });
    if (media.status !== "ready") throw new UsageError(`${f.name} was uploaded but could not be processed (${String(media.error ?? media.status)}); nothing was edited.`, `See it with: ocl media show ${String(media.id)}`);
    fields.media = media.id;
  }
  // `--x 0.2 --y 0.8 --scale 0.25`: with an exact centre, --scale is the transform's scale
  const tr = fields.transform;
  if (tr && typeof tr === "object" && fields.scale !== undefined && fields.position === undefined && fields.margin === undefined && (tr as Obj).scale === undefined) {
    (tr as Obj).scale = fields.scale;
    delete fields.scale;
  }
  const one = { op: op.op, ...fields };
  const r = await scoped(call(ctx, "cut_edit", { ...edit, ops: [one] }), { capability: "cut_edit", op: op.op });
  return finish(ctx, r, { capability: "cut_edit", op: op.op });
}

/** a media value that names a local file to upload (and not media already in the bin) */
async function isLocalMedia(ctx: Ctx, cut: unknown, v: string): Promise<boolean> {
  if (!ctx.inputs.isFile(v)) {
    if (explicitPath(v)) throw new UsageError(`${v}: no such file.`, "Give a file that exists, or the name/id of media in the bin (`ocl media ls`).");
    return false;
  }
  if (explicitPath(v)) return true;
  if (!/\.[a-z0-9]{2,5}$/i.test(v)) return false;
  // a bare name that is also a file here: the bin's media of that name wins
  const r = await call(ctx, "media_list", { cut, query: basename(v) });
  const list = ((r.structuredContent?.media as Obj[] | undefined) ?? []).filter((m) => String(m.name).toLowerCase() === basename(v).toLowerCase());
  return list.length === 0;
}

function finish(ctx: Ctx, r: ToolResult, scope: HintScope): number {
  if (ctx.flags.json) {
    ctx.out.json(r.structuredContent ?? {});
    return 0;
  }
  present(ctx, "cut_edit", r, scope);
  const sc = (r.structuredContent ?? {}) as Obj;
  if (sc.written === true && typeof sc.batch_id === "string") ctx.out.note(ctx.out.ec.dim(`Undo it: ocl undo --batch ${sc.batch_id}`));
  return 0;
}

/** split an example command line into words (single and double quotes, backslash escapes) */
export function shellWords(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && i + 1 < line.length) cur += line[++i];
      else cur += c;
    } else if (c === "'" || c === '"') {
      q = c;
      has = true;
    } else if (c === "\\" && i + 1 < line.length) {
      cur += line[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else if (c === "#" && !cur && !has) break;
    else cur += c;
  }
  if (has || cur) out.push(cur);
  return out;
}

/**
 * The JSON op an `ocl edit <op> …` example line sends (what to put in an --ops file), parsed by
 * the real parser; a local file given as media shows as its bin name (files in --ops are not
 * uploaded). Null when the line is not an `ocl edit <op>` command.
 */
export async function exampleOp(line: string, cwd = "/nonexistent-ocl-example"): Promise<Obj | null> {
  const words = shellWords(line);
  if (words[0] !== "ocl" || words[1] !== "edit") return null;
  const s = parseSugar(words.slice(2));
  if (!s) return null;
  const stdin = new PassThrough();
  stdin.end();
  const ctx = { inputs: new Inputs(cwd, stdin as never, {}) } as unknown as Ctx;
  const { input } = await buildInput(ctx, sugarFlags(s.op), s.op.positionals, s.parsed, { name: `ocl edit ${s.op.name}`, presets: s.op.presets });
  const op: Obj = { op: s.op.op };
  for (const p of s.op.positionals) if (p.field in input) op[p.field] = input[p.field];
  for (const [k, v] of Object.entries(input)) if (!(k in op) && (!EDIT_FIELDS.has(k) || k in s.op.presets || s.op.flags.some((f) => f.field === k))) op[k] = v;
  if (typeof op.media === "string" && explicitPath(op.media)) op.media = basename(op.media);
  return op;
}

/** an unknown op word right after CUT: name the nearest ops */
export function opSuggestions(word: string): string[] {
  return nearest(word, opTable().keys());
}
