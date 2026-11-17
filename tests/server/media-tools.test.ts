/**
 * The media/render suites need python >= 3.11 (OCL_PYTHON, PYTHON, python3.1x, python3) and
 * ffmpeg + ffprobe; without them they skip (a Mac's /usr/bin/python3 is 3.9). In CI (CI set, as
 * ci-dagger does) a missing tool is a broken image, so this check fails there instead of letting
 * the whole media/render coverage skip silently.
 */
import { describe, expect, it } from "vitest";
import { findTools } from "../fixtures/media/make";

const inCi = !!process.env.CI && !["false", "0"].includes(process.env.CI);

describe("media tools", () => {
  it.runIf(inCi)("CI has python >= 3.11 and ffmpeg + ffprobe, so the media/render suites run", () => {
    const t = findTools();
    expect(t, "python >= 3.11 and ffmpeg/ffprobe must be installed in CI (apt: ffmpeg python3 python3-pil)").not.toBeNull();
  });

  it("answers null instead of throwing when a tool is missing (the suites then skip)", () => {
    expect(() => findTools()).not.toThrow();
    const t = findTools();
    if (t) expect(t.ffprobe).toMatch(/ffprobe$/);
  });
});
