/**
 * What every command gets: I/O, the global flags, the resolved server and identity, lazily built
 * API and MCP clients, the current cut (`ocl use`), and small shared helpers (confirmations,
 * opening the browser, reading a secret without echo, the newer-server notice).
 */
import { spawn } from "node:child_process";
import { REGISTRY_VERSION } from "../shared/capabilities/index";
import type { Globals } from "./argv";
import { authHeaders, loadConfig, resolveIdentity, resolveServerUrl, saveConfig, type ConfigData, type Identity } from "./config";
import { Api, CliError, UsageError } from "./http";
import { McpClient } from "./mcp";
import { Out, type Io } from "./output";
import { Inputs, readAll } from "./values";

export { readAll };

export class Ctx {
  readonly out: Out;
  readonly inputs: Inputs;
  private cfg: ConfigData | null = null;
  private _api: Api | null = null;
  private _mcp: McpClient | null = null;
  private _url: string | null = null;
  private noticed = false;

  constructor(
    readonly io: Io,
    readonly flags: Globals,
    /** tests swap fetch */
    readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.out = new Out(io, flags.json, flags.quiet);
    this.inputs = new Inputs(io.cwd, io.stdin, io.env);
  }

  get env(): NodeJS.ProcessEnv {
    return this.io.env;
  }

  get config(): ConfigData {
    this.cfg ??= loadConfig(this.env);
    return this.cfg;
  }

  saveConfig(next: ConfigData): string {
    this.cfg = next;
    return saveConfig(next, this.env);
  }

  /** the server origin this run talks to */
  get url(): string {
    this._url ??= resolveServerUrl(this.flags.url, this.env, this.config);
    return this._url;
  }

  get identity(): Identity {
    return resolveIdentity(this.url, this.flags.as, this.env, this.config);
  }

  get api(): Api {
    if (!this._api) {
      this._api = new Api(this.url, authHeaders(this.identity), this.fetchImpl);
      this._api.onResponse = (h) => this.serverRegistry(h.get("x-ocl-registry-version"));
    }
    return this._api;
  }

  get mcp(): McpClient {
    this._mcp ??= new McpClient(this.api);
    return this._mcp;
  }

  /** a fresh client with explicit auth (login verifies a key before saving it) */
  apiWith(headers: Record<string, string>): Api {
    return new Api(this.url, headers, this.fetchImpl);
  }

  /** a person at a terminal (stdin and stdout both terminals, no --json): prompts are allowed */
  get interactive(): boolean {
    return !!this.io.stdin.isTTY && !!this.io.stdout.isTTY && !!this.io.stderr.isTTY && !this.flags.json;
  }

  // ---------------------------------------------------------------- cut context

  /** the current cut for this server (`OCL_CUT`, else `ocl use`), and where it came from */
  currentCut(): { cut: string; source: "env" | "config" } | null {
    const env = this.env.OCL_CUT?.trim();
    if (env) return { cut: env, source: "env" };
    const saved = this.config.cuts?.[this.url];
    return saved ? { cut: saved, source: "config" } : null;
  }

  /** the cut a command works on when none was given (exit 2 when there is none) */
  needCut(command: string): string {
    const c = this.currentCut();
    if (c) return c.cut;
    throw new UsageError(`Which cut? ${command} needs one: give CUT (an id, id prefix, link or exact name) or --cut.`, "`ocl use CUT` sets the current cut for later commands (or set OCL_CUT); `ocl ls` lists your cuts.");
  }

  setCurrentCut(id: string | null): string {
    const cfg = this.config;
    const cuts = { ...(cfg.cuts ?? {}) };
    if (id) cuts[this.url] = id;
    else delete cuts[this.url];
    const next: ConfigData = { ...cfg, cuts };
    if (!Object.keys(cuts).length) delete next.cuts;
    return this.saveConfig(next);
  }

  // ---------------------------------------------------------------- registry version

  /** remember the server's registry version; warn once (terminal only) when it is newer than ours */
  serverRegistry(v: unknown): void {
    const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null;
    if (n === null) return;
    try {
      const entry = this.config.servers?.[this.url];
      if (entry?.registry_version !== n) {
        const servers = { ...(this.config.servers ?? {}) };
        servers[this.url] = { ...(entry ?? {}), registry_version: n };
        this.saveConfig({ ...this.config, servers });
      }
    } catch {}
    this.noticeIfNewer(n);
  }

  noticeIfNewer(n: number | undefined): void {
    if (this.noticed || n === undefined || n <= REGISTRY_VERSION) return;
    this.noticed = true;
    this.out.note(this.out.ec.dim(`note: ${new URL(this.url).host} has newer tools than this ocl (registry ${n} > ${REGISTRY_VERSION}). Update ocl (brew upgrade orb-cut-lite); \`ocl tools\` lists what's new, \`ocl call TOOL '{…}'\` reaches any of them.`));
  }

  /** the notice from the saved version, before any request answers */
  noticeFromConfig(): void {
    try {
      this.noticeIfNewer(this.config.servers?.[this.url]?.registry_version);
    } catch {}
  }

  // ---------------------------------------------------------------- prompts

  /**
   * A destructive step: `--yes` goes ahead; at a terminal, ask (y/N); otherwise refuse (exit 2)
   * with the hint to pass --yes. Never prompts without a TTY.
   */
  async confirm(question: string, command: string): Promise<void> {
    if (this.flags.yes) return;
    if (!this.interactive) throw new UsageError(`${command} needs --yes to ${question.replace(/\?$/, "")} (no terminal to ask on).`, "Pass --yes (-y) to confirm; add --dry-run first where the command has it to see what would change.", { needs: "--yes" });
    this.io.stderr.write(`${question} [y/N] `);
    const answer = await readLine(this.io.stdin);
    if (!/^y(es)?$/i.test(answer.trim())) throw new CliError("Cancelled: nothing was changed.", { code: "invalid_input", exit: 130 });
  }

  /** open a URL in the default browser (`$BROWSER` wins); never fails the command; never without a terminal */
  async open(url: string): Promise<boolean> {
    if (this.env.OCL_NO_OPEN === "1" || !this.io.stdout.isTTY) return false;
    const browser = this.env.BROWSER?.trim();
    const [cmd, args] = browser
      ? [browser, [url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : process.platform === "win32"
          ? ["cmd", ["/c", "start", "", url]]
          : ["xdg-open", [url]];
    return new Promise<boolean>((resolve) => {
      try {
        const child = spawn(cmd, args, { stdio: "ignore", detached: true });
        child.on("error", () => resolve(false));
        child.on("spawn", () => {
          child.unref();
          resolve(true);
        });
      } catch {
        resolve(false);
      }
    });
  }
}

/** one line from a stream (a terminal answer) */
function readLine(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve) => {
    let buf = "";
    const onData = (c: Buffer | string) => {
      buf += c.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        stream.off("data", onData);
        stream.pause();
        resolve(buf.slice(0, nl));
      }
    };
    stream.on("data", onData);
    stream.once("end", () => resolve(buf));
    stream.resume();
  });
}

/** a cut id from a URL like https://…/c/<uuid> */
export function cutIdFromUrl(s: string): string | null {
  const m = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i.exec(s);
  return m ? m[1].toLowerCase() : null;
}

export function cutUrl(ctx: Ctx, id: string): string {
  return `${ctx.url}/c/${id}`;
}

/**
 * A secret from the terminal without echo (raw mode; Enter ends it, Ctrl-C aborts), or the first
 * line of stdin when it is not a terminal (never a prompt then).
 */
export async function readSecret(ctx: Ctx, prompt: string): Promise<string> {
  const stdin = ctx.io.stdin;
  if (!stdin.isTTY || !stdin.setRawMode) {
    const text = await readAll(stdin);
    return (text.split(/\r?\n/).find((l) => l.trim()) ?? "").trim();
  }
  ctx.io.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise<string>((resolve, reject) => {
    let value = "";
    const done = (err?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode?.(false);
      stdin.pause();
      ctx.io.stderr.write("\n");
      if (err) reject(err);
      else resolve(value.trim());
    };
    const onData = (buf: Buffer | string) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new CliError("Cancelled.", { code: "invalid_input", exit: 130 }));
        if (ch === "\u0004") return done();
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}
