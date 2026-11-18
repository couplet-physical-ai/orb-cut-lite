import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { applyEdit, emptyDoc, moveClips, normalizeDoc, trimClip, validateDoc, type CutDoc } from "../../shared/model";
import {
  appendChat,
  appendLog,
  applyCutDocToY,
  canonicalCutDoc,
  commitCutDoc,
  cutTypes,
  initYDoc,
  isRepairLeader,
  isYDocInitialized,
  lastLog,
  readChat,
  readJobs,
  readLog,
  repairCutDoc,
  sameJson,
  setJob,
  touchesLog,
  touchesTimeline,
  updateChat,
  ydocToCutDoc,
} from "../../shared/ydoc";
import { LOG_CAP } from "../../shared/protocol";
import { clip, doc, threeClips } from "../model/helpers";

const FIXTURES = (JSON.parse(readFileSync(new URL("../model/fixtures/cut-docs.json", import.meta.url), "utf8")) as { cases: { name: string; valid: boolean; doc: CutDoc }[] }).cases;
const VALID = FIXTURES.filter((c) => c.valid);

function fresh(d: CutDoc): Y.Doc {
  const y = new Y.Doc();
  initYDoc(y, d);
  return y;
}

/** two docs connected like two clients through a server: updates flow both ways while `live` */
function pair(seed: CutDoc) {
  const a = new Y.Doc();
  const b = new Y.Doc();
  initYDoc(a, seed);
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a), "remote");
  const queue: { to: Y.Doc; u: Uint8Array }[] = [];
  let live = true;
  a.on("update", (u: Uint8Array, origin: unknown) => origin !== "remote" && (live ? Y.applyUpdate(b, u, "remote") : queue.push({ to: b, u })));
  b.on("update", (u: Uint8Array, origin: unknown) => origin !== "remote" && (live ? Y.applyUpdate(a, u, "remote") : queue.push({ to: a, u })));
  return {
    a,
    b,
    /** stop delivering (edits made now are concurrent) */
    offline() {
      live = false;
    },
    /** deliver everything queued, then go live again */
    sync() {
      for (const { to, u } of queue.splice(0)) Y.applyUpdate(to, u, "remote");
      live = true;
    },
  };
}

const json = (d: CutDoc) => JSON.stringify(d);

describe("ydoc: round trip", () => {
  it("has the orb fixture docs", () => expect(VALID.length).toBeGreaterThan(10));

  it.each(VALID.map((c) => [c.name, c] as const))("fixture %s survives CutDoc -> Y.Doc -> CutDoc", (_n, c) => {
    const y = fresh(structuredClone(c.doc));
    const back = ydocToCutDoc(y);
    expect(back).toEqual(canonicalCutDoc(structuredClone(c.doc)));
    expect(validateDoc(back).ok).toBe(true);
    // and through the wire, byte-identical JSON (deterministic read)
    const z = new Y.Doc();
    Y.applyUpdate(z, Y.encodeStateAsUpdate(y));
    expect(json(ydocToCutDoc(z))).toBe(json(back));
  });

  it("keeps unknown keys and ext everywhere", () => {
    const d = threeClips() as CutDoc & Record<string, unknown>;
    d.ext = { studio: { look: "warm" }, n: 3 };
    (d as Record<string, unknown>).future_top = { a: [1, 2] };
    d.clips[0] = { ...d.clips[0], ext: { note: "hero" }, future_field: true } as never;
    d.tracks[0] = { ...d.tracks[0], ext: { lane: 2 } };
    const back = ydocToCutDoc(fresh(d));
    expect(back.ext).toEqual({ studio: { look: "warm" }, n: 3 });
    expect((back as unknown as Record<string, unknown>).future_top).toEqual({ a: [1, 2] });
    const c0 = back.clips.find((c) => c.id === "c_a") as unknown as Record<string, unknown>;
    expect(c0.ext).toEqual({ note: "hero" });
    expect(c0.future_field).toBe(true);
    expect(back.tracks[0].ext).toEqual({ lane: 2 });
  });

  it("reads tracks in trackOrder and everything else in canonical order", () => {
    const d = doc([clip({ id: "c_z", start: 60 }), clip({ id: "c_y", start: 0 }), clip({ id: "c_x", start: 30 })]);
    d.tracks = [d.tracks[2], d.tracks[0], d.tracks[3], d.tracks[1]];
    const back = ydocToCutDoc(fresh(d));
    expect(back.tracks.map((t) => t.id)).toEqual(d.tracks.map((t) => t.id));
    expect(back.clips.map((c) => c.id)).toEqual(["c_y", "c_x", "c_z"]);
  });

  it("does not seed twice", () => {
    const y = fresh(threeClips());
    expect(isYDocInitialized(y)).toBe(true);
    expect(initYDoc(y, emptyDoc())).toBe(false);
    expect(ydocToCutDoc(y).clips).toHaveLength(3);
  });

  it("does not alias stored values", () => {
    const y = fresh(threeClips());
    const a = ydocToCutDoc(y);
    (a.tracks as unknown as Record<string, unknown>[])[0].name = "mutated";
    a.ext!.x = 1;
    expect(ydocToCutDoc(y).tracks[0].name).not.toBe("mutated");
    expect(ydocToCutDoc(y).ext).toEqual({});
  });
});

describe("ydoc: minimal writes", () => {
  it("a value whose keys come back reordered (Postgres jsonb, a version restore) is not a change", () => {
    const base = doc([clip({ id: "c_t", start: 0, out: 60, media: null, generator: { kind: "title", text: "Hi", subtitle: "there", align: "lower_third" } })]);
    const y = fresh(base);
    expect(sameJson({ kind: "title", text: "Hi", subtitle: "there", align: "lower_third" }, { align: "lower_third", kind: "title", subtitle: "there", text: "Hi" })).toBe(true);
    expect(sameJson({ a: 1, b: [1, 2] }, { b: [2, 1], a: 1 })).toBe(false);
    const reordered = JSON.parse(JSON.stringify(normalizeDoc(ydocToCutDoc(y)))) as CutDoc;
    reordered.clips[0].generator = { align: "lower_third", kind: "title", subtitle: "there", text: "Hi" } as never;
    expect(applyCutDocToY(y, reordered, "me")).toEqual({ fields: 0, adds: 0, deletes: 0, order: 0 });
  });

  it("moving one clip touches one field of one Y.Map", () => {
    const base = threeClips();
    const y = fresh(base);
    const changed: { type: Y.AbstractType<unknown>; keys: (string | null)[] }[] = [];
    y.on("afterTransaction", (tr: Y.Transaction) => {
      for (const [type, keys] of tr.changed) changed.push({ type: type as Y.AbstractType<unknown>, keys: [...keys] });
    });
    const moved = applyEdit(normalizeDoc(ydocToCutDoc(y)), moveClips(base, ["c_c"], 15)!);
    const stats = applyCutDocToY(y, moved, "me");
    expect(stats).toEqual({ fields: 1, adds: 0, deletes: 0, order: 0 });
    expect(changed).toHaveLength(1);
    expect(changed[0].keys).toEqual(["start"]);
    expect(changed[0].type).toBe(cutTypes(y).clips.get("c_c"));
    expect(ydocToCutDoc(y).clips.find((c) => c.id === "c_c")!.start).toBe(75);
  });

  it("writing the same doc again changes nothing", () => {
    const d = threeClips();
    const y = fresh(d);
    let n = 0;
    y.on("update", () => n++);
    expect(applyCutDocToY(y, ydocToCutDoc(y))).toEqual({ fields: 0, adds: 0, deletes: 0, order: 0 });
    expect(n).toBe(0);
  });

  it("adds, deletes and reorders with entity/field granularity", () => {
    const d = threeClips();
    const y = fresh(d);
    const next = structuredClone(ydocToCutDoc(y));
    next.clips = next.clips.filter((c) => c.id !== "c_b");
    next.clips.push(clip({ id: "c_new", start: 300 }));
    next.tracks = [next.tracks[1], next.tracks[0], ...next.tracks.slice(2)];
    delete (next.clips[0] as Partial<typeof next.clips[0]>).name;
    const s = applyCutDocToY(y, next);
    expect(s.adds).toBe(1);
    expect(s.deletes).toBe(2); // c_b, and c_a's name field
    expect(s.fields).toBe(0);
    expect(s.order).toBeGreaterThan(0);
    expect(ydocToCutDoc(y)).toEqual(canonicalCutDoc(next));
  });

  it("commitCutDoc writes the doc and its log entry in one transaction", () => {
    const y = fresh(threeClips());
    let txs = 0;
    y.on("afterTransaction", () => txs++);
    const r = commitCutDoc(y, applyEdit(threeClips(), moveClips(threeClips(), ["c_a"], 0, 1)!), { origin: "me", log: { by: "maya@exowatt.com", name: "Maya", summary: "moved a clip", kind: "human" } });
    expect(txs).toBe(1);
    expect(r.log?.summary).toBe("moved a clip");
    expect(lastLog(y)?.by).toBe("maya@exowatt.com");
    // nothing changed -> no log entry
    const again = commitCutDoc(y, ydocToCutDoc(y), { log: { by: "x@exowatt.com", name: "X", summary: "nothing", kind: "human" } });
    expect(again.log).toBeNull();
    expect(readLog(y)).toHaveLength(1);
  });
});

describe("ydoc: two clients", () => {
  it("converge on concurrent edits to different clips and fields", () => {
    const p = pair(threeClips());
    p.offline();
    const da = normalizeDoc(ydocToCutDoc(p.a));
    applyCutDocToY(p.a, applyEdit(da, moveClips(da, ["c_a"], 0, 1)!), "a"); // c_a to V2
    const db = normalizeDoc(ydocToCutDoc(p.b));
    const renamed = structuredClone(db);
    renamed.clips.find((c) => c.id === "c_c")!.name = "Closing";
    renamed.tracks.find((t) => t.id === "t_a1")!.muted = true;
    applyCutDocToY(p.b, renamed, "b");
    p.sync();
    const ja = json(ydocToCutDoc(p.a));
    expect(json(ydocToCutDoc(p.b))).toBe(ja);
    const m = ydocToCutDoc(p.a);
    expect(m.clips.find((c) => c.id === "c_a")!.track).toBe("t_v2");
    expect(m.clips.find((c) => c.id === "c_c")!.name).toBe("Closing");
    expect(m.tracks.find((t) => t.id === "t_a1")!.muted).toBe(true);
    expect(validateDoc(m).ok).toBe(true);
  });

  it("converge on concurrent track reorders and adds (trackOrder deduped)", () => {
    const p = pair(threeClips());
    p.offline();
    const da = ydocToCutDoc(p.a);
    applyCutDocToY(p.a, { ...da, tracks: [...da.tracks, { id: "t_x", kind: "video", name: "X", muted: false, locked: false, hidden: false }] });
    const db = ydocToCutDoc(p.b);
    applyCutDocToY(p.b, { ...db, tracks: [db.tracks[1], db.tracks[0], ...db.tracks.slice(2), { id: "t_y", kind: "audio", name: "Y", muted: false, locked: false, hidden: false }] });
    p.sync();
    const a = ydocToCutDoc(p.a);
    expect(json(ydocToCutDoc(p.b))).toBe(json(a));
    expect(new Set(a.tracks.map((t) => t.id)).size).toBe(a.tracks.length);
    expect(a.tracks.map((t) => t.id)).toEqual(expect.arrayContaining(["t_x", "t_y", "t_v1", "t_v2", "t_o1", "t_a1"]));
  });

  it("concurrent conflicting trims of one clip converge, and the deterministic repair makes them valid", () => {
    const seed = doc([clip({ id: "c_a", start: 0, in: 0, out: 30 }), clip({ id: "c_b", start: 30, in: 0, out: 100 }), clip({ id: "c_c", start: 130, in: 0, out: 30 })]);
    const p = pair(seed);
    p.offline();
    // A trims c_b's head: start 30 -> 80 (in 0 -> 50)
    const da = normalizeDoc(ydocToCutDoc(p.a));
    const ea = trimClip(da, "c_b", "start", 80)!;
    expect(ea).toBeTruthy();
    const docA = applyEdit(da, ea);
    expect(validateDoc(docA).ok).toBe(true);
    applyCutDocToY(p.a, docA, "a");
    // B trims c_b's tail: ends at 60 (out 100 -> 30), and pulls c_c left into the gap
    const db = normalizeDoc(ydocToCutDoc(p.b));
    const eb = trimClip(db, "c_b", "end", 60)!;
    const docB0 = applyEdit(db, eb);
    const docB = applyEdit(docB0, moveClips(docB0, ["c_c"], -70)!);
    expect(validateDoc(docB).ok).toBe(true);
    applyCutDocToY(p.b, docB, "b");
    p.sync();

    const ma = ydocToCutDoc(p.a);
    const mb = ydocToCutDoc(p.b);
    expect(json(mb)).toBe(json(ma)); // converged (field-level LWW, deterministic read)
    const merged = ma.clips.find((c) => c.id === "c_b")!;
    expect(merged.in).toBe(50); // A's head trim
    expect(merged.out).toBe(30); // B's tail trim: out <= in, the doc rules are broken
    expect(validateDoc(ma).ok).toBe(false);

    // every reader computes the same repair...
    const ra = repairCutDoc(ma);
    const rb = repairCutDoc(mb);
    expect(ra.repaired).toBe(true);
    expect(ra.ok).toBe(true);
    expect(json(rb.doc)).toBe(json(ra.doc));
    expect(validateDoc(ra.doc).ok).toBe(true);

    // ...and only the leader (lowest clientID) writes it back
    const ids = [p.a.clientID, p.b.clientID];
    const leaders = [p.a, p.b].filter((y) => isRepairLeader(y.clientID, ids));
    expect(leaders).toHaveLength(1);
    applyCutDocToY(leaders[0], ra.doc, "repair");
    expect(json(ydocToCutDoc(p.a))).toBe(json(ydocToCutDoc(p.b)));
    expect(validateDoc(ydocToCutDoc(p.a)).ok).toBe(true);
  });

  it("repair also resolves overlaps from concurrent moves", () => {
    const seed = doc([clip({ id: "c_a", start: 0 }), clip({ id: "c_b", start: 100 })]);
    const p = pair(seed);
    p.offline();
    const da = normalizeDoc(ydocToCutDoc(p.a));
    applyCutDocToY(p.a, applyEdit(da, moveClips(da, ["c_a"], 50)!), "a"); // c_a -> [50, 80)
    const db = normalizeDoc(ydocToCutDoc(p.b));
    applyCutDocToY(p.b, applyEdit(db, moveClips(db, ["c_b"], -40)!), "b"); // c_b -> [60, 90)
    p.sync();
    const m = ydocToCutDoc(p.a);
    expect(validateDoc(m).ok).toBe(false);
    const r = repairCutDoc(m);
    expect(r.ok).toBe(true);
    expect(json(repairCutDoc(ydocToCutDoc(p.b)).doc)).toBe(json(r.doc));
  });

  it("a valid doc is returned as is", () => {
    const d = threeClips();
    const r = repairCutDoc(d);
    expect(r.repaired).toBe(false);
    expect(r.doc).toBe(d);
  });
});

describe("ydoc: log, chat, jobs, change detection", () => {
  it("caps the log", () => {
    const y = fresh(threeClips());
    for (let i = 0; i < LOG_CAP + 25; i++) appendLog(y, { by: "a@exowatt.com", name: "A", summary: `edit ${i}`, kind: "human" });
    const log = readLog(y);
    expect(log).toHaveLength(LOG_CAP);
    expect(log.at(-1)!.summary).toBe(`edit ${LOG_CAP + 24}`);
  });

  it("appends and patches chat; keeps jobs by id", () => {
    const y = fresh(threeClips());
    const m = appendChat(y, { role: "agent", by: "agent@orb-cut-lite", name: "Orb Agent", text: "", run_id: "r1", status: "streaming" });
    expect(updateChat(y, m.id, { text: "Done.", status: "done" })).toBe(true);
    expect(readChat(y)[0]).toMatchObject({ id: m.id, text: "Done.", status: "done" });
    setJob(y, { id: "r1", kind: "render", label: "Rendering", done: 1, total: 4, state: "running", at: 1 });
    setJob(y, { id: "r1", kind: "render", label: "Rendering", done: 2, total: 4, state: "running", at: 2 });
    expect(readJobs(y)).toHaveLength(1);
    expect(readJobs(y)[0].done).toBe(2);
  });

  it("tells timeline changes from log/chat/job changes", () => {
    const y = fresh(threeClips());
    const seen: { timeline: boolean; log: boolean }[] = [];
    y.on("afterTransaction", (tr: Y.Transaction) => seen.push({ timeline: touchesTimeline(tr, y), log: touchesLog(tr, y) }));
    setJob(y, { id: "j", kind: "media", label: "Proxy", done: 0, total: 0, state: "queued", at: 0 });
    commitCutDoc(y, applyEdit(threeClips(), moveClips(threeClips(), ["c_b"], 3)!), { log: { by: "a@exowatt.com", name: "A", summary: "moved a clip", kind: "human" } });
    expect(seen).toEqual([
      { timeline: false, log: false },
      { timeline: true, log: true },
    ]);
  });
});
