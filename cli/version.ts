/**
 * The CLI's version: stamped by the bundler (`__OCL_VERSION__`, packaging/build.mjs) in a release,
 * read from the repo's package.json when running from source (tsx, vitest).
 */
import { readFileSync } from "node:fs";
import { packageRoot } from "./root";

declare const __OCL_VERSION__: string | undefined;

function sourceVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(`${packageRoot()}/package.json`, "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0-dev";
  } catch {
    return "0.0.0-dev";
  }
}

export const VERSION: string = typeof __OCL_VERSION__ === "string" ? __OCL_VERSION__ : sourceVersion();
