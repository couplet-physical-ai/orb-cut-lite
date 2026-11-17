// Bundle the Node server (server/index.ts, server/migrate.ts) to dist/server with esbuild.
// npm packages stay external (resolved from node_modules at runtime); our own code (server/,
// shared/) is bundled. Output is platform-neutral: no absolute paths are baked in; the server
// finds dist/web and migrations/ relative to its own file (see server/config.ts).
import { build } from "esbuild";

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
  banner: { js: "// orb-cut-lite server bundle (scripts/build-server.mjs)" },
});
