/**
 * The generated commands: one per CLI shape of every capability (shared/capabilities/cli.ts
 * `commandSpecs`). A command line becomes the capability's input (flags, positionals, presets,
 * the current cut), goes to the server as ONE MCP `tools/call`, and its result is printed (the
 * structured output with --json, the server's text or a table otherwise).
 *
 * A few capabilities do more on the client, all from the registry's CLI shape:
 * - `transfer: upload`: stream each FILE to the signed URL (media_upload);
 * - `transfer: download`: save the file behind the signed URL (renders, media originals/proxies);
 * - `transfer: image`: write the answered images to files (frames, storyboards, posters);
 * - `--wait` (and `export` by default): keep asking with `wait_seconds` until the job is done;
 * - `confirm`: ask on a terminal, else require --yes.
 */
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, relative } from "node:path";
import { commandSpecs, inputJsonSchema, type CommandSpec, type FlagSpec } from "../shared/capabilities/cli";
import { CAPABILITIES } from "../shared/capabilities/index";
import type { CapabilityDef } from "../shared/capabilities/types";
import { MAX_UPLOAD_BYTES } from "../shared/protocol/media";
import { parseArgv, type Parsed } from "./argv";
import type { Ctx } from "./context";
import { extForMime, imageTarget, mimeFor, safeName, slug } from "./files";
import { CliError, UsageError } from "./http";
import type { ToolResult } from "./mcp";
import { resultMessage, resultText } from "./mcp";
import { bytes, table } from "./output";
import { assignPositionals, looksLikeId, type PositionalSlot } from "./positionals";
import { loudness, mediaLine, present } from "./present";
import { checkTarget, downloadTo, putFile } from "./transfer";
import { settleCommaHolds } from "./commas";
import { flagValue, jsonValue, setField, type CommaHold } from "./values";

type Obj = Record<string, unknown>;

export interface Entry {
  spec: CommandSpec;
  cap: CapabilityDef;
}

let TABLE: Entry[] | null = null;

/** every generated command, in registry order */
export function commandTable(): Entry[] {
  TABLE ??= (CAPABILITIES as readonly CapabilityDef[]).flatMap((cap) => commandSpecs(cap).map((spec) => ({ spec, cap })));
  return TABLE;
}

/** the longest command path (or alias) that the leading words start with */
export function matchCommand(words: readonly string[]): { entry: Entry; used: number; viaAlias: boolean } | null {
  let best: { entry: Entry; used: number; viaAlias: boolean } | null = null;
  for (const entry of commandTable()) {
    for (const [i, path] of [entry.spec.path, ...entry.spec.aliases].entries()) {
      if (path.length > words.length || (best && path.length <= best.used)) continue;
      if (path.every((w, j) => words[j] === w)) best = { entry, used: path.length, viaAlias: i > 0 };
    }
  }
  return best;
}

const schemaCache = new Map<string, { props: Record<string, unknown>; required: string[] }>();
export function schemaOf(cap: CapabilityDef): { props: Record<string, unknown>; required: string[] } {
  let s = schemaCache.get(cap.name);
  if (!s) {
    const j = inputJsonSchema(cap) as { properties?: Record<string, unknown>; required?: string[] };
    s = { props: j.properties ?? {}, required: j.required ?? [] };
    schemaCache.set(cap.name, s);
  }
  return s;
}

export interface Prepared {
  entry: Entry;
  name: string;
  parsed: Parsed;
  input: Obj;
  local: Obj;
  /** name-like comma lists split for now (settled once the cut is known: cli/commas.ts) */
  holds?: CommaHold[];
}

export function commandName(spec: { path: string[] }): string {
  return `ocl ${spec.path.join(" ")}`;
}

/**
 * Build the input from the parsed command line (flags, positionals, presets). A list value (a
 * flag or a positional word) splits at commas by its field's rule (`--tracks A1,V1`, `ocl edit
 * delete c_ab12,c_cd34`). `holds`: name-like comma lists to settle once the cut is known
 * (cli/commas.ts: "Hello, world" stays one clip when the cut has a clip of that exact name).
 */
export async function buildInput(ctx: Ctx, flags: readonly FlagSpec[], positionals: readonly { field: string; label: string; optional?: boolean; variadic?: boolean; local?: boolean }[], parsed: Parsed, opts: { name: string; stdinField?: string | null; presets?: Obj; required?: readonly string[] }): Promise<{ input: Obj; local: Obj; holds: CommaHold[] }> {
  const input: Obj = {};
  const local: Obj = {};
  const holds: CommaHold[] = [];
  const given = new Set<string>();
  for (const f of flags) {
    const raws = parsed.values.get(f.name);
    if (!raws?.length) continue;
    const field = f.field;
    const v = await flagValue(f, raws, ctx.inputs, `--${f.name}`, field ? { onHold: (h) => holds.push({ ...h, field }) } : {});
    if (f.field === null) local[f.name] = v;
    else {
      setField(input, f.field, v);
      given.add(f.field.split(".")[0]);
    }
  }
  // local files are optional when the command can work without them (`ocl upload CUT --url-only`)
  const filesOptional = parsed.values.has("url-only");
  const slots: PositionalSlot[] = positionals
    .filter((p) => p.local || !given.has(p.field))
    .map((p) => ({
      ...p,
      // a positional for a field the input does not require may be left out (`ocl import --data @f`)
      ...((p.local && filesOptional) || (!p.local && opts.required && !opts.required.includes(p.field)) ? { optional: true } : {}),
      // a local positional (FILE…) is never the input field of the same name (media_upload files[])
      flag: p.local ? undefined : flags.find((f) => f.field === p.field),
      stdin: opts.stdinField === p.field,
    }));
  const a = assignPositionals(slots, parsed.positionals, ctx.inputs, opts.name);
  for (const [i, slot] of slots.entries()) {
    const words = a.words[i];
    if (!words.length) continue;
    if (slot.local) {
      local[slot.field] = slot.variadic ? words : words[0];
      continue;
    }
    const f = slot.flag;
    if (words.length === 1 && words[0] === "-" && slot.stdin) {
      input[slot.field] = f?.type === "json" ? await jsonValue("-", slot.label, ctx.inputs) : (await ctx.inputs.readStdin(slot.label)).replace(/\r?\n$/, "");
      continue;
    }
    if (!f) {
      input[slot.field] = slot.variadic ? words : words.join(" ");
      continue;
    }
    const raws = f.type === "list" ? words : [words.join(" ")];
    const field = slot.field;
    input[field] = await flagValue(slot.stdin && f.type !== "json" ? { ...f, fromFile: true } : f, raws, ctx.inputs, slot.label, { onHold: (h) => holds.push({ ...h, field }) });
  }
  Object.assign(input, opts.presets ?? {});
  return { input, local, holds };
}

export async function prepare(ctx: Ctx, entry: Entry, parsed: Parsed): Promise<Prepared> {
  const { spec } = entry;
  const name = commandName(spec);
  const { input, local, holds } = await buildInput(ctx, spec.flags, spec.positionals, parsed, { name, stdinField: spec.stdin, presets: spec.presets, required: schemaOf(entry.cap).required });
  return { entry, name, parsed, input, local, ...(holds.length ? { holds } : {}) };
}

/** parse argv for a generated command (globals included) */
export function parseFor(entry: Entry, argv: string[]): Parsed {
  return parseArgv(argv, entry.spec.flags, commandName(entry.spec));
}

// ---------------------------------------------------------------- running

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fill the current cut, check required fields, add an idempotency key */
export function complete(ctx: Ctx, p: Prepared): void {
  const { cap, spec } = p.entry;
  const { props, required } = schemaOf(cap);
  if ("cut" in props && p.input.cut === undefined) {
    const pos = spec.positionals.find((x) => x.field === "cut");
    if (required.includes("cut")) {
      if (!pos || pos.optional) p.input.cut = ctx.needCut(p.name);
    } else if (typeof p.input.media === "string" && !looksLikeId(p.input.media)) {
      const c = ctx.currentCut();
      if (c) p.input.cut = c.cut;
    }
  }
  const missing = required.filter((f) => p.input[f] === undefined);
  if (missing.length) {
    const what = missing.map((f) => {
      const pos = spec.positionals.find((x) => x.field === f);
      const flag = spec.flags.find((x) => x.field === f);
      return pos ? `${pos.label}${flag ? ` (or --${flag.name})` : ""}` : flag ? `--${flag.name} ${flag.arg}`.trim() : f;
    });
    throw new UsageError(`${p.name}: missing ${what.join(", ")}.`, `Usage: ${spec.usage}. \`${p.name} --help\` has examples.`, { missing });
  }
  if ("idempotency_key" in props && p.input.idempotency_key === undefined) p.input.idempotency_key = `ocl-${randomUUID()}`;
}

/** one tools/call; a transport failure is retried once when the call is safe to repeat */
export async function call(ctx: Ctx, cap: string, input: Obj, signal?: AbortSignal): Promise<ToolResult> {
  const def = (CAPABILITIES as readonly CapabilityDef[]).find((c) => c.name === cap);
  const safe = !!def && (def.annotations.readOnly || def.annotations.idempotent || typeof input.idempotency_key === "string");
  try {
    return await ctx.mcp.call(cap, input, signal);
  } catch (err) {
    if (safe && err instanceof CliError && err.details?.reason === "network" && !signal?.aborted) {
      await sleep(1000);
      return ctx.mcp.call(cap, input, signal);
    }
    throw err;
  }
}

function emit(ctx: Ctx, r: ToolResult, extra: Obj = {}): void {
  ctx.out.json({ ...(r.structuredContent ?? {}), ...extra });
}

/** the confirmation question for a destructive command */
function confirmQuestion(p: Prepared): string {
  const what = ["cut", "media", "render", "run", "key", "version", "emails"]
    .filter((k) => p.input[k] !== undefined)
    .map((k) => `${k} ${Array.isArray(p.input[k]) ? (p.input[k] as unknown[]).join(", ") : String(p.input[k])}`)
    .join(", ");
  return `${p.entry.cap.title}${what ? ` (${what})` : ""}?`;
}

/** run a generated command; returns the exit code */
export async function runCapability(ctx: Ctx, p: Prepared): Promise<number> {
  const { cap, spec } = p.entry;
  // local switches that are input presets
  const presetFlags = (["preview", "final", "master"] as const).filter((k) => p.local[k] === true);
  if (presetFlags.length > 1) throw new UsageError(`${p.name}: ${presetFlags.map((k) => `--${k}`).join(" and ")} contradict each other; pick one.`, "--preset preview, --preset final or --preset master says the same.");
  if (presetFlags.length) p.input.preset = presetFlags[0];
  if (p.local.opus === true) p.input.model = "opus";
  if (cap.name === "cut_doc_put") unwrapDoc(p.input);
  if (p.local.out === "-" && ctx.flags.json) throw new UsageError(`${p.name}: --json and -o - both write to stdout; pick one.`, "With --json, -o FILE saves it and the JSON says {file}.");
  if (cap.name === "media_upload") return runUpload(ctx, p);
  complete(ctx, p);
  if (p.holds?.length) await settleCommaHolds(ctx, p.input.cut, p.input, p.holds);
  if (spec.confirm && p.input.dry_run !== true) await ctx.confirm(confirmQuestion(p), p.name);
  ctx.noticeFromConfig();
  switch (cap.name) {
    case "render_create":
      return runExport(ctx, p);
    case "render_download":
    case "media_download":
      return runDownload(ctx, p);
    case "cut_frame":
    case "cut_storyboard":
    case "media_frame":
      return runImage(ctx, p, await call(ctx, cap.name, p.input));
    case "cut_doc_get":
      return runDocGet(ctx, p);
    case "cut_doc_put":
      return runDocPut(ctx, p);
    case "media_get":
    case "media_import":
    case "render_get":
    case "agent_run_get":
      if (p.local.wait === true) return runWait(ctx, p);
      break;
    case "agent_ask":
      if (p.local.wait === true) return runAskWait(ctx, p);
      break;
  }
  if (cap.name === "cut_undo" && (p.input.batch === undefined || String(p.input.batch).toLowerCase() === "last")) {
    // your newest edit (or redo), never an undo: `ocl undo; ocl undo` goes back two steps
    const { findMine, undoTarget } = await import("./commands/redo");
    const hit = await findMine(ctx, String(p.input.cut), undoTarget);
    if (hit) p.input.batch = String(hit.batch_id);
  }
  const r = await call(ctx, cap.name, p.input);
  if (cap.name === "whoami") return presentWhoami(ctx, r);
  if (cap.name === "media_get" && p.input.poster === true && r.content.some((c) => c.type === "image")) return runImage(ctx, p, r);
  if (cap.name === "cut_create") await afterCreate(ctx, p, r);
  if (ctx.flags.json) emit(ctx, r);
  else present(ctx, cap.name, r, { capability: cap.name }, { full: p.local.full === true, paged: p.input.cursor !== undefined });
  return 0;
}

/** `ocl doc put` takes a doc, or the `ocl doc get --json` answer around it */
function unwrapDoc(input: Obj): void {
  const d = input.doc as Obj | undefined;
  if (d && typeof d === "object" && !Array.isArray(d) && d.doc && typeof d.doc === "object" && !("tracks" in d)) {
    if (input.base_version === undefined && typeof d.version === "number") input.base_version = d.version;
    input.doc = d.doc;
  }
}

async function afterCreate(ctx: Ctx, p: Prepared, r: ToolResult): Promise<void> {
  const cut = (r.structuredContent?.cut ?? {}) as Obj;
  if (p.local.use === true && typeof cut.id === "string") {
    ctx.setCurrentCut(cut.id);
    ctx.out.info(ctx.out.ec.dim(`Using “${String(cut.name)}” for the next commands (ocl use --clear forgets it).`));
  }
  if (p.local.open === true && typeof cut.url === "string") await ctx.open(cut.url);
}

function presentWhoami(ctx: Ctx, r: ToolResult): number {
  const sc = (r.structuredContent ?? {}) as Obj;
  const server = (sc.server ?? {}) as Obj;
  ctx.serverRegistry(server.registry_version);
  if (ctx.flags.json) {
    emit(ctx, r);
    return 0;
  }
  const id = ctx.identity;
  const via = id.kind === "key" ? `key ${id.key.slice(0, 12)}…${id.source === "env" ? ` (${id.env ?? "env"})` : ""}` : id.kind === "dev" ? "dev identity (x-dev-user)" : s(sc.auth);
  ctx.out.line(`${s(sc.name)} <${s(sc.email)}>`);
  ctx.out.line(ctx.out.c.dim(`${ctx.url} · ${via}${server.version ? ` · server ${String(server.version)}` : ""}${server.dev ? " · dev server" : ""}`));
  const cur = ctx.currentCut();
  if (cur) ctx.out.line(ctx.out.c.dim(`current cut: ${cur.cut}${cur.source === "env" ? " (OCL_CUT)" : " (ocl use)"}`));
  return 0;
}

const s = (v: unknown): string => (v === null || v === undefined ? "-" : String(v));

// ---------------------------------------------------------------- images

function writeOut(ctx: Ctx, path: string, data: Buffer): void {
  writeFileSync(path, data);
  void ctx;
}

/** save a result's images (frames, storyboards, posters) to files, or stdout with `-o -` */
async function runImage(ctx: Ctx, p: Prepared, r: ToolResult): Promise<number> {
  const sc = (r.structuredContent ?? {}) as Obj;
  const images = r.content.filter((c) => c.type === "image" && typeof c.data === "string");
  const out = typeof p.local.out === "string" ? p.local.out : undefined;
  const force = p.local.force === true;
  if (!images.length) throw new CliError(`${p.name}: the server sent no image.`, { code: "internal" });
  if (out === "-") {
    if (images.length > 1) throw new UsageError(`${p.name}: ${images.length} images can't all go to stdout; give -o a file name (numbered) or a directory.`);
    ctx.io.stdout.write(Buffer.from(images[0].data!, "base64"));
    return 0;
  }
  const names = defaultImageNames(p, sc, images.map((i) => i.mimeType));
  const files: string[] = [];
  for (const [i, img] of images.entries()) {
    const path = imageTarget(out, (x) => ctx.inputs.path(x), names[i] ?? names[0], i, images.length);
    checkTarget(path, force);
    await mkdir(dirname(path), { recursive: true });
    writeOut(ctx, path, Buffer.from(img.data!, "base64"));
    files.push(path);
  }
  if (ctx.flags.json) {
    const extra: Obj = files.length === 1 ? { file: files[0] } : { files };
    if (Array.isArray(sc.frames)) extra.frames = (sc.frames as Obj[]).map((f, i) => ({ ...f, ...(files[i] ? { file: files[i] } : {}) }));
    emit(ctx, r, extra);
    return 0;
  }
  const msg = resultMessage(r);
  if (msg) ctx.out.info(ctx.out.ec.dim(msg));
  for (const f of files) ctx.out.line(f);
  return 0;
}

function defaultImageNames(p: Prepared, sc: Obj, mimes: (string | undefined)[]): string[] {
  const ext = (i: number) => extForMime(mimes[i] ?? (typeof sc.mime === "string" ? sc.mime : undefined));
  const ref = (v: unknown) => (typeof v === "string" ? (looksLikeId(v) ? v.slice(0, 8) : slug(v)) : "cut");
  switch (p.entry.cap.name) {
    case "cut_frame":
      return [`frame-${s(sc.frame)}${ext(0)}`];
    case "cut_storyboard":
      return [`storyboard-${ref(p.input.cut)}${ext(0)}`];
    case "media_frame": {
      const frames = Array.isArray(sc.frames) ? (sc.frames as Obj[]) : [];
      const base = typeof p.input.media === "string" ? (looksLikeId(p.input.media) ? p.input.media.slice(0, 8) : slug(p.input.media.replace(/\.[a-z0-9]{2,4}$/i, ""))) : "media";
      return mimes.map((_, i) => `${base}-${s(frames[i]?.frame ?? i)}${ext(i)}`);
    }
    default: {
      const m = (sc.media ?? {}) as Obj;
      const base = typeof m.name === "string" ? slug(m.name.replace(/\.[a-z0-9]{2,4}$/i, "")) : ref(p.input.media);
      return [`${base}-poster${ext(0)}`];
    }
  }
}

// ---------------------------------------------------------------- doc get

async function runDocGet(ctx: Ctx, p: Prepared): Promise<number> {
  const r = await call(ctx, "cut_doc_get", p.input);
  const sc = (r.structuredContent ?? {}) as Obj;
  const out = typeof p.local.out === "string" ? p.local.out : undefined;
  const text = `${JSON.stringify(sc.doc ?? null, null, 2)}\n`;
  if (out === "-") {
    ctx.io.stdout.write(text);
    return 0;
  }
  // --json prints the doc and writes nothing, unless -o says where
  if (ctx.flags.json && out === undefined) {
    emit(ctx, r);
    return 0;
  }
  const ref = typeof p.input.cut === "string" ? (looksLikeId(p.input.cut) ? p.input.cut.slice(0, 8) : slug(p.input.cut)) : "cut";
  const path = ctx.inputs.path(out ?? `${ref}-v${s(sc.version)}.json`);
  checkTarget(path, p.local.force === true);
  writeFileSync(path, text);
  if (ctx.flags.json) emit(ctx, r, { file: path });
  else {
    ctx.out.info(ctx.out.ec.dim(`Version ${s(sc.version)}; edit it and put it back with: ocl doc put ${relativeTo(ctx, path)} --base-version ${s(sc.version)}`));
    ctx.out.line(path);
  }
  return 0;
}

// ---------------------------------------------------------------- doc put

/** the local file the doc came from (FILE, @FILE or --doc FILE), or null (stdin, inline JSON) */
function docSource(ctx: Ctx, p: Prepared): string | null {
  const raws = [...p.parsed.positionals, ...(p.parsed.values.get("doc") ?? [])].filter((x): x is string => typeof x === "string");
  for (const r of raws.reverse()) {
    const f = r.startsWith("@") ? r.slice(1) : r;
    if (f && f !== "-" && !/^\s*[[{]/.test(f) && ctx.inputs.isFile(f)) return f;
  }
  return null;
}

/**
 * `ocl doc put`: on a conflict (the cut moved on since --base-version) the server's current
 * document is saved next to yours, and the error says the exact command to put it back.
 */
async function runDocPut(ctx: Ctx, p: Prepared): Promise<number> {
  try {
    const r = await call(ctx, "cut_doc_put", p.input);
    if (ctx.flags.json) emit(ctx, r);
    else present(ctx, "cut_doc_put", r);
    return 0;
  } catch (err) {
    const details = err instanceof CliError ? err.details : undefined;
    if (!(err instanceof CliError) || err.code !== "conflict" || !details?.doc || typeof details.doc !== "object") throw err;
    const version = typeof details.version === "number" ? details.version : null;
    const src = docSource(ctx, p);
    const stem = src ? src.replace(/\.json$/i, "").replace(/\.v\d+$/, "") : typeof p.input.cut === "string" ? (looksLikeId(p.input.cut) ? p.input.cut.slice(0, 8) : slug(p.input.cut)) : "cut";
    let path = ctx.inputs.path(`${stem}.v${version ?? "current"}.json`);
    for (let n = 2; existsSync(path); n++) path = ctx.inputs.path(`${stem}.v${version ?? "current"}-${n}.json`);
    writeFileSync(path, `${JSON.stringify(details.doc, null, 2)}\n`);
    const shown = relativeTo(ctx, path);
    const again = `ocl doc put ${shown}${typeof p.input.cut === "string" ? ` --cut ${quoteArg(p.input.cut)}` : ""}${version !== null ? ` --base-version ${version}` : ""}${typeof p.input.summary === "string" ? ` --summary ${quoteArg(p.input.summary)}` : ""}`;
    const e = new CliError(`${err.message.replace(/\s*Rebase.*$/s, "")} Saved the cut as it is now (version ${version ?? "?"}) to ${shown}.`, {
      code: "conflict",
      exit: err.exit,
      status: err.status,
      hint: `Make your change again in ${shown} (or merge your file into it), then: ${again}`,
      details: { ...details, doc_file: path, rebase_command: again },
    });
    e.fromServer = true;
    e.scope = { capability: "cut_doc_put", saved: { doc: path } };
    throw e;
  }
}

function relativeTo(ctx: Ctx, path: string): string {
  const rel = relative(ctx.io.cwd, path);
  return rel && !rel.startsWith("..") ? rel : path;
}

const quoteArg = (v: string): string => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);

// ---------------------------------------------------------------- downloads

async function runDownload(ctx: Ctx, p: Prepared, preset?: { result: ToolResult; fallback: string }): Promise<number> {
  const r = preset?.result ?? (await call(ctx, p.entry.cap.name, p.input));
  const sc = (r.structuredContent ?? {}) as Obj;
  const dl = (sc.download ?? {}) as Obj;
  if (typeof dl.url !== "string") throw new CliError(`${p.name}: the server sent no download URL.`, { code: "internal" });
  if (p.local["url-only"] === true) {
    if (ctx.flags.json) emit(ctx, r);
    else {
      ctx.out.line(dl.url);
      ctx.out.info(ctx.out.ec.dim(`Expires ${s(dl.expires_at)}; works without a key (keep it private).`));
    }
    return 0;
  }
  const out = typeof p.local.out === "string" ? p.local.out : undefined;
  const size = typeof sc.size === "number" ? sc.size : 0;
  if (out === "-") {
    await downloadTo(dl.url, null, ctx.fetchImpl, { stream: ctx.io.stdout });
    return 0;
  }
  const fallback = preset?.fallback ?? safeName(String(sc.name ?? ""), "download.bin");
  const path = imageTarget(out, (x) => ctx.inputs.path(x), fallback, 0, 1);
  if (!preset) checkTarget(path, p.local.force === true);
  await mkdir(dirname(path), { recursive: true });
  const bar = ctx.out.progress(`Downloading ${safeName(String(sc.name ?? ""), "file")}`);
  const n = await downloadTo(dl.url, path, ctx.fetchImpl, { onProgress: (d, t) => bar.update(d, t || size) });
  bar.done();
  if (ctx.flags.json) emit(ctx, r, { file: path });
  else {
    ctx.out.info(ctx.out.ec.dim(`Saved ${bytes(n)}.`));
    ctx.out.line(path);
  }
  return 0;
}

// ---------------------------------------------------------------- waiting

/** how long --wait may take (seconds, from --timeout), or Infinity */
function timeoutOf(p: Prepared): number {
  const t = p.local.timeout;
  if (t === undefined) return Number.POSITIVE_INFINITY;
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--timeout takes seconds (a positive number); got “${String(t)}”.`);
  return n;
}

/** wait_seconds for the next poll: short on a terminal (fresh progress), long otherwise */
function nextWait(ctx: Ctx, left: number): number {
  const per = ctx.out.showProgress ? 3 : 120;
  return Math.max(1, Math.min(per, Math.ceil(left)));
}

interface WaitJob {
  /** ask once, waiting up to `waitSeconds` */
  poll(waitSeconds: number, signal: AbortSignal): Promise<ToolResult>;
  done(r: ToolResult): boolean;
  status(r: ToolResult): string;
  /** what to run to keep waiting later */
  later: string;
  /** cancel it (Ctrl-C on a job this command started) */
  cancel?: () => Promise<unknown>;
}

/** keep polling until done; exit 8 (printing the last state) when --timeout runs out; Ctrl-C 130 */
async function waitUntilDone(ctx: Ctx, p: Prepared, job: WaitJob, first: ToolResult | null, label: string): Promise<{ r: ToolResult; code: number }> {
  const limit = timeoutOf(p);
  const started = Date.now();
  const bar = ctx.out.progress(label);
  const abort = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    abort.abort();
  };
  process.on("SIGINT", onSigint);
  let r = first;
  try {
    for (;;) {
      if (r) {
        bar.status(job.status(r));
        if (job.done(r)) {
          bar.done();
          return { r, code: 0 };
        }
      }
      const left = limit - (Date.now() - started) / 1000;
      if (left <= 0) {
        bar.done();
        ctx.out.warn(`still running after ${Math.round(limit)} s; it goes on. Check it later: ${job.later}`);
        return { r: r!, code: 8 };
      }
      try {
        r = await job.poll(nextWait(ctx, left), abort.signal);
      } catch (err) {
        if (interrupted || (err as Error).name === "AbortError") throw err;
        throw err;
      }
    }
  } catch (err) {
    bar.done();
    if (interrupted || (err as Error).name === "AbortError") {
      if (job.cancel) {
        await job.cancel().catch(() => null);
        ctx.out.info("Cancelled it.");
      }
      throw new CliError("Cancelled.", { code: "invalid_input", exit: 130 });
    }
    throw err;
  } finally {
    process.off("SIGINT", onSigint);
  }
}

const progressText = (o: Obj): string => {
  const pr = o.progress as Obj | null | undefined;
  if (pr && typeof pr.label === "string") {
    const pct = typeof pr.percent === "number" ? ` ${Math.round(pr.percent)}%` : typeof pr.total === "number" && pr.total ? ` ${Math.round((100 * Number(pr.done)) / Number(pr.total))}%` : "";
    return `${pr.label}${pct}${pr.steps ? ` (step ${s(pr.step)}/${s(pr.steps)})` : ""}`;
  }
  return s(o.status);
};

function mediaJob(ctx: Ctx, mediaId: string, cut: unknown): WaitJob {
  return {
    poll: (w, signal) => call(ctx, "media_get", { media: mediaId, ...(cut !== undefined && !looksLikeId(mediaId) ? { cut } : {}), wait_seconds: w }, signal),
    done: (r) => r.structuredContent?.done === true || ["ready", "failed"].includes(String(((r.structuredContent?.media ?? {}) as Obj).status)),
    status: (r) => s(((r.structuredContent?.media ?? {}) as Obj).status),
    later: `ocl media show ${mediaId} --wait`,
  };
}

function renderJob(ctx: Ctx, renderId: string, ours: boolean): WaitJob {
  return {
    poll: (w, signal) => call(ctx, "render_get", { render: renderId, wait_seconds: w }, signal),
    done: (r) => ((r.structuredContent?.render ?? {}) as Obj).done === true,
    status: (r) => progressText((r.structuredContent?.render ?? {}) as Obj),
    later: `ocl render show ${renderId} --wait`,
    ...(ours ? { cancel: () => ctx.mcp.call("render_cancel", { render: renderId }) } : {}),
  };
}

function runJob(ctx: Ctx, runId: string, includeSteps: boolean, ours: boolean): WaitJob {
  return {
    poll: (w, signal) => call(ctx, "agent_run_get", { run: runId, wait_seconds: w, ...(includeSteps ? { include_steps: true } : {}) }, signal),
    done: (r) => ((r.structuredContent?.run ?? {}) as Obj).done === true,
    status: (r) => {
      const run = (r.structuredContent?.run ?? {}) as Obj;
      return run.status === "queued" && run.queue_position ? `queued (${s(run.queue_position)} ahead)` : s(run.status);
    },
    later: `ocl agent show ${runId} --wait`,
    ...(ours ? { cancel: () => ctx.mcp.call("agent_run_cancel", { run: runId }) } : {}),
  };
}

/** --wait on media show / media import / render show / agent show */
async function runWait(ctx: Ctx, p: Prepared): Promise<number> {
  const cap = p.entry.cap.name;
  let job: WaitJob;
  let first: ToolResult | null = null;
  let label: string;
  if (cap === "media_import") {
    first = await call(ctx, cap, { ...p.input, wait_seconds: p.input.wait_seconds ?? nextWait(ctx, timeoutOf(p)) });
    const m = (first.structuredContent?.media ?? {}) as Obj;
    job = mediaJob(ctx, String(m.id), p.input.cut);
    label = `Importing ${s(m.name)}`;
  } else if (cap === "media_get") {
    job = mediaJob(ctx, String(p.input.media), p.input.cut);
    label = `Processing ${s(p.input.media)}`;
  } else if (cap === "render_get") {
    job = renderJob(ctx, String(p.input.render), false);
    label = "Render";
  } else {
    job = runJob(ctx, String(p.input.run), p.input.include_steps === true, false);
    label = "Agent run";
  }
  const { r, code } = await waitUntilDone(ctx, p, job, first, label);
  if (cap === "media_import" && r !== first) {
    // keep the import's own shape: {media, deduped, done}
    const sc = { ...(first!.structuredContent ?? {}), media: r.structuredContent?.media, done: r.structuredContent?.done ?? true };
    if (ctx.flags.json) ctx.out.json(sc);
    else ctx.out.line(table([mediaLine(sc.media as Obj)]).join("\n"));
    return code || failedCode(sc.media as Obj);
  }
  if (ctx.flags.json) emit(ctx, r);
  else present(ctx, cap === "media_import" ? "media_import" : cap, r);
  if (code) return code;
  const sc = r.structuredContent ?? {};
  return failedCode((sc.media ?? sc.render ?? sc.run) as Obj);
}

function failedCode(o: Obj | undefined): number {
  if (!o) return 0;
  return o.status === "failed" ? 1 : o.status === "cancelled" ? 1 : 0;
}

// ---------------------------------------------------------------- export (render_create)

async function runExport(ctx: Ctx, p: Prepared): Promise<number> {
  const noWait = p.local["no-wait"] === true;
  if (noWait) {
    const r = await call(ctx, "render_create", p.input);
    if (ctx.flags.json) emit(ctx, r);
    else {
      present(ctx, "render_create", r);
      const id = ((r.structuredContent?.render ?? {}) as Obj).id;
      if (id) ctx.out.info(ctx.out.ec.dim(`Follow it: ocl render show ${String(id)} --wait · save it: ocl render download ${String(id)}`));
    }
    return 0;
  }
  // where it goes, decided (and checked) before anything is queued
  const out = typeof p.local.out === "string" ? p.local.out : undefined;
  let dest: string | null = null;
  let fallback = "export.mp4";
  if (out !== "-") {
    if (!out || out.endsWith("/")) {
      const g = await call(ctx, "cut_get", { cut: p.input.cut, detail: "summary" });
      const name = String(((g.structuredContent?.cut ?? {}) as Obj).name ?? "cut");
      const ch = typeof p.input.chapter === "string" && !/^ch_/.test(p.input.chapter) ? `-${slug(p.input.chapter)}` : "";
      fallback = `${slug(name)}${ch}-${String(p.input.preset ?? "preview")}.mp4`;
    }
    dest = imageTarget(out, (x) => ctx.inputs.path(x), fallback, 0, 1);
    checkTarget(dest, p.local.force === true);
  }
  const queued = await call(ctx, "render_create", p.input);
  const render = (queued.structuredContent?.render ?? {}) as Obj;
  const id = String(render.id);
  ctx.out.note(ctx.out.ec.dim(resultMessage(queued) || `Queued render ${id}.`));
  const { r, code } = await waitUntilDone(ctx, p, renderJob(ctx, id, true), queued, "Rendering");
  const final = (r.structuredContent?.render ?? {}) as Obj;
  if (code) {
    if (ctx.flags.json) emit(ctx, r);
    return code;
  }
  if (final.status !== "ready") {
    // one JSON document even when it fails: the render rides in the error's details
    const e = new CliError(final.status === "cancelled" ? `The render was cancelled (${id}).` : `The render failed: ${s(final.error)}`, { code: final.status === "cancelled" ? "conflict" : "render_failed", details: { render: final }, hint: final.status === "cancelled" ? `ocl render show ${id} says who cancelled it; export again to retry.` : `ocl render show ${id} has the details; fix the cut and export again.` });
    e.fromServer = true;
    e.scope = { capability: "render_create" };
    throw e;
  }
  const dl = await call(ctx, "render_download", { render: id });
  const dsc = (dl.structuredContent ?? {}) as Obj;
  const url = String(((dsc.download ?? {}) as Obj).url ?? "");
  if (!url) throw new CliError("The server sent no download URL for the render.", { code: "internal" });
  if (out === "-") {
    await downloadTo(url, null, ctx.fetchImpl, { stream: ctx.io.stdout });
    return 0;
  }
  const bar = ctx.out.progress("Downloading");
  const n = await downloadTo(url, dest!, ctx.fetchImpl, { onProgress: (d, t) => bar.update(d, t || Number(final.size ?? 0)) });
  bar.done();
  if (ctx.flags.json) ctx.out.json({ render: final, file: dest, name: dsc.name, size: dsc.size ?? n });
  else {
    const level = loudness(final.audio_levels);
    // incremental export: the frames that came from earlier exports' unchanged chunks
    const reused = typeof final.reused_frames === "number" && final.reused_frames > 0 && typeof final.duration_frames === "number" ? `; re-rendered ${Math.max(0, final.duration_frames - final.reused_frames)} of ${final.duration_frames} frames, ${final.reused_frames} reused` : "";
    const preset = typeof final.preset === "string" ? final.preset : "preview";
    ctx.out.info(`Exported ${preset} render ${id} (${bytes(n)}${level !== "-" ? `; mix ${level}` : ""}${reused}).`);
    ctx.out.line(dest!);
  }
  return 0;
}

// ---------------------------------------------------------------- uploads

interface PlannedFile {
  arg: string;
  path: string;
  name: string;
  size: number;
  mime: string;
}

/** check local files before uploading any (exists, a media type, not empty, not over the limit) */
export async function planFiles(ctx: Ctx, args: string[]): Promise<PlannedFile[]> {
  const { stat } = await import("node:fs/promises");
  const { basename } = await import("node:path");
  const plan: PlannedFile[] = [];
  for (const f of args) {
    const path = ctx.inputs.path(f);
    const st = await stat(path).catch(() => null);
    if (!st?.isFile()) throw new UsageError(`${f}: no such file.`, "Give the path of a video, audio or image file.");
    const mime = mimeFor(path);
    if (!mime) throw new UsageError(`${f}: not a media type Orb Cut Lite takes (video, audio or image: mp4 mov m4v webm mkv, mp3 m4a wav aac flac ogg, png jpg webp gif).`, undefined, { file: f });
    if (st.size === 0) throw new UsageError(`${f} is empty.`);
    if (st.size > MAX_UPLOAD_BYTES) throw new CliError(`${f} is ${bytes(st.size)}; the limit is ${bytes(MAX_UPLOAD_BYTES)}.`, { code: "too_large", details: { max: MAX_UPLOAD_BYTES } });
    plan.push({ arg: f, path, name: basename(path), size: st.size, mime });
  }
  return plan;
}

/** upload one planned file: media_upload, PUT the bytes, then the media as the server sees it */
export async function uploadOne(ctx: Ctx, cut: unknown, f: PlannedFile, extra: Obj, opts: { wait: boolean; timeout: number; label?: string }): Promise<Obj> {
  const r = await call(ctx, "media_upload", { cut, name: f.name, size: f.size, mime: f.mime, ...extra });
  const sc = (r.structuredContent ?? {}) as Obj;
  const media = (sc.media ?? {}) as Obj;
  const up = (sc.upload ?? null) as Obj | null;
  if (up && typeof up.url === "string") {
    const bar = ctx.out.progress(opts.label ?? f.name);
    await putFile(up as never, f.path, f.mime, { onProgress: (sent, total) => bar.update(sent, total) });
    bar.done();
  }
  const id = String(media.id);
  let got: ToolResult;
  if (opts.wait) {
    const job = mediaJob(ctx, id, undefined);
    const pseudo: Prepared = { entry: commandTable().find((e) => e.cap.name === "media_get")!, name: "ocl upload", parsed: { globals: ctx.flags, values: new Map(), positionals: [] }, input: {}, local: Number.isFinite(opts.timeout) ? { timeout: String(opts.timeout) } : {} };
    got = (await waitUntilDone(ctx, pseudo, job, null, `Processing ${f.name}`)).r;
  } else {
    got = await call(ctx, "media_get", { media: id });
  }
  return ((got.structuredContent?.media as Obj) ?? media) as Obj;
}

async function runUpload(ctx: Ctx, p: Prepared): Promise<number> {
  const files = (p.local.files as string[] | undefined) ?? [];
  if (p.local["url-only"] === true) {
    if (files.length > 1) throw new UsageError("--url-only makes one upload URL: give one FILE, or --name and --size.");
    if (files.length === 1) {
      const [f] = await planFiles(ctx, files);
      p.input.name ??= f.name;
      p.input.size ??= f.size;
      p.input.mime ??= f.mime;
    }
    complete(ctx, p);
    const r = await call(ctx, "media_upload", p.input);
    const up = (r.structuredContent?.upload ?? {}) as Obj;
    if (ctx.flags.json) emit(ctx, r);
    else {
      ctx.out.line(String(up.url ?? ""));
      if (up.curl) ctx.out.info(ctx.out.ec.dim(String(up.curl)));
      ctx.out.info(ctx.out.ec.dim(`PUT the bytes with content-type ${s((up.headers as Obj | undefined)?.["content-type"])} and an exact content-length before ${s(up.expires_at)}.`));
    }
    return 0;
  }
  if (!files.length) throw new UsageError(`${p.name}: give at least one FILE.`, `Usage: ${p.entry.spec.usage}`);
  if (files.length > 1 && (p.input.name !== undefined || p.input.size !== undefined || p.input.mime !== undefined)) throw new UsageError("--name, --size and --mime apply to one FILE; upload the files one by one to name them.");
  const plan = await planFiles(ctx, files);
  // the cut: as given, else the current one
  if (p.input.cut === undefined) p.input.cut = ctx.needCut(p.name);
  ctx.noticeFromConfig();
  const timeout = timeoutOf(p);
  const results: { file: string; media: Obj }[] = [];
  const baseKey = typeof p.input.idempotency_key === "string" ? p.input.idempotency_key : null;
  for (const [i, f] of plan.entries()) {
    if (plan.length === 1) {
      f.name = typeof p.input.name === "string" ? p.input.name : f.name;
      f.mime = typeof p.input.mime === "string" ? p.input.mime : f.mime;
    }
    const key = baseKey ? (plan.length > 1 ? `${baseKey}-${i + 1}` : baseKey) : `ocl-${randomUUID()}`;
    let media: Obj;
    try {
      media = await uploadOne(ctx, p.input.cut, f, { idempotency_key: key }, { wait: p.local.wait === true, timeout });
    } catch (err) {
      // the files that made it are part of the (one) answer
      if (!(err instanceof CliError) || !results.length) throw err;
      const e = new CliError(`${f.name}: ${err.message} (${results.length} of ${plan.length} uploaded before it; the rest were not sent)`, { code: err.code, exit: err.exit, status: err.status, ...(err.hint ? { hint: err.hint } : {}), details: { ...(err.details ?? {}), uploaded: results, failed_file: f.path } });
      e.fromServer = err.fromServer;
      e.scope = err.scope;
      throw e;
    }
    results.push({ file: f.path, media });
  }
  if (ctx.flags.json) ctx.out.json({ uploads: results });
  else for (const l of table(results.map((x) => mediaLine(x.media)))) ctx.out.line(l);
  return results.some((x) => x.media.status === "failed") ? 1 : 0;
}

// ---------------------------------------------------------------- ask --wait

async function runAskWait(ctx: Ctx, p: Prepared): Promise<number> {
  const first = await call(ctx, "agent_ask", { ...p.input, wait_seconds: 0 });
  const run = (first.structuredContent?.run ?? {}) as Obj;
  const id = String(run.id);
  const live = ctx.out.showProgress && !!ctx.io.stdout.isTTY ? await startLive(ctx, id, String(run.cut_id)) : null;
  try {
    const { r, code } = await waitUntilDone(ctx, p, runJob(ctx, id, false, true), first, "Agent");
    const final = (r.structuredContent?.run ?? {}) as Obj;
    if (live) await live.finish();
    if (ctx.flags.json) {
      emit(ctx, r);
      return code || (final.status === "done" ? 0 : 1);
    }
    const reply = typeof r.structuredContent?.reply === "string" ? (r.structuredContent.reply as string) : null;
    if (!live?.printedReply && reply) ctx.out.line(reply);
    if (code) return code;
    const out = ctx.out;
    const tail = final.status === "done" ? out.ec.green("done") : final.status === "failed" ? out.ec.red("failed") : s(final.status);
    const edits = Number(final.edits ?? 0);
    const parts = [`Run ${tail}`, edits ? `${edits} edit${edits === 1 ? "" : "s"}` : "no edits"];
    if (final.summary && !reply && !live?.printedReply) parts.push(String(final.summary));
    out.info(`${parts.join(" · ")}${final.error ? ` · ${String(final.error)}` : ""}${edits ? out.ec.dim(` (undo it: ocl agent revert ${id})`) : ""}`);
    return final.status === "done" ? 0 : 1;
  } finally {
    live?.close();
  }
}

/** follow the run's reply live from the cut's chat (terminal only); null when it can't */
async function startLive(ctx: Ctx, runId: string, cutId: string): Promise<{ finish(): Promise<void>; close(): void; printedReply: boolean } | null> {
  try {
    const { openLiveDoc, ChatFollower } = await import("./live");
    const { COLLAB_PATH, cutDocName } = await import("../shared/protocol/collab");
    const { readChat } = await import("../shared/ydoc");
    const follower = new ChatFollower(runId, (t) => ctx.io.stdout.write(t), (t) => ctx.out.c.dim(t));
    const live = openLiveDoc(ctx.url, { path: COLLAB_PATH, document: cutDocName(cutId) }, ctx.api.headers());
    let ok = true;
    const onUpdate = () => follower.update(readChat(live.ydoc));
    live.ydoc.on("update", onUpdate);
    live.ready.then(onUpdate).catch((err: Error) => {
      ok = false;
      ctx.out.warn(`can't follow the live chat (${err.message}); waiting for the run to finish instead.`);
    });
    const handle = {
      printedReply: false,
      async finish() {
        if (ok) {
          await sleep(600);
          onUpdate();
        }
        follower.finish();
        handle.printedReply = follower.hasReply;
      },
      close() {
        live.ydoc.off("update", onUpdate);
        live.close();
      },
    };
    return handle;
  } catch (err) {
    ctx.out.warn(`can't follow the live chat (${(err as Error).message}).`);
    return null;
  }
}

/** the text of a result for people (the server's message and longer view) */
export function humanText(r: ToolResult): string {
  return resultText(r).trim();
}
