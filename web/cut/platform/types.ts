/**
 * VENDORED (rewritten) from orb app/src/lib/platform/types.ts. Orb Studio ran on Tauri (desktop)
 * or an HTTP bridge to the orb CLI; Orb Cut Lite is a plain web app, so the platform is only what
 * the bay asks of it: a URL for a "path" and a link opener. File import goes through the session
 * (`CutSession.uploadFiles`, browser `File`s), not through native paths.
 */

export interface PickFilesOptions {
  multiple?: boolean;
  extensions?: string[];
}

export interface Platform {
  kind: "web";
  /** a URL the page can load for a session "path" (on the web a path already is a URL) */
  fileUrl(path: string): string;
  /** native file paths: none on the web (the bin uses an <input type=file> and `uploadFiles`) */
  pickFiles(opts?: PickFilesOptions): Promise<string[]>;
  openUrl(url: string): Promise<void>;
}
