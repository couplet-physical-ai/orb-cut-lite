/** login, logout, mcp: personal keys and agent configuration. */
import type { Me } from "../../shared/protocol/cuts";
import { looksLikeApiKey } from "../../shared/protocol/keys";
import { KEY_ENV, mcpSnippets } from "../../web/lib/mcp-snippets";
import { bool, type Command } from "../command";
import { DEFAULT_URL, envKey, keyHint } from "../config";
import { readSecret, type Ctx } from "../context";
import { CliError, UsageError } from "../http";
import { readAll } from "../values";

/** the key to log in with: the environment, piped stdin, or a prompt on a terminal (never otherwise) */
async function keyFrom(ctx: Ctx, keysUrl: string, noOpen: boolean): Promise<{ key: string; from: string }> {
  const env = envKey(ctx.env);
  if (env) return { key: env.key, from: env.env };
  const stdin = ctx.io.stdin;
  if (!stdin.isTTY) {
    const text = await Promise.race([readAll(stdin), new Promise<string>((r) => setTimeout(() => r(""), 30_000).unref())]);
    return { key: (text.split(/\r?\n/).find((l) => l.trim()) ?? "").trim(), from: "stdin" };
  }
  ctx.out.info(`Create a personal key at ${ctx.out.ec.bold(keysUrl)}`);
  ctx.out.info("(Create key, then copy it), and paste it here. It won't be shown.");
  if (!noOpen) await ctx.open(keysUrl);
  return { key: await readSecret(ctx, "Key: "), from: "prompt" };
}

export const login: Command = {
  name: "login",
  async run(ctx, args) {
    const keysUrl = `${ctx.url}/settings/keys`;
    const { key, from } = await keyFrom(ctx, keysUrl, bool(args, "no-open"));
    if (!key) throw new UsageError(`No key given. Create one at ${keysUrl}, then pipe it (pbpaste | ocl login) or set OCL_KEY.`, "`ocl login` never prompts without a terminal: give the key on stdin or in OCL_KEY.");
    if (!looksLikeApiKey(key)) throw new UsageError(`That isn't an Orb Cut Lite key${from === "stdin" || from === "prompt" ? "" : ` (${from})`}: keys start with ocl_ and are 44 characters long.`, `Copy it again from ${keysUrl}.`);
    const me = await ctx
      .apiWith({ authorization: `Bearer ${key}` })
      .get<Me>("/api/me")
      .catch((err: unknown) => {
        if (err instanceof CliError && (err.code === "unauthenticated" || err.details?.reason === "sso_edge")) throw new CliError(`${ctx.url} did not accept that key (revoked, mistyped, or made on another server). Nothing was saved.`, { code: "unauthenticated", hint: `Make a new key at ${keysUrl}.` });
        throw err;
      });
    const cfg = ctx.config;
    const servers = { ...(cfg.servers ?? {}) };
    servers[ctx.url] = { ...servers[ctx.url], key, email: me.email, name: me.name, saved_at: new Date().toISOString() };
    const next = { ...cfg, servers, ...(bool(args, "default") ? { url: ctx.url } : {}) };
    const where = ctx.saveConfig(next);
    if (ctx.flags.json) return void ctx.out.json({ url: ctx.url, email: me.email, name: me.name, saved_to: where });
    ctx.out.line(`Signed in to ${ctx.url} as ${me.name} <${me.email}> (key ${keyHint(key)}).`);
    const shadow = envKey(ctx.env);
    ctx.out.info(ctx.out.ec.dim(`Saved to ${where}.${shadow && from !== shadow.env ? ` Note: ${shadow.env} is set and wins over the saved key.` : ""}`));
  },
};

export const logout: Command = {
  name: "logout",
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
      delete rest.registry_version;
      if (Object.keys(rest).length) servers[url] = rest;
      else delete servers[url];
      removed++;
    }
    if (removed) ctx.saveConfig({ ...cfg, servers });
    if (ctx.flags.json) return void ctx.out.json({ removed });
    if (!removed) return void ctx.out.line(bool(args, "all") ? "No saved keys." : `No saved key for ${ctx.url}.`);
    ctx.out.line(`Forgot ${removed === 1 ? "the key" : `${removed} keys`}.`);
    ctx.out.info(ctx.out.ec.dim(`A key keeps working until you revoke it at ${bool(args, "all") ? "<server>" : ctx.url}/settings/keys.`));
  },
};

export const mcp: Command = {
  name: "mcp",
  async run(ctx) {
    const id = ctx.identity;
    const key = id.kind === "key" ? id.key : null;
    const url = `${ctx.url}/mcp`;
    const snippets = mcpSnippets(key, url);
    if (ctx.flags.json) {
      const s = Object.fromEntries(snippets.map((x) => [x.id, x.code]));
      return void ctx.out.json({ url, name: "orb-cut-lite", key_env: KEY_ENV, has_key: !!key, ...s });
    }
    if (!key) ctx.out.warn(`no saved key for ${ctx.url}: run \`ocl login${ctx.url === DEFAULT_URL ? "" : ` --url ${ctx.url}`}\` first (shown with a placeholder).`);
    for (const s of snippets) {
      ctx.out.line(ctx.out.c.bold(`# ${s.label}`) + ctx.out.c.dim(`  (${s.note})`));
      ctx.out.line(s.code);
      ctx.out.line();
    }
  },
};
