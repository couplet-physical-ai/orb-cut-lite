/**
 * `GET /api/openapi.json` (app-manifest `api.openapi_path`): an OpenAPI 3.1 index of the contract
 * generated from `ENDPOINTS` (shared/protocol). It lists every route, its path parameters and
 * auth; request/response shapes are the TypeScript types in shared/protocol (named per operation
 * in `x-orb-types`), the source of truth.
 */
import { ENDPOINTS, type Endpoint } from "../shared/protocol";
import { config } from "./config";

const BINARY = new Set<Endpoint>([
  "GET /api/media/:mid/content",
  "GET /api/media/:mid/proxy",
  "GET /api/media/:mid/poster",
  "GET /api/media/:mid/thumb",
  "GET /api/media/:mid/peaks.bin",
  "GET /api/renders/:rid/content",
  "GET /api/cuts/:id/frame",
]);

const TAGS: [RegExp, string][] = [
  [/^\/api\/(health|me)$/, "meta"],
  [/^\/api\/people/, "cuts"],
  [/\/media|\/media\//, "media"],
  [/\/renders|\/frame$/, "renders"],
  [/\/agent/, "agent"],
  [/^\/api\/keys/, "keys"],
  [/^\/api\/desktop/, "desktop"],
  [/^\/api\/cuts/, "cuts"],
];

/** answered without a session (no `security`): the credential is elsewhere (the exchange's body carries a one-time code) */
const PUBLIC = new Set<Endpoint>(["GET /api/health", "POST /api/desktop/exchange"]);

let cached: Record<string, unknown> | null = null;

export function openApiDocument(): Record<string, unknown> {
  if (cached) return cached;
  const paths: Record<string, Record<string, unknown>> = {};
  for (const e of ENDPOINTS) {
    const [method, path] = e.split(" ") as [string, string];
    const oaPath = path.replace(/:([a-z]+)/g, "{$1}");
    const params = [...path.matchAll(/:([a-z]+)/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } }));
    const tag = TAGS.find(([rx]) => rx.test(path))?.[1] ?? "api";
    const ok = BINARY.has(e) ? { content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } } : { content: { "application/json": { schema: { type: "object" } } } };
    const bodyless = path.endsWith("/cancel") || path.endsWith("/restore");
    const rawBody = e === "PUT /api/media/:mid/content";
    const requestBody =
      ["POST", "PUT", "PATCH"].includes(method) && !bodyless
        ? { required: true, content: rawBody ? { "application/octet-stream": { schema: { type: "string", format: "binary" } } } : { "application/json": { schema: { type: "object" } } } }
        : undefined;
    const status = method === "DELETE" ? "204" : method === "POST" && !bodyless ? "201" : "200";
    (paths[oaPath] ??= {})[method.toLowerCase()] = {
      operationId: e.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_|_$/g, ""),
      summary: e,
      tags: [tag],
      parameters: params,
      ...(requestBody ? { requestBody } : {}),
      responses: {
        [status]: { description: "OK", ...(method === "DELETE" ? {} : ok) },
        default: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } } },
      },
      ...(PUBLIC.has(e) ? { security: [] } : {}),
      "x-orb-types": `shared/protocol ApiEndpoints["${e}"]`,
    };
  }
  cached = {
    openapi: "3.1.0",
    info: { title: "Orb Cut Lite API", version: config.version, description: "Collaborative, agent-driven video editor. Types: shared/protocol in the repo. Live editing: WebSocket /collab, or /api/collab with a personal key (Hocuspocus, document cut:<uuid>)." },
    servers: config.baseUrl ? [{ url: config.baseUrl }] : [],
    security: [{ sso: [] }, { apiKey: [] }],
    components: {
      securitySchemes: {
        sso: { type: "http", scheme: "bearer", description: "Exowatt SSO (Google ID token via the platform edge)" },
        apiKey: { type: "http", scheme: "bearer", description: "Personal API key ocl_…" },
      },
      schemas: {
        ApiError: { type: "object", required: ["detail"], properties: { detail: { type: "string" }, code: { type: "string" }, errors: { type: "array", items: { type: "object" } } } },
      },
    },
    paths,
  };
  return cached;
}
