/**
 * WORK_DIR: the production default is /var/tmp (never /tmp), dev/tests use $TMPDIR; startup
 * creates the tree; the caches are capped (4 GB media, 256 MB thumbs by default) and a lowered
 * cap applies to what is already on disk. No database.
 */
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const work = mkdtempSync(join(tmpdir(), "ocl-workdir-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("WORK_DIR", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("defaults to /var/tmp/orb-cut-lite in production and $TMPDIR/orb-cut-lite elsewhere; WORK_DIR wins", async () => {
    vi.stubEnv("WORK_DIR", "");
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    expect((await import("../../server/config")).config.workDir).toBe("/var/tmp/orb-cut-lite");

    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("TMPDIR", "/tmp/ocl-x");
    vi.resetModules();
    expect((await import("../../server/config")).config.workDir).toBe("/tmp/ocl-x/orb-cut-lite");

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("WORK_DIR", join(work, "explicit"));
    vi.resetModules();
    expect((await import("../../server/config")).config.workDir).toBe(join(work, "explicit"));
  });

  it("ensureWorkDirs creates tmp + the caches, and fails clearly when it cannot", async () => {
    const { ensureWorkDirs, workPaths, MEDIA_CACHE_DEFAULT_BYTES, THUMB_CACHE_DEFAULT_BYTES } = await import("../../server/workdir");
    const root = join(work, "made");
    const p = await ensureWorkDirs(root);
    expect(p).toEqual(workPaths(root));
    for (const d of [p.root, p.tmp, p.mediaCache, p.thumbCache, p.renderCache]) expect(statSync(d).isDirectory()).toBe(true);
    expect(p.renderCache).toBe(join(root, "cache", "renders"));
    // idempotent
    await ensureWorkDirs(root);
    // a file where the directory should be
    const blocked = join(work, "blocked");
    writeFileSync(blocked, "x");
    await expect(ensureWorkDirs(join(blocked, "sub"))).rejects.toThrow(/WORK_DIR .* is not usable/);
    // the caps fit a 16 GB disk shared with the app
    expect(MEDIA_CACHE_DEFAULT_BYTES).toBe(4 * 1024 ** 3);
    expect(THUMB_CACHE_DEFAULT_BYTES).toBeLessThanOrEqual(256 * 1024 ** 2);
  });

  it("the caches live under WORK_DIR with the default caps", async () => {
    vi.stubEnv("WORK_DIR", join(work, "caches"));
    vi.stubEnv("MEDIA_CACHE_BYTES", "");
    vi.stubEnv("THUMB_CACHE_BYTES", "");
    vi.resetModules();
    const { mediaCache, thumbCache } = await import("../../server/media/files");
    const { scratchRoot } = await import("../../server/media/util");
    expect(mediaCache().dir).toBe(join(work, "caches", "cache", "media"));
    expect(mediaCache().capBytes).toBe(4 * 1024 ** 3);
    expect(thumbCache().dir).toBe(join(work, "caches", "cache", "thumbs"));
    expect(thumbCache().capBytes).toBe(256 * 1024 ** 2);
    expect(scratchRoot()).toBe(join(work, "caches", "tmp"));
  });

  it("a lowered cap evicts what is already on disk at start (least recent first)", async () => {
    const { FileCache } = await import("../../server/media/filecache");
    const dir = join(work, "shrink");
    mkdirSync(dir, { recursive: true });
    for (const [i, k] of ["media/old", "media/mid", "media/new"].entries()) {
      const p = join(dir, encodeURIComponent(k));
      writeFileSync(p, Buffer.alloc(100, 1));
      const t = new Date(Date.now() - (3 - i) * 60_000);
      const { utimesSync } = await import("node:fs");
      utimesSync(p, t, t);
    }
    const cache = new FileCache(dir, 150);
    const hit = await cache.peek("media/new");
    expect(hit).not.toBeNull();
    hit!.release();
    expect(cache.bytes).toBe(100);
    expect(existsSync(join(dir, encodeURIComponent("media/old")))).toBe(false);
    expect(existsSync(join(dir, encodeURIComponent("media/mid")))).toBe(false);
  });
});
