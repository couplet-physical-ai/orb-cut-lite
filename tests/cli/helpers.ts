/**
 * Test helpers for the CLI: the mock Orb Cut Lite (./mock-mcp.ts: MCP from the registry, signed
 * transfers), captured stdio with optional fake terminals, and a throwaway HOME / config dir
 * (never ~/.config/orb-cut-lite).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { main } from "../../cli/main";
import type { InStream, Io } from "../../cli/output";

export * from "./mock-mcp";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout as bytes (images written to `-o -`) */
  raw: Buffer;
}

class Capture extends Writable {
  chunks: Buffer[] = [];
  isTTY?: boolean;
  columns = 100;
  constructor(tty = false) {
    super();
    if (tty) this.isTTY = true;
  }
  _write(chunk: Buffer | string, _enc: BufferEncoding, cb: () => void): void {
    this.chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    cb();
  }
  get buf(): Buffer {
    return Buffer.concat(this.chunks);
  }
  get text(): string {
    return this.buf.toString("utf8");
  }
}

export interface RunOptions {
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  /** pretend stdin/stdout/stderr are terminals */
  tty?: boolean;
  /** answer for a prompt on a fake terminal */
  answer?: string;
}

export interface Sandbox {
  dir: string;
  env: NodeJS.ProcessEnv;
  run(args: string[], opts?: RunOptions): Promise<RunResult>;
  cleanup(): void;
}

/** a temp HOME/config dir and a runner for `ocl …` with captured output (stdin: a string, not a TTY) */
export function sandbox(base: NodeJS.ProcessEnv = {}): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "ocl-cli-test-"));
  const env: NodeJS.ProcessEnv = { HOME: dir, OCL_CONFIG_DIR: join(dir, "config"), OCL_NO_OPEN: "1", NO_COLOR: "1", PATH: process.env.PATH, ...base };
  return {
    dir,
    env,
    async run(args, opts = {}) {
      const stdout = new Capture(opts.tty);
      const stderr = new Capture(opts.tty);
      const stdin = new PassThrough() as unknown as InStream;
      if (opts.tty) {
        (stdin as { isTTY?: boolean }).isTTY = true;
        if (opts.answer !== undefined) setTimeout(() => (stdin as unknown as PassThrough).write(`${opts.answer}\n`), 20);
      } else (stdin as unknown as PassThrough).end(opts.stdin ?? "");
      const io: Io = { stdout, stderr, stdin, env: { ...env, ...opts.env }, cwd: dir };
      const code = await main(args, io);
      // the CLI's promise: with --json, stdout is exactly ONE JSON document, failures included
      if (args.includes("--json") && !args.includes("--help") && !args.includes("-h")) {
        try {
          JSON.parse(stdout.text);
        } catch {
          throw new Error(`ocl ${args.join(" ")} --json printed something that is not one JSON document (exit ${code}):\n${stdout.text.slice(0, 2000)}`);
        }
      }
      return { code, stdout: stdout.text, stderr: stderr.text, raw: stdout.buf };
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
