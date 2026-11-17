// R1 fable-studio §8: Edit opened on a black viewer, because frame 0 of a clip that fades in is fully
// transparent by design. The bay now parks on the first frame whose picture is fully shown.
import { describe, expect, it } from "vitest";
import { firstShownFrame } from "../../shared/model/resolve";
import { BayController } from "../../web/cut/bay/controller.svelte";
import { MockCutSession } from "../../web/cut/lib/mock";
import type { CutDoc } from "../../shared/model/types";

const clip = (o: Record<string, unknown>) => ({ id: "c" + Math.random().toString(36).slice(2, 8), track: "t_v1", media: "m1", start: 0, in: 0, out: 300, speed: 1, volume: 1, opacity: 1, fit: "cover", transition_in: null, fade_in: 0, fade_out: 0, generator: null, name: null, color: null, ext: {}, ...o });
const doc = (clips: unknown[]): CutDoc => ({ schema: "orb-cut/1", fps: 30, width: 1920, height: 1080, sample_rate: 48000, background: "#000000", tracks: [{ id: "t_v1", kind: "video", name: "V1", muted: false, hidden: false, locked: false }, { id: "t_o1", kind: "overlay", name: "Titles", muted: false, hidden: false, locked: false }], clips, scenes: [], chapters: [], markers: [], ext: {} }) as unknown as CutDoc;
const media = () => ({ kind: "video" as const, has_audio: false });

describe("the frame a cut opens on", () => {
  it("frame 0 when it shows a picture", () => {
    expect(firstShownFrame(doc([clip({})]), undefined, media)).toBe(0);
  });
  it("past a fade-in: the first fully shown frame (a title fading in over it doesn't count)", () => {
    const d = doc([clip({ fade_in: 15 }), clip({ track: "t_o1", media: null, out: 120, fade_in: 10, generator: { kind: "title", text: "Hi" } })]);
    expect(firstShownFrame(d, undefined, media)).toBe(15);
  });
  it("an intentional black open (nothing until 5 s) stays at 0", () => {
    expect(firstShownFrame(doc([clip({ start: 150 })]), undefined, media)).toBe(0);
  });
  it("the bay parks there (the fixture cut fades in over 15 frames); a cut that opens on a picture stays at 0", () => {
    const ctl = new BayController(new MockCutSession({ latency: 1 }));
    expect(ctl.frame).toBe(15);
    ctl.destroy();
    const plain = new BayController(new MockCutSession({ latency: 1, doc: doc([clip({ media: "m_drone" })]) }));
    expect(plain.frame).toBe(0);
    plain.destroy();
  });
});
