/** login, logout, whoami, mcp: personal keys and agent configuration. */
import type { Me } from "../../shared/protocol/cuts";
import { looksLikeApiKey } from "../../shared/protocol/keys";
import { KEY_ENV, mcpSnippets } from "../../web/lib/mcp-snippets";
import { bool, type Command } from "../command";
import { DEFAULT_URL, keyHint } from "../config";
import { readSecret } from "../context";
import { ApiError, CliError, UsageError } from "../http";

export const login: Command = {
  name: "login",
  summary: "Save a personal key (ocl_…) for the server",
  usage: "ocl login [--url URL] [--default] [--no-open]",
  details: [
    "Create a key at <server>/settings/keys, then paste it when asked (it is not echoed), or pipe it:",
    "  pbpaste | ocl login",
    "The key is checked with GET /api/me and saved, mode 0600, in ~/.config/orb-cut-lite/config.json.",
    "--default makes this server the default for every command (otherwise only --url / ORB_CUT_LITE_URL pick it).",
  ].join("\n"),
  options: {
    default: { type: "boolean", help: "use this server by default from now on" },
    "no-open": { type: "boolean", help: "don't open the keys page in the browser" },
  },
  async run(ctx, args) {
    const keysUrl = `${ctx.url}/settings/keys`;
    const interactive = !!ctx.io.stdin.isTTY;
    if (interactive) {
      ctx.out.info(`Create a personal key at ${ctx.out.ec.bold(keysUrl)}`);
      ctx.out.info("(Create key, then copy it), and paste it here. It won't be shown.");
      if (!bool(args, "no-open")) await ctx.open(keysUrl);
    }
    const key = await readSecret(ctx, "Key: ");
    if (!key) throw new UsageError(`No key given. Create one at ${keysUrl} and paste it (or pipe it: pbpaste | ocl login).`);
    if (!looksLikeApiKey(key)) throw new CliError("That isn't an Orb Cut Lite key: keys start with ocl_ and are 44 characters long.");
    const me = await ctx
      .apiWith({ authorization: `Bearer ${key}` })
      .get<Me>("/api/me")
      .catch((err: unknown) => {
        if (err instanceof ApiError && (err.status === 401 || err.code === "sso")) throw new CliError(`${ctx.url} did not accept that key (revoked, mistyped, or made on another server). Nothing was saved.`);
        throw err;
      });
    const cfg = ctx.config;
    const servers = { ...(cfg.servers ?? {}) };
    servers[ctx.url] = { ...servers[ctx.url], key, email: me.email, name: me.name, saved_at: new Date().toISOString() };
    const next = { ...cfg, servers, ...(bool(args, "default") ? { url: ctx.url } : {}) };
    const where = ctx.saveConfig(next);
    if (ctx.flags.json) return ctx.out.json({ url: ctx.url, email: me.email, name: me.name, saved_to: where });
    ctx.out.line(`Signed in to ${ctx.url} as ${me.name} <${me.email}> (key ${keyHint(key)}).`);
    ctx.out.info(ctx.out.ec.dim(`Saved to ${where}.${ctx.env.ORB_CUT_LITE_KEY ? " Note: ORB_CUT_LITE_KEY is set and wins over the saved key." : ""}`));
  },
};

export const logout: Command = {
  name: "logout",
  summary: "Forget the saved key for the server",
  usage: "ocl logout [--url URL] [--all]",
  options: { all: { type: "boolean", help: "forget every saved key" } },
  async run(ctx, args) {
    const cfg = ctx.config;
    const servers = { ...(cfg.servers ?? {}) };
    const targets = bool(args, "all") ? Object.keys(servers) : [ctx.url];
    let removed = 0;
    for (const url of targets) {
      const entry = servers[url];
      if (!entry?.key) continue;
      const rest = { ...entry };
      delete rest.key;
      delete rest.email;
      delete rest.name;
      delete rest.saved_at;
      if (Object.keys(rest).length) servers[url] = rest;
      else delete servers[url];
      removed++;
    }
    if (removed) ctx.saveConfig({ ...cfg, servers });
    if (ctx.flags.json) return ctx.out.json({ removed });
    if (!removed) return ctx.out.line(bool(args, "all") ? "No saved keys." : `No saved key for ${ctx.url}.`);
    ctx.out.line(`Forgot ${removed === 1 ? "the key" : `${removed} keys`}.`);
    ctx.out.info(ctx.out.ec.dim(`A key keeps working until you revoke it at ${bool(args, "all") ? "<server>" : ctx.url}/settings/keys.`));
  },
};

export const whoami: Command = {
  name: "whoami",
  summary: "Who the server sees you as",
  usage: "ocl whoami [--url URL] [--json]",
  json: true,
  async run(ctx) {
    const me = await ctx.api.get<Me>("/api/me");
    const id = ctx.identity;
    const via = id.kind === "key" ? `key ${keyHint(id.key)}${id.source === "env" ? " (ORB_CUT_LITE_KEY)" : ""}` : id.kind === "dev" ? `dev identity (x-dev-user)` : me.auth;
    if (ctx.flags.json) return ctx.out.json({ url: ctx.url, ...me, via: id.kind === "key" ? "key" : id.kind === "dev" ? "dev" : me.auth });
    ctx.out.line(`${me.name} <${me.email}>`);
    ctx.out.line(ctx.out.c.dim(`${ctx.url} · ${via}${me.dev ? " · dev server" : ""}`));
  },
};

export const mcp: Command = {
  name: "mcp",
  summary: "Print the MCP config for phi and Claude Code (with your saved key)",
  usage: "ocl mcp [--url URL] [--json]",
  details: "The output contains your key: don't paste it where others can read it.",
  json: true,
  async run(ctx) {
    const id = ctx.identity;
    const key = id.kind === "key" ? id.key : null;
    const url = `${ctx.url}/mcp`;
    const snippets = mcpSnippets(key, url);
    if (ctx.flags.json) {
      const s = Object.fromEntries(snippets.map((x) => [x.id, x.code]));
      return ctx.out.json({ url, name: "orb-cut-lite", key_env: KEY_ENV, has_key: !!key, ...s });
    }
    if (!key) ctx.out.warn(`no saved key for ${ctx.url}: run \`ocl login${ctx.url === DEFAULT_URL ? "" : ` --url ${ctx.url}`}\` first (shown with a placeholder).`);
    for (const s of snippets) {
      ctx.out.line(ctx.out.c.bold(`# ${s.label}`) + ctx.out.c.dim(`  (${s.note})`));
      ctx.out.line(s.code);
      ctx.out.line();
    }
  },
};
