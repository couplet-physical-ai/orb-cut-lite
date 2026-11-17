/**
 * What every command gets: I/O, the resolved server and identity, a lazily built API client, and
 * small shared helpers (cut lookup by id / prefix / URL / name, opening the browser, reading a
 * secret without echo).
 */
import { spawn } from "node:child_process";
import type { CutSummary } from "../shared/protocol/cuts";
import { authHeaders, loadConfig, resolveIdentity, resolveServerUrl, saveConfig, type ConfigData, type Identity } from "./config";
import { Api, CliError } from "./http";
import { Out, type Io } from "./output";

export interface GlobalFlags {
  url?: string;
  as?: string;
  json: boolean;
}

export class Ctx {
  readonly out: Out;
  private cfg: ConfigData | null = null;
  private _api: Api | null = null;
  private _url: string | null = null;

  constructor(
    readonly io: Io,
    readonly flags: GlobalFlags,
    /** tests swap fetch */
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.out = new Out(io, flags.json);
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
    this._api ??= new Api(this.url, authHeaders(this.identity), this.fetchImpl);
    return this._api;
  }

  /** a fresh client with explicit auth (login verifies a key before saving it) */
  apiWith(headers: Record<string, string>): Api {
    return new Api(this.url, headers, this.fetchImpl);
  }

  /** open a URL in the default browser (`$BROWSER` wins); never fails the command */
  async open(url: string): Promise<boolean> {
    if (this.env.OCL_NO_OPEN === "1") return false;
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

// ---------------------------------------------------------------- cuts

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(s: string): boolean {
  return UUID.test(s);
}

/** a cut id from a URL like https://…/c/<uuid> (or /w/… is a render, not a cut) */
export function cutIdFromUrl(s: string): string | null {
  const m = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i.exec(s);
  return m ? m[1].toLowerCase() : null;
}

/**
 * CUT as people type it: a UUID, a cut URL, a unique id prefix (4+ characters) or an exact name
 * (case-insensitive) among the cuts the caller can open.
 */
export async function resolveCut(ctx: Ctx, ref: string | undefined): Promise<{ id: string; name: string | null }> {
  const r = (ref ?? "").trim();
  if (!r) throw new CliError("Which cut? Pass its id, a unique id prefix, its URL or its exact name (`ocl ls` lists them).", 2);
  if (isUuid(r)) return { id: r.toLowerCase(), name: null };
  const fromUrl = cutIdFromUrl(r);
  if (fromUrl) return { id: fromUrl, name: null };
  const cuts = await ctx.api.get<CutSummary[]>("/api/cuts", { scope: "all" });
  if (/^[0-9a-f-]{4,}$/i.test(r)) {
    const byPrefix = cuts.filter((c) => c.id.startsWith(r.toLowerCase()));
    if (byPrefix.length === 1) return { id: byPrefix[0].id, name: byPrefix[0].name };
    if (byPrefix.length > 1) throw new CliError(`“${r}” matches ${byPrefix.length} cuts; use more of the id:\n${byPrefix.map((c) => `  ${c.id}  ${c.name}`).join("\n")}`);
  }
  const byName = cuts.filter((c) => c.name.trim().toLowerCase() === r.toLowerCase());
  if (byName.length === 1) return { id: byName[0].id, name: byName[0].name };
  if (byName.length > 1) throw new CliError(`${byName.length} cuts are named “${r}”; use the id:\n${byName.map((c) => `  ${c.id}  (${c.owner.email}, updated ${c.updated_at})`).join("\n")}`);
  const near = cuts.filter((c) => c.name.toLowerCase().includes(r.toLowerCase())).slice(0, 5);
  const hint = near.length ? ` Did you mean:\n${near.map((c) => `  ${c.id}  ${c.name}`).join("\n")}` : " (`ocl ls` lists them)";
  throw new CliError(`No cut is named or has an id starting with “${r}” on ${ctx.url}.${hint}`);
}

export function cutUrl(ctx: Ctx, id: string): string {
  return `${ctx.url}/c/${id}`;
}

// ---------------------------------------------------------------- input

/** everything on stdin (for `-` arguments and piped keys) */
export async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * A secret from the terminal without echo (raw mode; Enter ends it, Ctrl-C aborts), or the first
 * line of stdin when it is not a terminal.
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
        if (ch === "\u0003") return done(new CliError("Cancelled.", 130));
        if (ch === "\u0004") return done();
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}
