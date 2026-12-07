"""The Orb Cut renderer: an `orb-cut/1` document + local media files -> one MP4 and its manifest.

Output: H.264 (libx264 High, yuv420p, BT.709; closed GOP of at most 0.5 s plus keyframes at chapter/scene starts;
CRF capped by a VBV maxrate, see _vbv), AAC 48 kHz stereo, +faststart, constant frame rate = doc.fps,
exactly `duration` frames (the sequence, or one chapter's range); MP4 chapters (the doc's chapters,
else its scenes); `<name>.cut.json` beside it (schema orb-cut-render/1: scenes/chapters/markers in
output frames). docs/cut.md#rendering has the exact semantics; Studio's preview matches them.

How (frame-accurate for any number of clips):

* The picture is cut into segments at every point where the set of visible clips changes. Each
  segment is one small ffmpeg graph (a background `color` source, then every visible layer
  overlaid bottom to top) that writes raw yuv420p frames to a pipe; Python relays exactly the
  segment's frame count into one x264 encoder (padding with the last frame if a source runs
  short). Gaps are the background frame, without ffmpeg. The next segments' ffmpegs start while
  the current one streams (cut-lite: as many as the memory budget allows, see memory_plan).
* A layer's source time for timeline frame t is (in + (t - start) * speed) / fps: the source frame
  shown is the latest with a timestamp <= that time (seek, setpts=PTS/speed, fps=round=up). A
  fade or a transition is a ramp of alpha (or, for dip to black, of brightness); a segment that
  starts inside a ramp begins the layer's chain where the ramp begins and trims the lead frames,
  so ramps are exact across segment cuts.
* Audio is one graph per 32 clips (sample-accurate: atrim/adelay in samples, amix normalize=0) into
  a float WAV, mixed again when there are more batches; the encoder muxes it as AAC.
* cut-lite: memory. The processes of a render (this python, the encoder, the segments) fit a budget
  (ORB_RENDER_MEMORY_MB, default 900 MB): see memory_plan. On ffmpeg 7.x a segment reads its videos
  with `movie` sources in its graph, not -i inputs (the same frames): see _movie_chain.
"""
from __future__ import annotations

import functools
import io
import itertools
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path

from . import doc as cutdoc
from .errors import Cancelled, OrbError
from .probe import ffmpeg_exe, ffmpeg_major, ffprobe_exe, has_filter, probe, script_args
from .titles import render_title

# gop_s: the longest keyframe interval (seconds). Short GOPs make every seek cheap (a seek decodes at most
# gop_s of frames), which is what keeps synced playback (the present page, Studio's monitors) smooth; the
# VBV cap (_vbv) keeps 1 s peaks within what a slow shareable-link connection can carry.
# lookahead (cut-lite): x264's own rc-lookahead for that x264 preset (veryfast 10, medium 40, slow 50); memory_plan
# may shorten it, never below the GOP.
# vbv (cut-lite): how the VBV maxrate scales (_vbv): "share" (preview, final: for watching over a shared link) or
# "master" (an upload master for X / YouTube, which re-encode it: a much higher cap).
PRESETS = {
    "preview": {"max_width": 960, "crf": 28, "x264": "veryfast", "audio_bitrate": "128k", "gop_s": 0.5,
                "lookahead": 10, "vbv": "share"},
    "final": {"max_width": None, "crf": 20, "x264": "medium", "audio_bitrate": "192k", "gop_s": 0.5,
              "lookahead": 40, "vbv": "share"},
    "master": {"max_width": None, "crf": 15, "x264": "slow", "audio_bitrate": "320k", "gop_s": 0.5,
               "lookahead": 50, "vbv": "master"},
}
VBV_REF_MBPS = 6.0  # the cap at 1920x1080, 30 fps; scaled by pixel rate
VBV_MIN_MBPS, VBV_MAX_MBPS = 4.0, 20.0
# cut-lite: master's cap: 20 Mbps at 1920x1080, 30 fps, scaled by the square root of the pixel rate (YouTube's own
# upload recommendations grow about that way: 4K60 gets 57 Mbps, where a linear scale would give 160), 10-100 Mbps
MASTER_VBV_REF_MBPS = 20.0
MASTER_VBV_MIN_MBPS, MASTER_VBV_MAX_MBPS = 10.0, 100.0
SR = 48000
EPS = 0.001  # seconds: a source frame this close after a frame's time still counts as on it
AUDIO_BATCH = 32


def cpu_count():
    """The CPUs this process may run on (its affinity on Linux: a container's cpuset), at least 1."""
    try:
        return max(1, len(os.sched_getaffinity(0)))
    except (AttributeError, OSError):
        return max(1, os.cpu_count() or 1)


AHEAD = max(1, min(4, cpu_count() // 2))  # at most this many segment processes started ahead of the encoder
MANIFEST_SCHEMA = "orb-cut-render/1"
# cut-lite: the raw frames on the encoder's pipe are already BT.709 TV range (the segments convert them);
# say so on the input, or ffmpeg >= 8 reads them as unspecified (BT.601) and converts them again to the
# BT.709 the output asks for, shifting every colour (red 255,0,0 came out 230,0,0 on ffmpeg 9).
RAW_INPUT_COLOR = ("-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv")


@dataclass
class Ramp:
    kind: str  # "in" | "out"
    alpha: bool  # True: to/from transparent (or silence); False: to/from black (dip to black)
    start: int
    length: int

    @property
    def end(self):
        return self.start + self.length


@dataclass
class Layer:
    """One clip's picture: visible on the timeline over [vis0, vis1)."""
    clip: dict
    track_index: int
    source: str  # video | image | title | solid
    path: str | None
    start: int
    end: int
    vis0: int
    vis1: int
    ramps: list = field(default_factory=list)
    info: dict = field(default_factory=dict)  # cut-lite: the media's width, height, pix_fmt, codec (memory estimates)


@dataclass
class Sound:
    """One clip's audio: heard over [a0, a1)."""
    clip: dict
    path: str
    start: int
    a0: int
    a1: int
    ramps: list = field(default_factory=list)


def fps_fraction(fps):
    return Fraction(fps).limit_denominator(1001)


def _fr(f):
    return f"{f.numerator}/{f.denominator}"


def output_size(doc, preset):
    """(width, height) of the render: the doc's size (preview: at most 960 wide), both even."""
    w, h = int(doc["width"]), int(doc["height"])
    mw = PRESETS[preset]["max_width"]
    if mw and w > mw:
        h = h * mw / w
        w = mw
    w, h = max(2, int(w) // 2 * 2), max(2, round(h) // 2 * 2)
    return w, h


def _vbv(w, h, fps, preset="final"):
    """(maxrate, bufsize) in kbit/s for an H.264 encode of w x h at fps with a preset.

    preview, final: maxrate = 6 Mbps x (w*h*fps) / (1920*1080*30), clamped to 4-20 Mbps. So 1080p30 gets 6M/12M
    and 1080p60 12M/24M.
    master (cut-lite): maxrate = 20 Mbps x sqrt((w*h*fps) / (1920*1080*30)), clamped to 10-100 Mbps. So 1080p30
    gets 20M, 1080p60 28M, 1440p60 38M, 4K30 40M and 4K60 57M.
    bufsize = 2 x maxrate."""
    rate = float(fps) if fps else 30.0
    ratio = (int(w) * int(h) * rate) / (1920 * 1080 * 30)
    if PRESETS[preset].get("vbv") == "master":
        mbps = min(MASTER_VBV_MAX_MBPS, max(MASTER_VBV_MIN_MBPS, MASTER_VBV_REF_MBPS * math.sqrt(ratio)))
    else:
        mbps = min(VBV_MAX_MBPS, max(VBV_MIN_MBPS, VBV_REF_MBPS * ratio))
    maxrate = int(round(mbps * 1000))
    return maxrate, 2 * maxrate


def gop_frames(fps, preset):
    """The keyframe interval, in frames, for a preset at fps (at least 1)."""
    return max(1, round(float(fps) * PRESETS[preset]["gop_s"]))


def video_encode_args(cfg, preset, fps, w, h, key_args=(), threads=None, lookahead=None):
    """The libx264 arguments of a render: CRF capped by VBV, a short closed GOP (x264's default is
    closed), keyframes forced at chapter/scene starts (key_args), High profile.

    The VBV buffer starts half full (1 s at maxrate, not x264's 90 %), so the first second of the file
    -- what a viewer joining over a slow link fetches first -- can't burst to ~2.5x maxrate.

    cut-lite: `threads` x264 threads (None: x264's 1.5 a core), `lookahead` its rc-lookahead (None: the
    preset's); memory_plan picks both."""
    g = gop_frames(fps, preset)
    maxrate, bufsize = _vbv(w, h, fps, preset)
    mem = (["-threads", str(threads)] if threads else []) + (["-rc-lookahead", str(lookahead)] if lookahead else [])
    return ["-c:v", "libx264", "-preset", cfg["x264"], "-crf", str(cfg["crf"]),
            "-maxrate", f"{maxrate}k", "-bufsize", f"{bufsize}k", "-rc_init_occupancy", f"{maxrate}k",
            "-pix_fmt", "yuv420p", "-profile:v", "high",
            "-g", str(g), "-keyint_min", str(g), *mem, *key_args]


def media_table(media_list=None, paths=None):
    """{media_id: {path, kind, has_audio, has_video}} from the cloud's media list and local paths."""
    out = {}
    info = {m["id"]: m for m in media_list or []}
    for mid, p in (paths or {}).items():
        m = info.get(mid) or {}
        out[mid] = {"path": str(p), "kind": m.get("kind"), "has_audio": m.get("has_audio"),
                    "has_video": None if m.get("kind") is None else m.get("kind") in ("video", "image")}
    return out


def _complete(entry):
    """Fill kind/has_audio/has_video by probing when the cloud didn't say (cut-lite: and a picture's width,
    height, pix_fmt and codec, which the memory estimates use)."""
    known = entry.get("kind") and entry.get("has_audio") is not None and entry.get("has_video") is not None
    if known and (entry["kind"] == "audio" or not entry["has_video"] or entry.get("width")):
        return entry
    pr = probe(entry["path"])
    entry["kind"] = entry.get("kind") or pr["kind"]
    if entry.get("has_audio") is None:
        entry["has_audio"] = pr["has_audio"]
    if entry.get("has_video") is None:
        entry["has_video"] = pr["has_video"] or pr["kind"] == "image"
    for k in ("width", "height", "pix_fmt", "codec"):
        if entry.get(k) is None:
            entry[k] = pr.get(k)
    return entry


def plan(doc, media, warn=None):
    """(layers bottom to top, sounds) for a normalized, valid document."""
    tracks = doc["tracks"]
    index = {t["id"]: i for i, t in enumerate(tracks)}
    by_track = {}
    for c in doc["clips"]:
        by_track.setdefault(c["track"], []).append(c)
    layers, sounds, missing = [], [], []
    for tid, cs in by_track.items():
        track = tracks[index[tid]]
        if track["hidden"]:
            continue
        cs.sort(key=lambda c: (c["start"], c["id"]))
        for j, c in enumerate(cs):
            prev = cs[j - 1] if j else None
            nxt = cs[j + 1] if j + 1 < len(cs) else None
            s0, e0 = c["start"], cutdoc.clip_end(c)
            if e0 <= s0:
                continue
            vis0, vis1 = s0, e0
            rv, ra = [], []
            tr = c.get("transition_in")
            if prev is not None and tr:
                ov = min(cutdoc.clip_end(prev) - s0, tr["frames"])
                if ov > 0:
                    if tr["kind"] == "crossfade":
                        rv.append(Ramp("in", True, s0, ov))
                        ra.append(Ramp("in", True, s0, ov))
                    else:
                        h = ov // 2
                        vis0 = s0 + h
                        rv.append(Ramp("in", False, s0 + h, ov - h))
                        ra.append(Ramp("in", True, s0 + h, ov - h))
            ntr = (nxt or {}).get("transition_in")
            if nxt is not None and ntr:
                ov = min(e0 - nxt["start"], ntr["frames"])
                if ov > 0:
                    if ntr["kind"] == "crossfade":
                        ra.append(Ramp("out", True, nxt["start"], ov))
                    else:
                        h = ov // 2
                        vis1 = nxt["start"] + h
                        if h:
                            rv.append(Ramp("out", False, nxt["start"], h))
                            ra.append(Ramp("out", True, nxt["start"], h))
            n = e0 - s0
            if c["fade_in"] > 0:
                f = min(c["fade_in"], n)
                rv.append(Ramp("in", True, s0, f))
                ra.append(Ramp("in", True, s0, f))
            if c["fade_out"] > 0:
                f = min(c["fade_out"], n)
                rv.append(Ramp("out", True, e0 - f, f))
                ra.append(Ramp("out", True, e0 - f, f))
            if vis1 <= vis0:
                continue
            gen = c.get("generator")
            mid = c.get("media")
            entry = None
            if mid:
                entry = media.get(mid)
                if entry is None or not entry.get("path") or not os.path.exists(entry["path"]):
                    missing.append((c, mid))
                    continue
                entry = _complete(entry)
            if track["kind"] in ("video", "overlay"):
                if gen and not mid:
                    src = gen.get("kind")
                    if src in ("title", "solid"):
                        layers.append(Layer(c, index[tid], src, None, s0, e0, vis0, vis1, rv))
                    elif warn:
                        warn(f"clip {c['id']}: this renderer does not draw {src!r} generators yet; left out")
                elif entry and entry.get("has_video"):
                    src = "image" if entry["kind"] == "image" else "video"
                    info = {k: entry.get(k) for k in ("width", "height", "pix_fmt", "codec")}
                    layers.append(Layer(c, index[tid], src, entry["path"], s0, e0, vis0, vis1, rv, info))
            if (entry and entry.get("has_audio") and entry["kind"] != "image" and not track["muted"]
                    and c["volume"] > 0):
                sounds.append(Sound(c, entry["path"], s0, vis0, vis1, ra))
    if missing:
        names = ", ".join(sorted({m for _c, m in missing}))
        raise OrbError(f"{len(missing)} clip(s) use media that is not on this computer ({names}): orb cut pull first")
    layers.sort(key=lambda L: (L.track_index, L.start, L.clip["id"]))
    return layers, sounds


def _origin(ramps, a):
    """Where a chain must begin so every ramp active at frame a starts at or after it."""
    return min([a] + [r.start for r in ramps if r.start < a < r.end])


def _hexcolor(rgba):
    r, g, b, a = rgba
    return f"0x{r:02x}{g:02x}{b:02x}" + (f"@{a:.4f}" if a < 1 else "")


# --------------------------------------------------------------------------- video


class _Ctx:
    def __init__(self, doc, W, H, tmp, cancel):
        self.doc, self.W, self.H, self.tmp, self.cancel = doc, W, H, Path(tmp), cancel
        self.fps = fps_fraction(doc["fps"])
        self.fps_f = float(self.fps)
        self.fps_s = _fr(self.fps)
        self.tb = _fr(1 / self.fps)
        bg = cutdoc.parse_color(doc.get("background"), default=(0, 0, 0, 1.0))
        self.bg = _hexcolor((bg[0], bg[1], bg[2], 1.0))
        self.scale = W / doc["width"]
        # cut-lite: a title's style.size is px at 1080 lines (the editor's unit: web generators.ts, the registry)
        self.title_scale = self.scale * doc["height"] / 1080
        self.titles = {}
        self.frame_bytes = W * H * 3 // 2
        major = ffmpeg_major()
        self.vsync = ["-fps_mode", "passthrough"] if major >= 5 or major == 0 else ["-vsync", "passthrough"]
        # cut-lite: ffmpeg >= 6 queues 8 packets (here: 8 raw frames) for each output's muxer thread unless told
        # otherwise (an output -thread_queue_size; 5.1 refuses it there)
        self.out_queue = ["-thread_queue_size", "1"] if major >= 6 else []
        # cut-lite: ffmpeg 7.x reads a segment's videos with `movie` sources inside the graph (see _movie_chain)
        self.pull = major == 7 and has_filter("movie")
        self.n_scripts = 0
        self.warned = set()

    def script(self, text):
        self.n_scripts += 1
        p = self.tmp / f"graph{self.n_scripts}.txt"
        p.write_text(text, encoding="utf-8")
        return p


def _fit(fit, W, H):
    if fit == "cover":
        return [f"scale=w={W}:h={H}:force_original_aspect_ratio=increase", f"crop={W}:{H}", "setsar=1"]
    if fit == "fill":
        return [f"scale=w={W}:h={H}", "setsar=1"]
    return [f"scale=w={W}:h={H}:force_original_aspect_ratio=decrease:force_divisible_by=2", "setsar=1"]


def _title_png(ctx, layer, warn):
    cid = layer.clip["id"]
    if cid not in ctx.titles:
        out = ctx.tmp / f"title-{len(ctx.titles)}.png"
        got = render_title(layer.clip.get("generator") or {}, ctx.W, ctx.H, ctx.title_scale, out,
                           cutdoc.transform_of(layer.clip))  # cut-lite: title_scale, transform
        if got is None and "titles" not in ctx.warned:
            ctx.warned.add("titles")
            if warn:
                warn("titles need Pillow or an ffmpeg with drawtext: title clips are left out")
        ctx.titles[cid] = str(got) if got else None
    return ctx.titles[cid]


# --------------------------------------------------------------------------- ffmpeg 7.x: pulled sources (cut-lite)
#
# ffmpeg 7.0 and 7.1 demux and decode every -i input in threads of its own, and the filter graph's thread takes whichever
# input's frames are ready (fftools/ffmpeg_sched.c, ffmpeg_filter.c). While one layer is slow to give its first frame
# (it decodes from a keyframe long before its in point: frieze-4pass has a single keyframe, so a seek 2.9 s in decodes
# 70 frames first), the other layers' frames keep flowing into the graph and their composites (1080p RGBA, 8 MB each)
# wait at that layer's overlay: up to the whole segment. The 8-layer segment of cut b4fdb6c2 held 1.8-1.9 GB this way
# on Debian trixie's ffmpeg 7.1.5 (0.4 GB for its first frame, about 36 MB more a frame), at any pace the encoder read;
# -thread_queue_size, -filter_threads, -filter_complex_threads and malloc settings did not change it. ffmpeg 5.1 reads
# one packet of the input the graph asks for at a time; 8.1 and 9 do not run ahead like this.
# So on 7.x a segment's videos are `movie` sources inside the graph, decoded in the graph's thread only when an overlay
# asks for their next frame (as 5.1 does): that segment then holds 0.43 GB and takes about as long. Each gives exactly
# the frames `-ss T -noaccurate_seek -i FILE` + [k:v:0] gives: the same stream and seek (the keyframe at or before
# T + the file's start time), timestamps moved by the offset ffmpeg's demuxer adds (rounded as it rounds), the display
# matrix applied as ffmpeg's autorotate applies it, and the last frame lasting its duration at the end of the file
# (tpad clones it at its own timestamp, so the stream ends where ffmpeg's decoder ends it).


def _c_round(x):
    return math.copysign(math.floor(abs(x) + 0.5), x)


def _autorotate(side_data):
    """The filters ffmpeg's autorotate puts after a video input with this stream side data (ffmpeg 7.1,
    configure_input_video_filter), or None when it has a display matrix this can't read."""
    sd = next((d for d in side_data if d.get("side_data_type") == "Display Matrix"), None)
    if sd is None:
        return ()
    try:
        m = [int(x) for row in str(sd["displaymatrix"]).strip().splitlines() for x in row.split(":", 1)[1].split()]
    except (KeyError, IndexError, ValueError):
        return None
    if len(m) != 9:
        return None
    s0, s1 = math.hypot(m[0] / 65536, m[3] / 65536), math.hypot(m[1] / 65536, m[4] / 65536)
    if s0 == 0 or s1 == 0:  # av_display_rotation_get: NAN, and ffmpeg adds nothing
        return ()
    theta = -_c_round(-math.atan2(m[1] / 65536 / s1, m[0] / 65536 / s0) * 180 / math.pi)  # get_rotation
    theta -= 360 * math.floor(theta / 360 + 0.9 / 360)
    if abs(theta - 90) < 1:
        return ("transpose=" + ("cclock_flip" if m[3] > 0 else "clock"),)
    if abs(theta - 180) < 1:
        return tuple(f for f, on in (("hflip", m[0] < 0), ("vflip", m[4] < 0)) if on)
    if abs(theta - 270) < 1:
        return ("transpose=" + ("clock_flip" if m[3] < 0 else "cclock"),)
    if abs(theta) > 1:
        return (f"rotate={theta:f}*PI/180",)
    return ("vflip",) if abs(theta) < 1 and m[4] < 0 else ()


@functools.lru_cache(maxsize=512)
def _video_source(path):
    """(index, time base, start time in microseconds, autorotate filters) of a file's first video stream (what
    [k:v:0] reads), or None when ffprobe can't tell: that layer then stays an -i input."""
    try:
        r = subprocess.run([ffprobe_exe(), "-v", "error", "-print_format", "json", "-show_format", "-show_streams",
                            str(path)], capture_output=True, timeout=120, check=False)
        info = json.loads(r.stdout or b"{}")
        v = next(s for s in info.get("streams") or [] if s.get("codec_type") == "video")
        tb, fr = Fraction(v["time_base"]), Fraction(v["r_frame_rate"])
        start = (info.get("format") or {}).get("start_time")
        start_us = round(float(start) * 1e6) if start not in (None, "N/A") else 0
        index = int(v["index"])
    except (OSError, subprocess.SubprocessError, OrbError, StopIteration, KeyError, TypeError, ValueError,
            ZeroDivisionError):
        return None
    rot = _autorotate(v.get("side_data_list") or [])
    if tb <= 0 or fr <= 0 or rot is None:  # tpad needs the frame rate
        return None
    return index, tb, start_us, rot


def _lavfi_value(s):
    """`s` as a filter option's value in a filter graph: escaped for the option parser, then for the graph's."""
    once = re.sub(r"([\\':\s])", r"\\\1", str(s))
    return re.sub(r"([\\'\[\],;\s])", r"\\\1", once)


def _movie_chain(L, ss, threads):
    """The filters that give video layer L's frames exactly as `-ss <ss> -noaccurate_seek -i L.path` + [k:v:0] gives
    them, from a `movie` source (ffmpeg 7.x, above), or None (L stays an -i input). ss: the -ss string (6 decimals)."""
    src = _video_source(L.path)
    if src is None:
        return None
    index, tb, start_us, rotate = src
    whole, _, frac = ss.partition(".")
    us = int(whole) * 1_000_000 + int(frac.ljust(6, "0")[:6]) + start_us
    num = tb.numerator * 1_000_000  # av_rescale_q(us, 1/1000000, tb): to nearest, halves away from zero
    off = (abs(us) * tb.denominator + num // 2) // num * (1 if us >= 0 else -1)
    return [f"movie=filename={_lavfi_value(L.path)}:si={index}:seek_point={ss}:dec_threads={threads or 0}", *rotate,
            "tpad=stop=1:stop_mode=clone", f"setpts=PTS{-off:+d}"]


def segment_command(ctx, active, a, b, warn=None, threads=None):
    """The ffmpeg command that writes frames [a, b) of the picture as raw yuv420p to stdout.

    cut-lite: a clip with a transform (x, y, scale) is fitted by its `fit` into the frame scaled by `scale`
    (one resample: the fitted picture times `scale`), then overlaid with its centre at (x * W, y * H) (a title
    draws its block there itself, titles.py); without one, the graph is exactly upstream's.

    cut-lite: `threads` decoder threads per video input (`-threads N`; None: ffmpeg's default, cores + 1 frame
    threads each, which is what made an 8-layer segment take 1.3 GB). The pictures are the same either way.

    cut-lite: on ffmpeg 7.x (ctx.pull) the videos are `movie` sources in the graph instead of -i inputs (_movie_chain:
    the same frames, without 7.x buffering a many-layer segment)."""
    W, H = ctx.W, ctx.H
    inputs, lines = [], [f"color=c={ctx.bg}:s={W}x{H}:r={ctx.fps_s},format=rgba[b0]"]
    cur, k = "b0", -1
    for i, L in enumerate(active):
        c = L.clip
        o = _origin(L.ramps, a)
        lead = a - o
        tf = cutdoc.transform_of(c) if L.source != "title" else None
        fw, fh = (max(2, round(W * tf[2])), max(2, round(H * tf[2]))) if tf else (W, H)
        if L.source == "video":
            t = (c["in"] + (o - L.start) * c["speed"]) / ctx.fps_f
            ss = f"{max(0.0, t):.6f}"
            movie = _movie_chain(L, ss, threads) if ctx.pull else None
            if movie:
                src = ""
            else:
                k += 1
                dec = ["-threads", str(threads)] if threads else []
                inputs += [*dec, "-ss", ss, "-noaccurate_seek", "-i", L.path]
                src = f"[{k}:v:0]"
            # cut-lite: trim=end_frame ends the layer's input once the segment has its frames, so ffmpeg stops
            # decoding it (a fast input no longer decodes ahead into the graph while a slow one holds it up)
            chain = [*(movie or []), f"setpts=PTS/{c['speed']!r}-{EPS}/TB", f"fps=fps={ctx.fps_s}:round=up",
                     "trim=start=0", "setpts=PTS-STARTPTS", f"trim=end_frame={b - o}", *_fit(c["fit"], fw, fh),
                     "format=rgba"]
        elif L.source in ("image", "title"):
            path = L.path if L.source == "image" else _title_png(ctx, L, warn)
            if not path:
                continue
            k += 1
            inputs += ["-i", path]
            src = f"[{k}:v:0]"
            fit = _fit(c["fit"], fw, fh) if L.source == "image" else []
            chain = [*fit, "format=rgba", "loop=loop=-1:size=1:start=0", f"settb=expr={ctx.tb}", "setpts=N"]
        else:  # solid
            col = cutdoc.parse_color((c.get("generator") or {}).get("color"), default=(0, 0, 0, 1.0))
            src = ""
            chain = [f"color=c={_hexcolor(col)}:s={fw}x{fh}:r={ctx.fps_s}", "format=rgba"]
        fades = [f"fade=t={r.kind}:s={r.start - o}:n={r.length}:alpha={1 if r.alpha else 0}"
                 for r in L.ramps if r.start < b and r.end > a and r.length > 0]
        if fades:  # planar: on packed rgba a colour fade (alpha=0) would fade the alpha channel too
            chain += ["format=gbrap", *fades, "format=rgba"]
        if c["opacity"] < 1:
            chain.append(f"colorchannelmixer=aa={c['opacity']:.4f}")
        if lead:
            chain += [f"trim=start_frame={lead}", "setpts=PTS-STARTPTS"]
        lines.append(src + ",".join(chain) + f"[l{i}]")
        if tf:  # cut-lite: the layer's centre at (x * W, y * H), to the nearest pixel
            pos = f"x=floor({tf[0] * W!r}-overlay_w/2+0.5):y=floor({tf[1] * H!r}-overlay_h/2+0.5)"
        else:
            pos = "x=(main_w-overlay_w)/2:y=(main_h-overlay_h)/2"
        lines.append(f"[{cur}][l{i}]overlay={pos}:format=rgb:eof_action=repeat[c{i}]")
        cur = f"c{i}"
    lines.append(f"[{cur}]scale=out_color_matrix=bt709:out_range=tv,format=yuv420p[out]")
    script = ctx.script(";\n".join(lines))
    return [ffmpeg_exe(), "-v", "error", "-nostdin", "-hide_banner", *inputs, *script_args(script),
            "-map", "[out]", "-frames:v", str(b - a), *ctx.vsync, *ctx.out_queue, "-f", "rawvideo", "-pix_fmt",
            "yuv420p", "pipe:1"]


def background_frame(ctx):
    """One raw yuv420p frame of the background colour (converted exactly as the segments convert)."""
    cmd = [ffmpeg_exe(), "-v", "error", "-nostdin", "-f", "lavfi", "-i",
           (f"color=c={ctx.bg}:s={ctx.W}x{ctx.H}:r={ctx.fps_s},format=rgba,"
            "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p"),
           "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"]
    r = subprocess.run(cmd, capture_output=True, timeout=120, check=False)
    if r.returncode != 0 or len(r.stdout) != ctx.frame_bytes:
        raise OrbError("ffmpeg could not make the background frame: " + r.stderr.decode("utf-8", "replace")[-300:])
    return r.stdout


def segments(layers, r0, r1):
    """[(a, b, [layers visible over all of [a, b)])] covering [r0, r1)."""
    cuts = {r0, r1}
    for L in layers:
        for f in (L.vis0, L.vis1):
            if r0 < f < r1:
                cuts.add(f)
    cuts = sorted(cuts)
    out = []
    for a, b in itertools.pairwise(cuts):
        out.append((a, b, [L for L in layers if L.vis0 <= a and L.vis1 >= b]))
    return out


# --------------------------------------------------------------------------- memory (cut-lite)
#
# The server runs the renderer inside its systemd service (MemoryMax 1.8 GiB, no swap): when a render's processes
# outgrow what the Node server leaves, the kernel kills the whole service. A section with 8 video layers on screen
# (a 1080p card, a 1080p ProRes 4444 overlay, six small windows) took 3.3 GB on a 12-core machine: every input
# decoded with cores + 1 frame threads (1.3 GB for the 8-layer segment, 0.55 GB for 2 layers), 4 segments ran
# ahead at once, and x264 at its default 1.5 threads per core held 0.76 GB. So memory_plan fits a render in
# ORB_RENDER_MEMORY_MB. The estimates below are the decoded frames each process holds, calibrated on ffmpeg 9.0
# with every queue full (a segment waiting on its pipe); ffmpeg 5.1 (the server's), without the threads and queues
# of >= 7, holds less. ffmpeg 7.x is the exception: it lets a many-layer segment buffer most of its frames in the
# graph (8.1 and 9 do not), which no estimate here covers. Measurements: renderer/README.md (Memory).
#
# The encoder (4K, cut-lite): x264 holds about 2 raw frames per look-ahead frame (the picture and its half-size
# copies), 23 MiB at 3840x2160, so at 4K x264 alone needs 624 MiB at 1 thread and lookahead 10 and 1090 MiB at
# lookahead 30 (Debian trixie's ffmpeg 7.1, measured). The encoder model below is calibrated there, at 4K and
# 1080p, with flow control (_EncoderFlow) keeping ffmpeg's own queues in front of x264 (26 raw frames, 309 MiB at
# 4K) empty. A 4K60 render can't fit 900 MB at any x264 setting worth a final: memory_plan then lets it use what
# the service has left (service_room) at 1 thread, or refuses it, instead of letting the kernel kill the service.

MEMORY_MB = 900  # ORB_RENDER_MEMORY_MB's default: the renderer beside the Node server in a 1.8 GiB service
_MB = 1 << 20
PROC_MB = 20  # an ffmpeg before any frame: code, libraries, contexts
ENC_PROC_MB = 55  # the encoder's ffmpeg and x264 before any frame (x264's per-thread and rate-control buffers)
PY_MB = 30  # this python
INPUT_MB = 12  # per input: demuxer, decoder and filter contexts, packets
HELD = 4  # decoded frames an input holds besides those of its decoding threads (the queue to the filter graph)
DPB = 7  # reference and reordering frames of an inter-coded source (H.264, HEVC, VP9, ...)
OUT_HELD = 10  # raw frames a segment holds for its pipe (8 queued to the rawvideo encoder, the muxer's, one)
ENC_QUEUED = 26  # raw frames ffmpeg 7.x queues in front of x264 when nothing holds them back (3 queues of 8 + 1 each)
# raw frames _EncoderFlow lets the encoder hold beyond x264's own delay: FLOW_SLACK_MB of them, 4 to 32 (3840x2160: 4,
# 1920x1080: 11). Fewer starve x264 between two progress reports (a 1080p final took 1.6x as long with 4)
FLOW_SLACK_MB, FLOW_SLACK_MIN, FLOW_SLACK_MAX = 32, 4, 32
FLOW_REPORT_S = "0.05"  # the encoder's -stats_period: how often it says how many frames it has written
FLOW_STALL_S = 20.0  # a write that waits this long with no frame encoded widens the window (never a deadlock)
# x264's frames, in raw frames (w*h*3/2), measured on ffmpeg 7.1 at 3840x2160 and 1920x1080 (renderer/README.md):
# a base, each frame thread (its reconstructed picture and buffers), each frame in the look-ahead (and the
# threaded look-ahead's B-frames + 1 when threads > 1), each reference above 3 (slow keeps 5)
X264_BASE, X264_THREAD, X264_LOOKAHEAD, X264_REF = 23.0, 5.5, 1.96, 2.3
X264_BFRAMES = 3  # every x264 preset used here (veryfast, medium, slow)
X264_REFS = {"ultrafast": 1, "superfast": 1, "veryfast": 1, "faster": 2, "fast": 2, "medium": 3, "slow": 5,
             "slower": 8, "veryslow": 16, "placebo": 16}
X264_TRELLIS = frozenset({"slow", "slower", "veryslow", "placebo"})  # b-adapt 2: x264 decides 4x the B-frames ahead
SERVICE_HEADROOM_MB = 250  # what service_room leaves the Node server and anything else in the service
CGROUP_ROOT, PROC_SELF = Path("/sys/fs/cgroup"), Path("/proc/self")  # where service_room reads (tests move them)
AUTO = object()  # memory_plan(room=AUTO): read the service's limit (service_room)
LOOKAHEAD_FLOOR = 10  # within the service's room, x264's look-ahead may go below the GOP down to preview's (10)
SEG_SHARE = 0.25  # the segments keep at least this share of the budget, or what the heaviest needs alone
ENC_THREADS_MIN = 2  # x264 threads memory_plan keeps (one thread encodes at half the speed)
DEC_THREADS_MAX = 4  # decoder threads per input at most (decoding is rarely what limits a render)
INTRA_CODECS = frozenset({"prores", "dnxhd", "mjpeg", "png", "rawvideo", "v210", "qtrle", "ffv1", "utvideo",
                          "huffyuv", "ffvhuff", "cfhd", "hap", "jpeg2000", "tiff", "bmp", "gif", "webp"})
_DEEP = re.compile(r"p9|p1[0-6]|[0-9](le|be)$|48|64|p01|y21")


def memory_budget():
    """The memory (bytes) a render's processes may use together: ORB_RENDER_MEMORY_MB (at least 256; anything that
    is not a number counts as unset). Unset: 900 MB (the server: Linux, inside its 1.8 GiB service); on macOS (a
    workstation: `ocl serve`) an eighth of the RAM when that is more, so a Mac renders about as fast as before."""
    raw = os.environ.get("ORB_RENDER_MEMORY_MB", "").strip()
    try:
        mb = float(raw) if raw else None
    except ValueError:
        mb = None
    if mb is None or not math.isfinite(mb):  # unset, not a number, nan, inf
        mb = MEMORY_MB
        if sys.platform == "darwin":
            try:
                mb = max(mb, os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") / 8 / _MB)
            except (ValueError, OSError):
                pass
    return int(max(256.0, mb) * _MB)


def frame_bytes(w, h, pix_fmt=None):
    """Bytes of one decoded w x h picture in `pix_fmt` (ffprobe's name; unknown: 4 a pixel)."""
    f = (pix_fmt or "").lower()
    if not f:
        return int(w * h * 4)
    if any(k in f for k in ("420", "411", "nv12", "nv21", "p010", "p012", "p016")):
        n = 1.5
    elif any(k in f for k in ("422", "440", "nv16", "nv20", "yuyv", "uyvy", "yvyu", "y210", "y212", "v210")):
        n = 2.0
    elif f.startswith(("gray", "y8", "pal8", "mono")):
        n = 1.0
    elif f.startswith("ya"):  # grey + alpha
        n = 2.0
    elif f.startswith(("rgba", "bgra", "argb", "abgr", "rgb0", "bgr0", "0rgb", "0bgr", "gbrap", "x2")):
        n = 4.0
    else:  # 4:4:4 and RGB
        n = 3.0
    if f.startswith("yuva"):
        n += 1.0
    depth = 4 if "f32" in f else 2 if _DEEP.search(f) else 1
    return int(w * h * n * depth)


def _layer_bytes(ctx, L, threads):
    """What a layer adds to its segment's ffmpeg: its input's frames (a video: HELD + one a decoding thread, and
    unless it is intra-only another a thread + DPB; a still: two), its fitted RGBA picture (two) and the two
    composite frames its overlay holds."""
    W, H = ctx.W, ctx.H
    tf = cutdoc.transform_of(L.clip) if L.source != "title" else None
    fw, fh = (max(2, round(W * tf[2])), max(2, round(H * tf[2]))) if tf else (W, H)
    own = 2 * fw * fh * 4 + 2 * W * H * 4
    if L.source == "solid":
        return own
    if L.source == "title":  # a full-frame RGBA PNG
        return INPUT_MB * _MB + 2 * W * H * 4 + own
    i = L.info or {}
    fb = frame_bytes(i.get("width") or W, i.get("height") or H, i.get("pix_fmt"))
    if L.source == "image":
        return INPUT_MB * _MB + 2 * fb + own
    threads = max(1, threads)
    held = HELD + threads + (0 if i.get("codec") in INTRA_CODECS else threads + DPB)
    return INPUT_MB * _MB + held * fb + own


def segment_bytes(ctx, active, threads=1):
    """Estimated peak memory (bytes) of segment_command's ffmpeg for these layers with `threads` decoder threads
    per video input: the process, the frames waiting for its pipe, the background, the layers."""
    W, H = ctx.W, ctx.H
    if not active:
        return 0
    return (PROC_MB * _MB + OUT_HELD * (W * H * 3 // 2) + W * H * 4
            + sum(_layer_bytes(ctx, L, threads) for L in active))


def flow_slack(W, H):
    """Raw frames _EncoderFlow lets the encoder hold beyond x264's delay for a W x H picture (FLOW_SLACK_*)."""
    return max(FLOW_SLACK_MIN, min(FLOW_SLACK_MAX, round(FLOW_SLACK_MB * _MB / (W * H * 3 // 2))))


def encoder_bytes(W, H, threads, lookahead, x264="medium", queued=None):
    """Estimated peak memory (bytes) of the encoder's ffmpeg at an x264 preset: the raw frames queued in front of x264
    (`queued`; None: what _EncoderFlow lets in, flow_slack + 2; ENC_QUEUED without it) and x264's own (X264_*).
    Measured on ffmpeg 7.1 (MiB, nothing queued): 3840x2160 medium 1 thread lookahead 10 / 15 / 30: 624 / 742 / 1090,
    2 threads 15 / 30: 888 / 1235, 3 threads 30: 1313, slow 1 thread 30: 1144; 1920x1080 medium 1 thread 15: 231,
    3 threads 40: 440; 960x540 veryfast 3 threads 10: 107."""
    raw = W * H * 3 // 2
    queued = flow_slack(W, H) + 2 if queued is None else queued
    t = max(1, int(threads))
    sync = X264_BFRAMES + 1 if t > 1 else 0  # x264's threaded look-ahead (sync-lookahead auto)
    refs = max(0, X264_REFS.get(x264, 3) - 3)
    frames = X264_BASE + X264_THREAD * t + X264_LOOKAHEAD * (lookahead + sync) + X264_REF * refs
    return ENC_PROC_MB * _MB + int(raw * (queued + frames))


def x264_delay(x264, threads, lookahead):
    """Frames x264 takes in before it gives one back (x264's encoder.c, i_delay): the look-ahead (at least the B-frames,
    4x them with b-adapt 2), one per extra frame thread, the threaded look-ahead's B-frames + 1, and one more for
    ffmpeg's libx264 wrapper."""
    t = max(1, int(threads))
    b = X264_BFRAMES * 4 if x264 in X264_TRELLIS else X264_BFRAMES
    return max(b, int(lookahead)) + (t - 1) + (X264_BFRAMES + 1 if t > 1 else 0) + 1


def _read(path):
    try:
        return Path(path).read_text().strip()
    except OSError:
        return None


def service_room():
    """Bytes the service this renderer runs in can still give a render (cut-lite), or None when no limit is known
    (macOS, cgroup v1, an unlimited cgroup).

    The limit is the lowest memory.high / memory.max from this process's cgroup (Linux, cgroup v2: the server's
    systemd service) up to the root of its cgroup namespace. From it go what that cgroup holds now that can't be
    reclaimed (memory.current less its file cache, shared memory kept: the Node server, mostly), less this
    process's own (memory_plan counts it as PY_MB), and SERVICE_HEADROOM_MB for whatever else the service does
    while the render runs."""
    if not sys.platform.startswith("linux"):
        return None
    rel = next((ln.strip()[3:] for ln in (_read(PROC_SELF / "cgroup") or "").splitlines() if ln.startswith("0::")),
               None)
    if rel is None:
        return None
    root = CGROUP_ROOT
    cg = root / rel.lstrip("/")
    best = None
    while True:
        for name in ("memory.max", "memory.high"):
            v = _read(cg / name)
            if v and v.isdigit() and (best is None or int(v) < best[0]):
                best = (int(v), cg)
        if cg == root or root not in cg.parents:
            break
        cg = cg.parent
    if best is None:
        return None
    limit, at = best
    cur = _read(at / "memory.current")
    stat = {}
    for ln in (_read(at / "memory.stat") or "").splitlines():
        k, _, v = ln.partition(" ")
        if v.strip().isdigit():
            stat[k] = int(v)
    used = (int(cur) if cur and cur.isdigit() else 0) - stat.get("file", 0) + stat.get("shmem", 0)
    own = 0
    for ln in (_read(PROC_SELF / "status") or "").splitlines():
        if ln.startswith("RssAnon:"):
            own = int(ln.split()[1]) * 1024
    return limit - max(0, used - own) - SERVICE_HEADROOM_MB * _MB


def decoder_threads(ctx, active, share, cpus=None):
    """Decoder threads per video input for a segment: the most (1 to min(DEC_THREADS_MAX, cpus)) whose estimate
    fits `share` bytes, else 1."""
    n = max(1, min(DEC_THREADS_MAX, cpu_count() if cpus is None else cpus))
    while n > 1 and segment_bytes(ctx, active, n) > share:
        n -= 1
    return n


@dataclass
class MemoryPlan:
    budget: int  # bytes for the whole render (this python, the encoder, the segments)
    enc_threads: int  # x264 threads
    lookahead: int | None  # x264 rc-lookahead (None: the preset's own)
    seg_budget: int  # bytes the segment processes in flight may use together
    seg_threads: list  # decoder threads per video input, per segment
    seg_bytes: list  # the estimate of each segment (0: a gap)
    need: int = 0  # the estimate of the render at its peak: this python, the encoder and the heaviest segment
    room: int | None = None  # what the service can give the render (service_room); None: no limit known
    over_budget: bool = False  # it can't keep to `budget` (a 4K picture): 1 x264 thread, within `room`
    flow_window: int = 0  # frames _EncoderFlow lets into the encoder (x264's delay + flow_slack)


def _gb(n):
    return f"{n / 1e9:.2f} GB" if n >= 1e9 else f"{max(0, n) / 1e6:.0f} MB"


def memory_plan(ctx, segs, preset, budget=None, cpus=None, room=AUTO):
    """Fit a render in `budget` bytes (default memory_budget()); `segs` as segments() gives them.

    * The segments keep what the heaviest one needs alone with one decoder thread per input, at least SEG_SHARE
      of the budget; the encoder gets the rest: x264's own thread count (1.5 a core) down to ENC_THREADS_MIN
      while it does not fit, then (only then) a shorter rc-lookahead, never below the GOP: mb-tree never looks
      past a keyframe, so only the VBV's planning horizon gets shorter.
    * cut-lite (4K): when that still does not fit, 1 x264 thread, with the longest look-ahead that fits again.
    * cut-lite (4K): when even 1 thread and the GOP's look-ahead do not fit, the render can't keep to the budget
      (x264 alone holds 1.1 GB at 3840x2160 there). `room` is what the service can give it (default
      service_room(); None: no limit known, e.g. a Mac): the render runs at 1 thread with the longest look-ahead
      that fits `room` (over_budget; render() says so in a warning): the GOP's or more when it fits, else down to
      preview's (LOOKAHEAD_FLOOR); when even that does not fit, memory_plan refuses it (OrbError) rather than
      letting the kernel kill the service.
      Without a known limit it runs at 1 thread and the GOP's look-ahead, over the budget, as a heavy section
      always has.
    * Each segment decodes with as many threads per input (up to DEC_THREADS_MAX, the cores) as fit half of
      what the segments have, so another can run ahead of it.
    * render() starts segments ahead (at most AHEAD) only while the ones in flight fit `seg_budget`: an 8-layer
      segment runs alone, 1-2-layer ones still pipeline. The one the encoder needs always starts.
    More cores never mean more than the budget (or than `room`)."""
    budget = memory_budget() if budget is None else int(budget)
    room = service_room() if room is AUTO else (None if room is None else int(room))
    cpus = cpu_count() if cpus is None else max(1, int(cpus))
    cfg = PRESETS[preset]
    x264 = cfg["x264"]
    W, H = ctx.W, ctx.H
    soft = budget if room is None else min(budget, room)
    fixed = PY_MB * _MB + 2 * ctx.frame_bytes
    rest = soft - fixed
    heaviest = max([segment_bytes(ctx, act, 1) for _a, _b, act in segs] or [0])
    enc_room = rest - max(heaviest, int(soft * SEG_SHARE))

    def enc(t, la):
        return encoder_bytes(W, H, t, la, x264)

    t = max(1, cpus * 3 // 2)
    t_min = min(ENC_THREADS_MIN, t)
    la_max = cfg["lookahead"]
    la = la_max
    la_min = min(la, gop_frames(ctx.fps_f, preset))
    while t > t_min and enc(t, la) > enc_room:
        t -= 1
    while la > la_min and enc(t, la) > enc_room:
        la -= 1
    if enc(t, la) > enc_room and t > 1:  # cut-lite: 1 thread, then the longest look-ahead that fits again
        t = 1
        while la < la_max and enc(t, la + 1) <= enc_room:
            la += 1
    over = enc(t, la) > enc_room
    limit = soft
    if over:
        t = 1
        if room is not None:
            limit = room
            hard = room - fixed - heaviest
            floor = min(la_min, LOOKAHEAD_FLOOR)  # below the GOP only as far as preview's look-ahead
            if enc(t, floor) > hard:
                need = fixed + heaviest + enc(t, floor)
                raise OrbError(
                    f"this export needs about {_gb(need)} of memory ({W}x{H} at {ctx.doc['fps']} fps, {preset}: "
                    f"x264 with 1 thread and a {floor}-frame look-ahead), more than this server can give a render "
                    f"now (about {_gb(max(0, room))}): export it with the preview preset or at a smaller size, or "
                    "render it on a computer with more memory")
            la = floor
            while la < la_max and enc(t, la + 1) <= hard:
                la += 1
    seg_budget = limit - fixed - enc(t, la)
    threads = [decoder_threads(ctx, act, seg_budget / 2, cpus) for _a, _b, act in segs]
    sizes = [segment_bytes(ctx, act, n) for (_a, _b, act), n in zip(segs, threads)]
    return MemoryPlan(budget, t, None if la == la_max else la, seg_budget, threads, sizes,
                      need=fixed + enc(t, la) + max(sizes or [0]), room=room, over_budget=over,
                      flow_window=x264_delay(x264, t, la) + flow_slack(W, H))


class _EncoderFlow:
    """cut-lite: flow control in front of the encoder. Whenever x264 is the slowest step (always at 4K), ffmpeg 7.x
    fills the fixed queues between its stdin and x264 (demuxer, decoder, filter: 8 each): about 26 raw frames,
    0.33 GB at 3840x2160. The encoder reports the frames it has written out (-progress: `frame=`), and render()
    writes a frame into its stdin only while fewer than `window` (x264's own delay + flow_slack) are inside it.
    The frames and their order are the same; only when they are written changes. If the count stops while a write
    waits (an ffmpeg that counts differently, a delay this misses), the window grows after FLOW_STALL_S: it slows a
    render down at worst, never deadlocks it. ffmpeg 5.1 (single-threaded, no such queues) counts the frames it
    hands x264 instead, so there the window only ever holds back frames ffmpeg has not read yet."""

    def __init__(self, window, stall_s=FLOW_STALL_S):
        self.window = max(1, int(window))
        self.stall_s = stall_s
        self.encoded = 0
        self.alive = True
        self.grown = 0
        self.cv = threading.Condition()

    def follow(self, stream):
        """Read the encoder's -progress output to its end (a thread): `frame=N` is how many frames it has written."""
        try:
            for line in stream:
                if line.startswith(b"frame="):
                    try:
                        n = int(line[6:].strip() or 0)
                    except ValueError:
                        continue
                    with self.cv:
                        if n > self.encoded:
                            self.encoded = n
                            self.cv.notify_all()
        except (OSError, ValueError):
            pass
        finally:
            with self.cv:
                self.alive = False
                self.cv.notify_all()

    def wait(self, written, cancel):
        """Return once a frame may follow the `written` ones already in the encoder (at once when it has ended)."""
        with self.cv:
            last, since = self.encoded, time.monotonic()
            while self.alive and written - self.encoded >= self.window:
                if cancel.is_set():
                    raise Cancelled("render cancelled")
                self.cv.wait(0.2)
                now = time.monotonic()
                if self.encoded != last:
                    last, since = self.encoded, now
                elif now - since >= self.stall_s:
                    self.window += max(4, self.window // 2)
                    self.grown += 1
                    since = now


class _Seg:
    """A running segment process (stderr to a file, so a full pipe never blocks it)."""

    def __init__(self, cmd, n, tmp):
        self.n = n
        self.err = tempfile.TemporaryFile(dir=tmp)  # noqa: SIM115 - closed in close()
        self.proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=self.err,
                                     bufsize=0)

    def stderr_tail(self):
        try:
            self.err.seek(0)
            return " / ".join(self.err.read().decode("utf-8", "replace").strip().splitlines()[-4:])
        except OSError:
            return ""

    def kill(self):
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait()
        if self.proc.stdout:
            self.proc.stdout.close()
        self.err.close()


def _read_full(f, mv):
    got = 0
    while got < len(mv):
        n = f.readinto(mv[got:])
        if not n:
            break
        got += n
    return got


# --------------------------------------------------------------------------- audio


def _atempo(speed):
    out, s = [], float(speed)
    while s > 2.0 + 1e-9:
        out.append("atempo=2.0")
        s /= 2.0
    while s < 0.5 - 1e-9:
        out.append("atempo=0.5")
        s /= 0.5
    if abs(s - 1.0) > 1e-9:
        out.append(f"atempo={s:.6f}")
    return out


def _sample(f, r0, fps):
    return cutdoc.round_half_up((f - r0) * SR / fps)


def _sound_chain(snd, k, r0, r1, fps):
    """(input args, filter chain ending in [a<k>]) for one clip's audio within [r0, r1), or None."""
    c = snd.clip
    a0, a1 = max(snd.a0, r0), min(snd.a1, r1)
    if a1 <= a0:
        return None
    o = _origin(snd.ramps, a0)
    t = (c["in"] + (o - snd.start) * c["speed"]) / fps
    s = lambda f: _sample(f, r0, fps)
    length, lead = s(a1) - s(o), s(a0) - s(o)
    chain = [f"aresample={SR}", f"aformat=sample_fmts=fltp:sample_rates={SR}:channel_layouts=stereo",
             *_atempo(c["speed"]), f"atrim=end_sample={length}", f"apad=whole_len={length}", "asetpts=N/SR/TB"]
    for r in snd.ramps:
        if r.start < a1 and r.end > a0 and r.length > 0:
            chain.append(f"afade=t={r.kind}:ss={s(r.start) - s(o)}:ns={max(1, s(r.end) - s(r.start))}:curve=tri")
    if abs(c["volume"] - 1.0) > 1e-9:
        chain.append(f"volume={c['volume']:.6f}")
    if lead:
        chain += [f"atrim=start_sample={lead}", "asetpts=N/SR/TB"]
    if s(a0) > 0:
        chain.append(f"adelay=delays={s(a0)}S:all=1")
    return ["-ss", f"{max(0.0, t):.6f}", "-i", snd.path], f"[{k}:a:0]" + ",".join(chain) + f"[a{k}]"


def _run_progress(cmd, seconds, on_progress, cancel, tmp, what):
    """Run ffmpeg with `-progress pipe:1`, reporting its out_time as a fraction of `seconds`."""
    err = tempfile.TemporaryFile(dir=tmp)  # noqa: SIM115 - closed below
    proc = subprocess.Popen([*cmd[:1], "-progress", "pipe:1", "-nostats", *cmd[1:]], stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=err, text=True)
    try:
        for line in proc.stdout:
            if cancel is not None and cancel.is_set():
                proc.kill()
                raise Cancelled("render cancelled")
            if line.startswith("out_time_us=") and on_progress:
                try:
                    us = int(line.split("=", 1)[1])
                except ValueError:
                    continue
                on_progress(min(1.0, us / 1e6 / max(seconds, 1e-6)))
        rc = proc.wait()
        if rc != 0:
            err.seek(0)
            tail = " / ".join(err.read().decode("utf-8", "replace").strip().splitlines()[-4:])
            raise OrbError(f"{what} failed: {tail or f'exit code {rc}'}")
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        proc.stdout.close()  # cut-lite: close the pipe (upstream left it to the GC: a ResourceWarning)
        err.close()


def render_audio(sounds, r0, r1, fps, out, tmp, on_progress=None, cancel=None):
    """Mix every sound over [r0, r1) into a float WAV of exactly round((r1 - r0) * 48000 / fps) samples."""
    total = _sample(r1, r0, fps)
    seconds = total / SR
    ff = ffmpeg_exe()
    jobs = list(sounds)
    batches = [jobs[i:i + AUDIO_BATCH] for i in range(0, len(jobs), AUDIO_BATCH)] or [[]]
    parts = []
    for bi, batch in enumerate(batches):
        inputs, lines, labels = [], [], []
        for snd in batch:
            got = _sound_chain(snd, len(labels), r0, r1, fps)
            if got is None:
                continue
            args, chain = got
            inputs += args
            lines.append(chain)
            labels.append(f"[a{len(labels)}]")
        if not labels:
            lines.append(f"anullsrc=r={SR}:cl=stereo,atrim=end_sample={total}[aout]")
        elif len(labels) == 1:
            lines.append(f"{labels[0]}apad=whole_len={total},atrim=end_sample={total}[aout]")
        else:
            lines.append("".join(labels) + f"amix=inputs={len(labels)}:duration=longest:normalize=0:"
                         f"dropout_transition=0,apad=whole_len={total},atrim=end_sample={total}[aout]")
        script = Path(tmp) / f"audio{bi}.txt"
        script.write_text(";\n".join(lines), encoding="utf-8")
        dest = Path(out) if len(batches) == 1 else Path(tmp) / f"audio{bi}.wav"
        cmd = [ff, "-v", "error", "-nostdin", "-y", *inputs, *script_args(script), "-map", "[aout]",
               "-c:a", "pcm_f32le", "-f", "wav", str(dest)]
        share = 1.0 / (len(batches) + (1 if len(batches) > 1 else 0))
        _run_progress(cmd, seconds, (lambda f, bi=bi, share=share: on_progress((bi + f) * share)) if on_progress else None,
                      cancel, tmp, "mixing the audio")
        parts.append(dest)
    if len(batches) > 1:
        inputs = [x for p in parts for x in ("-i", str(p))]
        labels = "".join(f"[{i}:a]" for i in range(len(parts)))
        graph = (f"{labels}amix=inputs={len(parts)}:duration=longest:normalize=0:dropout_transition=0,"
                 f"apad=whole_len={total},atrim=end_sample={total}[aout]")
        script = Path(tmp) / "audio-mix.txt"
        script.write_text(graph, encoding="utf-8")
        cmd = [ff, "-v", "error", "-nostdin", "-y", *inputs, *script_args(script), "-map", "[aout]",
               "-c:a", "pcm_f32le", "-f", "wav", str(out)]
        _run_progress(cmd, seconds, (lambda f: on_progress((len(batches) + f) / (len(batches) + 1)))
                      if on_progress else None, cancel, tmp, "mixing the audio")
        for p in parts:
            Path(p).unlink(missing_ok=True)
    if on_progress:
        on_progress(1.0)
    return total


# --------------------------------------------------------------------------- manifest, chapters


def manifest(doc, r0, r1, width, height, cut_id=None, doc_version=None):
    """The render's manifest (orb-cut-render/1): scenes, chapters and markers in output frames."""
    n = r1 - r0
    scenes, kept = [], {}
    for s in doc.get("scenes") or []:
        st, en = max(s["start"], r0) - r0, min(s["end"], r1) - r0
        if en > st:
            sc = {"id": s["id"], "name": s.get("name") or "", "start": st, "end": en, "color": s.get("color")}
            scenes.append(sc)
            kept[s["id"]] = sc
    chapters = []
    for ch in doc.get("chapters") or []:
        ids = [x for x in ch.get("scenes") or [] if x in kept]
        if not ids:
            continue
        chapters.append({"id": ch["id"], "name": ch.get("name") or "", "start": min(kept[x]["start"] for x in ids),
                         "end": max(kept[x]["end"] for x in ids), "scenes": ids, "color": ch.get("color")})
    markers = [{"id": m["id"], "frame": m["frame"] - r0, "name": m.get("name") or ""}
               for m in doc.get("markers") or [] if r0 <= m["frame"] < r1]
    return {"schema": MANIFEST_SCHEMA, "cut": cut_id, "doc_version": doc_version, "fps": doc["fps"],
            "width": width, "height": height, "duration_frames": n, "scenes": scenes, "chapters": chapters,
            "markers": markers}


def _meta_escape(s):
    out = str(s)
    for ch in ("\\", "=", ";", "#", "\n"):
        out = out.replace(ch, "\\" + ch)
    return out


def ffmetadata(man, title=None):
    """An ffmetadata file: the manifest's chapters (else its scenes) as MP4 chapters."""
    items = man["chapters"] or man["scenes"]
    if not items:
        return None
    fps = fps_fraction(man["fps"])
    lines = [";FFMETADATA1"] + ([f"title={_meta_escape(title)}"] if title else [])
    for it in items:
        lines += ["[CHAPTER]", f"TIMEBASE={fps.denominator}/{fps.numerator}", f"START={it['start']}",
                  f"END={it['end']}", f"title={_meta_escape(it['name'] or it['id'])}"]
    return "\n".join(lines) + "\n"


def safe_name(name):
    keep = "".join(ch if ch.isalnum() or ch in " -_.()" else "-" for ch in str(name)).strip(" .")
    return keep[:120] or "cut"


# --------------------------------------------------------------------------- render


def render(doc, media, out_dir, *, name=None, title=None, preset="preview", chapter=None, cut_id=None, doc_version=None,
           on_progress=None, warn=None, cancel=None, keep_temp=False, frame_range=None):
    """Render a document to `<out_dir>/<name>.mp4` + `<name>.cut.json`.

    media: {media_id: {path, kind?, has_audio?, has_video?}} (kind/has_* are probed when missing).
    chapter: a chapter id, name or 1-based number: only its range. frame_range (cut-lite): (start, end)
    timeline frames, end exclusive (None: the sequence's end), clamped to the sequence. on_progress(stage, fraction,
    message) with stage `prepare`, `audio`, `video`, `finish`. cancel: a threading.Event.
    Returns {path, manifest_path, manifest, frames, width, height, fps, seconds, preset, range}."""
    if preset not in PRESETS:
        raise OrbError(f"--preset must be one of {', '.join(PRESETS)}")
    cutdoc.validate(doc, size=False)
    d = cutdoc.normalized(doc)
    t_start = time.monotonic()
    total = cutdoc.duration(d)
    r0, r1 = 0, total
    if chapter is not None:
        ch = cutdoc.find_chapter(d, chapter)
        if ch is None:
            raise OrbError(f"no chapter {chapter!r} in this cut (chapters: "
                           f"{', '.join(c.get('name') or c['id'] for c in d['chapters']) or 'none'})")
        rng = cutdoc.chapter_range(d, ch)
        r0, r1 = rng[0], min(rng[1], total)
        if r1 <= r0:
            raise OrbError(f"chapter {ch.get('name') or ch['id']} has no picture (it starts after the sequence ends)")
        name = f"{safe_name(name or 'cut')}-{safe_name(ch.get('name') or ch['id'])}"
    if frame_range is not None:  # cut-lite: render [start, end) of the sequence
        if chapter is not None:
            raise OrbError("give a chapter or a frame range, not both")
        a, b = frame_range
        if not cutdoc.is_int(a) or (b is not None and not cutdoc.is_int(b)) or a < 0:
            raise OrbError(f"a frame range is two whole frames, start >= 0 (got {a!r}, {b!r})")
        r0, r1 = a, total if b is None else min(b, total)
        if r1 <= r0 and total > 0:
            raise OrbError(f"frames {a}-{b} hold nothing of this sequence (it has frames 0-{total})")
    if r1 <= r0:
        raise OrbError("the sequence is empty: put some clips on the timeline first")
    name = safe_name(name or "cut")
    W, H = output_size(d, preset)
    cfg = PRESETS[preset]
    out_dir = Path(out_dir).expanduser()
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"{name}.mp4"
    man_path = out_dir / f"{name}.cut.json"
    report = on_progress or (lambda *_a, **_k: None)
    cancel = cancel or threading.Event()
    report("prepare", 0.0, f"rendering {name}: {W}x{H}, {r1 - r0} frames at {d['fps']} fps ({preset})")
    layers, sounds = plan(d, media, warn)
    man = manifest(d, r0, r1, W, H, cut_id, doc_version)
    tmp = Path(tempfile.mkdtemp(prefix="orb-cut-render-"))
    ff = ffmpeg_exe()
    enc = seg = enc_err = follower = progress_out = None
    pending = {}  # segment index -> its running _Seg (None: a gap), started but not streamed yet
    try:
        ctx = _Ctx(d, W, H, tmp, cancel)
        fps = ctx.fps_f
        wav = tmp / "audio.wav"
        render_audio(sounds, r0, r1, fps, wav, tmp,
                     on_progress=lambda f: report("audio", f, "mixing the audio"), cancel=cancel)
        meta = ffmetadata(man, title=name)
        meta_args = []
        if meta:
            mp = tmp / "chapters.txt"
            mp.write_text(meta, encoding="utf-8")
            meta_args = ["-f", "ffmetadata", "-i", str(mp), "-map_chapters", "2"]
        keys = sorted({x["start"] for x in man["chapters"] + man["scenes"] if x["start"] > 0})[:1000]
        key_args = ["-force_key_frames", ",".join(f"{k / fps:.6f}" for k in keys)] if keys else []
        part = out_dir / f".{name}.mp4.part"
        segs = segments(layers, r0, r1)
        mem = memory_plan(ctx, segs, preset)  # cut-lite: x264 threads/lookahead, decoder threads, look-ahead
        if mem.over_budget and warn:  # cut-lite: a 4K picture: x264 alone needs more than the budget leaves
            la = mem.lookahead or cfg["lookahead"]
            where = (f"within the {_gb(mem.room)} this server has free" if mem.room is not None
                     else "over the budget (no memory limit found)")
            warn(f"{W}x{H} at {d['fps']} fps needs about {_gb(mem.need)} of memory, more than the "
                 f"{mem.budget // _MB} MB render budget: x264 runs with 1 thread and a {la}-frame look-ahead "
                 f"(slower), {where}")
        enc_err = tempfile.TemporaryFile(dir=tmp)  # noqa: SIM115 - closed in finally
        # cut-lite: -progress reports the frames written out, which _EncoderFlow keeps the frames inside it to
        enc_cmd = [ff, "-v", "error", "-hide_banner", "-nostats", "-progress", "pipe:1", "-stats_period", FLOW_REPORT_S,
                   "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{W}x{H}",
                   "-framerate", ctx.fps_s, *RAW_INPUT_COLOR, "-i", "pipe:0", "-i", str(wav), *meta_args,
                   "-map", "0:v:0", "-map", "1:a:0",
                   *video_encode_args(cfg, preset, fps, W, H, key_args, mem.enc_threads, mem.lookahead),
                   "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
                   "-c:a", "aac", "-b:a", cfg["audio_bitrate"], "-ar", str(SR), "-ac", "2",
                   "-metadata", f"title={title or name}",
                   "-movflags", "+faststart", "-f", "mp4", str(part)]
        enc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=enc_err, bufsize=0)
        flow = _EncoderFlow(mem.flow_window)
        progress_out = io.BufferedReader(enc.stdout)
        follower = threading.Thread(target=flow.follow, args=(progress_out,), daemon=True)
        follower.start()
        written = 0  # frames written into the encoder
        bg = None
        frames_total, done = r1 - r0, 0
        last_report = 0.0
        buf = bytearray(ctx.frame_bytes)
        mv = memoryview(buf)
        have_frame = False

        def start(i):
            if i >= len(segs) or not segs[i][2]:
                return None
            a, b, act = segs[i]
            return _Seg(segment_command(ctx, act, a, b, warn, mem.seg_threads[i]), b - a, tmp)

        nxt = 0  # the next segment to start

        def top_up(i):
            """Start segment i if it is not yet, then the ones after it (at most AHEAD) while all those in flight
            fit mem.seg_budget (cut-lite; upstream always kept AHEAD running ahead)."""
            nonlocal nxt
            while nxt < len(segs) and (nxt <= i or (nxt - i <= AHEAD and (
                    sum(mem.seg_bytes[j] for j in pending) + mem.seg_bytes[nxt] <= mem.seg_budget))):
                pending[nxt] = start(nxt)
                nxt += 1

        def write(data):
            nonlocal written
            flow.wait(written, cancel)  # cut-lite: no queue of raw frames in front of x264
            try:
                enc.stdin.write(data)
                written += 1
            except (BrokenPipeError, OSError):
                enc.wait()
                enc_err.seek(0)
                raise OrbError("the encoder stopped: " + " / ".join(
                    enc_err.read().decode("utf-8", "replace").strip().splitlines()[-4:])) from None

        # segments start ahead of the one streaming (ffmpeg's start-up and seeking overlap the encoder; each
        # blocks on its full pipe until its turn), as many as the memory plan allows
        for i, (a, b, act) in enumerate(segs):
            if cancel.is_set():
                raise Cancelled("render cancelled")
            top_up(i)
            seg = pending.pop(i)
            n = b - a
            if seg is None:
                if bg is None:
                    bg = background_frame(ctx)
                for _ in range(n):
                    write(bg)
                done += n
            else:
                got_frames = 0
                for _ in range(n):
                    if cancel.is_set():
                        raise Cancelled("render cancelled")
                    got = _read_full(seg.proc.stdout, mv)
                    if got < ctx.frame_bytes:
                        break
                    write(mv)
                    have_frame = True
                    got_frames += 1
                    done += 1
                    now = time.monotonic()
                    if now - last_report >= 0.5:
                        last_report = now
                        report("video", done / frames_total, f"frame {done} of {frames_total}")
                rc = seg.proc.wait()
                if got_frames < n:
                    if rc != 0 or (got_frames == 0 and not have_frame):
                        raise OrbError(f"rendering frames {a}-{b}: ffmpeg failed: {seg.stderr_tail() or f'exit code {rc}'}")
                    if warn:
                        warn(f"frames {a + got_frames}-{b}: a source ended early; holding its last frame")
                    for _ in range(n - got_frames):
                        write(mv)
                    done += n - got_frames
                seg.kill()
                seg = None
            report("video", done / frames_total, f"frame {done} of {frames_total}")
        enc.stdin.close()
        report("finish", 0.0, "finishing the MP4")
        rc = enc.wait()
        if rc != 0:
            enc_err.seek(0)
            raise OrbError("the encoder failed: " + " / ".join(
                enc_err.read().decode("utf-8", "replace").strip().splitlines()[-4:]))
        os.replace(part, out)
        tmpm = man_path.with_name(man_path.name + ".tmp")
        tmpm.write_text(json.dumps(man, indent=1) + "\n")
        os.replace(tmpm, man_path)
        report("finish", 1.0, f"wrote {out}")
    except BaseException:
        for p in [seg, *pending.values()]:
            if p is not None:
                p.kill()
        if enc is not None and enc.poll() is None:
            enc.kill()
            enc.wait()
        if enc is not None and enc.stdin and not enc.stdin.closed:  # cut-lite: don't leave the pipe to the GC
            try:
                enc.stdin.close()
            except OSError:
                pass
        Path(out_dir / f".{name}.mp4.part").unlink(missing_ok=True)
        raise
    finally:
        if enc_err is not None:
            enc_err.close()
        if follower is not None:  # cut-lite: the encoder has ended (its -progress pipe is at its end)
            follower.join(5)
            if not follower.is_alive():
                progress_out.close()
        if not keep_temp:
            shutil.rmtree(tmp, ignore_errors=True)
    return {"path": str(out), "manifest_path": str(man_path), "manifest": man, "frames": r1 - r0, "width": W,
            "height": H, "fps": d["fps"], "seconds": round(time.monotonic() - t_start, 3), "preset": preset,
            "range": [r0, r1], "layers": len(layers), "sounds": len(sounds), "segments": len(segs), "memory": mem}
