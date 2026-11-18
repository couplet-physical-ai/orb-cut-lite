/**
 * Parity, end to end: every CLI example in the registry (what `--help`, the docs and agents copy)
 * runs against the mock server and reaches its capability with arguments the registry's input
 * schema accepts; every `ocl edit <op>` example builds a valid op. Plus the local commands that
 * talk to the server generically: `ocl tools`, `ocl call`, `ocl guide`, the newer-server notice.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { guidePath } from "../../cli/commands/tools";
import { OP_CLI_EXAMPLES } from "../../shared/capabilities/cli";
import { CAPABILITIES } from "../../shared/capabilities/index";
import { REGISTRY_VERSION } from "../../shared/capabilities/index";
import type { CapabilityDef } from "../../shared/capabilities/types";
import { CUT_ID, GOOD_KEY, JPEG, sandbox, startMock, type MockServer, type Sandbox } from "./helpers";

let mock: MockServer;
beforeAll(async () => {
  mock = await startMock();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => mock.reset());

/** split a command line the way a POSIX shell would (quotes; no expansions) */
export function shellWords(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | null = null;
  let has = false;
  for (const ch of line) {
    if (q) {
      if (ch === q) q = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      q = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else cur += ch;
  }
  if (has || cur) out.push(cur);
  return out;
}

/** the input files an example line reads (created empty-but-valid in the sandbox) */
function inputsOf(words: string[], cap: string): string[] {
  const files = words.filter((w) => w.startsWith("@") && w.length > 1).map((w) => w.slice(1));
  if (cap === "media_upload") files.push(...words.slice(2).filter((w) => /\.[a-z0-9]{2,4}$/i.test(w) && !w.startsWith("-")));
  if (cap === "cut_doc_put") files.push(...words.filter((w) => /\.json$/.test(w)));
  return files;
}

function seed(sb: Sandbox, file: string): void {
  const p = join(sb.dir, file);
  if (existsSync(p)) return;
  if (file.endsWith(".json")) writeFileSync(p, file.includes("ops") ? '[{"op":"split","at":"2s"}]' : '{"format":"orb-cut/1","fps":30,"width":1920,"height":1080,"tracks":[]}');
  else if (file.endsWith(".b64")) writeFileSync(p, JPEG.toString("base64"));
  else writeFileSync(p, Buffer.alloc(32, 1));
}

/** the mock knows these refs (examples use made-up ones) */
function mockFriendly(mock: MockServer): void {
  mock.state.cuts.push({ id: "11111111-0000-4000-8000-000000000001", name: "Untitled cut", role: "owner" }, { id: "11111111-0000-4000-8000-000000000002", name: "Old draft", role: "owner" });
  for (const name of ["IMG_2231.MOV", "old-take.mp4", "drone-wide.mov", "logo.png"]) mock.state.media.push({ id: `8e2f0c1a-0000-4000-8000-${String(mock.state.media.length).padStart(12, "0")}`, cut_id: CUT_ID, name, mime: "video/mp4", size: 10, status: "ready", pollsLeft: 0 });
  mock.state.render = { status: "ready", polls: 0, preset: "preview", chapter: null, start: undefined, end: undefined };
  mock.state.run = { status: "running", polls: 0, model: "sonnet", prompt: "x" };
}

describe("every registry CLI example reaches its capability with valid arguments", () => {
  const caps = CAPABILITIES as readonly CapabilityDef[];
  for (const cap of caps) {
    for (const ex of cap.examples.filter((e) => e.cli)) {
      it(`${cap.name}: ${ex.cli}`, async () => {
        const sb = sandbox({ ORB_CUT_LITE_URL: mock.url, OCL_KEY: GOOD_KEY, OCL_CUT: CUT_ID });
        try {
          mockFriendly(mock);
          const words = shellWords(ex.cli);
          expect(words[0]).toBe("ocl");
          for (const f of inputsOf(words, cap.name)) seed(sb, f);
          const r = await sb.run(words.slice(1));
          const calls = mock.calls.filter((c) => c.name === cap.name);
          expect(calls.length, `${ex.cli}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`).toBeGreaterThan(0);
          for (const c of mock.calls) {
            const parsed = (CAPABILITIES as readonly CapabilityDef[]).find((x) => x.name === c.name)!.input.safeParse(c.args);
            expect(parsed.success, `${c.name} ${JSON.stringify(c.args)}`).toBe(true);
          }
          // a refused ref is fine (the mock has no such thing); a usage error is not
          expect([0, 3, 5, 8], `${ex.cli} exit ${r.code}\n${r.stderr}`).toContain(r.code);
          for (const c of mock.calls) expect(c.headers["x-ocl-client"]).toMatch(/^ocl\//);
        } finally {
          sb.cleanup();
        }
      });
    }
  }
});

describe("every `ocl edit <op>` example builds a valid op", () => {
  for (const [name, lines] of Object.entries(OP_CLI_EXAMPLES)) {
    for (const line of lines) {
      it(line, async () => {
        const sb = sandbox({ ORB_CUT_LITE_URL: mock.url, OCL_KEY: GOOD_KEY, OCL_CUT: CUT_ID });
        try {
          const words = shellWords(line);
          for (const w of words) if (/^\.\/.+\.(png|mp4)$/.test(w)) seed(sb, w.slice(2));
          const r = await sb.run(words.slice(1));
          expect(r.code, `${line}\n${r.stderr}`).toBe(0);
          const call = [...mock.calls].reverse().find((c) => c.name === "cut_edit")!;
          expect(call, name).toBeDefined();
          expect((call.args.ops as unknown[]).length).toBe(1);
        } finally {
          sb.cleanup();
        }
      });
    }
  }
});

describe("tools, call, guide", () => {
  let sb: Sandbox;
  beforeEach(() => {
    sb = sandbox({ ORB_CUT_LITE_URL: mock.url, OCL_KEY: GOOD_KEY });
  });

  it("tools lists the server's tools and marks the ones newer than this ocl", async () => {
    mock.extraTools.push({ name: "cut_teleport", title: "Teleport", description: "A tool from the future.\nMore.", handler: () => ({ structured: { ok: true }, text: "Teleported." }) });
    const j = JSON.parse((await sb.run(["tools", "--json"])).stdout);
    expect(j.tools).toHaveLength(CAPABILITIES.length + 1);
    expect(j.tools.find((t: { name: string }) => t.name === "cut_frame")).toMatchObject({ known: true, command: "ocl frame" });
    expect(j.tools.find((t: { name: string }) => t.name === "cut_teleport")).toMatchObject({ known: false, command: null, summary: "A tool from the future." });
    expect(j.registry_version).toBe(REGISTRY_VERSION);
    const h = await sb.run(["tools"]);
    expect(h.stdout).toMatch(/cut_teleport\s+\(new\) ocl call/);
    expect(h.stderr).toContain("ocl call TOOL");
    // and `ocl call` reaches it
    const c = await sb.run(["call", "cut_teleport", "{}", "--json"]);
    expect(c.code).toBe(0);
    expect(JSON.parse(c.stdout)).toEqual({ ok: true });
  });

  it("call sends raw JSON (inline, @file, stdin); errors keep their exit codes; images save with -o", async () => {
    const r = await sb.run(["call", "cut_get", `{"cut": "Launch teaser", "detail": "summary"}`, "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).cut.id).toBe(CUT_ID);
    writeFileSync(join(sb.dir, "a.json"), '{"query":"teaser"}');
    expect((await sb.run(["call", "cut_list", "@a.json"])).code).toBe(0);
    expect(mock.calls.at(-1)!.args).toEqual({ query: "teaser" });
    await sb.run(["call", "cut_list", "-"], { stdin: '{"scope":"mine"}' });
    expect(mock.calls.at(-1)!.args).toEqual({ scope: "mine" });
    const nf = await sb.run(["call", "cut_get", '{"cut":"nope"}', "--json"]);
    expect(nf.code).toBe(3);
    expect(JSON.parse(nf.stdout).error).toMatchObject({ code: "not_found", hint: "cut_list lists yours." });
    const bad = await sb.run(["call", "cut_get", '{"cut":"x","bogus":1}']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("bogus");
    const unknown = await sb.run(["call", "nope_tool", "{}"]);
    expect(unknown.code).toBe(3);
    const img = await sb.run(["call", "cut_frame", `{"cut":"${CUT_ID}","at":"2s"}`, "-o", "f.jpg"]);
    expect(img.code).toBe(0);
    expect(img.stdout).toContain(join(sb.dir, "f.jpg"));
    const notObj = await sb.run(["call", "cut_get", "[1]"]);
    expect(notObj.code).toBe(2);
  });

  it("guide prints the agent guide (docs/agents.md, or the built-in one)", async () => {
    const r = await sb.run(["guide"]);
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(200);
    expect(r.stdout).toMatch(/ocl|MCP/);
    if (existsSync(guidePath())) {
      expect((await sb.run(["guide", "--path"])).stdout.trim()).toBe(guidePath());
    } else {
      expect(r.stdout).toContain("Use Orb Cut Lite from your agent");
    }
  });

  it("warns once on a terminal when the server's registry is newer; never otherwise", async () => {
    mock.state.registryVersion = REGISTRY_VERSION + 5;
    await sb.run(["whoami"]);
    const tty = await sb.run(["ls"], { tty: true });
    expect(tty.stderr).toContain("has newer tools than this ocl");
    expect(tty.stderr.match(/newer tools/g)).toHaveLength(1);
    const piped = await sb.run(["ls"]);
    expect(piped.stderr).not.toContain("newer tools");
    const json = await sb.run(["ls", "--json"], { tty: true });
    expect(json.stderr).not.toContain("newer tools");
  });

  it("progress only on a terminal (stderr), never with --json or --quiet", async () => {
    writeFileSync(join(sb.dir, "a.mp4"), Buffer.alloc(100, 1));
    const tty = await sb.run(["upload", CUT_ID, "a.mp4"], { tty: true });
    expect(tty.code).toBe(0);
    expect(tty.stderr).toContain("a.mp4");
    const piped = await sb.run(["upload", CUT_ID, "a.mp4"]);
    expect(piped.stderr).toBe("");
    const quiet = await sb.run(["upload", CUT_ID, "a.mp4", "-q"], { tty: true });
    expect(quiet.stderr).toBe("");
    expect(quiet.stdout).toBe("");
  });
});
