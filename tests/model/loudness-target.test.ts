/**
 * cut-lite (0.4.1): the master loudness target, `doc.loudness {lufs, true_peak_db}`: the model's
 * rule, the Y.Doc round trip, the set_sequence op, `ocl edit set-sequence --loudness/--true-peak`
 * and what `cut_get` / the timeline text say. The renderer side: renderer/tests/test_master.py.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { exampleOp } from "../../cli/edit";
import { loudness as loudnessCell } from "../../cli/present";
import { applyBatch, type BatchResult, type OpsContext } from "../../server/agent/ops";
import { timelineText } from "../../server/agent/timeline";
import { OP_SCHEMAS } from "../../shared/capabilities/ops";
import { applyOps, diffDocs, invertOps, validateDoc, type CutDoc } from "../../shared/model";
import { changeReport } from "../../shared/model/changes";
import { levelsLabel, loudnessLabel, sequenceLoudness } from "../../shared/model/loudness";
import { initYDoc, ydocToCutDoc } from "../../shared/ydoc";
import { clip, doc } from "./helpers";

const ctx: OpsContext = { media: new Map(), mediaKnown: false, playhead: 0 };
const one = () => doc([clip({ id: "c_a", start: 0 })]);

function ok(r: BatchResult): Extract<BatchResult, { ok: true }> {
  if (!r.ok) throw new Error(`batch failed: ${JSON.stringify(r.errors)}`);
  expect(validateDoc(r.doc).ok).toBe(true);
  return r;
}
function fail(r: BatchResult) {
  if (r.ok) throw new Error(`expected a failure, got: ${r.summary}`);
  return r.errors[0];
}
const withLoudness = (l: unknown): CutDoc => ({ ...one(), loudness: l }) as CutDoc;

describe("doc.loudness: the rule", () => {
  it("is optional, null, or {lufs -30..-8, true_peak_db -9..0}", () => {
    expect(validateDoc(one()).ok).toBe(true);
    expect(validateDoc(withLoudness(null)).ok).toBe(true);
    expect(validateDoc(withLoudness({ lufs: -14 })).ok).toBe(true);
    expect(validateDoc(withLoudness({ lufs: -14, true_peak_db: -1 })).ok).toBe(true);
    expect(validateDoc(withLoudness({ lufs: -30, true_peak_db: -9, future: 1 })).ok).toBe(true);
    const bad: [unknown, RegExp][] = [
      [{ lufs: -7 }, /loudness\.lufs/],
      [{ lufs: -31 }, /loudness\.lufs/],
      [{}, /loudness\.lufs/],
      [{ lufs: "-14" }, /loudness\.lufs/],
      [{ lufs: -14, true_peak_db: 0.5 }, /true_peak_db/],
      [{ lufs: -14, true_peak_db: -10 }, /true_peak_db/],
      ["loud", /object/],
      [[-14], /object/],
    ];
    for (const [l, re] of bad) {
      const r = validateDoc(withLoudness(l));
      expect(r.ok, JSON.stringify(l)).toBe(false);
      expect(r.errors.map((e) => `${e.path} ${e.message}`).join(" | ")).toMatch(re);
    }
  });

  it("reads with the default ceiling; off when absent or null", () => {
    expect(sequenceLoudness(one())).toBeNull();
    expect(sequenceLoudness(withLoudness(null))).toBeNull();
    expect(sequenceLoudness(withLoudness({ lufs: -14 }))).toEqual({ lufs: -14, true_peak_db: -1 });
    expect(loudnessLabel(withLoudness({ lufs: -16, true_peak_db: -1.5 }))).toBe("-16 LUFS, true peak ≤ -1.5 dBTP");
    expect(loudnessLabel(one())).toBeNull();
  });

  it("round-trips through the Y.Doc in canonical order, and stays absent when off", () => {
    const y = new Y.Doc();
    initYDoc(y, withLoudness({ lufs: -14, true_peak_db: -1 }));
    const back = ydocToCutDoc(y);
    expect(back.loudness).toEqual({ lufs: -14, true_peak_db: -1 });
    expect(Object.keys(back).indexOf("loudness")).toBe(Object.keys(back).indexOf("background") + 1);
    const y2 = new Y.Doc();
    initYDoc(y2, one());
    expect("loudness" in ydocToCutDoc(y2)).toBe(false);
  });
});

describe("set_sequence loudness_lufs / true_peak_db", () => {
  it("sets the target (default ceiling -1), changes one part, and turns it off with null", () => {
    let r = ok(applyBatch(one(), [{ op: "set_sequence", loudness_lufs: -14 }], ctx));
    expect(r.doc.loudness).toEqual({ lufs: -14, true_peak_db: -1 });
    expect(r.summary).toBe("set the master loudness to -14 LUFS, true peak ≤ -1 dBTP (every export masters its mix to it)");
    r = ok(applyBatch(r.doc, [{ op: "set_sequence", true_peak_db: -2 }], ctx));
    expect(r.doc.loudness).toEqual({ lufs: -14, true_peak_db: -2 });
    r = ok(applyBatch(r.doc, [{ op: "set_sequence", loudness_lufs: -16 }], ctx));
    expect(r.doc.loudness).toEqual({ lufs: -16, true_peak_db: -2 }); // the ceiling stays
    expect(ok(applyBatch(r.doc, [{ op: "set_sequence", loudness_lufs: -16 }], ctx)).summary).toBe("left the sequence settings as they were");
    const off = ok(applyBatch(r.doc, [{ op: "set_sequence", loudness_lufs: null }], ctx));
    expect("loudness" in off.doc).toBe(false);
    expect(off.summary).toMatch(/turned the master loudness target off/);
    expect(ok(applyBatch(one(), [{ op: "set_sequence", loudness_lufs: null }], ctx)).summary).toBe("left the sequence settings as they were");
  });

  it("goes with the other settings in one op and is undoable", () => {
    const base = one();
    const r = ok(applyBatch(base, [{ op: "set_sequence", background: "#101010", loudness_lufs: -14, true_peak_db: -1 }], ctx));
    expect(r.doc).toMatchObject({ background: "#101010", loudness: { lufs: -14, true_peak_db: -1 } });
    expect(r.summary).toBe("set the sequence to background #101010 and set the master loudness to -14 LUFS, true peak ≤ -1 dBTP (every export masters its mix to it)");
    expect(changeReport(base, r.doc).text.join("\n")).toMatch(/loudness/);
    const ops = diffDocs(base, r.doc);
    expect(applyOps(r.doc, invertOps(ops))).toEqual(base);
  });

  it("refuses a ceiling without a target, and out-of-range values", () => {
    expect(fail(applyBatch(one(), [{ op: "set_sequence", true_peak_db: -1 }], ctx)).message).toMatch(/give loudness_lufs too/);
    expect(fail(applyBatch(withLoudness({ lufs: -14 }), [{ op: "set_sequence", loudness_lufs: null, true_peak_db: -1 }], ctx)).message).toMatch(/goes with a loudness target/);
    expect(applyBatch(one(), [{ op: "set_sequence", loudness_lufs: -5 }], ctx).ok).toBe(false);
    expect(applyBatch(one(), [{ op: "set_sequence", loudness_lufs: -14, true_peak_db: 1 }], ctx).ok).toBe(false);
  });

  it("the timeline text says it; levels show the true peak", () => {
    expect(timelineText(withLoudness({ lufs: -14, true_peak_db: -1 }), {})).toMatch(/master loudness -14 LUFS, true peak ≤ -1 dBTP/);
    expect(timelineText(one(), {})).not.toMatch(/master loudness/);
    expect(levelsLabel({ lufs: -14, peak_db: -1.6, mean_db: -18, true_peak_db: -1.2 })).toBe("-14.0 LUFS, true peak -1.2 dBTP, peak -1.6 dBFS, mean -18.0 dB");
    expect(loudnessCell({ lufs: -14.04, peak_db: -1.6, mean_db: -18, true_peak_db: -1.2 })).toBe("-14.0 LUFS, true peak -1.2 dBTP, peak -1.6 dB");
    expect(loudnessCell({ lufs: -14.04, peak_db: -1.6, mean_db: -18 })).toBe("-14.0 LUFS, peak -1.6 dB");
  });
});

describe("ocl edit set-sequence --loudness / --true-peak / --no-loudness", () => {
  it("builds the op", async () => {
    expect(await exampleOp("ocl edit set-sequence --loudness -14 --true-peak -1")).toEqual({ op: "set_sequence", loudness_lufs: -14, true_peak_db: -1 });
    expect(await exampleOp("ocl edit set-sequence --loudness-lufs -16")).toEqual({ op: "set_sequence", loudness_lufs: -16 });
    expect(await exampleOp("ocl edit set-sequence --no-loudness")).toEqual({ op: "set_sequence", loudness_lufs: null });
    const op = await exampleOp("ocl edit set-sequence --loudness -14 --true-peak -1");
    expect(OP_SCHEMAS.set_sequence.safeParse(op).success).toBe(true);
    await expect(exampleOp("ocl edit set-sequence --loudness -5")).resolves.toSatisfy((o: unknown) => !OP_SCHEMAS.set_sequence.safeParse(o).success);
  });
});
