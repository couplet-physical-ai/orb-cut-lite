/**
 * `cut_storyboard` (server/render/storyboard.ts): picking the frames (pure: count / at / per clip,
 * scene, chapter, marker, pick start, from/to, the cell cap, an empty cut) and drawing the board
 * end to end with real ffmpeg + the renderer: a solid clip and a title, labels drawn by the
 * renderer, the tiling geometry, one cell whose media is still processing (a placeholder with an
 * error; the board still comes back), the wall clock, PNG, cancel, the byte cap stepping the JPEG
 * quality and then the cell width down, and the scratch directory removed. The drawing part skips
 * without DATABASE_URL (the not-ready media row) or without python >= 3.11 / ffmpeg. Native
 * Postgres only.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CapabilityError } from "../../shared/capabilities/errors";
import { emptyDoc, makeClip } from "../../shared/model/doc";
import type { CutDoc, CutMedia } from "../../shared/model/types";
import { findTools, type Tools } from "../fixtures/media/make";

const DB = !!process.env.DATABASE_URL;
const tools = findTools();
const work = mkdtempSync(join(tmpdir(), "ocl-storyboard-test-"));
process.env.WORK_DIR = join(work, "work");
if (tools) process.env.OCL_PYTHON = tools.python;

type Sb = typeof import("../../server/render/storyboard");
let sb: Sb;

beforeAll(async () => {
  // after WORK_DIR is set: server/config reads it once
  sb = await import("../../server/render/storyboard");
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

/** 30 fps 1920x1080; V1: “Blue open” 0-90, an unnamed green 90-180, V2: “B-roll” 30-60; Titles: “Hello” 30-150 */
function sampleDoc(): CutDoc {
  const doc = emptyDoc();
  doc.clips.push(makeClip({ id: "c_blue", track: "t_v1", start: 0, in: 0, out: 90, generator: { kind: "solid", color: "#2B5FD9" }, name: "Blue open" }));
  doc.clips.push(makeClip({ id: "c_green", track: "t_v1", start: 90, in: 0, out: 90, generator: { kind: "solid", color: "#2F9E5B" } }));
  doc.clips.push(makeClip({ id: "c_broll", track: "t_v2", start: 30, in: 0, out: 30, generator: { kind: "solid", color: "#888888" }, name: "B-roll" }));
  doc.clips.push(makeClip({ id: "c_title", track: "t_o1", start: 30, in: 0, out: 120, generator: { kind: "title", text: "Hello", align: "lower_third" } }));
  doc.scenes.push({ id: "s_intro", name: "Intro", start: 0, end: 75, color: "#5B8DEF" }, { id: "s_body", name: "Body", start: 75, end: 165, color: "#A3C95E" }, { id: "s_tail", name: "", start: 165, end: 180, color: "#5BBE8A" });
  doc.chapters.push({ id: "ch_one", name: "One", scenes: ["s_intro", "s_body"], color: "#6E8BFF" }, { id: "ch_two", name: "Two", scenes: ["s_tail"], color: "#3FBF9A" });
  doc.markers.push({ id: "k_late", frame: 150, name: "Beat" }, { id: "k_early", frame: 12, name: "" });
  return doc;
}

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    if (err instanceof CapabilityError) return err.body.code;
    throw err;
  }
}

describe("pickStoryboardFrames", () => {
  it("count: evenly spaced over the cut at from + (i + 0.5) × span / count, labelled with time and what is there", () => {
    const cells = sb.pickStoryboardFrames(sampleDoc(), { count: 6 });
    expect(cells.map((c) => c.frame)).toEqual([15, 45, 75, 105, 135, 165]);
    // the scene name first, else the topmost named clip (title text), else the time alone
    expect(cells.map((c) => c.label)).toEqual(["0:00;15 · “Intro”", "0:01;15 · “Intro”", "0:02;15 · “Body”", "0:03;15 · “Body”", "0:04;15 · “Body”", "0:05;15"]);
    expect(cells[1].clips).toEqual(["c_blue", "c_broll", "c_title"]); // bottom to top
    expect(cells[1].scene).toBe("Intro");
    expect(cells[5].clips).toEqual(["c_green"]);
    expect(cells[5].scene).toBeNull(); // the tail scene has no name
  });

  it("count defaults to STORYBOARD_LIMITS.defaultCount; whole seconds read 0:02", async () => {
    const { STORYBOARD_LIMITS } = await import("../../shared/capabilities/look");
    const doc = emptyDoc();
    doc.clips.push(makeClip({ id: "c_a", track: "t_v1", start: 0, in: 0, out: 720, generator: { kind: "solid", color: "#000000" } }));
    const cells = sb.pickStoryboardFrames(doc, {});
    expect(cells).toHaveLength(STORYBOARD_LIMITS.defaultCount);
    expect(cells[0].frame).toBe(30);
    expect(cells[0].label).toBe("0:01");
    expect(cells[11].frame).toBe(690);
  });

  it("count with from/to: only that range, clamped inside it", () => {
    const cells = sb.pickStoryboardFrames(sampleDoc(), { count: 4, from: 30, to: 90 });
    expect(cells.map((c) => c.frame)).toEqual([37, 52, 67, 82]);
    // more frames than the range has: floored, inside [from, to), duplicates kept
    const dense = sb.pickStoryboardFrames(sampleDoc(), { count: 5, from: 10, to: 12 });
    expect(dense.map((c) => c.frame)).toEqual([10, 10, 11, 11, 11]);
  });

  it("an empty cut, an empty or inverted range: empty_range", () => {
    expect(codeOf(() => sb.pickStoryboardFrames(emptyDoc(), {}))).toBe("empty_range");
    expect(codeOf(() => sb.pickStoryboardFrames(emptyDoc(), { count: 3 }))).toBe("empty_range");
    expect(codeOf(() => sb.pickStoryboardFrames(sampleDoc(), { count: 3, from: 60, to: 60 }))).toBe("empty_range");
    expect(codeOf(() => sb.pickStoryboardFrames(sampleDoc(), { count: 3, from: 500 }))).toBe("empty_range");
    try {
      sb.pickStoryboardFrames(emptyDoc(), {});
    } catch (err) {
      expect((err as CapabilityError).message).toMatch(/empty/i);
    }
  });

  it("at: the frames asked for, sorted by time, duplicates kept", () => {
    const cells = sb.pickStoryboardFrames(sampleDoc(), { at: [120, 15, 120, 400] });
    expect(cells.map((c) => c.frame)).toEqual([15, 120, 120, 400]);
    expect(cells[0].label).toBe("0:00;15 · “Intro”");
    expect(cells[3].label).toBe("0:13;10"); // past the end: nothing there
    expect(cells[3].clips).toEqual([]);
    expect(codeOf(() => sb.pickStoryboardFrames(sampleDoc(), { at: [1.5] }))).toBe("invalid_input");
  });

  it("per clip: the bottom video track's clips (middle frame or start), named by clip name or media name", () => {
    const doc = sampleDoc();
    doc.clips.push(makeClip({ id: "c_vid", track: "t_v1", start: 180, in: 0, out: 31, media: "m_1" }));
    const media = new Map<string, CutMedia>([["m_1", { id: "m_1", name: "beach.mp4", kind: "video" }]]);
    const mid = sb.pickStoryboardFrames(doc, { per: "clip", media });
    expect(mid.map((c) => c.frame)).toEqual([45, 135, 195]);
    expect(mid.map((c) => c.label)).toEqual(["0:01;15 · “Blue open”", "0:04;15", "0:06;15 · “beach.mp4”"]);
    const start = sb.pickStoryboardFrames(doc, { per: "clip", pick: "start" });
    expect(start.map((c) => c.frame)).toEqual([0, 90, 180]);
    // another track by id
    const v2 = sb.pickStoryboardFrames(doc, { per: "clip", trackId: "t_v2" });
    expect(v2.map((c) => [c.frame, c.label])).toEqual([[45, "0:01;15 · “B-roll”"]]);
    const titles = sb.pickStoryboardFrames(doc, { per: "clip", trackId: "t_o1" });
    expect(titles.map((c) => c.label)).toEqual(["0:03 · “Hello”"]);
    expect(codeOf(() => sb.pickStoryboardFrames(doc, { per: "clip", trackId: "t_nope" }))).toBe("not_found");
    expect(codeOf(() => sb.pickStoryboardFrames(doc, { per: "clip", trackId: "t_a1" }))).toBe("empty_range");
  });

  it("per clip with from/to: clips overlapping the range, their frame clamped into it", () => {
    const cells = sb.pickStoryboardFrames(sampleDoc(), { per: "clip", from: 60, to: 100 });
    expect(cells.map((c) => c.frame)).toEqual([60, 99]);
  });

  it("per scene: middle (or start) frame of each scene, named", () => {
    const cells = sb.pickStoryboardFrames(sampleDoc(), { per: "scene" });
    expect(cells.map((c) => c.frame)).toEqual([37, 120, 172]);
    expect(cells.map((c) => c.label)).toEqual(["0:01;07 · “Intro”", "0:04 · “Body”", "0:05;22"]);
    expect(cells.map((c) => c.scene)).toEqual(["Intro", "Body", null]);
    const starts = sb.pickStoryboardFrames(sampleDoc(), { per: "scene", pick: "start" });
    expect(starts.map((c) => c.frame)).toEqual([0, 75, 165]);
    const late = sb.pickStoryboardFrames(sampleDoc(), { per: "scene", from: 100 });
    expect(late.map((c) => c.frame)).toEqual([120, 172]);
    expect(codeOf(() => sb.pickStoryboardFrames(emptyDoc(), { per: "scene" }))).toBe("empty_range");
  });

  it("per chapter: the span of its scenes", () => {
    const cells = sb.pickStoryboardFrames(sampleDoc(), { per: "chapter" });
    expect(cells.map((c) => [c.frame, c.label])).toEqual([
      [82, "0:02;22 · “One”"],
      [172, "0:05;22 · “Two”"],
    ]);
    expect(sb.pickStoryboardFrames(sampleDoc(), { per: "chapter", pick: "start" }).map((c) => c.frame)).toEqual([0, 165]);
    expect(codeOf(() => sb.pickStoryboardFrames(emptyDoc(), { per: "chapter" }))).toBe("empty_range");
  });

  it("per marker: each marker's frame, sorted by time", () => {
    const cells = sb.pickStoryboardFrames(sampleDoc(), { per: "marker" });
    expect(cells.map((c) => [c.frame, c.label])).toEqual([
      [12, "0:00;12"],
      [150, "0:05 · “Beat”"],
    ]);
    expect(sb.pickStoryboardFrames(sampleDoc(), { per: "marker", to: 100 }).map((c) => c.frame)).toEqual([12]);
    expect(codeOf(() => sb.pickStoryboardFrames(emptyDoc(), { per: "marker" }))).toBe("empty_range");
  });

  it("more than maxCells is refused with a hint to narrow from/to or use count; so is mixing modes", async () => {
    const { STORYBOARD_LIMITS } = await import("../../shared/capabilities/look");
    const doc = emptyDoc();
    for (let i = 0; i < STORYBOARD_LIMITS.maxCells + 2; i++) doc.markers.push({ id: `k_${i}`, frame: i * 10, name: `M${i}` });
    let err: CapabilityError | null = null;
    try {
      sb.pickStoryboardFrames(doc, { per: "marker" });
    } catch (e) {
      err = e as CapabilityError;
    }
    expect(err?.body.code).toBe("invalid_input");
    expect(err?.body.hint).toMatch(/from\/to/);
    expect(err?.body.hint).toMatch(/count/);
    // narrowed: fine
    expect(sb.pickStoryboardFrames(doc, { per: "marker", to: 100 })).toHaveLength(10);
    expect(codeOf(() => sb.pickStoryboardFrames(sampleDoc(), { count: STORYBOARD_LIMITS.maxCells + 1 }))).toBe("invalid_input");
    expect(codeOf(() => sb.pickStoryboardFrames(sampleDoc(), { at: Array.from({ length: STORYBOARD_LIMITS.maxCells + 1 }, (_, i) => i) }))).toBe("invalid_input");
    expect(codeOf(() => sb.pickStoryboardFrames(sampleDoc(), { count: 3, per: "scene" }))).toBe("invalid_input");
  });

  it("hidden tracks do not count as visible clips", () => {
    const doc = sampleDoc();
    doc.tracks.find((t) => t.id === "t_v2")!.hidden = true;
    expect(sb.pickStoryboardFrames(doc, { at: [45] })[0].clips).toEqual(["c_blue", "c_title"]);
  });
});

describe("storyboard cells: every visible layer, transitions named on both sides (FIXES item 4)", () => {
  /** V1: “Sunrise” 0-60 crossfading (15 f) into “Hive” 45-105, which dips (10 f) into a red solid 95-150; V2 logo media 30-70; Titles “Ada Park” 40-80; a hidden track */
  function blendDoc(): { doc: CutDoc; media: Map<string, CutMedia> } {
    const doc = emptyDoc();
    doc.tracks.push({ id: "t_hidden", kind: "overlay", name: "Hidden", muted: false, locked: false, hidden: true });
    doc.clips.push(makeClip({ id: "c_sun", track: "t_v1", start: 0, in: 0, out: 60, generator: { kind: "solid", color: "#ffcc00" }, name: "Sunrise" }));
    doc.clips.push(makeClip({ id: "c_hive", track: "t_v1", start: 45, in: 0, out: 60, generator: { kind: "solid", color: "#00ccff" }, name: "Hive", transition_in: { kind: "crossfade", frames: 15 } }));
    doc.clips.push(makeClip({ id: "c_red", track: "t_v1", start: 95, in: 0, out: 55, generator: { kind: "solid", color: "#ff0000" }, transition_in: { kind: "dip_black", frames: 10 } }));
    doc.clips.push(makeClip({ id: "c_logo", track: "t_v2", start: 30, in: 0, out: 40, media: "m_logo" }));
    doc.clips.push(makeClip({ id: "c_title", track: "t_o1", start: 40, in: 0, out: 40, generator: { kind: "title", text: "Ada Park", subtitle: "Site Lead", align: "lower_third" } }));
    doc.clips.push(makeClip({ id: "c_ghost", track: "t_hidden", start: 0, in: 0, out: 150, generator: { kind: "solid", color: "#ffffff" } }));
    const media = new Map<string, CutMedia>([["m_logo", { id: "m_logo", name: "logo.png", kind: "image", width: 512, height: 512 } as CutMedia]]);
    return { doc, media };
  }

  it("cells[].layers: every drawn layer top first (titles, overlays, both sides of a crossfade), nothing hidden", () => {
    const { doc, media } = blendDoc();
    const [cell] = sb.pickStoryboardFrames(doc, { at: [50], media });
    expect(cell.layers).toEqual([
      { clip: "c_title", name: "Ada Park", track: "t_o1", track_name: "Titles", kind: "title", transition: null },
      { clip: "c_logo", name: "logo.png", track: "t_v2", track_name: "V2", kind: "image", transition: null },
      { clip: "c_hive", name: "Hive", track: "t_v1", track_name: "V1", kind: "solid", transition: { kind: "crossfade", role: "incoming" } },
      { clip: "c_sun", name: "Sunrise", track: "t_v1", track_name: "V1", kind: "solid", transition: { kind: "crossfade", role: "outgoing" } },
    ]);
    expect(cell.clips).toEqual(["c_sun", "c_hive", "c_logo", "c_title"]);
    const [late] = sb.pickStoryboardFrames(doc, { at: [120], media });
    expect(late.layers).toEqual([{ clip: "c_red", name: null, track: "t_v1", track_name: "V1", kind: "solid", transition: null }]);
  });

  it("inside a transition the label names both sides: “A” -> “B” (crossfade) / (dip), also when only one side is drawn", () => {
    const { doc, media } = blendDoc();
    const cells = sb.pickStoryboardFrames(doc, { at: [50, 70, 97, 102], media });
    expect(cells.map((c) => c.label)).toEqual([
      "0:01;20 · “Sunrise” -> “Hive” (crossfade)",
      "0:02;10 · “Ada Park”", // after the blend: the topmost named layer
      "0:03;07 · “Hive” -> “c_red” (dip)", // first half of the dip: only Hive is drawn (darkening)
      "0:03;12 · “Hive” -> “c_red” (dip)",
    ]);
    expect(cells[2].layers?.map((l) => l.clip)).toEqual(["c_hive"]);
    expect(cells[3].layers?.map((l) => [l.clip, l.transition?.role])).toEqual([["c_red", "incoming"]]);
    // per clip keeps the clip's own name
    expect(sb.pickStoryboardFrames(doc, { per: "clip", media }).map((c) => c.label)).toEqual(["0:01 · “Sunrise”", "0:02;15 · “Hive”", "0:04;02"]);
  });
});

describe("storyboard geometry", () => {
  it("cells keep the cut's aspect (even sizes, the renderer's rounding); columns about square, wider for portrait", () => {
    expect(sb.cellSize({ width: 1920, height: 1080 }, 320)).toEqual({ w: 320, h: 180 });
    expect(sb.cellSize({ width: 1080, height: 1920 }, 320)).toEqual({ w: 320, h: 568 });
    expect(sb.cellSize({ width: 1920, height: 1080 }, 321)).toEqual({ w: 320, h: 180 });
    expect(sb.defaultColumns(6, { width: 1920, height: 1080 })).toBe(3);
    expect(sb.defaultColumns(12, { width: 1920, height: 1080 })).toBe(4);
    expect(sb.defaultColumns(48, { width: 1920, height: 1080 })).toBe(7);
    expect(sb.defaultColumns(1, { width: 1920, height: 1080 })).toBe(1);
    expect(sb.defaultColumns(6, { width: 1080, height: 1920 })).toBe(2);
    expect(sb.boardSize(3, 2, { w: 320, h: 180 })).toEqual({ width: 984, height: 378 });
  });
});

/** the average RGB of a rectangle of an image */
function regionColor(t: Tools, image: Buffer, r: { x: number; y: number; w: number; h: number }): [number, number, number] {
  const p = join(work, `region-${Date.now()}-${Math.random().toString(36).slice(2)}.img`);
  writeFileSync(p, image);
  const out = spawnSync(t.ffmpeg, ["-v", "error", "-i", p, "-vf", `crop=${r.w}:${r.h}:${r.x}:${r.y},scale=1:1:flags=area,format=rgb24`, "-f", "rawvideo", "pipe:1"], { timeout: 30_000 });
  if (out.status !== 0) throw new Error(`ffmpeg could not read the image: ${out.stderr}`);
  const b = out.stdout as Buffer;
  return [b[0], b[1], b[2]];
}

function probe(t: Tools, image: Buffer, ext: string): { width: number; height: number; codec: string } {
  const p = join(work, `probe-${Date.now()}.${ext}`);
  writeFileSync(p, image);
  const r = spawnSync(t.ffprobe, ["-v", "error", "-show_entries", "stream=codec_name,width,height", "-of", "json", p], { encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) throw new Error(`ffprobe failed: ${r.stderr}`);
  const s = (JSON.parse(r.stdout) as { streams: { codec_name: string; width: number; height: number }[] }).streams[0];
  return { width: s.width, height: s.height, codec: s.codec_name };
}

const near = (a: number[], b: number[], tol: number) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

describe.skipIf(!DB || !tools)("renderStoryboard (ffmpeg + the renderer, Postgres for a not-ready media row)", () => {
  let db: typeof import("../../server/db");
  const tag = `sb${Date.now().toString(36)}`;
  let cutId = "";
  let mediaId = "";

  beforeAll(async () => {
    const { migrate } = await import("../../server/migrate");
    await migrate({ log: () => {} });
    db = await import("../../server/db");
    const cut = await db.one<{ id: string }>("insert into cuts (name, owner_email) values ($1, $2) returning id", [`storyboard ${tag}`, `ada.${tag}@exowatt.com`]);
    cutId = cut.id;
    // a media row still uploading (store unique to this test: no worker anywhere claims it)
    const m = await db.one<{ id: string }>("insert into media (cut_id, name, kind, mime, status, created_by, store) values ($1, 'late.mp4', 'video', 'video/mp4', 'uploading', $2, $3) returning id", [cutId, `ada.${tag}@exowatt.com`, `test-${tag}`]);
    mediaId = m.id;
  }, 60_000);

  afterAll(async () => {
    sb?.setStoryboardTuningForTests(null);
    if (cutId) await db?.query("delete from cuts where id = $1", [cutId]);
    await db?.closeDb();
  });

  /** the sample doc + a V2 clip using the not-ready media over 150-180 (only the last of 6 cells) */
  const docWithLateMedia = (): CutDoc => {
    const doc = sampleDoc();
    doc.clips.push(makeClip({ id: "c_late", track: "t_v2", start: 150, in: 0, out: 30, media: mediaId }));
    return doc;
  };

  const scratchLeft = () => {
    const root = join(process.env.WORK_DIR!, "tmp");
    return existsSync(root) ? readdirSync(root).filter((n) => n.startsWith(`${process.pid}-storyboard-`)) : [];
  };

  it("draws 6 labelled cells in a 3x2 grid; a cell whose media is still processing is a placeholder and the board still comes back", async () => {
    const doc = docWithLateMedia();
    const cells = sb.pickStoryboardFrames(doc, { count: 6 });
    const attempts: { cellWidth: number; quality: number | null; bytes: number }[] = [];
    sb.setStoryboardTuningForTests({ onAttempt: (a) => attempts.push(a) });
    const t0 = Date.now();
    const board = await sb.renderStoryboard(cutId, doc, cells, {});
    const ms = Date.now() - t0;
    sb.setStoryboardTuningForTests(null);

    // the image: a JPEG (SOI ... EOI) that decodes, sized by the tiling math
    expect(board.mime).toBe("image/jpeg");
    expect(board.image.subarray(0, 2).toString("hex")).toBe("ffd8");
    expect(board.image.subarray(-2).toString("hex")).toBe("ffd9");
    expect(board.bytes).toBe(board.image.length);
    expect([board.columns, board.rows]).toEqual([3, 2]);
    // each frame has its label strip below it (44 px for a 320 px cell: room for two lines)
    expect(sb.labelStrip(320)).toEqual({ size: 14.4, height: 44, lines: 2 });
    expect({ width: board.width, height: board.height }).toEqual(sb.boardSize(3, 2, { w: 320, h: 180 }, 44));
    expect(probe(tools!, board.image, "jpg")).toEqual({ width: 984, height: 466, codec: "mjpeg" });
    expect(attempts).toHaveLength(1); // small enough at the first quality

    // every cell is reported; only the last failed, with a readable reason
    expect(board.cells.map((c) => c.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(board.cells.map((c) => c.tc)).toEqual(["0:00;15", "0:01;15", "0:02;15", "0:03;15", "0:04;15", "0:05;15"]);
    expect(board.cells.slice(0, 5).every((c) => c.error === null)).toBe(true);
    expect(board.cells[5].error).toMatch(/still processing/);
    expect(board.cells[5].clips).toEqual(["c_green", "c_late"]);

    // the cells show what is there: blue under the label in cell 0, green in cell 4, dark placeholder in cell 5
    const { padding, margin } = sb.STORYBOARD_GRID;
    const at = (i: number) => ({ x: margin + (i % 3) * (320 + padding), y: margin + Math.floor(i / 3) * (180 + 44 + padding) });
    const strip = (i: number) => ({ x: at(i).x + 8, y: at(i).y + 150, w: 300, h: 24 });
    expect(near(regionColor(tools!, board.image, strip(0)), [0x2b, 0x5f, 0xd9], 12)).toBe(true);
    expect(near(regionColor(tools!, board.image, { ...strip(4), x: strip(4).x + 140, w: 160 }), [0x2f, 0x9e, 0x5b], 12)).toBe(true);
    expect(near(regionColor(tools!, board.image, strip(5)), [0x15, 0x17, 0x1c], 8)).toBe(true);
    // the picture is bare (the top centre of the blue cell stays blue: a label never hides a top title) ...
    expect(near(regionColor(tools!, board.image, { x: at(0).x + 140, y: at(0).y + 8, w: 40, h: 12 }), [0x2b, 0x5f, 0xd9], 12)).toBe(true);
    // ... and the label is in the strip below it: the band's colour with light text on its left (one line, centred)
    expect(near(regionColor(tools!, board.image, { x: at(0).x + 280, y: at(0).y + 184, w: 30, h: 36 }), [0x1b, 0x1e, 0x24], 10)).toBe(true);
    const text = regionColor(tools!, board.image, { x: at(0).x + 6, y: at(0).y + 194, w: 50, h: 16 });
    expect(text[0]).toBeGreaterThan(0x1b + 25);
    // the padding between cells is the grid colour, not orange or anything else
    expect(near(regionColor(tools!, board.image, { x: at(1).x - padding + 1, y: margin + 20, w: padding - 2, h: 140 }), [0x0f, 0x11, 0x15], 8)).toBe(true);

    expect(scratchLeft()).toEqual([]);
    if (process.env.STORYBOARD_SAMPLE) {
      mkdirSync(dirname(process.env.STORYBOARD_SAMPLE), { recursive: true });
      writeFileSync(process.env.STORYBOARD_SAMPLE, board.image);
    }
    console.log(`[storyboard test] 6 cells in ${ms} ms, ${board.bytes} B`);
  }, 60_000);

  it("labels: false leaves the frames bare; explicit columns and cell width; PNG output", async () => {
    const doc = sampleDoc();
    const cells = sb.pickStoryboardFrames(doc, { at: [15, 120] });
    const board = await sb.renderStoryboard(cutId, doc, cells, { labels: false, columns: 1, cellWidth: 200, format: "png" });
    expect(board.mime).toBe("image/png");
    expect(board.image.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect([board.columns, board.rows]).toEqual([1, 2]);
    expect({ width: board.width, height: board.height }).toEqual(sb.boardSize(1, 2, { w: 200, h: 112 }));
    expect(probe(tools!, board.image, "png")).toEqual({ width: board.width, height: board.height, codec: "png" });
    // no label box: the top centre of the blue cell stays blue
    expect(near(regionColor(tools!, board.image, { x: 6 + 80, y: 6 + 8, w: 40, h: 10 }), [0x2b, 0x5f, 0xd9], 12)).toBe(true);
    // explicit columns never exceed the cells
    const wide = await sb.renderStoryboard(cutId, doc, cells, { labels: false, columns: 8 });
    expect([wide.columns, wide.rows]).toEqual([2, 1]);
  }, 60_000);

  it("the long side stays within maxSide: the cell width shrinks", async () => {
    const { STORYBOARD_LIMITS } = await import("../../shared/capabilities/look");
    const doc = sampleDoc();
    const cells = sb.pickStoryboardFrames(doc, { count: 12 });
    const board = await sb.renderStoryboard(cutId, doc, cells, { labels: false, columns: 12, cellWidth: 640 });
    expect(board.width).toBeLessThanOrEqual(STORYBOARD_LIMITS.maxSide);
    expect(board.width).toBeGreaterThan(STORYBOARD_LIMITS.maxSide - 12 * 2 - 12);
    expect(probe(tools!, board.image, "jpg").width).toBe(board.width);
  }, 60_000);

  it("over maxBytes: the JPEG quality steps down first, then the cell width", async () => {
    const doc = sampleDoc();
    const cells = sb.pickStoryboardFrames(doc, { count: 6 });
    const full = await sb.renderStoryboard(cutId, doc, cells, {});
    const attempts: { cellWidth: number; quality: number | null; bytes: number }[] = [];
    sb.setStoryboardTuningForTests({ maxBytes: Math.floor(full.bytes * 0.7), onAttempt: (a) => attempts.push(a) });
    const smaller = await sb.renderStoryboard(cutId, doc, cells, {});
    expect(smaller.bytes).toBeLessThanOrEqual(Math.floor(full.bytes * 0.7));
    expect(attempts.length).toBeGreaterThan(1);
    expect(attempts.every((a) => a.cellWidth === 320)).toBe(true); // quality alone was enough
    expect(attempts.map((a) => a.quality)).toEqual([3, 5, 8, 12, 18, 25, 31].slice(0, attempts.length));
    expect({ width: smaller.width, height: smaller.height }).toEqual({ width: full.width, height: full.height });

    // impossible: too_large, after every quality at every cell width down to the smallest
    attempts.length = 0;
    sb.setStoryboardTuningForTests({ maxBytes: 200 });
    await expect(sb.renderStoryboard(cutId, doc, cells, {})).rejects.toMatchObject({ body: { code: "too_large" } });
    const widths = [...new Set(attempts.map((a) => a.cellWidth))];
    expect(widths[0]).toBe(320);
    expect(widths.at(-1)).toBeLessThan(64);
    expect(widths).toEqual([...widths].sort((a, b) => b - a));

    // a cap no quality meets at 320 px: the cell width shrinks too, and the image is smaller
    const worstAt320 = attempts.find((a) => a.cellWidth === 320 && a.quality === 31)!.bytes;
    attempts.length = 0;
    sb.setStoryboardTuningForTests({ maxBytes: Math.floor(worstAt320 * 0.9) });
    const tiny = await sb.renderStoryboard(cutId, doc, cells, {});
    expect(attempts.filter((a) => a.cellWidth === 320)).toHaveLength(7);
    expect(attempts.at(-1)!.cellWidth).toBeLessThan(320);
    expect(tiny.bytes).toBeLessThanOrEqual(Math.floor(worstAt320 * 0.9));
    expect(tiny.width).toBeLessThan(full.width);
    expect(probe(tools!, tiny.image, "jpg")).toMatchObject({ width: tiny.width, height: tiny.height });
    sb.setStoryboardTuningForTests(null);
    expect(scratchLeft()).toEqual([]);
  }, 90_000);

  it("the wall clock: cells not drawn in time are placeholders, the board still comes back", async () => {
    const doc = sampleDoc();
    doc.clips[0] = { ...doc.clips[0], generator: { kind: "solid", color: "#2B5FDA" } }; // not cached by the earlier tests
    const cells = sb.pickStoryboardFrames(doc, { count: 4 });
    sb.setStoryboardTuningForTests({ timeoutMs: 1 });
    const board = await sb.renderStoryboard(cutId, doc, cells, {});
    sb.setStoryboardTuningForTests(null);
    expect(board.cells.every((c) => /limit/.test(c.error ?? ""))).toBe(true);
    expect([board.columns, board.rows]).toEqual([2, 2]);
    expect(near(regionColor(tools!, board.image, { x: 10, y: 10, w: 300, h: 160 }), [0x15, 0x17, 0x1c], 8)).toBe(true);
  }, 60_000);

  it("a cancel stops it (before and while drawing) and leaves no scratch", async () => {
    const doc = sampleDoc();
    const cells = sb.pickStoryboardFrames(doc, { count: 8 });
    const before = new AbortController();
    before.abort();
    await expect(sb.renderStoryboard(cutId, doc, cells, { signal: before.signal })).rejects.toThrow();
    const during = new AbortController();
    doc.background = "#010203"; // a fresh cache key, so it really draws
    const p = sb.renderStoryboard(cutId, doc, cells, { signal: during.signal });
    setTimeout(() => during.abort(), 50);
    await expect(p).rejects.toThrow();
    expect(scratchLeft()).toEqual([]);
  }, 60_000);

  it("refuses no cells and more than maxCells", async () => {
    await expect(sb.renderStoryboard(cutId, sampleDoc(), [], {})).rejects.toMatchObject({ body: { code: "empty_range" } });
    const many = Array.from({ length: 49 }, (_, i) => ({ frame: i, label: String(i), clips: [], scene: null }));
    await expect(sb.renderStoryboard(cutId, sampleDoc(), many, {})).rejects.toMatchObject({ body: { code: "invalid_input" } });
  });
});
