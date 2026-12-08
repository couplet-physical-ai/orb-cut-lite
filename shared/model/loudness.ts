/**
 * Clip gain from loudness (cut-lite, FIXES item 5). A clip's `volume` is a linear gain (0..16,
 * 1 = unchanged). Agents can instead say `gain_db` (volume in dB) or `target_lufs` (the server
 * computes the gain from the media's measured integrated loudness, `media.audio_levels.lufs`).
 */
export const VOLUME_MAX = 16;
/** dB of the largest volume (16x = +24.08 dB) */
export const GAIN_DB_MAX = 20 * Math.log10(VOLUME_MAX);

/** linear volume for a gain in dB; -Infinity (or below -120 dB) is silence (0) */
export function gainDbToVolume(db: number): number {
  if (!Number.isFinite(db) || db <= -120) return 0;
  return Math.pow(10, db / 20);
}

/** gain in dB of a linear volume (0 = -Infinity) */
export function volumeToGainDb(v: number): number {
  return v > 0 ? 20 * Math.log10(v) : -Infinity;
}

/**
 * The volume that brings media measured at `mediaLufs` to `targetLufs`, clamped to 0..VOLUME_MAX
 * (`clamped`: the target can't be reached; `reached_lufs` is where it lands). Rounded to 4 decimals.
 */
export function volumeForTarget(targetLufs: number, mediaLufs: number): { volume: number; clamped: boolean; reached_lufs: number } {
  const raw = gainDbToVolume(targetLufs - mediaLufs);
  const volume = Math.round(Math.min(VOLUME_MAX, Math.max(0, raw)) * 10000) / 10000;
  const clamped = raw > VOLUME_MAX;
  return { volume, clamped, reached_lufs: Math.round((mediaLufs + volumeToGainDb(volume)) * 10) / 10 };
}

/** levels as words: "-23.1 LUFS, peak -3.2 dBFS, mean -26.0 dB"; "silent" when nothing is measurable; null when unknown */
export function levelsLabel(l: { lufs: number | null; peak_db: number | null; mean_db: number | null; true_peak_db?: number | null } | null | undefined): string | null {
  if (!l) return null;
  const n = (v: number) => v.toFixed(1);
  if (l.lufs === null && (l.peak_db === null || l.peak_db <= -90)) return "silent";
  const parts = [
    l.lufs !== null ? `${n(l.lufs)} LUFS` : "below -70 LUFS",
    ...(typeof l.true_peak_db === "number" ? [`true peak ${n(l.true_peak_db)} dBTP`] : []),
    ...(l.peak_db !== null ? [`peak ${n(l.peak_db)} dBFS`] : []),
    ...(l.mean_db !== null ? [`mean ${n(l.mean_db)} dB`] : []),
  ];
  return parts.join(", ");
}

// ---------------------------------------------------------------- master-bus loudness (cut-lite, 0.4.1)

/** the sequence's integrated loudness target, LUFS (`doc.loudness.lufs`) */
export const LOUDNESS_LUFS_MIN = -30;
export const LOUDNESS_LUFS_MAX = -8;
/** the true-peak ceiling, dBTP (`doc.loudness.true_peak_db`) */
export const TRUE_PEAK_MIN = -9;
export const TRUE_PEAK_MAX = 0;
export const TRUE_PEAK_DEFAULT = -1;

/** the doc's loudness target with the default ceiling filled in; null when it is off (absent, null, or not a target) */
export function sequenceLoudness(doc: { loudness?: unknown }): { lufs: number; true_peak_db: number } | null {
  const l = doc.loudness;
  if (!l || typeof l !== "object" || Array.isArray(l)) return null;
  const o = l as Record<string, unknown>;
  if (typeof o.lufs !== "number" || !Number.isFinite(o.lufs)) return null;
  const tp = typeof o.true_peak_db === "number" && Number.isFinite(o.true_peak_db) ? o.true_peak_db : TRUE_PEAK_DEFAULT;
  return { lufs: o.lufs, true_peak_db: tp };
}

/** "-14 LUFS, true peak ≤ -1 dBTP" (null: off) */
export function loudnessLabel(doc: { loudness?: unknown }): string | null {
  const l = sequenceLoudness(doc);
  if (!l) return null;
  const n = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
  return `${n(l.lufs)} LUFS, true peak ≤ ${n(l.true_peak_db)} dBTP`;
}
