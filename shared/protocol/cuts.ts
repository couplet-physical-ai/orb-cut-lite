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
 */
import type { CutDoc } from "../model/types";
import type { IsoTime, Person, Uuid } from "./common";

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

/**
 * `PUT /api/cuts/:id/members` -> `Member[]` (the full list after the change).
 * Upsert: each listed email gets that role (added if new); people not listed are unchanged.
 * Owner: any change. Editor: may add people as editor/viewer, may not demote/remove others.
 * The owner's own row cannot be changed here (400).
 */
export interface PutMembersRequest {
  members: { email: string; role: Exclude<Role, "owner"> }[];
}

/** `DELETE /api/cuts/:id/members/:email` -> 204 (owner; or anyone removing themselves). */

/** `GET /api/cuts/:id/doc` -> the live doc (the Y.Doc read through shared/ydoc `ydocToCutDoc`). */
export interface CutDocResponse {
  doc: CutDoc;
  /** latest saved version number (0 when no version has been snapshotted yet) */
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
  /** past tense, what changed: "tightened the intro to 8 s" */
  summary: string;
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
  /** what made it: an explicit save (PUT /doc), an agent run, a restore, or the periodic snapshot */
  kind?: "save" | "agent" | "restore" | "auto";
}

/** `GET /api/cuts/:id/versions` -> `Version[]` (newest first). */

/** `GET /api/cuts/:id/versions/:n` -> `VersionWithDoc`. */
export interface VersionWithDoc extends Version {
  doc: CutDoc;
}

/** `POST /api/cuts/:id/versions/:n/restore` (editor) -> `PutCutDocResponse` (the restore is itself a new version). */

/** `GET /api/people?q=<text>` -> `Person[]` (known users matching name/email, max 20). */
export interface PeopleQuery {
  q?: string;
}
