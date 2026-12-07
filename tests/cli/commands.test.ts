/**
 * The CLI end to end against the mock Orb Cut Lite (tests/cli/mock-mcp.ts: MCP generated from the
 * registry, inputs and outputs validated with its schemas): auth, the v0.1 commands (now aliases of
 * the generated ones), transfers, waiting, images, errors and exit codes.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CUT2_ID, CUT_ID, GOOD_KEY, JPEG, MEDIA_ID, NEW_CUT_ID, RENDER_ID, RUN_ID, sandbox, startMock, type MockServer, type Sandbox } from "./helpers";

let mock: MockServer;
let sb: Sandbox;

beforeAll(async () => {
  mock = await startMock();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => {
  mock.reset();
  sb = sandbox({ ORB_CUT_LITE_URL: mock.url });
});
afterEach(() => sb.cleanup());

/** a port nothing listens on */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

const login = () => sb.run(["login"], { stdin: `${GOOD_KEY}\n` });
const lastCall = (name?: string) => [...mock.calls].reverse().find((c) => !name || c.name === name)!;

describe("basics", () => {
  it("prints the version and help generated from the registry", async () => {
    const v = await sb.run(["--version"]);
    expect(v.code).toBe(0);
    expect(v.stdout).toMatch(/^orb-cut-lite \d+\.\d+\.\d+/);
    const h = await sb.run([]);
    expect(h.code).toBe(0);
    for (const c of ["login", "cut ls", "cut show", "media upload", "edit", "ask", "render new", "frame", "storyboard", "mcp", "serve", "guide", "tools", "call", "use"]) expect(h.stdout).toContain(`  ${c}`);
    expect(h.stdout).toContain("Exit codes: 0 ok");
    const ch = await sb.run(["export", "--help"]);
    expect(ch.stdout).toContain("--final");
    expect(ch.stdout).toContain("Usage: ocl render new [CUT]");
    expect(ch.stdout).toContain("Also:  ocl export");
    expect(ch.stdout).toContain("Examples:");
    const up = await sb.run(["help", "upload"]);
    expect(up.stdout).toContain("ocl media upload [CUT] FILE…");
    expect(up.stdout).toContain("--json prints {uploads: [{file, media}]}");
  });

  it("rejects unknown commands and options with exit 2 and a suggestion", async () => {
    const a = await sb.run(["frobnicate"]);
    expect(a.code).toBe(2);
    expect(a.stderr).toContain("Unknown command");
    const b = await sb.run(["ls", "--nope"]);
    expect(b.code).toBe(2);
    expect(b.stderr).toContain("Unknown option --nope");
    const c = await sb.run(["ls", "--scop", "mine"]);
    expect(c.stderr).toContain("Did you mean --scope");
    const d = await sb.run(["media", "uplod", "x.mp4"]);
    expect(d.code).toBe(2);
    expect(d.stderr).toContain("ocl media upload");
    const j = await sb.run(["frobnicate", "--json"]);
    expect(JSON.parse(j.stdout)).toMatchObject({ error: { code: "invalid_input" } });
  });

  it("a bare group word lists its commands", async () => {
    const r = await sb.run(["cut"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("ocl cut ls");
    expect(r.stdout).toContain("ocl cut rm");
  });
});

describe("login / whoami / logout", () => {
  it("verifies the key, saves it 0600 and uses it; never prints it", async () => {
    const r = await login();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Signed in to");
    expect(r.stdout + r.stderr).not.toContain(GOOD_KEY);
    const cfgFile = join(sb.env.OCL_CONFIG_DIR!, "config.json");
    expect(statSync(cfgFile).mode & 0o777).toBe(0o600);
    expect(statSync(sb.env.OCL_CONFIG_DIR!).mode & 0o777).toBe(0o700);
    const saved = JSON.parse(readFileSync(cfgFile, "utf8"));
    expect(saved.servers[mock.url].key).toBe(GOOD_KEY);
    expect(saved.servers[mock.url].email).toBe("maya@exowatt.com");
    const me = mock.requests.find((q) => q.path === "/api/me");
    expect(me?.headers.authorization).toBe(`Bearer ${GOOD_KEY}`);
    expect(me?.headers["x-ocl-client"]).toMatch(/^ocl\/\d/);
    const w = await sb.run(["whoami"]);
    expect(w.code).toBe(0);
    expect(w.stdout).toContain("Maya Ortiz <maya@exowatt.com>");
    expect(w.stdout).toContain("key ocl_AAAAAAAA…");
    expect(lastCall().name).toBe("whoami");
    const wj = JSON.parse((await sb.run(["whoami", "--json"])).stdout);
    expect(wj).toMatchObject({ email: "maya@exowatt.com", auth: "key", server: { url: mock.url } });
    const out = await sb.run(["logout"]);
    expect(out.code).toBe(0);
    expect(JSON.parse(readFileSync(cfgFile, "utf8")).servers[mock.url]).toBeUndefined();
    const after = await sb.run(["whoami"]);
    expect(after.code).toBe(4);
    expect(after.stderr).toContain("Not signed in");
    expect(after.stderr).toContain("ocl login");
  });

  it("saves nothing for a wrong or malformed key; never prompts without a terminal", async () => {
    const bad = await sb.run(["login"], { stdin: `ocl_${"B".repeat(40)}\n` });
    expect(bad.code).toBe(4);
    expect(bad.stderr).toContain("did not accept that key");
    expect(existsSync(join(sb.env.OCL_CONFIG_DIR!, "config.json"))).toBe(false);
    const shape = await sb.run(["login"], { stdin: "hunter2\n" });
    expect(shape.code).toBe(2);
    expect(shape.stderr).toContain("start with ocl_");
    const empty = await sb.run(["login"], { stdin: "" });
    expect(empty.code).toBe(2);
    expect(empty.stderr).toContain("never prompts without a terminal");
  });

  it("logs in from OCL_KEY without reading stdin", async () => {
    const r = await sb.run(["login", "--json"], { env: { OCL_KEY: GOOD_KEY } });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ email: "maya@exowatt.com", url: mock.url });
    expect(r.stdout).not.toContain(GOOD_KEY);
  });

  it("env auth: OCL_KEY > ORB_CUT_LITE_KEY > saved key; --as sends x-dev-user; OCL_URL > ORB_CUT_LITE_URL", async () => {
    await sb.run(["ls"], { env: { ORB_CUT_LITE_KEY: GOOD_KEY } });
    expect(lastCall().headers.authorization).toBe(`Bearer ${GOOD_KEY}`);
    // OCL_KEY wins: a wrong one there is used (and refused) even with a good ORB_CUT_LITE_KEY
    const r = await sb.run(["ls"], { env: { OCL_KEY: `ocl_${"C".repeat(40)}`, ORB_CUT_LITE_KEY: GOOD_KEY } });
    expect(r.code).toBe(4);
    await sb.run(["ls", "--as", "alice@exowatt.com"]);
    const last = lastCall();
    expect(last.headers["x-dev-user"]).toBe("alice@exowatt.com");
    expect(last.headers.authorization).toBeUndefined();
    const port = await freePort();
    const dead = await sb.run(["ls"], { env: { OCL_URL: `127.0.0.1:${port}`, OCL_KEY: GOOD_KEY } });
    expect(dead.code).toBe(7);
    expect(dead.stderr).toContain(`Nothing is listening at http://127.0.0.1:${port}`);
  });

  it("explains the SSO edge (exit 7 with a key) and a dead local server", async () => {
    await login();
    mock.routes.push((req, _b, res, url) => {
      if (url.pathname !== "/mcp") return false;
      res.writeHead(302, { location: "https://sso.example/oauth2/sign_in?rd=/mcp" });
      res.end();
      return true;
    });
    const r = await sb.run(["ls"]);
    expect(r.code).toBe(7);
    expect(r.stderr).toContain("sign-in page answered");
    expect(r.stderr).toContain("Hint:");
    const j = await sb.run(["ls", "--json"]);
    expect(JSON.parse(j.stdout).error).toMatchObject({ code: "unavailable", details: { reason: "sso_edge" } });
    const port = await freePort();
    const dead = await sb.run(["ls", "--url", `127.0.0.1:${port}`]);
    expect(dead.code).toBe(7);
    expect(dead.stderr).toContain(`Nothing is listening at http://127.0.0.1:${port}`);
    expect(dead.stderr).toContain("ocl serve");
  });
});

describe("cuts (v0.1 forms)", () => {
  beforeEach(async () => {
    await login();
  });

  it("ls prints a table, --json the registry's {cuts, next_cursor}", async () => {
    const r = await sb.run(["ls"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/NAME\s+ROLE\s+LENGTH\s+UPDATED\s+ID/);
    expect(r.stdout).toContain("Launch teaser");
    expect(r.stdout).toContain("3.0 s");
    expect(r.stdout).toContain("3 h ago");
    expect(r.stdout).toContain(CUT_ID);
    const j = JSON.parse((await sb.run(["ls", "--json", "--scope", "mine"])).stdout);
    expect(j.cuts).toHaveLength(1);
    expect(j.next_cursor).toBeNull();
    expect(lastCall("cut_list").args).toEqual({ scope: "mine" });
    const q = await sb.run(["cut", "ls", "teaser", "--json"]);
    expect(lastCall("cut_list").args).toEqual({ query: "teaser" });
    expect(JSON.parse(q.stdout).cuts[0].id).toBe(CUT_ID);
    const bad = await sb.run(["ls", "--scope", "bogus"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("all, mine, shared");
  });

  it("show sends the cut ref as typed; the server resolves it (ambiguous: exit 3)", async () => {
    const r = await sb.run(["show", "teaser"]);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("No cut “teaser”");
    const ok = await sb.run(["show", "Launch teaser"]);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("V1: Intro");
    expect(lastCall("cut_get").args).toEqual({ cut: "Launch teaser" });
    const amb = await sb.run(["show", "3d31b3c1", "--json"]);
    expect(amb.code).toBe(3);
    expect(JSON.parse(amb.stdout).error).toMatchObject({ code: "ambiguous_ref", details: { candidates: [{ id: CUT_ID }, { id: CUT2_ID }] } });
    const url = await sb.run(["show", `${mock.url}/c/${CUT_ID}?as=x`, "--json"]);
    expect(JSON.parse(url.stdout).cut.id).toBe(CUT_ID);
    const flags = await sb.run(["show", CUT_ID, "--to", "10s", "--tracks", "V1", "--tracks", "A1", "--max-clips", "5"]);
    expect(flags.code).toBe(0);
    expect(lastCall("cut_get").args).toEqual({ cut: CUT_ID, to: "10s", tracks: ["V1", "A1"], max_clips: 5 });
  });

  it("new joins the name words, takes -d @file, --use makes it current", async () => {
    writeFileSync(join(sb.dir, "d.txt"), "for the all-hands\n");
    const r = await sb.run(["new", "Q4", "recap", "-d", "@d.txt", "--use"]);
    expect(r.code).toBe(0);
    expect(lastCall("cut_create").args).toMatchObject({ name: "Q4 recap", description: "for the all-hands" });
    expect(lastCall("cut_create").args.idempotency_key).toMatch(/^ocl-/);
    const cfg = JSON.parse(readFileSync(join(sb.env.OCL_CONFIG_DIR!, "config.json"), "utf8"));
    expect(cfg.cuts[mock.url]).toBe(NEW_CUT_ID);
    const missing = await sb.run(["new"]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("missing NAME");
  });

  it("open prints the cut URL without a call for a UUID", async () => {
    const n = mock.requests.length;
    const r = await sb.run(["open", CUT_ID]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`${mock.url}/c/${CUT_ID}`);
    expect(mock.requests.length).toBe(n);
    const byName = await sb.run(["open", "Launch teaser"]);
    expect(byName.stdout.trim()).toBe(`${mock.url}/c/${CUT_ID}`);
  });
});

describe("the current cut (ocl use, OCL_CUT)", () => {
  beforeEach(async () => {
    await login();
  });

  it("use resolves and saves the cut; [CUT] commands use it; OCL_CUT wins; --clear forgets", async () => {
    const none = await sb.run(["show"]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("Which cut?");
    expect(none.stderr).toContain("ocl use CUT");
    const u = await sb.run(["use", "Launch teaser"]);
    expect(u.code).toBe(0);
    expect(u.stdout).toContain(`Using “Launch teaser” (${CUT_ID})`);
    await sb.run(["show"]);
    expect(lastCall("cut_get").args).toEqual({ cut: CUT_ID });
    await sb.run(["show"], { env: { OCL_CUT: CUT2_ID } });
    expect(lastCall("cut_get").args).toEqual({ cut: CUT2_ID });
    const shown = JSON.parse((await sb.run(["use", "--json"])).stdout);
    expect(shown).toMatchObject({ cut: { id: CUT_ID, name: "Launch teaser" }, source: "config" });
    expect((await sb.run(["use", "--clear"])).code).toBe(0);
    expect((await sb.run(["show"])).code).toBe(2);
  });

  it("cut rm never takes the current cut and needs --yes without a terminal", async () => {
    await sb.run(["use", CUT_ID]);
    const r = await sb.run(["cut", "rm"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("missing CUT");
    const noYes = await sb.run(["cut", "rm", CUT2_ID]);
    expect(noYes.code).toBe(2);
    expect(noYes.stderr).toContain("--yes");
    expect(mock.calls.some((c) => c.name === "cut_delete")).toBe(false);
    const yes = await sb.run(["cut", "rm", CUT2_ID, "-y"]);
    expect(yes.code).toBe(0);
    expect(lastCall("cut_delete").args).toEqual({ cut: CUT2_ID });
  });

  it("asks on a terminal", async () => {
    const no = await sb.run(["cut", "rm", CUT2_ID], { tty: true, answer: "n" });
    expect(no.code).toBe(130);
    expect(mock.calls.some((c) => c.name === "cut_delete")).toBe(false);
    const yes = await sb.run(["cut", "rm", CUT2_ID], { tty: true, answer: "y" });
    expect(yes.code).toBe(0);
    expect(lastCall("cut_delete").args).toEqual({ cut: CUT2_ID });
  });
});

describe("uploads (signed URLs)", () => {
  beforeEach(async () => {
    await login();
  });

  it("streams each file to its signed URL with its exact size and type, no Authorization", async () => {
    const file = join(sb.dir, "clip.mp4");
    const bytes = Buffer.alloc(300_000, 7);
    writeFileSync(file, bytes);
    const r = await sb.run(["upload", "launch teaser", "clip.mp4"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/clip\.mp4\s+293 KB\s+processing/);
    const up = lastCall("media_upload");
    expect(up.args).toMatchObject({ cut: "launch teaser", name: "clip.mp4", size: 300_000, mime: "video/mp4" });
    const put = mock.requests.find((q) => q.method === "PUT")!;
    expect(put.path).toMatch(/^\/transfer\/upload\//);
    expect(put.headers["content-length"]).toBe("300000");
    expect(put.headers["content-type"]).toBe("video/mp4");
    expect(put.headers.authorization).toBeUndefined();
    expect(put.headers["x-ocl-client"]).toMatch(/^ocl\//);
    expect(put.body.equals(bytes)).toBe(true);
    expect(r.stdout + r.stderr).not.toContain("/transfer/upload/");
  });

  it("retries busy (429 + Retry-After) and --wait waits until ready; --json lists {uploads}", async () => {
    writeFileSync(join(sb.dir, "a.png"), Buffer.alloc(10, 1));
    writeFileSync(join(sb.dir, "b.wav"), Buffer.alloc(20, 2));
    mock.state.busyPuts = 2;
    const r = await sb.run(["upload", "a.png", "b.wav", "--wait", "--json"], { env: { OCL_CUT: CUT_ID } });
    expect(r.code).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.uploads).toHaveLength(2);
    expect(j.uploads[0]).toMatchObject({ file: join(sb.dir, "a.png"), media: { name: "a.png", status: "ready" } });
    expect(j.uploads[1].media).toMatchObject({ name: "b.wav", mime: "audio/wav", status: "ready" });
    expect(mock.requests.filter((q) => q.method === "PUT")).toHaveLength(4);
    expect(mock.calls.some((c) => c.name === "media_get" && Number(c.args.wait_seconds) > 0)).toBe(true);
  });

  it("checks every file before uploading any", async () => {
    writeFileSync(join(sb.dir, "ok.mp4"), Buffer.alloc(10, 1));
    writeFileSync(join(sb.dir, "notes.txt"), "hi");
    const r = await sb.run(["upload", CUT_ID, "ok.mp4", "notes.txt"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("notes.txt: not a media type");
    expect(mock.requests.some((q) => q.method === "PUT")).toBe(false);
    const missing = await sb.run(["upload", CUT_ID, "missing.mov"]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("missing.mov: no such file");
  });

  it("--url-only prints the signed URL for a file you upload yourself", async () => {
    const r = await sb.run(["media", "upload", CUT_ID, "--url-only", "--name", "big.mov", "--size", "1000", "--mime", "video/quicktime", "--json"]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.upload).toMatchObject({ method: "PUT", headers: { "content-type": "video/quicktime" }, max_bytes: 1000 });
    expect(mock.requests.some((q) => q.method === "PUT")).toBe(false);
  });
});

describe("edit", () => {
  beforeEach(async () => {
    await login();
  });

  it("sends a batch (file, stdin or --ops) to cut_edit, with --dry-run", async () => {
    writeFileSync(join(sb.dir, "ops.json"), JSON.stringify({ ops: [{ op: "trim", clip: "Intro", duration: "2s" }] }));
    const r = await sb.run(["edit", CUT_ID, "ops.json", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Dry run (nothing written)");
    const call = mock.requests.find((q) => q.path === "/mcp" && q.body.includes("cut_edit"))!;
    expect(call.headers.accept).toContain("application/json");
    expect(call.headers["content-type"]).toBe("application/json");
    const rpc = JSON.parse(call.body.toString());
    expect(rpc).toMatchObject({ jsonrpc: "2.0", method: "tools/call", params: { name: "cut_edit", arguments: { cut: CUT_ID, dry_run: true, ops: [{ op: "trim", clip: "Intro", duration: "2s" }] } } });
    expect(rpc.params.arguments.idempotency_key).toMatch(/^ocl-/);
    const s = await sb.run(["edit", CUT_ID, "-", "--json"], { stdin: JSON.stringify([{ op: "trim", clip: "Intro", duration: "2s" }]) });
    expect(s.code).toBe(0);
    expect(JSON.parse(s.stdout)).toMatchObject({ written: true, dry_run: false, batch_id: "b_0001" });
    const o = await sb.run(["edit", "--ops", "@ops.json", "-n"], { env: { OCL_CUT: CUT_ID } });
    expect(o.code).toBe(0);
    expect(lastCall("cut_edit").args).toMatchObject({ cut: CUT_ID, dry_run: true });
  });

  it("explains bad batches: invalid op (exit 2 from the server), bad JSON, empty", async () => {
    const r = await sb.run(["edit", CUT_ID, "-"], { stdin: '[{"op":"nope"}]' });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Invalid arguments for `ocl edit`");
    const j = await sb.run(["edit", CUT_ID, "-"], { stdin: "{oops" });
    expect(j.code).toBe(2);
    expect(j.stderr).toContain("not valid JSON");
    const e = await sb.run(["edit", CUT_ID, "-"], { stdin: "[]" });
    expect(e.code).toBe(2);
    expect(e.stderr).toContain("has no ops");
    const typo = await sb.run(["edit", "splt", "4s"], { env: { OCL_CUT: CUT_ID } });
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain("Did you mean split");
  });

  it("builds one op from flags: positionals, kebab enums, aliases, object flags, --no-x null", async () => {
    const env = { OCL_CUT: CUT_ID };
    expect((await sb.run(["edit", "split", "4s"], { env })).code).toBe(0);
    expect(lastCall("cut_edit").args.ops).toEqual([{ op: "split", at: "4s" }]);
    await sb.run(["edit", "title", "Hello", "--preset", "lower-third", "--subtitle", "Exowatt", "--at", "0.5s", "--style-size", "72", "--style-color", "#FFFFFF"], { env });
    expect(lastCall("cut_edit").args.ops).toEqual([{ op: "title", text: "Hello", preset: "lower_third", subtitle: "Exowatt", start: "0.5s", style: { size: 72, color: "#FFFFFF" } }]);
    await sb.run(["edit", CUT_ID, "ripple-delete", "c_ab12", "V1@0:12"]);
    expect(lastCall("cut_edit").args).toMatchObject({ cut: CUT_ID, ops: [{ op: "delete", clips: ["c_ab12", "V1@0:12"], ripple: true }] });
    await sb.run(["edit", "nudge", "Intro", "--by", "-1f"], { env });
    expect(lastCall("cut_edit").args.ops).toEqual([{ op: "move", clips: ["Intro"], by: "-1f" }]);
    await sb.run(["edit", "set-clip", "Intro", "--fade-out", "0.5s", "--volume", "0.8", "--no-color"], { env });
    expect(lastCall("cut_edit").args.ops).toEqual([{ op: "set_clip", clips: ["Intro"], fade_out: "0.5s", volume: 0.8, color: null }]);
    await sb.run(["edit", "trim", "c_1", "--by", "-15", "--ripple"], { env });
    expect(lastCall("cut_edit").args.ops).toEqual([{ op: "trim", clip: "c_1", by: -15, ripple: true }]);
    await sb.run(["edit", "--cut", CUT2_ID, "add-marker", "12s", "--name", "Beat", "-n"]);
    expect(lastCall("cut_edit").args).toMatchObject({ cut: CUT2_ID, dry_run: true, ops: [{ op: "add_marker", at: "12s", name: "Beat" }] });
    const bad = await sb.run(["edit", "title", "x", "--preset", "lower-thrd"], { env });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("Did you mean lower_third");
    const unknownFlag = await sb.run(["edit", "split", "4s", "--trak", "V1"], { env });
    expect(unknownFlag.stderr).toContain("--tracks");
  });

  it("uploads a local file given as media first, then places it by id", async () => {
    writeFileSync(join(sb.dir, "logo.png"), Buffer.alloc(64, 3));
    const r = await sb.run(["edit", "add-clip", "./logo.png", "--at", "2s", "--duration", "3s", "--track", "V2"], { env: { OCL_CUT: CUT_ID } });
    expect(r.code).toBe(0);
    expect(mock.requests.filter((q) => q.method === "PUT")).toHaveLength(1);
    const placed = lastCall("cut_edit").args.ops as Record<string, unknown>[];
    const id = mock.state.media.find((m) => m.name === "logo.png")!.id;
    expect(placed).toEqual([{ op: "add_clip", media: id, start: "2s", duration: "3s", track: "V2" }]);
    // a bare name the bin already has is not uploaded again
    writeFileSync(join(sb.dir, "intro.mp4"), Buffer.alloc(8, 1));
    await sb.run(["edit", "append", "intro.mp4"], { env: { OCL_CUT: CUT_ID } });
    expect(mock.requests.filter((q) => q.method === "PUT")).toHaveLength(1);
    expect(lastCall("cut_edit").args.ops).toEqual([{ op: "add_clip", media: "intro.mp4", start: "append" }]);
    const gone = await sb.run(["edit", "add-clip", "./nope.mp4"], { env: { OCL_CUT: CUT_ID } });
    expect(gone.code).toBe(2);
    expect(gone.stderr).toContain("no such file");
  });

  it("undo reverts the last batch (or --batch)", async () => {
    const r = await sb.run(["undo", "--batch", "b_0001", "--json"], { env: { OCL_CUT: CUT_ID } });
    expect(r.code).toBe(0);
    expect(lastCall("cut_undo").args).toMatchObject({ cut: CUT_ID, batch: "b_0001" });
    await sb.run(["edit", "undo"], { env: { OCL_CUT: CUT_ID } });
    expect(lastCall("cut_undo").args.cut).toBe(CUT_ID);
  });
});

describe("export, renders and frames", () => {
  beforeEach(async () => {
    await login();
  });

  it("queues a render, follows it and downloads the MP4", async () => {
    const r = await sb.run(["export", "Launch teaser", "--final", "--chapter", "opening", "-o", "teaser.mp4"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(join(sb.dir, "teaser.mp4"));
    // incremental export: the frames that came from unchanged chunks of earlier exports
    expect(r.stderr).toMatch(/Exported final render .*re-rendered 30 of 90 frames, 60 reused\)\./);
    expect(readFileSync(join(sb.dir, "teaser.mp4"), "utf8")).toBe("fake-mp4-ok");
    expect(existsSync(join(sb.dir, "teaser.mp4.part"))).toBe(false);
    expect(lastCall("render_create").args).toMatchObject({ cut: "Launch teaser", preset: "final", chapter: "opening" });
    expect(mock.calls.some((c) => c.name === "render_get")).toBe(true);
    expect(lastCall("render_download").args).toEqual({ render: RENDER_ID });
    const get = mock.requests.find((q) => q.method === "GET" && q.path.startsWith("/transfer/download/"))!;
    expect(get.headers.authorization).toBeUndefined();
  });

  it("--preview mirrors --final, and the two together are refused", async () => {
    const a = await sb.run(["export", CUT_ID, "--preview", "--no-wait", "--json"]);
    expect(a.code).toBe(0);
    expect(lastCall("render_create").args).toMatchObject({ cut: CUT_ID, preset: "preview" });
    const n = mock.calls.length;
    const b = await sb.run(["export", CUT_ID, "--preview", "--final"]);
    expect(b.code).toBe(2);
    expect(b.stderr).toContain("contradict");
    expect(mock.calls.length).toBe(n);
    const m = await sb.run(["export", CUT_ID, "--master", "--no-wait", "--json"]);
    expect(m.code).toBe(0);
    expect(lastCall("render_create").args).toMatchObject({ cut: CUT_ID, preset: "master" });
    const p = await sb.run(["render", "new", CUT_ID, "--preset", "master", "--no-wait", "--json"]);
    expect(p.code).toBe(0);
    expect(lastCall("render_create").args).toMatchObject({ cut: CUT_ID, preset: "master" });
    const k = mock.calls.length;
    const c = await sb.run(["export", CUT_ID, "--master", "--final"]);
    expect(c.code).toBe(2);
    expect(c.stderr).toContain("--final and --master contradict");
    expect(mock.calls.length).toBe(k);
  });

  it("names the file after the cut, won't overwrite it, and sends times as typed", async () => {
    const a = await sb.run(["export", CUT_ID, "--start", "1s", "--end", "60"]);
    expect(a.code).toBe(0);
    expect(existsSync(join(sb.dir, "launch-teaser-preview.mp4"))).toBe(true);
    expect(lastCall("render_create").args).toMatchObject({ cut: CUT_ID, start: "1s", end: 60 });
    const n = mock.calls.length;
    const b = await sb.run(["export", CUT_ID]);
    expect(b.code).toBe(2);
    expect(b.stderr).toContain("exists");
    expect(mock.calls.slice(n).some((c) => c.name === "render_create")).toBe(false);
    const ch = await sb.run(["export", CUT_ID, "--chapter", "nope", "--force"]);
    expect(ch.code).toBe(3);
    expect(ch.stderr).toContain("No chapter “nope”");
  });

  it("--no-wait returns the queued render; render show --wait follows it", async () => {
    const r = await sb.run(["export", CUT_ID, "--no-wait", "--json"]);
    expect(JSON.parse(r.stdout)).toMatchObject({ render: { id: RENDER_ID, status: "queued" } });
    const w = await sb.run(["render", "show", RENDER_ID, "--wait", "--json"]);
    expect(w.code).toBe(0);
    expect(JSON.parse(w.stdout).render.status).toBe("ready");
    const d = await sb.run(["render", "download", RENDER_ID, "--json"]);
    expect(JSON.parse(d.stdout)).toMatchObject({ name: "launch-teaser.mp4", file: join(sb.dir, "launch-teaser.mp4") });
    const u = await sb.run(["render", "download", RENDER_ID, "--url-only"]);
    expect(u.stdout.trim()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/transfer\/download\//);
  });

  it("--timeout gives up waiting with exit 8 and the last state", async () => {
    mock.tools.render_get = (_a, { base }) => ({ structured: { render: { ...renderLike(base), status: "rendering", done: false } }, text: "Rendering." });
    const r = await sb.run(["render", "show", RENDER_ID, "--wait", "--timeout", "1", "--json"]);
    expect(r.code).toBe(8);
    expect(JSON.parse(r.stdout).render.status).toBe("rendering");
    expect(r.stderr).toContain("still running");
  });

  it("frame saves the JPEG (frames or times); -o - writes it to stdout", async () => {
    const r = await sb.run(["frame", CUT_ID, "2s", "-o", "f.jpg", "-w", "640"]);
    expect(r.code).toBe(0);
    expect(readFileSync(join(sb.dir, "f.jpg"))[0]).toBe(0xff);
    expect(lastCall("cut_frame").args).toEqual({ cut: CUT_ID, at: "2s", width: 640 });
    const n = await sb.run(["frame", CUT_ID, "12"]);
    expect(n.stdout.trim()).toBe(join(sb.dir, "frame-12.jpg"));
    expect(lastCall("cut_frame").args.at).toBe(12);
    expect((await sb.run(["frame", CUT_ID, "12", "-w", "9999"])).code).toBe(2);
    const raw = await sb.run(["frame", "2s", "-o", "-"], { env: { OCL_CUT: CUT_ID } });
    expect(raw.raw.equals(JPEG)).toBe(true);
    const j = JSON.parse((await sb.run(["frame", "clip:Intro", "--json", "-o", "x.jpg"], { env: { OCL_CUT: CUT_ID } })).stdout);
    expect(j).toMatchObject({ mime: "image/jpeg", file: join(sb.dir, "x.jpg") });
  });

  it("storyboard and media frame save their images (numbered when several)", async () => {
    const s = await sb.run(["storyboard", "-c", "16", "--to", "30s", "--per", "scene"], { env: { OCL_CUT: CUT_ID } });
    expect(s.code).toBe(0);
    expect(s.stdout.trim()).toBe(join(sb.dir, `storyboard-${CUT_ID.slice(0, 8)}.jpg`));
    const m = await sb.run(["media", "frame", "intro.mp4", "--at", "0s", "--at", "5s", "-o", "look.jpg", "--json"], { env: { OCL_CUT: CUT_ID } });
    expect(m.code).toBe(0);
    const j = JSON.parse(m.stdout);
    expect(j.files).toEqual([join(sb.dir, "look-1.jpg"), join(sb.dir, "look-2.jpg")]);
    expect(j.frames[1]).toMatchObject({ frame: 150, file: join(sb.dir, "look-2.jpg") });
    expect(lastCall("media_frame").args).toEqual({ media: "intro.mp4", cut: CUT_ID, at: ["0s", "5s"] });
  });
});

/** a minimal RenderOut for overrides */
function renderLike(base: string) {
  return { id: RENDER_ID, cut_id: CUT_ID, preset: "preview", status: "queued", done: false, progress: null, chapter: null, start: null, end: null, error: null, size: null, duration_frames: 90, audio_levels: null, watch_url: `${base}/w/x`, by: { email: "a@b.c", name: "A", picture: null }, created_at: new Date().toISOString(), finished_at: null };
}

describe("the agent and media", () => {
  beforeEach(async () => {
    await login();
  });

  it("ask queues a run; --opus picks the model; prompt words join; - reads stdin", async () => {
    const r = await sb.run(["ask", "launch teaser", "tighten", "the", "intro", "--opus"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("is queued (1 ahead)");
    expect(lastCall("agent_ask").args).toMatchObject({ cut: "launch teaser", prompt: "tighten the intro", model: "opus" });
    expect((await sb.run(["ask", CUT_ID])).code).toBe(2);
    await sb.run(["ask", "-"], { stdin: "add titles\n", env: { OCL_CUT: CUT_ID } });
    expect(lastCall("agent_ask").args).toMatchObject({ cut: CUT_ID, prompt: "add titles" });
    writeFileSync(join(sb.dir, "brief.md"), "make it punchy\n");
    await sb.run(["ask", "--prompt", "@brief.md"], { env: { OCL_CUT: CUT_ID } });
    expect(lastCall("agent_ask").args.prompt).toBe("make it punchy");
  });

  it("ask --wait follows the run to the end (polling; the reply on stdout)", async () => {
    const r = await sb.run(["ask", CUT_ID, "tighten", "--wait"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("I tightened the intro.");
    expect(r.stderr).toContain("Run done · 2 edits");
    expect(mock.calls.some((c) => c.name === "agent_run_get" && c.args.run === RUN_ID)).toBe(true);
    const j = await sb.run(["ask", CUT_ID, "tighten", "--wait", "--json"]);
    expect(JSON.parse(j.stdout)).toMatchObject({ run: { status: "done" }, reply: "I tightened the intro." });
  });

  it("media show by name uses the current cut; import --wait; download -o", async () => {
    const r = await sb.run(["media", "show", "intro.mp4", "--json"], { env: { OCL_CUT: CUT_ID } });
    expect(JSON.parse(r.stdout).media.id).toBe(MEDIA_ID);
    expect(lastCall("media_get").args).toEqual({ media: "intro.mp4", cut: CUT_ID });
    await sb.run(["media", "show", MEDIA_ID], { env: { OCL_CUT: CUT_ID } });
    expect(lastCall("media_get").args).toEqual({ media: MEDIA_ID });
    const i = await sb.run(["import", "https://example.com/b-roll.mp4", "--wait", "--json"], { env: { OCL_CUT: CUT_ID } });
    expect(i.code).toBe(0);
    expect(lastCall("media_import").args).toMatchObject({ cut: CUT_ID, url: "https://example.com/b-roll.mp4" });
    expect(JSON.parse(i.stdout)).toMatchObject({ media: { status: "ready" }, done: true });
    const d = await sb.run(["media", "download", "intro.mp4", "-o", "out/intro.mp4"], { env: { OCL_CUT: CUT_ID } });
    expect(d.code).toBe(0);
    expect(readFileSync(join(sb.dir, "out", "intro.mp4"), "utf8")).toBe("fake-mp4-ok");
  });
});

describe("requests the server accepts", () => {
  it("every request says x-ocl-client; JSON bodies say application/json; nothing sends an Origin", async () => {
    await login();
    writeFileSync(join(sb.dir, "a.mp4"), Buffer.alloc(10, 1));
    await sb.run(["new", "x"]);
    await sb.run(["upload", CUT_ID, "a.mp4"]);
    await sb.run(["edit", CUT_ID, "-"], { stdin: '[{"op":"split","at":"1s"}]' });
    await sb.run(["ask", CUT_ID, "hi"]);
    await sb.run(["export", CUT_ID, "--no-wait"]);
    expect(mock.requests.length).toBeGreaterThanOrEqual(8);
    for (const q of mock.requests) {
      expect(q.headers["x-ocl-client"], `${q.method} ${q.path}`).toMatch(/^ocl\/\d+\.\d+\.\d+/);
      expect(q.headers.origin, `${q.method} ${q.path}`).toBeUndefined();
      expect(q.headers["sec-fetch-site"], `${q.method} ${q.path}`).toBeUndefined();
      if (q.method === "POST") expect(q.headers["content-type"]).toBe("application/json");
    }
  });

  it("reads SSE answers too", async () => {
    await login();
    mock.state.sse = true;
    const r = await sb.run(["ls", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).cuts).toHaveLength(2);
  });
});

describe("mcp config", () => {
  it("prints phi, Claude Code and mcp.json config with the saved key", async () => {
    await login();
    const r = await sb.run(["mcp"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`phi mcp add orb-cut-lite --url ${mock.url}/mcp`);
    expect(r.stdout).toContain(`claude mcp add --transport http orb-cut-lite ${mock.url}/mcp`);
    const j = JSON.parse((await sb.run(["mcp", "--json"])).stdout);
    expect(j).toMatchObject({ url: `${mock.url}/mcp`, has_key: true });
  });

  it("without a key warns and uses a placeholder", async () => {
    const r = await sb.run(["mcp"]);
    expect(r.stderr).toContain("no saved key");
    expect(r.stdout).toContain("ocl_your_key");
  });
});

describe("posters", () => {
  it("media show --poster saves the poster image", async () => {
    await login();
    const r = await sb.run(["media", "show", "intro.mp4", "--poster", "-o", "p.jpg", "--json"], { env: { OCL_CUT: CUT_ID } });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ media: { name: "intro.mp4" }, file: join(sb.dir, "p.jpg") });
    expect(readFileSync(join(sb.dir, "p.jpg")).equals(JPEG)).toBe(true);
  });
});
