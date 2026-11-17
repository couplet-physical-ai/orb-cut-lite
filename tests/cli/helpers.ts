/**
 * Test helpers for the CLI: a tiny in-process HTTP server that plays Orb Cut Lite's API (no
 * network beyond 127.0.0.1), captured stdio, and a throwaway config directory.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { main } from "../../cli/main";
import type { InStream, Io } from "../../cli/output";

export const GOOD_KEY = `ocl_${"A".repeat(40)}`;
export const CUT_ID = "3d31b3c1-2863-4a94-9881-717fa36bd4a0";
export const CUT2_ID = "3d31ffff-0000-4000-8000-000000000002";
export const MEDIA_ID = "4fab3c22-051f-44db-a0e4-54746e35d7d4";
export const RENDER_ID = "b4dd6f5b-a047-4fe7-916b-a7d040d35e40";
export const RUN_ID = "0c2df605-a31d-4b87-829d-5eab2819bc6a";

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

export type Handler = (req: IncomingMessage, body: Buffer, res: ServerResponse, url: URL) => boolean | void;

export interface MockServer {
  url: string;
  requests: Recorded[];
  /** extra routes, tried before the defaults */
  routes: Handler[];
  close(): Promise<void>;
}

const person = { email: "maya@exowatt.com", name: "Maya Ortiz", picture: null };

function summary(id: string, name: string) {
  return {
    id,
    name,
    description: "",
    owner: person,
    role: "owner",
    general_access: "edit",
    created_at: "2026-11-17T10:00:00.000Z",
    updated_at: new Date(Date.now() - 3 * 3600_000).toISOString(),
    archived_at: null,
    duration_frames: 90,
    fps: 30,
  };
}

export const CUTS = [summary(CUT_ID, "Launch teaser"), summary(CUT2_ID, "Board update")];

export const DOC = {
  schema: "orb-cut/1",
  fps: 30,
  width: 1920,
  height: 1080,
  tracks: [
    { id: "t_o1", name: "Titles", kind: "overlay" },
    { id: "t_v1", name: "V1", kind: "video" },
  ],
  clips: [
    { id: "c_title1", track: "t_o1", start: 0, in: 0, out: 60, media: null, generator: { kind: "title", text: "Hello" } },
    { id: "c_intro01", track: "t_v1", start: 0, in: 0, out: 90, media: MEDIA_ID, name: "Intro" },
  ],
  scenes: [],
  chapters: [{ id: "ch_1", name: "Opening", scenes: [] }],
  markers: [],
};

export const MEDIA = {
  id: MEDIA_ID,
  cut_id: CUT_ID,
  name: "clip.mp4",
  kind: "video",
  mime: "video/mp4",
  size: 52088,
  status: "ready",
  proxy_status: "ready",
  content_url: `/api/media/${MEDIA_ID}/content`,
  proxy_url: null,
  poster_url: null,
  peaks_url: null,
  duration_frames: 90,
  fps: 30,
  width: 640,
  height: 360,
  has_audio: true,
  created_by: person.email,
  created_at: "2026-11-17T10:00:00.000Z",
};

function json(res: ServerResponse, status: number, body: unknown): true {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
  return true;
}

function authed(req: IncomingMessage): boolean {
  return req.headers.authorization === `Bearer ${GOOD_KEY}` || !!req.headers["x-dev-user"];
}

export function render(status: string, progress: unknown = null) {
  return {
    id: RENDER_ID,
    cut_id: CUT_ID,
    preset: "preview",
    status,
    progress,
    chapter: null,
    start: null,
    end: null,
    doc_version: 2,
    error: null,
    by: person,
    created_at: "2026-11-17T10:00:00.000Z",
    started_at: null,
    finished_at: null,
    size: 11,
    duration_frames: 90,
    fps: 30,
    width: 960,
    height: 540,
    content_url: status === "ready" ? `/api/renders/${RENDER_ID}/content` : null,
    download_url: status === "ready" ? `/api/renders/${RENDER_ID}/content?download=1` : null,
    watch_url: `/w/${RENDER_ID}`,
  };
}

export function agentRun(status: string) {
  return { id: RUN_ID, cut_id: CUT_ID, by: person, prompt: "tighten it", model: "sonnet", status, summary: status === "done" ? "Tightened it" : null, error: null, edits: status === "done" ? 2 : 0, created_at: "2026-11-17T10:00:00.000Z", started_at: null, finished_at: null, queue_position: status === "queued" ? 1 : null, can_edit: true };
}

/** the default API: enough of Orb Cut Lite for every command */
const defaults: Handler = (req, body, res, url) => {
  const p = url.pathname;
  const m = req.method;
  if (!authed(req)) return json(res, 401, { detail: "Sign in to use Orb Cut Lite.", code: "unauthenticated" });
  if (m === "GET" && p === "/api/me") return json(res, 200, { ...person, auth: req.headers.authorization ? "key" : "dev", dev: false });
  if (m === "GET" && p === "/api/cuts") return json(res, 200, CUTS);
  if (m === "POST" && p === "/api/cuts") {
    const b = JSON.parse(body.toString() || "{}") as { name: string };
    return json(res, 201, { ...summary("9e1f0000-0000-4000-8000-000000000009", b.name), members: [], can_edit: true, collab: { path: "/collab", document: "cut:9e1f0000-0000-4000-8000-000000000009" } });
  }
  const cut = /^\/api\/cuts\/([0-9a-f-]{36})(\/.*)?$/.exec(p);
  if (cut) {
    const [, id, rest = ""] = cut;
    if (!CUTS.some((c) => c.id === id)) return json(res, 404, { detail: "No such cut.", code: "not_found" });
    if (m === "GET" && rest === "") return json(res, 200, { ...CUTS.find((c) => c.id === id), members: [{ ...person, role: "owner", added_by: null, added_at: null }], can_edit: true, collab: { path: "/collab", document: `cut:${id}` } });
    if (m === "GET" && rest === "/doc") return json(res, 200, { doc: DOC, version: 2, updated_at: null });
    if (m === "GET" && rest === "/media") return json(res, 200, [MEDIA]);
    if (m === "POST" && rest === "/media") {
      const b = JSON.parse(body.toString()) as { name: string; size: number; mime: string };
      return json(res, 201, { media: { ...MEDIA, name: b.name, size: b.size, mime: b.mime, status: "uploading" }, upload_url: `/api/media/${MEDIA_ID}/content` });
    }
    if (m === "POST" && rest === "/renders") return json(res, 201, render("queued"));
    if (m === "GET" && rest === "/frame") {
      res.writeHead(200, { "content-type": "image/jpeg" });
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]));
      return true;
    }
    if (m === "POST" && rest === "/agent/runs") return json(res, 201, agentRun("queued"));
    if (m === "GET" && rest === "/agent/runs") return json(res, 200, [agentRun("done")]);
  }
  if (m === "PUT" && p === `/api/media/${MEDIA_ID}/content`) return json(res, 200, { ...MEDIA, size: body.length, status: "processing" });
  if (m === "GET" && p === `/api/media/${MEDIA_ID}`) return json(res, 200, MEDIA);
  if (m === "GET" && p === `/api/renders/${RENDER_ID}`) return json(res, 200, render("ready"));
  if (m === "GET" && p === `/api/renders/${RENDER_ID}/content`) {
    res.writeHead(200, { "content-type": "video/mp4", "content-length": "11" });
    res.end("fake-mp4-ok");
    return true;
  }
  if (m === "POST" && p === "/mcp") {
    const rpc = JSON.parse(body.toString()) as { id: string; method: string; params: { name: string; arguments: { dry_run?: boolean; ops: unknown[] } } };
    const args = rpc.params.arguments;
    const bad = JSON.stringify(args.ops).includes("nope");
    const result = bad
      ? { content: [{ type: "text", text: "Nothing was written. Fix these and try again:\n- ops[0]: unknown op" }], isError: true }
      : { content: [{ type: "text", text: `${args.dry_run ? "Dry run (nothing written). This would:" : "Done; everyone in the cut sees it now:"}\n- Trimmed “Intro”` }], structuredContent: { written: !args.dry_run, dry_run: !!args.dry_run } };
    return json(res, 200, { jsonrpc: "2.0", id: rpc.id, result });
  }
  return json(res, 404, { detail: `No such endpoint: ${m} ${p}`, code: "no_route" });
};

export async function startMock(): Promise<MockServer> {
  const requests: Recorded[] = [];
  const routes: Handler[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push({ method: req.method ?? "", path: `${url.pathname}${url.search}`, headers: req.headers, body });
      for (const h of [...routes, defaults]) if (h(req, body, res, url)) return;
    });
  });
  // the live doc (/collab) refuses the CLI here, so `ask --wait` falls back to polling the run
  server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    routes,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

class Capture extends Writable {
  text = "";
  isTTY = false;
  _write(chunk: Buffer | string, _enc: BufferEncoding, cb: () => void) {
    this.text += chunk.toString();
    cb();
  }
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Sandbox {
  dir: string;
  env: NodeJS.ProcessEnv;
  run(args: string[], opts?: { stdin?: string; env?: NodeJS.ProcessEnv }): Promise<RunResult>;
  cleanup(): void;
}

/** a temp HOME/config dir and a runner for `ocl …` with captured output (stdin: a string, not a TTY) */
export function sandbox(base: NodeJS.ProcessEnv = {}): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "ocl-cli-test-"));
  const env: NodeJS.ProcessEnv = { HOME: dir, OCL_CONFIG_DIR: join(dir, "config"), OCL_NO_OPEN: "1", NO_COLOR: "1", PATH: process.env.PATH, ...base };
  return {
    dir,
    env,
    async run(args, opts = {}) {
      const stdout = new Capture();
      const stderr = new Capture();
      const stdin = new PassThrough() as unknown as InStream;
      (stdin as unknown as PassThrough).end(opts.stdin ?? "");
      const io: Io = { stdout, stderr, stdin, env: { ...env, ...opts.env }, cwd: dir };
      const code = await main(args, io);
      return { code, stdout: stdout.text, stderr: stderr.text };
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
