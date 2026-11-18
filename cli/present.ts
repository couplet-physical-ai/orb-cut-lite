/**
 * Human output of capability results: lists as aligned tables (ids in full, so they can be copied
 * into the next command), everything else as the server's own text (its `message` line and the
 * longer view). `--json` never comes here: it prints the structured output as is.
 */
import type { Ctx } from "./context";
import type { ToolResult } from "./mcp";
import { resultText } from "./mcp";
import { ago, bytes, clock, table, truncate, type Out } from "./output";

type Obj = Record<string, unknown>;
const s = (v: unknown, dflt = "-"): string => (v === null || v === undefined || v === "" ? dflt : String(v));
const person = (p: unknown): string => {
  const o = (p ?? {}) as Obj;
  return s(o.name ?? o.email);
};
const tcOrFrames = (o: Obj, f: string): string => s(o[`${f}_tc`] ?? o[f]);

type Columns = { header: string[]; row: (o: Obj) => string[] };

/** the list keys of list outputs, and how to show their rows */
export const LIST_VIEWS: Record<string, Columns> = {
  cuts: {
    header: ["NAME", "ROLE", "LENGTH", "UPDATED", "ID"],
    row: (o) => [truncate(s(o.name), 40), s(o.role), clock(o.duration_frames as number, o.fps as number), ago(o.updated_at as string), s(o.id)],
  },
  media: {
    header: ["NAME", "KIND", "SIZE", "STATUS", "LENGTH", "USED", "ID"],
    row: (o) => [truncate(s(o.name), 40), s(o.kind), typeof o.size === "number" ? bytes(o.size) : "-", s(o.status), o.duration_seconds != null && o.kind !== "image" ? `${Number(o.duration_seconds).toFixed(1)} s` : "-", String(Array.isArray(o.used_by) ? o.used_by.length : 0), s(o.id)],
  },
  renders: {
    header: ["ID", "STATUS", "PRESET", "PROGRESS", "SIZE", "BY", "CREATED"],
    row: (o) => {
      const p = o.progress as Obj | null;
      return [s(o.id), s(o.status), s(o.preset), p && typeof p.percent === "number" ? `${Math.round(p.percent)}%` : o.status === "ready" ? "100%" : "-", typeof o.size === "number" ? bytes(o.size) : "-", person(o.by), ago(o.created_at as string)];
    },
  },
  runs: {
    header: ["ID", "STATUS", "MODEL", "EDITS", "BY", "WHEN", "PROMPT"],
    row: (o) => [s(o.id), s(o.status), s(o.model), s(o.edits, "0"), person(o.by), ago(o.created_at as string), truncate(s(o.prompt).replace(/\s+/g, " "), 50)],
  },
  versions: {
    header: ["N", "KIND", "WHEN", "BY", "SUMMARY"],
    row: (o) => [s(o.n), s(o.kind), ago(o.created_at as string), person(o.by), truncate(s(o.summary), 60)],
  },
  entries: {
    header: ["WHEN", "WHO", "SUMMARY", "BATCH"],
    row: (o) => [ago(o.at as string), s(o.name ?? o.by), truncate(s(o.summary), 70) + (o.undone ? " (undone)" : ""), s(o.batch_id)],
  },
  messages: {
    header: ["WHEN", "WHO", "ROLE", "TEXT"],
    row: (o) => [ago(o.at as string), s(o.name ?? o.by), s(o.role), truncate(s(o.text, "").replace(/\s+/g, " "), 80)],
  },
  keys: {
    header: ["NAME", "PREFIX", "CREATED", "LAST USED", "STATE", "ID"],
    row: (o) => [s(o.name), s(o.prefix), ago(o.created_at as string), ago(o.last_used_at as string), o.revoked_at ? "revoked" : "active", s(o.id)],
  },
  members: {
    header: ["EMAIL", "NAME", "ROLE", "ADDED"],
    row: (o) => [s(o.email), s(o.name), s(o.role), ago(o.added_at as string)],
  },
};

const PEOPLE_SEARCH: Columns = { header: ["NAME", "EMAIL", "TITLE", "DEPARTMENT"], row: (o) => [s(o.name), s(o.email), s(o.title), s(o.department)] };
const PRESENCE: Columns = { header: ["NAME", "EMAIL", "KIND", "AT", "SELECTION", "PLAYING"], row: (o) => [s(o.name), s(o.email), s(o.kind), tcOrFrames(o, "frame").replace(/^(\d+)$/, "$1f"), Array.isArray(o.selection) && o.selection.length ? o.selection.join(",") : "-", o.playing ? "yes" : "no"] };

function printTable(out: Out, key: string, rows: Obj[], view: Columns, empty: string): void {
  if (!rows.length) {
    if (empty) out.line(empty);
    return;
  }
  const lines = table(rows.map(view.row), view.header);
  lines.forEach((l, i) => out.line(i === 0 ? out.c.dim(l) : l));
  void key;
}

/** print a capability's result for people */
export function present(ctx: Ctx, capability: string, r: ToolResult): void {
  const out = ctx.out;
  const sc = (r.structuredContent ?? {}) as Obj;
  const text = resultText(r).trim();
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
      printTable(out, key, sc[key] as Obj[], view, message || `No ${key}.`);
      if (typeof sc.next_cursor === "string" && sc.next_cursor) out.info(out.ec.dim(`More: add --cursor ${sc.next_cursor}`));
      return;
    }
    if (key === "keys" && Array.isArray(sc.keys)) {
      printTable(out, key, sc.keys as Obj[], view, message || "No keys.");
      return;
    }
  }
  if (text) out.line(text);
  else if (Object.keys(sc).length) out.line(JSON.stringify(sc, null, 2));
}

/** the media line of an upload: name, size, status, id */
export function mediaLine(m: Obj): string[] {
  return [s(m.name), typeof m.size === "number" ? bytes(m.size) : "-", s(m.status), s(m.id)];
}
