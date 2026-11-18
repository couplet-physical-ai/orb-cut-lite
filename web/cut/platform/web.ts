/** VENDORED (rewritten) from orb app/src/lib/platform/web.ts: the browser platform, no bridge. */
import { desktop } from "../../lib/desktop.svelte";
import type { Platform } from "./types";

/** an absolute http(s) URL on another origin (inside the Mac app: open it in the default browser) */
function isExternal(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && u.origin !== location.origin;
  } catch {
    return false;
  }
}

export function createWebPlatform(): Platform {
  return {
    kind: "web",
    fileUrl: (path) => path,
    pickFiles: async () => [],
    openUrl: async (url) => {
      if (desktop.isDesktop && isExternal(url)) return desktop.openExternal(url);
      window.open(url, "_blank", "noopener");
    },
  };
}
