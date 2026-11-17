/**
 * A local directory of files kept by least-recent use under a byte cap (media pulled from S3 for
 * renders, frames and thumbs; generated filmstrip thumbs). A file in use is pinned (`acquire` ->
 * `release`) and never evicted; a file being made is shared by every caller that wants it.
 * Files are named by their key (URL-encoded, flat); what is on disk at start is indexed again.
 */
import { createReadStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pidAlive } from "./util";

export interface CachedFile {
  path: string;
  size: number;
  /** unpin (idempotent) */
  release(): void;
}

interface Entry {
  path: string;
  size: number;
  used: number;
  pins: number;
}

export class FileCache {
  private entries = new Map<string, Entry>();
  private making = new Map<string, Promise<Entry>>();
  private total = 0;
  private ready: Promise<void> | null = null;
  private tick = 0;

  constructor(
    readonly dir: string,
    readonly capBytes: number,
  ) {}

  /** bytes held now */
  get bytes(): number {
    return this.total;
  }

  get count(): number {
    return this.entries.size;
  }

  pathOf(key: string): string {
    return join(this.dir, encodeURIComponent(key));
  }

  private async init(): Promise<void> {
    this.ready ??= (async () => {
      await mkdir(this.dir, { recursive: true });
      for (const name of await readdir(this.dir)) {
        const p = join(this.dir, name);
        if (name.endsWith(".part")) {
          // `<key>.<pid>.<n>.part`: left by a process that is gone, or being written by a live one
          const pid = Number(name.split(".").at(-3));
          if (!pidAlive(pid)) await rm(p, { force: true });
          continue;
        }
        try {
          const s = await stat(p);
          if (!s.isFile()) continue;
          const key = decodeURIComponent(name);
          this.entries.set(key, { path: p, size: s.size, used: s.mtimeMs, pins: 0 });
          this.total += s.size;
        } catch {
          /* raced away */
        }
      }
      // a lowered cap (MEDIA_CACHE_BYTES / THUMB_CACHE_BYTES) applies to what is already on disk
      await this.evict(0);
    })();
    return this.ready;
  }

  /** the file for `key` if it is cached (pinned; release it), else null */
  async peek(key: string): Promise<CachedFile | null> {
    await this.init();
    const e = this.entries.get(key);
    return e ? this.pin(e) : null;
  }

  /**
   * The cached file for `key`, made with `make(tmpPath)` when missing (`sizeHint`: bytes it will
   * take, so room is made first). Pinned until `release()`.
   */
  async acquire(key: string, make: (tmpPath: string) => Promise<void>, sizeHint = 0): Promise<CachedFile> {
    await this.init();
    const have = this.entries.get(key);
    if (have) return this.pin(have);
    let p = this.making.get(key);
    if (!p) {
      p = this.make(key, make, sizeHint).finally(() => this.making.delete(key));
      this.making.set(key, p);
    }
    return this.pin(await p);
  }

  private async make(key: string, make: (tmpPath: string) => Promise<void>, sizeHint: number): Promise<Entry> {
    await this.evict(sizeHint);
    const path = this.pathOf(key);
    const tmp = `${path}.${process.pid}.${(++this.tick).toString(36)}.part`;
    try {
      await make(tmp);
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    const size = (await stat(path)).size;
    const e: Entry = { path, size, used: Date.now(), pins: 0 };
    const old = this.entries.get(key);
    if (old) this.total -= old.size;
    this.entries.set(key, e);
    this.total += size;
    await this.evict(0);
    return e;
  }

  private pin(e: Entry): CachedFile {
    e.pins++;
    e.used = Date.now() + ++this.tick / 1e6;
    let released = false;
    return {
      path: e.path,
      size: e.size,
      release: () => {
        if (released) return;
        released = true;
        e.pins = Math.max(0, e.pins - 1);
      },
    };
  }

  /** drop least-recently-used unpinned files until `extra` more bytes fit under the cap */
  private async evict(extra: number): Promise<void> {
    if (this.total + extra <= this.capBytes) return;
    const victims = [...this.entries.entries()].filter(([, e]) => e.pins === 0).sort((a, b) => a[1].used - b[1].used);
    for (const [key, e] of victims) {
      if (this.total + extra <= this.capBytes) break;
      this.entries.delete(key);
      this.total -= e.size;
      await rm(e.path, { force: true });
    }
  }

  /** forget and delete every key starting with `prefix` that is not in use (a deleted media) */
  async dropPrefix(prefix: string): Promise<void> {
    await this.init();
    for (const [key, e] of [...this.entries]) {
      if (!key.startsWith(prefix) || e.pins > 0) continue;
      this.entries.delete(key);
      this.total -= e.size;
      await rm(e.path, { force: true });
    }
  }

  /** read a pinned file as a stream (helper for responses) */
  static stream(f: CachedFile) {
    const s = createReadStream(f.path);
    s.on("close", () => f.release());
    return s;
  }
}
