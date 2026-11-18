/**
 * The built SPA (dist/web, `vite build`) with history fallback: a path that is a file is served
 * as that file (hashed /assets/* cached forever), any other extension-less path gets index.html
 * so the client router handles /c/:id, /w/:rid, /settings/keys. Plus the public /preview card
 * for the app catalog's screenshotter (no data, no SSO, framable) and the public CLI installer
 * /install.sh.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, extname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { Context } from "hono";
import { config } from "./config";
import { imgSrcPolicy } from "./people";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

async function fileResponse(path: string, method: string, cache: string): Promise<Response | null> {
  try {
    const s = await stat(path);
    if (!s.isFile()) return null;
    const headers = {
      "content-type": MIME[extname(path).toLowerCase()] ?? "application/octet-stream",
      "content-length": String(s.size),
      "cache-control": cache,
      "last-modified": s.mtime.toUTCString(),
    };
    if (method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(Readable.toWeb(createReadStream(path)) as unknown as ReadableStream<Uint8Array>, { status: 200, headers });
  } catch {
    return null;
  }
}

/** GET/HEAD handler for everything that is not /api, /collab, /mcp, /preview (incl. /install.sh) */
export async function serveSpa(c: Context): Promise<Response> {
  const root = resolve(config.webDir);
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(c.req.url).pathname);
  } catch {
    return c.text("Bad path", 400);
  }
  if (pathname.includes("\0")) return c.text("Bad path", 400);
  if (pathname === "/install.sh") return installScript(c);
  const file = resolve(root, `.${pathname}`);
  if (file !== root && !file.startsWith(root + sep)) return c.text("Not found", 404);
  if (pathname !== "/") {
    const immutable = pathname.startsWith("/assets/");
    const r = await fileResponse(file, c.req.method, immutable ? "public, max-age=31536000, immutable" : "no-cache");
    // the install-only service worker (web/public/pwa/sw.js) controls the whole app
    if (r && pathname === "/pwa/sw.js") r.headers.set("service-worker-allowed", "/");
    if (r && extname(pathname).toLowerCase() === ".html") r.headers.set("content-security-policy", imgSrcPolicy());
    if (r) return r;
    if (extname(pathname)) return c.text("Not found", 404);
  }
  const index = await fileResponse(resolve(root, "index.html"), c.req.method, "no-cache");
  // avatars come from the directory's photo hosts only (server/people.ts imgSrcPolicy)
  index?.headers.set("content-security-policy", imgSrcPolicy());
  return index ?? c.text("The web app is not built (run `npm run build`).", 503);
}

/**
 * GET/HEAD /install.sh: the CLI installer, `curl -fsSL <app>/install.sh | sh`. Public (no data):
 * app-manifest.yml lists it under allow_paths_unauthenticated. It is scripts/install.sh of this
 * checkout or installed package, found next to the built web app (<root>/dist/web ->
 * <root>/scripts/install.sh).
 */
async function installScript(c: Context): Promise<Response> {
  const file = resolve(dirname(dirname(resolve(config.webDir))), "scripts", "install.sh");
  const r = await fileResponse(file, c.req.method, "no-cache");
  if (!r) return c.text("echo 'orb-cut-lite: this server has no installer' >&2; exit 1\n", 404);
  // text, so a browser shows it instead of downloading it; `sh` doesn't care
  r.headers.set("content-type", "text/plain; charset=utf-8");
  return r;
}

/** GET /preview: a static card, no data, no SSO */
export function previewCard(c: Context): Response {
  c.header("cache-control", "public, max-age=300");
  return c.html(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Orb Cut Lite — Exowatt</title>
<style>
  :root { color-scheme: dark; }
  html, body { margin: 0; height: 100%; background: #0d0f12; color: #e9ecf1; font: 15px/1.5 Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { box-sizing: border-box; height: 100%; display: grid; align-content: center; gap: 14px; padding: 48px 56px; }
  .eyebrow { font-size: 12px; letter-spacing: .12em; text-transform: uppercase; color: #8b93a1; }
  h1 { margin: 0; font-size: 44px; line-height: 1.05; letter-spacing: -0.02em; font-weight: 650; }
  p { margin: 0; max-width: 56ch; color: #b9c0cc; font-size: 17px; }
  .lanes { display: grid; gap: 6px; margin-top: 18px; max-width: 560px; }
  .lane { height: 18px; border-radius: 5px; background: #1a1e25; position: relative; overflow: hidden; }
  .lane i { position: absolute; top: 0; bottom: 0; border-radius: 5px; }
</style>
</head>
<body>
<main>
  <div class="eyebrow">Exowatt · video, together</div>
  <h1>Orb Cut Lite</h1>
  <p>Edit one timeline with your team at the same time, frame by frame, and with an agent that edits alongside you. Upload footage, cut, title, export a frame-exact MP4.</p>
  <div class="lanes" aria-hidden="true">
    <div class="lane"><i style="left:0;width:34%;background:#5B8DEF"></i><i style="left:35%;width:28%;background:#5BBE8A"></i><i style="left:64%;width:30%;background:#C77DDB"></i></div>
    <div class="lane"><i style="left:12%;width:22%;background:#3d4556"></i><i style="left:58%;width:18%;background:#3d4556"></i></div>
    <div class="lane"><i style="left:0;width:94%;background:#2a3140"></i></div>
  </div>
</main>
</body>
</html>`);
}
