// Bundle the Node server (server/index.ts, server/migrate.ts) to dist/server with esbuild.
// npm packages stay external (resolved from node_modules at runtime); our own code (server/,
// shared/) is bundled. Output is platform-neutral: no absolute paths are baked in; the server
// finds dist/web and migrations/ relative to its own file (see server/config.ts).
import { readFileSync } from "node:fs";
import { build } from "esbuild";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

await build({
  entryPoints: { index: "server/index.ts", migrate: "server/migrate.ts" },
  outdir: "dist/server",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  sourcemap: "linked",
  sourcesContent: false,
  legalComments: "none",
  logLevel: "info",
  // The deployed server runs `node dist/server/index.js` (no npm_package_version), so bake it in.
  define: { __OCL_SERVER_VERSION__: JSON.stringify(version) },
  banner: { js: "// orb-cut-lite server bundle (scripts/build-server.mjs)" },
});
