/**
 * Cut access: who may see / edit / manage a cut.
 *
 *   owner   cuts.owner_email, or a cut_members row with role 'owner'
 *   editor  a cut_members row 'editor', or general_access 'edit'
 *   viewer  a cut_members row 'viewer', or general_access 'view'
 *   none    general_access 'none' and no row (404: invisible), or the cut is archived
 *
 * An explicit member row wins over general_access (a 'viewer' row on an 'edit' cut is a viewer).
 * Agents act with the role of the person who asked.
 */
import { roleCanEdit, roleFromGeneralAccess, type GeneralAccess, type Role } from "../shared/protocol/cuts";
import { maybeOne, type Queryable } from "./db";
import { apiError } from "./http";

export interface CutRow {
  id: string;
  name: string;
  description: string;
  owner_email: string;
  general_access: GeneralAccess;
  duration_frames: number | null;
  fps: number | null;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

/** true when `role` is at least `min` */
export function atLeast(role: Role | null | undefined, min: Role): boolean {
  return !!role && RANK[role] >= RANK[min];
}

/** the role from the parts (pure; tests use it) */
export function resolveRole(cut: Pick<CutRow, "owner_email" | "general_access" | "archived_at">, email: string, memberRole: Role | null): Role | null {
  if (cut.archived_at) return null;
  const e = email.toLowerCase();
  if (cut.owner_email.toLowerCase() === e) return "owner";
  if (memberRole) return memberRole;
  return roleFromGeneralAccess(cut.general_access);
}

/** the cut and the caller's role on it; null when it does not exist or the caller has no access */
export async function cutAccess(cutId: string, email: string, q?: Queryable): Promise<{ cut: CutRow; role: Role } | null> {
  const row = await maybeOne<CutRow & { member_role: Role | null }>(
    `select c.*, m.role as member_role
       from cuts c
       left join cut_members m on m.cut_id = c.id and m.email = $2
      where c.id = $1`,
    [cutId, email.toLowerCase()],
    q,
  );
  if (!row) return null;
  const { member_role, ...cut } = row;
  const role = resolveRole(cut, email, member_role);
  return role ? { cut, role } : null;
}

/** the caller's role on a cut, or null */
export async function roleFor(cutId: string, email: string): Promise<Role | null> {
  return (await cutAccess(cutId, email))?.role ?? null;
}

/**
 * The cut when the caller has at least `min`; 404 when they cannot see it at all, 403 when they
 * can see it but their role is too low.
 */
export async function requireCutRole(cutId: string, email: string, min: Role): Promise<{ cut: CutRow; role: Role }> {
  const a = await cutAccess(cutId, email);
  if (!a) throw apiError(404, "No such cut.", { code: "not_found" });
  if (!atLeast(a.role, min)) {
    const need = min === "owner" ? "the owner" : min === "editor" ? "an editor" : "a viewer";
    throw apiError(403, `Only ${need} of this cut can do that.`, { code: "forbidden", role: a.role });
  }
  return a;
}

export { roleCanEdit };
