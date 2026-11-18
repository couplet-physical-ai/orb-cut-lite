/**
 * The Orb Cut Lite API contract: the types the server implements and the web calls.
 * One file per area; this index re-exports them and adds the endpoint map (`ApiEndpoints`),
 * the single place that pairs every route with its request and response types.
 */
import type { CutDoc } from "../model/types";
import type { AgentRun, CreateAgentRunRequest } from "./agent";
import type { CreateDesktopCodeRequest, CreateDesktopCodeResponse, DesktopExchangeRequest, DesktopExchangeResponse } from "./desktop";
import type { ApiKey, CreateApiKeyRequest, CreateApiKeyResponse } from "./keys";
import type {
  CreateCutRequest,
  Cut,
  CutDocResponse,
  CutScope,
  CutSummary,
  Me,
  Member,
  PutCutDocRequest,
  PutCutDocResponse,
  PutMembersRequest,
  UpdateCutRequest,
  Version,
  VersionWithDoc,
} from "./cuts";
import type { CreateMediaRequest, CreateMediaResponse, Media, PeaksMeta } from "./media";
import type { CreateRenderRequest, Render } from "./renders";
import type { Person } from "./common";

export * from "./common";
export * from "./cuts";
export * from "./media";
export * from "./renders";
export * from "./agent";
export * from "./keys";
export * from "./desktop";
export * from "./awareness";
export * from "./collab";

/** `GET /api/health` (no auth). */
export interface Health {
  ok: boolean;
  service: "orb-cut-lite";
  version: string;
  uptime_s: number;
  db: "ok" | "error";
  storage: "s3" | "fs";
}

/** A binary response (jpeg, mp4, octet-stream); fetch it as a URL, not JSON. */
export type Binary = { readonly __binary: true };
/** 204 No Content */
export type NoContent = void;

type E<Req, Res, Query = never> = { req: Req; res: Res; query: Query };

/**
 * Every endpoint: `"METHOD /path/:param"` -> request body, response body, query.
 * `never` request = no body. All paths are under the same origin.
 */
export interface ApiEndpoints {
  "GET /api/health": E<never, Health>;
  "GET /api/me": E<never, Me>;

  // cuts
  "GET /api/cuts": E<never, CutSummary[], { scope?: CutScope }>;
  "POST /api/cuts": E<CreateCutRequest, Cut>;
  "GET /api/cuts/:id": E<never, Cut>;
  "PATCH /api/cuts/:id": E<UpdateCutRequest, Cut>;
  "DELETE /api/cuts/:id": E<never, NoContent>;
  "GET /api/cuts/:id/members": E<never, Member[]>;
  "PUT /api/cuts/:id/members": E<PutMembersRequest, Member[]>;
  "DELETE /api/cuts/:id/members/:email": E<never, NoContent>;
  "GET /api/cuts/:id/doc": E<never, CutDocResponse>;
  "PUT /api/cuts/:id/doc": E<PutCutDocRequest, PutCutDocResponse>;
  "GET /api/cuts/:id/versions": E<never, Version[]>;
  "GET /api/cuts/:id/versions/:n": E<never, VersionWithDoc>;
  "POST /api/cuts/:id/versions/:n/restore": E<never, PutCutDocResponse>;
  "GET /api/people": E<never, Person[], { q?: string }>;

  // media
  "GET /api/cuts/:id/media": E<never, Media[]>;
  "POST /api/cuts/:id/media": E<CreateMediaRequest, CreateMediaResponse>;
  "PUT /api/media/:mid/content": E<Binary, Media>;
  "GET /api/media/:mid": E<never, Media>;
  "DELETE /api/media/:mid": E<never, NoContent, { force?: "1" }>;
  "GET /api/media/:mid/content": E<never, Binary>;
  "GET /api/media/:mid/proxy": E<never, Binary>;
  "GET /api/media/:mid/poster": E<never, Binary>;
  "GET /api/media/:mid/thumb": E<never, Binary, { t: number; h?: number }>;
  "GET /api/media/:mid/peaks": E<never, PeaksMeta>;
  "GET /api/media/:mid/peaks.bin": E<never, Binary>;

  // renders
  "POST /api/cuts/:id/renders": E<CreateRenderRequest, Render>;
  "GET /api/cuts/:id/renders": E<never, Render[]>;
  "GET /api/renders/:rid": E<never, Render>;
  "POST /api/renders/:rid/cancel": E<never, Render>;
  "GET /api/renders/:rid/content": E<never, Binary, { download?: "1" }>;
  "GET /api/cuts/:id/frame": E<never, Binary, { f: number; w?: number }>;

  // agent
  "POST /api/cuts/:id/agent/runs": E<CreateAgentRunRequest, AgentRun>;
  "GET /api/cuts/:id/agent/runs": E<never, AgentRun[]>;
  "POST /api/agent/runs/:rid/cancel": E<never, AgentRun>;
  /** undo everything a finished run changed that nobody has changed since (editor) */
  "POST /api/agent/runs/:rid/revert": E<never, AgentRun>;

  // personal API keys
  "GET /api/keys": E<never, ApiKey[]>;
  "POST /api/keys": E<CreateApiKeyRequest, CreateApiKeyResponse>;
  /** a key caller revokes the key it calls with (the Mac app's sign-out); anyone else 400 `not_a_key` */
  "DELETE /api/keys/self": E<never, NoContent>;
  "DELETE /api/keys/:id": E<never, NoContent>;

  // Orb Cut Lite for Mac: the browser sign-in (shared/protocol/desktop.ts)
  /** SSO (or dev) caller: a one-time code for the app's loopback redirect */
  "POST /api/desktop/codes": E<CreateDesktopCodeRequest, CreateDesktopCodeResponse>;
  /** no session (the code is the credential): the code + PKCE verifier -> a personal key */
  "POST /api/desktop/exchange": E<DesktopExchangeRequest, DesktopExchangeResponse>;
}

export type Endpoint = keyof ApiEndpoints;
export type ReqOf<K extends Endpoint> = ApiEndpoints[K]["req"];
export type ResOf<K extends Endpoint> = ApiEndpoints[K]["res"];
export type QueryOf<K extends Endpoint> = ApiEndpoints[K]["query"];

/** Every endpoint key, for route-coverage tests (server registers each one, real or 501). */
export const ENDPOINTS = [
  "GET /api/health",
  "GET /api/me",
  "GET /api/cuts",
  "POST /api/cuts",
  "GET /api/cuts/:id",
  "PATCH /api/cuts/:id",
  "DELETE /api/cuts/:id",
  "GET /api/cuts/:id/members",
  "PUT /api/cuts/:id/members",
  "DELETE /api/cuts/:id/members/:email",
  "GET /api/cuts/:id/doc",
  "PUT /api/cuts/:id/doc",
  "GET /api/cuts/:id/versions",
  "GET /api/cuts/:id/versions/:n",
  "POST /api/cuts/:id/versions/:n/restore",
  "GET /api/people",
  "GET /api/cuts/:id/media",
  "POST /api/cuts/:id/media",
  "PUT /api/media/:mid/content",
  "GET /api/media/:mid",
  "DELETE /api/media/:mid",
  "GET /api/media/:mid/content",
  "GET /api/media/:mid/proxy",
  "GET /api/media/:mid/poster",
  "GET /api/media/:mid/thumb",
  "GET /api/media/:mid/peaks",
  "GET /api/media/:mid/peaks.bin",
  "POST /api/cuts/:id/renders",
  "GET /api/cuts/:id/renders",
  "GET /api/renders/:rid",
  "POST /api/renders/:rid/cancel",
  "GET /api/renders/:rid/content",
  "GET /api/cuts/:id/frame",
  "POST /api/cuts/:id/agent/runs",
  "GET /api/cuts/:id/agent/runs",
  "POST /api/agent/runs/:rid/cancel",
  "POST /api/agent/runs/:rid/revert",
  "GET /api/keys",
  "POST /api/keys",
  "DELETE /api/keys/self",
  "DELETE /api/keys/:id",
  "POST /api/desktop/codes",
  "POST /api/desktop/exchange",
] as const satisfies readonly Endpoint[];

// compile-time: ENDPOINTS lists every key of ApiEndpoints
type MissingEndpoint = Exclude<Endpoint, (typeof ENDPOINTS)[number]>;
const _endpointsComplete: [MissingEndpoint] extends [never] ? true : MissingEndpoint = true;
void _endpointsComplete;

/** Fill `:params` of an endpoint path: `apiPath("GET /api/cuts/:id", {id})` -> `/api/cuts/<id>`. */
export function apiPath(endpoint: Endpoint, params: Record<string, string | number> = {}): string {
  const path = endpoint.slice(endpoint.indexOf(" ") + 1);
  return path.replace(/:([a-z]+)/g, (_, k: string) => {
    const v = params[k];
    if (v === undefined) throw new Error(`apiPath: missing :${k} for ${endpoint}`);
    return encodeURIComponent(String(v));
  });
}

/** The doc type the protocol carries (re-exported for convenience). */
export type { CutDoc };
