"""Shared helpers for the renderer tests: synthetic lavfi sources (made once per process) and readers
that decode rendered files back to pixels / samples / chapters with ffmpeg.

Ported from orb tests/test_cut_render.py (pytest fixtures -> a cached function, asserts -> helpers).
"""
from __future__ import annotations

import atexit
import functools
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

RENDERER = Path(__file__).resolve().parents[1]
if str(RENDERER) not in sys.path:
    sys.path.insert(0, str(RENDERER))

from cutrender import doc as D  # noqa: E402
from cutrender.probe import ffmpeg_exe, ffprobe_exe  # noqa: E402

try:
    FF, FP = ffmpeg_exe(), ffprobe_exe()
except Exception:  # noqa: BLE001 - tests skip without ffmpeg
    FF = FP = None
HAVE_FFMPEG = bool(FF and FP)
W, H = 160, 90
PAL = [(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 0), (0, 255, 255), (255, 0, 255)]
TOL = 14


def ff(*args):
    subprocess.run([FF, "-v", "error", "-y", *args], check=True, capture_output=True)


def scratch(prefix="cutrender-test-"):
    d = Path(tempfile.mkdtemp(prefix=prefix))
    atexit.register(shutil.rmtree, d, True)
    return d


@functools.lru_cache(maxsize=1)
def sources():
    """{name: path} of tiny synthetic media, made once per test process."""
    d = scratch("cutrender-src-")
    out = {}
    for name, col, hz in (("red", "red", 440), ("lime", "lime", 660), ("blue", "blue", 880)):
        p = d / f"{name}.mp4"
        ff("-f", "lavfi", "-i", f"color=c={col}:s={W}x{H}:r=30:d=2", "-f", "lavfi",
           "-i", f"sine=frequency={hz}:sample_rate=48000:d=2", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p",
           "-c:a", "aac", "-shortest", str(p))
        out[name] = p
    # the palette clip: colour index (n // 5) % 6, 60 frames: shows exactly which source frame is on screen
    sel = {0: (0, 3, 5), 1: (1, 3, 4), 2: (2, 4, 5)}
    expr = {ch: "255*(" + "+".join(f"eq(mod(floor(N/5),6),{k})" for k in ks) + ")" for ch, ks in
            zip("rgb", (sel[0], sel[1], sel[2]))}
    p = d / "pal.mp4"
    ff("-f", "lavfi", "-i", f"nullsrc=s={W}x{H}:r=30:d=2", "-f", "lavfi", "-i", "sine=frequency=300:d=2",
       "-vf", f"format=gbrp,geq=r='{expr['r']}':g='{expr['g']}':b='{expr['b']}',format=yuv420p",
       "-c:v", "libx264", "-qp", "0", "-c:a", "aac", "-shortest", str(p))
    out["pal"] = p
    p = d / "wide43.mp4"
    ff("-f", "lavfi", "-i", "color=c=white:s=120x90:r=30:d=1", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p",
       str(p))
    out["white43"] = p
    p = d / "still.png"
    ff("-f", "lavfi", "-i", "color=c=yellow:s=80x45,format=rgb24", "-frames:v", "1", str(p))
    out["still"] = p
    p = d / "tone.wav"
    ff("-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=44100:d=1", "-ac", "1", str(p))
    out["tone"] = p
    return out


def media(src=None):
    return {f"m_{k}": {"path": str(v)} for k, v in (src or sources()).items()}


def mkdoc(clips, *, scenes=(), chapters=(), bg="#000000", w=W, h=H, fps=30):
    d = D.default_doc(fps, w, h)
    d["background"] = bg
    d["clips"] = [{"in": 0, **c} for c in clips]
    d["scenes"] = list(scenes)
    d["chapters"] = list(chapters)
    return d


def frames(path):
    """([raw rgb24 frame bytes], w, h) of a video or an image."""
    info = json.loads(subprocess.run([FP, "-v", "error", "-select_streams", "v:0", "-show_entries",
                                      "stream=width,height", "-of", "json", str(path)],
                                     capture_output=True, check=True).stdout)["streams"][0]
    w, h = info["width"], info["height"]
    raw = subprocess.run([FF, "-v", "error", "-i", str(path), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         capture_output=True, check=True).stdout
    n = w * h * 3
    return [raw[i:i + n] for i in range(0, len(raw), n)], w, h


def px(fr, n, x=None, y=None, r=3):
    """Mean RGB of a (2r+1)^2 patch of frame n (default: the centre)."""
    data, w, h = fr
    x = w // 2 if x is None else x
    y = h // 2 if y is None else y
    acc = [0, 0, 0]
    k = 0
    for yy in range(max(0, y - r), min(h, y + r + 1)):
        for xx in range(max(0, x - r), min(w, x + r + 1)):
            o = (yy * w + xx) * 3
            for c in range(3):
                acc[c] += data[n][o + c]
            k += 1
    return tuple(round(v / k) for v in acc)


def near(got, want, tol=TOL):
    return all(abs(a - b) <= tol for a, b in zip(got, want))


def count_frames(path):
    out = subprocess.run([FP, "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries",
                          "stream=nb_read_frames,r_frame_rate", "-of", "json", str(path)],
                         capture_output=True, check=True).stdout
    s = json.loads(out)["streams"][0]
    return int(s["nb_read_frames"]), s["r_frame_rate"]


def audio_rms(path, t0, t1):
    raw = subprocess.run([FF, "-v", "error", "-i", str(path), "-ss", str(t0), "-t", str(t1 - t0), "-f", "s16le",
                          "-ac", "1", "-ar", "48000", "-"], capture_output=True, check=True).stdout
    vals = struct.unpack(f"<{len(raw) // 2}h", raw)
    return math.sqrt(sum(v * v for v in vals) / max(1, len(vals))) / 32768


def streams(path):
    what = "stream=codec_type,codec_name,sample_rate,channels,pix_fmt,color_space,profile:format=duration"
    out = subprocess.run([FP, "-v", "error", "-show_entries", what, "-of", "json", str(path)],
                         capture_output=True, check=True).stdout
    return json.loads(out)


def chapters_of(path):
    out = subprocess.run([FP, "-v", "error", "-show_chapters", "-of", "json", str(path)], capture_output=True,
                         check=True).stdout
    return [(c["tags"].get("title"), float(c["start_time"]), float(c["end_time"])) for c in json.loads(out)["chapters"]]


def video_packets(path):
    """[(pts_seconds, size_bytes, is_key)] of the video stream, in presentation order."""
    out = subprocess.run([FP, "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,size,flags",
                          "-of", "json", str(path)], capture_output=True, check=True).stdout
    pk = [(float(p["pts_time"]), int(p["size"]), "K" in p.get("flags", "")) for p in json.loads(out)["packets"]]
    return sorted(pk)


def key_gaps(packets, end):
    keys = [t for t, _s, k in packets if k]
    return keys, [b - a for a, b in zip(keys, [*keys[1:], end])]


def top_atoms(path):
    """The top-level MP4 box types, in file order."""
    out, size = [], os.path.getsize(path)
    with open(path, "rb") as f:
        pos = 0
        while pos + 8 <= size:
            f.seek(pos)
            hdr = f.read(16)
            n, kind = struct.unpack(">I4s", hdr[:8])
            if n == 1:
                n = struct.unpack(">Q", hdr[8:16])[0]
            elif n == 0:
                n = size - pos
            out.append(kind.decode("latin-1"))
            pos += max(8, n)
    return out


def have_pillow():
    try:
        import PIL.ImageDraw  # noqa: F401
    except ImportError:
        return False
    return True
