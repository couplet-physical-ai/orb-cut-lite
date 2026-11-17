/**
 * Typed 501 stubs: register endpoints of the contract (shared/protocol `ApiEndpoints`) that a
 * module does not implement yet. Wave-2 modules delete entries from their stub list as they
 * implement the real handlers (a real handler registered BEFORE `registerStubs` wins anyway:
 * Hono runs the first matching handler).
 */
import type { Hono } from "hono";
import { notImplemented } from "../../shared/protocol/common";
import type { Endpoint } from "../../shared/protocol";
import { requireCaller, type AppEnv } from "../auth";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export function splitEndpoint(e: Endpoint): { method: Method; path: string } {
  const i = e.indexOf(" ");
  return { method: e.slice(0, i) as Method, path: e.slice(i + 1) };
}

/** register each endpoint as: 401 without a caller, else 501 `{detail, code: "not_implemented"}` */
export function registerStubs(app: Hono<AppEnv>, endpoints: readonly Endpoint[]): void {
  for (const e of endpoints) {
    const { method, path } = splitEndpoint(e);
    app.on(method, path, (c) => {
      requireCaller(c);
      return c.json(notImplemented(e), 501);
    });
  }
}
