/**
 * Orb Cut Lite for Mac, the web half: desktop detection (web/lib/desktop.svelte.ts), the
 * download polling state machine, and the /desktop/connect page's link checks and redirect guard
 * (web/lib/desktop-connect.ts). Fetch is a fake; nothing talks to a real app or server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopKeyName } from "../../shared/protocol/desktop";
import { ApiFailure } from "../../web/lib/api";
import { cancelUrl, connectErrorText, createDesktopCode, isSafeRedirect, parseConnectParams } from "../../web/lib/desktop-connect";
import { DesktopStore, exportFileName, parseDesktopInfo } from "../../web/lib/desktop.svelte";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const INFO = {
  desktop: true,
  platform: "macos",
  app_version: "0.1.0",
  server: "https://orb-cut-lite.apps.exowatt.com/",
  account: { email: "alice@exowatt.com", name: "Alice Doe", key_name: "Orb Cut Lite for Mac (Alice's Mac)" },
};

type Call = { url: string; init?: RequestInit };

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

describe("desktop detection", () => {
  it("never asks on a non-loopback host", async () => {
    const f = fakeFetch(() => json(200, INFO));
    for (const host of ["orb-cut-lite.apps.exowatt.com", "localhost", "127.0.0.2", ""]) {
      const store = new DesktopStore({ fetch: f.fetch, hostname: () => host });
      expect(await store.load()).toBeNull();
      expect(store.isDesktop).toBe(false);
    }
    expect(f.calls).toHaveLength(0);
  });

  it("reads /desktop.json once on 127.0.0.1", async () => {
    const f = fakeFetch(() => json(200, INFO));
    const store = new DesktopStore({ fetch: f.fetch, hostname: () => "127.0.0.1" });
    const [a, b] = await Promise.all([store.load(), store.load()]);
    await store.load();
    expect(f.calls.map((c) => c.url)).toEqual(["/desktop.json"]);
    expect(a).toBe(b);
    expect(store.isDesktop).toBe(true);
    expect(store.info?.server).toBe("https://orb-cut-lite.apps.exowatt.com");
    expect(store.info?.account?.key_name).toBe(INFO.account.key_name);
  });

  it("stays silent on a 404, HTML, a non-desktop answer or a network error", async () => {
    const answers: (() => Response)[] = [
      () => json(404, { detail: "Not found" }),
      () => new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => json(200, { desktop: false }),
      () => {
        throw new TypeError("network");
      },
    ];
    for (const answer of answers) {
      const store = new DesktopStore({ fetch: fakeFetch(answer).fetch, hostname: () => "127.0.0.1" });
      await expect(store.load()).resolves.toBeNull();
      expect(store.info).toBeNull();
    }
  });

  it("parses the info defensively", () => {
    expect(parseDesktopInfo(null)).toBeNull();
    expect(parseDesktopInfo({ desktop: true })).toBeNull();
    expect(parseDesktopInfo({ ...INFO, account: null })?.account).toBeNull();
    expect(parseDesktopInfo({ desktop: true, server: "http://x" })).toEqual({ desktop: true, platform: "macos", app_version: "", server: "http://x", account: null });
  });
});

describe("desktop calls", () => {
  it("signs out with a JSON POST, then goes to the app's sign-in page", async () => {
    const f = fakeFetch(() => json(200, { ok: true, revoked: true }));
    const replace = vi.fn();
    const store = new DesktopStore({ fetch: f.fetch, hostname: () => "127.0.0.1", replace });
    await store.signOut();
    expect(f.calls[0].url).toBe("/desktop/signout");
    expect(f.calls[0].init).toMatchObject({ method: "POST", body: "{}", credentials: "same-origin", headers: { "content-type": "application/json" } });
    expect(replace).toHaveBeenCalledWith("/desktop/signin");
  });

  it("a failed sign out throws and stays", async () => {
    const replace = vi.fn();
    const store = new DesktopStore({ fetch: fakeFetch(() => json(500, { detail: "Disk full" })).fetch, replace });
    await expect(store.signOut()).rejects.toThrow("Disk full");
    expect(replace).not.toHaveBeenCalled();
  });

  it("opens through the app, else a new window", async () => {
    const openWindow = vi.fn();
    const ok = fakeFetch(() => new Response(null, { status: 204 }));
    await new DesktopStore({ fetch: ok.fetch, openWindow }).openExternal("https://example.com/a");
    expect(JSON.parse(String(ok.calls[0].init?.body))).toEqual({ url: "https://example.com/a" });
    expect(openWindow).not.toHaveBeenCalled();
    await new DesktopStore({ fetch: fakeFetch(() => json(400, { detail: "no" })).fetch, openWindow }).openExternal("https://example.com/b");
    expect(openWindow).toHaveBeenCalledWith("https://example.com/b");
  });

  it("names exports after the cut", () => {
    expect(exportFileName("Launch film")).toBe("Launch film.mp4");
    expect(exportFileName("a/b: c?")).toBe("a b c.mp4");
    expect(exportFileName("")).toBe("export.mp4");
    expect(exportFileName(null)).toBe("export.mp4");
    expect(exportFileName("x.MP4")).toBe("x.MP4");
  });
});

describe("downloads", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("starts, polls running -> done, and reveals", async () => {
    const states = [
      { state: "running", received: 0, total: null },
      { state: "running", received: 50, total: 200 },
      { state: "done", received: 200, total: 200 },
    ];
    let polls = 0;
    const f = fakeFetch((url, init) => {
      if (url === "/desktop/downloads" && init?.method === "POST") return json(201, { id: "d1" });
      if (url === "/desktop/downloads/d1") {
        const s = states[Math.min(polls++, states.length - 1)];
        return json(200, { id: "d1", name: "Cut.mp4", file_name: "Cut (2).mp4", error: null, ...s });
      }
      if (url === "/desktop/downloads/d1/reveal") return new Response(null, { status: 204 });
      return json(404, { detail: "?" });
    });
    const store = new DesktopStore({ fetch: f.fetch, pollMs: 400 });
    const d = store.download("/api/renders/r1/content?download=1", "Cut.mp4");
    expect(d.state).toBe("starting");
    expect(d.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(String(f.calls[0].init?.body))).toEqual({ url: "/api/renders/r1/content?download=1", name: "Cut.mp4" });
    expect(f.calls[0].init?.headers).toEqual({ "content-type": "application/json" });
    expect(d.state).toBe("running");
    expect(d.id).toBe("d1");
    expect(d.fraction).toBeNull();

    await vi.advanceTimersByTimeAsync(400);
    expect(d.state).toBe("running");
    expect(d.fraction).toBeNull();
    await vi.advanceTimersByTimeAsync(400);
    expect(d.received).toBe(50);
    expect(d.fraction).toBe(0.25);
    await vi.advanceTimersByTimeAsync(400);
    expect(d.state).toBe("done");
    expect(d.busy).toBe(false);
    expect(d.fraction).toBe(1);
    expect(d.fileName).toBe("Cut (2).mp4");

    // no more polling once done
    const n = f.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.calls.length).toBe(n);

    await d.reveal();
    expect(f.calls.at(-1)).toMatchObject({ url: "/desktop/downloads/d1/reveal", init: { method: "POST" } });
  });

  it("a failed download carries the app's error and stops polling", async () => {
    const f = fakeFetch((url) =>
      url === "/desktop/downloads"
        ? json(201, { id: "d2" })
        : json(200, { id: "d2", name: "x.mp4", file_name: "x.mp4", state: "failed", received: 10, total: 100, error: "The server said 403." }),
    );
    const d = new DesktopStore({ fetch: f.fetch, pollMs: 400 }).download("/api/renders/r2/content?download=1", "x.mp4");
    await vi.advanceTimersByTimeAsync(400);
    expect(d.state).toBe("failed");
    expect(d.error).toBe("The server said 403.");
    const n = f.calls.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.calls.length).toBe(n);
  });

  it("a refused start fails with the detail", async () => {
    const d = new DesktopStore({ fetch: fakeFetch(() => json(400, { detail: "Only server downloads." })).fetch }).download("/x", "x.mp4");
    await vi.advanceTimersByTimeAsync(0);
    expect(d.state).toBe("failed");
    expect(d.error).toBe("Only server downloads.");
  });

  it("rides out a few network blips, gives up after many", async () => {
    let polls = 0;
    const f = fakeFetch((url) => {
      if (url === "/desktop/downloads") return json(201, { id: "d3" });
      polls++;
      throw new TypeError("Failed to fetch");
    });
    const d = new DesktopStore({ fetch: f.fetch, pollMs: 400 }).download("/x", "x.mp4");
    await vi.advanceTimersByTimeAsync(400 * 3);
    expect(d.state).toBe("running");
    await vi.advanceTimersByTimeAsync(400 * 10);
    expect(d.state).toBe("failed");
    expect(polls).toBe(10);
  });

  it("stop() ends the polling", async () => {
    const f = fakeFetch((url) => (url === "/desktop/downloads" ? json(201, { id: "d4" }) : json(200, { id: "d4", state: "running", received: 1, total: null })));
    const d = new DesktopStore({ fetch: f.fetch, pollMs: 400 }).download("/x", "x.mp4");
    await vi.advanceTimersByTimeAsync(400);
    d.stop();
    const n = f.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.calls.length).toBe(n);
  });
});

describe("/desktop/connect", () => {
  const good = { state: "abcdefghijklmnop1234", port: "49152", challenge: "A".repeat(43), device: "Felipe’s Mac mini" };
  const q = (over: Partial<Record<keyof typeof good, string | null>> = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...good, ...over })) if (v !== null) p.set(k, v as string);
    return `?${p}`;
  };

  it("accepts a well-formed link", () => {
    expect(parseConnectParams(q())).toEqual({ state: good.state, port: 49152, challenge: good.challenge, device: "Felipe’s Mac mini" });
    expect(parseConnectParams(q({ device: "  Studio  " }))?.device).toBe("Studio");
    expect(parseConnectParams(q({ port: "1024" }))?.port).toBe(1024);
    expect(parseConnectParams(q({ port: "65535" }))?.port).toBe(65535);
    expect(parseConnectParams(q({ device: "x".repeat(64) }))).not.toBeNull();
  });

  it("refuses anything missing or malformed", () => {
    const bad: Partial<Record<keyof typeof good, string | null>>[] = [
      { state: null },
      { state: "short" },
      { state: "has spaces in it, sixteen+" },
      { state: "x".repeat(129) },
      { challenge: null },
      { challenge: "A".repeat(42) },
      { challenge: "A".repeat(44) },
      { challenge: `${"A".repeat(42)}=` },
      { port: null },
      { port: "80" },
      { port: "1023" },
      { port: "65536" },
      { port: "49152.5" },
      { port: "0x1000" },
      { port: "01024" },
      { device: null },
      { device: "   " },
      { device: "x".repeat(65) },
      { device: "evil\nname" },
    ];
    for (const over of bad) expect(parseConnectParams(q(over)), JSON.stringify(over)).toBeNull();
  });

  it("only ever redirects to the app's own callback", () => {
    expect(isSafeRedirect("http://127.0.0.1:49152/auth/callback?code=abc&state=s", 49152)).toBe(true);
    expect(isSafeRedirect("http://127.0.0.1:49153/auth/callback?code=abc", 49152)).toBe(false);
    expect(isSafeRedirect("http://127.0.0.1:491520/auth/callback?code=abc", 49152)).toBe(false);
    expect(isSafeRedirect("http://localhost:49152/auth/callback?code=abc", 49152)).toBe(false);
    expect(isSafeRedirect("https://evil.example/auth/callback?code=abc", 49152)).toBe(false);
    expect(isSafeRedirect("http://127.0.0.1:49152@evil.example/auth/callback?", 49152)).toBe(false);
    expect(isSafeRedirect("http://127.0.0.1:49152/auth/callbackx?code=1", 49152)).toBe(false);
    expect(isSafeRedirect(undefined, 49152)).toBe(false);
  });

  it("cancels back to the app with the state", () => {
    expect(cancelUrl(49152, "abc_DEF-123")).toBe("http://127.0.0.1:49152/auth/callback?error=cancelled&state=abc_DEF-123");
  });

  it("makes the code with a JSON POST and reads {detail, code} errors", async () => {
    const params = parseConnectParams(q())!;
    const ok = fakeFetch(() => json(201, { code: "c", redirect_url: "http://127.0.0.1:49152/auth/callback?code=c&state=s", expires_at: "2026-11-18T00:00:00Z" }));
    const r = await createDesktopCode(params, ok.fetch);
    expect(r.code).toBe("c");
    expect(ok.calls[0].url).toBe("/api/desktop/codes");
    expect(ok.calls[0].init).toMatchObject({ method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" } });
    expect(JSON.parse(String(ok.calls[0].init?.body))).toEqual(params);

    const denied = fakeFetch(() => json(403, { detail: "A key can't manage keys.", code: "key_cannot_manage_keys" }));
    const err = await createDesktopCode(params, denied.fetch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiFailure);
    expect((err as ApiFailure).code).toBe("key_cannot_manage_keys");
    expect(connectErrorText(err)).toBe("Open this link in your browser, not in the app.");
    expect(connectErrorText(new ApiFailure(429, "slow down", "too_many_codes"))).toMatch(/Too many sign-in attempts/);
    expect(connectErrorText(new ApiFailure(400, "The device name is too long."))).toBe("The device name is too long.");
    expect(connectErrorText(new TypeError("Failed to fetch"))).toMatch(/Couldn't reach/);
  });

  it("names the key after the Mac", () => {
    expect(desktopKeyName(good.device)).toBe("Orb Cut Lite for Mac (Felipe’s Mac mini)");
  });
});
