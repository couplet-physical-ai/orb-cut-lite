/** Small text helpers for the Orb Cut views. */

import type { CutPerson, CutRole } from "./cut-events";
import { epochSeconds, personEmail } from "./cut-events";

export function initials(name: string | null | undefined, email = ""): string {
  const src = (name || email.split("@")[0] || "").replace(/[._-]+/g, " ");
  return src.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join("") || "?";
}

/** A stable hue per person (avatar tint), so the same teammate always reads the same. */
export function personHue(email: string): number {
  let h = 0;
  for (let i = 0; i < email.length; i++) h = (h * 31 + email.charCodeAt(i)) >>> 0;
  return h % 360;
}

export function when(v: string | number | null | undefined, now = Date.now()): string {
  const s = epochSeconds(v ?? null);
  return s ? timeAgo(s * 1000, now) : "";
}

export function firstName(p: Pick<CutPerson, "name" | "email"> | null | undefined): string {
  if (!p) return "";
  return (p.name || p.email.split("@")[0]).split(/\s+/)[0];
}

export const ROLE_LABEL: Record<CutRole, string> = { owner: "Owner", editor: "Can edit", viewer: "Can watch" };

/**
 * "Maya Ortiz" from an email when the person is known, else the email's name part. Takes a person object too
 * (`{email, name}`, how the cloud sends authors) and never throws on anything else.
 */
export function nameFor(who: string | Pick<CutPerson, "email" | "name"> | null | undefined, people: Pick<CutPerson, "email" | "name">[] = []): string {
  const email = personEmail(who);
  const own = who && typeof who === "object" && typeof who.name === "string" ? who.name.trim() : "";
  if (!email) return own;
  const key = email.toLowerCase();
  const p = people.find((x) => typeof x?.email === "string" && x.email.toLowerCase() === key);
  return p?.name || own || email.split("@")[0];
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", else a short date (VENDORED from orb lib/projects.ts) */
export function timeAgo(ms: number, now = Date.now()): string {
  if (!ms) return "never";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
