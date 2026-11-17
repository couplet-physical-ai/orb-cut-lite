/**
 * Unit tests for shared/, server/ and web/ (tests/**). Node environment by default; a web test
 * that needs a DOM opts in with a `// @vitest-environment happy-dom` comment. Tests that need
 * Postgres skip themselves when DATABASE_URL is unset.
 */
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [svelte()],
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
  },
});
