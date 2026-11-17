/** VENDORED (rewritten) from orb app/src/lib/platform/index.ts: always the web platform (Tauri removed). */
import type { Platform } from "./types";
import { createWebPlatform } from "./web";

export type * from "./types";

export const isTauri = false;

export const platform: Platform = createWebPlatform();
