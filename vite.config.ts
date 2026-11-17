/**
 * The SPA: web/ (Svelte 5) -> dist/web. In dev (`npm run dev`) Vite serves the SPA and proxies the
 * API, the collab WebSocket and /mcp to the Node server (`PORT`, default 8000).
 */
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const api = `http://127.0.0.1:${process.env.PORT || 8000}`;

export default defineConfig({
  root: "web",
  publicDir: "public",
  // the root is web/, so point the plugin at the repo-level svelte.config.js
  plugins: [svelte({ configFile: fileURLToPath(new URL("./svelte.config.js", import.meta.url)) })],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: Number(process.env.VITE_PORT || 5173),
    strictPort: true,
    proxy: {
      "/api": { target: api, changeOrigin: false },
      "/preview": { target: api, changeOrigin: false },
      "/mcp": { target: api, changeOrigin: false },
      "/collab": { target: api.replace(/^http/, "ws"), ws: true },
    },
  },
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 4000,
  },
});
