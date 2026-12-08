/**
 * Human output of capability results: lists as aligned tables (ids in full, so they can be copied
 * into the next command), everything else as the server's own text (its `message` line and the
 * longer view). `--json` never comes here: it prints the structured output as is.
 */
import type { Ctx } from "./context";
import type { ToolResult } from "./mcp";
import { cliText, type HintScope } from "./hints";
import { resultText } from "./mcp";
import { ago, bytes, clock, table, truncate, type Out } from "./output";

type Obj = Record<string, unknown>;
const s = (v: unknown, dflt = "-"): string => (v === null || v === undefined || v === "" ? dflt : String(v));
const person = (p: unknown): string => {
  const o = (p ?? {}) as Obj;
  return s(o.name ?? o.email);
};
const tcOrFrames = (o: Obj, f: string): string => s(o[`${f}_tc`] ?? o[f]);

/** cut a long cell short (only on a terminal without --full: agents and pipes get every character) */
type Cut = (s: string, n: number) => string;
type Columns = { header: string[]; row: (o: Obj, t: Cut) => string[] };

/** the list keys of list outputs, and how to show their rows */
export const LIST_VIEWS: Record<string, Columns> = {
  cuts: {
    header: ["NAME", "ROLE", "LENGTH", "UPDATED", "ID"],
    row: (o, t) => [t(s(o.name), 40), s(o.role), clock(o.duration_frames as number, o.fps as number), ago(o.updated_at as string), s(o.id)],
  },
  media: {
    header: ["NAME", "KIND", "SIZE", "STATUS", "LENGTH", "LOUDNESS", "USED", "ID"],
    row: (o, t) => [t(s(o.name), 40), s(o.kind), typeof o.size === "number" ? bytes(o.size) : "-", s(o.status), o.duration_seconds != null && o.kind !== "image" ? `${Number(o.duration_seconds).toFixed(1)} s` : "-", loudness(o.audio_levels), String(Array.isArray(o.used_by) ? o.used_by.length : 0), s(o.id)],
  },
  renders: {
    header: ["ID", "STATUS", "PRESET", "PROGRESS", "SIZE", "BY", "CREATED"],
    row: (o) => {
      const p = o.progress as Obj | null;
      return [s(o.id), s(o.status), s(o.preset), overallPercent(o, p), typeof o.size === "number" ? bytes(o.size) : "-", person(o.by), ago(o.created_at as string)];
    },
  },
  runs: {
    header: ["ID", "STATUS", "MODEL", "EDITS", "BY", "WHEN", "PROMPT"],
    row: (o, t) => [s(o.id), s(o.status), s(o.model), s(o.edits, "0"), person(o.by), ago(o.created_at as string), t(s(o.prompt).replace(/\s+/g, " "), 50)],
  },
  versions: {
    header: ["N", "KIND", "WHEN", "BY", "SUMMARY"],
    row: (o, t) => [s(o.n), s(o.kind), ago(o.created_at as string), person(o.by), t(s(o.summary), 60)],
  },
  entries: {
    header: ["WHEN", "WHO", "SUMMARY", "BATCH", "RUN", "ID"],
    row: (o, t) => [ago(o.at as string), s(o.name ?? o.by), t(s(o.summary), 70) + (o.undone ? " (undone)" : ""), s(o.batch_id), s(o.run_id), s(o.id)],
  },
  messages: {
    header: ["WHEN", "WHO", "ROLE", "TEXT"],
    row: (o, t) => [ago(o.at as string), s(o.name ?? o.by), s(o.role), t(s(o.text, "").replace(/\s+/g, " "), 80)],
  },
  keys: {
    header: ["NAME", "PREFIX", "CREATED", "LAST USED", "STATE", "ID"],
    row: (o) => [s(o.name), s(o.prefix), ago(o.created_at as string), ago(o.last_used_at as string), o.revoked_at ? "revoked" : o.current ? "active (this key)" : "active", s(o.id)],
  },
  members: {
    header: ["EMAIL", "NAME", "ROLE", "ADDED"],
    row: (o) => [s(o.email), s(o.name), s(o.role), ago(o.added_at as string)],
  },
};

/** measured loudness: "-23.1 LUFS, true peak -1.2 dBTP, peak -3.2 dB", or "-" */
export function loudness(v: unknown): string {
  const a = v as { lufs?: number | null; peak_db?: number | null; true_peak_db?: number | null } | null | undefined;
  if (!a || (typeof a.lufs !== "number" && typeof a.peak_db !== "number")) return "-";
  const n = (x: number) => x.toFixed(1);
  return [
    typeof a.lufs === "number" ? `${n(a.lufs)} LUFS` : null,
    typeof a.true_peak_db === "number" ? `true peak ${n(a.true_peak_db)} dBTP` : null,
    typeof a.peak_db === "number" ? `peak ${n(a.peak_db)} dB` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** a render's whole progress (its steps together), "-" once it stopped short */
function overallPercent(o: Obj, p: Obj | null): string {
  if (o.status === "ready") return "100%";
  if (o.status === "failed" || o.status === "cancelled" || !p || typeof p.percent !== "number") return "-";
  const steps = Number(p.steps) || 1;
  const step = Math.min(steps, Math.max(1, Number(p.step) || 1));
  return `${Math.round(((step - 1) * 100 + Number(p.percent)) / steps)}%`;
}

const PEOPLE_SEARCH: Columns = { header: ["NAME", "EMAIL", "TITLE", "DEPARTMENT"], row: (o) => [s(o.name), s(o.email), s(o.title), s(o.department)] };
/** `ocl who`: people, the cut's agent and people's agents ("Felipe's agent · phi on my laptop", DOING what its last call did; "(you)" marks this key's) */
const PRESENCE: Columns = {
  header: ["NAME", "EMAIL", "KIND", "AT", "SELECTION", "PLAYING", "DOING"],
  row: (o) => [
    `${s(o.name)}${o.me || o.this_key ? " (you)" : ""}`,
    s(o.email),
    o.kind === "agent" && o.via ? `agent (${s(o.via)})` : s(o.kind),
    tcOrFrames(o, "frame").replace(/^(\d+)$/, "$1f"),
    Array.isArray(o.selection) && o.selection.length ? o.selection.join(",") : "-",
    o.playing ? "yes" : "no",
    o.doing ? s(o.doing) : "-",
  ],
};

function printTable(out: Out, key: string, rows: Obj[], view: Columns, empty: string, full = false): void {
  if (!rows.length) {
    if (empty) out.line(empty);
    return;
  }
  let cut = false;
  const t: Cut =
    full || !out.io.stdout.isTTY
      ? (x) => x
      : (x, n) => {
          const y = truncate(x, n);
          if (y !== x) cut = true;
          return y;
        };
  const lines = table(rows.map((o) => view.row(o, t)), view.header);
  lines.forEach((l, i) => out.line(i === 0 ? out.c.dim(l) : l));
  if (cut) out.info(out.ec.dim("Some cells are cut short (…): --full shows them whole (--json too)."));
  void key;
}

/** print a capability's result for people */
export function present(ctx: Ctx, capability: string, r: ToolResult, scope: HintScope = { capability }, opts: { full?: boolean; paged?: boolean } = {}): void {
  const out = ctx.out;
  const sc = (r.structuredContent ?? {}) as Obj;
  const text = cliText(resultText(r).trim(), scope);
  const message = text.split(/\n\s*\n/)[0]?.trim() ?? "";
  switch (capability) {
    case "people_search":
      return printTable(out, "people", (sc.people as Obj[]) ?? [], PEOPLE_SEARCH, message || "Nobody matches.");
    case "cut_presence":
      return printTable(out, "people", (sc.people as Obj[]) ?? [], PRESENCE, message || "Nobody has it open.");
    case "share_get":
    case "share_set":
    case "share_remove": {
      if (message) out.line(message);
      printTable(out, "members", (sc.members as Obj[]) ?? [], LIST_VIEWS.members, "");
      if (sc.general_access) out.line(out.c.dim(`General access: ${s(sc.general_access)} · you: ${s(sc.your_role)} · ${s(sc.url)}`));
      return;
    }
    case "whoami":
      return;
  }
  for (const [key, view] of Object.entries(LIST_VIEWS)) {
    if (Array.isArray(sc[key]) && "next_cursor" in sc) {
      const rows = sc[key] as Obj[];
      printTable(out, key, rows, view, message || `No ${key}.`, opts.full);
      if (key === "entries" && rows.some((e) => e.batch_id || e.run_id)) out.info(out.ec.dim("Undo a row: ocl undo --batch BATCH (MCP/CLI edits) · ocl agent revert RUN (agent edits)"));
      if (typeof sc.next_cursor === "string" && sc.next_cursor) out.info(out.ec.dim(`More: add --cursor ${sc.next_cursor}`));
      // POLISH 13: say when everything fit (the server's text says the same)
      else if (sc.next_cursor === null && rows.length) out.info(out.ec.dim(opts.paged ? `Last page: ${rows.length} ${pageNoun(key, rows.length)} (no more pages)` : rows.length === 1 ? `1 ${pageNoun(key, 1)} (no more pages)` : `All ${rows.length} ${pageNoun(key, rows.length)} (no more pages)`));
      return;
    }
    if (key === "keys" && Array.isArray(sc.keys)) {
      printTable(out, key, sc.keys as Obj[], view, message || "No keys.", opts.full);
      return;
    }
  }
  if (capability === "agent_run_get" && Array.isArray(sc.steps)) {
    if (text) out.line(text);
    const steps = sc.steps as Obj[];
    out.line("");
    out.line(steps.length ? `Steps (${steps.length}):` : "Steps: none yet.");
    for (const [i, st] of steps.entries()) {
      const body = s(st.text, "").trim().split(/\r?\n/);
      out.line(`  ${String(i + 1).padStart(2)}. ${st.tool ? `${String(st.tool)}: ` : ""}${body[0] ?? ""}${st.status && st.status !== "done" ? ` (${String(st.status)})` : ""}`);
      for (const more of body.slice(1)) out.line(`      ${more}`);
    }
    return;
  }
  if (text) out.line(text);
  else if (Object.keys(sc).length) out.line(JSON.stringify(sc, null, 2));
}

const PAGE_NOUNS: Record<string, [string, string]> = { cuts: ["cut", "cuts"], media: ["media item", "media items"], renders: ["render", "renders"], versions: ["version", "versions"], entries: ["entry", "entries"], messages: ["message", "messages"], runs: ["agent run", "agent runs"] };
const pageNoun = (key: string, n: number) => (PAGE_NOUNS[key] ?? ["item", "items"])[n === 1 ? 0 : 1];

/** the media line of an upload: name, size, status, id */
export function mediaLine(m: Obj): string[] {
  return [s(m.name), typeof m.size === "number" ? bytes(m.size) : "-", s(m.status), s(m.id)];
}
