/**
 * The generated reference pages (docs/reference/*.md) are what scripts/gen-docs.ts makes from the
 * registry right now: change the registry, run `npm run docs:gen`, commit both. Also checks the
 * generator's own examples (one per edit op, as JSON and as `ocl edit` sugar) against the registry.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CAPABILITIES, OP_NAMES, OP_SCHEMAS, type CapabilityDef } from "../../shared/capabilities";
import { commandSpecs } from "../../shared/capabilities/cli";
import { FALLBACK_LOCAL_COMMANDS, loadLocalCommands, normalizeLocalCommands, OP_EXAMPLES, opCoverage, opToCli, renderDocs, resolveOcl, ROOT, shellWords } from "../../scripts/gen-docs";

describe("generated reference", () => {
  it("is up to date with the registry (run npm run docs:gen)", async () => {
    const files = await renderDocs();
    const stale: string[] = [];
    for (const [rel, content] of Object.entries(files)) {
      const path = join(ROOT, rel);
      if (!existsSync(path) || readFileSync(path, "utf8") !== content) stale.push(rel);
    }
    expect(stale, `out of date: ${stale.join(", ")}; run npm run docs:gen and commit the result`).toEqual([]);
  });

  it("is deterministic", async () => {
    expect(await renderDocs()).toEqual(await renderDocs());
  });

  it("documents every tool, op and command", async () => {
    const files = await renderDocs();
    const mcp = files["docs/reference/mcp.md"];
    const ops = files["docs/reference/ops.md"];
    const cli = files["docs/reference/cli.md"];
    for (const c of CAPABILITIES as unknown as CapabilityDef[]) {
      expect(mcp).toContain(`### \`${c.name}\``);
      for (const s of commandSpecs(c)) expect(cli).toContain(`### ocl ${s.path.join(" ")}\n`);
    }
    for (const op of OP_NAMES) {
      expect(ops).toContain(`### \`${op}\``);
      expect(cli).toContain(`### ocl edit ${op.replace(/_/g, "-")}\n`);
    }
    for (const l of await loadLocalCommands()) expect(cli).toContain(`### ocl ${l.path.join(" ")}\n`);
  });

  it("has a group and an example for every op", () => {
    expect(opCoverage()).toEqual([]);
  });

  it("op examples are valid ops and their CLI form parses back to the same command", async () => {
    const locals = await loadLocalCommands();
    for (const op of OP_NAMES) {
      const ex = OP_EXAMPLES[op].op;
      const r = OP_SCHEMAS[op].safeParse(ex);
      expect(r.success, `${op}: ${r.success ? "" : JSON.stringify(r.error.issues)}`).toBe(true);
      const words = shellWords(opToCli(ex).replace(/^ocl /, "")).words;
      const res = resolveOcl(words, locals);
      expect(res.errors, `${op}: ${opToCli(ex)}`).toEqual([]);
      expect(res.resolved?.kind === "capability" && res.resolved.op?.op).toBe(op);
    }
  });

  it("every tool example's CLI form resolves to that tool's command", async () => {
    const locals = await loadLocalCommands();
    const bad: string[] = [];
    for (const c of CAPABILITIES as unknown as CapabilityDef[]) {
      for (const e of c.examples) {
        for (const line of e.cli.split("\n")) {
          const m = /(?:^|\|\s*)ocl\s+(.*)$/.exec(line.trim());
          if (!m) continue;
          const res = resolveOcl(shellWords(m[1]).words, locals);
          if (res.errors.length) bad.push(`${c.name}: ${line}: ${res.errors.join("; ")}`);
        }
      }
    }
    // registry wording issues are reported to worker A (CHANGES-C.md), not hidden here
    expect(bad).toEqual([]);
  });

  it("reads the CLI's LOCAL_COMMANDS in the shapes it may take", () => {
    // the cli/ Command shape (name, options record, aliases as strings)
    const a = normalizeLocalCommands([
      { name: "use", summary: "Set the current cut", usage: "ocl use [CUT] [--clear]", options: { clear: { type: "boolean", help: "forget it" } } },
      { name: "serve", summary: "Run it", usage: "ocl serve", aliases: ["up"], options: { port: { type: "string", short: "p", arg: "<port>", help: "port" } } },
    ]);
    expect(a[0]).toMatchObject({ path: ["use"], flags: [{ name: "clear", value: false }] });
    expect(a[1]).toMatchObject({ path: ["serve"], aliases: [["up"]], flags: [{ name: "port", short: "p", arg: "<port>", value: true }] });
    // a record keyed by the command path, flags as a list
    const b = normalizeLocalCommands({ "key ls-local": { usage: "ocl key ls-local", summary: "x", flags: [{ name: "--all", help: "all" }], examples: ["ocl key ls-local"] } });
    expect(b[0]).toMatchObject({ path: ["key", "ls-local"], flags: [{ name: "all", value: false }], examples: ["ocl key ls-local"] });
    // the fallback resolves through the same matcher
    expect(resolveOcl(["use", "--clear"], FALLBACK_LOCAL_COMMANDS).errors).toEqual([]);
  });
});
