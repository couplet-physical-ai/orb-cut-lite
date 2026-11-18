/**
 * Media from a URL the server fetches, or from inline base64 bytes (`media_import`, CONTRACT
 * §6.2-6.3). Both end in the upload path (server/media/upload.ts: an upload slot, the free-disk
 * check, sha256 dedupe, then processing), so an import is an upload the server makes itself.
 *
 * URL imports (`startUrlImport`):
 * - checked now, before anything is stored: https, port 443, no credentials, at most 4000
 *   characters, and every DNS answer of the host public (server/media/ssrf.ts); refusals are
 *   `url_not_allowed`. An upload slot is taken (429 `busy` when none is free) and held to the end.
 * - the media row is declared at once (`uploading`, a `media` job "Importing · name") and returned;
 *   the fetch runs in the background (`waitImport` / `importResult` for the outcome).
 * - the connection goes to the vetted address only (a `lookup` that returns it: a DNS rebind
 *   between check and connect cannot move it), with SNI and certificate checks for the URL's host.
 * - redirects: followed by hand, at most 5, each new URL checked from scratch (scheme, port,
 *   credentials, DNS).
 * - caps: a `content-length` over min(2 GiB, MAX_UPLOAD_BYTES) is refused before reading; a byte
 *   counter stops a body past it (or past its content-length); 10 min in all, 30 s without a byte.
 * - the type comes from `mime`, else the response's video/audio/image type, else the file name's
 *   extension; a web page or anything else is 415 `unsupported_media_type`.
 * - bytes stream to storage (nothing buffered: the container has 2 GB of RAM).
 * - a failure marks the media `failed` with a readable reason (never the remote's body, which is
 *   never read) and fails the job.
 *
 * Inline bytes (`importInline`): strict base64, at most MEDIA_LIMITS.maxInlineBytes decoded
 * (413 `too_large`, details.max), a name with an extension (or a mime) that says video/audio/image.
 */
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { checkServerIdentity, type PeerCertificate } from "node:tls";
import { Readable, Transform } from "node:stream";
import { HTTPException } from "hono/http-exception";
import { CapabilityError } from "../../shared/capabilities/errors";
import type { CapabilityErrorBody } from "../../shared/capabilities/types";
import { MEDIA_LIMITS } from "../../shared/capabilities/media";
import type { MediaKind } from "../../shared/model/types";
import { MAX_UPLOAD_BYTES, mediaKindOf, type Media } from "../../shared/protocol/media";
import { requireCutRole } from "../access";
import { toCapabilityError } from "../capabilities/context";
import { config } from "../config";
import { maybeOne, query } from "../db";
import { publishJob } from "./jobs";
import type { MediaRow } from "./rows";
import { bareHost, checkImportUrl, resolvePublic } from "./ssrf";
import { declareUpload, receiveStream, servedMime, takeUploadSlot } from "./upload";
import { shortError, storeId } from "./util";

/** limits (tests lower them) */
export const importLimits: { maxBytes: number; timeoutMs: number; idleMs: number; maxRedirects: number } = {
  /** the most bytes a URL import takes */
  maxBytes: Math.min(MEDIA_LIMITS.maxImportBytes, MAX_UPLOAD_BYTES),
  /** the whole import: DNS, redirects, the body */
  timeoutMs: MEDIA_LIMITS.importTimeoutMs,
  /** no byte (connect, headers, body) for this long */
  idleMs: MEDIA_LIMITS.importIdleMs,
  maxRedirects: MEDIA_LIMITS.importMaxRedirects,
};

// ---------------------------------------------------------------- test seam

export interface ImportTlsForTests {
  /** extra CA certificates to trust (a local test server's self-signed certificate) */
  ca?: string | Buffer | (string | Buffer)[];
  /** connect to this port instead of 443 (the URL itself must still say 443) */
  port?: number;
  /** connect to another address than the vetted one (keyed by the vetted address), e.g. a public test address -> 127.0.0.1 */
  connectTo?: Record<string, string>;
}

let testTls: ImportTlsForTests | null = null;

/**
 * Tests only (dev identities on: NODE_ENV test/development; refused otherwise): trust a CA, and
 * connect elsewhere than the vetted address:443. Applied only AFTER the URL and address checks
 * passed, so it cannot loosen them. null removes it.
 */
export function setImportTlsForTests(t: ImportTlsForTests | null): void {
  if (t && !config.devAuth) throw new Error("setImportTlsForTests is only for tests (NODE_ENV test or development)");
  testTls = t;
}

const seam = (): ImportTlsForTests | null => (config.devAuth ? testTls : null);

// ---------------------------------------------------------------- outcomes

export interface ImportResult {
  /** the media the bytes became (an existing one when `deduped`); null when the import failed */
  media: Media | null;
  /** the same bytes were already in the cut: `media` is that one and the imported row is gone */
  deduped: boolean;
  /** why it failed */
  error: CapabilityErrorBody | null;
}

interface Running {
  cutId: string;
  done: Promise<ImportResult>;
  result: ImportResult | null;
}

const RESULT_KEEP_MS = 15 * 60_000;
const running = new Map<string, Running>();

/** the outcome of a URL import started on this server: null while it runs (or when unknown) */
export function importResult(mid: string): ImportResult | null {
  return running.get(mid)?.result ?? null;
}

/** wait up to `ms` for the URL import of `mid` to finish; its outcome, or null (still running, or not an import of this server) */
export async function waitImport(mid: string, ms: number): Promise<ImportResult | null> {
  const r = running.get(mid);
  if (!r) return null;
  if (r.result) return r.result;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([r.done, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, ms))))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** tests: every URL import running on this server has finished */
export async function importsIdle(): Promise<void> {
  await Promise.all([...running.values()].map((r) => r.done));
}

// ---------------------------------------------------------------- names and types

const EXT_FOR: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/ogg": "ogg",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const cleanName = (s: string) =>
  s
    .replace(/[\u0000-\u001f\u007f/\\]+/g, " ")
    .trim()
    .slice(0, 255);

/** the URL's last path segment, decoded ("https://x/a/b%20roll.mp4?x=1" -> "b roll.mp4") */
function nameFromUrl(u: URL): string {
  const last = u.pathname.split("/").filter(Boolean).pop() ?? "";
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    /* keep it encoded */
  }
  return cleanName(name) || cleanName(u.hostname) || "import";
}

const mediaType = (v: string | undefined | null) => (v ?? "").split(";")[0].trim().toLowerCase();
const PLAYABLE = /^(video|audio|image)\/[a-z0-9][a-z0-9.+-]{0,100}$/;
/** answers that are pages or data, not files */
const NOT_A_FILE = /^(text\/|application\/(json|xml|xhtml\+xml|javascript|ld\+json|problem\+json)$)|html|xml/;

const unsupported = (message: string, details: Record<string, unknown> = {}) =>
  new CapabilityError("unsupported_media_type", message, { details, hint: "Import a video, audio or image file (set `mime` when the URL does not say)." });

// ---------------------------------------------------------------- URL import

const fetchFailed = (message: string, reason: string, details: Record<string, unknown> = {}) =>
  new CapabilityError("fetch_failed", message, { details: { reason, ...details } });

/** in-flight request/response of one import, so a timer can stop either */
interface Control {
  req: ReturnType<typeof https.request> | null;
  res: IncomingMessage | null;
  /** set once: why it stopped */
  reason: CapabilityError | null;
  stop(err: CapabilityError): void;
}

function control(): Control {
  const ctl: Control = {
    req: null,
    res: null,
    reason: null,
    stop(err) {
      if (!ctl.reason) ctl.reason = err;
      ctl.res?.destroy(err);
      ctl.req?.destroy(err);
    },
  };
  return ctl;
}

/** one GET to `url`, connected to `addr` only */
function requestOnce(url: URL, addr: { address: string; family: 4 | 6 }, ctl: Control): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolve, reject) => {
    // stopped (the total timeout) between two requests
    if (ctl.reason) return reject(ctl.reason);
    const t = seam();
    const host = bareHost(url);
    const target = t?.connectTo?.[addr.address] ?? addr.address;
    const family = isIP(target) === 6 ? 6 : 4;
    // the vetted address and nothing else, whatever DNS says by now
    const lookup = ((_name: string, opts: { all?: boolean } | number | undefined, cb: (...a: unknown[]) => void) => {
      if (typeof opts === "object" && opts?.all) cb(null, [{ address: target, family }]);
      else cb(null, target, family);
    }) as unknown as LookupFunction;
    let req: ReturnType<typeof https.request>;
    try {
      req = https.request({
        protocol: "https:",
        // an IP-literal host is connected to as is (no lookup): the vetted address is that literal
        hostname: isIP(host) ? target : host,
        port: t?.port ?? 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: {
          host: url.host,
          "user-agent": `OrbCutLite/${config.version} (media import)`,
          accept: "video/*, audio/*, image/*, */*;q=0.5",
          "accept-encoding": "identity",
        },
        lookup,
        family,
        // SNI and the certificate check are for the URL's host (an IP literal: its IP SAN)
        servername: isIP(host) ? undefined : host,
        rejectUnauthorized: true,
        checkServerIdentity: (_name: string, cert: PeerCertificate) => checkServerIdentity(host, cert),
        ...(t?.ca ? { ca: t.ca } : {}),
        agent: false,
        maxHeaderSize: 32 * 1024,
      });
    } catch (err) {
      reject(fetchFailed(`The request could not be made (${shortError(err, 200)}).`, "request"));
      return;
    }
    ctl.req = req;
    req.setTimeout(importLimits.idleMs, () => ctl.stop(fetchFailed(`Nothing came from ${host} for ${duration(importLimits.idleMs)}.`, "idle_timeout")));
    req.once("response", (res) => {
      ctl.res = res;
      // a stop before the body is piped must not be an unhandled error; `capped` listens for real
      res.on("error", () => {});
      resolve(res);
    });
    // `on`, not `once`: a stop after the response can error the request again
    req.on("error", (err) => {
      if (ctl.reason) return reject(ctl.reason);
      const code = (err as NodeJS.ErrnoException).code ?? "";
      const tls = /CERT|SSL|TLS|SELF_SIGNED|ALTNAME|UNABLE_TO/i.test(code) || /certificate|altname/i.test(err.message);
      reject(
        tls
          ? fetchFailed(`${host}'s TLS certificate could not be verified (${code || "TLS error"}).`, "tls", { code })
          : fetchFailed(`${host} could not be reached (${code || shortError(err, 120)}).`, "connect", { code }),
      );
    });
    req.end();
  });
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** GET `start` following redirects by hand (each new URL checked from the top): a 200 response */
async function fetchFollowing(start: URL, first: { address: string; family: 4 | 6 }, ctl: Control): Promise<{ res: IncomingMessage; url: URL }> {
  let url = start;
  let addr = first;
  for (let hop = 0; ; hop++) {
    const res = await requestOnce(url, addr, ctl);
    const status = res.statusCode ?? 0;
    if (REDIRECTS.has(status)) {
      const location = res.headers.location;
      res.destroy();
      if (hop >= importLimits.maxRedirects) throw fetchFailed(`More than ${importLimits.maxRedirects} redirects.`, "too_many_redirects");
      if (!location) throw fetchFailed(`A ${status} redirect without a location.`, "bad_redirect");
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw fetchFailed("A redirect to something that is not a URL.", "bad_redirect");
      }
      // the same checks as the first URL: a redirect cannot reach what the URL could not
      url = checkImportUrl(next.href);
      addr = await resolvePublic(bareHost(url));
      if (ctl.reason) throw ctl.reason;
      continue;
    }
    if (status !== 200) {
      res.destroy();
      throw fetchFailed(`${bareHost(url)} answered HTTP ${status}.`, "http_status", { status });
    }
    return { res, url };
  }
}

/** the body of `res`, at most `cap` bytes (too_large past it); errors of `res` come through */
function capped(res: IncomingMessage, cap: number, ctl: Control): Readable {
  let bytes = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > cap) {
        const err = new CapabilityError("too_large", `The file is larger than ${cap} bytes.`, { details: { max: cap } });
        ctl.stop(err);
        return cb(err);
      }
      cb(null, chunk);
    },
  });
  const broken = (err?: Error) => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    ctl.stop(ctl.reason ?? fetchFailed(`The connection closed before the whole file came${code ? ` (${code})` : ""}.`, "truncated"));
    counter.destroy(ctl.reason!);
  };
  res.on("error", broken);
  // a body cut short (content-length not reached) closes incomplete
  res.on("close", () => {
    if (!res.complete) broken();
  });
  return res.pipe(counter);
}

/** "30 s", "10 min" */
function duration(ms: number): string {
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`;
}

async function markFailed(row: MediaRow, err: CapabilityError): Promise<void> {
  const text = `Import failed: ${err.message}`.slice(0, 500);
  try {
    const failed = await maybeOne<{ id: string }>("update media set status = 'failed', error = $2, updated_at = now() where id = $1 and status = 'uploading' returning id", [row.id, text]);
    // removed meanwhile (or already in): no job to fail
    if (!failed) return;
  } catch (e) {
    console.warn(`[import] could not mark media ${row.id} failed:`, (e as Error).message);
  }
  await publishJob(row.cut_id, { id: row.id, kind: "media", label: `Import failed · ${row.name}`, done: 0, total: 0, unit: null, state: "failed", error: err.message, by: row.created_by }, true).catch(() => {});
}

/** a thrown value as a CapabilityError: itself, an apiError (its code kept), else fetch_failed */
async function asCapabilityError(err: unknown): Promise<CapabilityError> {
  if (err instanceof CapabilityError) return err;
  if (err instanceof HTTPException) {
    const e = await toCapabilityError(err, "import");
    const rest = e.body.details?.rest_code;
    if (rest === "empty") return fetchFailed("The URL answered an empty file.", "empty");
    if (rest === "upload_interrupted") return fetchFailed("The connection closed before the whole file came.", "truncated");
    return e;
  }
  return fetchFailed(`The import stopped (${shortError(err, 200)}).`, "error");
}

/** the background part of a URL import: fetch, type, stream into the upload path */
async function runImport(row: MediaRow, url: URL, first: { address: string; family: 4 | 6 }, mime: string | null, namedByCaller: boolean, release: () => void): Promise<ImportResult> {
  const ctl = control();
  const total = setTimeout(() => ctl.stop(fetchFailed(`The import took longer than ${duration(importLimits.timeoutMs)}.`, "timeout")), importLimits.timeoutMs);
  total.unref();
  try {
    const { res, url: final } = await fetchFollowing(url, first, ctl);
    const encoding = mediaType(res.headers["content-encoding"]);
    if (encoding && encoding !== "identity") throw fetchFailed(`The server sent the file compressed (${encoding}).`, "encoded");
    const lenHeader = res.headers["content-length"];
    const len = lenHeader !== undefined && /^\d{1,16}$/.test(lenHeader.trim()) ? Number(lenHeader) : null;
    if (len !== null && len > importLimits.maxBytes) {
      throw new CapabilityError("too_large", `The file is ${len} bytes; imports take at most ${importLimits.maxBytes}.`, { details: { max: importLimits.maxBytes, size: len } });
    }
    if (len === 0) throw fetchFailed("The URL answered an empty file.", "empty");
    // the type: the caller's, else a media type from the response, else the name's extension
    const answered = mediaType(res.headers["content-type"]);
    if (answered && NOT_A_FILE.test(answered)) throw unsupported(`The URL answered a web page or data (${answered.slice(0, 100)}), not a media file.`, { content_type: answered.slice(0, 100) });
    const effective = mime || (PLAYABLE.test(answered) ? answered : "");
    // unnamed: the name of where the bytes came from (the last redirect's target)
    let name = namedByCaller || final.href === url.href ? row.name : nameFromUrl(final);
    let kind: MediaKind | null = mediaKindOf(effective, name);
    if (!kind) throw unsupported(`${name} is not a video, audio or image file (the server said ${answered || "nothing"}).`, { content_type: answered.slice(0, 100) || null });
    const served = servedMime(effective, name);
    if (!namedByCaller && !mediaKindOf("", name) && EXT_FOR[served]) name = cleanName(`${name}.${EXT_FOR[served]}`);
    kind = mediaKindOf(served, name) ?? kind;
    if (kind !== row.kind || served !== row.mime || name !== row.name) {
      const updated = await maybeOne<MediaRow>("update media set kind = $2, mime = $3, name = $4, updated_at = now() where id = $1 and status = 'uploading' returning *", [row.id, kind, served, name]);
      if (!updated) throw new CapabilityError("not_found", "The media was removed while it was being imported.");
      row = updated;
    }
    const media = await receiveStream(row, { open: () => capped(res, len ?? importLimits.maxBytes, ctl), declared: len ?? importLimits.maxBytes, verb: "Importing", total: len ?? 0 });
    return { media, deduped: media.id !== row.id, error: null };
  } catch (err) {
    const e = ctl.reason ?? (await asCapabilityError(err));
    ctl.stop(e);
    await markFailed(row, e);
    return { media: null, deduped: false, error: e.body };
  } finally {
    clearTimeout(total);
    release();
  }
}

/**
 * Start importing `input.url` into the cut as `caller` (an editor). Checks the URL now
 * (`url_not_allowed`: scheme, port, credentials, length, a host with any non-public address;
 * `fetch_failed`: no DNS answer), takes an upload slot (429 `busy`), declares the media row
 * (`uploading`, size 0 until the bytes are in; a "media" job "Importing · name") and returns it at
 * once; the fetch goes on in the background (`waitImport(row.id, ms)` for its outcome).
 */
export async function startUrlImport(cutId: string, caller: { email: string; name: string }, input: { url: string; name?: string; mime?: string }): Promise<MediaRow> {
  await requireCutRole(cutId, caller.email, "editor");
  const url = checkImportUrl(input.url);
  const mime = input.mime?.trim() ? input.mime.trim() : null;
  if (mime && !PLAYABLE.test(mediaType(mime))) throw unsupported(`${mime.slice(0, 100)} is not a video, audio or image type.`, { mime: mime.slice(0, 100) });
  const first = await resolvePublic(bareHost(url));
  const namedByCaller = !!input.name?.trim();
  const name = (namedByCaller ? cleanName(input.name!) : "") || nameFromUrl(url);
  // provisional until the response says (kind and type are fixed before any byte is stored)
  const kind: MediaKind = mediaKindOf(mime ?? "", name) ?? "video";
  const provisional = mime || mediaKindOf("", name) ? servedMime(mime ?? "", name) : "application/octet-stream";
  const release = takeUploadSlot();
  let row: MediaRow | null;
  try {
    row = await maybeOne<MediaRow>(
      `insert into media (cut_id, name, kind, mime, size, status, created_by, store) values ($1, $2, $3, $4, 0, 'uploading', $5, $6) returning *`,
      [cutId, name, kind, provisional, caller.email.toLowerCase(), storeId()],
    );
  } catch (err) {
    release();
    throw err;
  }
  const declared = row!;
  await publishJob(cutId, { id: declared.id, kind: "media", label: `Importing · ${declared.name}`, done: 0, total: 0, unit: "bytes", state: "running", by: declared.created_by }, true).catch(() => {});
  const entry: Running = { cutId, result: null, done: null as unknown as Promise<ImportResult> };
  entry.done = runImport(declared, url, first, mime, namedByCaller, release)
    .catch(async (err): Promise<ImportResult> => ({ media: null, deduped: false, error: (await asCapabilityError(err)).body }))
    .then((result) => {
      entry.result = result;
      setTimeout(() => {
        if (running.get(declared.id) === entry) running.delete(declared.id);
      }, RESULT_KEEP_MS).unref();
      return result;
    });
  running.set(declared.id, entry);
  return declared;
}

// ---------------------------------------------------------------- inline base64

/** the standard alphabet, padding only at the end (the length is checked apart: a multiple of 4) */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Decode `input.data` (standard base64; whitespace/newlines ignored; at most
 * MEDIA_LIMITS.maxInlineBytes decoded, else 413 `too_large` with details.max) and store it
 * through the upload path (upload slot, disk check, dedupe, processing) as `caller` (an editor).
 * `deduped`: the same bytes were already in the cut and `media` is that one.
 */
export async function importInline(cutId: string, caller: { email: string; name: string }, input: { name: string; data: string; mime?: string }): Promise<{ media: Media; deduped: boolean }> {
  await requireCutRole(cutId, caller.email, "editor");
  const name = cleanName(input.name ?? "");
  if (!name) throw new CapabilityError("invalid_input", "Give the file's name (with its extension) along with data.", { details: { field: "name" } });
  if (typeof input.data !== "string") throw new CapabilityError("invalid_input", "data must be the file's bytes as base64.", { details: { field: "data" } });
  const max = MEDIA_LIMITS.maxInlineBytes;
  if (/^data:/i.test(input.data)) throw new CapabilityError("invalid_input", "Send only the base64 bytes, without a data: prefix.", { details: { field: "data" } });
  const text = input.data.replace(/[\t\n\r ]+/g, "");
  // 4 characters per 3 bytes: refuse an oversize payload before decoding anything
  if (text.length > Math.ceil(max / 3) * 4) {
    throw new CapabilityError("too_large", `Inline data is about ${Math.floor((text.length * 3) / 4)} bytes; at most ${max} decoded. Upload bigger files (media_upload).`, { details: { max } });
  }
  if (!text || text.length % 4 !== 0 || !BASE64.test(text)) throw new CapabilityError("invalid_input", "data is not valid base64 (standard alphabet A-Z a-z 0-9 + /, with = padding).", { details: { field: "data" } });
  const size = (text.length / 4) * 3 - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0);
  if (size > max) throw new CapabilityError("too_large", `Inline data is ${size} bytes; at most ${max} decoded. Upload bigger files (media_upload).`, { details: { max, size } });
  if (size === 0) throw new CapabilityError("invalid_input", "data is empty.", { details: { field: "data" } });
  const mime = input.mime?.trim() ?? "";
  if (mime && !PLAYABLE.test(mediaType(mime))) throw unsupported(`${mime.slice(0, 100)} is not a video, audio or image type.`, { mime: mime.slice(0, 100) });
  if (!mediaKindOf(mime, name)) throw unsupported(`${name} is not a video, audio or image file (give it an extension such as .png, or a mime).`, { name });
  const bytes = Buffer.from(text, "base64");
  if (bytes.length !== size) throw new CapabilityError("invalid_input", "data is not valid base64.", { details: { field: "data" } });
  const release = takeUploadSlot();
  let row: MediaRow | null = null;
  try {
    row = await declareUpload(cutId, caller.email.toLowerCase(), storeId(), { name, size, mime });
    const media = await receiveStream(row, { open: () => Readable.from([bytes]), declared: size, verb: "Adding" });
    return { media, deduped: media.id !== row.id };
  } catch (err) {
    // never leave a row nobody will upload to
    if (row) await query("delete from media where id = $1 and status = 'uploading'", [row.id]).catch(() => {});
    throw err;
  } finally {
    release();
  }
}
