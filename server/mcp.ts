/**
 * `/mcp`: Model Context Protocol (Streamable HTTP, @modelcontextprotocol/sdk) so phi, Claude Code
 * or Claude Desktop read and edit cuts as the signed-in person: SSO Bearer (Google ID token) or a
 * personal `ocl_` key, resolved by the app's own `authMiddleware` (`c.var.caller`). Every tool
 * checks the caller's role on the cut it touches (viewer to read, editor to edit or render).
 *
 * Stateless: one McpServer + transport per POST (JSON responses, no session id); GET/DELETE
 * answer 405. Served at exactly `/mcp` (no redirect) before the SPA fallback. When the platform
 * stamps EXOWATT_APP_HOSTNAMES, requests for any other Host are refused (DNS-rebinding guard).
 *
 * Tools (read-only unless marked):
 *   cut_list            cuts the caller can open (paged: limit + next_cursor)
 *   cut_get             one cut's timeline as text + ids (the agent's get_timeline view)
 *   cut_media           the cut's media bin
 *   cut_frame           a composited timeline frame as a JPEG image
 *   cut_edit            WRITE: an atomic batch of edit ops (server/agent/ops.ts) as the caller;
 *                       dry_run previews; idempotency_key makes retries safe
 *   cut_render          WRITE: queue an MP4 export
 *   cut_render_status   a render's state
 *   cut_ask_agent       WRITE: ask the cut's in-app agent (it may edit); optionally wait for it
 * Writes are audited (caller, tool, cut, outcome, audit id; never the raw arguments).
 */
import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { normalizeDoc, sequenceDuration } from "../shared/model/doc";
import { clipEnd } from "../shared/model/types";
import { agentModelFrom, AGENT_LIMITS, DEFAULT_AGENT_MODEL } from "../shared/protocol/agent";
import { readChat } from "../shared/ydoc";
import type { CutSummary } from "../shared/protocol/cuts";
import { atLeast, cutAccess } from "./access";
import { commitOps, mediaContext } from "./agent/edit";
import { atLabel, capitalize, toFrames, TIME_HELP } from "./agent/format";
import { EditOpsSchema, formatErrors } from "./agent/ops";
import { cutName, startRun, waitForRun } from "./agent/runner";
import { mediaText, timelineText } from "./agent/timeline";
import { requireCaller, type AppEnv, type Caller } from "./auth";
import { presenceOf, readCutDoc, readCutYDoc, type ServerOrigin } from "./collab";
import { config } from "./config";
import { isUuid } from "./http";
import { services } from "./services";

export const MCP_PATH = "/mcp";
const VERSION = config.version;

// ---------------------------------------------------------------- results

class ToolFail extends Error {}

const text = (t: string, structured?: Record<string, unknown>): CallToolResult => ({ content: [{ type: "text", text: t }], ...(structured ? { structuredContent: structured } : {}) });
const fail = (t: string): CallToolResult => ({ content: [{ type: "text", text: t }], isError: true });

function audit(caller: Caller, tool: string, cutId: string | null, outcome: string, auditId: string): void {
  console.info(JSON.stringify({ audit: "mcp", tool, caller: caller.email, auth: caller.auth, cut: cutId, outcome, audit_id: auditId, at: new Date().toISOString() }));
}

async function needRole(caller: Caller, cutId: string, min: "viewer" | "editor"): Promise<{ name: string; role: string }> {
  if (!isUuid(cutId)) throw new ToolFail(`No cut ${cutId} (cut ids are UUIDs; cut_list lists them).`);
  const a = await cutAccess(cutId.toLowerCase(), caller.email);
  if (!a) throw new ToolFail(`No cut ${cutId} that you can open (cut_list lists yours).`);
  if (!atLeast(a.role, min)) throw new ToolFail(`You are a ${a.role} of “${a.cut.name}”; only editors can do that.`);
  return { name: a.cut.name, role: a.role };
}

/** wrap a handler: ToolFail and service errors become `isError` results with a next step */
function guard<A>(fn: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (err) {
      if (err instanceof ToolFail) return fail(err.message);
      const status = (err as { status?: number }).status;
      if (status === 503) return fail("That isn't available right now (the media/render service is down). Try again later.");
      console.error("[mcp] tool failed:", err);
      return fail(`Something went wrong on the server (${(err as Error).message}). Try again; if it keeps failing, report it.`);
    }
  };
}

// ---------------------------------------------------------------- idempotency

const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000;
const done = new Map<string, { at: number; result: CallToolResult }>();

const IDEMPOTENCY_MAX = 2000;

function remembered(key: string): CallToolResult | null {
  const now = Date.now();
  for (const [k, v] of done) if (now - v.at > IDEMPOTENCY_TTL_MS || done.size > IDEMPOTENCY_MAX) done.delete(k);
  return done.get(key)?.result ?? null;
}

// ---------------------------------------------------------------- the server

const CutId = z.string().describe("the cut's id (UUID) from cut_list");
const Time = z.union([z.number().int(), z.string()]).describe(`a time: ${TIME_HELP}`);

function buildServer(caller: Caller, c: Context<AppEnv>, app: Hono<AppEnv>): McpServer {
  const server = new McpServer({ name: "orb-cut-lite", version: VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

  /** call the app's own REST API as the same caller (same auth headers) */
  const api = async <T>(path: string): Promise<T> => {
    const url = new URL(path, c.req.url);
    const as = new URL(c.req.url).searchParams.get("as");
    if (as) url.searchParams.set("as", as);
    const headers = new Headers();
    for (const h of ["authorization", "x-dev-user", "x-auth-request-email", "cookie"]) {
      const v = c.req.header(h);
      if (v) headers.set(h, v);
    }
    const r = await app.fetch(new Request(url, { headers }));
    const body = (await r.json().catch(() => null)) as T & { detail?: string };
    if (!r.ok) throw new ToolFail(body?.detail ?? `HTTP ${r.status}`);
    return body;
  };

  server.registerTool(
    "cut_list",
    {
      title: "List cuts",
      description: "List the Orb Cut Lite cuts (video edits) you can open, newest activity first, with your role on each. Read-only. Paged: pass next_cursor back as cursor until it is null.",
      inputSchema: {
        scope: z.enum(["all", "mine", "shared"]).optional().describe("all (default): everything you can open; mine: you own; shared: shared with you by name"),
        limit: z.number().int().min(1).max(100).optional().describe("page size, default 25, max 100"),
        cursor: z.string().max(20).optional().describe("next_cursor from the previous page"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ scope, limit, cursor }) => {
      const all = await api<CutSummary[]>(`/api/cuts?scope=${scope ?? "all"}`);
      const start = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
      const n = limit ?? 25;
      const page = all.slice(start, start + n);
      const next = start + n < all.length ? String(start + n) : null;
      const items = page.map((x) => ({ id: x.id, name: x.name, role: x.role, owner: x.owner.email, updated_at: x.updated_at, duration_frames: x.duration_frames ?? null, fps: x.fps ?? null }));
      const lines = items.map((x) => `${x.id}  “${x.name}”  (${x.role}; owner ${x.owner}; updated ${x.updated_at}${x.duration_frames != null && x.fps ? `; ${(x.duration_frames / x.fps).toFixed(1)} s` : ""})`);
      return text(`${lines.length ? lines.join("\n") : "No cuts."}${next ? `\n(more: cursor ${next})` : ""}`, { items, next_cursor: next, complete: next === null });
    }),
  );

  server.registerTool(
    "cut_get",
    {
      title: "Read a cut's timeline",
      description:
        "Read one cut's live timeline: tracks, clips (ids, media, [start, end) frames + timecode, source in/out, transitions, titles, properties), scenes, chapters, markers, duration, and who is in the cut now with their playheads. Read-only. Use the clip/track ids with cut_edit. Optional from/to limit the clips to a range.",
      inputSchema: { cut_id: CutId, from: Time.optional(), to: Time.optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ cut_id, from, to }) => {
      const cut = await needRole(caller, cut_id, "viewer");
      const id = cut_id.toLowerCase();
      const doc = normalizeDoc(await readCutDoc(id));
      const m = await mediaContext(id);
      const f = from !== undefined ? toFrames(from, doc.fps, "from") : undefined;
      const t = to !== undefined ? toFrames(to, doc.fps, "to") : undefined;
      const body = timelineText(doc, { name: cut.name, media: m.media, presence: presenceOf(id), from: f, to: t, maxClips: 500 });
      const clips = doc.clips.filter((c) => (f === undefined || clipEnd(c) > f) && (t === undefined || c.start < t));
      const structured = {
        cut: { id, name: cut.name, your_role: cut.role },
        fps: doc.fps,
        width: doc.width,
        height: doc.height,
        duration_frames: sequenceDuration(doc),
        tracks: doc.tracks.map((x) => ({ id: x.id, name: x.name, kind: x.kind, muted: x.muted, hidden: x.hidden, locked: x.locked })),
        clips: clips.slice(0, 500).map((c) => ({ id: c.id, track: c.track, start: c.start, end: clipEnd(c), media: c.media, in: c.in, out: c.out, name: c.name ?? null, title: (c.generator as { kind?: string; text?: string } | null)?.kind === "title" ? (c.generator as { text: string }).text : null })),
        clips_truncated: clips.length > 500,
        scenes: doc.scenes.map((s) => ({ id: s.id, name: s.name, start: s.start, end: s.end })),
        chapters: doc.chapters.map((x) => ({ id: x.id, name: x.name, scenes: x.scenes })),
        markers: doc.markers.map((k) => ({ id: k.id, name: k.name, frame: k.frame })),
      };
      return text(body, structured);
    }),
  );

  server.registerTool(
    "cut_media",
    {
      title: "List a cut's media",
      description: "List one cut's media bin: media id, name, kind, length (frames at the sequence fps), size, audio, processing status. Read-only. Complete list (up to 500 items).",
      inputSchema: { cut_id: CutId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ cut_id }) => {
      await needRole(caller, cut_id, "viewer");
      const id = cut_id.toLowerCase();
      const doc = normalizeDoc(await readCutDoc(id));
      const list = await services.listCutMedia(id);
      const items = list.slice(0, 500).map((x) => ({ id: x.id, name: x.name, kind: x.kind, status: x.status, duration_frames: x.duration_frames, fps: x.fps, width: x.width, height: x.height, has_audio: x.has_audio }));
      return text(mediaText(list.slice(0, 500), doc.fps), { items, complete: list.length <= 500 });
    }),
  );

  server.registerTool(
    "cut_frame",
    {
      title: "See a timeline frame",
      description: "Render one frame of a cut's timeline (the composited picture an export shows) as a JPEG image. Read-only.",
      inputSchema: { cut_id: CutId, frame: Time.describe(`the timeline frame: ${TIME_HELP}`), width: z.number().int().min(64).max(1280).optional().describe("image width in px, default 640") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ cut_id, frame, width }) => {
      await needRole(caller, cut_id, "viewer");
      const id = cut_id.toLowerCase();
      const doc = normalizeDoc(await readCutDoc(id));
      const f = toFrames(frame, doc.fps, "frame");
      const jpeg = await services.renderFrameJpeg(id, f, { width: width ?? 640 });
      return { content: [{ type: "text", text: `Frame ${f} (${atLabel(f, doc.fps)}) of the timeline:` }, { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" }] };
    }),
  );

  server.registerTool(
    "cut_edit",
    {
      title: "Edit a cut's timeline",
      description:
        "Edit a cut's live timeline as you (editor role required): a batch of operations applied in order and atomically (all or nothing), validated by the editor's own rules, and shown live to everyone in the cut as one change under your name (noted as via MCP). On failure nothing is written and the errors say what to fix. Read the timeline with cut_get first; refs take ids or exact names; times are frames or strings. dry_run: true previews the result without writing. Pass an idempotency_key to make retries safe. Every change can be undone by people in the editor.",
      inputSchema: {
        cut_id: CutId,
        ops: EditOpsSchema.describe(`the operations, in order (1-${AGENT_LIMITS.maxOpsPerEdit})`),
        dry_run: z.boolean().optional().describe("validate and describe the result without writing"),
        idempotency_key: z.string().min(8).max(100).optional().describe("a unique key per intended change; a retry with the same key returns the first result"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    guard(async ({ cut_id, ops, dry_run, idempotency_key }) => {
      const key = idempotency_key ? `${caller.email}|${cut_id.toLowerCase()}|${idempotency_key}` : null;
      const prior = key ? remembered(key) : null;
      if (prior) return prior;
      await needRole(caller, cut_id, "editor");
      const id = cut_id.toLowerCase();
      const auditId = randomUUID();
      const m = await mediaContext(id);
      const origin: ServerOrigin = { by: caller.email, name: caller.name, kind: "human" };
      const r = await commitOps(id, ops, origin, { media: m.media, mediaKnown: m.mediaKnown, playhead: null }, { dryRun: !!dry_run, summarySuffix: " (via MCP)" });
      if (!r.ok) {
        audit(caller, "cut_edit", id, dry_run ? "dry_run_invalid" : "invalid", auditId);
        return fail(`Nothing was written. Fix these and try again:\n${formatErrors(r.errors)}`);
      }
      const lines = r.results.map((x) => `- ${capitalize(x.summary)}${x.clips.length ? ` [${x.clips.join(", ")}]` : ""}`);
      const dur = sequenceDuration(r.after);
      const head = dry_run ? "Dry run (nothing written). This would:" : r.changed ? "Done; everyone in the cut sees it now:" : "Nothing changed:";
      const structured = {
        written: !dry_run && r.changed,
        dry_run: !!dry_run,
        summary: r.summary,
        results: r.results.map((x) => ({ op: x.op, summary: x.summary, clips: x.clips, frame: x.frame, changed: x.changed })),
        duration_frames: dur,
        audit_id: auditId,
        log_id: r.log?.id ?? null,
      };
      const out = text(`${head}\n${lines.join("\n")}\nDuration: ${dur} frames (${atLabel(dur, r.after.fps)}).`, structured);
      audit(caller, "cut_edit", id, dry_run ? "dry_run" : r.changed ? "written" : "no_change", auditId);
      if (key && !dry_run) done.set(key, { at: Date.now(), result: out });
      return out;
    }),
  );

  server.registerTool(
    "cut_render",
    {
      title: "Render a cut",
      description: "Queue an MP4 export of a cut (editor role required), the whole sequence or a range/chapter. Writes a new render; nothing in the cut changes. Returns the render id: poll cut_render_status.",
      inputSchema: {
        cut_id: CutId,
        preset: z.enum(["preview", "final"]).describe("preview (fast, small) or final (full quality)"),
        start: Time.optional().describe("range start (default the beginning)"),
        end: Time.optional().describe("range end, exclusive (default the end)"),
        chapter: z.string().optional().describe("render only this chapter id"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guard(async ({ cut_id, preset, start, end, chapter }) => {
      await needRole(caller, cut_id, "editor");
      const id = cut_id.toLowerCase();
      const doc = normalizeDoc(await readCutDoc(id));
      const auditId = randomUUID();
      const r = await services.startRender(id, caller.email, {
        preset,
        ...(chapter ? { chapter } : {}),
        ...(start !== undefined ? { start: toFrames(start, doc.fps, "start") } : {}),
        ...(end !== undefined ? { end: toFrames(end, doc.fps, "end") } : {}),
      });
      audit(caller, "cut_render", id, "queued", auditId);
      return text(`Render ${r.id} is ${r.status} (${preset}). Poll cut_render_status with render_id ${r.id}.`, { render_id: r.id, status: r.status, watch_url: r.watch_url, audit_id: auditId });
    }),
  );

  server.registerTool(
    "cut_render_status",
    {
      title: "Check a render",
      description: "A render's state: status (queued, rendering, uploading, ready, failed, cancelled), progress, and when ready the download path. Read-only.",
      inputSchema: { render_id: z.string().describe("the render id from cut_render") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ render_id }) => {
      if (!isUuid(render_id)) throw new ToolFail(`No render ${render_id}.`);
      const r = await services.getRender(render_id.toLowerCase());
      if (!r) throw new ToolFail(`No render ${render_id}.`);
      await needRole(caller, r.cut_id, "viewer").catch(() => {
        throw new ToolFail(`No render ${render_id}.`);
      });
      const p = r.progress ? ` (${r.progress.label}${r.progress.total ? ` ${Math.round((100 * r.progress.done) / r.progress.total)}%` : ""})` : "";
      return text(`Render ${r.id}: ${r.status}${p}${r.error ? `; ${r.error}` : ""}${r.download_url ? `; download ${r.download_url}` : ""}`, {
        render_id: r.id,
        cut_id: r.cut_id,
        status: r.status,
        progress: r.progress,
        error: r.error,
        content_url: r.content_url,
        download_url: r.download_url,
        watch_url: r.watch_url,
      });
    }),
  );

  server.registerTool(
    "cut_ask_agent",
    {
      title: "Ask the cut's agent",
      description:
        "Ask the in-app Orb Agent of a cut to do something (\"tighten the intro to 8 s and add a title\") or answer a question. The request and the agent's reply appear in the cut's shared chat and the agent edits the live timeline with your role (a viewer's request only gets answers). Starts a run and returns its id; set wait_seconds to wait for the result. People in the editor can revert the run's edits.",
      inputSchema: {
        cut_id: CutId,
        prompt: z.string().min(1).max(AGENT_LIMITS.maxPromptChars).describe("what you want, in plain words"),
        model: z.enum(["sonnet", "opus"]).optional().describe("sonnet (default, fast) or opus (stronger)"),
        wait_seconds: z.number().int().min(0).max(120).optional().describe("wait up to this long for the run to finish (default 0: return at once)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    guard(async ({ cut_id, prompt, model, wait_seconds }) => {
      const cut = await needRole(caller, cut_id, "viewer");
      const id = cut_id.toLowerCase();
      const auditId = randomUUID();
      let run = await startRun({ cutId: id, caller, role: cut.role as "viewer" | "editor" | "owner", prompt, model: agentModelFrom(model) ?? DEFAULT_AGENT_MODEL, via: "mcp" });
      audit(caller, "cut_ask_agent", id, "started", auditId);
      if (wait_seconds) run = (await waitForRun(run.id, wait_seconds * 1000)) ?? run;
      let reply: string | null = null;
      if (run.chat_id) {
        const y = await readCutYDoc(id);
        reply = readChat(y).find((m) => m.id === run.chat_id)?.text ?? null;
        y.destroy();
      }
      const lines = [`Agent run ${run.id} on “${await cutName(id)}”: ${run.status}${run.queue_position ? ` (${run.queue_position} ahead)` : ""}.`];
      if (run.summary) lines.push(`Summary: ${run.summary}`);
      if (run.error) lines.push(`Error: ${run.error}`);
      if (reply) lines.push("", reply);
      if (!["done", "failed", "cancelled"].includes(run.status)) lines.push("", "It is still working; the result appears in the cut's chat.");
      return text(lines.join("\n"), { run_id: run.id, status: run.status, summary: run.summary, error: run.error, edits: run.edits, reply, audit_id: auditId });
    }),
  );

  return server;
}

const INSTRUCTIONS = [
  "Orb Cut Lite is Exowatt's collaborative, frame-accurate video editor. A cut is a timeline (tracks of clips at an integer fps) that people and agents edit live together.",
  "Start with cut_list, then cut_get to read a timeline (ids and frames) and cut_media for the bin. Look at frames with cut_frame.",
  "Edit with cut_edit: small atomic batches, refs by id, times in frames or strings like \"2s\". Edits show up live for everyone under your name.",
  "To hand a task to the cut's own agent (which sees frames and edits for you), use cut_ask_agent.",
].join("\n");

// ---------------------------------------------------------------- mount

function hostAllowed(host: string | undefined): boolean {
  const list = (process.env.EXOWATT_APP_HOSTNAMES ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) return true;
  const h = (host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return list.includes(h) || h === "localhost" || h === "127.0.0.1" || h === "::1";
}

export function registerMcp(app: Hono<AppEnv>): void {
  const handler = async (c: Context<AppEnv>) => {
    const caller = requireCaller(c);
    if (!hostAllowed(c.req.header("host"))) return c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Invalid Host header" }, id: null }, 403);
    if (c.req.method !== "POST") {
      c.header("allow", "POST");
      return c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this MCP server is stateless; POST JSON-RPC to /mcp." }, id: null }, 405);
    }
    const server = buildServer(caller, c, app);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    }
  };
  app.all(MCP_PATH, handler);
  app.all(`${MCP_PATH}/`, handler);
}
