/**
 * Personal API keys (`ocl_…`) for /mcp and scripted /api use: `Authorization: Bearer ocl_…`.
 * The server stores sha256(secret) and the visible prefix only; the secret is shown once.
 * A key acts as its owner (same roles) and never outlives a revoke.
 */
import type { IsoTime, Uuid } from "./common";

export const API_KEY_PREFIX = "ocl_";

/** true for strings shaped like one of our keys (cheap check before hashing) */
export function looksLikeApiKey(s: string): boolean {
  return s.startsWith(API_KEY_PREFIX) && s.length >= API_KEY_PREFIX.length + 20;
}

export interface ApiKey {
  id: Uuid;
  name: string;
  /** the first characters of the secret, for recognising it ("ocl_3fa9…") */
  prefix: string;
  created_at: IsoTime;
  last_used_at: IsoTime | null;
  revoked_at: IsoTime | null;
}

/** `GET /api/keys` -> `ApiKey[]` (the caller's, newest first, revoked ones included). */

/** `POST /api/keys` -> 201 `CreateApiKeyResponse`. */
export interface CreateApiKeyRequest {
  name: string;
}

export interface CreateApiKeyResponse {
  key: ApiKey;
  /** the full secret (`ocl_…`): shown once, never retrievable again */
  secret: string;
}

/** `DELETE /api/keys/:id` -> 204 (revokes). */
