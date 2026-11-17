/**
 * Cuts, members, docs, versions, people.
 *
 * A cut is a row in `cuts` plus its live Y.Doc (Hocuspocus document `cut:<id>`, see
 * ./collab.ts and shared/ydoc.ts). The doc endpoints read and write that live Y.Doc (writes
 * broadcast to everyone connected and are persisted); versions are immutable snapshots.
 *
 * Roles: the owner (`cuts.owner_email`) is `owner`; `cut_members` rows give `editor` / `viewer`;
 * anyone else at Exowatt gets the cut's `general_access` (`edit` -> editor, `view` -> viewer,
 * `none` -> no access, 404). Editors and owners edit; only the owner renames-with-access-change,
 * deletes, and manages members (editors may add viewers/editors: see `PUT /members`).
 *
 * Role changes are live: a person demoted to viewer keeps their open /collab connection but it
 * turns read-only at once (the server re-sends `authenticated` with scope `readonly`); a person who
 * loses access has their socket closed (`COLLAB_CLOSE.revoked`, see ./collab.ts).
 */
import type { CutDoc } from "../model/types";
import type { ApiError, IsoTime, Person, Uuid } from "./common";

export type Role = "owner" | "editor" | "viewer";
export type GeneralAccess = "edit" | "view" | "none";
export type CutScope = "mine" | "shared" | "all";

export const ROLES: readonly Role[] = ["owner", "editor", "viewer"];
export const GENERAL_ACCESS: readonly GeneralAccess[] = ["edit", "view", "none"];

/** true when `role` may change the timeline */
export function roleCanEdit(role: Role | null | undefined): boolean {
  return role === "owner" || role === "editor";
}

/** the role `general_access` grants to someone who is neither owner nor member */
export function roleFromGeneralAccess(a: GeneralAccess): Role | null {
  return a === "edit" ? "editor" : a === "view" ? "viewer" : null;
}

/** `GET /api/me` */
export interface Me extends Person {
  /** how this request was authenticated */
  auth: "sso" | "key" | "dev";
  /** dev only: the server honours `?as=` / `x-dev-user` (NODE_ENV != production) */
  dev: boolean;
}

/** One row of the home list (`GET /api/cuts`). */
export interface CutSummary {
  id: Uuid;
  name: string;
  description: string;
  owner: Person;
  /** the caller's role on this cut */
  role: Role;
  general_access: GeneralAccess;
  created_at: IsoTime;
  updated_at: IsoTime;
  /** null unless archived (archived cuts are hidden from lists) */
  archived_at: IsoTime | null;
  /** cached from the doc when known (sequence length, for the list) */
  duration_frames?: number | null;
  fps?: number | null;
  /** a poster for the list card (first media poster or a frame), when the server has one */
  poster_url?: string | null;
  /** people with explicit access: the owner + member rows (general_access not counted) */
  member_count?: number;
  /**
   * `GET /api/cuts`: the first people with explicit access (owner first, then members by name),
   * at most 4, for the card's avatar stack (`member_count` says how many there are in all)
   */
  members?: Person[];
  /** `GET /api/cuts`: how many people have the cut open right now (live /collab connections) */
  live?: number;
}

/** A member row (`cut_members`), with the person's profile. */
export interface Member extends Person {
  role: Role;
  added_by: string | null;
  added_at: IsoTime | null;
}

/** `GET /api/cuts/:id` (and the answer of POST / PATCH). */
export interface Cut extends CutSummary {
  /** owner first, then members by name */
  members: Member[];
  /** the caller may edit the timeline (owner or editor) */
  can_edit: boolean;
  /** where the live doc is: connect `HocuspocusProvider({url: <origin>+collab.path, name: collab.document})` */
  collab: { path: string; document: string };
}

// ---------------------------------------------------------------- requests / responses

/** `GET /api/cuts?scope=mine|shared|all` -> `CutSummary[]` (newest `updated_at` first). Default `all`. */
export interface ListCutsQuery {
  scope?: CutScope;
}

/** `POST /api/cuts` -> 201 `Cut`. `doc` seeds the timeline (validated, 422 if invalid); default `emptyDoc()`. */
export interface CreateCutRequest {
  name: string;
  description?: string;
  doc?: CutDoc;
}

/** `PATCH /api/cuts/:id` -> `Cut`. `general_access` is owner-only (403 otherwise). */
export interface UpdateCutRequest {
  name?: string;
  description?: string;
  general_access?: GeneralAccess;
}

/** `DELETE /api/cuts/:id` (owner only) -> 204. Archives (sets `archived_at`); the doc is kept. */

/** `GET /api/cuts/:id/members` -> `Member[]` (owner first). */

/** One member change of `PUT /api/cuts/:id/members`. */
export interface PutMemberRequest {
  /** an allowed-domain address (exowatt.com); case-insensitive */
  email: string;
  /** `owner` hands the cut over: that person becomes the owner, the old owner becomes an editor */
  role: Role;
}

/**
 * `PUT /api/cuts/:id/members` -> `Member[]` (the full list after the change).
 * Body: one change `{email, role}`, or several `{members: [{email, role}, …]}` (applied in order).
 * Upsert: each listed email gets that role (added if new); people not listed are unchanged.
 * Owner: any change, including `role: "owner"` (ownership transfer; there is always exactly one
 * owner). Editor: may add NEW people as editor/viewer; may not change anyone already listed.
 * Viewer: 403. The owner's own role cannot be lowered here (400: hand ownership over first).
 * Takes effect live on open /collab connections.
 */
export interface PutMembersRequest {
  members?: PutMemberRequest[];
  email?: string;
  role?: Role;
}

/**
 * `DELETE /api/cuts/:id/members/:email` -> 204 (owner removes anyone but themselves; anyone removes
 * themselves). 404 `not_member` when the person has no member row. The person keeps whatever
 * `general_access` gives them; if that is nothing, their open /collab sockets close.
 */

/** `GET /api/cuts/:id/doc` -> the live doc (the Y.Doc read through shared/ydoc `ydocToCutDoc`). */
export interface CutDocResponse {
  doc: CutDoc;
  /**
   * the latest version number; the server snapshots the live doc first when it has moved on, so
   * `doc` is exactly version `version` (pass it back as `base_version`). 0 only for cuts that have
   * no versions at all.
   */
  version: number;
  updated_at: IsoTime | null;
}

/**
 * `PUT /api/cuts/:id/doc` -> `PutCutDocResponse`. Replaces the live timeline with `doc` as one
 * transaction (minimal per-field diff; collaborators see it land), appends `summary` to the
 * activity log, and snapshots a version. 422 when `doc` is invalid and cannot be repaired.
 */
export interface PutCutDocRequest {
  doc: CutDoc;
  /** past tense, what changed: "tightened the intro to 8 s" (default "edited the cut") */
  summary: string;
  /**
   * optimistic concurrency: the `version` your doc was based on (from `GET /doc`). When the live
   * timeline is no longer exactly that version, the server answers 409 `CutDocConflict` with the
   * current doc and its version (rebase onto it and retry). Omit to overwrite unconditionally.
   */
  base_version?: number;
}

/** 409 body of `PUT /api/cuts/:id/doc` when `base_version` is stale. */
export interface CutDocConflict extends ApiError {
  code: "conflict";
  /** the version of `doc` (snapshotted for you when the live doc had moved on) */
  version: number;
  doc: CutDoc;
}

export interface PutCutDocResponse {
  doc: CutDoc;
  version: number;
  /** the server had to repair the doc (shared/ydoc `repairCutDoc`) before writing it */
  repaired: boolean;
}

/** A saved version (`cut_versions`). */
export interface Version {
  n: number;
  by: Person | null;
  summary: string;
  created_at: IsoTime;
  /**
   * what made it. The server writes `auto` (the live doc, at most every 60 s of editing and when
   * the last editor leaves), `manual` (`PUT /doc`), `restore` and `import` (created with a doc).
   * `save` / `agent` are reserved (never written today).
   */
  kind?: "save" | "agent" | "restore" | "auto" | "manual" | "import";
}

/** `GET /api/cuts/:id/versions` -> `Version[]` (newest first). */

/** `GET /api/cuts/:id/versions/:n` -> `VersionWithDoc`. */
export interface VersionWithDoc extends Version {
  doc: CutDoc;
}

/** `POST /api/cuts/:id/versions/:n/restore` (editor) -> `PutCutDocResponse` (the restore is itself a new version). */

/**
 * `GET /api/people?q=<text>` -> `PersonHit[]` (max 20): people who have signed in to Orb Cut Lite
 * (name/email contains `q`, most recently seen first), then active Exowatt people from the Bingo
 * directory when the server has a Bingo key. Empty (or whitespace) `q`: suggestions, never the
 * caller: people who share cuts with the caller (most shared first), then recent users; no Bingo.
 */
export interface PeopleQuery {
  q?: string;
}

/** One `GET /api/people` result. */
export interface PersonHit extends Person {
  title?: string | null;
  department?: string | null;
  /** `users`: has signed in here; `bingo`: from the people directory */
  source?: "users" | "bingo";
}
