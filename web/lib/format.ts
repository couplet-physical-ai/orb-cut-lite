/** Small display helpers for the shell (the bay has its own in web/cut/lib/format.ts). Pure. */
import { timeAgo } from "../cut/lib/format";

/** frames -> "1:05" (or "0:08"), hours when needed ("1:02:03"); null for unknown */
export function clockDuration(frames: number | null | undefined, fps: number | null | undefined): string | null {
  if (frames == null || !fps || frames < 0) return null;
  const total = Math.round(frames / fps);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

/** 1536 -> "1.5 KB" */
export function bytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** ISO or epoch ms -> "5 min ago" */
export function ago(t: string | number | null | undefined, now = Date.now()): string {
  if (t == null) return "";
  const ms = typeof t === "number" ? t : Date.parse(t);
  return Number.isFinite(ms) ? timeAgo(ms, now) : "";
}

/** ISO or epoch ms -> "Nov 17, 13:05" (today: "13:05") */
export function stamp(t: string | number | null | undefined, now = new Date()): string {
  if (t == null) return "";
  const d = new Date(typeof t === "number" ? t : Date.parse(t));
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/** "1920×1080 · 30 fps" */
export function frameSpec(w: number | null | undefined, h: number | null | undefined, fps?: number | null): string {
  const size = w && h ? `${w}×${h}` : "";
  const rate = fps ? `${Number.isInteger(fps) ? fps : fps.toFixed(2)} fps` : "";
  return [size, rate].filter(Boolean).join(" · ");
}

/** first name for short labels ("Maya") from a name or an email */
export function firstNameOf(name: string | null | undefined, email = ""): string {
  const n = (name ?? "").trim();
  if (n && n !== email) return n.split(/\s+/)[0];
  const local = email.split("@")[0].split(/[._-]/)[0] || email;
  return local.charAt(0).toUpperCase() + local.slice(1);
}

/** an export preset's name ("Preview", "Final", "Master") */
export function presetLabel(preset: string | null | undefined): string {
  return preset === "master" ? "Master" : preset === "final" ? "Final" : "Preview";
}
