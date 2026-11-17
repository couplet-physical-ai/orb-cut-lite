"""Edit proxies (cut-lite; not in upstream orb): a small H.264 MP4 that a browser can scrub frame by frame.

H.264 High yuv420p, at most 960 pixels wide (even width and height, aspect kept, never upscaled),
constant frame rate = the source's own, a keyframe every 5 frames and no other (closed GOPs, no
scene-cut keyframes), x264 `veryfast` CRF 26, AAC 128k stereo 48 kHz when the source has sound,
`+faststart`. Frame k of the proxy is the source's frame at k / fps, so the editor can seek to
`(k + 0.5) / fps` and land on exactly that frame after decoding at most 4 others.
"""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
from fractions import Fraction
from pathlib import Path

from .errors import Cancelled, OrbError
from .probe import ffmpeg_exe, ffprobe_exe, probe, run

MAX_WIDTH = 960
GOP = 5
CRF = 26
X264_PRESET = "veryfast"
AUDIO_BITRATE = "128k"
SR = 48000


def _frac(text):
    try:
        f = Fraction(str(text))
    except (ValueError, ZeroDivisionError, TypeError):
        return None
    return f if f > 0 else None


def source_rate(path):
    """The video stream's frame rate as a Fraction: r_frame_rate when it agrees with avg_frame_rate
    within 1 % (it is the clean one, 30000/1001), else avg_frame_rate (variable-rate phone video)."""
    r = run([ffprobe_exe(), "-v", "error", "-select_streams", "v:0", "-show_entries",
             "stream=r_frame_rate,avg_frame_rate", "-of", "json", str(path)], timeout=120, what="ffprobe")
    s = (json.loads(r.stdout or b"{}").get("streams") or [{}])[0]
    avg, real = _frac(s.get("avg_frame_rate")), _frac(s.get("r_frame_rate"))
    if real and avg and abs(real - avg) / avg < Fraction(1, 100):
        rate = real
    else:
        rate = avg or real or Fraction(30)
    if rate > 240:
        rate = Fraction(30)
    return rate.limit_denominator(1001) if rate.denominator > 1001 else rate


def proxy_command(src, out, rate, has_audio):
    vf = (f"fps=fps={rate.numerator}/{rate.denominator},"
          f"scale=w='min({MAX_WIDTH},trunc(iw/2)*2)':h=-2:flags=bicubic,setsar=1,format=yuv420p")
    audio = (["-map", "0:a:0", "-c:a", "aac", "-b:a", AUDIO_BITRATE, "-ac", "2", "-ar", str(SR)]
             if has_audio else ["-an"])
    return [ffmpeg_exe(), "-v", "error", "-nostdin", "-hide_banner", "-y", "-i", str(src), "-map", "0:v:0",
            "-vf", vf, "-c:v", "libx264", "-preset", X264_PRESET, "-crf", str(CRF), "-profile:v", "high",
            "-pix_fmt", "yuv420p", "-g", str(GOP), "-keyint_min", str(GOP), "-sc_threshold", "0",
            *audio, "-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart", "-f", "mp4", str(out)]


def make_proxy(src, out, *, on_progress=None, cancel=None):
    """Write the edit proxy of video file `src` to `out`. on_progress(frames_done, frames_total).
    Returns {path, frames, width, height, fps, fps_fraction, has_audio, seconds}."""
    t0 = time.monotonic()
    src, out = Path(src), Path(out)
    pr = probe(src)
    if pr["kind"] != "video":
        raise OrbError(f"{src.name} is an {pr['kind']} file: only videos get an edit proxy")
    rate = source_rate(src)
    total = max(1, round(pr["duration_s"] * float(rate))) if pr["duration_s"] else 0
    out.parent.mkdir(parents=True, exist_ok=True)
    part = out.with_name(f".{out.name}.part")
    cmd = proxy_command(src, part, rate, pr["has_audio"])
    err = tempfile.TemporaryFile()  # noqa: SIM115 - closed below
    proc = subprocess.Popen([cmd[0], "-progress", "pipe:1", "-nostats", *cmd[1:]], stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=err, text=True)
    try:
        done = 0
        if on_progress:
            on_progress(0, total)
        for line in proc.stdout:
            if cancel is not None and cancel.is_set():
                proc.kill()
                raise Cancelled("proxy cancelled")
            if line.startswith("frame="):
                try:
                    done = int(line.split("=", 1)[1])
                except ValueError:
                    continue
                if on_progress:
                    on_progress(min(done, total) if total else done, total)
        rc = proc.wait()
        if cancel is not None and cancel.is_set():
            raise Cancelled("proxy cancelled")
        if rc != 0:
            err.seek(0)
            tail = " / ".join(err.read().decode("utf-8", "replace").strip().splitlines()[-4:])
            raise OrbError(f"making the proxy failed: {tail or f'exit code {rc}'}")
        os.replace(part, out)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        proc.stdout.close()
        err.close()
        part.unlink(missing_ok=True)
    info = json.loads(run([ffprobe_exe(), "-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries",
                           "stream=width,height,nb_read_packets", "-of", "json", str(out)], timeout=120,
                          what="ffprobe").stdout)["streams"][0]
    frames = int(info.get("nb_read_packets") or 0)
    if on_progress:
        on_progress(frames, frames)
    return {"path": str(out), "frames": frames, "width": info["width"], "height": info["height"],
            "fps": round(float(rate), 3), "fps_fraction": f"{rate.numerator}/{rate.denominator}",
            "has_audio": bool(pr["has_audio"]), "seconds": round(time.monotonic() - t0, 3)}
