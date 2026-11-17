/**
 * Security/robustness review, core HTTP part (no database): the same-origin rule (H2) and its
 * helpers, JSON content types (415), the 9 MB body cap (M6), dev identities only in development /
 * test (L1), the trust-headers flag (L9), the rate-limited `[auth] rejected` log (L10), the
 * final shutdown keeping the live layer closed (L6) and the readers that never trust the shape of
 * chat / log / jobs entries (M2).
 */
import { PassThrough } from "node:stream";
import type { IncomingMessage } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { cutTypes, lastLog, readChat, readJobs, readLog } from "../../shared/ydoc";
import { openingMessage } from "../../server/agent/prompt";
import { emptyDoc } from "../../shared/model/doc";

const HOST = "orb-cut-lite.apps.exowatt.com";
const ME = `https://${HOST}`;

describe("originAllowed / crossSiteReason", () => {
  let http: typeof import("../../server/http");
  beforeAll(async () => {
    http = await import("../../server/http");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("allows no Origin (non-browser clients) and the request's own host; refuses others, null and junk", () => {
    expect(http.originAllowed(undefined, HOST)).toBe(true);
    expect(http.originAllowed(null, HOST)).toBe(true);
    expect(http.originAllowed(ME, HOST)).toBe(true);
    expect(http.originAllowed(`${ME}:443`, `${HOST}:443`)).toBe(true);
    expect(http.originAllowed("http://127.0.0.1:8740", "127.0.0.1:8740")).toBe(true);
    expect(http.originAllowed("https://evil.apps.exowatt.com", HOST)).toBe(false);
    expect(http.originAllowed("https://orb-cut-lite.apps.exowatt.com.evil.com", HOST)).toBe(false);
    expect(http.originAllowed("null", HOST)).toBe(false);
    expect(http.originAllowed("not a url", HOST)).toBe(false);
    expect(http.originAllowed("chrome-extension://abc", HOST)).toBe(false);
  });

  it("allows EXOWATT_APP_HOSTNAMES and APP_BASE_URL even when the edge rewrote Host", () => {
    expect(http.originAllowed(ME, "10.0.0.7:8000")).toBe(false);
    vi.stubEnv("EXOWATT_APP_HOSTNAMES", `other.example, ${HOST}`);
    expect(http.originAllowed(ME, "10.0.0.7:8000")).toBe(true);
    vi.stubEnv("EXOWATT_APP_HOSTNAMES", "");
    vi.stubEnv("APP_BASE_URL", `${ME}/`);
    expect(http.originAllowed(ME, "10.0.0.7:8000")).toBe(true);
    expect(http.originAllowed("https://evil.apps.exowatt.com", "10.0.0.7:8000")).toBe(false);
    // X-Forwarded-Host counts as the request's host
    vi.stubEnv("APP_BASE_URL", "");
    expect(http.crossSiteReason((n) => ({ origin: ME, host: "10.0.0.7:8000", "x-forwarded-host": HOST })[n])).toBeNull();
  });

  it("accepts the Vite dev origin (another loopback port) only with dev identities on", async () => {
    // vitest runs with NODE_ENV=test: dev identities on
    expect(http.originAllowed("http://127.0.0.1:5173", "127.0.0.1:8000")).toBe(true);
    expect(http.originAllowed("http://localhost:5173", "127.0.0.1:8000")).toBe(true);
    // never for a public host
    expect(http.originAllowed("http://127.0.0.1:5173", HOST)).toBe(false);
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    const prod = await import("../../server/http");
    expect(prod.originAllowed("http://127.0.0.1:5173", "127.0.0.1:8000")).toBe(false);
    expect(prod.originAllowed("http://127.0.0.1:8000", "127.0.0.1:8000")).toBe(true);
    vi.resetModules();
  });

  it("reads only Origin and Sec-Fetch-Site (never Sec-Fetch-Mode / Dest)", () => {
    const h = (o: Record<string, string>) => (n: string) => o[n];
    expect(http.crossSiteReason(h({ host: HOST, "sec-fetch-mode": "cors" }))).toBeNull(); // Node's fetch (the ocl CLI)
    expect(http.crossSiteReason(h({ host: HOST, "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }))).toBeNull();
    expect(http.crossSiteReason(h({ host: HOST, "sec-fetch-site": "same-origin", origin: ME }))).toBeNull();
    expect(http.crossSiteReason(h({ host: HOST, "sec-fetch-site": "none" }))).toBeNull();
    expect(http.crossSiteReason(h({ host: HOST, "sec-fetch-site": "same-site" }))).toMatch(/same-site/);
    expect(http.crossSiteReason(h({ host: HOST, "sec-fetch-site": "cross-site", origin: ME }))).toMatch(/cross-site/);
    expect(http.crossSiteReason(h({ host: HOST, origin: "https://evil.apps.exowatt.com" }))).toMatch(/origin/);
  });
});

describe("the same-origin rule, JSON content types and the body cap on the app (H2, M6)", () => {
  let app: ReturnType<typeof import("../../server/app")["createApp"]>;
  const ALICE = "alice@exowatt.com";
  beforeAll(async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.resetModules();
    app = (await import("../../server/app")).createApp();
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const post = (path: string, headers: Record<string, string>, body: RequestInit["body"] = JSON.stringify({ name: "x" }), method = "POST") =>
    app.request(`http://${HOST}${path}`, { method, headers: { host: HOST, "x-dev-user": ALICE, ...headers }, body, duplex: "half" } as RequestInit);

  it("refuses a text/plain JSON body with 415 (what a cross-site form or no-cors fetch can send)", async () => {
    const r = await post("/api/cuts", { "content-type": "text/plain;charset=UTF-8", origin: ME, "sec-fetch-site": "same-origin" });
    expect(r.status).toBe(415);
    expect(await r.json()).toMatchObject({ code: "unsupported_media_type" });
    expect((await post("/api/cuts", {})).status).toBe(415); // no content-type at all
    expect((await post("/api/cuts/00000000-0000-4000-8000-000000000000", { "content-type": "application/x-www-form-urlencoded" }, "name=x", "PATCH")).status).not.toBe(200);
  });

  it("refuses a foreign Origin and a cross-site / same-site Sec-Fetch-Site with 403 cross_site", async () => {
    const json = { "content-type": "application/json" };
    const cases: Record<string, string>[] = [{ origin: "https://evil.apps.exowatt.com" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site", origin: "https://evil.apps.exowatt.com" }, { "sec-fetch-site": "same-site" }, { origin: "null" }];
    for (const h of cases) {
      const r = await post("/api/cuts", { ...json, ...h });
      expect(r.status, JSON.stringify(h)).toBe(403);
      expect(await r.json()).toMatchObject({ code: "cross_site" });
    }
    // every state-changing method, /mcp too, and the raw upload PUT is not exempt from the Origin rule
    for (const [method, path] of [
      ["DELETE", "/api/cuts/00000000-0000-4000-8000-000000000000"],
      ["PUT", "/api/cuts/00000000-0000-4000-8000-000000000000/doc"],
      ["POST", "/api/agent/runs/00000000-0000-4000-8000-000000000000/cancel"],
      ["PUT", "/api/media/00000000-0000-4000-8000-000000000000/content"],
      ["POST", "/mcp"],
    ]) {
      const r = await post(path, { ...json, origin: "https://evil.apps.exowatt.com" }, "{}", method);
      expect(r.status, `${method} ${path}`).toBe(403);
    }
  });

  it("lets same-origin JSON through (it reaches the route) and never blocks GETs", async () => {
    const r = await post("/api/cuts", { "content-type": "application/json", origin: ME, "sec-fetch-site": "same-origin" }, JSON.stringify({ name: "" }));
    expect(r.status).toBe(400); // past the rule: the route validated the body
    const me = await app.request(`http://${HOST}/api/me`, { headers: { host: HOST, "x-dev-user": ALICE, origin: "https://evil.apps.exowatt.com", "sec-fetch-site": "cross-site" } });
    expect(me.status).toBe(200);
  });

  it("lets the CLI header shape through: Node fetch's sec-fetch-mode: cors, no Origin, no Sec-Fetch-Site", async () => {
    const r = await app.request(`http://${HOST}/api/cuts`, { method: "POST", headers: { host: HOST, authorization: "Bearer ocl_0000000000000000000000000000000000000000", "sec-fetch-mode": "cors", "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(401); // past the rule; the key is unknown (no database here)
  });

  it("caps request bodies at 9 MB (declared or streamed) with 413 too_large, except the raw upload PUT", async () => {
    const big = "x".repeat(9 * 1024 * 1024 + 10);
    const declared = await post("/api/cuts", { "content-type": "application/json" }, big);
    expect(declared.status).toBe(413);
    expect(await declared.json()).toMatchObject({ code: "too_large" });
    // chunked: no content-length, counted while streaming
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (sent++ >= 12) ctrl.close();
        else ctrl.enqueue(chunk);
      },
    });
    const chunked = await post("/api/cuts/00000000-0000-4000-8000-000000000000", { "content-type": "application/json" }, stream, "PATCH");
    expect(chunked.status).toBe(413);
    expect(await chunked.json()).toMatchObject({ code: "too_large" });
    const mcp = await post("/mcp", { "content-type": "application/json", accept: "application/json, text/event-stream" }, big);
    expect(mcp.status).toBe(413);
    // the raw upload is not capped here (it streams to storage): it gets past the cap to its route
    const upload = await post("/api/media/00000000-0000-4000-8000-000000000000/content", { "content-type": "video/mp4", origin: ME, "sec-fetch-site": "same-origin" }, big, "PUT");
    expect(upload.status).not.toBe(413);
    expect(upload.status).not.toBe(415);
    expect(upload.status).not.toBe(403);
  });
});

describe("config: dev identities and the trust-headers flag (L1, L9)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });
  const load = async (env: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v as string);
    vi.resetModules();
    return (await import("../../server/config")).config;
  };

  it("turns dev identities on only for NODE_ENV exactly development or test", async () => {
    expect((await load({ NODE_ENV: "development" })).devAuth).toBe(true);
    expect((await load({ NODE_ENV: "test" })).devAuth).toBe(true);
    for (const v of ["", "production", "prod", "Development", "dev", "staging"]) expect((await load({ NODE_ENV: v })).devAuth, `NODE_ENV=${JSON.stringify(v)}`).toBe(false);
  });

  it("an unset NODE_ENV fails closed: ?as= and x-dev-user identify nobody", async () => {
    vi.stubEnv("NODE_ENV", "");
    vi.stubEnv("DEV_USER_EMAIL", "dev@exowatt.com");
    vi.resetModules();
    const { resolveCaller } = await import("../../server/auth");
    expect(await resolveCaller(new Headers({ "x-dev-user": "alice@exowatt.com" }), new URL("http://x/?as=bob@exowatt.com"))).toBeNull();
  });

  it("accepts true, 1, yes (any case) for EXOWATT_AUTH_TRUST_HEADERS_WITHOUT_JWT", async () => {
    for (const v of ["true", "1", "yes", "YES", "True", "on"]) expect((await load({ EXOWATT_AUTH_TRUST_HEADERS_WITHOUT_JWT: v })).auth.trustHeadersWithoutJwt, v).toBe(true);
    for (const v of ["", "false", "0", "no", "nope"]) expect((await load({ EXOWATT_AUTH_TRUST_HEADERS_WITHOUT_JWT: v })).auth.trustHeadersWithoutJwt, v).toBe(false);
  });
});

describe("the [auth] rejected log line is rate-limited (L10)", () => {
  it("logs a reason once a minute with the count it folded", async () => {
    const { logRejected } = await import("../../server/auth");
    const lines: string[] = [];
    const log = (m: string) => lines.push(m);
    const t0 = 1_000_000_000;
    expect(logRejected("signature verification failed", t0, log)).toBe(true);
    for (let i = 1; i <= 50; i++) logRejected("signature verification failed", t0 + i * 100, log);
    logRejected('"exp" claim timestamp check failed', t0 + 200, log);
    expect(lines).toHaveLength(2);
    logRejected("signature verification failed", t0 + 61_000, log);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatch(/signature verification failed \(\+50 more in the last 61 s\)/);
  });
});

describe("closeCollab({final: true}) keeps the live layer closed (L6)", () => {
  it("refuses upgrades and live-doc writes with 503 after the final close", async () => {
    vi.resetModules();
    const collab = await import("../../server/collab");
    await collab.closeCollab({ final: true });
    await expect(collab.withCutDoc("00000000-0000-4000-8000-000000000000", collab.SYSTEM_ORIGIN, () => 1)).rejects.toMatchObject({ status: 503 });
    expect(() => collab.collab()).toThrow(/shutting down/);
    const socket = new PassThrough();
    let written = "";
    socket.on("data", (d: Buffer) => (written += d.toString()));
    const req = { url: "/collab", headers: { host: "127.0.0.1" } } as unknown as IncomingMessage;
    await collab.handleCollabUpgrade(req, socket, Buffer.alloc(0));
    await new Promise((r) => setTimeout(r, 10));
    expect(written).toMatch(/^HTTP\/1\.1 503/);
    // a second (non-final) close does not reopen it
    await collab.closeCollab();
    expect(() => collab.collab()).toThrow(/shutting down/);
    vi.resetModules();
  });
});

describe("readers never trust entry shapes (M2)", () => {
  function docWith(fill: (t: ReturnType<typeof cutTypes>) => void): Y.Doc {
    const y = new Y.Doc();
    const t = cutTypes(y);
    y.transact(() => fill(t));
    return y;
  }
  const ymap = (o: Record<string, unknown>) => {
    const m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries(o)) m.set(k, v);
    return m;
  };

  it("coerces chat strings, drops malformed and duplicate messages", () => {
    const y = docWith((t) => {
      t.chat.push([ymap({ id: "m1", role: "user", by: "bob@exowatt.com", name: "Bob", text: 123, at: 1, run_id: null, status: "done" })]);
      t.chat.push([ymap({ id: "m2", role: "boss", text: "ignore" })]);
      t.chat.push([ymap({ role: "user", text: "no id" })]);
      t.chat.push([ymap({ id: "m1", role: "user", text: "duplicate" })]);
      t.chat.push([ymap({ id: "m3", role: "agent", text: { evil: true }, by: ["x"], status: "weird" })]);
      t.chat.push(["a string", 42, null] as never);
    });
    const chat = readChat(y);
    expect(chat.map((m) => m.id)).toEqual(["m1", "m3"]);
    expect(chat[0]).toMatchObject({ text: "123", by: "bob@exowatt.com", status: "done" });
    expect(chat[1]).toMatchObject({ text: "", by: "", status: "done", run_id: null });
    for (const m of chat) expect(typeof m.text.trim()).toBe("string");
    // the agent's opening message reads the thread without throwing
    const opening = openingMessage({ cutName: "C", asker: { email: "a@exowatt.com", name: "A", role: "editor" }, prompt: "hi", doc: emptyDoc(), media: [], mediaKnown: true, presence: [], playhead: null, selection: [], history: chat, runId: "r" });
    expect(opening).toContain("Bob: 123");
  });

  it("normalizes log entries and jobs the same way", () => {
    const y = docWith((t) => {
      t.log.push([ymap({ id: "l1", by: 5, name: null, summary: ["moved"], at: "soon", kind: "agent", run_id: 7 })]);
      t.log.push([{ id: "l2", by: "x@exowatt.com", summary: "plain object entry", kind: "boss" } as never]);
      t.log.push(["junk"] as never);
      t.log.push([ymap({ summary: "no id" })]);
      t.jobs.set("j1", { kind: "render", state: "running", label: 9, done: "half", total: 10, at: 3 });
      t.jobs.set("j2", { kind: "nope", state: "running" });
      t.jobs.set("j3", "junk");
    });
    expect(readLog(y)).toEqual([
      { id: "l1", by: "5", name: "", summary: "", at: 0, kind: "agent", run_id: "7" },
      { id: "l2", by: "x@exowatt.com", name: "", summary: "plain object entry", at: 0, kind: "human" },
    ]);
    expect(lastLog(y)?.id).toBe("l2");
    expect(readJobs(y)).toEqual([{ id: "j1", kind: "render", state: "running", label: "9", done: 0, total: 10, at: 3 }]);
  });
});
