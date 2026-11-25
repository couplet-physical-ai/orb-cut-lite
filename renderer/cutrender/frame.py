"""One composited timeline frame as a JPEG (cut-lite; not in upstream orb).

It goes through the renderer's own machinery: plan() -> segments() -> segment_command() for the
one-frame segment [n, n + 1), so layers, fit, opacity, fades, transitions, titles and the background
are exactly what `render` puts in frame n of an MP4 (before x264). The raw yuv420p frame (BT.709, TV
range, as the encoder would get it) is converted to a full-range JPEG.

Only the media of clips that cover frame n has to be in the media table: every other clip is given a
placeholder generator before planning (its position still shapes the transitions of its neighbours).
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from . import doc as cutdoc
from . import render as R
from .errors import OrbError
from .probe import ffmpeg_exe


def frame_size(doc, width=None):
    """(W, H) of a frame: the doc's size, or `width` wide with the doc's aspect; both even."""
    w, h = int(doc["width"]), int(doc["height"])
    if width:
        width = max(2, min(16384, int(width)))
        h = h * width / w
        w = width
    return max(2, int(w) // 2 * 2), max(2, round(h) // 2 * 2)


def _only_at(d, n):
    """The normalized doc with every clip that does not cover frame n turned into a placeholder."""
    for c in d["clips"]:
        if not (c["start"] <= n < cutdoc.clip_end(c)):
            c["media"] = None
            c["generator"] = {"kind": "solid", "color": "#000000"}
    return d


def _read_frames(ctx, act, a, b, warn):
    """Run the segment [a, b) and return its last complete frame (None when it gave none).

    cut-lite: decoder threads within half the render memory budget (the server draws two frames at once)."""
    cmd = R.segment_command(ctx, act, a, b, warn, R.decoder_threads(ctx, act, R.memory_budget() / 2))
    seg = R._Seg(cmd, b - a, ctx.tmp)
    try:
        buf = bytearray(ctx.frame_bytes)
        mv = memoryview(buf)
        last = None
        for _ in range(b - a):
            if ctx.cancel is not None and ctx.cancel.is_set():
                raise R.Cancelled("cancelled")
            got = R._read_full(seg.proc.stdout, mv)
            if got < ctx.frame_bytes:
                break
            last = bytes(buf)
        rc = seg.proc.wait()
        if last is None and rc != 0:
            raise OrbError(f"frame {b - 1}: ffmpeg failed: {seg.stderr_tail() or f'exit code {rc}'}")
        return last
    finally:
        seg.kill()


def raw_frame(doc, media, n, *, tmp, width=None, warn=None, cancel=None):
    """(raw yuv420p bytes, W, H, info) of timeline frame n; `tmp`: a scratch directory (title PNGs, graphs)."""
    if not cutdoc.is_int(n) or n < 0:
        raise OrbError(f"--frame must be a whole frame >= 0 (got {n!r})")
    cutdoc.validate(doc, size=False)
    d = cutdoc.normalized(doc)
    total = cutdoc.duration(d)
    W, H = frame_size(d, width)
    layers, _sounds = R.plan(_only_at(d, n), media, warn)
    ctx = R._Ctx(d, W, H, tmp, cancel)
    info = {"in_sequence": n < total, "layers": 0}
    if n >= total:
        return R.background_frame(ctx), W, H, info
    a, b, act = next(s for s in R.segments(layers, 0, total) if s[0] <= n < s[1])
    info["layers"] = len(act)
    if not act:
        return R.background_frame(ctx), W, H, info
    got = _read_frames(ctx, act, n, n + 1, warn)
    if got is None and a < n:
        # a source ended before its clip does: render holds the segment's last frame, so do the same
        if warn:
            warn(f"frame {n}: a source ended early; showing its last frame")
        got = _read_frames(ctx, act, a, n + 1, warn)
    if got is None:
        raise OrbError(f"frame {n}: ffmpeg gave no picture")
    return got, W, H, info


def write_jpeg(raw, W, H, out, quality=3):
    """Encode one raw yuv420p (BT.709, TV range) frame as a JPEG at `out` (atomically): JFIF's BT.601 full
    range, so every decoder (browsers, Pillow, ffmpeg) shows the colours the MP4 shows."""
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    part = out.with_name(f".{out.name}.part")
    cmd = [ffmpeg_exe(), "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{W}x{H}",
           *R.RAW_INPUT_COLOR, "-i", "pipe:0",
           "-vf", "scale=in_color_matrix=bt709:in_range=tv:out_color_matrix=bt601:out_range=pc,format=yuvj420p",
           "-frames:v", "1", "-q:v", str(quality), "-colorspace", "bt470bg", "-color_range", "pc",
           "-f", "image2", "-c:v", "mjpeg", str(part)]
    try:
        r = subprocess.run(cmd, input=raw, capture_output=True, timeout=120, check=False)
        if r.returncode != 0 or not part.exists():
            raise OrbError("writing the JPEG failed: " + " / ".join(
                r.stderr.decode("utf-8", "replace").strip().splitlines()[-3:]))
        os.replace(part, out)
    finally:
        part.unlink(missing_ok=True)
    return out


def render_frame(doc, media, n, out, *, width=None, warn=None, cancel=None, quality=3):
    """Write timeline frame n of `doc` as a JPEG at `out`. Returns {path, frame, width, height, ...}."""
    t0 = time.monotonic()
    tmp = Path(tempfile.mkdtemp(prefix="cutrender-frame-"))
    try:
        raw, W, H, info = raw_frame(doc, media, n, width=width, warn=warn, cancel=cancel, tmp=tmp)
        write_jpeg(raw, W, H, out, quality)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return {"path": str(out), "frame": n, "width": W, "height": H, **info,
            "seconds": round(time.monotonic() - t0, 3)}
