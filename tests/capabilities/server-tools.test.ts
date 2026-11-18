/**
 * The MCP surface the server generates from the registry (no database): every capability has a
 * handler and is listed once; strict input schemas; output schemas that admit the error envelope;
 * annotations; legacy names and arguments; the error envelope; input errors with the nearest
 * field names. The live calls are in tests/server/mcp-http.test.ts and capabilities-*.test.ts.
 */
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { describe, expect, it } from "vitest";
import { CAPABILITIES, LEGACY_TOOL_NAMES, MCP_INSTRUCTIONS } from "../../shared/capabilities";
import { CapabilityError } from "../../shared/capabilities/errors";
import { SERVER_DONE } from "../../shared/capabilities/status-server";
import type { CapabilityDef } from "../../shared/capabilities/types";
import { handlerFor, implementedCapabilities, inputErrors, rewriteLegacyArgs } from "../../server/capabilities/dispatch";
import { errorResult, mcpTools, successResult } from "../../server/mcp";

const caps = CAPABILITIES as readonly CapabilityDef[];

describe("the server's MCP tools", () => {
  it("implements every capability, once, and SERVER_DONE says so", () => {
    for (const c of caps) expect(handlerFor(c.name), `no handler for ${c.name}`).toBeTruthy();
    expect(implementedCapabilities().map((c) => c.name)).toEqual(caps.map((c) => c.name));
    expect([...SERVER_DONE].sort()).toEqual(caps.map((c) => c.name).sort());
    expect(caps).toHaveLength(43);
  });

  it("lists 43 tools with the registry's title, description, strict input and annotations", () => {
    const tools = mcpTools();
    expect(tools.map((t) => t.name)).toEqual(caps.map((c) => c.name));
    for (const t of tools) {
      const def = caps.find((c) => c.name === t.name)!;
      expect(t.title).toBe(def.title);
      expect(t.description).toBe(def.description);
      expect(t.inputSchema.type).toBe("object");
      expect((t.inputSchema as { additionalProperties?: unknown }).additionalProperties, `${t.name} input is strict`).toBe(false);
      expect(JSON.stringify(t.inputSchema)).not.toContain("$schema");
      expect(t.annotations).toEqual({ title: def.title, readOnlyHint: def.annotations.readOnly, destructiveHint: def.annotations.destructive, idempotentHint: def.annotations.idempotent, openWorldHint: def.annotations.openWorld });
      expect(t.outputSchema?.type).toBe("object");
    }
    // no legacy names in the list
    for (const old of Object.keys(LEGACY_TOOL_NAMES)) expect(tools.map((t) => t.name)).not.toContain(old);
    expect(MCP_INSTRUCTIONS).toMatch(/cut_storyboard/);
  });

  it("output schemas accept a real result and the error envelope, and refuse a result missing a field (as the SDK client checks)", () => {
    // the official SDK client's own validator (it checks structuredContent, even on isError results)
    const ajv = new AjvJsonSchemaValidator();
    const tools = Object.fromEntries(mcpTools().map((t) => [t.name, t]));
    const check = (name: string, v: unknown) => ajv.getValidator(tools[name].outputSchema as never)(v).valid;
    const err = new CapabilityError("not_found", "No cut “x”.", { details: { kind: "cut", ref: "x", nearest: [] } }).body;
    for (const name of Object.keys(tools)) expect(check(name, { error: err }), `${name} admits {error}`).toBe(true);
    expect(check("cut_presence", { people: [] })).toBe(true);
    expect(check("cut_presence", {})).toBe(false);
    expect(check("key_list", { keys: [{ id: "k", name: "n", prefix: "ocl_x", created_at: "2026-01-01T00:00:00Z", last_used_at: null, revoked_at: null }] })).toBe(true);
  });

  it("rewrites the v0.1 names and arguments", () => {
    expect(LEGACY_TOOL_NAMES).toMatchObject({ cut_media: "media_list", cut_render: "render_create", cut_render_status: "render_get", cut_ask_agent: "agent_ask" });
    expect(rewriteLegacyArgs("cut_get", { cut_id: "abc" })).toEqual({ cut: "abc" });
    expect(rewriteLegacyArgs("cut_frame", { cut_id: "abc", frame: 12 })).toEqual({ cut: "abc", at: 12 });
    expect(rewriteLegacyArgs("render_get", { render_id: "r" })).toEqual({ render: "r" });
    expect(() => rewriteLegacyArgs("cut_get", { cut_id: "a", cut: "b" })).toThrow(/Give cut only/);
    // a tool whose own field is called like an old one keeps it
    expect(rewriteLegacyArgs("cut_storyboard", { cut: "a", at: [1] })).toEqual({ cut: "a", at: [1] });
  });

  it("names the nearest real field for an unknown one, and the valid values for an enum", () => {
    const def = caps.find((c) => c.name === "cut_list")!;
    const r = def.input.safeParse({ scope: "everything", limt: 3 });
    expect(r.success).toBe(false);
    const errs = inputErrors(def, r.error!);
    expect(errs.find((e) => e.path === "limt")).toMatchObject({ nearest: ["limit"] });
    expect(errs.find((e) => e.path === "scope")).toMatchObject({ valid: ["all", "mine", "shared"] });
  });

  it("answers results and errors in the contract's envelope", () => {
    const ok = successResult({ data: { a: 1 }, message: "Did it.", text: "more", images: [{ mimeType: "image/jpeg", data: "AAAA" }] });
    expect(ok).toEqual({ content: [{ type: "text", text: "Did it.\n\nmore" }, { type: "image", data: "AAAA", mimeType: "image/jpeg" }], structuredContent: { a: 1 } });
    const e = new CapabilityError("forbidden", "You are a viewer.", { details: { role: "viewer", need: "editor" } }).body;
    const bad = errorResult(e);
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toEqual({ error: { code: "forbidden", message: "You are a viewer.", status: 403, hint: expect.any(String), details: { role: "viewer", need: "editor" } } });
    expect((bad.content[0] as { text: string }).text).toMatch(/^You are a viewer\.\nHint: /);
  });
});
