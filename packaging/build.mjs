#!/usr/bin/env node
// Build the installable package tree of Orb Cut Lite (what the release tarball, the Homebrew
// formula and install.sh install):
//
//   node packaging/build.mjs --out DIR [--version X.Y.Z] [--commit SHA]
//
// writes DIR/orb-cut-lite-<version>/ with
//   bin/ocl, bin/orb-cut-lite   sh launchers (symlink-safe) -> node cli/ocl.mjs
//   cli/ocl.mjs                 the CLI, one self-contained ESM bundle
//   dist/server/{index,migrate}.js  the server, fully bundled (every npm dependency inside; no node_modules)
//   dist/web/                   the SPA (vite build)
//   renderer/cutrender/*.py     the Python renderer (stdlib + optional Pillow)
//   renderer/fonts/             Inter Display SemiBold + Medium (.ttf) and their OFL: the titles' font in exports
//   migrations/*.sql, scripts/install.sh, package.json, README.md, cli/README.md
//   docs/agents.md              the agent guide (`ocl guide` prints it)
//
// Pure JS + Python: one tarball for macOS (arm64, x86_64) and Linux. Nothing native is bundled:
// the optional native add-ons (pg-native, bufferutil, utf-8-validate) stay external and their
// libraries fall back to pure JS when they are absent. The repo's own dist/ is left untouched.
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinModules } from "node:module";
import { parseArgs } from "node:util";
import { build as esbuild } from "esbuild";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: { out: { type: "string" }, version: { type: "string" }, commit: { type: "string" }, quiet: { type: "boolean" } } });
if (!values.out) {
  console.error("usage: node packaging/build.mjs --out DIR [--version X.Y.Z] [--commit SHA]");
  process.exit(2);
}
const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const version = values.version ?? pkg.version;
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`bad version ${version}`);
let commit = values.commit ?? "";
if (!commit) {
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    commit = "unknown";
  }
}
const name = `orb-cut-lite-${version}`;
const stage = resolve(values.out, name);
const log = (s) => values.quiet || console.log(`build: ${s}`);

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// ---- web (vite, into the stage; the repo's dist/web is not touched)
log("web (vite build)");
const { build: viteBuild } = await import("vite");
await viteBuild({
  configFile: join(repo, "vite.config.ts"),
  root: join(repo, "web"),
  logLevel: values.quiet ? "warn" : "info",
  build: { outDir: join(stage, "dist", "web"), emptyOutDir: true },
});

// ---- server + CLI (esbuild, every dependency bundled)
// CommonJS dependencies inside an ESM bundle call require() for Node built-ins; give them one.
const requireShim = "import { createRequire as __oclCreateRequire } from 'node:module'; const require = __oclCreateRequire(import.meta.url);";
const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: false,
  legalComments: "none",
  logLevel: values.quiet ? "warning" : "info",
  // optional native add-ons: required lazily inside try/catch by pg and ws
  external: ["pg-native", "bufferutil", "utf-8-validate"],
  define: { __OCL_VERSION__: JSON.stringify(version), __OCL_SERVER_VERSION__: JSON.stringify(version) },
};
log("server bundle (esbuild)");
await esbuild({
  ...common,
  entryPoints: { index: join(repo, "server/index.ts"), migrate: join(repo, "server/migrate.ts") },
  outdir: join(stage, "dist", "server"),
  banner: { js: `// orb-cut-lite ${version} server (packaging/build.mjs; all dependencies bundled)\n${requireShim}` },
});
log("CLI bundle (esbuild)");
await esbuild({
  ...common,
  entryPoints: [join(repo, "cli/bin.ts")],
  outfile: join(stage, "cli", "ocl.mjs"),
  banner: { js: `#!/usr/bin/env node\n// orb-cut-lite ${version} CLI (packaging/build.mjs)\n${requireShim}` },
});
chmodSync(join(stage, "cli", "ocl.mjs"), 0o755);

// ---- files
log("renderer, migrations, scripts");
const copyFiles = (from, to, keep) => {
  mkdirSync(to, { recursive: true });
  for (const f of readdirSync(from)) {
    const src = join(from, f);
    if (statSync(src).isFile() && keep(f)) cpSync(src, join(to, f));
  }
};
copyFiles(join(repo, "renderer", "cutrender"), join(stage, "renderer", "cutrender"), (f) => f.endsWith(".py"));
copyFiles(join(repo, "renderer"), join(stage, "renderer"), (f) => f.endsWith(".md"));
copyFiles(join(repo, "renderer", "fonts"), join(stage, "renderer", "fonts"), (f) => /\.(ttf|otf|txt)$/.test(f));
copyFiles(join(repo, "migrations"), join(stage, "migrations"), (f) => f.endsWith(".sql"));
mkdirSync(join(stage, "scripts"), { recursive: true });
cpSync(join(repo, "scripts", "install.sh"), join(stage, "scripts", "install.sh"));
chmodSync(join(stage, "scripts", "install.sh"), 0o755);
cpSync(join(repo, "README.md"), join(stage, "README.md"));
cpSync(join(repo, "cli", "README.md"), join(stage, "cli", "README.md"));
// the agent guide `ocl guide` prints (cli/commands/tools.ts reads <root>/docs/agents.md); a tree
// without it falls back to a short built-in guide, so a missing file is a warning, not a failure
if (existsSync(join(repo, "docs", "agents.md"))) {
  mkdirSync(join(stage, "docs"), { recursive: true });
  cpSync(join(repo, "docs", "agents.md"), join(stage, "docs", "agents.md"));
} else console.warn("build: docs/agents.md is missing; `ocl guide` will print its built-in short guide");
for (const f of ["LICENSE", "LICENSE.md"]) if (existsSync(join(repo, f))) cpSync(join(repo, f), join(stage, f));

// ---- launchers: resolve symlinks (Homebrew and ~/.local/bin link here), then run the bundle
const launcher = `#!/bin/sh
# Orb Cut Lite CLI launcher (packaging/build.mjs). Runs cli/ocl.mjs with OCL_NODE, else node on PATH.
self=$0
while [ -h "$self" ]; do
  link=$(readlink "$self")
  case $link in
    /*) self=$link ;;
    *) self=$(dirname "$self")/$link ;;
  esac
done
root=$(cd "$(dirname "$self")/.." && pwd -P)
exec "\${OCL_NODE:-node}" "$root/cli/ocl.mjs" "$@"
`;
mkdirSync(join(stage, "bin"), { recursive: true });
for (const b of ["ocl", "orb-cut-lite"]) {
  writeFileSync(join(stage, "bin", b), launcher, { mode: 0o755 });
  chmodSync(join(stage, "bin", b), 0o755);
}

// ---- package.json: the root marker the server and CLI look for (package.json + migrations/)
const out = {
  name: "orb-cut-lite",
  version,
  private: true,
  description: pkg.description,
  type: "module",
  engines: pkg.engines,
  bin: { ocl: "cli/ocl.mjs", "orb-cut-lite": "cli/ocl.mjs" },
  gitHead: commit,
  homepage: "https://orb-cut-lite.apps.exowatt.com",
  repository: "github:couplet-physical-ai/orb-cut-lite",
};
writeFileSync(join(stage, "package.json"), `${JSON.stringify(out, null, 2)}\n`);

// ---- normalize: no macOS metadata files (AppleDouble `._*`, .DS_Store) and the same modes on
// every platform (dirs and executables 755, the rest 644), whatever the umask was
const normalize = (dir) => {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (f.startsWith("._") || f === ".DS_Store") {
      rmSync(p, { recursive: true, force: true });
      continue;
    }
    const s = statSync(p);
    if (s.isDirectory()) {
      chmodSync(p, 0o755);
      normalize(p);
    } else chmodSync(p, s.mode & 0o100 ? 0o755 : 0o644);
  }
};
normalize(stage);
chmodSync(stage, 0o755);

// ---- sanity: the bundles import nothing but Node built-ins and the optional add-ons (static
// imports sit at the start of a line in esbuild's output; comments quoting imports are skipped)
for (const f of [join(stage, "dist", "server", "index.js"), join(stage, "dist", "server", "migrate.js"), join(stage, "cli", "ocl.mjs")]) {
  const bare = new Set();
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const t = line.trim();
    if (t.startsWith("*") || t.startsWith("//") || t.startsWith("/*")) continue;
    const specs = [/^(?:import|export)\s.*?from\s*["']([^"']+)["'];?$/.exec(line)?.[1], /^import\s*["']([^"']+)["'];?$/.exec(line)?.[1], ...[...t.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1])];
    for (const spec of specs) {
      if (spec && !spec.startsWith("node:") && !spec.startsWith(".") && !builtinModules.includes(spec) && !common.external.includes(spec)) bare.add(spec);
    }
  }
  if (bare.size) throw new Error(`${f} still imports packages: ${[...bare].join(", ")}`);
}
log(`done: ${stage}`);
