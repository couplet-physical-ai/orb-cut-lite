/**
 * Cuts, members, docs, versions, people (contract: shared/protocol/cuts.ts).
 *
 * Foundation implements what the web shell needs: list, create, get, GET doc. Everything else
 * is a 501 stub that the collab wave replaces (PATCH/DELETE cut, members, PUT doc, versions,
 * restore, people).
 */
import type { Hono } from "hono";
import { z } from "zod";
import { normalizeDoc, emptyDoc } from "../../shared/model/doc";
import type { CutDoc } from "../../shared/model/types";
import { validateDoc } from "../../shared/model/validate";
import { COLLAB_PATH, cutDocName } from "../../shared/protocol/collab";
import { nameFromEmail, type Person } from "../../shared/protocol/common";
import { roleCanEdit, type Cut, type CutDocResponse, type CutScope, type CutSummary, type Member, type Role } from "../../shared/protocol/cuts";
import type { Endpoint } from "../../shared/protocol";
import { requireCutRole, type CutRow } from "../access";
import { ensureUser, requireCaller, type AppEnv } from "../auth";
import { readCutDoc, seedCutState } from "../collab";
import { iso, one, query } from "../db";
import { apiError, readJson, uuidParam } from "../http";
import { registerStubs } from "./stubs";

/** endpoints of this module that are still 501 (collab wave: implement and remove) */
export const CUTS_STUBS: readonly Endpoint[] = [
  "PATCH /api/cuts/:id",
  "DELETE /api/cuts/:id",
  "GET /api/cuts/:id/members",
  "PUT /api/cuts/:id/members",
  "DELETE /api/cuts/:id/members/:email",
  "PUT /api/cuts/:id/doc",
  "GET /api/cuts/:id/versions",
  "GET /api/cuts/:id/versions/:n",
  "POST /api/cuts/:id/versions/:n/restore",
  "GET /api/people",
];

// ---------------------------------------------------------------- serialization

type CutListRow = CutRow & { member_role: Role | null; owner_name: string | null; owner_picture: string | null; role: Role };

export function person(email: string, name?: string | null, picture?: string | null): Person {
  return { email, name: name?.trim() || nameFromEmail(email), picture: picture ?? null };
}

export function toSummary(row: CutRow & { owner_name?: string | null; owner_picture?: string | null }, role: Role): CutSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    owner: person(row.owner_email, row.owner_name, row.owner_picture),
    role,
    general_access: row.general_access,
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
    archived_at: iso(row.archived_at),
    duration_frames: row.duration_frames,
    fps: row.fps,
    poster_url: null,
  };
}

export async function membersOf(cut: CutRow): Promise<Member[]> {
  const owner = await query<{ name: string | null; picture: string | null }>("select name, picture from users where email = $1", [cut.owner_email]);
  const rows = await query<{ email: string; role: Role; added_by: string | null; added_at: Date; name: string | null; picture: string | null }>(
    `select m.email, m.role, m.added_by, m.added_at, u.name, u.picture
       from cut_members m left join users u on u.email = m.email
      where m.cut_id = $1 and m.email <> $2
      order by coalesce(nullif(u.name, ''), m.email)`,
    [cut.id, cut.owner_email],
  );
  return [
    { ...person(cut.owner_email, owner[0]?.name, owner[0]?.picture), role: "owner", added_by: null, added_at: iso(cut.created_at) },
    ...rows.map((r) => ({ ...person(r.email, r.name, r.picture), role: r.role, added_by: r.added_by, added_at: iso(r.added_at) })),
  ];
}

export async function toCut(cut: CutRow, role: Role): Promise<Cut> {
  const members = await membersOf(cut);
  const owner = members[0];
  return {
    ...toSummary({ ...cut, owner_name: owner.name, owner_picture: owner.picture }, role),
    members,
    can_edit: roleCanEdit(role),
    collab: { path: COLLAB_PATH, document: cutDocName(cut.id) },
  };
}

// ---------------------------------------------------------------- handlers

const createSchema = z.object({
  name: z.string().trim().min(1, "name is required").max(200),
  description: z.string().max(5000).optional(),
  doc: z.record(z.string(), z.unknown()).optional(),
});

export function registerCutRoutes(app: Hono<AppEnv>): void {
  // GET /api/cuts?scope=mine|shared|all
  app.get("/api/cuts", async (c) => {
    const caller = requireCaller(c);
    const scope = (c.req.query("scope") ?? "all") as CutScope;
    if (!["mine", "shared", "all"].includes(scope)) throw apiError(400, "scope must be mine, shared or all.");
    const rows = await query<CutListRow>(
      `select c.*, m.role as member_role, u.name as owner_name, u.picture as owner_picture,
              case when c.owner_email = $1 then 'owner'
                   when m.role is not null then m.role
                   when c.general_access = 'edit' then 'editor'
                   else 'viewer' end as role
         from cuts c
         left join cut_members m on m.cut_id = c.id and m.email = $1
         left join users u on u.email = c.owner_email
        where c.archived_at is null
          and case $2
                when 'mine' then c.owner_email = $1
                when 'shared' then c.owner_email <> $1 and m.email is not null
                else c.owner_email = $1 or m.email is not null or c.general_access <> 'none'
              end
        order by c.updated_at desc
        limit 500`,
      [caller.email, scope],
    );
    return c.json(rows.map((r) => toSummary(r, r.role)));
  });

  // POST /api/cuts {name, description?, doc?}
  app.post("/api/cuts", async (c) => {
    const caller = requireCaller(c);
    const body = await readJson(c, createSchema);
    let doc: CutDoc = emptyDoc();
    if (body.doc) {
      doc = normalizeDoc(body.doc);
      const v = validateDoc(doc);
      if (!v.ok) throw apiError(422, "The doc is not a valid orb-cut/1 document.", { code: "invalid_doc", errors: v.errors.slice(0, 50) });
    }
    await ensureUser(caller);
    const row = await one<CutRow>(`insert into cuts (name, description, owner_email) values ($1, $2, $3) returning *`, [body.name, body.description ?? "", caller.email]);
    await seedCutState(row.id, doc, { name: row.name, description: row.description });
    return c.json(await toCut(row, "owner"), 201);
  });

  // GET /api/cuts/:id
  app.get("/api/cuts/:id", async (c) => {
    const caller = requireCaller(c);
    const { cut, role } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");
    return c.json(await toCut(cut, role));
  });

  // GET /api/cuts/:id/doc
  app.get("/api/cuts/:id/doc", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");
    const body: CutDocResponse = { doc: await readCutDoc(cut.id), version: 0, updated_at: iso(cut.updated_at) };
    return c.json(body);
  });

  registerStubs(app, CUTS_STUBS);
}
