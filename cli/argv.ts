/**
 * The command line, parsed the same way for every command: global flags anywhere (before `--`),
 * the command path as the longest known run of leading words, then the command's own flags
 * (FlagSpec, derived from the registry by shared/capabilities/cli.ts) and positionals.
 *
 * - `--name value`, `--name=value`, `-x value`, `-xvalue`, grouped boolean shorts (`-yn`);
 * - booleans `--x` / `--no-x` / `--x=false`; a nullable field's `--no-x` sends null (clears it);
 * - a flag that takes a value always takes the next token, even one starting with "-" (`--by -1f`),
 *   unless it is another known flag (then the value is missing);
 * - a token that starts with "-" and a digit is a positional (`-12f` as a signed time);
 * - `--` ends the flags; `-` is a positional (stdin).
 * Unknown flags are usage errors (exit 2) that name the nearest real flag.
 */
import { GLOBAL_FLAGS, type FlagSpec } from "../shared/capabilities/cli";
import { UsageError } from "./http";

export interface Globals {
  url?: string;
  as?: string;
  json: boolean;
  yes: boolean;
  quiet: boolean;
  help: boolean;
  version: boolean;
}

/** a flag's raw value as typed: a string, or true/false for booleans, or null for `--no-x` on a nullable field */
export type RawValue = string | boolean | null;

export interface Parsed {
  globals: Globals;
  /** raw values per flag name, in the order given */
  values: Map<string, RawValue[]>;
  positionals: string[];
}

const GLOBAL_VALUE = new Set(Object.entries(GLOBAL_FLAGS).filter(([, g]) => !!g.arg).map(([n]) => n));
const GLOBAL_SHORT = new Map(Object.entries(GLOBAL_FLAGS).flatMap(([n, g]) => (g.short ? [[g.short, n] as const] : [])));

export function emptyGlobals(): Globals {
  return { json: false, yes: false, quiet: false, help: false, version: false };
}

/** Levenshtein distance (small strings) */
export function distance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

/** the closest names to `word` (distance ≤ max(2, a third of its length)), best first */
export function nearest(word: string, names: Iterable<string>, limit = 3): string[] {
  const w = word.toLowerCase();
  const scored: [string, number][] = [];
  for (const n of new Set(names)) {
    const d = distance(w, n.toLowerCase());
    const prefix = n.toLowerCase().startsWith(w) || w.startsWith(n.toLowerCase());
    if (d <= Math.max(2, Math.floor(w.length / 3)) || (prefix && Math.min(w.length, n.length) >= 3)) scored.push([n, prefix ? Math.min(d, 1) : d]);
  }
  return scored.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([n]) => n);
}

/**
 * The command path: the leading words of argv (global flags and their values skipped), stopping at
 * the first other flag or `--`. Returns the words and their indexes in argv.
 */
export function leadingWords(argv: string[]): { words: string[]; at: number[] } {
  const words: string[] = [];
  const at: number[] = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--") break;
    if (t.startsWith("--")) {
      const name = t.slice(2).split("=")[0];
      if (!(name in GLOBAL_FLAGS)) break;
      if (GLOBAL_VALUE.has(name) && !t.includes("=")) i++;
      continue;
    }
    if (t.startsWith("-") && t.length > 1 && !/^-\d/.test(t)) {
      const shorts = t.slice(1);
      if ([...shorts].every((s) => GLOBAL_SHORT.has(s))) continue;
      break;
    }
    words.push(t);
    at.push(i);
  }
  return { words, at };
}

const BOOL_TRUE = new Set(["true", "yes", "1", "on"]);
const BOOL_FALSE = new Set(["false", "no", "0", "off"]);

function parseBool(name: string, v: string): boolean {
  const s = v.trim().toLowerCase();
  if (BOOL_TRUE.has(s)) return true;
  if (BOOL_FALSE.has(s)) return false;
  throw new UsageError(`--${name} is a switch: give it alone (--${name}), or --no-${name}; got “${v}”.`);
}

/**
 * Parse argv (the command path already removed) against the command's flags and the global
 * flags. `command` names the command in messages ("ocl media upload").
 */
export function parseArgv(argv: string[], flags: readonly FlagSpec[], command: string): Parsed {
  const byName = new Map<string, FlagSpec>();
  const byShort = new Map<string, FlagSpec>();
  for (const f of flags) {
    byName.set(f.name, f);
    for (const a of f.aliases) byName.set(a, f);
    if (f.short) byShort.set(f.short, f);
  }
  const globals = emptyGlobals();
  const values = new Map<string, RawValue[]>();
  const positionals: string[] = [];
  const put = (f: FlagSpec, v: RawValue) => {
    const list = values.get(f.name) ?? [];
    list.push(v);
    values.set(f.name, list);
  };
  const helpFor = `(\`${command} --help\` lists them)`;
  const isKnownFlag = (t: string): boolean => {
    if (t.startsWith("--")) {
      const n = t.slice(2).split("=")[0];
      return n in GLOBAL_FLAGS || byName.has(n) || (n.startsWith("no-") && byName.has(n.slice(3)));
    }
    return false;
  };
  const setGlobal = (name: string, value: string | true) => {
    switch (name) {
      case "url":
      case "as":
        globals[name] = String(value);
        break;
      case "json":
      case "yes":
      case "quiet":
      case "help":
      case "version":
        globals[name] = value === true ? true : parseBool(name, String(value));
        break;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (t === "-" || !t.startsWith("-") || /^-\.?\d/.test(t)) {
      positionals.push(t);
      continue;
    }
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = eq >= 0 ? t.slice(2, eq) : t.slice(2);
      const inline = eq >= 0 ? t.slice(eq + 1) : undefined;
      const f = byName.get(name);
      if (!f && name in GLOBAL_FLAGS) {
        if (GLOBAL_VALUE.has(name)) {
          const v = inline ?? argv[++i];
          if (v === undefined || isKnownFlag(v)) throw new UsageError(`--${name} needs a value (${GLOBAL_FLAGS[name].arg}).`);
          setGlobal(name, v);
        } else setGlobal(name, inline ?? true);
        continue;
      }
      if (!f && name.startsWith("no-")) {
        const g = byName.get(name.slice(3));
        if (g && (g.type === "boolean" || g.nullable)) {
          if (inline !== undefined) throw new UsageError(`--${name} takes no value.`);
          put(g, g.type === "boolean" ? false : null);
          continue;
        }
      }
      if (!f) {
        const names = [...byName.keys(), ...Object.keys(GLOBAL_FLAGS)];
        // `--steps` for `--include-steps`: a whole word of a longer flag counts as close
        const part = names.filter((n) => n !== name && n.split("-").includes(name.replace(/^no-/, "")));
        const near = [...new Set([...nearest(name, names), ...part])].slice(0, 3);
        throw new UsageError(`Unknown option --${name} for ${command}.${near.length ? ` Did you mean ${near.map((n) => `--${n}`).join(" or ")}?` : ""}`, `${helpFor.slice(1, -1)}.`, { option: `--${name}`, nearest: near.map((n) => `--${n}`) });
      }
      if (f.type === "boolean") {
        put(f, inline === undefined ? true : parseBool(f.name, inline));
        continue;
      }
      const v = inline ?? argv[++i];
      if (v === undefined || (inline === undefined && isKnownFlag(v))) throw new UsageError(`--${f.name} needs a value (${f.arg || "a value"}).`, f.help ? `--${f.name}: ${f.help}` : undefined);
      put(f, v);
      continue;
    }
    // short flags: -x, -x value, -xvalue, -x=value, -yn
    const body = t.slice(1);
    for (let j = 0; j < body.length; j++) {
      const s = body[j];
      const f = byShort.get(s);
      const g = f ? undefined : GLOBAL_SHORT.get(s);
      if (!f && !g) {
        const all = [...byShort.keys(), ...GLOBAL_SHORT.keys()].map((x) => `-${x}`).join(", ");
        throw new UsageError(`Unknown option -${s} for ${command}${all ? ` (short options: ${all})` : ""}.`, `${helpFor.slice(1, -1)}.`, { option: `-${s}` });
      }
      if (g) {
        if (GLOBAL_VALUE.has(g)) throw new UsageError(`-${s} needs a value.`);
        setGlobal(g, true);
        continue;
      }
      if (f!.type === "boolean") {
        put(f!, true);
        continue;
      }
      let v = body.slice(j + 1);
      if (v.startsWith("=")) v = v.slice(1);
      if (!v) {
        v = argv[++i];
        if (v === undefined || isKnownFlag(v)) throw new UsageError(`-${s} (--${f!.name}) needs a value (${f!.arg || "a value"}).`);
      }
      put(f!, v);
      break;
    }
  }
  return { globals, values, positionals };
}

/** the last value of a flag (repeated flags: the last one wins), or undefined */
export function lastValue(p: Parsed, name: string): RawValue | undefined {
  const list = p.values.get(name);
  return list && list.length ? list[list.length - 1] : undefined;
}

export function flagString(p: Parsed, name: string): string | undefined {
  const v = lastValue(p, name);
  return typeof v === "string" ? v : undefined;
}

export function flagBool(p: Parsed, name: string): boolean {
  return lastValue(p, name) === true;
}
