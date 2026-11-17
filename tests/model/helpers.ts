import { CLIP_DEFAULTS, emptyDoc, type Clip, type CutDoc, type CutMedia } from "../../shared/model";

export function clip(p: Partial<Clip> & Pick<Clip, "id" | "start">): Clip {
  return { track: "t_v1", media: "m_a", in: 0, out: 30, ...CLIP_DEFAULTS, ...p } as Clip;
}

/** V1, V2, Titles, A1 with the given clips */
export function doc(clips: Clip[] = [], over: Partial<CutDoc> = {}): CutDoc {
  return emptyDoc({ clips, ...over });
}

export function media(id: string, p: Partial<CutMedia> = {}): CutMedia {
  return {
    id,
    name: `${id}.mp4`,
    kind: "video",
    mime: "video/mp4",
    size: 1000,
    sha256: id.padEnd(64, "0"),
    status: "ready",
    duration_frames: 300,
    fps: 30,
    width: 1920,
    height: 1080,
    has_audio: true,
    source: null,
    ...p,
  };
}

export const lookup = (list: CutMedia[]) => {
  const m = new Map(list.map((x) => [x.id, x]));
  return (id: string) => m.get(id);
};

/** three back-to-back 30-frame clips on V1 */
export function threeClips(): CutDoc {
  return doc([clip({ id: "c_a", start: 0, name: "A" }), clip({ id: "c_b", start: 30, in: 30, out: 60, name: "B" }), clip({ id: "c_c", start: 60, in: 60, out: 90, name: "C" })]);
}
