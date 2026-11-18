/**
 * The capability registry (shared/capabilities) against the app: every editor command, tool,
 * inspector field, dialog action, REST endpoint and agent op is mapped to a capability (or exempt
 * with a reason), every mapping names things that exist, and the registry itself is well formed
 * (strict inputs, a description on every field, examples that validate, unique CLI commands and
 * flags). Workers flip `status` (server: A, cli: B) and op `pending` lists as they implement.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OP_NAMES as SERVER_OP_NAMES, OP_SCHEMAS as SERVER_OP_SCHEMAS } from "../../server/agent/ops";
import { ENDPOINTS } from "../../shared/protocol";
import {
  CAPABILITIES,
  capabilityByName,
  cliShapes,
  ERROR_CODES,
  EXIT_CODES,
  LEGACY_ARGS,
  LEGACY_TOOL_NAMES,
  OP_CLI_ALIASES,
  OP_HINTS,
  OP_INFO,
  OP_NAMES,
  OP_SCHEMAS,
  statusOf,
  TIME_EXAMPLES,
  type CapabilityDef,
  type OpName,
} from "../../shared/capabilities";
import { commandSpecs, GLOBAL_FLAGS, inputJsonSchema, opCommandSpecs } from "../../shared/capabilities/cli";
import { CLI_DONE } from "../../shared/capabilities/status-cli";
import { SERVER_DONE } from "../../shared/capabilities/status-server";
import { AGENT_ONLY, APP_ACTIONS, EDITOR_COMMANDS, EDITOR_TOOLS, INSPECTOR_FIELDS, REST_ROUTES, type Mapping } from "../../shared/capabilities/parity";

const ROOT = join(__dirname, "..", "..");
const caps = CAPABILITIES as unknown as readonly CapabilityDef[];

type Props = Record<string, { description?: string }>;
const propsOf = (s: z.ZodType): Props => ((z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as { properties?: Props }).properties ?? {});

/** builtin command ids, parsed from the source (the module imports Svelte components) */
function builtinIds(): string[] {
  const src = readFileSync(join(ROOT, "web/cut/bay/builtins.ts"), "utf8");
  const block = src.slice(src.indexOf("const cmds: CommandDef[]"), src.indexOf("for (const c of cmds) registerCommand(c)"));
  return [...block.matchAll(/\{\s*id:\s*"([^"]+)"/g)].map((m) => m[1]);
}

function toolIds(): string[] {
  const src = readFileSync(join(ROOT, "web/cut/bay/tools.ts"), "utf8");
  return [...src.matchAll(/registerTool\(\{\s*id:\s*"([^"]+)"/g)].map((m) => m[1]);
}

function checkMapping(where: string, m: Mapping): string[] {
  if ("exempt" in m) return m.note.trim() ? [] : [`${where}: an exemption needs a note`];
  const errs: string[] = [];
  const c = capabilityByName(m.capability);
  if (!c || c.name !== m.capability) return [`${where}: no capability ${m.capability}`];
  if (m.op) {
    if (m.capability !== "cut_edit") errs.push(`${where}: op ${m.op} given for ${m.capability} (ops belong to cut_edit)`);
    const schema = OP_SCHEMAS[m.op];
    if (!schema) return [...errs, `${where}: no op ${m.op}`];
    const props = propsOf(schema);
    for (const f of m.fields ?? []) if (!(f in props)) errs.push(`${where}: op ${m.op} has no field ${f}`);
  } else {
    const props = propsOf(c.input);
    for (const f of m.fields ?? []) if (!(f in props)) errs.push(`${where}: ${c.name} has no field ${f}`);
  }
  return errs;
}

describe("the registry", () => {
  it("has unique, well-formed tool names and legacy names", () => {
    const names = caps.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n, n).toMatch(/^[a-z]+(?:_[a-z]+)*$/);
    for (const [legacy, now] of Object.entries(LEGACY_TOOL_NAMES)) {
      expect(names, legacy).not.toContain(legacy);
      expect(capabilityByName(legacy)?.name).toBe(now);
    }
    for (const tool of Object.keys(LEGACY_ARGS.byTool)) expect(names).toContain(tool);
  });

  it("describes every capability and every input field, with examples that validate", () => {
    const problems: string[] = [];
    for (const c of caps) {
      if (!c.summary || c.summary.endsWith(".")) problems.push(`${c.name}: summary missing or ends with a period`);
      if (!/example/i.test(c.description)) problems.push(`${c.name}: the description needs an example`);
      if (!c.examples.length) problems.push(`${c.name}: no examples`);
      const schema = inputJsonSchema(c) as { additionalProperties?: unknown; properties?: Props };
      if (schema.additionalProperties !== false) problems.push(`${c.name}: input must be a strictObject`);
      for (const [f, p] of Object.entries(schema.properties ?? {})) if (!p.description?.trim()) problems.push(`${c.name}.${f}: no description`);
      for (const e of c.examples) {
        const r = c.input.safeParse(e.mcp);
        if (!r.success) problems.push(`${c.name}: example “${e.title}” does not validate: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
        if (!e.cli.startsWith("ocl ")) problems.push(`${c.name}: example “${e.title}” CLI must start with "ocl "`);
      }
      if (c.annotations.readOnly && (c.annotations.destructive || !c.annotations.idempotent)) problems.push(`${c.name}: read-only tools are non-destructive and idempotent`);
      if (c.image && !cliShapes(c).some((s) => s.transfer === "image")) problems.push(`${c.name}: image tools save their image in the CLI (transfer: image)`);
      for (const r of c.rest ?? []) if (!(ENDPOINTS as readonly string[]).includes(r)) problems.push(`${c.name}: unknown REST endpoint ${r}`);
    }
    expect(problems).toEqual([]);
  });

  it("gives every write a dry_run or an idempotency_key where it matters", () => {
    for (const c of caps) {
      const props = propsOf(c.input);
      if (c.name === "cut_edit" || c.name === "cut_doc_put" || c.name === "cut_undo") {
        expect(props, c.name).toHaveProperty("dry_run");
        expect(props, c.name).toHaveProperty("idempotency_key");
      }
      if (c.annotations.readOnly) {
        expect(props, c.name).not.toHaveProperty("dry_run");
        expect(props, c.name).not.toHaveProperty("idempotency_key");
      }
    }
  });

  it("derives unique CLI commands and flags that never shadow the global flags", () => {
    const problems: string[] = [];
    const seen = new Map<string, string>();
    for (const c of caps) {
      const props = propsOf(c.input);
      for (const shape of cliShapes(c)) {
        for (const p of shape.positionals ?? []) if (!p.local && !(p.field in props)) problems.push(`${c.name} ${shape.path.join(" ")}: positional ${p.field} is not an input field`);
        for (const k of Object.keys(shape.presets ?? {})) if (!(k in props)) problems.push(`${c.name}: preset ${k} is not an input field`);
        for (const k of Object.keys(shape.flags ?? {})) if (!(k in props)) problems.push(`${c.name}: flag override for unknown field ${k}`);
        for (const k of shape.files ?? []) if (!(k in props)) problems.push(`${c.name}: files names unknown field ${k}`);
        for (const k of shape.derived ?? []) if (!(k in props)) problems.push(`${c.name}: derived names unknown field ${k}`);
        if (shape.stdin && !(shape.stdin in props)) problems.push(`${c.name}: stdin names unknown field ${shape.stdin}`);
      }
      for (const spec of commandSpecs(c)) {
        for (const path of [spec.path, ...spec.aliases]) {
          const key = path.join(" ");
          if (seen.has(key)) problems.push(`\`ocl ${key}\` is both ${seen.get(key)} and ${c.name}`);
          seen.set(key, c.name);
        }
        const names = new Map<string, string>();
        for (const f of spec.flags) {
          for (const n of [f.name, ...f.aliases]) {
            if (n in GLOBAL_FLAGS) problems.push(`${c.name}: flag --${n} shadows a global flag`);
            if (names.has(n)) problems.push(`${c.name} ${spec.path.join(" ")}: --${n} twice`);
            names.set(n, f.field ?? "(local)");
          }
          if (f.short) {
            const s = `-${f.short}`;
            if (Object.values(GLOBAL_FLAGS).some((g) => g.short === f.short)) problems.push(`${c.name}: ${s} shadows a global flag`);
            if (names.has(s)) problems.push(`${c.name} ${spec.path.join(" ")}: ${s} twice`);
            names.set(s, f.name);
          }
        }
      }
    }
    // `ocl edit <op>` sub-commands
    const ops = opCommandSpecs();
    const opNames = ops.map((o) => o.name);
    expect(new Set(opNames).size).toBe(opNames.length);
    for (const o of ops) {
      const props = propsOf(OP_SCHEMAS[o.op]);
      for (const p of o.positionals) if (!(p.field in props)) problems.push(`edit ${o.name}: positional ${p.field} is not a field of ${o.op}`);
      for (const f of o.flags) for (const n of [f.name, ...f.aliases]) if (n in GLOBAL_FLAGS || n === "cut" || n === "ops" || n === "dry-run") problems.push(`edit ${o.name}: --${n} clashes with ocl edit's own flags`);
    }
    for (const a of Object.values(OP_CLI_ALIASES)) for (const k of Object.keys(a.presets)) if (!(k in propsOf(OP_SCHEMAS[a.op]))) problems.push(`edit alias preset ${k} is not a field of ${a.op}`);
    expect(problems).toEqual([]);
  });

  it("reports the implementation state (A: status-server.ts, B: status-cli.ts)", () => {
    const names = caps.map((c) => c.name) as string[];
    for (const n of [...SERVER_DONE, ...CLI_DONE]) expect(names, `unknown capability ${n} in a status list`).toContain(n);
    expect(new Set(SERVER_DONE).size).toBe(SERVER_DONE.length);
    expect(new Set(CLI_DONE).size).toBe(CLI_DONE.length);
    const pending = caps.filter((c) => statusOf(c.name).server === "pending" || statusOf(c.name).cli === "pending").map((c) => c.name);
    if (pending.length) console.info(`[capabilities] ${caps.length} tools; pending: ${pending.length} (${pending.join(", ")})`);
  });
});

describe("edit ops", () => {
  const serverOps = SERVER_OP_SCHEMAS as unknown as Record<string, z.ZodType>;

  it("cover every op the server implements, with the same fields or more", () => {
    for (const op of SERVER_OP_NAMES) {
      expect(OP_NAMES, `server op ${op} is missing from shared/capabilities/ops.ts`).toContain(op);
      expect(OP_INFO[op as OpName].status, `${op} is implemented: status core`).toBe("core");
    }
  });

  it("mark exactly the fields and ops the server does not have yet as pending / new", () => {
    const problems: string[] = [];
    for (const op of OP_NAMES) {
      const info = OP_INFO[op];
      if (info.status === "new") {
        if (serverOps[op]) problems.push(`${op}: the server implements it now: set status "core"`);
        continue;
      }
      const server = serverOps[op];
      if (!server) {
        problems.push(`${op}: status core but the server has no such op`);
        continue;
      }
      const mine = Object.keys(propsOf(OP_SCHEMAS[op]));
      const theirs = Object.keys(propsOf(server));
      for (const f of theirs) if (!mine.includes(f)) problems.push(`${op}.${f}: the server accepts it, shared/capabilities/ops.ts does not`);
      const extra = mine.filter((f) => !theirs.includes(f)).sort();
      const pending = (info.pending ?? []).filter((p) => !p.includes(".") && !p.includes("=")).sort();
      if (JSON.stringify(extra) !== JSON.stringify(pending)) problems.push(`${op}: fields only in shared ${JSON.stringify(extra)} must equal pending ${JSON.stringify(pending)}`);
    }
    expect(problems).toEqual([]);
  });

  it("say PENDING in the docs of exactly the pending fields", () => {
    const problems: string[] = [];
    for (const op of OP_NAMES) {
      const pending = new Set((OP_INFO[op].pending ?? []).filter((p) => !p.includes(".") && !p.includes("=")));
      for (const [f, p] of Object.entries(propsOf(OP_SCHEMAS[op]))) {
        const says = /\(PENDING/.test(p.description ?? "");
        if (pending.has(f) !== says) problems.push(`${op}.${f}: ${pending.has(f) ? "pending but its description does not say (PENDING)" : "says (PENDING) but is not pending"}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("describe every op field and never hint at an op that exists", () => {
    const missing: string[] = [];
    for (const op of OP_NAMES) for (const [f, p] of Object.entries(propsOf(OP_SCHEMAS[op]))) if (f !== "op" && !p.description?.trim()) missing.push(`${op}.${f}`);
    expect(missing).toEqual([]);
    for (const k of Object.keys(OP_HINTS)) expect(OP_NAMES as string[]).not.toContain(k);
  });

  it("are reachable from the app, or say why not", () => {
    const used = new Set<string>();
    for (const table of [EDITOR_COMMANDS, EDITOR_TOOLS, INSPECTOR_FIELDS, APP_ACTIONS]) for (const m of Object.values(table)) if ("op" in m && m.op) used.add(m.op);
    const unmapped = OP_NAMES.filter((op) => !used.has(op) && !OP_INFO[op].editor.some((e) => e.startsWith("(model")));
    expect(unmapped).toEqual([]);
  });
});

describe("parity with the app", () => {
  it("maps every editor command (web/cut/bay/builtins.ts), and nothing stale", () => {
    const ids = builtinIds();
    expect(ids.length).toBeGreaterThan(60);
    expect(ids.filter((id) => !(id in EDITOR_COMMANDS))).toEqual([]);
    expect(Object.keys(EDITOR_COMMANDS).filter((id) => !ids.includes(id))).toEqual([]);
  });

  it("maps every editor tool (web/cut/bay/tools.ts)", () => {
    const ids = toolIds();
    expect(ids.length).toBeGreaterThanOrEqual(4);
    expect(ids.filter((id) => !(id in EDITOR_TOOLS))).toEqual([]);
    expect(Object.keys(EDITOR_TOOLS).filter((id) => !id.startsWith("gesture:") && !ids.includes(id))).toEqual([]);
  });

  it("maps every REST endpoint (shared/protocol ENDPOINTS), and nothing stale", () => {
    const extra = ["GET /api/openapi.json", "WS /collab"];
    expect(ENDPOINTS.filter((e) => !(e in REST_ROUTES))).toEqual([]);
    expect(Object.keys(REST_ROUTES).filter((r) => !(ENDPOINTS as readonly string[]).includes(r) && !extra.includes(r))).toEqual([]);
  });

  it("names only capabilities, ops and fields that exist", () => {
    const problems: string[] = [];
    const tables = { EDITOR_COMMANDS, EDITOR_TOOLS, INSPECTOR_FIELDS, APP_ACTIONS, REST_ROUTES };
    for (const [t, table] of Object.entries(tables)) for (const [k, m] of Object.entries(table)) problems.push(...checkMapping(`${t}[${k}]`, m));
    expect(problems).toEqual([]);
  });

  it("reaches every capability from the app, or says why it is agent-only", () => {
    const used = new Set<string>();
    for (const table of [EDITOR_COMMANDS, EDITOR_TOOLS, INSPECTOR_FIELDS, APP_ACTIONS, REST_ROUTES]) for (const m of Object.values(table)) if ("capability" in m) used.add(m.capability);
    const orphans = caps.map((c) => c.name).filter((n) => !used.has(n) && !(n in AGENT_ONLY));
    expect(orphans).toEqual([]);
  });
});

describe("conventions", () => {
  it("gives every error code a status and an exit code", () => {
    const exits = new Set<number>(Object.values(EXIT_CODES));
    for (const [code, def] of Object.entries(ERROR_CODES)) {
      expect(def.status, code).toBeGreaterThanOrEqual(400);
      expect(exits.has(def.exit), code).toBe(true);
    }
    expect(new Set(Object.values(EXIT_CODES)).size).toBe(Object.values(EXIT_CODES).length);
  });

  it("has time-grammar test vectors for the parser", () => {
    expect(TIME_EXAMPLES.length).toBeGreaterThan(20);
    expect(TIME_EXAMPLES.some((e) => e.input === "0:02" && e.frames === 60)).toBe(true);
  });
});
