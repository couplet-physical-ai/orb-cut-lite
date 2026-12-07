/**
 * server/render/chunks.ts: incremental export's chunk cache on disk (WORK_DIR/cache/renders/<cutId>/):
 * the per-cut directory, the RENDER_CACHE_BYTES cap (0 turns it off) and the LRU prune by mtime (the
 * renderer touches what it reuses), stale .part files and empty cut directories. No DB, no renderer.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { pruneRenderCache, RENDER_CACHE_DEFAULT_BYTES, renderCacheCap, renderCacheDir } from "../../server/render/chunks";

const root = mkdtempSync(join(tmpdir(), "ocl-chunks-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

const CUT_A = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
const CUT_B = "1b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";

function chunk(dir: string, name: string, bytes: number, ageS: number, now: number): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(bytes));
  const t = (now - ageS * 1000) / 1000;
  utimesSync(p, t, t);
  return p;
}

describe("render chunk cache", () => {
  it("RENDER_CACHE_BYTES: 2 GiB by default, 0 turns the cache off, junk falls back", () => {
    expect(RENDER_CACHE_DEFAULT_BYTES).toBe(2 * 1024 ** 3);
    expect(renderCacheCap({})).toBe(RENDER_CACHE_DEFAULT_BYTES);
    expect(renderCacheCap({ RENDER_CACHE_BYTES: "1048576" })).toBe(1048576);
    expect(renderCacheCap({ RENDER_CACHE_BYTES: "0" })).toBe(0);
    expect(renderCacheCap({ RENDER_CACHE_BYTES: "lots" })).toBe(RENDER_CACHE_DEFAULT_BYTES);
    expect(renderCacheCap({ RENDER_CACHE_BYTES: "-5" })).toBe(RENDER_CACHE_DEFAULT_BYTES);
  });

  it("one directory per cut, never outside the cache; none when the cache is off", () => {
    vi.stubEnv("RENDER_CACHE_BYTES", ""); // the default, whatever the environment running the tests says
    expect(renderCacheDir(CUT_A.toUpperCase(), root)).toBe(join(root, CUT_A));
    expect(renderCacheDir("../../etc", root)).toBeNull();
    expect(renderCacheDir("", root)).toBeNull();
    vi.stubEnv("RENDER_CACHE_BYTES", "0");
    expect(renderCacheDir(CUT_A, root)).toBeNull();
  });

  it("prunes the least recently used chunks across cuts down to the cap", async () => {
    const r = join(root, "lru");
    const now = Date.now();
    const old = chunk(join(r, CUT_A), "aa.mp4", 400, 300, now);
    const mid = chunk(join(r, CUT_B), "bb.mp4", 400, 200, now);
    const fresh = chunk(join(r, CUT_A), "cc.mp4", 400, 100, now);
    const res = await pruneRenderCache(900, r, now);
    expect(res).toEqual({ files: 2, bytes: 800, removed: 1 });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(mid) && existsSync(fresh)).toBe(true);
    // under the cap: nothing goes
    expect(await pruneRenderCache(900, r, now)).toEqual({ files: 2, bytes: 800, removed: 0 });
    // a cut whose last chunk went loses its directory
    expect(await pruneRenderCache(400, r, now)).toMatchObject({ files: 1, removed: 1 });
    expect(existsSync(join(r, CUT_B))).toBe(false);
    expect(statSync(join(r, CUT_A)).isDirectory()).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("a chunk it can't delete stays counted and the scan goes on", async () => {
    const r = join(root, "locked");
    const now = Date.now();
    const locked = chunk(join(r, CUT_A), "aa.mp4", 400, 300, now); // the oldest, in a directory it can't write
    const old = chunk(join(r, CUT_B), "bb.mp4", 400, 200, now);
    const fresh = chunk(join(r, CUT_B), "cc.mp4", 400, 100, now);
    chmodSync(join(r, CUT_A), 0o555);
    try {
      expect(await pruneRenderCache(900, r, now)).toEqual({ files: 2, bytes: 800, removed: 1 });
      expect(existsSync(locked) && existsSync(fresh)).toBe(true);
      expect(existsSync(old)).toBe(false);
    } finally {
      chmodSync(join(r, CUT_A), 0o755);
    }
  });

  it("removes a dead renderer's .part files, not a running one's", async () => {
    const r = join(root, "parts");
    const now = Date.now();
    const stale = chunk(join(r, CUT_A), "dd.mp4.123.part", 10, 2 * 3600, now);
    const live = chunk(join(r, CUT_A), "ee.mp4.456.part", 10, 5, now);
    const res = await pruneRenderCache(1 << 20, r, now);
    expect(res).toEqual({ files: 0, bytes: 0, removed: 1 });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });

  it("the MCP render result says how much was re-rendered", async () => {
    const { reusedFacts } = await import("../../server/capabilities/handlers/renders");
    expect(reusedFacts({ reused_frames: 1681, duration_frames: 1891 })).toEqual(["re-rendered 210 of 1891 frames (1681 unchanged, reused)"]);
    expect(reusedFacts({ reused_frames: 0, duration_frames: 1891 })).toEqual([]);
    expect(reusedFacts({ reused_frames: null, duration_frames: 1891 })).toEqual([]);
    expect(reusedFacts({ duration_frames: 1891 })).toEqual([]);
  });

  it("a missing cache is nothing to prune", async () => {
    expect(await pruneRenderCache(0, join(root, "nope"))).toEqual({ files: 0, bytes: 0, removed: 0 });
  });
});
