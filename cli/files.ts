/** Local files: media types by extension, safe default file names, where images and downloads go. */
import { statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { mediaKindOf } from "../shared/protocol/media";

export const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/** the media type Orb Cut Lite takes for a file name, or null */
export function mimeFor(file: string): string | null {
  const mime = MIME[extname(file).toLowerCase()];
  return mime && mediaKindOf(mime, file) ? mime : null;
}

/** "Launch teaser: v2!" -> "launch-teaser-v2" */
export function slug(s: string): string {
  return (
    s
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "cut"
  );
}

/** a server-given file name made safe for the current directory */
export function safeName(name: string, fallback: string): string {
  const b = basename(String(name ?? "").replace(/\\/g, "/")).replace(/[\u0000-\u001f<>:"|?*]/g, "_").trim();
  return b && b !== "." && b !== ".." ? b : fallback;
}

export function extForMime(mime: string | undefined): string {
  return mime === "image/png" ? ".png" : mime === "image/webp" ? ".webp" : mime === "application/json" ? ".json" : mime?.startsWith("video/") ? ".mp4" : ".jpg";
}

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where image `i` of `n` goes: `--out` as given for one image, numbered (`board-2.jpg`) for
 * several, the default name inside `--out` when it is a directory, else the default name.
 */
export function imageTarget(out: string | undefined, resolvePath: (p: string) => string, fallback: string, i: number, n: number): string {
  if (!out) return resolvePath(fallback);
  const full = resolvePath(out);
  if (isDir(full) || out.endsWith("/")) return join(full, fallback);
  if (n <= 1) return full;
  const ext = extname(full);
  return `${full.slice(0, full.length - ext.length)}-${i + 1}${ext}`;
}

/** a path given as a media argument that surely means a local file (`./a.mp4`, `/x`, `~/y`) */
export function explicitPath(s: string): boolean {
  return /^(\.\.?\/|\/|~\/)/.test(s.trim());
}
