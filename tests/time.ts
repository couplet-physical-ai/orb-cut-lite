/**
 * Wait budgets for slow machines. vitest.config.ts sets OCL_TEST_TIME_FACTOR (3 on CI, else 1):
 * Roadrunner's shared runner was measured 5-25x slower than a laptop (pipeline #4, 2026-11-17).
 * Scale every "this must happen within N ms" budget with `budget(N)`, so a test fails on a hang,
 * not on a slow box. Never scale a lower bound or a "must NOT have happened yet" window.
 */
export const TIME_FACTOR = Number(process.env.OCL_TEST_TIME_FACTOR) > 0 ? Number(process.env.OCL_TEST_TIME_FACTOR) : 1;

/** `ms` scaled for this machine (an upper bound for something that must happen) */
export const budget = (ms: number): number => Math.round(ms * TIME_FACTOR);
