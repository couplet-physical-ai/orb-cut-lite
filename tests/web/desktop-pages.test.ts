// @vitest-environment happy-dom
/**
 * Orb Cut Lite for Mac, rendered: the /desktop/connect page (valid link, broken link, Connect,
 * the redirect guard, opened inside the app) and the Keys page in desktop and web mode. Fetch is a
 * fake; the components mount in happy-dom (the stand-in for a screenshot where no browser runs).
 */
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

// the test runner resolves "svelte" to its server build (no "browser" condition): mount with the
// client runtime, the one the components are compiled against here
vi.mock("svelte", () =>
  // @ts-expect-error the client entry has no declaration file of its own
  import("../../node_modules/svelte/src/index-client.js"),
);
import { desktop } from "../../web/lib/desktop.svelte";
import { meStore } from "../../web/lib/me.svelte";
import DesktopConnect from "../../web/routes/DesktopConnect.svelte";
import Keys from "../../web/routes/Keys.svelte";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ME = { email: "alice@exowatt.com", name: "Alice Doe", picture: null, auth: "sso", dev: false };
const LINK = "/desktop/connect?state=abcdefghijklmnop1234&port=49152&challenge=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&device=Felipe%E2%80%99s%20Mac%20mini";

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

let app: Record<string, unknown> | null = null;
function render(component: typeof DesktopConnect | typeof Keys) {
  const target = document.createElement("div");
  document.body.append(target);
  app = mount(component, { target });
  flushSync();
  return target;
}

afterEach(() => {
  if (app) unmount(app);
  app = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  meStore.me = null;
  (meStore as unknown as { loading: unknown }).loading = null;
  desktop.info = null;
});

const button = (root: Element, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

describe("/desktop/connect", () => {
  it("asks to connect this Mac as the signed-in person", async () => {
    history.replaceState(null, "", LINK);
    vi.stubGlobal("fetch", vi.fn(async () => json(200, ME)));
    const root = render(DesktopConnect);
    await settle();
    expect(document.title).toBe("Connect Orb Cut Lite for Mac");
    expect(root.querySelector("h1")?.textContent).toBe("Connect Orb Cut Lite for Mac");
    const lead = root.querySelector(".lead")!;
    expect(lead.textContent?.replace(/\s+/g, " ").trim()).toBe("Connect Orb Cut Lite for Mac on Felipe’s Mac mini as Alice Doe?");
    expect(lead.querySelector("b")?.textContent).toBe("Alice Doe");
    expect(root.textContent).toContain("alice@exowatt.com");
    expect(root.textContent).toContain("“Orb Cut Lite for Mac (Felipe’s Mac mini)”");
    expect(button(root, "Connect")).toBeTruthy();
    expect(button(root, "Cancel")).toBeTruthy();
  });

  it("says a broken link is incomplete and asks for nothing", async () => {
    history.replaceState(null, "", "/desktop/connect?state=short&port=80");
    const f = vi.fn(async () => json(200, ME));
    vi.stubGlobal("fetch", f);
    const root = render(DesktopConnect);
    await settle();
    expect(root.textContent).toContain("This sign-in link is incomplete. Start again from Orb Cut Lite for Mac.");
    expect(button(root, "Connect")).toBeUndefined();
    expect(f).not.toHaveBeenCalled();
  });

  it("refuses a redirect that isn't the app's own callback", async () => {
    history.replaceState(null, "", LINK);
    const f = vi.fn(async (url: string) =>
      url === "/api/me" ? json(200, ME) : json(201, { code: "c", redirect_url: "https://evil.example/auth/callback?code=c", expires_at: "x" }),
    );
    vi.stubGlobal("fetch", f);
    const root = render(DesktopConnect);
    await settle();
    button(root, "Connect")!.click();
    await settle();
    expect(f.mock.calls.map((c) => c[0])).toContain("/api/desktop/codes");
    expect(root.querySelector(".note.err")?.textContent).toMatch(/unexpected address/);
    expect(button(root, "Connect")?.disabled).toBe(false);
  });

  it("shows the server's error readably", async () => {
    history.replaceState(null, "", LINK);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => (url === "/api/me" ? json(200, ME) : json(429, { detail: "Too many codes.", code: "too_many_codes" }))),
    );
    const root = render(DesktopConnect);
    await settle();
    button(root, "Connect")!.click();
    await settle();
    expect(root.querySelector(".note.err")?.textContent).toMatch(/Too many sign-in attempts/);
  });

  it("inside the app (a key caller) points to the browser", async () => {
    history.replaceState(null, "", LINK);
    vi.stubGlobal("fetch", vi.fn(async () => json(200, { ...ME, auth: "key" })));
    const root = render(DesktopConnect);
    await settle();
    expect(root.textContent).toContain("Open this link in your browser, not in the app.");
    expect(button(root, "Connect")).toBeUndefined();
  });
});

describe("Keys page", () => {
  const KEYS = [
    { id: "k1", name: "Orb Cut Lite for Mac (Studio)", prefix: "ocl_ab12", created_at: "2026-11-18T10:00:00Z", last_used_at: null, revoked_at: null },
    { id: "k2", name: "phi on my laptop", prefix: "ocl_cd34", created_at: "2026-11-17T10:00:00Z", last_used_at: null, revoked_at: null },
  ];
  const fetchKeys = () =>
    vi.fn(async (url: string) => (url === "/api/me" ? json(200, ME) : url === "/api/keys" ? json(200, KEYS) : json(404, { detail: "no" })));

  it("web mode: create form, Revoke buttons and the quiet Mac app link", async () => {
    history.replaceState(null, "", "/settings/keys");
    vi.stubGlobal("fetch", fetchKeys());
    const root = render(Keys);
    await settle();
    expect(root.querySelector("form.create")).toBeTruthy();
    expect([...root.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Revoke")).toHaveLength(2);
    const link = root.querySelector<HTMLAnchorElement>(".getmac a")!;
    expect(link.textContent).toBe("Get the Mac app");
    expect(link.getAttribute("href")).toBe("https://orb-cut-lite.docs.exowatt.com/desktop/");
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener");
    expect(root.querySelector(".mac")).toBeNull();
    expect(root.querySelector(".tag")).toBeNull();
  });

  it("desktop mode: no create or revoke, the note, and this Mac's key tagged", async () => {
    history.replaceState(null, "", "/settings/keys");
    desktop.info = {
      desktop: true,
      platform: "macos",
      app_version: "0.1.0",
      server: "https://orb-cut-lite.apps.exowatt.com",
      account: { email: ME.email, name: ME.name, key_name: "Orb Cut Lite for Mac (Studio)" },
    };
    const f = fetchKeys();
    vi.stubGlobal("fetch", f);
    const root = render(Keys);
    await settle();
    expect(root.querySelector("form.create")).toBeNull();
    expect(button(root, "Revoke")).toBeUndefined();
    expect(root.querySelector(".mac")?.textContent).toContain(
      "This Mac signs in with its own key (Orb Cut Lite for Mac (Studio)). Keys are created and revoked in the browser.",
    );
    expect(root.querySelector(".getmac")).toBeNull();
    const mine = root.querySelector("li.mine");
    expect(mine?.textContent).toContain("Orb Cut Lite for Mac (Studio)");
    expect(mine?.querySelector(".tag")?.textContent).toBe("This Mac");
    expect(root.querySelectorAll("li.mine")).toHaveLength(1);
    expect(root.textContent).toContain("curl -fsSL https://orb-cut-lite.apps.exowatt.com/install.sh | sh");

    button(root, "Open Keys in the browser")!.click();
    await settle();
    const open = f.mock.calls.find((c) => c[0] === "/desktop/open") as unknown as [string, RequestInit] | undefined;
    expect(JSON.parse(String(open?.[1].body))).toEqual({ url: "https://orb-cut-lite.apps.exowatt.com/settings/keys" });
  });
});
