/** Pure pieces of the CLI: config resolution, the MCP answer parser, op batches, the chat follower. */
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { authHeaders, configPath, DEFAULT_URL, loadConfig, normalizeUrl, resolveIdentity, resolveServerUrl, saveConfig } from "../../cli/config";
import { cutIdFromUrl } from "../../cli/context";
import { normalizeOps } from "../../cli/edit";
import { mimeFor, slug } from "../../cli/files";
import { ChatFollower, wsUrlFor } from "../../cli/live";
import { parseRpcAnswer } from "../../cli/mcp";
import { ago, bytes, clock, table } from "../../cli/output";
import type { ChatMessage } from "../../shared/protocol/collab";
import { GOOD_KEY } from "./helpers";

describe("config", () => {
  it("normalizes server URLs to an origin", () => {
    expect(normalizeUrl("localhost:8790")).toBe("http://localhost:8790");
    expect(normalizeUrl("127.0.0.1:8790/c/abc")).toBe("http://127.0.0.1:8790");
    expect(normalizeUrl("192.168.1.20:8790")).toBe("http://192.168.1.20:8790");
    expect(normalizeUrl("orb-cut-lite.apps.exowatt.com")).toBe("https://orb-cut-lite.apps.exowatt.com");
    expect(normalizeUrl("https://orb-cut-lite.apps.exowatt.com/settings/keys/")).toBe(DEFAULT_URL);
    expect(() => normalizeUrl("ftp://x")).toThrow(/http/);
    expect(() => normalizeUrl("  ")).toThrow(/empty/);
  });

  it("picks the server: flag > OCL_URL > ORB_CUT_LITE_URL > config > default", () => {
    expect(resolveServerUrl(undefined, { OCL_URL: "localhost:3", ORB_CUT_LITE_URL: "localhost:1" }, {})).toBe("http://localhost:3");
    expect(resolveServerUrl(undefined, {}, {})).toBe(DEFAULT_URL);
    expect(resolveServerUrl(undefined, {}, { url: "http://127.0.0.1:8790" })).toBe("http://127.0.0.1:8790");
    expect(resolveServerUrl(undefined, { ORB_CUT_LITE_URL: "localhost:1" }, { url: "http://127.0.0.1:8790" })).toBe("http://localhost:1");
    expect(resolveServerUrl("localhost:2", { ORB_CUT_LITE_URL: "localhost:1" }, {})).toBe("http://localhost:2");
  });

  it("picks the identity: --as > OCL_KEY > ORB_CUT_LITE_KEY > saved key > OCL_AS > ORB_CUT_LITE_AS > saved dev_user", () => {
    const url = "http://127.0.0.1:8790";
    const cfg = { servers: { [url]: { key: GOOD_KEY, dev_user: "me@exowatt.com" } } };
    expect(resolveIdentity(url, undefined, { OCL_KEY: "ocl_a", ORB_CUT_LITE_KEY: "ocl_b" }, cfg)).toMatchObject({ kind: "key", key: "ocl_a", source: "env", env: "OCL_KEY" });
    expect(resolveIdentity(url, undefined, { OCL_AS: "x@exowatt.com", ORB_CUT_LITE_AS: "y@exowatt.com" }, {})).toMatchObject({ kind: "dev", email: "x@exowatt.com", env: "OCL_AS" });
    expect(resolveIdentity(url, "Alice@Exowatt.com", { ORB_CUT_LITE_KEY: "ocl_x" }, cfg)).toEqual({ kind: "dev", email: "alice@exowatt.com", source: "flag" });
    expect(resolveIdentity(url, undefined, { ORB_CUT_LITE_KEY: "ocl_env" }, cfg)).toMatchObject({ kind: "key", key: "ocl_env", source: "env" });
    expect(resolveIdentity(url, undefined, {}, cfg)).toMatchObject({ kind: "key", key: GOOD_KEY, source: "config" });
    expect(resolveIdentity(url, undefined, { ORB_CUT_LITE_AS: "bo@exowatt.com" }, { servers: { [url]: { dev_user: "me@exowatt.com" } } })).toMatchObject({ kind: "dev", email: "bo@exowatt.com" });
    expect(resolveIdentity(url, undefined, {}, { servers: { [url]: { dev_user: "me@exowatt.com" } } })).toMatchObject({ kind: "dev", email: "me@exowatt.com", source: "config" });
    expect(resolveIdentity("https://other", undefined, {}, cfg)).toEqual({ kind: "none" });
    expect(authHeaders({ kind: "key", key: GOOD_KEY, source: "config" })).toEqual({ authorization: `Bearer ${GOOD_KEY}` });
    expect(authHeaders({ kind: "dev", email: "a@b.c", source: "flag" })).toEqual({ "x-dev-user": "a@b.c" });
  });

  it("writes the file 0600 in a 0700 directory, atomically; reads XDG_CONFIG_HOME", () => {
    const home = mkdtempSync(join(tmpdir(), "ocl-cfg-"));
    try {
      const env = { HOME: home, XDG_CONFIG_HOME: join(home, "xdg") };
      expect(configPath(env)).toBe(join(home, "xdg", "orb-cut-lite", "config.json"));
      expect(configPath({ HOME: home })).toBe(join(home, ".config", "orb-cut-lite", "config.json"));
      const p = saveConfig({ servers: { [DEFAULT_URL]: { key: GOOD_KEY } } }, env);
      expect(statSync(p).mode & 0o777).toBe(0o600);
      expect(statSync(join(home, "xdg", "orb-cut-lite")).mode & 0o777).toBe(0o700);
      expect(loadConfig(env).servers?.[DEFAULT_URL]?.key).toBe(GOOD_KEY);
      writeFileSync(p, "{nope");
      expect(() => loadConfig(env)).toThrow(/not valid JSON/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("helpers", () => {
  it("parses MCP answers, JSON or SSE", () => {
    const result = { content: [{ type: "text", text: "ok" }] };
    expect(parseRpcAnswer(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), "application/json").result).toEqual(result);
    const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" })}\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`;
    expect(parseRpcAnswer(sse, "text/event-stream").result).toEqual(result);
    expect(() => parseRpcAnswer("", "text/event-stream")).toThrow(/no result/);
  });

  it("reads op batches as an array, {ops} or one op", () => {
    expect(normalizeOps([{ op: "split", at: "2s" }])).toEqual([{ op: "split", at: "2s" }]);
    expect(normalizeOps({ ops: [{ op: "split", at: "2s" }] })).toHaveLength(1);
    expect(normalizeOps({ op: "split", at: "2s" })).toEqual([{ op: "split", at: "2s" }]);
    expect(() => normalizeOps({ nope: 1 })).toThrow(/JSON array of ops/);
    expect(() => normalizeOps([])).toThrow(/has no ops/);
  });

  it("formats sizes, clocks, ages and tables", () => {
    expect(bytes(512)).toBe("512 B");
    expect(bytes(300_000)).toBe("293 KB");
    expect(bytes(5 * 1024 ** 3)).toBe("5.0 GB");
    expect(clock(90, 30)).toBe("0:03.0");
    expect(clock(3723, 30)).toBe("2:04.1");
    expect(clock(null, 30)).toBe("-");
    expect(ago(new Date(Date.now() - 5 * 60_000).toISOString())).toBe("5 min ago");
    expect(table([["a", "bb"], ["ccc", "d"]], ["X", "Y"])).toEqual(["X    Y", "a    bb", "ccc  d"]);
  });

  it("knows media types, slugs and cut URLs", () => {
    expect(mimeFor("A.MOV")).toBe("video/quicktime");
    expect(mimeFor("song.m4a")).toBe("audio/mp4");
    expect(mimeFor("notes.txt")).toBeNull();
    expect(slug("Launch teaser: v2!")).toBe("launch-teaser-v2");
    expect(slug("¡¡¡")).toBe("cut");
    expect(cutIdFromUrl("https://x/c/3D31B3C1-2863-4a94-9881-717fa36bd4a0?as=a")).toBe("3d31b3c1-2863-4a94-9881-717fa36bd4a0");
    expect(cutIdFromUrl("https://x/w/3d31b3c1-2863-4a94-9881-717fa36bd4a0")).toBeNull();
    expect(wsUrlFor("https://orb-cut-lite.apps.exowatt.com", "/collab")).toBe("wss://orb-cut-lite.apps.exowatt.com/collab");
    expect(wsUrlFor("http://127.0.0.1:8790", "/collab")).toBe("ws://127.0.0.1:8790/collab");
  });
});

describe("ChatFollower", () => {
  const msg = (id: string, role: ChatMessage["role"], text: string, run = "r1", status: ChatMessage["status"] = "streaming"): ChatMessage => ({ id, role, by: "agent@orb-cut-lite", name: "Orb Agent", text, at: 0, run_id: run, status });

  it("prints only the new text of the run's reply and each tool call once", () => {
    let out = "";
    const f = new ChatFollower("r1", (s) => (out += s));
    const user = msg("u", "user", "tighten the intro", "r1", "done");
    f.update([user]);
    expect(out).toBe("");
    f.update([user, msg("a", "agent", "Looking")]);
    f.update([user, msg("a", "agent", "Looking at the intro"), msg("t1", "tool", "Looked at frame 240")]);
    f.update([user, msg("a", "agent", "Looking at the intro. Trimmed it."), msg("t1", "tool", "Looked at frame 240"), msg("other", "agent", "another run", "r2")]);
    f.finish();
    expect(out).toBe("Looking at the intro\n· Looked at frame 240\n. Trimmed it.\n");
    expect(f.hasReply).toBe(true);
  });

  it("reprints a reply that was rewritten rather than appended", () => {
    let out = "";
    const f = new ChatFollower("r1", (s) => (out += s));
    f.update([msg("a", "agent", "Draft")]);
    f.update([msg("a", "agent", "Final answer")]);
    f.finish();
    expect(out).toBe("Draft\nFinal answer\n");
  });
});
