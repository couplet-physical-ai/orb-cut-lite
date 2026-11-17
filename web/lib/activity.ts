/**
 * The activity feed from the Y.Doc `log` (`LogEntry`): newest first, a run of the same thing by
 * the same person within a minute folds into one row ("moved a clip" ×4). Pure.
 */
import type { LogEntry } from "../../shared/protocol";

export interface ActivityRow {
  id: string;
  by: string;
  name: string;
  kind: "human" | "agent";
  summary: string;
  /** newest time in the row (epoch ms) */
  at: number;
  /** how many entries folded into it */
  count: number;
  on_behalf_of: string | null;
  run_id: string | null;
}

export function activityRows(log: LogEntry[], opts: { foldMs?: number; limit?: number } = {}): ActivityRow[] {
  const fold = opts.foldMs ?? 60_000;
  const rows: ActivityRow[] = [];
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (!e || typeof e.summary !== "string") continue;
    const last = rows[rows.length - 1];
    if (last && last.by === e.by && last.summary === e.summary && last.run_id === (e.run_id ?? null) && last.at - e.at <= fold * last.count) {
      last.count += 1;
      continue;
    }
    rows.push({
      id: e.id,
      by: e.by,
      name: e.name || e.by.split("@")[0],
      kind: e.kind === "agent" ? "agent" : "human",
      summary: e.summary,
      at: e.at,
      count: 1,
      on_behalf_of: e.on_behalf_of ?? null,
      run_id: e.run_id ?? null,
    });
    if (opts.limit && rows.length >= opts.limit) break;
  }
  return rows;
}
