/**
 * A tiny history router: `/`, `/c/:id`, `/w/:rid`, `/settings/keys`,
 * `/desktop/connect` (the Mac app's browser sign-in). The server answers every
 * extension-less path with index.html, so deep links and reloads work.
 */

export type Route =
  | { name: "home" }
  | { name: "editor"; id: string }
  | { name: "watch"; rid: string }
  | { name: "keys" }
  | { name: "desktopConnect" }
  | { name: "notfound"; path: string };

export function parseRoute(pathname: string): Route {
  const p = pathname.replace(/\/+$/, "") || "/";
  if (p === "/") return { name: "home" };
  let m = /^\/c\/([^/]+)$/.exec(p);
  if (m) return { name: "editor", id: decodeURIComponent(m[1]) };
  m = /^\/w\/([^/]+)$/.exec(p);
  if (m) return { name: "watch", rid: decodeURIComponent(m[1]) };
  if (p === "/settings/keys") return { name: "keys" };
  if (p === "/desktop/connect") return { name: "desktopConnect" };
  return { name: "notfound", path: p };
}

class Router {
  route = $state<Route>(parseRoute(typeof location === "undefined" ? "/" : location.pathname));

  constructor() {
    if (typeof window === "undefined") return;
    window.addEventListener("popstate", () => (this.route = parseRoute(location.pathname)));
  }

  navigate(path: string, opts: { replace?: boolean } = {}): void {
    if (opts.replace) history.replaceState(null, "", path);
    else history.pushState(null, "", path);
    this.route = parseRoute(location.pathname);
    window.scrollTo(0, 0);
  }

  /** onclick for same-origin links: navigate without a reload (modifier clicks open normally) */
  link = (e: MouseEvent): void => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.("a");
    if (!a || a.target || a.hasAttribute("download")) return;
    const href = a.getAttribute("href");
    if (!href || !href.startsWith("/") || href.startsWith("//") || href.startsWith("/api/")) return;
    e.preventDefault();
    this.navigate(href);
  };
}

export const router = new Router();
