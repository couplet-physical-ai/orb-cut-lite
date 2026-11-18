/**
 * Storyboard IMAGE labels (POLISH item 11): the strip under each frame has room for two lines
 * (`labelStrip`), a long label is drawn without media file extensions (`imageLabel`) and wraps
 * instead of ending in "(...", the board size math stays consistent with the taller strip
 * (`fitCellWidth` / `boardSize` under `maxSide`), and `cells[].label` stays complete. The drawing
 * part renders a real board (ffmpeg + the renderer; solid clips only, so no Postgres) and checks
 * the strip's text rows; it skips without python >= 3.11 / ffmpeg. STORYBOARD_LABEL_SAMPLE=path
 * keeps the board image.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STORYBOARD_LIMITS } from "../../shared/capabilities/look";
import { emptyDoc, makeClip } from "../../shared/model/doc";
import type { CutDoc } from "../../shared/model/types";
import { findTools, type Tools } from "../fixtures/media/make";

const tools = findTools();
const work = mkdtempSync(join(tmpdir(), "ocl-storyboard-labels-test-"));
process.env.WORK_DIR = join(work, "work");
if (tools) process.env.OCL_PYTHON = tools.python;

type Sb = typeof import("../../server/render/storyboard");
let sb: Sb;

beforeAll(async () => {
  sb = await import("../../server/render/storyboard");
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("imageLabel: the image drops media file extensions (the JSON label keeps them)", () => {
  it("strips a known media extension at the end of every quoted name", () => {
    expect(sb.imageLabel("0:06;22 · “sunrise.mp4” -> “layout-robot.mp4” (crossfade)")).toBe("0:06;22 · “sunrise” -> “layout-robot” (crossfade)");
    expect(sb.imageLabel("0:02 · “IMG_2231.MOV”")).toBe("0:02 · “IMG_2231”");
    expect(sb.imageLabel("0:02 · “music.wav”")).toBe("0:02 · “music”");
    expect(sb.imageLabel("0:02 · “logo.png” -> “drone.webm” (dip)")).toBe("0:02 · “logo” -> “drone” (dip)");
    expect(sb.imageLabel("0:02 · “a.b.jpeg”")).toBe("0:02 · “a.b”");
  });

  it("keeps anything that is not a media extension at the end of a name", () => {
    for (const keep of ["0:02", "0:02 · “Intro”", "0:02 · “v2.0”", "0:02 · “notes.txt”", "0:02 · “.mp4”", "0:02 · “clip.mp4 copy”", "0:02 · “Arrival” and sunrise.mp4"])
      expect(sb.imageLabel(keep)).toBe(keep);
  });

  it("is idempotent and leaves the picked cells' labels alone", () => {
    const once = sb.imageLabel("0:06;22 · “sunrise.mp4” -> “layout-robot.mp4” (crossfade)");
    expect(sb.imageLabel(once)).toBe(once);
    const cells = sb.pickStoryboardFrames(blendDoc(), { at: [55] });
    expect(cells[0].label).toBe("0:01;25 · “sunrise.mp4” -> “layout-robot.mp4” (crossfade)");
  });
});

describe("labelStrip: room for two lines, the board math with it", () => {
  it("is two lines of text tall for every cell width (and not three)", () => {
    expect(sb.STORYBOARD_LABEL_LINES).toBe(2);
    expect(sb.labelStrip(320)).toEqual({ size: 14.4, height: 44, lines: 2 });
    expect(sb.labelStrip(96)).toEqual({ size: 11, height: 34, lines: 2 });
    expect(sb.labelStrip(640)).toEqual({ size: 22, height: 68, lines: 2 });
    for (let w = 32; w <= 700; w += 2) {
      const { size, height, lines } = sb.labelStrip(w);
      expect(height % 2).toBe(0);
      // renderer/cutrender/labels.py fit_lines: floor((h - 0.4 size) / (1.22 size)) lines fit
      expect(Math.floor((height - 0.4 * size) / (1.22 * size))).toBe(lines);
    }
  });

  it("fitCellWidth keeps the board (frames + two-line strips) inside maxSide, and only shrinks when it must", () => {
    const { maxSide, maxCells, cellWidth } = STORYBOARD_LIMITS;
    const land = { width: 1920, height: 1080 };
    const port = { width: 1080, height: 1920 };
    for (const doc of [land, port]) {
      for (const columns of [1, 2, 4, 7, 12]) {
        const rows = Math.ceil(maxCells / columns);
        const w = sb.fitCellWidth(doc, cellWidth.max, columns, rows, maxSide, true);
        const cell = sb.cellSize(doc, w);
        const board = sb.boardSize(columns, rows, cell, sb.labelStrip(w).height);
        if (w > 32) {
          expect(Math.max(board.width, board.height)).toBeLessThanOrEqual(maxSide);
          // two px wider would not fit: the largest that does
          const wider = sb.boardSize(columns, rows, sb.cellSize(doc, w + 2), sb.labelStrip(w + 2).height);
          if (w < cellWidth.max) expect(Math.max(wider.width, wider.height)).toBeGreaterThan(maxSide);
        }
        // without labels there is no strip, so the cell is never narrower
        expect(sb.fitCellWidth(doc, cellWidth.max, columns, rows, maxSide, false)).toBeGreaterThanOrEqual(w);
      }
    }
    // a 3x2 board of 320 px cells is far from the limit: untouched
    expect(sb.fitCellWidth(land, 320, 3, 2, maxSide, true)).toBe(320);
    expect(sb.boardSize(3, 2, sb.cellSize(land, 320), sb.labelStrip(320).height)).toEqual({ width: 984, height: 466 });
  });
});

/** 30 fps 1920x1080: “sunrise.mp4” 0-60 crossfading (15 f) into “layout-robot.mp4” 45-135; “Arrival” scene 90-135 */
function blendDoc(): CutDoc {
  const doc = emptyDoc();
  doc.clips.push(makeClip({ id: "c_sun", track: "t_v1", start: 0, in: 0, out: 60, generator: { kind: "solid", color: "#C9A227" }, name: "sunrise.mp4" }));
  doc.clips.push(makeClip({ id: "c_robot", track: "t_v1", start: 45, in: 0, out: 90, generator: { kind: "solid", color: "#2B5FD9" }, name: "layout-robot.mp4", transition_in: { kind: "crossfade", frames: 15 } }));
  doc.clips.push(makeClip({ id: "c_long", track: "t_v2", start: 120, in: 0, out: 15, generator: { kind: "solid", color: "#2F9E5B" }, name: "an extremely long clip name that keeps going well past two lines of any strip.mov" }));
  doc.scenes.push({ id: "s_arr", name: "Arrival", start: 90, end: 120, color: "#5B8DEF" });
  return doc;
}

/** the brightest value (max of R, G, B) of each pixel row of a rectangle of an image */
function rowPeaks(t: Tools, image: Buffer, r: { x: number; y: number; w: number; h: number }): number[] {
  const p = join(work, `rows-${Date.now()}-${Math.random().toString(36).slice(2)}.img`);
  writeFileSync(p, image);
  const out = spawnSync(t.ffmpeg, ["-v", "error", "-i", p, "-vf", `crop=${r.w}:${r.h}:${r.x}:${r.y},format=rgb24`, "-f", "rawvideo", "pipe:1"], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(`ffmpeg could not read the image: ${out.stderr}`);
  const b = out.stdout as Buffer;
  return Array.from({ length: r.h }, (_, y) => {
    let m = 0;
    for (let i = y * r.w * 3; i < (y + 1) * r.w * 3; i++) m = Math.max(m, b[i]);
    return m;
  });
}

describe.skipIf(!tools)("the drawn strips (ffmpeg + the renderer)", () => {
  it("a long transition label wraps to two lines, without extensions; a short one is one centred line", async () => {
    const doc = blendDoc();
    // 55: inside the crossfade; 100: the Arrival scene (short); 127: the very long name
    const cells = sb.pickStoryboardFrames(doc, { at: [55, 100, 127] });
    expect(cells.map((c) => c.label)).toEqual([
      "0:01;25 · “sunrise.mp4” -> “layout-robot.mp4” (crossfade)",
      "0:03;10 · “Arrival”",
      "0:04;07 · “an extremely long clip name that ke…”",
    ]);
    const ID = "00000000-0000-4000-8000-000000000000";
    const { padding, margin } = sb.STORYBOARD_GRID;
    /** the label strip of each cell: its first and last rows with text (null: no text) */
    const inkRows = async (cellWidth: number, sample: string) => {
      const board = await sb.renderStoryboard(ID, doc, cells, { columns: 3, format: "png", cellWidth });
      if (process.env.STORYBOARD_LABEL_SAMPLE) {
        const path = process.env.STORYBOARD_LABEL_SAMPLE.replace(/(\.png)?$/, `-${sample}.png`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, board.image);
      }
      expect(board.cells.every((c) => c.error === null)).toBe(true);
      // the JSON labels are complete (extensions and all)
      expect(board.cells.map((c) => c.label)).toEqual(cells.map((c) => c.label));
      const strip = sb.labelStrip(cellWidth);
      const cell = sb.cellSize(doc, cellWidth);
      expect({ width: board.width, height: board.height }).toEqual(sb.boardSize(3, 1, cell, strip.height));
      return {
        size: strip.size,
        height: strip.height,
        cells: [0, 1, 2].map((i) => {
          const peaks = rowPeaks(tools!, board.image, { x: margin + i * (cell.w + padding) + 2, y: margin + cell.h, w: cell.w - 4, h: strip.height });
          const ink = peaks.map((v, y) => (v > 120 ? y : -1)).filter((y) => y >= 0); // light text on the dark band
          return ink.length ? { first: ink[0], last: ink[ink.length - 1] } : null;
        }),
      };
    };
    const lines = (r: { first: number; last: number } | null, size: number) => (r ? (r.last - r.first > 1.5 * size ? 2 : 1) : 0);

    // 320 px cells: the transition label is too long for one line with “.mp4”, so the image drops the
    // extensions and it fits ONE line (as do the others)
    const wide = await inkRows(320, "320");
    expect(wide.cells.map((r) => lines(r, wide.size))).toEqual([1, 1, 1]);
    // 200 px cells: the transition label wraps to two lines (no "(..." cut), the short one stays one
    const narrow = await inkRows(200, "200");
    expect(narrow.cells.map((r) => lines(r, narrow.size))).toEqual([2, 1, 2]);
    // a single line is centred in the strip; two lines fill it, inside it
    for (const b of [wide, narrow]) {
      const one = b.cells[1]!;
      expect(Math.abs((one.first + one.last) / 2 - b.height / 2)).toBeLessThan(b.size * 0.4);
      for (const r of b.cells) expect(r!.first > 0 && r!.last < b.height - 1).toBe(true);
    }
  }, 60_000);
});
