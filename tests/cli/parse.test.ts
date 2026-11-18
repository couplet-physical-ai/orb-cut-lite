/**
 * The generated command layer without a server: argv parsing, flag values by type, positional
 * matching, the derivation from the registry (every command and op parses its own help's usage),
 * help text, the error → exit code table.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { leadingWords, nearest, parseArgv } from "../../cli/argv";
import { findOp, locateOp, opTable } from "../../cli/edit";
import { commandHelp, editHelp, mainHelp, opHelp } from "../../cli/help";
import { CliError } from "../../cli/http";
import { LOCAL_COMMANDS } from "../../cli/local-commands";
import { assignPositionals, type PositionalSlot } from "../../cli/positionals";
import { commandTable, matchCommand } from "../../cli/run";
import { flagValue, Inputs, looksLikeTime, setField, timeValue } from "../../cli/values";
import { commandSpecs, GLOBAL_FLAGS, opCommandSpecs, OP_CLI_EXAMPLES, type FlagSpec } from "../../shared/capabilities/cli";
import { CAPABILITIES } from "../../shared/capabilities/index";
import { ERROR_CODES, EXIT_CODES } from "../../shared/capabilities/errors";
import { OP_SCHEMAS } from "../../shared/capabilities/ops";
import { CLI_DONE } from "../../shared/capabilities/status-cli";
import type { CapabilityDef } from "../../shared/capabilities/types";

const dir = mkdtempSync(join(tmpdir(), "ocl-parse-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const inputs = (stdin = "") => {
  const s = new PassThrough();
  s.end(stdin);
  return new Inputs(dir, s, { HOME: dir });
};
const flag = (over: Partial<FlagSpec>): FlagSpec => ({ name: "x", field: "x", type: "string", aliases: [], required: false, help: "", arg: "", hidden: false, fromFile: false, ...over });

describe("argv", () => {
  const flags = [flag({ name: "by", field: "by", type: "time" }), flag({ name: "ripple", field: "ripple", type: "boolean" }), flag({ name: "color", field: "color", type: "string", nullable: true }), flag({ name: "count", field: "count", type: "number", short: "c" }), flag({ name: "at", field: "start", type: "time", aliases: [] })];

  it("takes globals anywhere, values that start with -, --no-x, shorts and =", () => {
    const p = parseArgv(["Intro", "--by", "-1f", "--json", "-c3", "--no-ripple", "--no-color", "--url=localhost:1", "-12f", "-y", "--", "--literal"], flags, "ocl t");
    expect(p.globals).toMatchObject({ json: true, url: "localhost:1", yes: true });
    expect(p.positionals).toEqual(["Intro", "-12f", "--literal"]);
    expect(p.values.get("by")).toEqual(["-1f"]);
    expect(p.values.get("count")).toEqual(["3"]);
    expect(p.values.get("ripple")).toEqual([false]);
    expect(p.values.get("color")).toEqual([null]);
  });

  it("names the nearest flag for a typo and refuses a missing value", () => {
    expect(() => parseArgv(["--rippel"], flags, "ocl t")).toThrow(/Did you mean --ripple/);
    expect(() => parseArgv(["--by"], flags, "ocl t")).toThrow(/--by needs a value/);
    expect(() => parseArgv(["--by", "--json"], flags, "ocl t")).toThrow(/--by needs a value/);
    expect(() => parseArgv(["-z"], flags, "ocl t")).toThrow(/Unknown option -z/);
    try {
      parseArgv(["--nope"], flags, "ocl t");
    } catch (err) {
      expect((err as CliError).exit).toBe(2);
      expect((err as CliError).code).toBe("invalid_input");
    }
  });

  it("finds the command words past global flags", () => {
    expect(leadingWords(["--url", "x", "media", "upload", "--wait", "a.mp4"]).words).toEqual(["media", "upload"]);
    expect(leadingWords(["-q", "ls", "teaser"]).words).toEqual(["ls", "teaser"]);
    expect(nearest("uplod", ["upload", "show", "ls"])).toEqual(["upload"]);
  });
});

describe("values", () => {
  it("times: digits as frames, the rest as typed", () => {
    expect(timeValue("90")).toBe(90);
    expect(timeValue("-15")).toBe(-15);
    expect(timeValue("2s")).toBe("2s");
    for (const t of ["2s", "1.5s", "45f", "0:02", "0:02;15", "00:00:02:15", "end", "clip:Intro:end+0.5s", "scene:#2", "marker:Beat", "playhead", "-1f", "+2s"]) expect(looksLikeTime(t), t).toBe(true);
    for (const t of ["Intro", "c_ab12", "a.mp4", "ada@exowatt.com"]) expect(looksLikeTime(t), t).toBe(false);
  });

  it("lists repeat (or take one JSON array); JSON from inline, @file, a path or stdin; @file for text fields", async () => {
    const list = flag({ name: "tracks", type: "list", item: "string" });
    expect(await flagValue(list, ["V1", "A1"], inputs())).toEqual(["V1", "A1"]);
    expect(await flagValue(list, ['["V1","A1"]'], inputs())).toEqual(["V1", "A1"]);
    expect(await flagValue(flag({ type: "list", item: "time" }), ["90", "2s"], inputs())).toEqual([90, "2s"]);
    const json = flag({ name: "style", type: "json", fromFile: true });
    writeFileSync(join(dir, "s.json"), '{"color":"#fff"}');
    expect(await flagValue(json, ['{"size":72}'], inputs())).toEqual({ size: 72 });
    expect(await flagValue(json, ["@s.json"], inputs())).toEqual({ color: "#fff" });
    expect(await flagValue(json, ["s.json"], inputs())).toEqual({ color: "#fff" });
    expect(await flagValue(json, ["-"], inputs('{"a":1}'))).toEqual({ a: 1 });
    await expect(flagValue(json, ["nope"], inputs())).rejects.toThrow(/neither JSON nor a file/);
    const text = flag({ name: "prompt", fromFile: true });
    writeFileSync(join(dir, "brief.md"), "do it\n");
    expect(await flagValue(text, ["@brief.md"], inputs())).toBe("do it");
    expect(await flagValue(text, ["@@handle"], inputs())).toBe("@handle");
    expect(await flagValue(text, ["@-"], inputs("from stdin\n"))).toBe("from stdin");
    expect(await flagValue(flag({ fromFile: false }), ["@x"], inputs())).toBe("@x");
  });

  it("enums take - for _ and suggest the nearest; numbers are checked", async () => {
    const e = flag({ name: "preset", type: "enum", choices: ["title", "lower_third", "caption"] });
    expect(await flagValue(e, ["lower-third"], inputs())).toBe("lower_third");
    await expect(flagValue(e, ["lower-thrd"], inputs())).rejects.toThrow(/Did you mean lower_third/);
    await expect(flagValue(flag({ type: "number" }), ["ten"], inputs())).rejects.toThrow(/takes a number/);
    expect(await flagValue(flag({ type: "string", nullable: true }), [null], inputs())).toBeNull();
    const o: Record<string, unknown> = {};
    setField(o, "style.color", "#fff");
    setField(o, "style.size", 72);
    setField(o, "text", "x");
    expect(o).toEqual({ style: { color: "#fff", size: 72 }, text: "x" });
  });
});

describe("positionals", () => {
  writeFileSync(join(dir, "a.mp4"), "x");
  writeFileSync(join(dir, "b.mp4"), "x");
  const cut: PositionalSlot = { field: "cut", label: "CUT", optional: true };
  const files: PositionalSlot = { field: "files", label: "FILE", variadic: true, local: true };
  const time: PositionalSlot = { field: "at", label: "TIME", flag: flag({ name: "at", type: "time" }) };
  const prompt: PositionalSlot = { field: "prompt", label: "PROMPT|-", stdin: true };
  const emails: PositionalSlot = { field: "emails", label: "EMAIL", variadic: true, flag: flag({ name: "emails", type: "list", item: "string" }) };
  const pick = (slots: PositionalSlot[], words: string[]) => assignPositionals(slots, words, inputs(), "ocl t").words;

  it("skips an optional CUT when the words fit without it, by what they look like", () => {
    expect(pick([cut, files], ["a.mp4", "b.mp4"])).toEqual([[], ["a.mp4", "b.mp4"]]);
    expect(pick([cut, files], ["Launch teaser", "a.mp4"])).toEqual([["Launch teaser"], ["a.mp4"]]);
    expect(pick([cut, time], ["2s"])).toEqual([[], ["2s"]]);
    expect(pick([cut, time], ["teaser", "clip:Intro"])).toEqual([["teaser"], ["clip:Intro"]]);
    expect(pick([cut, emails], ["ada@exowatt.com", "bo@exowatt.com"])).toEqual([[], ["ada@exowatt.com", "bo@exowatt.com"]]);
    expect(pick([cut, emails], ["teaser", "ada@exowatt.com"])).toEqual([["teaser"], ["ada@exowatt.com"]]);
  });

  it("a trailing free-text field takes the extra words; - is stdin", () => {
    expect(pick([cut, prompt], ["tighten the intro"])).toEqual([[], ["tighten the intro"]]);
    expect(pick([cut, prompt], ["teaser", "tighten", "the", "intro"])).toEqual([["teaser"], ["tighten", "the", "intro"]]);
    expect(pick([cut, prompt], ["-"])).toEqual([[], ["-"]]);
  });

  it("says what is missing or extra", () => {
    expect(() => pick([cut, time], [])).toThrow(/missing TIME/);
    expect(() => pick([cut], ["a", "b"])).toThrow(/too many arguments/);
  });
});

describe("the registry as commands", () => {
  const caps = CAPABILITIES as readonly CapabilityDef[];

  it("every capability has a command; every path and alias resolves to it", () => {
    for (const c of caps) {
      const specs = commandSpecs(c);
      expect(specs.length, c.name).toBeGreaterThan(0);
      for (const s of specs) for (const p of [s.path, ...s.aliases]) expect(matchCommand(p)?.entry.cap.name, p.join(" ")).toBe(c.name);
    }
    // v0.1 commands keep working
    for (const [words, cap] of [
      [["ls"], "cut_list"],
      [["show"], "cut_get"],
      [["new"], "cut_create"],
      [["upload"], "media_upload"],
      [["export"], "render_create"],
      [["frame"], "cut_frame"],
      [["ask"], "agent_ask"],
      [["edit"], "cut_edit"],
      [["whoami"], "whoami"],
    ] as const)
      expect(matchCommand(words)?.entry.cap.name).toBe(cap);
    expect(LOCAL_COMMANDS.map((c) => c.name)).toEqual(expect.arrayContaining(["login", "logout", "use", "open", "mcp", "serve", "guide", "tools", "call", "help"]));
  });

  it("every flag parses: --help of every command lists them; timeouts where it waits", () => {
    for (const { spec, cap } of commandTable()) {
      const help = commandHelp({ spec, cap });
      for (const f of spec.flags.filter((x) => !x.hidden)) expect(help, `${spec.path.join(" ")} --${f.name}`).toContain(`--${f.name}`);
      expect(help).toContain(`Usage: ${spec.usage}`);
      for (const n of Object.keys(GLOBAL_FLAGS)) expect(spec.flags.some((f) => f.name === n), `${cap.name} shadows --${n}`).toBe(false);
      const props = (cap.input as unknown as { shape: Record<string, unknown> }).shape;
      if ("wait_seconds" in props) expect(spec.flags.some((f) => f.name === "timeout"), cap.name).toBe(true);
    }
    expect(mainHelp()).toContain("edit [CUT] <op>");
  });

  it("object fields get a flag per scalar property; nullable fields take --no-x", () => {
    const title = findOp("title")!;
    expect(title.flags.find((f) => f.name === "style-size")).toMatchObject({ field: "style.size", type: "number" });
    const setClip = findOp("set_clip")!;
    expect(setClip.flags.find((f) => f.name === "color")?.nullable).toBe(true);
    expect(setClip.flags.find((f) => f.name === "style-bg")).toMatchObject({ field: "style.bg", nullable: true });
  });

  it("every edit op has a sub-command with help and examples; the sugar finds it after CUT", async () => {
    const ops = opCommandSpecs();
    for (const op of Object.keys(OP_SCHEMAS)) expect(ops.some((o) => o.op === op), op).toBe(true);
    for (const o of ops) {
      expect(OP_CLI_EXAMPLES[o.name]?.length, o.name).toBeGreaterThan(0);
      for (const ex of OP_CLI_EXAMPLES[o.name]) expect(ex.startsWith(`ocl edit ${o.name}`), ex).toBe(true);
      expect(await opHelp(o, [])).toContain(`Usage: ${o.usage}`);
    }
    expect(editHelp(commandTable().find((e) => e.cap.name === "cut_edit")!)).toContain("ripple-delete");
    expect(opTable().size).toBe(ops.length);
    expect(locateOp(["Launch teaser", "add-clip", "a.mp4"])).toMatchObject({ at: 1, cutAt: 0, op: { op: "add_clip" } });
    expect(locateOp(["--cut", "x", "split", "4s"])).toMatchObject({ at: 2, cutAt: null });
    expect(locateOp(["ops.json"])).toBeNull();
    expect(findOp("ripple_delete")?.presets).toEqual({ ripple: true });
  });

  it("CLI_DONE lists every capability (the CLI reaches all of them)", () => {
    expect([...CLI_DONE].sort()).toEqual(caps.map((c) => c.name).sort());
  });
});

describe("errors and exit codes", () => {
  it("maps every registry code to its exit code; REST codes too", () => {
    for (const [code, def] of Object.entries(ERROR_CODES)) {
      const e = CliError.fromBody({ code: code as never, message: "m", status: def.status });
      expect(e.exit, code).toBe(def.exit);
      expect(e.body()).toMatchObject({ code, message: "m", status: def.status });
    }
    expect(CliError.fromBody({ code: "not_uploaded" as never, message: "m" }).code).toBe("media_not_ready");
    expect(CliError.fromBody({ code: "weird" as never, message: "m", status: 404 }).exit).toBe(EXIT_CODES.not_found);
    expect(new CliError("x", { code: "busy", retry_after: 3 }).body()).toMatchObject({ code: "busy", retry_after: 3 });
  });
});
