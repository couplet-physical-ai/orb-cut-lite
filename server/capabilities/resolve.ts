/**
 * Server-side refs (CONTRACT §5.2): the things that live in the database rather than in the doc.
 *
 *   cut     UUID · unique id prefix (≥ 8 hex) · editor URL (…/c/<uuid>…) · exact name, unique among
 *           the cuts the caller can open
 *   media   UUID · unique id prefix (≥ 8) · exact file name, with or without its extension (needs cut)
 *   render  UUID · unique id prefix (≥ 8) · "last"/"latest" (needs cut)
 *   run     UUID · unique id prefix (≥ 8) · "last"/"latest" (needs cut)
 *   key     id · prefix (ocl_3fa9…) · exact name (the caller's own keys)
 *   version n · "latest"
 *
 * A thing the caller cannot open is `not_found` (never `forbidden`), with `details.nearest` among
 * what they CAN see; several matches are `ambiguous_ref` with `details.candidates`. Role checks come
 * after (`gate`).
 */
import { didYouMean, nearest, type Suggestion } from "../../shared/capabilities/resolve";
import { CapabilityError } from "../../shared/capabilities/errors";
import type { MinRole } from "../../shared/capabilities/types";
import type { Role } from "../../shared/protocol/cuts";
import { atLeast, cutAccess, type CutRow } from "../access";
import { maybeOne, query } from "../db";
import { isUuid } from "../http";
import { getMediaRow, type MediaRow } from "../media/rows";
import { getRenderRow, type RenderRow } from "../render/rows";

export interface ResolvedCut {
  row: CutRow;
  id: string;
  name: string;
  role: Role;
}

const UUID_IN_TEXT = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const PREFIX = /^[0-9a-f][0-9a-f-]{7,35}$/i;
/** isUuid without the type guard (a failed guard would narrow a string to never) */
const looksUuid = (s: string): boolean => isUuid(s);

/** the cuts a person can open (not archived), newest first: id + name only */
async function openableCuts(email: string, limit = 2000): Promise<{ id: string; name: string }[]> {
  return query<{ id: string; name: string }>(
    `select c.id, c.name from cuts c
       left join cut_members m on m.cut_id = c.id and m.email = $1
      where c.archived_at is null and (c.owner_email = $1 or m.role is not null or c.general_access <> 'none')
      order by c.updated_at desc, c.id limit $2`,
    [email.toLowerCase(), limit],
  );
}

function ambiguous(kind: string, ref: string, list: { id: string; label: string }[]): CapabilityError {
  const shown = list.slice(0, 8);
  return new CapabilityError("ambiguous_ref", `${list.length} ${kind}s match “${ref}”: ${shown.map((c) => `“${c.label}” (${c.id})`).join(", ")}${list.length > shown.length ? ", …" : ""}. Use the id.`, {
    hint: "Pass one of the ids (details.candidates).",
    details: { kind, ref, candidates: list.slice(0, 20) },
  });
}

/** the named things closest to `ref` as suggestions (names -> their ids, closest first) */
function suggest(ref: string, items: readonly { id: string; name: string }[], n = 5): Suggestion[] {
  const near = nearest(ref, items.map((x) => x.name), n);
  const out: Suggestion[] = [];
  for (const name of near) for (const x of items) if (x.name === name && out.length < n && !out.some((o) => o.id === x.id)) out.push({ id: x.id, label: `“${x.name}”` });
  return out;
}

function missing(kind: string, ref: string, items: readonly { id: string; name: string }[], hint?: string, where = " that you can open"): CapabilityError {
  const candidates = suggest(ref, items);
  return new CapabilityError("not_found", `No ${kind} “${ref}”${where}.${didYouMean(candidates)}`, {
    ...(hint ? { hint } : {}),
    details: { kind, ref, nearest: candidates.map((c) => c.label.replace(/^“|”$/g, "")), ...(candidates.length ? { candidates } : {}) },
  });
}

/** a cut ref -> the cut and the caller's role (not_found / ambiguous_ref) */
export async function resolveCut(ref: string, email: string): Promise<ResolvedCut> {
  const raw = ref.trim();
  const fromText = UUID_IN_TEXT.exec(raw)?.[1];
  const asId = looksUuid(raw) ? raw : /\/c\/[0-9a-f-]{36}/i.test(raw) || /^https?:\/\//i.test(raw) ? fromText : undefined;
  if (asId) {
    const a = await cutAccess(asId.toLowerCase(), email);
    if (a) return { row: a.cut, id: a.cut.id, name: a.cut.name, role: a.role };
    throw new CapabilityError("not_found", `No cut ${asId} that you can open.`, { hint: "cut_list lists the cuts you can open.", details: { kind: "cut", ref: raw, nearest: [] } });
  }
  const cuts = await openableCuts(email);
  const lower = raw.toLowerCase();
  let hits = cuts.filter((c) => c.name.trim().toLowerCase() === lower);
  if (!hits.length && PREFIX.test(raw)) hits = cuts.filter((c) => c.id.startsWith(lower));
  if (hits.length > 1) throw ambiguous("cut", raw, hits.map((c) => ({ id: c.id, label: c.name })));
  if (!hits.length) throw missing("cut", raw, cuts, "cut_list lists the cuts you can open.");
  const a = await cutAccess(hits[0].id, email);
  if (!a) throw missing("cut", raw, []);
  return { row: a.cut, id: a.cut.id, name: a.cut.name, role: a.role };
}

/** the cut a media/render/run belongs to, as the caller sees it (not_found when invisible) */
export async function cutOf(cutId: string, email: string, kind: string, ref: string): Promise<ResolvedCut> {
  const a = await cutAccess(cutId, email);
  if (!a) throw new CapabilityError("not_found", `No ${kind} “${ref}” that you can open.`, { details: { kind, ref, nearest: [] } });
  return { row: a.cut, id: a.cut.id, name: a.cut.name, role: a.role };
}

const stripExt = (s: string) => s.replace(/\.[a-z0-9]{1,6}$/i, "");

/** a media ref -> its row and cut (by id anywhere the caller can see; by name/prefix inside `cut`) */
export async function resolveMedia(ref: string, email: string, cut: ResolvedCut | null): Promise<{ media: MediaRow; cut: ResolvedCut }> {
  const raw = ref.trim();
  if (looksUuid(raw)) {
    const m = await getMediaRow(raw.toLowerCase());
    if (!m || (cut && m.cut_id !== cut.id)) throw new CapabilityError("not_found", `No media ${raw}${cut ? ` in “${cut.name}”` : ""}.`, { hint: "media_list lists a cut's media.", details: { kind: "media", ref: raw, nearest: [] } });
    return { media: m, cut: cut ?? (await cutOf(m.cut_id, email, "media", raw)) };
  }
  if (!cut) {
    if (PREFIX.test(raw)) {
      const rows = await query<{ id: string; cut_id: string; name: string }>(`select id, cut_id, name from media where id::text like $1 limit 20`, [`${raw.toLowerCase()}%`]);
      const visible: typeof rows = [];
      for (const r of rows) if (await cutAccess(r.cut_id, email)) visible.push(r);
      if (visible.length > 1) throw ambiguous("media", raw, visible.map((r) => ({ id: r.id, label: r.name })));
      if (visible.length === 1) {
        const m = (await getMediaRow(visible[0].id))!;
        return { media: m, cut: await cutOf(m.cut_id, email, "media", raw) };
      }
    }
    throw new CapabilityError("invalid_input", `media “${raw}” is a name: say which cut it is in.`, { hint: 'Pass "cut" too, or use the media id (media_list lists them).', details: { errors: [{ path: "cut", message: "needed when media is a name" }] } });
  }
  const rows = await query<{ id: string; name: string; status: string }>(`select id, name, status from media where cut_id = $1 order by name, id`, [cut.id]);
  const lower = raw.toLowerCase();
  let hits = rows.filter((r) => r.name.toLowerCase() === lower);
  if (!hits.length) hits = rows.filter((r) => stripExt(r.name).toLowerCase() === stripExt(raw).toLowerCase());
  if (!hits.length && PREFIX.test(raw)) hits = rows.filter((r) => r.id.startsWith(lower));
  // a name never becomes ambiguous through upload placeholders (declared, bytes never sent): the uploaded one wins
  if (hits.length > 1) {
    const real = hits.filter((r) => r.status !== "uploading");
    if (real.length === 1) hits = real;
  }
  if (hits.length > 1) throw ambiguous("media", raw, hits.map((r) => ({ id: r.id, label: r.name })));
  if (!hits.length) throw missing("media", raw, rows, "media_list lists the cut's media.", ` in “${cut.name}”`);
  return { media: (await getMediaRow(hits[0].id))!, cut };
}

async function byPrefix<T extends { id: string; cut_id: string }>(table: "renders" | "agent_runs", raw: string, email: string, cut: ResolvedCut | null): Promise<string> {
  const lower = raw.toLowerCase();
  const latest = lower === "last" || lower === "latest";
  if (latest) {
    if (!cut) throw new CapabilityError("invalid_input", `"${raw}" needs the cut: pass "cut" too.`, { details: { errors: [{ path: "cut", message: "needed with last/latest" }] } });
    const row = await maybeOne<{ id: string }>(`select id from ${table} where cut_id = $1 order by created_at desc, id limit 1`, [cut.id]);
    if (!row) throw new CapabilityError("not_found", `“${cut.name}” has no ${table === "renders" ? "renders" : "agent runs"} yet.`, { details: { kind: table === "renders" ? "render" : "run", ref: raw, nearest: [] } });
    return row.id;
  }
  if (!PREFIX.test(raw)) throw new CapabilityError("not_found", `No ${table === "renders" ? "render" : "agent run"} “${raw}”.`, { hint: `Use its id (${table === "renders" ? "render_list" : "agent_run_list"} lists them).`, details: { kind: table === "renders" ? "render" : "run", ref: raw, nearest: [] } });
  const rows = await query<T>(`select id, cut_id from ${table} where id::text like $1 ${cut ? "and cut_id = $2" : ""} order by created_at desc limit 20`, cut ? [`${lower}%`, cut.id] : [`${lower}%`]);
  const visible: T[] = [];
  for (const r of rows) if (cut || (await cutAccess(r.cut_id, email))) visible.push(r);
  if (visible.length > 1) throw ambiguous(table === "renders" ? "render" : "run", raw, visible.map((r) => ({ id: r.id, label: r.id })));
  if (!visible.length) throw new CapabilityError("not_found", `No ${table === "renders" ? "render" : "agent run"} “${raw}” that you can open.`, { details: { kind: table === "renders" ? "render" : "run", ref: raw, nearest: [] } });
  return visible[0].id;
}

/** a render ref -> its row and cut */
export async function resolveRender(ref: string, email: string, cut: ResolvedCut | null = null): Promise<{ render: RenderRow; cut: ResolvedCut }> {
  const raw = ref.trim();
  const id = looksUuid(raw) ? raw.toLowerCase() : await byPrefix("renders", raw, email, cut);
  const r = await getRenderRow(id);
  if (!r || (cut && r.cut_id !== cut.id)) throw new CapabilityError("not_found", `No render ${raw} that you can open.`, { hint: "render_list lists a cut's renders.", details: { kind: "render", ref: raw, nearest: [] } });
  return { render: r, cut: cut ?? (await cutOf(r.cut_id, email, "render", raw)) };
}

/** a run ref -> its id and cut */
export async function resolveRun(ref: string, email: string, cut: ResolvedCut | null = null): Promise<{ runId: string; cut: ResolvedCut }> {
  const raw = ref.trim();
  const id = looksUuid(raw) ? raw.toLowerCase() : await byPrefix("agent_runs", raw, email, cut);
  const r = await maybeOne<{ id: string; cut_id: string }>(`select id, cut_id from agent_runs where id = $1`, [id]);
  if (!r || (cut && r.cut_id !== cut.id)) throw new CapabilityError("not_found", `No agent run ${raw} that you can open.`, { hint: "agent_run_list lists a cut's runs.", details: { kind: "run", ref: raw, nearest: [] } });
  return { runId: r.id, cut: cut ?? (await cutOf(r.cut_id, email, "run", raw)) };
}

/** the role check after resolving: forbidden with {role, need} */
export function gate(cut: ResolvedCut, need: MinRole): void {
  if (need === "signed_in" || need === "sso") return;
  if (atLeast(cut.role, need)) return;
  const who = need === "owner" ? "the owner" : need === "editor" ? "an editor" : "a viewer";
  throw new CapabilityError("forbidden", `You are a ${cut.role} of “${cut.name}”; only ${who} can do that.`, { details: { role: cut.role, need } });
}
