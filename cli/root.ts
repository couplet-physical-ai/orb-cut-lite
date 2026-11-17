/**
 * Where the installed package lives: the directory with package.json and migrations/ (the same
 * rule server/config.ts uses). In a release that is the tarball root (`cli/ocl.mjs` sits one level
 * below it); from source it is the repo. `OCL_HOME` overrides it.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function findRoot(start: string): string | null {
  let d = resolve(start);
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(d, "package.json")) && existsSync(join(d, "migrations"))) return d;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}

export function packageRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.OCL_HOME?.trim();
  if (home) return resolve(home);
  return findRoot(dirname(fileURLToPath(import.meta.url))) ?? process.cwd();
}
