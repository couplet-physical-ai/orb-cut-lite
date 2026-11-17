// The one progress formatter (A3 §3.3): bytes / frames / files / permille, percent, elapsed,
// steps, ETA (EWMA, shown late, hidden when it balloons), and the " · " joins.
import { describe, expect, it } from "vitest";
import { ETA_MIN_MS, EtaEstimator, formatBytes, formatBytesOf, formatCount, formatElapsed, formatEta, formatPercent, formatStep, joinParts, progressLine } from "../../web/cut/lib/progress";

describe("progress formats (§3.3)", () => {
  it("bytes use the unit of the total, one decimal under 10", () => {
    expect(formatBytesOf(48_000_000, 280_000_000)).toBe("48 of 280 MB");
    expect(formatBytesOf(1_200_000_000, 2_100_000_000)).toBe("1.2 of 2.1 GB");
    expect(formatBytesOf(412_000_000, 2_100_000_000)).toBe("0.4 of 2.1 GB");
    expect(formatBytesOf(0, 950_000)).toBe("0.0 of 950 KB");
    expect(formatBytes(9_949_999)).toBe("9.9 MB");
    expect(formatBytes(9_950_000)).toBe("10 MB");
    expect(formatBytes(512)).toBe("512 B");
  });

  it("frames, files, permille", () => {
    expect(formatCount({ done: 270, total: 900, unit: "frames" })).toBe("270 of 900 frames");
    expect(formatCount({ done: 2, total: 5, unit: "files" })).toBe("2 of 5");
    // OPEN-NEEDS 3: a count of things done never rounds up (2.5 files are 2 done, not 3)
    expect(formatCount({ done: 2.5, total: 3, unit: "files" })).toBe("2 of 3");
    expect(formatCount({ done: 2.999, total: 3, unit: "files" })).toBe("2 of 3");
    expect(formatCount({ done: 899.6, total: 900, unit: "frames" })).toBe("899 of 900 frames");
    expect(formatCount({ done: 1.5, total: null, unit: "files" })).toBe("1 done");
    expect(progressLine("Downloading media", { done: 2.5, total: 3, unit: "files" }, { mode: "pill" })).toBe("Downloading media · 2 of 3 · 83%");
    expect(progressLine("Getting media", { done: 1, total: 2, unit: "bytes" }, { mode: "detail" }, { done: 1.5, total: 3 })).toBe("Getting media · 1 of 3 · 1 of 2 B · 50%");
    expect(formatCount({ done: 300, total: 1000, unit: "permille" })).toBeNull();
    expect(formatCount({ done: 1_500_000, total: null, unit: "bytes" })).toBe("1.5 MB");
    expect(formatCount({ done: 0, total: null, unit: "bytes" })).toBeNull();
  });

  it("percent is an integer, only with a known total", () => {
    expect(formatPercent({ done: 270, total: 900 })).toBe("30%");
    expect(formatPercent({ done: 899, total: 900 })).toBe("99%");
    expect(formatPercent({ done: 1, total: null })).toBeNull();
    expect(formatPercent({ done: 1, total: 0 })).toBeNull();
  });

  it("elapsed and steps", () => {
    expect(formatElapsed(12_400)).toBe("12 s");
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(3_723_000)).toBe("1:02:03");
    expect(formatStep({ step: 2, steps: 4 })).toBe("Step 2 of 4");
    expect(formatStep({})).toBeNull();
  });

  it("ETA rounds to 10 s under a minute, whole minutes above", () => {
    expect(formatEta(3)).toBe("almost done");
    expect(formatEta(14)).toBe("about 10 s left");
    expect(formatEta(23)).toBe("about 20 s left");
    expect(formatEta(59)).toBe("about 60 s left");
    expect(formatEta(90)).toBe("about 2 min left");
    expect(formatEta(3600 * 1.5)).toBe("about 1 h 30 min left");
    expect(formatEta(null)).toBeNull();
    expect(formatEta(-1)).toBeNull();
  });

  it("joins with explicit spaces around the middle dot", () => {
    expect(joinParts("Publishing", "final", null, "", "20%")).toBe("Publishing · final · 20%");
    expect(joinParts()).toBe("");
  });

  it("builds pill and detail lines", () => {
    const p = { done: 412_000_000, total: 2_100_000_000, unit: "bytes" as const, etaS: 70 };
    expect(progressLine("Downloading media", p, { mode: "pill" }, { done: 2, total: 5 })).toBe("Downloading media · 2 of 5 · 19%");
    expect(progressLine("Downloading media", p, { mode: "detail" }, { done: 2, total: 5 })).toBe("Downloading media · 2 of 5 · 0.4 of 2.1 GB · 19% · about 1 min left");
    const r = { done: 270, total: 900, unit: "frames" as const, step: 2, steps: 4, etaS: 65 };
    expect(progressLine("Rendering", r, { mode: "pill" })).toBe("Rendering · step 2 of 4 · 30%");
    expect(progressLine("Rendering", r)).toBe("Step 2 of 4 · Rendering · 270 of 900 frames · 30% · about 1 min left");
    // no total: elapsed instead of percent
    expect(progressLine("Mixing audio", { done: 0, total: null, unit: "permille" }, { mode: "pill", elapsedMs: 12_000 })).toBe("Mixing audio · 12 s");
  });
});

describe("EtaEstimator", () => {
  it("says nothing before 3 s and 3 %, then estimates from an EWMA of throughput", () => {
    const e = new EtaEstimator();
    expect(e.update(0, 1000, 0)).toBeNull();
    expect(e.update(20, 1000, 1000)).toBeNull(); // 2 %, 1 s
    expect(e.update(40, 1000, 2000)).toBeNull(); // 4 % but under 3 s
    const eta = e.update(60, 1000, ETA_MIN_MS);
    expect(eta).not.toBeNull();
    // 20 units/s so far: 940 left ≈ 47 s
    expect(eta!).toBeCloseTo(47, 0);
    // a faster stretch pulls the EWMA up (α = 0.3): the ETA shrinks
    const next = e.update(160, 1000, 4000);
    expect(next!).toBeLessThan(eta!);
  });

  it("hides an estimate that grew by more than half (a total that jumps), and when done", () => {
    const e = new EtaEstimator();
    e.update(0, 100, 0);
    const first = e.update(50, 100, 4000); // 12.5/s → 4 s left
    expect(first).toBeCloseTo(4, 1);
    // the total turns out much bigger (a pull learns the file sizes): the ETA balloons → hidden once
    expect(e.update(60, 1000, 5000)).toBeNull();
    // the next update is measured against the ballooned one: shown again
    expect(e.update(70, 1000, 6000)).not.toBeNull();
    expect(e.update(1000, 1000, 7000)).toBeNull();
  });

  it("has no estimate without a total", () => {
    const e = new EtaEstimator();
    e.update(0, null, 0);
    expect(e.update(500, null, 5000)).toBeNull();
    e.reset();
    expect(e.etaS).toBeNull();
  });
});
