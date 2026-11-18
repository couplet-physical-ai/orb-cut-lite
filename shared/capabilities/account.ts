/** You, the server, people search and personal keys. */
import { z } from "zod";
import { capability, READ, REMOVE } from "./define";
import { KeyOut, PersonHitOut } from "./outputs";

export const whoami = capability({
  name: "whoami",
  group: "account",
  title: "Who am I",
  summary: "Show who you are signed in as, the server's version and its limits",
  description: [
    "Who the server thinks you are (email, name, how you signed in: `sso`, `key` or `dev`), the server (URL, version, storage, whether dev identities are on) and the limits that apply to every call (ops per edit, upload size, agent runs per person, transfer URL lifetimes). Read-only. Call it first to check the connection.",
    "",
    'Example: `{}` -> "You are Ada Lovelace <ada@exowatt.com> (personal key) on https://orb-cut-lite.apps.exowatt.com, version 0.2.0."',
  ].join("\n"),
  input: z.strictObject({}),
  output: z.looseObject({
    email: z.string(),
    name: z.string(),
    picture: z.string().nullable(),
    auth: z.enum(["sso", "key", "dev"]),
    server: z.looseObject({ url: z.string(), version: z.string(), storage: z.enum(["s3", "fs"]), dev: z.boolean(), registry_version: z.number().int().describe("bumps when tools change; the CLI warns when it is older") }),
    limits: z.looseObject({
      max_ops_per_edit: z.number().int(),
      max_upload_bytes: z.number().int(),
      max_inline_upload_bytes: z.number().int(),
      max_import_bytes: z.number().int(),
      agent_runs_per_person: z.number().int(),
      agent_prompt_chars: z.number().int(),
      upload_url_seconds: z.number().int(),
      download_url_seconds: z.number().int(),
    }),
    guide_url: z.string().describe("the agent guide (docs)"),
  }),
  annotations: READ,
  role: "signed_in",
  rest: ["GET /api/me", "GET /api/health"],
  cli: { path: ["whoami"] },
  examples: [{ title: "Check the connection", mcp: {}, cli: "ocl whoami --json" }],
  today: { cli: "ocl whoami" },
});

export const people_search = capability({
  name: "people_search",
  group: "share",
  title: "Find people",
  summary: "Find people to share a cut with, by name or email",
  description: [
    "People who have signed in to Orb Cut Lite, then (with a query, when the server has a Bingo key) active Exowatt people from the directory: email, name, title, department. With an empty query: the people you work with most (people you share cuts with, then recent users), never yourself. Read-only. Use the email with share_set.",
    "",
    'Example: `{"query": "ada"}` -> Ada Lovelace <ada@exowatt.com>, Software.',
  ].join("\n"),
  input: z.strictObject({
    query: z.string().trim().max(200).optional().describe("part of a name or email; empty: suggestions"),
    limit: z.number().int().min(1).max(20).optional().describe("at most this many (default 10, max 20)"),
  }),
  output: z.looseObject({ people: z.array(PersonHitOut) }),
  annotations: READ,
  role: "signed_in",
  rest: ["GET /api/people"],
  cli: { path: ["people"], aliases: [["people", "search"]], positionals: [{ field: "query", label: "QUERY", optional: true }] },
  examples: [{ title: "Find Ada", mcp: { query: "ada" }, cli: "ocl people ada" }],
});

export const key_list = capability({
  name: "key_list",
  group: "account",
  title: "List your keys",
  summary: "List your personal keys (names, prefixes, last use; never the secrets)",
  description: "Your personal `ocl_` keys, newest first, revoked ones included: id, name, the visible prefix, created, last used, revoked. Never the secret. Read-only; works with any sign-in.\n\nExample: `{}` -> \"phi on my laptop (ocl_3fa9k2Lm…), last used 2 min ago\".",
  input: z.strictObject({}),
  output: z.looseObject({ keys: z.array(KeyOut) }),
  annotations: READ,
  role: "signed_in",
  rest: ["GET /api/keys"],
  cli: { path: ["key", "ls"], aliases: [["keys"], ["key", "list"]] },
  examples: [{ title: "List keys", mcp: {}, cli: "ocl key ls" }],
});

export const key_revoke = capability({
  name: "key_revoke",
  group: "account",
  title: "Revoke a key",
  summary: "Revoke one of your keys (SSO sessions only); everything using it stops at once",
  description: "Revoke a personal key: every request with it fails from now on and its live connections close. Only from an SSO (or local dev) session (`key_cannot_manage_keys` otherwise). Revoking a revoked key is a no-op.\n\nExample: `{\"key\": \"phi on my laptop\"}`.",
  input: z.strictObject({ key: z.string().trim().min(1).max(200).describe("the key's id, its prefix (ocl_3fa9…), or its exact name") }),
  output: z.looseObject({ key: KeyOut }),
  annotations: REMOVE,
  role: "sso",
  rest: ["DELETE /api/keys/:id"],
  cli: { path: ["key", "revoke"], aliases: [["key", "rm"]], positionals: [{ field: "key", label: "KEY" }], confirm: true },
  examples: [{ title: "Revoke a key", mcp: { key: "phi on my laptop" }, cli: 'ocl key revoke "phi on my laptop" --yes' }],
});
