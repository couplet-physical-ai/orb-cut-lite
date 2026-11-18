/**
 * The time grammar (shared/capabilities/time.ts): every TIME_EXAMPLES vector, the refusals with
 * their hint, and the round trip every output relies on: parseTime(timeLabel(f)) === f.
 */
import { describe, expect, it } from "vitest";
import { CapabilityError } from "../../shared/capabilities/errors";
import { parseTime, SIGNED_HELP, TIME_EXAMPLES, TIME_HELP, timeLabel } from "../../shared/capabilities/time";

function refusal(fn: () => unknown): CapabilityError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CapabilityError);
    return err as CapabilityError;
  }
  throw new Error("expected a bad_time refusal");
}

describe("parseTime", () => {
  for (const ex of TIME_EXAMPLES) {
    const name = `${JSON.stringify(ex.input)} at ${ex.fps} fps${ex.signed ? " (signed)" : ""} -> ${ex.frames ?? "bad_time"}${ex.why ? ` (${ex.why})` : ""}`;
    it(name, () => {
      if (ex.frames === null) {
        const e = refusal(() => parseTime(ex.input, ex.fps, { signed: ex.signed }));
        expect(e.body.code).toBe("bad_time");
        expect(e.body.status).toBe(400);
        expect(e.body.hint).toContain(ex.signed ? SIGNED_HELP : TIME_HELP);
      } else expect(parseTime(ex.input, ex.fps, { signed: ex.signed })).toBe(ex.frames);
    });
  }

  it("names the field and keeps the input in the error", () => {
    const e = refusal(() => parseTime("soon", 30, { what: "clips[0].start" }));
    expect(e.message).toMatch(/^clips\[0\]\.start: “soon”/);
    expect(e.body.details).toEqual({ field: "clips[0].start", input: "soon" });
    expect(refusal(() => parseTime("1.5", 30)).message).toMatch(/ambiguous: write "1.5s"/);
    expect(refusal(() => parseTime(1.5, 30)).message).toMatch(/"1.5s"/);
    expect(refusal(() => parseTime("+3s", 30)).message).toMatch(/only offsets/);
    expect(refusal(() => parseTime("-3s", 30)).message).toMatch(/negative/);
    expect(refusal(() => parseTime("", 30)).message).toMatch(/empty/);
    expect(refusal(() => parseTime("3 parsecs", 30)).message).toMatch(/unknown unit/);
    expect(refusal(() => parseTime("3s 1m", 30)).message).toMatch(/out of order/);
    expect(refusal(() => parseTime("2.5f", 30)).message).toMatch(/fraction of a frame/);
    expect(refusal(() => parseTime("0:01;30", 30)).message).toMatch(/0-29/);
  });

  it("reads the unit forms in real time and the clock forms in nominal frames", () => {
    expect(parseTime("1h 2m 3s", 30)).toBe(111690);
    expect(parseTime("500ms", 30)).toBe(15);
    expect(parseTime("2s 15f", 30)).toBe(75);
    expect(parseTime("1 min 30 sec", 25)).toBe(2250);
    expect(parseTime("10s", 29.97)).toBe(300); // real time: 299.7 -> 300
    expect(parseTime("1:00", 29.97)).toBe(1800); // clock: 30 nominal frames per second
    expect(parseTime("0", 30)).toBe(0);
    expect(parseTime("-0f", 30, { signed: true })).toBe(0);
    expect(Object.is(parseTime("-0f", 30, { signed: true }), -0)).toBe(false);
  });
});

describe("timeLabel", () => {
  it("prints whole seconds as M:SS and the rest as M:SS;FF", () => {
    expect(timeLabel(0, 30)).toBe("0:00");
    expect(timeLabel(60, 30)).toBe("0:02");
    expect(timeLabel(75, 30)).toBe("0:02;15");
    expect(timeLabel(2700, 30)).toBe("1:30");
    expect(timeLabel(-15, 30)).toBe("-0:00;15");
  });

  it("round-trips through parseTime at every common frame rate", () => {
    for (const fps of [23.976, 24, 25, 29.97, 30, 50, 59.94, 60]) {
      const bad: number[] = [];
      for (let f = 0; f < 200_000; f += f < 2000 ? 1 : 997) if (parseTime(timeLabel(f, fps), fps) !== f) bad.push(f);
      for (const f of [107_999, 108_000, 108_001, 3_600_000]) if (parseTime(timeLabel(f, fps), fps) !== f) bad.push(f);
      expect(bad, `${fps} fps`).toEqual([]);
      expect(parseTime(timeLabel(-45, fps), fps, { signed: true })).toBe(-45);
    }
  });
});
