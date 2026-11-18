/**
 * Positionals are another way to give a command's fields (`ocl frame [CUT] TIME`). People and
 * agents leave optional ones out (`ocl frame 2s` uses the current cut), so the words are matched
 * to the positionals by what they look like: every way to split them in order is scored and the
 * best one wins (ties: fill from the left).
 *
 * - an existing file, an email, an https URL, a time, an enum choice, `-` (stdin) are strong
 *   signals for the fields that take them, and wrong for the ones that don't;
 * - a free-text field at the end (NAME, PROMPT, QUERY, TEXT) takes the extra words, joined with
 *   spaces (`ocl new Q4 recap`, `ocl ask CUT tighten the intro`); quote to be sure;
 * - a positional whose field was given as a flag is skipped.
 */
import type { FlagSpec } from "../shared/capabilities/cli";
import type { Positional } from "../shared/capabilities/types";
import { UsageError } from "./http";
import { looksLikeEmail, looksLikeTime, splitCommas, type Inputs } from "./values";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string): boolean => UUID.test(s.trim());
/** a UUID, a cut link (…/c/<uuid>) or a long hex id prefix: surely an id */
export function looksLikeId(s: string): boolean {
  const t = s.trim();
  return isUuid(t) || /\/c\/[0-9a-f-]{8,}/i.test(t) || /^[0-9a-f]{8}(-[0-9a-f]{0,4})*$/i.test(t);
}

/** free-text fields: a last positional of these takes the extra words */
const TEXT_FIELDS = new Set(["name", "prompt", "query", "text", "summary", "subtitle", "description"]);
const TIME_FIELDS = new Set(["at", "start", "end", "to", "by", "duration", "in", "out", "from"]);

export interface PositionalSlot extends Positional {
  /** the flag of the field (type, choices), when it has one */
  flag?: FlagSpec;
  /** reads stdin with `-` */
  stdin?: boolean;
}

/** how well a word fits a slot: >0 a strong fit, 0 neutral, <0 wrong (−5: surely wrong) */
export function fit(slot: PositionalSlot, word: string, inputs: Inputs): number {
  const w = word.trim();
  const f = slot.flag;
  if (w === "-") return slot.stdin ? 3 : -5;
  // a comma list for a list field fits as well as its worst piece (`ada@exowatt.com,bo@exowatt.com`)
  if (f?.type === "list" && f.comma && w.includes(",")) {
    const pieces = splitCommas(w, f.comma);
    if (pieces.length > 1) return Math.min(...pieces.map((p) => fit(slot, p, inputs)));
  }
  if (slot.local && slot.field === "files") return inputs.isFile(w) ? 2 : looksLikeTime(w) || looksLikeEmail(w) ? -5 : -3;
  switch (slot.field) {
    case "cut":
      if (looksLikeId(w)) return 2;
      if (/^https?:\/\//i.test(w) || looksLikeEmail(w) || inputs.isFile(w)) return -1;
      return looksLikeTime(w) ? -1 : 0;
    case "emails":
    case "email":
      return looksLikeEmail(w) ? 2 : -5;
    case "url":
      return /^https?:\/\//i.test(w) ? 2 : -5;
    case "version":
      return /^(\d+|latest)$/i.test(w) ? 2 : -5;
    case "media":
      if (looksLikeId(w) || /\.[a-z0-9]{2,4}$/i.test(w)) return 1;
      return looksLikeTime(w) ? -1 : 0;
  }
  if (slot.stdin && (f?.type === "json" || slot.field === "ops" || slot.field === "doc")) {
    if (inputs.isFile(w) || /^\s*[[{]/.test(w) || w.startsWith("@")) return 2;
    return -5;
  }
  if (f?.type === "enum" || (f?.type === "list" && f.choices)) {
    const norm = w.toLowerCase().replace(/-/g, "_");
    return (f.choices ?? []).some((c) => c.toLowerCase() === norm) ? 2 : -5;
  }
  if (f?.type === "time" || (f?.type === "list" && f.item === "time") || TIME_FIELDS.has(slot.field)) return looksLikeTime(w) ? 2 : -2;
  if (f?.type === "number") return /^[+-]?\d+(\.\d+)?$/.test(w) ? 2 : -5;
  if (looksLikeTime(w) && !TEXT_FIELDS.has(slot.field)) return -1;
  return 0;
}

export interface Assignment {
  /** words per slot index (empty: not given) */
  words: string[][];
  score: number;
}

/**
 * Match `words` to `slots` (in order). Throws a usage error naming what is missing or extra when
 * no split works. `command` names the command in messages.
 */
export function assignPositionals(slots: readonly PositionalSlot[], words: readonly string[], inputs: Inputs, command: string): Assignment {
  const n = slots.length;
  let best: Assignment | null = null;
  const lastJoin = n > 0 && !slots[n - 1].variadic && TEXT_FIELDS.has(slots[n - 1].field) && !slots[n - 1].local;
  const walk = (si: number, wi: number, acc: string[][], score: number) => {
    if (si === n) {
      if (wi !== words.length) return;
      if (!best || score > best.score) best = { words: acc.map((a) => [...a]), score };
      return;
    }
    const s = slots[si];
    const left = words.length - wi;
    // how many words the rest needs at least
    let need = 0;
    for (let k = si + 1; k < n; k++) if (!slots[k].optional) need++;
    const counts: number[] = [];
    const max = left - need;
    if (s.variadic) {
      for (let c = max; c >= (s.optional ? 0 : 1); c--) counts.push(c);
    } else if (si === n - 1 && lastJoin) {
      if (max >= 1) counts.push(max);
      if (s.optional) counts.push(0);
    } else {
      if (max >= 1) counts.push(1);
      if (s.optional) counts.push(0);
    }
    for (const c of counts) {
      if (c > max || c < 0) continue;
      const taken = words.slice(wi, wi + c);
      let sc = 0;
      if (c > 0) {
        if (si === n - 1 && lastJoin && c > 1) sc += fit(s, taken.join(" "), inputs) - (c - 1);
        else for (const w of taken) sc += fit(s, w, inputs);
        if (s.optional) sc += 1;
      }
      acc.push(taken);
      walk(si + 1, wi + c, acc, score + sc);
      acc.pop();
    }
  };
  walk(0, 0, [], 0);
  if (best) return best;
  const required = slots.filter((s) => !s.optional);
  if (words.length < required.length || (!words.length && required.length)) {
    const missing = required.slice(words.length).map((s) => s.label);
    throw new UsageError(`${command}: missing ${missing.join(" ")}${missing.length === 1 && slots.find((s) => s.label === missing[0])?.flag ? ` (or --${slots.find((s) => s.label === missing[0])!.flag!.name})` : ""}.`, `\`${command} --help\` shows the usage and examples.`);
  }
  const extra = words.slice(slots.reduce((a, s) => a + (s.variadic ? 0 : 1), 0));
  throw new UsageError(
    `${command}: too many arguments${extra.length ? ` (${extra.map((w) => JSON.stringify(w)).join(" ")})` : ""}. ${slots.length ? `It takes ${slots.map((s) => (s.optional ? `[${s.label}]` : s.label) + (s.variadic ? "…" : "")).join(" ")}.` : "It takes no arguments."}`,
    "Quote values with spaces; give fields as --flags (`--help` lists them).",
  );
}
