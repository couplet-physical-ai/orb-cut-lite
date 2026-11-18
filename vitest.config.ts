/**
 * Unit tests for shared/, server/ and web/ (tests/**). Node environment by default; a web test
 * that needs a DOM opts in with a `// @vitest-environment happy-dom` comment. Tests that need
 * Postgres skip themselves when DATABASE_URL is unset.
 *
 * Time budgets scale on CI. Roadrunner's npm lane shares a VM with other workflows (10 on 16
 * vCPU); pipeline #4 (2026-11-17) measured lint 17 s / typecheck 31 s against ~5 / ~10 s locally,
 * the suite 437 s with 39% of it transforming, and media-api.test.ts 77 s against 12 s on a 2-CPU
 * devbox with 6 busy loops. A test there must fail on a hang, not on a slow box, so when `CI` is
 * set (ci-dagger sets CI=true) every budget is TIME_FACTOR times the local one: the per-test and
 * per-hook timeouts here, and the waits in the tests that read `OCL_TEST_TIME_FACTOR`
 * (tests/time.ts). Set OCL_TEST_TIME_FACTOR to override it.
 */
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vitest/config";

const ci = !!process.env.CI && !/^(0|false)$/i.test(process.env.CI);
const TIME_FACTOR = Number(process.env.OCL_TEST_TIME_FACTOR) > 0 ? Number(process.env.OCL_TEST_TIME_FACTOR) : ci ? 3 : 1;

export default defineConfig({
  plugins: [svelte()],
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000 * TIME_FACTOR,
    hookTimeout: 10_000 * TIME_FACTOR,
    // BINGO_API_KEY: never the developer's real key (their shell may export one): tests that want
    // Bingo point BINGO_API_KEY / BINGO_URL at a local fake themselves
    env: { OCL_TEST_TIME_FACTOR: String(TIME_FACTOR), BINGO_API_KEY: "" },
  },
});
