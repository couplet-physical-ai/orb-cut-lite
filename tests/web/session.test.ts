/**
 * YjsCutSession (web/lib/session.svelte.ts) against the real server: two people in one cut,
 * edits landing with who/what, presence, read-only viewers, and a conflicting offline edit that
 * converges to a valid doc through the repair leader. Needs Postgres (skipped without
 * DATABASE_URL). Node environment: the session only needs a WebSocket (Node >= 22 has one).
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyEdit, moveClips, normalizeDoc, trimClip, validateDoc, type CutDoc } from "../../shared/model";
import type { Cut, Me } from "../../shared/protocol";
import { ydocToCutDoc } from "../../shared/ydoc";
import { YjsCutSession } from "../../web/lib/session.svelte";
import { clip, doc as makeDoc } from "../model/helpers";
import { budget } from "../time";

const DB = !!process.env.DATABASE_URL;

const until = async (what: string, ok: () => boolean, ms = 4000) => {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > budget(ms)) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

describe.skipIf(!DB)("YjsCutSession (live)", () => {
  let base = "";
  let server: Server;
  const tag = `s${Date.now().toString(36)}`;
  const alice = `alice.${tag}@exowatt.com`;
  const bob = `bob.${tag}@exowatt.com`;
  const sessions: YjsCutSession[] = [];

  beforeAll(async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    const { createApp } = await import("../../server/app");
    const { handleCollabUpgrade, isCollabUpgrade } = await import("../../server/collab");
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve()) as Server;
    });
    server.on("upgrade", (req, socket, head) => (isCollabUpgrade(req) ? void handleCollabUpgrade(req, socket, head) : socket.destroy()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const s of sessions) s.destroy();
    const { closeCollab } = await import("../../server/collab");
    const { closeDb } = await import("../../server/db");
    await closeCollab();
    if (server) await new Promise<void>((r) => server.close(() => r())); // unset when beforeAll failed
    await closeDb();
  });

  const call = async <T>(path: string, email: string, init: RequestInit = {}): Promise<T> => {
    const r = await fetch(base + path, { ...init, headers: { "x-dev-user": email, "content-type": "application/json" } });
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return (await r.json()) as T;
  };

  async function open(cutId: string, email: string): Promise<YjsCutSession> {
    const me = await call<Me>("/api/me", email);
    const cut = await call<Cut>(`/api/cuts/${cutId}`, email);
    const s = new YjsCutSession({ cut, me, loadMedia: false, collabUrl: `${base.replace("http", "ws")}/collab?as=${encodeURIComponent(email)}` });
    sessions.push(s);
    await until(`${email} synced`, () => s.synced && !!s.doc);
    return s;
  }

  const docOf = (s: YjsCutSession) => normalizeDoc(s.doc);

  it("lands each person's edit at the other's with who and what", async () => {
    const cut = await call<Cut>("/api/cuts", alice, { method: "POST", body: JSON.stringify({ name: "Session test", doc: makeDoc([clip({ id: "c_a", start: 0 }), clip({ id: "c_b", start: 30 }), clip({ id: "c_t", track: "t_o1", media: null, generator: { kind: "title", text: "Hi" }, start: 0 })]) }) });
    const a = await open(cut.id, alice);
    const b = await open(cut.id, bob);
    expect(a.canEdit).toBe(true);
    expect(b.canEdit).toBe(true);
    expect(a.saveDebounceMs).toBe(150);

    const n0 = b.remoteChanges.n;
    const d = docOf(a);
    await a.save(applyEdit(d, moveClips(d, ["c_b"], 12)!) as never, "moved a clip");
    await until("bob sees alice's move", () => b.remoteChanges.n > n0);
    expect(b.remoteChanges).toMatchObject({ by: alice, summary: "moved a clip", rebased: false });
    expect(docOf(b).clips.find((c) => c.id === "c_b")!.start).toBe(42);

    const n1 = a.remoteChanges.n;
    const db = docOf(b);
    await b.save(applyEdit(db, moveClips(db, ["c_t"], 5)!) as never, "moved a title");
    await until("alice sees bob's move", () => a.remoteChanges.n > n1);
    expect(a.remoteChanges).toMatchObject({ by: bob, summary: "moved a title" });
    expect(docOf(a)).toEqual(docOf(b));

    // presence
    a.setPresence({ frame: 42, selection: ["c_b"] });
    await until("bob sees alice's playhead", () => b.presence.some((p) => p.email === alice && p.frame === 42));
    expect(b.presence.find((p) => p.email === alice)?.selection).toEqual(["c_b"]);
    expect(b.presence.some((p) => p.email === bob)).toBe(false);
  });

  it("makes viewers read-only", async () => {
    const cut = await call<Cut>("/api/cuts", alice, { method: "POST", body: JSON.stringify({ name: "Viewers" }) });
    const { query } = await import("../../server/db");
    await query("update cuts set general_access = 'view' where id = $1", [cut.id]);
    const v = await open(cut.id, bob);
    await until("readonly scope", () => !v.canEdit);
    const before = JSON.stringify(v.doc);
    const d = docOf(v);
    await v.save({ ...d, background: "#ffffff" } as never, "tried");
    expect(JSON.stringify(v.doc)).toBe(before);
    expect(ydocToCutDoc(v.ydoc).background).toBe("#000000");
  });

  it("converges after a conflicting offline edit; one client writes the repair", async () => {
    const seed: CutDoc = makeDoc([clip({ id: "c_a", start: 0, in: 0, out: 30 }), clip({ id: "c_b", start: 30, in: 0, out: 100 })]);
    const cut = await call<Cut>("/api/cuts", alice, { method: "POST", body: JSON.stringify({ name: "Conflict", doc: seed }) });
    const a = await open(cut.id, alice);
    const b = await open(cut.id, bob);
    await until("awareness of both", () => a.participants.length >= 2 && b.participants.length >= 2);

    b.provider.disconnect();
    await until("bob offline", () => b.status === "offline");
    const da = docOf(a);
    await a.save(applyEdit(da, trimClip(da, "c_b", "start", 80)!) as never, "trimmed the head"); // in 50
    const db = docOf(b);
    await b.save(applyEdit(db, trimClip(db, "c_b", "end", 60)!) as never, "trimmed the tail"); // out 30
    await b.provider.connect();

    await until("converged and valid", () => {
      const ja = JSON.stringify(ydocToCutDoc(a.ydoc));
      return ja === JSON.stringify(ydocToCutDoc(b.ydoc)) && validateDoc(ydocToCutDoc(a.ydoc)).ok;
    }, 6000);
    const merged = ydocToCutDoc(a.ydoc).clips.find((c) => c.id === "c_b")!;
    expect(merged.out).toBeGreaterThan(merged.in);
    // both bays were handed the same valid doc
    expect(docOf(a)).toEqual(docOf(b));
    expect(validateDoc(docOf(a)).ok).toBe(true);
  });
});
