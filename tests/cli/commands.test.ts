/**
 * The CLI end to end against a mock Orb Cut Lite (tests/cli/helpers.ts): auth, cuts, uploads,
 * edits, exports, frames, the agent, MCP config, and the error messages people see.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CUT2_ID, CUT_ID, GOOD_KEY, MEDIA_ID, RENDER_ID, render, sandbox, startMock, type MockServer, type Sandbox } from "./helpers";

let mock: MockServer;
let sb: Sandbox;

beforeAll(async () => {
  mock = await startMock();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => {
  mock.requests.length = 0;
  mock.routes.length = 0;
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

describe("basics", () => {
  it("prints the version and help", async () => {
    const v = await sb.run(["--version"]);
    expect(v.code).toBe(0);
    expect(v.stdout).toMatch(/^orb-cut-lite \d+\.\d+\.\d+/);
    const h = await sb.run([]);
    expect(h.code).toBe(0);
    for (const c of ["login", "ls", "show", "upload", "edit", "ask", "export", "frame", "mcp", "serve"]) expect(h.stdout).toContain(`  ${c}`);
    const ch = await sb.run(["export", "--help"]);
    expect(ch.stdout).toContain("--final");
    expect((await sb.run(["help", "upload"])).stdout).toContain("ocl upload CUT FILE...");
  });

  it("rejects unknown commands and options with exit 2", async () => {
    const a = await sb.run(["frobnicate"]);
    expect(a.code).toBe(2);
    expect(a.stderr).toContain("Unknown command");
    const b = await sb.run(["ls", "--nope"]);
    expect(b.code).toBe(2);
    expect(b.stderr).toMatch(/Unknown option '--nope'/);
  });
});

describe("login / whoami / logout", () => {
  it("verifies the key, saves it 0600 and uses it", async () => {
    const r = await login();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Signed in to");
    expect(r.stdout).not.toContain(GOOD_KEY);
    const cfgFile = join(sb.env.OCL_CONFIG_DIR!, "config.json");
    expect(statSync(cfgFile).mode & 0o777).toBe(0o600);
    expect(statSync(sb.env.OCL_CONFIG_DIR!).mode & 0o777).toBe(0o700);
    const saved = JSON.parse(readFileSync(cfgFile, "utf8"));
    expect(saved.servers[mock.url].key).toBe(GOOD_KEY);
    expect(saved.servers[mock.url].email).toBe("maya@exowatt.com");
    const me = mock.requests.find((q) => q.path === "/api/me");
    expect(me?.headers.authorization).toBe(`Bearer ${GOOD_KEY}`);

    const w = await sb.run(["whoami"]);
    expect(w.code).toBe(0);
    expect(w.stdout).toContain("Maya Ortiz <maya@exowatt.com>");
    expect(w.stdout).toContain("key ocl_AAAAAAAA…");
    const wj = JSON.parse((await sb.run(["whoami", "--json"])).stdout);
    expect(wj).toMatchObject({ email: "maya@exowatt.com", via: "key", url: mock.url });

    const out = await sb.run(["logout"]);
    expect(out.code).toBe(0);
    expect(JSON.parse(readFileSync(cfgFile, "utf8")).servers[mock.url]).toBeUndefined();
    const after = await sb.run(["whoami"]);
    expect(after.code).toBe(1);
    expect(after.stderr).toContain("Not signed in");
    expect(after.stderr).toContain("ocl login");
  });

  it("saves nothing for a wrong or malformed key", async () => {
    const bad = await sb.run(["login"], { stdin: `ocl_${"B".repeat(40)}\n` });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("did not accept that key");
    expect(existsSync(join(sb.env.OCL_CONFIG_DIR!, "config.json"))).toBe(false);
    const shape = await sb.run(["login"], { stdin: "hunter2\n" });
    expect(shape.code).toBe(1);
    expect(shape.stderr).toContain("start with ocl_");
    const empty = await sb.run(["login"], { stdin: "" });
    expect(empty.code).toBe(2);
  });

  it("ORB_CUT_LITE_KEY wins over the saved key; --as sends x-dev-user", async () => {
    await sb.run(["ls"], { env: { ORB_CUT_LITE_KEY: GOOD_KEY } });
    expect(mock.requests.at(-1)?.headers.authorization).toBe(`Bearer ${GOOD_KEY}`);
    await sb.run(["ls", "--as", "alice@exowatt.com"]);
    const last = mock.requests.at(-1)!;
    expect(last.headers["x-dev-user"]).toBe("alice@exowatt.com");
    expect(last.headers.authorization).toBeUndefined();
  });

  it("explains the SSO edge, a dead local server and an unreachable host", async () => {
    await login();
    // the edge answers a request it did not let through with a redirect to the sign-in page
    mock.routes.push((req, _b, res, url) => {
      if (url.pathname !== "/api/me") return false;
      res.writeHead(302, { location: "https://oauth2.apps.exowatt.com/oauth2/sign_in" });
      res.end();
      return true;
    });
    const r = await sb.run(["whoami"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("sign-in page answered");
    const port = await freePort();
    const dead = await sb.run(["ls", "--url", `127.0.0.1:${port}`]);
    expect(dead.code).toBe(1);
    expect(dead.stderr).toContain(`Nothing is listening at http://127.0.0.1:${port}`);
    expect(dead.stderr).toContain("ocl serve");
  });
});

describe("cuts", () => {
  beforeEach(async () => {
    await login();
  });

  it("ls prints a table, --json the API's list", async () => {
    const r = await sb.run(["ls"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/NAME\s+ROLE\s+LENGTH\s+UPDATED\s+ID/);
    expect(r.stdout).toContain("Launch teaser");
    expect(r.stdout).toContain("0:03.0");
    expect(r.stdout).toContain("3 h ago");
    const j = JSON.parse((await sb.run(["ls", "--json", "--scope", "mine"])).stdout);
    expect(j).toHaveLength(2);
    expect(mock.requests.at(-1)?.path).toBe("/api/cuts?scope=mine");
    expect((await sb.run(["ls", "--scope", "bogus"])).code).toBe(2);
  });

  it("finds a cut by id, prefix, URL or exact name; refuses ambiguity", async () => {
    for (const ref of [CUT_ID, "3d31b3c1", `${mock.url}/c/${CUT_ID}`, "launch TEASER"]) {
      const r = await sb.run(["show", ref]);
      expect(r.code, ref).toBe(0);
      expect(r.stdout).toContain(`Launch teaser  ${CUT_ID}`);
    }
    const amb = await sb.run(["show", "3d31"]);
    expect(amb.code).toBe(1);
    expect(amb.stderr).toContain("matches 2 cuts");
    expect(amb.stderr).toContain(CUT2_ID);
    const none = await sb.run(["show", "teaser"]);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("Did you mean");
  });

  it("show prints the timeline the agent sees; --json the raw doc", async () => {
    const r = await sb.run(["show", CUT_ID]);
    expect(r.stdout).toContain("1920×1080 @ 30 fps");
    expect(r.stdout).toContain("Tracks:");
    expect(r.stdout).toContain("c_intro01");
    expect(r.stdout).toContain("title “Hello”");
    const j = JSON.parse((await sb.run(["show", CUT_ID, "--json"])).stdout);
    expect(j.version).toBe(2);
    expect(j.doc.clips).toHaveLength(2);
    expect(j.media[0].id).toBe(MEDIA_ID);
  });

  it("new creates a cut and prints its URL", async () => {
    const r = await sb.run(["new", "Q4", "recap", "-d", "for the all-hands"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Created “Q4 recap”");
    expect(r.stdout).toContain(`${mock.url}/c/9e1f0000-0000-4000-8000-000000000009`);
    const post = mock.requests.find((q) => q.method === "POST" && q.path === "/api/cuts")!;
    expect(JSON.parse(post.body.toString())).toEqual({ name: "Q4 recap", description: "for the all-hands" });
    expect((await sb.run(["new"])).code).toBe(2);
  });

  it("open prints the cut URL without needing the API for a UUID", async () => {
    const n = mock.requests.length;
    const r = await sb.run(["open", CUT_ID]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`${mock.url}/c/${CUT_ID}`);
    expect(mock.requests.length).toBe(n);
  });
});

describe("upload", () => {
  beforeEach(async () => {
    await login();
  });

  it("streams each file with its size and type, then reports it", async () => {
    const file = join(sb.dir, "clip.mp4");
    const bytes = Buffer.alloc(300_000, 7);
    writeFileSync(file, bytes);
    const r = await sb.run(["upload", "launch teaser", "clip.mp4"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/clip\.mp4\s+293 KB\s+processing/);
    const create = mock.requests.find((q) => q.method === "POST" && q.path === `/api/cuts/${CUT_ID}/media`)!;
    expect(JSON.parse(create.body.toString())).toEqual({ name: "clip.mp4", size: 300_000, mime: "video/mp4" });
    const put = mock.requests.find((q) => q.method === "PUT")!;
    expect(put.path).toBe(`/api/media/${MEDIA_ID}/content`);
    expect(put.headers["content-length"]).toBe("300000");
    expect(put.headers["content-type"]).toBe("video/mp4");
    expect(put.headers.authorization).toBe(`Bearer ${GOOD_KEY}`);
    expect(put.body.equals(bytes)).toBe(true);
  });

  it("--wait polls until ready; --json lists the media", async () => {
    writeFileSync(join(sb.dir, "a.png"), Buffer.alloc(10, 1));
    const r = await sb.run(["upload", CUT_ID, "a.png", "--wait", "--json"]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j[0].status).toBe("ready");
    expect(mock.requests.some((q) => q.method === "GET" && q.path === `/api/media/${MEDIA_ID}`)).toBe(true);
  });

  it("checks every file before uploading any", async () => {
    writeFileSync(join(sb.dir, "ok.mp4"), Buffer.alloc(10, 1));
    writeFileSync(join(sb.dir, "notes.txt"), "hi");
    const r = await sb.run(["upload", CUT_ID, "ok.mp4", "notes.txt"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("notes.txt: not a media type");
    expect(mock.requests.some((q) => q.method === "PUT")).toBe(false);
    expect((await sb.run(["upload", CUT_ID, "missing.mov"])).stderr).toContain("missing.mov: no such file");
  });
});

describe("edit", () => {
  beforeEach(async () => {
    await login();
  });

  it("sends the op batch to MCP cut_edit (file or stdin), with --dry-run", async () => {
    writeFileSync(join(sb.dir, "ops.json"), JSON.stringify({ ops: [{ op: "trim", clip: "Intro", duration: "2s" }] }));
    const r = await sb.run(["edit", CUT_ID, "ops.json", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Dry run (nothing written)");
    const call = mock.requests.find((q) => q.path === "/mcp")!;
    expect(call.headers.accept).toContain("application/json");
    const rpc = JSON.parse(call.body.toString());
    expect(rpc).toMatchObject({ jsonrpc: "2.0", method: "tools/call", params: { name: "cut_edit", arguments: { cut_id: CUT_ID, dry_run: true, ops: [{ op: "trim", clip: "Intro", duration: "2s" }] } } });
    expect(rpc.params.arguments.idempotency_key).toMatch(/^ocl-/);

    const s = await sb.run(["edit", CUT_ID, "-", "--json"], { stdin: JSON.stringify([{ op: "trim", clip: "Intro", duration: "2s" }]) });
    expect(s.code).toBe(0);
    expect(JSON.parse(s.stdout)).toMatchObject({ ok: true, written: true, dry_run: false });
  });

  it("exits 1 with the server's reasons when the batch is invalid; refuses bad JSON", async () => {
    const r = await sb.run(["edit", CUT_ID, "-"], { stdin: '[{"op":"nope"}]' });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Nothing was written");
    const j = await sb.run(["edit", CUT_ID, "-"], { stdin: "{oops" });
    expect(j.code).toBe(1);
    expect(j.stderr).toContain("not valid JSON");
    const e = await sb.run(["edit", CUT_ID, "-"], { stdin: "[]" });
    expect(e.stderr).toContain("has no ops");
  });
});

describe("export and frame", () => {
  beforeEach(async () => {
    await login();
  });

  it("queues a render, follows it and downloads the MP4", async () => {
    let polls = 0;
    mock.routes.push((req, _b, res, url) => {
      if (req.method !== "GET" || url.pathname !== `/api/renders/${RENDER_ID}`) return false;
      polls++;
      const body = polls < 2 ? render("rendering", { step: 1, steps: 2, label: "Rendering", done: 40, total: 90, unit: "frames" }) : render("ready");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return true;
    });
    const r = await sb.run(["export", "Launch teaser", "--final", "--chapter", "opening", "-o", "teaser.mp4"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(join(sb.dir, "teaser.mp4"));
    expect(readFileSync(join(sb.dir, "teaser.mp4"), "utf8")).toBe("fake-mp4-ok");
    expect(existsSync(join(sb.dir, "teaser.mp4.part"))).toBe(false);
    const post = mock.requests.find((q) => q.method === "POST" && q.path === `/api/cuts/${CUT_ID}/renders`)!;
    expect(JSON.parse(post.body.toString())).toEqual({ preset: "final", chapter: "ch_1" });
    expect(mock.requests.some((q) => q.path === `/api/renders/${RENDER_ID}/content?download=1`)).toBe(true);
    expect(r.stderr).toContain("Rendering");
  });

  it("names the file after the cut, won't overwrite it, and takes time ranges", async () => {
    const a = await sb.run(["export", CUT_ID, "--start", "1s", "--end", "60"]);
    expect(a.code).toBe(0);
    expect(existsSync(join(sb.dir, "launch-teaser-preview.mp4"))).toBe(true);
    const post = mock.requests.filter((q) => q.method === "POST" && q.path.endsWith("/renders")).at(-1)!;
    expect(JSON.parse(post.body.toString())).toEqual({ preset: "preview", start: 30, end: 60 });
    const b = await sb.run(["export", CUT_ID]);
    expect(b.code).toBe(1);
    expect(b.stderr).toContain("exists");
    expect((await sb.run(["export", CUT_ID, "--chapter", "nope"])).stderr).toContain("No chapter “nope”");
  });

  it("--no-wait returns the queued render", async () => {
    const r = await sb.run(["export", CUT_ID, "--no-wait", "--json"]);
    expect(JSON.parse(r.stdout)).toMatchObject({ id: RENDER_ID, status: "queued" });
  });

  it("frame saves a JPEG of a timeline frame (frames or times)", async () => {
    const r = await sb.run(["frame", CUT_ID, "2s", "-o", "f.jpg", "-w", "640"]);
    expect(r.code).toBe(0);
    expect(readFileSync(join(sb.dir, "f.jpg"))[0]).toBe(0xff);
    expect(mock.requests.some((q) => q.path === `/api/cuts/${CUT_ID}/frame?f=60&w=640`)).toBe(true);
    const n = await sb.run(["frame", CUT_ID, "12"]);
    expect(n.stdout.trim()).toBe(join(sb.dir, "frame-12.jpg"));
    expect((await sb.run(["frame", CUT_ID, "12", "-w", "9999"])).code).toBe(2);
  });
});

describe("requests the server's cross-site guard accepts", () => {
  it("JSON bodies always say application/json; nothing sends an Origin or a browser fetch-site", async () => {
    await login();
    writeFileSync(join(sb.dir, "a.mp4"), Buffer.alloc(10, 1));
    await sb.run(["new", "x"]);
    await sb.run(["upload", CUT_ID, "a.mp4"]);
    await sb.run(["edit", CUT_ID, "-"], { stdin: '[{"op":"split","at":"1s"}]' });
    await sb.run(["ask", CUT_ID, "hi"]);
    await sb.run(["export", CUT_ID, "--no-wait"]);
    const writes = mock.requests.filter((q) => q.method !== "GET" && q.method !== "HEAD");
    expect(writes.length).toBeGreaterThanOrEqual(6);
    for (const q of writes) {
      expect(q.headers.origin, `${q.method} ${q.path}`).toBeUndefined();
      expect(q.headers["sec-fetch-site"], `${q.method} ${q.path}`).toBeUndefined();
      if (q.method === "PUT" && q.path.endsWith("/content")) expect(q.headers["content-type"]).toBe("video/mp4");
      else expect(q.headers["content-type"], `${q.method} ${q.path}`).toBe("application/json");
    }
  });
});

describe("ask and mcp", () => {
  beforeEach(async () => {
    await login();
  });

  it("ask queues a run; --opus picks the model", async () => {
    const r = await sb.run(["ask", "launch teaser", "tighten", "the", "intro", "--opus"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("is queued (1 ahead)");
    const post = mock.requests.find((q) => q.path === `/api/cuts/${CUT_ID}/agent/runs` && q.method === "POST")!;
    expect(JSON.parse(post.body.toString())).toEqual({ prompt: "tighten the intro", model: "opus" });
    expect((await sb.run(["ask", CUT_ID])).code).toBe(2);
  });

  it("ask --wait follows the run to the end (polling when the live chat is refused)", async () => {
    const r = await sb.run(["ask", CUT_ID, "tighten", "--wait"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("can't follow the live chat");
    expect(r.stderr).toContain("Run done · 2 edits · Tightened it");
    expect(mock.requests.some((q) => q.method === "GET" && q.path === `/api/cuts/${CUT_ID}/agent/runs`)).toBe(true);
  });

  it("mcp prints phi, Claude Code and mcp.json config with the saved key", async () => {
    const r = await sb.run(["mcp"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`phi mcp add orb-cut-lite --url ${mock.url}/mcp`);
    expect(r.stdout).toContain(`export ORB_CUT_LITE_KEY=${GOOD_KEY}`);
    expect(r.stdout).toContain(`claude mcp add --transport http orb-cut-lite ${mock.url}/mcp`);
    expect(r.stdout).toContain(`Authorization: Bearer ${GOOD_KEY}`);
    const j = JSON.parse((await sb.run(["mcp", "--json"])).stdout);
    expect(j).toMatchObject({ url: `${mock.url}/mcp`, has_key: true });
  });

  it("mcp without a key warns and uses a placeholder", async () => {
    await sb.run(["logout"]);
    const r = await sb.run(["mcp"]);
    expect(r.stderr).toContain("no saved key");
    expect(r.stdout).toContain("ocl_your_key");
  });
});
