/**
 * Cuts, members, docs, versions, people (contract: shared/protocol/cuts.ts).
 *
 *   GET    /api/cuts?scope=mine|shared|all     the home list (role, member count + first 4 people, live count, duration)
 *   POST   /api/cuts                           create (+ version 1)
 *   GET    /api/cuts/:id                       viewer+
 *   PATCH  /api/cuts/:id                       name/description: editor+ (live rename); general_access: owner
 *   DELETE /api/cuts/:id                       owner: archive + close every live connection
 *   GET    /api/cuts/:id/members               viewer+
 *   PUT    /api/cuts/:id/members               owner: any change incl. ownership transfer; editor: add new people
 *   DELETE /api/cuts/:id/members/:email        owner: anyone but themselves; anyone: themselves (not when
 *                                              leaving would give them more through general access)
 *   GET    /api/cuts/:id/doc                   viewer+: the live doc + the version it exactly is
 *   PUT    /api/cuts/:id/doc                   editor+: replace the timeline (422 invalid, 409 stale base_version)
 *   GET    /api/cuts/:id/versions[/:n]         viewer+
 *   POST   /api/cuts/:id/versions/:n/restore   editor+: one live change everyone sees + a `restore` version
 *   GET    /api/people?q=                      signed-in users + the Bingo directory (BINGO_API_KEY); empty q: collaborators
 *
 * Every access change is applied live to open /collab connections (`refreshCutAccess`).
 */
import type { Context, Hono } from "hono";
import type { ZodType } from "zod";
import { z } from "zod";
import { emptyDoc, normalizeDoc, sequenceDuration } from "../../shared/model/doc";
import type { CutDoc } from "../../shared/model/types";
import { validateDoc } from "../../shared/model/validate";
import { COLLAB_CLOSE, COLLAB_LIMITS, COLLAB_PATH, cutDocName } from "../../shared/protocol/collab";
import { nameFromEmail, type Person } from "../../shared/protocol/common";
import {
  roleCanEdit,
  roleFromGeneralAccess,
  type Cut,
  type CutDocConflict,
  type CutDocResponse,
  type CutScope,
  type CutSummary,
  type Member,
  type PersonHit,
  type PutCutDocResponse,
  type Role,
  type Version,
  type VersionWithDoc,
} from "../../shared/protocol/cuts";
import type { Endpoint } from "../../shared/protocol";
import { canonicalCutDoc } from "../../shared/ydoc";
import { atLeast, cutAccess, requireCutRole, type CutRow } from "../access";
import { agentKeyOf, emailAllowed, ensureUser, requireCaller, type AppEnv, type Caller } from "../auth";
import { closeCutConnections, flushSnapshot, livePeopleCount, readCutDoc, refreshCutAccess, seedCutState, setCutInfo, snapshotCut, writeCutDocVersion, type ServerOrigin } from "../collab";
import { iso, maybeOne, one, query, tx } from "../db";
import { apiError, readJson, requireJsonBody, uuidParam } from "../http";
import { bingoBase, bingoHeaders, bingoKey, enrichPeople, photoUrl, primeProfile, resetProfileCache } from "../people";
import { registerStubs } from "./stubs";

/** endpoints of this module that are still 501 (none: every cuts-area endpoint is real) */
export const CUTS_STUBS: readonly Endpoint[] = [];

// ---------------------------------------------------------------- serialization

type CutListRow = CutRow & {
  member_role: Role | null;
  owner_name: string | null;
  owner_picture: string | null;
  role: Role;
  member_count: number;
  members_json: { email: string; name: string | null; picture: string | null }[] | null;
};

/** how many people a home-list card shows (`CutSummary.members`) */
export const CARD_MEMBERS = 4;

export function person(email: string, name?: string | null, picture?: string | null): Person {
  return { email, name: name?.trim() || nameFromEmail(email), picture: picture ?? null };
}

export function toSummary(row: CutRow & { owner_name?: string | null; owner_picture?: string | null; member_count?: number | null }, role: Role): CutSummary {
  const out: CutSummary = {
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
  if (typeof row.member_count === "number") out.member_count = row.member_count;
  return out;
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
  // Bingo's name / photo for people with an email-derived name or no photo (server/people.ts)
  return enrichPeople<Member>([
    { ...person(cut.owner_email, owner[0]?.name, owner[0]?.picture), role: "owner", added_by: null, added_at: iso(cut.created_at) },
    ...rows.map((r) => ({ ...person(r.email, r.name, r.picture), role: r.role, added_by: r.added_by, added_at: iso(r.added_at) })),
  ]);
}

export async function toCut(cut: CutRow, role: Role): Promise<Cut> {
  const members = await membersOf(cut);
  const owner = members[0];
  return {
    ...toSummary({ ...cut, owner_name: owner.name, owner_picture: owner.picture, member_count: members.length }, role),
    members,
    can_edit: roleCanEdit(role),
    collab: { path: COLLAB_PATH, document: cutDocName(cut.id) },
  };
}

/**
 * Create a cut owned by `caller` (POST /api/cuts and MCP `cut_create`): `doc` seeds it (validated,
 * 422 when broken; default `emptyDoc()`); `imported` marks the first version as an import.
 */
export async function createCut(caller: Caller, p: { name: string; description?: string; doc: unknown; imported: boolean; general_access?: "edit" | "view" | "none" }): Promise<CutRow> {
  let doc: CutDoc = emptyDoc();
  if (p.doc) {
    doc = normalizeDoc(p.doc as CutDoc);
    const v = validateDoc(doc);
    if (!v.ok) throw invalidDoc(v.errors);
  }
  await ensureUser(caller);
  let duration: number | null = null;
  try {
    duration = sequenceDuration(doc);
  } catch {
    /* leave the cache empty */
  }
  // general access defaults to "edit" (collaborative by design; the column's default)
  const row = await one<CutRow>(`insert into cuts (name, description, owner_email, duration_frames, fps, general_access) values ($1, $2, $3, $4, $5, coalesce($6, 'edit')) returning *`, [
    p.name,
    p.description ?? "",
    caller.email,
    duration,
    typeof doc.fps === "number" ? doc.fps : null,
    p.general_access ?? null,
  ]);
  await seedCutState(row.id, doc, { name: row.name, description: row.description });
  await snapshotCut(row.id, { kind: p.imported ? "import" : "auto", summary: p.imported ? "imported the cut" : "created the cut", by: { email: caller.email, name: caller.name } }).catch(warn("first version"));
  return row;
}

/** a person's writes through the API, attributed to them */
function originOf(caller: Caller): ServerOrigin {
  const agentKey = agentKeyOf(caller);
  return { by: caller.email, name: caller.name, kind: "human", ...(agentKey ? { agent_key: agentKey } : {}) };
}

const warn = (what: string) => (err: unknown) => {
  console.warn(`[cuts] ${what}:`, (err as Error).message);
  return null;
};

/** the words for general access in the activity feed */
export const ACCESS_PHRASE = { edit: "everyone at Exowatt can edit", view: "everyone at Exowatt can view", none: "only the people listed can open it" } as const;

/**
 * A sharing change in the cut's activity feed (who can open it is part of its history, not of its
 * timeline): a `share_events` row that cut_activity merges in by time. Not a Y.Doc log entry: those
 * summarize the next version ("moved C"), which sharing must not. Best effort: the change itself
 * already happened.
 */
export async function logShare(cutId: string, caller: Caller, summary: string): Promise<void> {
  await query(`insert into share_events (cut_id, by_email, by_name, summary) values ($1, $2, $3, $4)`, [cutId, caller.email.toLowerCase(), caller.name, summary]).catch(warn("activity entry for a sharing change"));
}

/** a JSON body of at most `limit` bytes (413 above), validated with `schema` (400) */
async function readBoundedJson<T>(c: Context, schema: ZodType<T>, limit: number): Promise<T> {
  requireJsonBody(c); // 415 unless content-type: application/json
  const declared = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) throw apiError(413, `The request body is limited to ${Math.round(limit / (1024 * 1024))} MB.`, { code: "too_large" });
  const text = await c.req.text();
  if (Buffer.byteLength(text) > limit) throw apiError(413, `The request body is limited to ${Math.round(limit / (1024 * 1024))} MB.`, { code: "too_large" });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw apiError(400, "The request body must be JSON.", { code: "bad_json" });
  }
  const r = schema.safeParse(body);
  if (!r.success) {
    const issue = r.error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw apiError(400, `${where}${issue?.message ?? "invalid request"}`, { code: "bad_request" });
  }
  return r.data;
}

export function invalidDoc(errors: { path: string; message: string }[]) {
  return apiError(422, "The doc is not a valid orb-cut/1 document.", { code: "invalid_doc", errors: errors.slice(0, 50) });
}

/** `:n` of a version route: a positive integer, else 404 */
function versionParam(c: Context): number {
  const raw = c.req.param("n") ?? "";
  const n = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1) throw apiError(404, "No such version.", { code: "not_found" });
  return n;
}

/** `:email` of a member route, decoded and lowercased */
function emailParam(c: Context): string {
  let v = c.req.param("email") ?? "";
  try {
    if (v.includes("%")) v = decodeURIComponent(v);
  } catch {
    /* keep it raw */
  }
  return v.trim().toLowerCase();
}

// ---------------------------------------------------------------- schemas

const createSchema = z.object({
  name: z.string().trim().min(1, "name is required").max(200),
  description: z.string().max(5000).optional(),
  doc: z.record(z.string(), z.unknown()).optional(),
});

const patchSchema = z.object({
  name: z.string().trim().min(1, "name can't be empty").max(200).optional(),
  description: z.string().max(5000).optional(),
  general_access: z.enum(["edit", "view", "none"]).optional(),
});

const memberSchema = z.object({
  email: z.string().trim().min(3).max(320),
  role: z.enum(["owner", "editor", "viewer"]),
});
const putMembersSchema = z.union([z.object({ members: z.array(memberSchema).min(1, "members is empty").max(100) }), memberSchema]);

const putDocSchema = z.object({
  doc: z.record(z.string(), z.unknown()),
  summary: z.string().max(2000).optional(),
  base_version: z.number().int().min(0).optional(),
});

// ---------------------------------------------------------------- people (users + Bingo)

/** knobs of the Bingo lookup (tests shorten them) */
export const peopleTuning = { timeoutMs: 3000, cacheMs: 60_000, backoffMs: 30_000, cacheMax: 512, limit: 20 };

const bingoCache = new Map<string, { at: number; hits: PersonHit[] }>();
let bingoDownUntil = 0;

/** forget cached Bingo answers (searches and profiles) and the error back-offs (tests) */
export function resetPeopleCache(): void {
  bingoCache.clear();
  bingoDownUntil = 0;
  resetProfileCache();
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * Active Exowatt people whose name or email contains `q`, from Bingo (Exowatt's people
 * directory: GET {BINGO_URL}/api/v1/people?status=ACTIVE&limit=20&q=, Bearer BINGO_API_KEY; the
 * orb-studio-cloud people router is the reference). [] without a key; throws when Bingo fails.
 * Cached 60 s per query; after a failure Bingo is skipped for 30 s. Pictures outside the photo
 * hosts are dropped (server/people.ts `photoUrl`, the CSP's img-src); every hit primes the
 * profile cache.
 */
async function searchBingo(q: string): Promise<PersonHit[]> {
  const key = bingoKey();
  if (!key) return [];
  if (Date.now() < bingoDownUntil) throw new Error("Bingo failed recently; skipping it for a moment");
  const base = bingoBase();
  const ck = `${base}\n${q.toLowerCase()}`;
  const hit = bingoCache.get(ck);
  if (hit && Date.now() - hit.at < peopleTuning.cacheMs) return hit.hits;
  const url = new URL(`${base}/api/v1/people`);
  url.searchParams.set("status", "ACTIVE");
  url.searchParams.set("limit", String(peopleTuning.limit));
  if (q) url.searchParams.set("q", q);
  let hits: PersonHit[];
  try {
    const r = await fetch(url, { headers: bingoHeaders(key), redirect: "error", signal: AbortSignal.timeout(peopleTuning.timeoutMs) });
    if (!r.ok) throw new Error(`people search answered HTTP ${r.status}`);
    const body = (await r.json()) as { people?: unknown };
    const people = Array.isArray(body?.people) ? (body.people as Record<string, unknown>[]) : [];
    hits = people
      .filter((p) => p && typeof p === "object" && (p.status ?? "ACTIVE") === "ACTIVE" && typeof p.email === "string" && emailAllowed(p.email))
      .map((p) => {
        const email = String(p.email).trim().toLowerCase();
        const dept = p.department;
        return {
          email,
          name: str(p.name) ?? nameFromEmail(email),
          picture: photoUrl(p.picture),
          title: str(p.title),
          department: dept && typeof dept === "object" ? str((dept as { name?: unknown }).name) : str(dept),
          source: "bingo" as const,
        };
      });
  } catch (err) {
    bingoDownUntil = Date.now() + peopleTuning.backoffMs;
    throw err;
  }
  for (const h of hits) primeProfile(h.email, { name: str(h.name), picture: h.picture });
  bingoCache.set(ck, { at: Date.now(), hits });
  while (bingoCache.size > peopleTuning.cacheMax) bingoCache.delete(bingoCache.keys().next().value!);
  return hits;
}

async function searchUsers(q: string): Promise<PersonHit[]> {
  const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const rows = await query<{ email: string; name: string; picture: string | null }>(
    `select email, name, picture from users where email ilike $1 or name ilike $1 order by last_seen_at desc nulls last, email limit $2`,
    [like, peopleTuning.limit],
  );
  return rows.map((r) => ({ ...person(r.email, r.name, r.picture), source: "users" as const }));
}

/**
 * Suggestions for an empty query: the caller's collaborators first (people who own or are members
 * of the cuts the caller owns or is a member of, by how many cuts they share, then how recently
 * seen), then other recent users. Never the caller. Bingo is not asked (it has no ranking for "").
 */
async function suggestUsers(caller: string): Promise<PersonHit[]> {
  const rows = await query<{ email: string; name: string | null; picture: string | null }>(
    `with mine as (
       select id from cuts where owner_email = $1 and archived_at is null
       union
       select m.cut_id from cut_members m join cuts c on c.id = m.cut_id where m.email = $1 and c.archived_at is null
     ),
     peers as (
       select p.email, count(distinct p.cut_id) as shared
         from (select c.owner_email as email, c.id as cut_id from cuts c join mine on mine.id = c.id
               union all
               select m.email, m.cut_id from cut_members m join mine on mine.id = m.cut_id) p
        where p.email <> $1
        group by p.email
     )
     select u.email, u.name, u.picture
       from users u left join peers on peers.email = u.email
      where u.email <> $1
      order by coalesce(peers.shared, 0) desc, u.last_seen_at desc nulls last, u.email
      limit $2`,
    [caller, peopleTuning.limit],
  );
  return rows.map((r) => ({ ...person(r.email, r.name, r.picture), source: "users" as const }));
}

// ---------------------------------------------------------------- handlers

export function registerCutRoutes(app: Hono<AppEnv>): void {
  // GET /api/cuts?scope=mine|shared|all
  app.get("/api/cuts", async (c) => {
    const caller = requireCaller(c);
    const scope = (c.req.query("scope") ?? "all") as CutScope;
    if (!["mine", "shared", "all"].includes(scope)) throw apiError(400, "scope must be mine, shared or all.");
    // mine: I own it (cuts.owner_email or an owner row); shared: someone else's, shared with me
    // explicitly (a member row); all: everything I can open (adds general_access edit/view)
    const rows = await query<CutListRow>(
      `select c.*, m.role as member_role, u.name as owner_name, u.picture as owner_picture,
              case when c.owner_email = $1 then 'owner'
                   when m.role is not null then m.role
                   when c.general_access = 'edit' then 'editor'
                   else 'viewer' end as role,
              1 + (select count(*) from cut_members x where x.cut_id = c.id and x.email <> c.owner_email)::int as member_count,
              mem.members_json
         from cuts c
         left join cut_members m on m.cut_id = c.id and m.email = $1
         left join users u on u.email = c.owner_email
         -- the card's avatars: owner first, then members by name, at most CARD_MEMBERS
         left join lateral (
           select json_agg(json_build_object('email', p.email, 'name', p.name, 'picture', p.picture) order by p.ord, p.sk) as members_json
             from (select x.email, coalesce(xu.name, '') as name, xu.picture, x.ord, lower(coalesce(nullif(xu.name, ''), x.email)) as sk
                     from (select c.owner_email as email, 0 as ord
                           union all
                           select y.email, 1 from cut_members y where y.cut_id = c.id and y.email <> c.owner_email) x
                     left join users xu on xu.email = x.email
                    order by x.ord, lower(coalesce(nullif(xu.name, ''), x.email))
                    limit $3) p
         ) mem on true
        where c.archived_at is null
          and case $2
                when 'mine' then c.owner_email = $1 or m.role = 'owner'
                when 'shared' then c.owner_email <> $1 and m.role is not null and m.role <> 'owner'
                else c.owner_email = $1 or m.role is not null or c.general_access <> 'none'
              end
        order by c.updated_at desc, c.id
        limit 500`,
      [caller.email, scope, CARD_MEMBERS],
    );
    const cards = rows.map((r): CutSummary => ({
      ...toSummary(r, r.role),
      members: (r.members_json ?? []).map((p) => person(p.email, p.name, p.picture)),
      live: livePeopleCount(r.id),
    }));
    // Bingo's names / photos for owners and card avatars (one lookup per distinct person)
    const everyone = await enrichPeople(cards.flatMap((c) => [c.owner, ...(c.members ?? [])]));
    const byEmail = new Map(everyone.map((p) => [p.email.toLowerCase(), p]));
    const pick = (p: Person): Person => byEmail.get(p.email.toLowerCase()) ?? p;
    return c.json(cards.map((card) => ({ ...card, owner: pick(card.owner), members: card.members?.map(pick) })));
  });

  // POST /api/cuts {name, description?, doc?}
  app.post("/api/cuts", async (c) => {
    const caller = requireCaller(c);
    const body = await readBoundedJson(c, createSchema, COLLAB_LIMITS.maxUpdateBytes);
    const row = await createCut(caller, { name: body.name, description: body.description, doc: body.doc ?? null, imported: !!body.doc });
    return c.json(await toCut(row, "owner"), 201);
  });

  // GET /api/cuts/:id
  app.get("/api/cuts/:id", async (c) => {
    const caller = requireCaller(c);
    const { cut, role } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");
    return c.json(await toCut(cut, role));
  });

  // PATCH /api/cuts/:id {name?, description?, general_access?}
  app.patch("/api/cuts/:id", async (c) => {
    const caller = requireCaller(c);
    const id = uuidParam(c, "id", "cut");
    await requireCutRole(id, caller.email, "viewer"); // 404 before 400 for cuts the caller can't see
    const body = await readJson(c, patchSchema);
    const renames = body.name !== undefined || body.description !== undefined;
    const need: Role = body.general_access !== undefined ? "owner" : renames ? "editor" : "viewer";
    const { cut, role } = await requireCutRole(id, caller.email, need);
    const name = body.name ?? cut.name;
    const description = body.description ?? cut.description;
    const access = body.general_access ?? cut.general_access;
    const changedInfo = name !== cut.name || description !== cut.description;
    const changedAccess = access !== cut.general_access;
    if (!changedInfo && !changedAccess) return c.json(await toCut(cut, role));
    const row = await one<CutRow>(`update cuts set name = $2, description = $3, general_access = $4, updated_at = now() where id = $1 returning *`, [id, name, description, access]);
    if (changedInfo) await setCutInfo(id, { name, description });
    if (changedAccess) {
      await refreshCutAccess(id);
      await logShare(id, caller, `set general access to ${access}: ${ACCESS_PHRASE[access]}`);
    }
    return c.json(await toCut(row, role));
  });

  // DELETE /api/cuts/:id (owner): archive, close every live connection
  app.delete("/api/cuts/:id", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "owner");
    await flushSnapshot(cut.id).catch(warn("last version before archiving"));
    await query(`update cuts set archived_at = now() where id = $1 and archived_at is null`, [cut.id]);
    closeCutConnections(cut.id, COLLAB_CLOSE.archived);
    return c.body(null, 204);
  });

  // GET /api/cuts/:id/members
  app.get("/api/cuts/:id/members", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");
    return c.json(await membersOf(cut));
  });

  // PUT /api/cuts/:id/members {email, role} | {members: [{email, role}]}
  app.put("/api/cuts/:id/members", async (c) => {
    const caller = requireCaller(c);
    const id = uuidParam(c, "id", "cut");
    await requireCutRole(id, caller.email, "editor");
    const body = await readJson(c, putMembersSchema);
    const changes = ("members" in body ? body.members : [body]).map((m) => ({ email: m.email.trim().toLowerCase(), role: m.role as Role }));
    for (const m of changes) if (!emailAllowed(m.email)) throw apiError(400, `${m.email} is not an Exowatt address.`, { code: "bad_email" });
    const touched = new Set<string>();
    const said: string[] = [];
    const updated = await tx(async (q) => {
      const cut = await maybeOne<CutRow>(`select * from cuts where id = $1 and archived_at is null for update`, [id], q);
      if (!cut) throw apiError(404, "No such cut.", { code: "not_found" });
      const me = await cutAccess(id, caller.email, q);
      if (!me || !atLeast(me.role, "editor")) throw apiError(403, "Only an editor of this cut can do that.", { code: "forbidden", role: me?.role ?? null });
      const owner = atLeast(me.role, "owner");
      for (const m of changes) {
        const row = await maybeOne<{ role: Role }>(`select role from cut_members where cut_id = $1 and email = $2`, [id, m.email], q);
        if (!owner) {
          if (m.role === "owner") throw apiError(403, "Only the owner can hand over a cut.", { code: "forbidden", role: me.role });
          if (m.email === cut.owner_email || row) throw apiError(403, "Only the owner can change someone's role.", { code: "forbidden", role: me.role });
        }
        if (m.email === cut.owner_email) {
          if (m.role === "owner") continue;
          throw apiError(400, "The owner's role can't be lowered: hand the cut to someone else first.", { code: "owner_required" });
        }
        if (m.role === "owner") {
          // hand over: the target becomes the owner, the old owner an editor (always exactly one owner)
          const previous = cut.owner_email;
          await query(`update cuts set owner_email = $2, updated_at = now() where id = $1`, [id, m.email], q);
          await query(`delete from cut_members where cut_id = $1 and email = $2`, [id, m.email], q);
          await query(
            `insert into cut_members (cut_id, email, role, added_by) values ($1, $2, 'editor', $3)
             on conflict (cut_id, email) do update set role = 'editor'`,
            [id, previous, caller.email],
            q,
          );
          cut.owner_email = m.email;
          touched.add(previous);
          touched.add(m.email);
          said.push(`handed the cut to ${m.email} (${previous} is an editor now)`);
          continue;
        }
        if (row?.role !== m.role) said.push(row ? `made ${m.email} ${m.role === "editor" ? "an editor" : "a viewer"} (was ${row.role === "editor" ? "an editor" : "a viewer"})` : `shared the cut with ${m.email} as ${m.role === "editor" ? "an editor" : "a viewer"}`);
        await query(
          `insert into cut_members (cut_id, email, role, added_by) values ($1, $2, $3, $4)
           on conflict (cut_id, email) do update set role = excluded.role`,
          [id, m.email, m.role, caller.email],
          q,
        );
        touched.add(m.email);
      }
      return one<CutRow>(`select * from cuts where id = $1`, [id], q);
    });
    if (touched.size) await refreshCutAccess(id, [...touched]);
    if (said.length) await logShare(id, caller, said.join("; "));
    return c.json(await membersOf(updated));
  });

  // DELETE /api/cuts/:id/members/:email (owner: anyone else; anyone: themselves)
  app.delete("/api/cuts/:id/members/:email", async (c) => {
    const caller = requireCaller(c);
    const id = uuidParam(c, "id", "cut");
    const target = emailParam(c);
    const { role } = await requireCutRole(id, caller.email, "viewer");
    const self = target === caller.email.toLowerCase();
    if (!self && !atLeast(role, "owner")) throw apiError(403, "Only the owner can remove other people.", { code: "forbidden", role });
    await tx(async (q) => {
      const cut = await maybeOne<CutRow>(`select * from cuts where id = $1 for update`, [id], q);
      if (!cut) throw apiError(404, "No such cut.", { code: "not_found" });
      if (target === cut.owner_email.toLowerCase()) throw apiError(400, "The owner can't be removed: hand the cut to someone else first.", { code: "owner_required" });
      if (self) {
        // a viewer row on an "anyone can edit" cut must not turn into edit access by leaving
        const row = await maybeOne<{ role: Role }>(`select role from cut_members where cut_id = $1 and email = $2`, [id, target], q);
        const after = roleFromGeneralAccess(cut.general_access);
        if (row && after && atLeast(after, row.role) && after !== row.role)
          throw apiError(403, "Leaving would give you more access through the cut's general access; ask the owner to remove you.", { code: "forbidden", role: row.role });
      }
      const gone = await query(`delete from cut_members where cut_id = $1 and email = $2 returning email`, [id, target], q);
      if (!gone.length) throw apiError(404, `${target} is not a member of this cut.`, { code: "not_member" });
    });
    await refreshCutAccess(id, [target]);
    await logShare(id, caller, self ? "left the cut" : `removed ${target} from the cut`);
    return c.body(null, 204);
  });

  // GET /api/cuts/:id/doc: the live doc, and the version it exactly is (snapshotted first if needed)
  app.get("/api/cuts/:id/doc", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");
    const snap = await snapshotCut(cut.id).catch(warn("version for GET /doc"));
    const body: CutDocResponse = { doc: snap?.doc ?? (await readCutDoc(cut.id)), version: snap?.n ?? 0, updated_at: iso(cut.updated_at) };
    return c.json(body);
  });

  // PUT /api/cuts/:id/doc {doc, summary, base_version?}
  app.put("/api/cuts/:id/doc", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "editor");
    const body = await readBoundedJson(c, putDocSchema, COLLAB_LIMITS.maxUpdateBytes);
    const doc = normalizeDoc(body.doc);
    const v = validateDoc(doc);
    if (!v.ok) throw invalidDoc(v.errors);
    const summary = body.summary?.trim() || "edited the cut";
    // one step under the cut's version lock: version what others did before this write (and
    // check base_version against it), write, then the manual version (an automatic snapshot
    // coming due meanwhile can't take this change)
    const out = await writeCutDocVersion(cut.id, doc, originOf(caller), { kind: "manual", summary, by: { email: caller.email, name: caller.name }, ifVersion: body.base_version });
    if (!out.ok) {
      const conflict: CutDocConflict = {
        detail: `The cut changed since version ${body.base_version}: it is version ${out.current.n} now. Rebase your change onto it and retry.`,
        code: "conflict",
        version: out.current.n,
        doc: out.current.doc ?? (await readCutDoc(cut.id)),
      };
      return c.json(conflict, 409);
    }
    const res: PutCutDocResponse = { doc: out.version.doc ?? out.written.doc, version: out.version.n, repaired: out.written.repaired };
    return c.json(res);
  });

  // GET /api/cuts/:id/versions (newest first, without docs)
  app.get("/api/cuts/:id/versions", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");
    const limit = Math.min(500, Math.max(1, Number.parseInt(c.req.query("limit") ?? "500", 10) || 500));
    const rows = await query<{ n: number; by_email: string | null; by_name: string | null; picture: string | null; summary: string; kind: Version["kind"]; created_at: Date }>(
      `select v.n, v.by_email, v.by_name, u.picture, v.summary, v.kind, v.created_at
         from cut_versions v left join users u on u.email = v.by_email
        where v.cut_id = $1 order by v.n desc limit $2`,
      [cut.id, limit],
    );
    const out: Version[] = rows.map((r) => ({ n: r.n, by: r.by_email ? person(r.by_email, r.by_name, r.picture) : null, summary: r.summary, created_at: iso(r.created_at)!, kind: r.kind }));
    return c.json(out);
  });

  // GET /api/cuts/:id/versions/:n (with the doc)
  app.get("/api/cuts/:id/versions/:n", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "viewer");
    const n = versionParam(c);
    const r = await maybeOne<{ n: number; doc: CutDoc; by_email: string | null; by_name: string | null; picture: string | null; summary: string; kind: Version["kind"]; created_at: Date }>(
      `select v.n, v.doc, v.by_email, v.by_name, u.picture, v.summary, v.kind, v.created_at
         from cut_versions v left join users u on u.email = v.by_email
        where v.cut_id = $1 and v.n = $2`,
      [cut.id, n],
    );
    if (!r) throw apiError(404, `No version ${n}.`, { code: "not_found" });
    const out: VersionWithDoc = { n: r.n, by: r.by_email ? person(r.by_email, r.by_name, r.picture) : null, summary: r.summary, created_at: iso(r.created_at)!, kind: r.kind, doc: canonicalCutDoc(r.doc) };
    return c.json(out);
  });

  // POST /api/cuts/:id/versions/:n/restore (editor): one change everyone sees, then a `restore` version
  app.post("/api/cuts/:id/versions/:n/restore", async (c) => {
    const caller = requireCaller(c);
    const { cut } = await requireCutRole(uuidParam(c, "id", "cut"), caller.email, "editor");
    const n = versionParam(c);
    const r = await maybeOne<{ doc: CutDoc }>(`select doc from cut_versions where cut_id = $1 and n = $2`, [cut.id, n]);
    if (!r) throw apiError(404, `No version ${n}.`, { code: "not_found" });
    const summary = `restored version ${n}`;
    // like PUT /doc: what others did first (auto), then the restore and its version, as one step
    const out = await writeCutDocVersion(cut.id, canonicalCutDoc(r.doc), originOf(caller), { kind: "restore", summary, by: { email: caller.email, name: caller.name } });
    if (!out.ok) throw new Error("restore: unexpected version conflict");
    const res: PutCutDocResponse = { doc: out.version.doc ?? out.written.doc, version: out.version.n, repaired: out.written.repaired };
    return c.json(res);
  });

  // GET /api/people?q=
  app.get("/api/people", async (c) => {
    const caller = requireCaller(c);
    const q = (c.req.query("q") ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
    // empty / whitespace q: suggestions (collaborators, then recent users); Bingo only for a real query
    // people who signed in show Bingo's name / photo when theirs is email-derived / missing (cached
    // profiles only: a search never waits on per-person lookups)
    if (!q) return c.json(await enrichPeople((await suggestUsers(caller.email)).slice(0, peopleTuning.limit), 0));
    const [users, bingo] = await Promise.all([searchUsers(q), searchBingo(q).catch(warn("Bingo people search"))]);
    // one hit per email: users first (they signed in here), with Bingo's name, photo, title and
    // department when Bingo found the same person (the directory is the source of truth)
    const fromBingo = new Map((bingo ?? []).map((b) => [b.email.toLowerCase(), b]));
    const seen = new Set<string>();
    const out: PersonHit[] = [];
    for (const p of [...(await enrichPeople(users, 0)), ...(bingo ?? [])]) {
      const k = p.email.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      const b = p.source === "users" ? fromBingo.get(k) : undefined;
      out.push(b ? { ...p, name: b.name, picture: b.picture ?? p.picture, title: b.title, department: b.department } : p);
      if (out.length >= peopleTuning.limit) break;
    }
    return c.json(out);
  });

  registerStubs(app, CUTS_STUBS);
}
