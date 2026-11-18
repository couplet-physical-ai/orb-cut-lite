/**
 * cut_edit's 31 ops as text, generated from the ops' own schemas (ops.ts): one line per op
 * `name: what it does. {field: type (note); optional?: type}` (required fields have no "?"). In
 * tools/list (server/mcp.ts) the fields several ops share with the same meaning are listed once up
 * front; a JSON `oneOf` of 31 full schemas was ~37 KB of every host's context, this says the same in
 * ~11 KB. The server still validates every op with the full schema, and a schema mistake answers
 * that op's full field list (`opFieldList`, server/agent/ops.ts) in the error text.
 */
import { z } from "zod";
import { OP_NAMES, OP_SCHEMAS, type OpName } from "./ops";

const REF_FIELDS: Record<string, string> = { clip: "clip", clips: "clip", after: "clip", track: "track", tracks: "track", scene: "scene", scenes: "scene", chapter: "chapter", chapters: "chapter", marker: "marker", markers: "marker", media: "media" };
/** field descriptions that only restate the shared ref/time grammar (REFS_AND_TIMES says it) */
const GRAMMAR_ONLY = /^(Which |Clips: |Where: |A time: |A signed offset)/;

/** an op's JSON schema without noise ($schema, ±2^53 integer bounds) */
function opJson(op: OpName): { description?: string; properties: Record<string, Record<string, unknown>>; required?: string[] } {
  const clean = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(clean);
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "$schema") continue;
      if ((k === "minimum" || k === "maximum") && typeof x === "number" && Math.abs(x) >= Number.MAX_SAFE_INTEGER) continue;
      out[k] = clean(x);
    }
    return out;
  };
  return clean(z.toJSONSchema(OP_SCHEMAS[op], { io: "input", unrepresentable: "any" })) as ReturnType<typeof opJson>;
}

function catalogueType(field: string, p: Record<string, unknown>): string {
  const num = (n: unknown) => String(Math.round(Number(n) * 1000) / 1000);
  if (p.const !== undefined) return JSON.stringify(p.const);
  if (Array.isArray(p.enum)) return p.enum.join("|");
  if (Array.isArray(p.anyOf)) {
    const alts = p.anyOf as Record<string, unknown>[];
    const types = alts.map((x) => x.type);
    if (alts.length === 2 && types.includes("integer") && types.includes("string")) {
      const i = alts.find((x) => x.type === "integer")!;
      const s = alts.find((x) => x.type === "string")!;
      if (i.minimum === undefined) return "±time";
      return Number(s.maxLength ?? 0) > 60 ? "position" : "time";
    }
    const parts = [...new Set(alts.map((x) => catalogueType(field, x)).filter((x) => x !== "any"))];
    return parts.join("|");
  }
  if (p.type === "null") return "null";
  if (p.type === "array") return `${catalogueType(field, (p.items ?? {}) as Record<string, unknown>)}[]`;
  if (p.type === "number" || p.type === "integer") return p.minimum !== undefined && p.maximum !== undefined ? `${num(p.minimum)}..${num(p.maximum)}` : p.type === "integer" ? "int" : "number";
  if (p.type === "boolean") return "bool";
  if (p.type === "object") return `{${Object.entries((p.properties ?? {}) as Record<string, Record<string, unknown>>).map(([k, v]) => `${k}: ${catalogueType(k, v)}`).join(", ")}}`;
  if (p.type === "string") return typeof p.pattern === "string" && p.pattern.startsWith("^#") ? "#hex" : (REF_FIELDS[field] ?? "string");
  return "any";
}

/** a field's note: its description without the grammar restatement and without nested asides (defaults and "=" examples stay) */
function catalogueNote(d: unknown): string {
  if (typeof d !== "string" || GRAMMAR_ONLY.test(d)) return "";
  let t = withoutUiAsides(d);
  for (let i = 0; i < 3; i++) t = t.replace(/\s*\(([^()]*)\)/g, (_m, inner: string) => (/default|=|"at"/.test(inner) ? `, ${inner}` : ""));
  return t.trim().replace(/[.;:,]$/, "");
}

/** "(the editor's Insert vs Overwrite)", "(the Story panel's drag)": where the browser has it, which an agent doesn't need */
export function withoutUiAsides(d: string): string {
  return d.replace(/\s*\((?:the editor's|the Story panel's|the Trim tool|copy \+ paste)[^()]*\)/g, "").trim();
}

interface OpRow {
  op: OpName;
  desc: string;
  fields: { k: string; req: boolean; full: string }[];
}

let rowsCache: OpRow[] | null = null;
function opRows(): OpRow[] {
  rowsCache ??= OP_NAMES.map((op) => {
    const j = opJson(op);
    const req = new Set(j.required ?? []);
    const fields = Object.entries(j.properties)
      .filter(([k]) => k !== "op")
      .map(([k, p]) => {
        const t = catalogueType(k, p);
        const n = catalogueNote(p.description);
        return { k, req: req.has(k), full: `${k}: ${t}${n ? ` (${n})` : ""}` };
      });
    return { op, desc: withoutUiAsides(j.description ?? ""), fields };
  });
  return rowsCache;
}

const sig = (f: OpRow["fields"][number], short: boolean) => (short ? `${f.k}${f.req ? "" : "?"}` : `${f.k}${f.req ? "" : "?"}: ${f.full.slice(f.k.length + 2)}`);

/** one op's fields in full: `add_clip {media?: media (…); track?: track (…); …}` (error hints) */
export function opFieldList(op: OpName): string {
  const r = opRows().find((x) => x.op === op);
  return r ? `${op} {${r.fields.map((f) => sig(f, false)).join("; ")}}` : op;
}

/** the field names of an op (tests: every one is in the catalogue) */
export function opFieldNames(op: OpName): string[] {
  return opRows().find((x) => x.op === op)?.fields.map((f) => f.k) ?? [];
}

let catalogueCache: string | null = null;
/** every op, one line each; fields shared by several ops (same type and meaning) are described once */
export function opCatalogue(): string {
  if (catalogueCache) return catalogueCache;
  const rows = opRows();
  const uses = new Map<string, number>();
  for (const r of rows) for (const f of r.fields) uses.set(f.full, (uses.get(f.full) ?? 0) + 1);
  const common = new Map<string, string>();
  for (const [full, n] of uses) {
    const k = full.slice(0, full.indexOf(":"));
    if (n >= 2 && full.includes("(") && !common.has(k)) common.set(k, full);
  }
  const lines = rows.map((r) => `${r.op}: ${r.desc} {${r.fields.map((f) => sig(f, common.get(f.k) === f.full)).join("; ")}}`);
  catalogueCache = [
    `Ops: each item of \`ops\` is {"op": <name>, …fields}. "?" = optional (no "?" = required); time / ±time / position and clip / track / scene / chapter / marker / media refs are as above; a..b = a number in that range; x|y = one of. A mistake answers the op's full field list.`,
    `Shared fields: ${[...common.values()].join("; ")}.`,
    ...lines,
  ].join("\n");
  return catalogueCache;
}
