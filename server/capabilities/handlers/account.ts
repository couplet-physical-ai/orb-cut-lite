/** whoami, people_search, key_list, key_revoke */
import * as account from "../../../shared/capabilities/account";
import { CapabilityError } from "../../../shared/capabilities/errors";
import { didYouMean, nearest } from "../../../shared/capabilities/resolve";
import { REGISTRY_VERSION } from "../../../shared/capabilities";
import { MEDIA_LIMITS } from "../../../shared/capabilities/media";
import { AGENT_LIMITS } from "../../../shared/protocol/agent";
import type { ApiKey } from "../../../shared/protocol/keys";
import type { PersonHit } from "../../../shared/protocol/cuts";
import { RUNS_PER_PERSON } from "../../agent/runner";
import { config, storageKind } from "../../config";
import { handler } from "../define";

export const GUIDE_URL = "https://orb-cut-lite.docs.exowatt.com/agents/";

const keyOut = (k: ApiKey) => ({ id: k.id, name: k.name, prefix: k.prefix, created_at: k.created_at, last_used_at: k.last_used_at ?? null, revoked_at: k.revoked_at ?? null });

const AUTH_WORDS = { sso: "signed in", key: "personal key", dev: "dev identity" } as const;

export const ACCOUNT_HANDLERS = [
  handler(account.whoami, async (_input, ctx) => {
    const c = ctx.caller;
    const data = {
      email: c.email,
      name: c.name,
      picture: c.picture,
      auth: c.auth,
      server: { url: ctx.origin, version: config.version, storage: storageKind(), dev: config.devAuth, registry_version: REGISTRY_VERSION },
      limits: {
        max_ops_per_edit: AGENT_LIMITS.maxOpsPerEdit,
        max_upload_bytes: MEDIA_LIMITS.maxUploadBytes,
        max_inline_upload_bytes: MEDIA_LIMITS.maxInlineBytes,
        max_import_bytes: MEDIA_LIMITS.maxImportBytes,
        agent_runs_per_person: RUNS_PER_PERSON,
        agent_prompt_chars: AGENT_LIMITS.maxPromptChars,
        upload_url_seconds: MEDIA_LIMITS.uploadUrlSeconds,
        download_url_seconds: MEDIA_LIMITS.downloadUrlSeconds,
      },
      guide_url: GUIDE_URL,
    };
    return { data, message: `You are ${c.name} <${c.email}> (${AUTH_WORDS[c.auth]}) on ${ctx.origin}, version ${config.version}.` };
  }),

  handler(account.people_search, async (input, ctx) => {
    const hits = await ctx.rest<PersonHit[]>("GET", `/api/people?q=${encodeURIComponent(input.query ?? "")}`);
    const people = hits.slice(0, input.limit ?? 10).map((p) => ({ email: p.email, name: p.name, picture: p.picture ?? null, title: p.title ?? null, department: p.department ?? null, source: p.source ?? "users" }));
    const text = people.map((p) => `${p.name} <${p.email}>${p.title ? `, ${p.title}` : ""}${p.department ? `, ${p.department}` : ""}`).join("\n");
    return { data: { people }, message: people.length ? `${people.length} ${people.length === 1 ? "person" : "people"}${input.query ? ` for “${input.query}”` : " you work with"}.` : `Nobody found${input.query ? ` for “${input.query}”` : ""}.`, ...(text ? { text } : {}) };
  }),

  handler(account.key_list, async (_input, ctx) => {
    const keys = (await ctx.rest<ApiKey[]>("GET", "/api/keys")).map((k) => ({ ...keyOut(k), current: !!ctx.caller.keyId && k.id === ctx.caller.keyId }));
    const live = keys.filter((k) => !k.revoked_at).length;
    const mine = keys.find((k) => k.current);
    const text = keys.map((k) => `${k.name}  ${k.prefix}…  ${k.revoked_at ? `revoked ${k.revoked_at}` : k.last_used_at ? `last used ${k.last_used_at}` : "never used"}${k.current ? "  (this call's key)" : ""}`).join("\n");
    return {
      data: { keys },
      message: `You have ${live} active key${live === 1 ? "" : "s"}${keys.length > live ? ` (${keys.length - live} revoked)` : ""}${mine ? `; this call uses “${mine.name}”` : ""}.`,
      ...(text ? { text } : {}),
    };
  }),

  handler(account.key_revoke, async (input, ctx) => {
    const keys = (await ctx.rest<ApiKey[]>("GET", "/api/keys")).map(keyOut);
    const ref = input.key.trim();
    const lower = ref.toLowerCase();
    let hits = keys.filter((k) => k.id === lower);
    if (!hits.length) hits = keys.filter((k) => k.name.toLowerCase() === lower);
    if (!hits.length && ref.length >= 8) hits = keys.filter((k) => k.prefix.startsWith(ref.replace(/…$/, "")) || ref.startsWith(k.prefix));
    if (hits.length > 1) {
      const live = hits.filter((k) => !k.revoked_at);
      if (live.length === 1) hits = live;
      else throw new CapabilityError("ambiguous_ref", `${hits.length} of your keys match “${ref}”.`, { details: { kind: "key", ref, candidates: hits.map((k) => ({ id: k.id, label: `${k.name} (${k.prefix}…)` })) } });
    }
    const k = hits[0];
    if (!k) {
      const near = nearest(ref, keys.map((x) => x.name), 3);
      const candidates = near.flatMap((n) => keys.filter((x) => x.name === n).slice(0, 1)).map((x) => ({ id: x.id, label: `“${x.name}”` }));
      throw new CapabilityError("not_found", `You have no key “${ref}”.${didYouMean(candidates)}`, { hint: "key_list lists your keys (id, name, prefix).", details: { kind: "key", ref, nearest: near, ...(candidates.length ? { candidates } : {}) } });
    }
    if (!k.revoked_at) await ctx.rest("DELETE", `/api/keys/${k.id}`);
    const after = (await ctx.rest<ApiKey[]>("GET", "/api/keys")).map(keyOut).find((x) => x.id === k.id) ?? { ...k, revoked_at: new Date().toISOString() };
    return { data: { key: after }, message: k.revoked_at ? `Key “${k.name}” was already revoked.` : `Revoked key “${k.name}” (${k.prefix}…); everything using it stops now.` };
  }),
];
