/**
 * docs/agents.md (the agent guide, also `ocl guide`) only names things that exist: every MCP call
 * in a ```json fence is a real tool with arguments its input schema accepts, every op batch is
 * made of valid ops, every `ocl …` command line (in ```sh fences and in inline code) resolves to a
 * command with flags it has, and every snake_case name in inline code is a tool, op, field, enum
 * value or error code from the registry. Also: at least 10 recipes, each shown both ways.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CAPABILITIES,
  capabilityByName,
  ERROR_CODES,
  LEGACY_TOOL_NAMES,
  OP_NAMES,
  OP_SCHEMAS,
  type CapabilityDef,
  type OpName,
} from "../../shared/capabilities";
import * as OUTPUTS from "../../shared/capabilities/outputs";
import { loadLocalCommands, oclCommandsIn, resolveOcl, ROOT, shellWords, toSchema, type JsonSchema, type LocalCommand } from "../../scripts/gen-docs";

const CAPS = CAPABILITIES as unknown as readonly CapabilityDef[];
const GUIDE = readFileSync(join(ROOT, "docs/agents.md"), "utf8");

interface Fence {
  lang: string;
  body: string;
  line: number;
  section: string;
}

/** fenced blocks with the ### / ## heading they sit under */
export function fences(md: string): Fence[] {
  const out: Fence[] = [];
  const lines = md.split("\n");
  let section = "";
  for (let i = 0; i < lines.length; i++) {
    const h = /^(#{2,3}) (.+)$/.exec(lines[i]);
    if (h) section = h[2];
    const m = /^```(\w*)\s*$/.exec(lines[i]);
    if (!m) continue;
    const start = i;
    const body: string[] = [];
    for (i++; i < lines.length && !/^```\s*$/.test(lines[i]); i++) body.push(lines[i]);
    out.push({ lang: m[1], body: body.join("\n"), line: start + 1, section });
  }
  return out;
}

/** the prose outside fences, for inline code */
function prose(md: string): string {
  return md.replace(/^```[\s\S]*?^```\s*$/gm, "");
}

/** every name the registry knows: tools, legacy tools, ops, field names, enum values, error codes */
function knownNames(): Set<string> {
  const names = new Set<string>([...CAPS.map((c) => c.name), ...Object.keys(LEGACY_TOOL_NAMES), ...OP_NAMES, ...Object.keys(ERROR_CODES)]);
  const walk = (s: JsonSchema | undefined) => {
    if (!s || typeof s !== "object") return;
    for (const [k, v] of Object.entries(s.properties ?? {})) {
      names.add(k);
      walk(v);
    }
    for (const v of s.enum ?? []) if (typeof v === "string") names.add(v);
    if (typeof s.const === "string") names.add(s.const);
    for (const p of [...(s.anyOf ?? []), ...(s.oneOf ?? [])]) walk(p);
    walk(s.items);
  };
  for (const c of CAPS) {
    walk(toSchema(c.input, "input"));
    walk(toSchema(c.output, "output"));
  }
  for (const op of OP_NAMES) walk(toSchema(OP_SCHEMAS[op], "input"));
  for (const s of Object.values(OUTPUTS)) if (s instanceof z.ZodType) walk(toSchema(s, "output"));
  // orb-cut/1 document fields the guide explains (cut_doc_get returns the raw document)
  for (const f of ["schema", "in", "out", "transition_in", "fit", "style", "bg", "color", "size"]) names.add(f);
  // the error object (errors.md) and MCP client config keys (not registry names)
  for (const f of ["code", "message", "hint", "status", "details", "retry_after"]) names.add(f);
  for (const f of ["mcpServers", "url", "headers", "exposure", "description"]) names.add(f);
  return names;
}

function issues(r: z.ZodSafeParseResult<unknown>): string {
  return r.success ? "" : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}

function checkCall(obj: { name: string; arguments: Record<string, unknown> }): string[] {
  const name = LEGACY_TOOL_NAMES[obj.name as keyof typeof LEGACY_TOOL_NAMES] ?? obj.name;
  const c = capabilityByName(name);
  if (!c || c.name !== name) return [`no tool ${obj.name}`];
  const r = (c as CapabilityDef).input.safeParse(obj.arguments);
  return r.success ? [] : [`${obj.name}: ${issues(r)}`];
}

function checkOp(op: Record<string, unknown>): string[] {
  const name = op.op as OpName;
  if (!OP_NAMES.includes(name)) return [`no op ${String(op.op)}`];
  const r = OP_SCHEMAS[name].safeParse(op);
  return r.success ? [] : [`op ${name}: ${issues(r)}`];
}

function checkOcl(words: string[], locals: LocalCommand[]): string[] {
  const r = resolveOcl(words, locals);
  return r.errors.map((e) => `ocl ${words.join(" ")}: ${e}`);
}

describe("docs/agents.md", () => {
  const all = fences(GUIDE);

  it("every MCP call is a real tool with valid arguments, every op batch is valid", () => {
    const bad: string[] = [];
    for (const f of all.filter((x) => x.lang === "json")) {
      let v: unknown;
      try {
        v = JSON.parse(f.body);
      } catch (err) {
        bad.push(`line ${f.line}: not JSON: ${(err as Error).message}`);
        continue;
      }
      if (Array.isArray(v)) {
        for (const op of v) bad.push(...checkOp(op as Record<string, unknown>).map((e) => `line ${f.line}: ${e}`));
      } else if (v && typeof v === "object" && "name" in v && "arguments" in v) {
        bad.push(...checkCall(v as { name: string; arguments: Record<string, unknown> }).map((e) => `line ${f.line}: ${e}`));
      } else if (v && typeof v === "object" && "mcpServers" in v) {
        // client config: checked by "connect" below
      } else bad.push(`line ${f.line}: a json fence that is neither a tool call, an op batch nor an MCP config`);
    }
    expect(bad).toEqual([]);
  });

  it("every ocl command line resolves to a command with flags it has", async () => {
    const locals = await loadLocalCommands();
    const bad: string[] = [];
    let count = 0;
    for (const f of all.filter((x) => x.lang === "sh")) {
      for (const words of oclCommandsIn(f.body)) {
        count++;
        bad.push(...checkOcl(words, locals).map((e) => `line ${f.line}: ${e}`));
      }
    }
    for (const m of prose(GUIDE).matchAll(/`(ocl [^`]+)`/g)) {
      const words = shellWords(m[1].slice(4)).words.filter((w) => !/^[A-Z]+…?$/.test(w) && !w.includes("…") && !w.startsWith("<"));
      if (!words.length) continue;
      count++;
      bad.push(...checkOcl(words, locals).map((e) => `inline: ${e}`));
    }
    expect(count).toBeGreaterThan(60);
    expect(bad).toEqual([]);
  });

  it("names in inline code exist in the registry", () => {
    const known = knownNames();
    const bad: string[] = [];
    for (const m of prose(GUIDE).matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) if (!known.has(m[1])) bad.push(m[1]);
    for (const m of prose(GUIDE).matchAll(/`"?([a-z_]+)"?: /g)) if (!known.has(m[1])) bad.push(m[1]);
    expect([...new Set(bad)]).toEqual([]);
  });

  it("the tool table lists every tool with a CLI command that runs it", async () => {
    const locals = await loadLocalCommands();
    const rows = [...GUIDE.matchAll(/^\| `([a-z_]+)` \| `ocl ([^`]+)` \|/gm)];
    expect(rows.map((r) => r[1]).sort()).toEqual(CAPS.map((c) => c.name).sort());
    for (const [, tool, cmd] of rows) {
      const r = resolveOcl(shellWords(cmd).words, locals);
      expect(r.errors, cmd).toEqual([]);
      expect(r.resolved?.kind === "capability" ? r.resolved.spec.capability : "local", `ocl ${cmd}`).toBe(tool);
    }
  });

  it("has at least 10 recipes, each with MCP calls and ocl commands", () => {
    const start = GUIDE.indexOf("\n## Recipes\n");
    const end = GUIDE.indexOf("\n## ", start + 5);
    const recipes = GUIDE.slice(start, end).split(/\n### /).slice(1);
    expect(recipes.length).toBeGreaterThanOrEqual(10);
    for (const r of recipes) {
      const title = r.split("\n")[0];
      const fs = fences(`### ${r}`);
      const calls = fs.filter((f) => f.lang === "json" && /"name":/.test(f.body) && /"arguments":/.test(f.body));
      const cmds = fs.filter((f) => f.lang === "sh" && oclCommandsIn(f.body).length > 0);
      expect(calls.length, `${title}: MCP calls`).toBeGreaterThan(0);
      expect(cmds.length, `${title}: ocl commands`).toBeGreaterThan(0);
    }
  });

  it("connects with the real endpoint, key page and config shapes", () => {
    expect(GUIDE).toContain("https://orb-cut-lite.apps.exowatt.com/mcp");
    expect(GUIDE).toContain("/settings/keys");
    const cfg = all.find((f) => f.lang === "json" && f.body.includes("mcpServers"));
    const parsed = JSON.parse(cfg!.body) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
    const server = parsed.mcpServers["orb-cut-lite"];
    expect(server.url).toBe("https://orb-cut-lite.apps.exowatt.com/mcp");
    expect(server.headers.Authorization).toBe("Bearer ${OCL_KEY}");
    expect(GUIDE).toMatch(/claude mcp add --transport http orb-cut-lite https:\/\/orb-cut-lite\.apps\.exowatt\.com\/mcp/);
    expect(GUIDE).toContain("brew install exowatt-physicalai/orb/orb-cut-lite");
    expect(GUIDE).toContain("https://orb-cut-lite.apps.exowatt.com/install.sh");
  });

  it("reads well in a terminal: plain Markdown, no HTML, short prose lines", () => {
    expect(GUIDE).not.toMatch(/<\/?(div|span|br|img|details|summary|table|p)\b/i);
    expect(GUIDE).not.toMatch(/^!!! /m);
    const long = prose(GUIDE)
      .split("\n")
      .filter((l) => l.length > 100 && !l.startsWith("|"));
    expect(long).toEqual([]);
  });
});

describe("hand-written pages", () => {
  const PAGES = ["docs/agents.md", "docs/cli.md", "docs/mcp.md", "docs/index.md", "docs/agent.md", "README.md"];

  it("every ocl command they show resolves to a command with flags it has", async () => {
    const locals = await loadLocalCommands();
    const bad: string[] = [];
    for (const page of PAGES) {
      const md = readFileSync(join(ROOT, page), "utf8");
      for (const f of fences(md).filter((x) => x.lang === "sh" || x.lang === "bash"))
        for (const words of oclCommandsIn(f.body)) bad.push(...checkOcl(words, locals).map((e) => `${page}:${f.line}: ${e}`));
      for (const m of prose(md).matchAll(/`(ocl [^`]+)`/g)) {
        const words = shellWords(m[1].slice(4)).words.filter((w) => !/^[A-Z]+…?$/.test(w) && !w.includes("…") && !w.startsWith("<") && !/^\[.*\]$/.test(w));
        if (words.length) bad.push(...checkOcl(words, locals).map((e) => `${page}: ${e}`));
      }
    }
    expect(bad).toEqual([]);
  });

  it("tool names they mention exist (current or v0.1 names)", () => {
    // tools, v0.1 names, error codes, the legacy argument, and a table name in the README
    const tools = new Set<string>([...CAPS.map((c) => c.name), ...Object.keys(LEGACY_TOOL_NAMES), ...Object.keys(ERROR_CODES), "cut_id", "cut_versions"]);
    const bad: string[] = [];
    for (const page of PAGES) {
      const md = readFileSync(join(ROOT, page), "utf8");
      for (const m of md.matchAll(/`((?:cut|media|render|agent|version|share|people|key|chat)_[a-z_]+)`/g)) if (!tools.has(m[1]) && !OP_NAMES.includes(m[1] as OpName)) bad.push(`${page}: ${m[1]}`);
    }
    expect(bad).toEqual([]);
  });

  it("the agent guide covers every group of tools", () => {
    const groups = new Set(CAPS.filter((c) => GUIDE.includes(`\`${c.name}\``)).map((c) => c.group));
    expect([...groups].sort()).toEqual([...new Set(CAPS.map((c) => c.group))].sort());
  });
});
