/**
 * A mock Orb Cut Lite for the CLI tests (127.0.0.1 only): the MCP endpoint generated from the
 * capability registry, plus the few non-MCP paths the CLI uses (GET /api/me for login, signed
 * transfer URLs, a /collab upgrade that refuses).
 *
 * Honest by construction: every `tools/call` is validated with the registry's input schema
 * (strict; failures answer `invalid_input` like the server), and every answer is validated with
 * the capability's output schema (a mock answer that doesn't fit fails the call loudly, so the
 * CLI is tested against shapes the server must produce). Tools without a hand-written fake answer
 * with a value synthesized from their output JSON Schema.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { z } from "zod";
import { CAPABILITIES, capabilityByName, REGISTRY_VERSION } from "../../shared/capabilities/index";
import type { CapabilityDef } from "../../shared/capabilities/types";

export const GOOD_KEY = `ocl_${"A".repeat(40)}`;
export const CUT_ID = "3d31b3c1-2863-4a94-9881-717fa36bd4a0";
export const CUT2_ID = "3d31b3c1-0000-4000-8000-000000000002";
export const NEW_CUT_ID = "9e000000-0000-4000-8000-0000000000aa";
export const MEDIA_ID = "4fab3c22-051f-44db-a0e4-54746e35d7d4";
export const RENDER_ID = "b4dd6f5b-a047-4fe7-916b-a7d040d35e40";
export const RUN_ID = "0c2df605-a31d-4b87-829d-5eab2819bc6a";
/** a tiny JPEG-looking payload (starts with FF D8 FF) */
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
export const MP4 = Buffer.from("fake-mp4-ok");

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  headers: IncomingMessage["headers"];
  caller: string;
}

type Obj = Record<string, unknown>;
export interface Answer {
  structured: Obj;
  text?: string;
  images?: { data: Buffer; mime: string }[];
}
export interface Fail {
  error: { code: string; message: string; hint?: string; status?: number; details?: Obj; retry_after?: number };
}
export type ToolHandler = (args: Obj, ctx: { caller: string; mock: MockServer; base: string }) => Answer | Fail | Promise<Answer | Fail>;
export type Route = (req: IncomingMessage, body: Buffer, res: ServerResponse, url: URL) => boolean | void;

export interface MediaRow {
  id: string;
  cut_id: string;
  name: string;
  mime: string;
  size: number;
  status: "uploading" | "processing" | "ready" | "failed";
  /** media_get calls left until it is ready (when processing) */
  pollsLeft: number;
  bytes?: Buffer;
}

export interface MockState {
  cuts: { id: string; name: string; role: "owner" | "editor" | "viewer" }[];
  media: MediaRow[];
  render: { status: string; polls: number; preset: string; chapter: string | null; start: unknown; end: unknown } | null;
  run: { status: string; polls: number; model: string; prompt: string } | null;
  /** upload tokens -> media */
  uploads: Map<string, { media: string; size: number; mime: string }>;
  /** bytes received per media id */
  received: Map<string, Buffer>;
  /** answer the next N PUTs with 429 busy */
  busyPuts: number;
  /** the registry version the mock's whoami reports */
  registryVersion: number;
  /** answer MCP as SSE */
  sse: boolean;
}

export interface MockServer {
  url: string;
  requests: Recorded[];
  calls: ToolCall[];
  /** raw routes tried before everything else */
  routes: Route[];
  /** per-test tool overrides */
  tools: Record<string, ToolHandler>;
  /** extra tools listed (and callable) besides the registry's */
  extraTools: { name: string; title: string; description: string; handler: ToolHandler }[];
  state: MockState;
  reset(): void;
  close(): Promise<void>;
}

const MAYA = { email: "maya@exowatt.com", name: "Maya Ortiz", picture: null };
const iso = (minsAgo = 0) => new Date(Date.now() - minsAgo * 60_000).toISOString();
const FPS = 30;
const tc = (f: number) => {
  const s = Math.floor(f / FPS);
  const fr = f % FPS;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}${fr ? `;${String(fr).padStart(2, "0")}` : ""}`;
};
/** the mock's reading of the time grammar (enough for tests): frames, Ns, Nf, M:SS */
function frames(t: unknown): number {
  if (typeof t === "number") return t;
  const s = String(t).trim();
  let m = /^(-?\d+(?:\.\d+)?)s$/.exec(s);
  if (m) return Math.round(Number(m[1]) * FPS);
  m = /^(-?\d+)f$/.exec(s);
  if (m) return Number(m[1]);
  m = /^(\d+):(\d{2})(?:;(\d{2}))?$/.exec(s);
  if (m) return (Number(m[1]) * 60 + Number(m[2])) * FPS + Number(m[3] ?? 0);
  return 0;
}

function freshState(): MockState {
  return {
    cuts: [
      { id: CUT_ID, name: "Launch teaser", role: "owner" },
      { id: CUT2_ID, name: "Board update", role: "editor" },
    ],
    media: [{ id: MEDIA_ID, cut_id: CUT_ID, name: "intro.mp4", mime: "video/mp4", size: 1_234_567, status: "ready", pollsLeft: 0 }],
    render: null,
    run: null,
    uploads: new Map(),
    received: new Map(),
    busyPuts: 0,
    registryVersion: REGISTRY_VERSION,
    sse: false,
  };
}

// ---------------------------------------------------------------- fakes from JSON Schema

type JS = { type?: string | string[]; enum?: unknown[]; const?: unknown; anyOf?: JS[]; oneOf?: JS[]; items?: JS; properties?: Record<string, JS>; required?: string[]; minimum?: number; minItems?: number };

/** a minimal value that fits a JSON Schema (keys named like ids/times get plausible strings) */
export function synth(s: JS, key = ""): unknown {
  const alts = s.anyOf ?? s.oneOf;
  if (alts) {
    const nonNull = alts.find((a) => a.type !== "null");
    return nonNull ? synth(nonNull, key) : null;
  }
  if (Array.isArray(s.enum)) return s.enum[0];
  if ("const" in s) return s.const;
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type;
  switch (t) {
    case "string":
      if (/(_at|^at)$/.test(key)) return iso();
      if (key === "id" || key.endsWith("_id")) return randomUUID();
      if (key === "url" || key.endsWith("_url")) return "http://127.0.0.1/x";
      if (key === "email") return MAYA.email;
      return key ? `${key}` : "x";
    case "integer":
    case "number":
      return s.minimum !== undefined ? Math.max(0, s.minimum) : 0;
    case "boolean":
      return false;
    case "array":
      return s.minItems && s.items ? Array.from({ length: s.minItems }, () => synth(s.items!, key)) : [];
    case "object": {
      const out: Obj = {};
      for (const r of s.required ?? []) out[r] = synth(s.properties?.[r] ?? {}, r);
      return out;
    }
    default:
      return null;
  }
}

function synthOutput(cap: CapabilityDef): Obj {
  return synth(z.toJSONSchema(cap.output, { io: "output", unrepresentable: "any" }) as JS) as Obj;
}

// ---------------------------------------------------------------- shapes

function cutSummary(c: MockState["cuts"][number], base: string) {
  return { id: c.id, name: c.name, description: "", role: c.role, owner: MAYA, general_access: "edit", updated_at: iso(180), duration_frames: 90, fps: FPS, url: `${base}/c/${c.id}`, live: 0 };
}
function cutOut(c: MockState["cuts"][number], base: string) {
  return { ...cutSummary(c, base), created_at: iso(600), can_edit: c.role !== "viewer", width: 1920, height: 1080, member_count: 2 };
}
function mediaOut(m: MediaRow) {
  return {
    id: m.id,
    cut_id: m.cut_id,
    name: m.name,
    kind: m.mime.startsWith("video/") ? "video" : m.mime.startsWith("audio/") ? "audio" : "image",
    mime: m.mime,
    size: m.size,
    status: m.status,
    error: m.status === "failed" ? "could not decode" : null,
    proxy_status: m.status === "ready" ? "ready" : "pending",
    duration_frames: 300,
    duration_seconds: 10,
    cut_frames: 300,
    fps: 30,
    width: 1920,
    height: 1080,
    has_audio: true,
    audio_levels: m.mime.startsWith("image/") ? null : { lufs: -23.1, peak_db: -3.2, mean_db: -26.4 },
    used_by: [],
    created_by: MAYA.email,
    created_at: iso(5),
  };
}
function renderOut(r: NonNullable<MockState["render"]>, base: string) {
  const done = ["ready", "failed", "cancelled"].includes(r.status);
  return {
    id: RENDER_ID,
    cut_id: CUT_ID,
    preset: r.preset,
    status: r.status,
    done,
    progress: r.status === "rendering" ? { step: 1, steps: 2, label: "Rendering", done: 40, total: 90, unit: "frames", percent: 44 } : null,
    chapter: r.chapter,
    start: r.start === undefined ? null : frames(r.start),
    end: r.end === undefined ? null : frames(r.end),
    error: r.status === "failed" ? "ffmpeg exited 1" : null,
    size: r.status === "ready" ? MP4.length : null,
    duration_frames: 90,
    audio_levels: r.status === "ready" ? { lufs: -16.2, peak_db: -1.1, mean_db: -19.5 } : null,
    reused_frames: r.status === "ready" ? 60 : null,
    watch_url: `${base}/w/${RENDER_ID}`,
    by: MAYA,
    created_at: iso(1),
    finished_at: done ? iso() : null,
  };
}
function runOut(r: NonNullable<MockState["run"]>) {
  const done = ["done", "failed", "cancelled"].includes(r.status);
  return {
    id: RUN_ID,
    cut_id: CUT_ID,
    by: MAYA,
    prompt: r.prompt,
    model: r.model,
    status: r.status,
    done,
    summary: r.status === "done" ? "Tightened it" : null,
    error: null,
    edits: r.status === "done" ? 2 : 0,
    can_edit: true,
    can_revert: r.status === "done",
    via: "cli",
    steps: 3,
    queue_position: r.status === "queued" ? 1 : null,
    reverted_at: null,
    created_at: iso(1),
    finished_at: done ? iso() : null,
  };
}
function transfer(url: string, method: "PUT" | "GET", headers: Record<string, string>, max: number | null) {
  return { url, method, headers, expires_at: new Date(Date.now() + 3600_000).toISOString(), max_bytes: max, curl: method === "PUT" ? `curl -fT FILE -H "content-type: ${headers["content-type"]}" "${url}"` : `curl -fo FILE "${url}"` };
}

const fail = (code: string, message: string, extra: Partial<Fail["error"]> = {}): Fail => ({ error: { code, message, ...extra } });

// ---------------------------------------------------------------- refs

function resolveCut(mock: MockServer, ref: unknown): MockState["cuts"][number] | Fail {
  const r = String(ref ?? "").trim();
  const cuts = mock.state.cuts;
  const fromUrl = /\/c\/([0-9a-f-]{36})/i.exec(r)?.[1];
  const exact = cuts.find((c) => c.id === (fromUrl ?? r).toLowerCase());
  if (exact) return exact;
  if (/^[0-9a-f-]{8,}$/i.test(r)) {
    const hits = cuts.filter((c) => c.id.startsWith(r.toLowerCase()));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return fail("ambiguous_ref", `“${r}” matches ${hits.length} cuts.`, { hint: "Use one of details.candidates (ids).", details: { kind: "cut", candidates: hits.map((h) => ({ id: h.id, name: h.name })) } });
  }
  const byName = cuts.filter((c) => c.name.toLowerCase() === r.toLowerCase());
  if (byName.length === 1) return byName[0];
  const near = cuts.filter((c) => c.name.toLowerCase().includes(r.toLowerCase().slice(0, 4))).map((c) => c.name);
  return fail("not_found", `No cut “${r}” that you can open.`, { hint: "cut_list lists yours.", details: { kind: "cut", ref: r, nearest: near } });
}

function resolveMedia(mock: MockServer, ref: unknown, cut: unknown): MediaRow | Fail {
  const r = String(ref ?? "").trim();
  const m = mock.state.media.find((x) => x.id === r || (r.length >= 8 && x.id.startsWith(r)));
  if (m) return m;
  if (cut === undefined) return fail("invalid_input", `“${r}” is not a media id; name media by name together with cut.`, { details: { errors: [{ path: "cut", message: "needed when media is a name" }] } });
  const c = resolveCut(mock, cut);
  if ("error" in c) return c;
  const byName = mock.state.media.find((x) => x.cut_id === c.id && (x.name.toLowerCase() === r.toLowerCase() || x.name.replace(/\.[^.]+$/, "").toLowerCase() === r.toLowerCase()));
  return byName ?? fail("not_found", `No media “${r}” in “${c.name}”.`, { hint: "media_list lists the bin." });
}

// ---------------------------------------------------------------- handlers

const H: Record<string, ToolHandler> = {
  whoami: (_a, { caller, mock, base }) => {
    const o = synthOutput(capabilityByName("whoami")!);
    return { structured: { ...o, email: caller, name: caller === MAYA.email ? MAYA.name : caller.split("@")[0], picture: null, auth: caller === MAYA.email ? "key" : "dev", server: { url: base, version: "0.2.0", storage: "fs", dev: true, registry_version: mock.state.registryVersion }, guide_url: `${base}/docs/agents` }, text: `You are ${caller}.` };
  },
  cut_list: (a, { mock, base }) => {
    let cuts = mock.state.cuts;
    if (a.scope === "mine") cuts = cuts.filter((c) => c.role === "owner");
    if (typeof a.query === "string") cuts = cuts.filter((c) => c.name.toLowerCase().includes(String(a.query).toLowerCase()));
    return { structured: { cuts: cuts.map((c) => cutSummary(c, base)), next_cursor: null }, text: `${cuts.length} cuts.` };
  },
  cut_get: (a, { mock, base }) => {
    const c = resolveCut(mock, a.cut);
    if ("error" in c) return c;
    const o = synthOutput(capabilityByName("cut_get")!);
    return { structured: { ...o, cut: cutOut(c, base), fps: FPS, width: 1920, height: 1080, duration_frames: 90, duration_tc: "0:03", version: 7 }, text: `“${c.name}” · 0:03 at 30 fps\n\nV1: Intro (c_1) 0:00-0:03` };
  },
  cut_create: (a, { mock, base }) => {
    const c = { id: NEW_CUT_ID, name: String(a.name), role: "owner" as const };
    mock.state.cuts.push(c);
    return { structured: { cut: { ...cutOut(c, base), description: String(a.description ?? "") } }, text: `Created “${c.name}”.` };
  },
  cut_edit: (a, { mock }) => {
    const c = resolveCut(mock, a.cut);
    if ("error" in c) return c;
    const ops = a.ops as Obj[];
    const dry = a.dry_run === true;
    const results = ops.map((op, index) => ({ index, op: String(op.op), summary: `${String(op.op)} ok`, clips: ["c_new"], frame: null, changed: true }));
    return {
      structured: { written: !dry, dry_run: dry, batch_id: dry ? null : "b_0001", summary: `${ops.length} op${ops.length === 1 ? "" : "s"}`, results, changes: [{ kind: "clip", id: "c_new", name: "Intro", action: "created", before: null, after: { start: 0, end: 90, track: "V1" }, text: "created “Intro” (c_new) on V1 0:00–0:03" }], clips: ["c_new"], duration_frames: 90, duration_tc: "0:03", log_id: dry ? null : "l_1", audit_id: "a_1" },
      text: `${dry ? "Dry run (nothing written): " : "Applied "}${ops.map((o) => String(o.op)).join(", ")}.`,
    };
  },
  cut_doc_get: (a, { mock }) => {
    const c = resolveCut(mock, a.cut);
    if ("error" in c) return c;
    return { structured: { doc: { format: "orb-cut/1", fps: FPS, width: 1920, height: 1080, tracks: [] }, version: 7, updated_at: iso() }, text: "Version 7." };
  },
  cut_doc_put: (a) => ({ structured: { written: a.dry_run !== true, dry_run: a.dry_run === true, version: 8, repaired: false, change: "replaced the timeline", changes: [{ kind: "sequence", id: "sequence", name: "sequence", action: "changed", fields: [{ field: "background", from: "#000000", to: "#101418" }], text: "changed the sequence background #000000 -> #101418" }], ignored_fields: [], batch_id: a.dry_run === true ? null : "b_0002" }, text: "Replaced the timeline (version 8)." }),
  cut_frame: (a, { mock }) => {
    const c = resolveCut(mock, a.cut);
    if ("error" in c) return c;
    const f = frames(a.at);
    return { structured: { frame: f, tc: tc(f), width: Number(a.width ?? 960), height: 540, mime: "image/jpeg", bytes: JPEG.length }, text: `Frame ${f} (${tc(f)}).`, images: [{ data: JPEG, mime: "image/jpeg" }] };
  },
  cut_storyboard: (a) => {
    const n = Number(a.count ?? (Array.isArray(a.at) ? a.at.length : 12));
    const mime = a.format === "png" ? "image/png" : "image/jpeg";
    return { structured: { width: 1200, height: 800, columns: 4, rows: Math.ceil(n / 4), mime, bytes: JPEG.length, cells: [] }, text: `${n} frames.`, images: [{ data: JPEG, mime }] };
  },
  media_list: (a, { mock }) => {
    const c = resolveCut(mock, a.cut);
    if ("error" in c) return c;
    let rows = mock.state.media.filter((m) => m.cut_id === c.id);
    if (typeof a.query === "string") rows = rows.filter((m) => m.name.toLowerCase().includes(String(a.query).toLowerCase()));
    return { structured: { media: rows.map(mediaOut), next_cursor: null }, text: `${rows.length} media.` };
  },
  media_get: (a, { mock }) => {
    const m = resolveMedia(mock, a.media, a.cut);
    if ("error" in m) return m;
    if (m.status === "processing" && (Number(a.wait_seconds ?? 0) > 0 || --m.pollsLeft <= 0)) m.status = "ready";
    const done = m.status === "ready" || m.status === "failed";
    return { structured: { media: mediaOut(m), done }, text: `${m.name}: ${m.status}.`, ...(a.poster === true ? { images: [{ data: JPEG, mime: "image/jpeg" }] } : {}) };
  },
  media_upload: (a, { mock, base }) => {
    const c = resolveCut(mock, a.cut);
    if ("error" in c) return c;
    const id = randomUUID();
    const mime = String(a.mime ?? "application/octet-stream");
    mock.state.media.push({ id, cut_id: c.id, name: String(a.name), mime, size: Number(a.size), status: "uploading", pollsLeft: 2 });
    const token = createHash("sha256").update(id).digest("hex").slice(0, 24);
    mock.state.uploads.set(token, { media: id, size: Number(a.size), mime });
    const m = mock.state.media.at(-1)!;
    const upload = transfer(`${base}/transfer/upload/${token}`, "PUT", { "content-type": mime }, Number(a.size));
    return { structured: { media: mediaOut(m), upload, reused: false, uploads: [{ media: mediaOut(m), upload, reused: false }] }, text: `Upload ${m.name}: PUT the bytes.` };
  },
  media_import: (a, { mock }) => {
    const c = resolveCut(mock, a.cut);
    if ("error" in c) return c;
    const id = randomUUID();
    const name = String(a.name ?? (typeof a.url === "string" ? a.url.split("/").pop() : "import.bin"));
    const row: MediaRow = { id, cut_id: c.id, name, mime: "video/mp4", size: 1000, status: Number(a.wait_seconds ?? 0) > 0 ? "processing" : "uploading", pollsLeft: 2 };
    mock.state.media.push(row);
    return { structured: { media: mediaOut(row), deduped: false, done: false }, text: `Importing ${name}.` };
  },
  media_download: (a, { mock, base }) => {
    const m = resolveMedia(mock, a.media, a.cut);
    if ("error" in m) return m;
    return { structured: { download: transfer(`${base}/transfer/download/m-${m.id}/${m.name}`, "GET", {}, null), name: m.name, size: (m.bytes ?? MP4).length, mime: m.mime }, text: `Download ${m.name}.` };
  },
  media_frame: (a, { mock }) => {
    const m = resolveMedia(mock, a.media, a.cut);
    if ("error" in m) return m;
    const ats = a.at as unknown[];
    const list = ats.map((t) => ({ frame: frames(t), tc: tc(frames(t)), width: 640, height: 360, mime: "image/jpeg", bytes: JPEG.length }));
    return { structured: { frames: list }, text: `${list.length} frames of ${m.name}.`, images: list.map(() => ({ data: JPEG, mime: "image/jpeg" })) };
  },
  render_create: (a, { mock, base }) => {
    const c = resolveCut(mock, a.cut);
    if ("error" in c) return c;
    if (a.chapter !== undefined && !["opening", "ch_1", "Opening"].includes(String(a.chapter))) return fail("not_found", `No chapter “${String(a.chapter)}” in “${c.name}”.`, { hint: "cut_get lists the chapters." });
    mock.state.render = { status: "queued", polls: 0, preset: String(a.preset ?? "preview"), chapter: a.chapter === undefined ? null : "ch_1", start: a.start, end: a.end };
    return { structured: { render: renderOut(mock.state.render, base) }, text: `Queued a ${mock.state.render.preset} export of “${c.name}” (render ${RENDER_ID}).` };
  },
  render_get: (_a, { mock, base }) => {
    const r = mock.state.render;
    if (!r) return fail("not_found", "No render.");
    r.polls++;
    if (r.status === "queued" || r.status === "rendering") r.status = r.polls < 2 ? "rendering" : "ready";
    return { structured: { render: renderOut(r, base) }, text: `Render ${r.status}.` };
  },
  render_cancel: (_a, { mock, base }) => {
    const r = mock.state.render ?? { status: "queued", polls: 0, preset: "preview", chapter: null, start: undefined, end: undefined };
    r.status = "cancelled";
    mock.state.render = r;
    return { structured: { render: renderOut(r, base) }, text: "Cancelled the render." };
  },
  render_download: (_a, { mock, base }) => {
    const r = mock.state.render;
    if (!r || r.status !== "ready") return fail("media_not_ready", "The render is not ready.");
    return { structured: { download: transfer(`${base}/transfer/download/r-${RENDER_ID}/launch-teaser.mp4`, "GET", {}, null), name: "launch-teaser.mp4", size: MP4.length, watch_url: `${base}/w/${RENDER_ID}` }, text: "Download the export." };
  },
  render_list: (_a, { mock, base }) => ({ structured: { renders: mock.state.render ? [renderOut(mock.state.render, base)] : [], next_cursor: null }, text: "Renders." }),
  agent_ask: (a, { mock }) => {
    mock.state.run = { status: "queued", polls: 0, model: String(a.model ?? "sonnet"), prompt: String(a.prompt) };
    return { structured: { run: runOut(mock.state.run), reply: null }, text: `Asked the agent: run ${RUN_ID} is queued (1 ahead).` };
  },
  agent_run_get: (_a, { mock }) => {
    const r = mock.state.run;
    if (!r) return fail("not_found", "No run.");
    r.polls++;
    if (!["done", "failed", "cancelled"].includes(r.status)) r.status = r.polls < 2 ? "running" : "done";
    return { structured: { run: runOut(r), reply: r.status === "done" ? "I tightened the intro." : null }, text: `Run ${r.status}.` };
  },
  agent_run_cancel: (_a, { mock }) => {
    const r = mock.state.run ?? { status: "running", polls: 0, model: "sonnet", prompt: "x" };
    r.status = "cancelled";
    mock.state.run = r;
    return { structured: { run: runOut(r) }, text: "Stopped the run." };
  },
};

// ---------------------------------------------------------------- server

function caller(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (auth === `Bearer ${GOOD_KEY}`) return MAYA.email;
  const dev = req.headers["x-dev-user"];
  if (typeof dev === "string" && /@/.test(dev) && !auth) return dev.toLowerCase();
  return null;
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function zodErrors(err: z.ZodError): Obj[] {
  return err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

async function callTool(mock: MockServer, name: string, args: Obj, who: string, base: string): Promise<Obj> {
  const extra = mock.extraTools.find((t) => t.name === name);
  const cap = capabilityByName(name);
  const toResult = (a: Answer | Fail): Obj => {
    if ("error" in a) {
      const status = a.error.status ?? 400;
      return { content: [{ type: "text", text: `${a.error.message}${a.error.hint ? `\nHint: ${a.error.hint}` : ""}` }], isError: true, structuredContent: { error: { status, ...a.error } } };
    }
    return { content: [{ type: "text", text: a.text ?? "ok" }, ...(a.images ?? []).map((i) => ({ type: "image", data: i.data.toString("base64"), mimeType: i.mime }))], structuredContent: a.structured };
  };
  if (extra) return toResult(await extra.handler(args, { caller: who, mock, base }));
  if (!cap) return toResult(fail("not_found", `No tool ${name}.`, { status: 404, hint: "tools/list lists them." }));
  const parsed = cap.input.safeParse(args);
  if (!parsed.success) return toResult(fail("invalid_input", `Invalid arguments for ${cap.name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`, { hint: "details.errors names each field.", details: { errors: zodErrors(parsed.error) } }));
  const handler = mock.tools[cap.name] ?? H[cap.name];
  const answer: Answer | Fail = handler ? await handler(args, { caller: who, mock, base }) : { structured: synthOutput(cap), text: `${cap.title}: done.` };
  if (!("error" in answer)) {
    const ok = cap.output.safeParse(answer.structured);
    if (!ok.success) throw new Error(`mock output for ${cap.name} does not fit its schema: ${ok.error.message}`);
  }
  return toResult(answer);
}

export async function startMock(): Promise<MockServer> {
  const mock: MockServer = {
    url: "",
    requests: [],
    calls: [],
    routes: [],
    tools: {},
    extraTools: [],
    state: freshState(),
    reset() {
      mock.requests.length = 0;
      mock.calls.length = 0;
      mock.routes.length = 0;
      mock.tools = {};
      mock.extraTools.length = 0;
      mock.state = freshState();
    },
    close: async () => {},
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        const url = new URL(req.url ?? "/", mock.url);
        mock.requests.push({ method: req.method ?? "", path: url.pathname + url.search, headers: req.headers, body });
        for (const r of mock.routes) if (r(req, body, res, url)) return;
        try {
          await route(mock, req, body, res, url);
        } catch (err) {
          json(res, 500, { detail: (err as Error).message });
        }
      })();
    });
  });
  // /collab upgrades are refused (the CLI falls back to polling)
  server.on("upgrade", (_req, socket: Socket) => {
    socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  mock.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mock.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return mock;
}

async function route(mock: MockServer, req: IncomingMessage, body: Buffer, res: ServerResponse, url: URL): Promise<void> {
  const base = mock.url;
  // signed transfers: no session auth, the token is the authority
  if (url.pathname.startsWith("/transfer/upload/") && req.method === "PUT") {
    const token = url.pathname.split("/")[3];
    const up = mock.state.uploads.get(token);
    if (!up) return json(res, 403, { error: { code: "bad_signature", message: "Bad upload URL.", status: 403 } });
    if (req.headers.authorization) return json(res, 400, { error: { code: "invalid_input", message: "Signed URLs take no Authorization header.", status: 400 } });
    if (mock.state.busyPuts > 0) {
      mock.state.busyPuts--;
      return json(res, 429, { error: { code: "busy", message: "Too many uploads at once.", status: 429, retry_after: 0 } }, { "retry-after": "0" });
    }
    if (Number(req.headers["content-length"]) !== up.size || body.length !== up.size) return json(res, 400, { error: { code: "invalid_input", message: `content-length must be ${up.size}.`, status: 400 } });
    if (req.headers["content-type"] !== up.mime) return json(res, 415, { error: { code: "unsupported_media_type", message: "content-type mismatch.", status: 415 } });
    mock.state.uploads.delete(token);
    mock.state.received.set(up.media, body);
    const m = mock.state.media.find((x) => x.id === up.media)!;
    m.status = "processing";
    m.bytes = body;
    return json(res, 200, { media: { ...mediaOut(m) } });
  }
  if (url.pathname.startsWith("/transfer/download/") && req.method === "GET") {
    const token = url.pathname.split("/")[3];
    if (req.headers.authorization) return json(res, 400, { error: { code: "invalid_input", message: "Signed URLs take no Authorization header.", status: 400 } });
    const data = token.startsWith("m-") ? (mock.state.media.find((m) => `m-${m.id}` === token)?.bytes ?? MP4) : MP4;
    res.writeHead(200, { "content-type": token.startsWith("r-") ? "video/mp4" : "application/octet-stream", "content-length": String(data.length) });
    return void res.end(data);
  }
  const who = caller(req);
  if (url.pathname === "/api/me") {
    if (!who) return json(res, 401, { detail: "Not signed in.", code: "unauthenticated" });
    return json(res, 200, { ...MAYA, email: who, auth: who === MAYA.email ? "key" : "dev", dev: true });
  }
  if (url.pathname === "/mcp") {
    if (req.method !== "POST") return json(res, 405, { detail: "POST only" });
    if (!who) return json(res, 401, { detail: "Not signed in.", code: "unauthenticated" });
    let rpc: { id?: unknown; method?: string; params?: Obj };
    try {
      rpc = JSON.parse(body.toString("utf8"));
    } catch {
      return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    let result: unknown;
    if (rpc.method === "tools/list") {
      const tools = (CAPABILITIES as readonly CapabilityDef[]).map((c) => ({ name: c.name, title: c.title, description: c.description, inputSchema: z.toJSONSchema(c.input, { io: "input", unrepresentable: "any" }), annotations: { title: c.title, readOnlyHint: c.annotations.readOnly } }));
      for (const t of mock.extraTools) tools.push({ name: t.name, title: t.title, description: t.description, inputSchema: { type: "object" } as never, annotations: { title: t.title, readOnlyHint: true } });
      result = { tools };
    } else if (rpc.method === "tools/call") {
      const name = String(rpc.params?.name ?? "");
      const args = (rpc.params?.arguments ?? {}) as Obj;
      mock.calls.push({ name, args, headers: req.headers, caller: who });
      try {
        result = await callTool(mock, name, args, who, base);
      } catch (err) {
        return json(res, 200, { jsonrpc: "2.0", id: rpc.id, error: { code: -32603, message: (err as Error).message } });
      }
    } else {
      return json(res, 200, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: `Method not found: ${String(rpc.method)}` } });
    }
    const answer = { jsonrpc: "2.0", id: rpc.id, result };
    if (mock.state.sse) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      return void res.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
    }
    return json(res, 200, answer);
  }
  json(res, 404, { detail: `No route ${req.method} ${url.pathname}` });
}
