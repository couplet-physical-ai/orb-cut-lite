"""cut-lite (0.4.1): master-bus loudness. An export of a cut with `doc.loudness` = {lufs, true_peak_db} masters its
whole mix (the float WAV render_audio wrote, after every clip is mixed) to that integrated loudness (EBU R128) with
the true peak of the ENCODED file (the AAC in the MP4) at or below the ceiling.

How (master_mix):

* Measure the mix (ffmpeg ebur128 peak=true: integrated loudness and the 4x oversampled true peak).
* The gain that reaches the target. When the mix's true peak plus that gain stays under the internal ceiling
  (the asked ceiling minus TP_MARGIN_DB, room for the AAC encoder's overshoot), the gain alone is the master: one
  linear `volume`, nothing else touches the sound.
* Otherwise a look-ahead true-peak limiter after the gain: oversampled to 192 kHz, `alimiter` (attack 5 ms,
  release 60 ms with auto-release, no auto-level) at the internal ceiling, back to 48 kHz. The limiter takes
  loudness off the peaks, so the gain is raised (secant steps on the measured result) and the limit lowered by
  any true-peak overshoot the resampling left, until the result is within LOUDNESS_TOLERANCE of the target with
  its true peak under the internal ceiling (at most MAX_LIMIT_PASSES passes; the closest one wins).
  The limiter's look-ahead delay is compensated exactly (the mix stays sample-aligned with the picture).
* The master is encoded to AAC and the encoded file is measured again. ffmpeg's AAC encoder can write isolated
  true-peak spikes of several dB on dense, limited material, and which settings avoid them depends on the ffmpeg
  version, so the encode tries AAC_SETTINGS in turn and keeps the first one under the asked ceiling. When every
  setting overshoots, the internal ceiling drops by the smallest overshoot (+0.2 dB); when the loudness is more
  than ENCODED_TOLERANCE off (the encoder's lowpass takes a little), the master aims past the encoder's shift; then
  it masters again (at most MAX_MASTER_ROUNDS; the best encode is kept: under the ceiling first, then closest to
  the target).

A mix with nothing measurable (silence) is encoded as it is. Off (no doc.loudness) never comes here: the audio
of an export without a target is exactly what it was before 0.4.1.
"""
from __future__ import annotations

import os
import re
import subprocess
import tempfile
from pathlib import Path

from .errors import Cancelled, OrbError
from .probe import ffmpeg_exe

SR = 48000
OVERSAMPLE_SR = 192000
ATTACK_MS = 5.0
RELEASE_MS = 60.0
TP_MARGIN_DB = 0.5  # internal ceiling below the asked one: room for the AAC encoder's overshoot
LOUDNESS_TOLERANCE = 0.1  # LU, on the master before encoding
ENCODED_TOLERANCE = 0.2  # LU, on the encoded file: further off, the master aims past the encoder's shift
MAX_LIMIT_PASSES = 8
MAX_EXTRA_GAIN_DB = 12.0  # at most this much gain over the plain gain (the limiter takes the rest off the peaks)
MAX_MASTER_ROUNDS = 3
# ffmpeg's native AAC encoder writes isolated true-peak spikes over a limited master (up to +5 dB on dense, loud
# material), and which settings avoid them depends on the ffmpeg version (5.1 to 7.x: the "fast" coder; 9.x: TNS
# and M/S stereo off). A mastered mix tries these in turn and keeps the first encode under the ceiling.
AAC_SETTINGS = (
    ("default", ()),
    ("no-tns-ms", ("-aac_tns", "0", "-aac_ms", "0")),
    ("fast", ("-aac_coder", "fast")),
    ("fast-no-tns-ms", ("-aac_coder", "fast", "-aac_tns", "0", "-aac_ms", "0")),
)

_I_RE = re.compile(r"Integrated loudness:\s*\n\s*I:\s*(-?[\d.]+|-inf|nan)\s*LUFS")
_TP_RE = re.compile(r"True peak:\s*\n\s*Peak:\s*(-?[\d.]+|-inf|nan)\s*dBFS")
LUFS_GATE = -70.0


def _num(m):
    if not m:
        return None
    try:
        v = float(m.group(1))
    except ValueError:
        return None
    return v if v == v and v not in (float("inf"), float("-inf")) else None


def _run(cmd, cancel, what):
    """Run ffmpeg to the end (killed when `cancel` is set); its stderr text."""
    with tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err)
        try:
            while True:
                try:
                    rc = proc.wait(timeout=0.05)
                    break
                except subprocess.TimeoutExpired:
                    if cancel is not None and cancel.is_set():
                        raise Cancelled("render cancelled") from None
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        err.seek(0)
        text = err.read().decode("utf-8", "replace")
    if rc != 0:
        tail = " / ".join(text.strip().splitlines()[-3:])
        raise OrbError(f"{what} failed: {tail or f'exit code {rc}'}")
    return text


def measure(path, cancel=None):
    """(integrated loudness LUFS or None for silence, true peak dBTP or None) of a file's first audio stream."""
    text = _run([ffmpeg_exe(), "-hide_banner", "-nostats", "-nostdin", "-v", "info", "-i", str(path), "-map", "0:a:0",
                 "-af", "ebur128=framelog=verbose:peak=true", "-f", "null", "-"], cancel, "measuring the mix")
    lufs, tp = _num(_I_RE.search(text)), _num(_TP_RE.search(text))
    if lufs is not None and lufs <= LUFS_GATE:
        lufs = None
    return lufs, tp


def limiter_delay(sample_rate=OVERSAMPLE_SR, attack_ms=ATTACK_MS):
    """alimiter's look-ahead delay in samples (floor(rate * attack) - 1: measured on ffmpeg 5.1 to 9.1)."""
    return int(sample_rate * attack_ms / 1000.0) - 1


def master_graph(gain_db, limit_db, total):
    """The filter chain: gain, then (limit_db not None) the oversampled look-ahead limiter; exactly `total` samples."""
    chain = [f"volume={gain_db:.4f}dB"]
    if limit_db is not None:
        d = limiter_delay()
        chain += [f"aresample={OVERSAMPLE_SR}", f"apad=pad_len={d}",
                  f"alimiter=limit={10 ** (limit_db / 20):.6f}:level=0:attack={ATTACK_MS:g}:release={RELEASE_MS:g}:asc=1",
                  f"atrim=start_sample={d}", f"aresample={SR}"]
    chain += [f"apad=whole_len={total}", f"atrim=end_sample={total}"]
    return ",".join(chain)


def _apply(src, dst, gain_db, limit_db, total, cancel):
    _run([ffmpeg_exe(), "-v", "error", "-nostdin", "-y", "-i", str(src), "-af", master_graph(gain_db, limit_db, total),
          "-c:a", "pcm_f32le", "-f", "wav", str(dst)], cancel, "mastering the mix")


def master_wav(src, dst, total, target, ceiling, *, cancel=None, measured=None, step=None):
    """Master `src` (float WAV) into `dst`: integrated loudness `target`, true peak <= `ceiling` (both measured with
    ebur128 on the WAV). measured: (lufs, tp) of src when known. Returns {mode: gain|limit, gain_db, limit_db,
    master_lufs, master_true_peak_db, passes} (as measured on dst); None when src has no measurable loudness
    (dst is not written)."""
    lufs0, tp0 = measured or measure(src, cancel)
    if lufs0 is None:
        return None
    gain = target - lufs0
    tick = step or (lambda: None)
    if tp0 is not None and tp0 + gain <= ceiling:
        _apply(src, dst, gain, None, total, cancel)
        tick()
        lufs, tp = measure(dst, cancel)
        if tp is None or tp <= ceiling:
            return {"mode": "gain", "gain_db": round(gain, 2), "limit_db": None, "master_lufs": lufs,
                    "master_true_peak_db": tp, "passes": 1}
    limit = ceiling
    tries = []  # (gain, lufs)
    best = None  # (score, info)
    part = Path(str(dst) + ".try.wav")
    n = 0
    try:
        while n < MAX_LIMIT_PASSES:
            n += 1
            limit_used = limit
            _apply(src, part, gain, limit, total, cancel)
            tick()
            lufs, tp = measure(part, cancel)
            if lufs is None:
                break
            ok_tp = tp is None or tp <= ceiling
            miss = abs(lufs - target)
            score = (0 if ok_tp else 1, round(miss, 2))
            if best is None or score < best[0]:
                best = (score, {"mode": "limit", "gain_db": round(gain, 2), "limit_db": round(limit, 2),
                                "master_lufs": lufs, "master_true_peak_db": tp})
                os.replace(part, dst)
            if ok_tp and miss <= LOUDNESS_TOLERANCE:
                break
            if not ok_tp:
                limit -= (tp - ceiling) + 0.05
            tries.append((gain, limit_used, lufs))
            slope = 1.0
            if len(tries) >= 2:
                (g0, l0, i0), (g1, l1, i1) = tries[-2], tries[-1]
                if l0 == l1 and abs(g1 - g0) > 1e-6 and abs(i1 - i0) > 0.05:  # (ebur128 reads to 0.1 LU)
                    slope = min(1.0, max(0.25, (i1 - i0) / (g1 - g0)))
            gain = min(gain + (target - lufs) / slope, (target - lufs0) + MAX_EXTRA_GAIN_DB)
            if limit < ceiling - 12:
                break  # out of reach: keep the closest pass
    finally:
        part.unlink(missing_ok=True)
    if best is None:
        return None
    return {**best[1], "passes": n}


def aac_command(wav, m4a, bitrate, encoder_args=()):
    """The mix's AAC encode (48 kHz stereo, MP4); `encoder_args` (a mastered mix) tune the AAC encoder."""
    return [ffmpeg_exe(), "-v", "error", "-nostdin", "-y", "-i", str(wav), "-c:a", "aac", "-b:a", bitrate,
            *encoder_args, "-ar", str(SR), "-ac", "2", "-f", "mp4", str(m4a)]


def master_mix(wav, m4a, total, target, true_peak_db, bitrate, *, tmp, cancel=None, warn=None, on_progress=None):
    """Master the mix `wav` (float WAV of `total` samples) to `target` LUFS / `true_peak_db` dBTP and encode it to
    `m4a` (AAC at `bitrate`). Returns what it did: {target_lufs, ceiling_db, mode (gain|limit|none), gain_db,
    limit_db, master_lufs, master_true_peak_db (the master before encoding), passes, encodes, encoder (the AAC
    settings used), margin_db, input_lufs, input_true_peak_db (the mix before), lufs, true_peak_db (measured on
    the encoded file)}; mode "none" when the mix is silent (encoded as it is)."""
    report = on_progress or (lambda _f: None)
    done = {"n": 0}
    budget = 4 + 2 * len(AAC_SETTINGS)  # a guess at the work (passes + encodes) for the progress bar

    def step():
        done["n"] += 1
        report(min(0.95, done["n"] / budget))

    measured = measure(wav, cancel)
    step()
    info = {"target_lufs": target, "ceiling_db": true_peak_db, "input_lufs": measured[0],
            "input_true_peak_db": measured[1]}
    if measured[0] is None:
        if warn:
            warn("the mix has no measurable loudness (silence): it was exported as it is, not mastered")
        _run(aac_command(wav, m4a, bitrate), cancel, "encoding the audio")
        return {**info, "mode": "none", "lufs": None, "true_peak_db": measured[1], "encodes": 1}
    mastered = Path(tmp) / "audio-master.wav"
    trial = Path(tmp) / "audio-master-try.m4a"
    margin = TP_MARGIN_DB
    aim = target  # the master's target: moved by what the encoder shifts (its lowpass takes a little loudness)
    best = None  # (score, result)
    encodes = 0
    try:
        for _round in range(MAX_MASTER_ROUNDS):
            got = master_wav(wav, mastered, total, aim, true_peak_db - margin, cancel=cancel, measured=measured,
                             step=step)
            if got is None:  # (only silence gets here, measured above)
                raise OrbError("mastering the mix failed: the mix has no measurable loudness")
            over = None  # the smallest true-peak overshoot of this master's encodes
            shift = None  # what the encoder did to the loudness
            for name, args in AAC_SETTINGS:
                _run(aac_command(mastered, trial, bitrate, args), cancel, "encoding the audio")
                encodes += 1
                step()
                lufs, tp = measure(trial, cancel)
                ok = tp is None or tp <= true_peak_db
                miss = abs((lufs if lufs is not None else -99) - target)
                score = (0 if ok else 1, round(miss, 2) if ok else round(tp - true_peak_db, 2))
                if best is None or score < best[0]:
                    os.replace(trial, m4a)
                    best = (score, {**info, **got, "encoder": name, "margin_db": round(margin, 2), "lufs": lufs,
                                    "true_peak_db": tp})
                if lufs is not None and got.get("master_lufs") is not None and shift is None:
                    shift = lufs - got["master_lufs"]
                if ok:
                    break
                over = tp - true_peak_db if over is None else min(over, tp - true_peak_db)
            if best[0][0] == 0 and best[0][1] <= ENCODED_TOLERANCE:
                break
            if over is not None and best[0][0] == 1:
                margin += over + 0.2  # every AAC setting overshot this master: limit it lower
            if shift is not None:
                aim = target - shift  # aim past what the encoder takes
    finally:
        mastered.unlink(missing_ok=True)
        trial.unlink(missing_ok=True)
    res = {**best[1], "encodes": encodes}
    if warn:
        if res["true_peak_db"] is not None and res["true_peak_db"] > true_peak_db:
            warn(f"mastering: the encoded mix peaks at {res['true_peak_db']:.1f} dBTP, over the {true_peak_db:g} dBTP "
                 f"ceiling")
        if res["lufs"] is not None and abs(res["lufs"] - target) > 0.5:
            warn(f"mastering: the mix reached {res['lufs']:.1f} LUFS, not the {target:g} LUFS target (more would "
                 f"need the limiter to take more than it can without wrecking the sound)")
    report(1.0)
    return res
