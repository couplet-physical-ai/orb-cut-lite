/** VENDORED (rewritten) from orb app/src/lib/platform/web.ts: the browser platform, no bridge. */
import type { Platform } from "./types";

export function createWebPlatform(): Platform {
  return {
    kind: "web",
    fileUrl: (path) => path,
    pickFiles: async () => [],
    openUrl: async (url) => {
      window.open(url, "_blank", "noopener");
    },
  };
}
