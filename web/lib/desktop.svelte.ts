/**
 * Orb Cut Lite for Mac: is this page running inside the Mac app, and the app's loopback calls.
 *
 * The Mac app's webview loads this same SPA from a loopback server inside the app
 * (`http://127.0.0.1:<port>/`) that answers `GET /desktop.json` and a few `/desktop/*` calls
 * (desktop/CONTRACT.md, "Loopback server"). On the web that path is a 404, so `load()` only asks
 * when the page's host is `127.0.0.1`, once, and stays silent on anything but a desktop answer.
 *
 *   void desktop.load();                 // App.svelte, at startup
 *   if (desktop.isDesktop) …             // reactive
 *   const d = desktop.download(url, "My cut.mp4");   // d.state, d.fraction, d.reveal()
 */
import type { DesktopDownload, DesktopInfo } from "../../shared/protocol/desktop";

/** the only host the Mac app's loopback serves on */
export const DESKTOP_HOST = "127.0.0.1";
/** how often a running download is checked */
export const DOWNLOAD_POLL_MS = 400;

type Fetch = typeof fetch;

export interface DesktopEnv {
  fetch: Fetch;
  /** the page's `location.hostname` */
  hostname: () => string;
  /** `location.replace` */
  replace: (url: string) => void;
  /** `window.open(url, "_blank", "noopener")` */
  openWindow: (url: string) => void;
  pollMs: number;
}

const browserEnv = (): DesktopEnv => ({
  fetch: (input, init) => fetch(input, init),
  hostname: () => (typeof location === "undefined" ? "" : location.hostname),
  replace: (url) => location.replace(url),
  openWindow: (url) => void window.open(url, "_blank", "noopener"),
  pollMs: DOWNLOAD_POLL_MS,
});

/** a `/desktop.json` answer, or null when it isn't one */
export function parseDesktopInfo(x: unknown): DesktopInfo | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  if (o.desktop !== true || typeof o.server !== "string") return null;
  const a = o.account as Record<string, unknown> | null | undefined;
  const account =
    a && typeof a === "object" && typeof a.email === "string"
      ? { email: a.email, name: typeof a.name === "string" ? a.name : a.email, key_name: typeof a.key_name === "string" ? a.key_name : "" }
      : null;
  return {
    desktop: true,
    platform: "macos",
    app_version: typeof o.app_version === "string" ? o.app_version : "",
    server: o.server.replace(/\/+$/, ""),
    account,
  };
}

/** the `{detail}` of an error answer, else a fallback */
async function failure(res: Response, fallback: string): Promise<Error> {
  try {
    const b = (await res.json()) as { detail?: unknown };
    if (b && typeof b.detail === "string" && b.detail) return new Error(b.detail);
  } catch {
    /* not JSON */
  }
  return new Error(fallback);
}

const jsonInit = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
  credentials: "same-origin",
});

export type DownloadState = "starting" | "running" | "done" | "failed";

/** one download into ~/Downloads through the loopback; its fields are reactive */
export class DesktopDownloadHandle {
  id = $state<string | null>(null);
  state = $state<DownloadState>("starting");
  received = $state(0);
  total = $state<number | null>(null);
  /** the file's name in ~/Downloads once known (made unique by the app) */
  fileName = $state("");
  error = $state<string | null>(null);
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private misses = 0;

  constructor(
    readonly url: string,
    readonly name: string,
    private readonly env: DesktopEnv,
  ) {
    this.fileName = name;
  }

  /** 0..1 when the size is known, else null */
  get fraction(): number | null {
    if (this.state === "done") return 1;
    return this.total && this.total > 0 ? Math.min(1, this.received / this.total) : null;
  }

  get busy(): boolean {
    return this.state === "starting" || this.state === "running";
  }

  /** POST /desktop/downloads, then poll until done or failed */
  async start(): Promise<void> {
    try {
      const res = await this.env.fetch("/desktop/downloads", jsonInit({ url: this.url, name: this.name }));
      if (!res.ok) throw await failure(res, "Couldn't start the download.");
      const b = (await res.json()) as { id?: unknown };
      if (typeof b?.id !== "string" || !b.id) throw new Error("Couldn't start the download.");
      if (this.stopped) return;
      this.id = b.id;
      this.state = "running";
      this.schedule();
    } catch (e) {
      this.fail(e instanceof Error ? e.message : "Couldn't start the download.");
    }
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.poll(), this.env.pollMs);
  }

  /** one GET /desktop/downloads/:id */
  async poll(): Promise<void> {
    if (this.stopped || !this.id) return;
    let d: DesktopDownload;
    try {
      const res = await this.env.fetch(`/desktop/downloads/${encodeURIComponent(this.id)}`, { credentials: "same-origin" });
      if (res.status === 404) return this.fail("The download went missing.");
      if (!res.ok) throw await failure(res, "Couldn't check the download.");
      d = (await res.json()) as DesktopDownload;
    } catch (e) {
      // a blip: keep trying for a while before giving up
      if (++this.misses >= 10) return this.fail(e instanceof Error ? e.message : "Lost track of the download.");
      return this.schedule();
    }
    if (this.stopped) return;
    this.misses = 0;
    this.received = Number(d.received) || 0;
    this.total = typeof d.total === "number" && d.total > 0 ? d.total : null;
    if (d.file_name) this.fileName = d.file_name;
    if (d.state === "done") {
      this.state = "done";
      this.error = null;
    } else if (d.state === "failed") {
      this.fail(d.error || "The download failed.");
    } else {
      this.schedule();
    }
  }

  private fail(message: string): void {
    this.state = "failed";
    this.error = message;
    this.stop();
  }

  /** stop polling (the app keeps downloading) */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** show the file in Finder */
  async reveal(): Promise<void> {
    if (!this.id) return;
    const res = await this.env.fetch(`/desktop/downloads/${encodeURIComponent(this.id)}/reveal`, jsonInit({}));
    if (!res.ok) throw await failure(res, "Couldn't show the file in Finder.");
  }
}

export class DesktopStore {
  /** set inside the Mac app, null on the web */
  info = $state.raw<DesktopInfo | null>(null);
  private loading: Promise<DesktopInfo | null> | null = null;
  private env: DesktopEnv;

  constructor(env: Partial<DesktopEnv> = {}) {
    this.env = { ...browserEnv(), ...env };
  }

  get isDesktop(): boolean {
    return this.info !== null;
  }

  /** ask the loopback once (only on 127.0.0.1); never throws */
  load(): Promise<DesktopInfo | null> {
    if (this.env.hostname() !== DESKTOP_HOST) return Promise.resolve(null);
    this.loading ??= this.env
      .fetch("/desktop.json", { credentials: "same-origin", headers: { accept: "application/json" } })
      .then(async (res) => {
        if (res.status !== 200) return null;
        const info = parseDesktopInfo(await res.json());
        this.info = info;
        return info;
      })
      .catch(() => null);
    return this.loading;
  }

  /** forget and revoke this Mac's key, then go to the app's sign-in page */
  async signOut(): Promise<void> {
    const res = await this.env.fetch("/desktop/signout", jsonInit({}));
    if (!res.ok) throw await failure(res, "Couldn't sign out.");
    this.env.replace("/desktop/signin");
  }

  /** open a URL in the Mac's default browser (falls back to a new window) */
  async openExternal(url: string): Promise<void> {
    try {
      const res = await this.env.fetch("/desktop/open", jsonInit({ url }));
      if (res.ok) return;
    } catch {
      /* fall back */
    }
    this.env.openWindow(url);
  }

  /** download a same-origin URL into ~/Downloads with live progress */
  download(url: string, name: string): DesktopDownloadHandle {
    const h = new DesktopDownloadHandle(url, name, this.env);
    void h.start();
    return h;
  }
}

export const desktop = new DesktopStore();

/** an `.mp4` file name for a cut's export */
export function exportFileName(cutName: string | null | undefined): string {
  const printable = [...(cutName ?? "")].map((c) => (c.charCodeAt(0) < 32 ? " " : c)).join("");
  const base = printable.replace(/[/\\:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() || "export";
  return /\.mp4$/i.test(base) ? base : `${base}.mp4`;
}
