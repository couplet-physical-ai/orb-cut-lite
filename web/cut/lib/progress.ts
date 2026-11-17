/**
 * One formatter for every progress line in Orb Studio (A3 §3.3): the header pill, the readiness
 * popover, the Viewer's slates, the Present publish bar and the Live monitor chip all spell
 * numbers the same way.
 *
 *   bytes    "48 of 280 MB"   (the unit of the total; one decimal under 10: "1.2 of 2.1 GB")
 *   frames   "270 of 900 frames"
 *   files    "2 of 5"
 *   percent  an integer, only when the total is known; otherwise "· {elapsed}"
 *   ETA      "about 20 s left" / "about 2 min left" / "almost done" — after 3 s AND 3 %, from an
 *            EWMA of throughput (α = 0.3), rounded to 10 s under a minute and whole minutes above,
 *            hidden when the estimate grows by more than 50 % between updates
 *   joins    always " · " with explicit spaces (never "final· 20%")
 */

import type { ProgressUnit } from "./cut-events";

export type { ProgressUnit };

/** A3 §3.1 `Progress`: what a readiness item or job is counting. */
export interface ProgressInfo {
  done: number;
  /** null when unknown (an indeterminate ring) */
  total: number | null;
  unit: ProgressUnit;
  step?: number;
  steps?: number;
  /** seconds, null when there is no estimate worth showing */
  etaS?: number | null;
}

export const SEP = " · ";

/** Join non-empty parts with " · " (explicit spaces on both sides). */
export function joinParts(...parts: (string | null | undefined | false | 0)[]): string {
  return parts.filter((p): p is string => typeof p === "string" && p.trim() !== "").map((p) => p.trim()).join(SEP);
}

const BYTE_UNITS: [number, string][] = [
  [1e9, "GB"],
  [1e6, "MB"],
  [1e3, "KB"],
  [1, "B"],
];

function byteScale(total: number): [number, string] {
  for (const [div, unit] of BYTE_UNITS) if (total >= div) return [div, unit];
  return [1, "B"];
}

/** A number in a byte unit: whole bytes; otherwise one decimal under 10 ("1.2", "9.9"), integers above ("48", "280"). */
function scaled(n: number, div: number): string {
  const v = n / div;
  if (div === 1) return String(Math.max(0, Math.round(v)));
  return v < 9.95 ? v.toFixed(1) : String(Math.round(v));
}

/** "48 MB" / "1.2 GB" / "920 KB" (one decimal under 10 in the chosen unit). */
export function formatBytes(n: number): string {
  const [div, unit] = byteScale(Math.max(0, n));
  return `${scaled(Math.max(0, n), div)} ${unit}`;
}

/** "48 of 280 MB" / "1.2 of 2.1 GB" — both numbers in the unit of the total. */
export function formatBytesOf(done: number, total: number): string {
  const [div, unit] = byteScale(Math.max(total, 1));
  return `${scaled(Math.max(0, done), div)} of ${scaled(total, div)} ${unit}`;
}

const int = (n: number) => Math.max(0, Math.round(n)).toLocaleString("en-US");
/** A count of things DONE: whole ones only, never rounded up (2.5 of 3 files is "2 of 3", not "3 of 3"). */
const doneInt = (n: number) => Math.max(0, Math.floor(n + 1e-9)).toLocaleString("en-US");

/**
 * The count part of a progress line: "48 of 280 MB", "270 of 900 frames", "2 of 5"; permille and
 * unknown totals have no count (the percent or the elapsed time says it all). Null when there is
 * nothing to say.
 */
export function formatCount(p: Pick<ProgressInfo, "done" | "total" | "unit">): string | null {
  if (p.total === null || !(p.total > 0)) {
    if (p.unit === "bytes" && p.done > 0) return formatBytes(p.done);
    if (p.unit === "files" && p.done > 0) return `${doneInt(p.done)} done`;
    return null;
  }
  switch (p.unit) {
    case "bytes":
      return formatBytesOf(p.done, p.total);
    case "frames":
      return `${doneInt(p.done)} of ${int(p.total)} frames`;
    case "files":
      return `${doneInt(p.done)} of ${int(p.total)}`;
    default:
      return null;
  }
}

/** The fraction done (0..1), or null when the total is unknown. */
export function fractionOf(p: Pick<ProgressInfo, "done" | "total">): number | null {
  if (p.total === null || !(p.total > 0)) return null;
  return Math.min(Math.max(p.done / p.total, 0), 1);
}

/** "20%" (an integer), or null when the total is unknown. */
export function formatPercent(p: Pick<ProgressInfo, "done" | "total">): string | null {
  const f = fractionOf(p);
  return f === null ? null : `${Math.floor(f * 100)}%`;
}

/** "12 s" / "1:05" / "1:02:03": how long something has been running. */
export function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec} s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

/** "Step 2 of 4" when a stepped job says where it is. */
export function formatStep(p: Pick<ProgressInfo, "step" | "steps">): string | null {
  return typeof p.step === "number" && typeof p.steps === "number" && p.steps > 0 ? `Step ${p.step} of ${p.steps}` : null;
}

/**
 * "about 20 s left" / "about 2 min left" / "almost done" (under 5 s). Under a minute the number
 * is rounded to 10 s, above it to whole minutes. Null for no estimate.
 */
export function formatEta(etaS: number | null | undefined): string | null {
  if (etaS === null || etaS === undefined || !Number.isFinite(etaS) || etaS < 0) return null;
  if (etaS < 5) return "almost done";
  if (etaS < 60) return `about ${Math.max(10, Math.round(etaS / 10) * 10)} s left`;
  const min = Math.max(1, Math.round(etaS / 60));
  if (min < 60) return `about ${min} min left`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `about ${h} h ${m} min left` : `about ${h} h left`;
}

/** The ETA is shown only after this long and this much progress. */
export const ETA_MIN_MS = 3000;
export const ETA_MIN_FRACTION = 0.03;
/** EWMA weight of the newest throughput sample. */
export const ETA_ALPHA = 0.3;
/** An estimate that grew by more than this between updates is hidden until it settles. */
export const ETA_GROWTH_HIDE = 0.5;

/**
 * A running ETA for one job: feed it every progress update, read `etaS` (null until there is an
 * estimate worth showing). Throughput is an EWMA (α = 0.3) of units per second between updates.
 */
export class EtaEstimator {
  private startedAt: number | null = null;
  private lastAt: number | null = null;
  private lastDone = 0;
  private rate: number | null = null;
  private lastEta: number | null = null;
  /** seconds left, or null */
  etaS: number | null = null;

  reset(): void {
    this.startedAt = this.lastAt = null;
    this.lastDone = 0;
    this.rate = this.lastEta = this.etaS = null;
  }

  /** Record progress at `nowMs` (local ms). Returns the ETA to show (seconds) or null. */
  update(done: number, total: number | null, nowMs: number = Date.now()): number | null {
    if (this.startedAt === null) {
      this.startedAt = this.lastAt = nowMs;
      this.lastDone = done;
      return (this.etaS = null);
    }
    const dt = (nowMs - (this.lastAt ?? nowMs)) / 1000;
    if (dt > 0) {
      const sample = Math.max(0, done - this.lastDone) / dt;
      this.rate = this.rate === null ? sample : this.rate + ETA_ALPHA * (sample - this.rate);
      this.lastAt = nowMs;
      this.lastDone = done;
    }
    if (total === null || !(total > 0) || !this.rate || done >= total) return (this.etaS = null);
    const fraction = done / total;
    if (nowMs - this.startedAt < ETA_MIN_MS || fraction < ETA_MIN_FRACTION) return (this.etaS = null);
    const eta = (total - done) / this.rate;
    const grew = this.lastEta !== null && eta > this.lastEta * (1 + ETA_GROWTH_HIDE);
    this.lastEta = eta;
    return (this.etaS = grew ? null : eta);
  }
}

/** Elapsed time shows from this far into a job (R2 NIT-8: "· 0 s" at every job's start said nothing). */
export const ELAPSED_MIN_MS = 2000;

export interface ProgressLineOptions {
  /** ms since the job started (for "· 12 s" when the total is unknown; nothing under ELAPSED_MIN_MS) */
  elapsedMs?: number;
  /**
   * pill: label · count-or-step · percent (short, fits the header);
   * detail: step · label · count · percent · ETA (the popover and inline states)
   */
  mode?: "pill" | "detail";
}

/**
 * One progress line from a label and a Progress, per §3.3:
 *   pill:   "Downloading media · 2 of 5 · 20%"      "Publishing · step 2 of 4 · 30%"
 *   detail: "Downloading media · 2 of 5 · 412 of 2.1 GB · 20% · about 1 min left"
 *           "Step 2 of 4 · Rendering · 270 of 900 frames · 30% · about 1 min left"
 * Frames inside a stepped job (publish) show percent only in the pill and frames in the detail.
 */
export function progressLine(label: string, p: ProgressInfo, o: ProgressLineOptions = {}, countFiles?: { done: number; total: number } | null): string {
  const mode = o.mode ?? "detail";
  const pct = formatPercent(p);
  const files = countFiles && countFiles.total > 0 ? `${doneInt(countFiles.done)} of ${int(countFiles.total)}` : null;
  const step = formatStep(p);
  const elapsed = pct === null && typeof o.elapsedMs === "number" && o.elapsedMs >= ELAPSED_MIN_MS ? formatElapsed(o.elapsedMs) : null;
  if (mode === "pill") {
    const stepShort = step ? step.replace(/^Step /, "step ") : null;
    return joinParts(label, files ?? (p.unit === "files" ? formatCount(p) : null), stepShort, pct ?? elapsed);
  }
  const count = formatCount(p);
  return joinParts(step, label, files && p.unit !== "files" ? files : null, count, pct ?? elapsed, formatEta(p.etaS));
}
