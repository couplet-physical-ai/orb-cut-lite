/**
 * Terminal I/O for the CLI: results go to stdout (or one JSON document with --json), status,
 * progress and errors to stderr, so `ocl ls --json | jq` and `ocl export … > log` stay clean.
 * Progress, spinners and colour only on a terminal (stderr), never with --json or --quiet;
 * `NO_COLOR` turns colour off. --quiet prints nothing but errors (and the --json result).
 */
import type { Readable, Writable } from "node:stream";

export type OutStream = Writable & { isTTY?: boolean; columns?: number };
export type InStream = Readable & { isTTY?: boolean; setRawMode?: (on: boolean) => unknown };

export interface Io {
  stdout: OutStream;
  stderr: OutStream;
  stdin: InStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export function processIo(): Io {
  return { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin as InStream, env: process.env, cwd: process.cwd() };
}

type Paint = (s: string) => string;

export interface Colors {
  bold: Paint;
  dim: Paint;
  red: Paint;
  green: Paint;
  yellow: Paint;
  cyan: Paint;
}

function colors(on: boolean): Colors {
  const wrap = (a: number, b: number): Paint => (on ? (s) => `\x1b[${a}m${s}\x1b[${b}m` : (s) => s);
  return { bold: wrap(1, 22), dim: wrap(2, 22), red: wrap(31, 39), green: wrap(32, 39), yellow: wrap(33, 39), cyan: wrap(36, 39) };
}

export class Out {
  /** colours for stdout */
  readonly c: Colors;
  /** colours for stderr */
  readonly ec: Colors;

  constructor(
    readonly io: Io,
    readonly asJson: boolean,
    readonly quiet = false,
  ) {
    const noColor = !!io.env.NO_COLOR || io.env.TERM === "dumb";
    this.c = colors(!noColor && !!io.stdout.isTTY);
    this.ec = colors(!noColor && !!io.stderr.isTTY);
  }

  /** a result line on stdout (not with --quiet) */
  line(s = ""): void {
    if (this.quiet) return;
    this.io.stdout.write(`${s}\n`);
  }

  /** raw result text on stdout (not with --quiet) */
  write(s: string): void {
    if (this.quiet) return;
    this.io.stdout.write(s);
  }

  /** the result as JSON on stdout (also with --quiet) */
  json(v: unknown): void {
    this.io.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
  }

  /** a status line on stderr (never mixed into results; not with --quiet) */
  info(s = ""): void {
    if (this.quiet) return;
    this.io.stderr.write(`${s}\n`);
  }

  /** a status line on stderr only for people at a terminal (never with --json / --quiet) */
  note(s: string): void {
    if (this.quiet || this.asJson || !this.tty) return;
    this.io.stderr.write(`${s}\n`);
  }

  warn(s: string): void {
    if (this.quiet) return;
    // on a terminal a progress line may be drawn: start clean
    this.io.stderr.write(`${this.tty ? "\r\x1b[2K" : ""}${this.ec.yellow("warning:")} ${s}\n`);
  }

  /** an error line on stderr (always) */
  error(s: string): void {
    this.io.stderr.write(`${s}\n`);
  }

  get tty(): boolean {
    return !!this.io.stderr.isTTY;
  }

  /** progress is drawn only on a terminal, never with --json / --quiet */
  get showProgress(): boolean {
    return this.tty && !this.asJson && !this.quiet;
  }

  progress(label: string): Progress {
    return new Progress(this, label, this.showProgress);
  }
}

// ---------------------------------------------------------------- formatting

export function bytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "?";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** frames at fps -> "1:05.2" / "0:08.0" */
export function clock(frames: number | null | undefined, fps: number | null | undefined): string {
  if (frames == null || !fps) return "-";
  const s = frames / fps;
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${m}:${rest < 10 ? "0" : ""}${rest.toFixed(1)}`;
}

/** an ISO time -> "3 min ago" / "2 h ago" / "4 d ago" / "2026-10-01" */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "-";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "-";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.round(s / 86400)} d ago`;
  return new Date(t).toISOString().slice(0, 10);
}

/** visible width of a string without ANSI codes */
function width(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

/** left-aligned columns, two spaces apart; the last column is never padded */
export function table(rows: string[][], header?: string[]): string[] {
  const all = header ? [header, ...rows] : rows;
  if (!all.length) return [];
  const n = Math.max(...all.map((r) => r.length));
  const w = Array.from({ length: n }, (_, i) => Math.max(...all.map((r) => width(r[i] ?? ""))));
  return all.map((r) =>
    r
      .map((cell, i) => (i === r.length - 1 ? cell : cell + " ".repeat(w[i] - width(cell))))
      .join("  ")
      .trimEnd(),
  );
}

export function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s;
}

// ---------------------------------------------------------------- progress

/** One progress line, redrawn in place on a terminal; silent otherwise (`on` false). */
export class Progress {
  private lastDraw = 0;
  private started = Date.now();
  private drawn = false;

  constructor(
    private readonly out: Out,
    private label: string,
    private readonly on = true,
  ) {}

  setLabel(label: string): void {
    this.label = label;
  }

  /** done/total bytes (or units); total 0 = unknown */
  update(done: number, total: number, unit: "bytes" | "count" = "bytes", force = false): void {
    if (!this.on) return;
    const now = Date.now();
    const pct = total > 0 ? Math.min(100, Math.floor((100 * done) / total)) : null;
    if (!force && now - this.lastDraw < 100) return;
    this.lastDraw = now;
    const secs = Math.max(0.001, (now - this.started) / 1000);
    const amount = unit === "bytes" ? `${bytes(done)}${total ? ` / ${bytes(total)}` : ""}  ${bytes(done / secs)}/s` : `${done}${total ? ` / ${total}` : ""}`;
    const bar = pct === null ? "" : `${bar20(pct)} ${String(pct).padStart(3)}%  `;
    this.out.io.stderr.write(`\r\x1b[2K${this.label}  ${bar}${amount}`);
    this.drawn = true;
  }

  /** a free-form status (render steps) */
  status(text: string): void {
    if (!this.on) return;
    this.out.io.stderr.write(`\r\x1b[2K${this.label}  ${text}`);
    this.drawn = true;
  }

  /** end the line (the next output starts on a fresh line); `final` is a status line for people at a terminal */
  done(final?: string): void {
    if (this.on && this.drawn) this.out.io.stderr.write(`\r\x1b[2K`);
    if (final && this.on) this.out.info(final);
    this.drawn = false;
  }
}

function bar20(pct: number): string {
  const n = Math.round(pct / 5);
  return `[${"#".repeat(n)}${".".repeat(20 - n)}]`;
}
