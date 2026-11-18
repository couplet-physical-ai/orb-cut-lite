/**
 * From typed text to input values, per flag type (shared/capabilities/cli.ts FlagType):
 * numbers parsed, times as integers when they are digits (else the string, read by the server's
 * time grammar), enums checked (`-` may stand for `_`), lists repeatable (or one JSON array, or a
 * comma list by the field's CommaRule: `--tracks A1,V1`, `--at 1s,3s`), JSON
 * inline / `@file` / `@-` / a file path, and `@file` / `@-` for string fields that allow it
 * (`--prompt @brief.md`; `@@x` is a literal "@x"). Stdin is read at most once per command.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { FlagSpec, FlagType } from "../shared/capabilities/cli";
import { nearest, type RawValue } from "./argv";
import { UsageError } from "./http";
import type { InStream } from "./output";

/** what reading files and stdin needs */
export class Inputs {
  private stdinText: string | null = null;
  private stdinUsedBy: string | null = null;

  constructor(
    readonly cwd: string,
    readonly stdin: InStream,
    readonly env: NodeJS.ProcessEnv,
  ) {}

  path(p: string): string {
    if (p === "~" || p.startsWith("~/")) return resolve(this.env.HOME?.trim() || homedir(), p.slice(2));
    return resolve(this.cwd, p);
  }

  isFile(p: string): boolean {
    try {
      return statSync(this.path(p)).isFile();
    } catch {
      return false;
    }
  }

  readFile(p: string, what: string): Buffer {
    const full = this.path(p);
    if (!existsSync(full)) throw new UsageError(`${what}: no such file ${p}.`);
    try {
      return readFileSync(full);
    } catch (err) {
      throw new UsageError(`${what}: can't read ${p} (${(err as Error).message}).`);
    }
  }

  /** everything on stdin (once; a second reader is a usage error) */
  async readStdin(who: string): Promise<string> {
    if (this.stdinText !== null) {
      if (this.stdinUsedBy !== who) throw new UsageError(`Only one argument can come from stdin (${this.stdinUsedBy} already reads it).`);
      return this.stdinText;
    }
    this.stdinUsedBy = who;
    this.stdinText = await readAll(this.stdin);
    return this.stdinText;
  }

  get stdinIsTty(): boolean {
    return !!this.stdin.isTTY;
  }
}

/** everything on a stream */
export async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

/** digits (optionally signed) are frames, sent as an integer; anything else goes as typed */
export function timeValue(raw: string): number | string {
  const s = raw.trim();
  return /^[+-]?\d+$/.test(s) ? Number.parseInt(s, 10) : s;
}

/** does this look like a time or a position (for telling positionals apart; the server decides) */
export function looksLikeTime(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (!s) return false;
  if (/^[+-]?\d+(\.\d+)?\s*(f|frames?|s|secs?|seconds?|m|mins?|minutes?)?$/.test(s)) return true;
  if (/^[+-]?\d+m\s*\d+(\.\d+)?s$/.test(s)) return true;
  if (/^[+-]?\d+([:;]\d+)+$/.test(s)) return true;
  if (/^(start|end|append|playhead)(\s*[+-]\s*.+)?$/.test(s)) return true;
  if (/^(clip|scene|chapter|marker):.+/.test(s)) return true;
  return false;
}

export function looksLikeEmail(raw: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(raw.trim());
}

function normalizeChoice(raw: string, choices: readonly string[], label: string): string {
  const s = raw.trim();
  const exact = choices.find((c) => c === s);
  if (exact) return exact;
  const norm = s.toLowerCase().replace(/-/g, "_");
  const hit = choices.find((c) => c.toLowerCase() === norm || c.toLowerCase().replace(/-/g, "_") === norm);
  if (hit) return hit;
  const near = nearest(s, choices);
  throw new UsageError(`${label} is one of ${choices.join(", ")}; got “${raw}”.${near.length ? ` Did you mean ${near[0]}?` : ""}`, `Valid values: ${choices.join(", ")}.`, { valid: choices, ...(near.length ? { nearest: near } : {}) });
}

function numberValue(raw: string, label: string): number {
  const s = raw.trim();
  const n = s === "" ? Number.NaN : Number(s);
  if (!Number.isFinite(n)) throw new UsageError(`${label} takes a number; got “${raw}”.`);
  return n;
}

/** JSON from text: inline JSON, `@file`, `@-` (stdin), `-` (stdin), or the path of a file */
export async function jsonValue(raw: string, label: string, inputs: Inputs): Promise<unknown> {
  let text: string;
  let source: string;
  if (raw === "-" || raw === "@-") {
    text = await inputs.readStdin(label);
    source = "stdin";
  } else if (raw.startsWith("@") && !raw.startsWith("@@")) {
    text = inputs.readFile(raw.slice(1), label).toString("utf8");
    source = raw.slice(1);
  } else {
    const s = raw.startsWith("@@") ? raw.slice(1) : raw;
    const t = s.trim();
    if (/^[[{"]/.test(t) || /^(-?\d|true$|false$|null$)/.test(t)) {
      text = s;
      source = label;
    } else if (inputs.isFile(s)) {
      text = inputs.readFile(s, label).toString("utf8");
      source = s;
    } else {
      throw new UsageError(`${label} takes JSON (inline, @file or - for stdin); “${raw.length > 60 ? `${raw.slice(0, 60)}…` : raw}” is neither JSON nor a file.`);
    }
  }
  if (!text.trim()) throw new UsageError(`${label}: ${source === "stdin" ? "stdin is empty" : `${source} is empty`}.`);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new UsageError(`${label}: ${source === label ? "not" : `${source} is not`} valid JSON (${(err as Error).message}).`);
  }
}

/** a string that may come from a file (`@path`, `@-`); `@@x` is "@x" */
export async function textValue(raw: string, label: string, inputs: Inputs, fromFile: boolean): Promise<string> {
  if (!fromFile) return raw;
  if (raw === "@-") return (await inputs.readStdin(label)).replace(/\r?\n$/, "");
  if (raw.startsWith("@@")) return raw.slice(1);
  if (raw.startsWith("@") && raw.length > 1) return inputs.readFile(raw.slice(1), label).toString("utf8").replace(/\r?\n$/, "");
  return raw;
}

/** base64 for media_import `data`: a base64 text file as is, any other file encoded */
export async function base64Value(raw: string, label: string, inputs: Inputs): Promise<string> {
  if (raw === "@-") return (await inputs.readStdin(label)).replace(/\s+/g, "");
  if (raw.startsWith("@") && !raw.startsWith("@@")) {
    const buf = inputs.readFile(raw.slice(1), label);
    const text = buf.toString("latin1");
    if (/^[A-Za-z0-9+/=\s]+$/.test(text) && text.replace(/\s+/g, "").length % 4 === 0) return text.replace(/\s+/g, "");
    return buf.toString("base64");
  }
  return raw.startsWith("@@") ? raw.slice(1) : raw.replace(/\s+/g, "");
}

async function scalar(type: FlagType, raw: string, f: FlagSpec, label: string, inputs: Inputs): Promise<unknown> {
  switch (type) {
    case "number":
      return numberValue(raw, label);
    case "time":
      return timeValue(raw);
    case "enum":
      return normalizeChoice(raw, f.choices ?? [], label);
    case "json":
      return jsonValue(raw, label, inputs);
    case "boolean":
      return BOOL.has(raw.toLowerCase()) ? raw.toLowerCase() === "true" || raw === "1" || raw.toLowerCase() === "yes" : raw;
    default:
      if (f.field === "data") return base64Value(raw, label, inputs);
      return textValue(raw, label, inputs, f.fromFile);
  }
}
const BOOL = new Set(["true", "false", "1", "0", "yes", "no"]);

/**
 * A name-like ref list value that has a comma (`--clips "Hello, world"`): split for now; the caller
 * puts the whole value back when the cut has a thing of that exact name (cli/commas.ts).
 */
export interface CommaHold {
  /** the input field ("clips") */
  field: string;
  kind: "clip" | "scene" | "chapter" | "marker";
  /** the value as typed */
  whole: string;
  /** where its pieces start in the list, and how many there are */
  at: number;
  count: number;
}

/** ids and ref patterns: never a name (c_ab12, #2, @selection, @0:12, V1@2s, V1#3) */
const STRUCTURED_REF = /^(?:(?:c|t|s|ch|k)_[a-z0-9_]+|#\d+|@\S+|[^\s@#,]+@\S+|[^\s@#,]+#\d+)$/i;

/**
 * A list flag's value split at its commas by the flag's rule (shared/capabilities/cli.ts CommaRule):
 * the trimmed, non-empty pieces. "times": a piece that is not a time stays with the one before it
 * ("clip:Hello, world:end" is one anchor).
 */
export function splitCommas(raw: string, rule: NonNullable<FlagSpec["comma"]>): string[] {
  if (!raw.includes(",")) return [raw];
  const parts = raw.split(",");
  const out: string[] = [];
  for (const p of parts) {
    if (rule === "times" && out.length && p.trim() && !looksLikeTime(p)) out[out.length - 1] += `,${p}`;
    else out.push(p);
  }
  return out.map((p) => p.trim()).filter((p) => p.length > 0);
}

export interface FlagValueOptions {
  /** a name-like ref list value with a comma was split: the caller may put it back whole */
  onHold?: (hold: Omit<CommaHold, "field">) => void;
}

/**
 * The input value of a flag from its raw values (repeated: lists collect, others take the last;
 * a list flag with a comma rule also splits each value at its commas).
 * `label` names it in errors ("--fade-in", "CLIP").
 */
export async function flagValue(f: FlagSpec, raws: readonly RawValue[], inputs: Inputs, label = `--${f.name}`, opts: FlagValueOptions = {}): Promise<unknown> {
  if (!raws.length) return undefined;
  if (f.type === "list") {
    const out: unknown[] = [];
    for (const r of raws) {
      if (r === null) return null;
      if (typeof r === "boolean") throw new UsageError(`${label} needs a value.`);
      const t = r.trim();
      if (t.startsWith("[")) {
        let arr: unknown;
        try {
          arr = JSON.parse(t);
        } catch {
          arr = null;
        }
        if (Array.isArray(arr)) {
          for (const a of arr) out.push(typeof a === "string" ? await scalar(f.item ?? "string", a, { ...f, fromFile: false }, label, inputs) : a);
          continue;
        }
      }
      const pieces = f.comma ? splitCommas(r, f.comma) : [r];
      if (!pieces.length) throw new UsageError(`${label} needs a value; got “${r}”.`);
      if (pieces.length > 1 && (f.comma === "clip" || f.comma === "scene" || f.comma === "chapter" || f.comma === "marker") && !pieces.every((p) => STRUCTURED_REF.test(p))) {
        opts.onHold?.({ kind: f.comma, whole: t, at: out.length, count: pieces.length });
      }
      for (const p of pieces) out.push(await scalar(f.item ?? "string", p, { ...f, type: f.item ?? "string", fromFile: false }, label, inputs));
    }
    return out;
  }
  const last = raws[raws.length - 1];
  if (last === null || typeof last === "boolean") {
    if (f.type === "boolean" || last === null) return last;
    throw new UsageError(`${label} needs a value (${f.arg}).`);
  }
  if (f.type === "boolean") return last;
  return scalar(f.type, last, f, label, inputs);
}

/** set a (possibly dotted) field on an input object: "style.color" */
export function setField(input: Record<string, unknown>, field: string, value: unknown): void {
  const dot = field.indexOf(".");
  if (dot < 0) {
    input[field] = value;
    return;
  }
  const head = field.slice(0, dot);
  const cur = input[head];
  const obj = cur && typeof cur === "object" && !Array.isArray(cur) ? (cur as Record<string, unknown>) : {};
  obj[field.slice(dot + 1)] = value;
  input[head] = obj;
}
