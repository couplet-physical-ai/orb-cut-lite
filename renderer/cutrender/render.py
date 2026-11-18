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
  short). Gaps are the background frame, without ffmpeg. The next segment's ffmpeg starts while
  the current one streams.
* A layer's source time for timeline frame t is (in + (t - start) * speed) / fps: the source frame
  shown is the latest with a timestamp <= that time (seek, setpts=PTS/speed, fps=round=up). A
  fade or a transition is a ramp of alpha (or, for dip to black, of brightness); a segment that
  starts inside a ramp begins the layer's chain where the ramp begins and trims the lead frames,
  so ramps are exact across segment cuts.
* Audio is one graph per 32 clips (sample-accurate: atrim/adelay in samples, amix normalize=0) into
  a float WAV, mixed again when there are more batches; the encoder muxes it as AAC.
"""
from __future__ import annotations

import collections
import itertools
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path

from . import doc as cutdoc
from .errors import Cancelled, OrbError
from .probe import ffmpeg_exe, ffmpeg_major, probe, script_args
from .titles import render_title

# gop_s: the longest keyframe interval (seconds). Short GOPs make every seek cheap (a seek decodes at most
# gop_s of frames), which is what keeps synced playback (the present page, Studio's monitors) smooth; the
# VBV cap (_vbv) keeps 1 s peaks within what a slow shareable-link connection can carry.
PRESETS = {
    "preview": {"max_width": 960, "crf": 28, "x264": "veryfast", "audio_bitrate": "128k", "gop_s": 0.5},
    "final": {"max_width": None, "crf": 20, "x264": "medium", "audio_bitrate": "192k", "gop_s": 0.5},
}
VBV_REF_MBPS = 6.0  # the cap at 1920x1080, 30 fps; scaled by pixel rate
VBV_MIN_MBPS, VBV_MAX_MBPS = 4.0, 20.0
SR = 48000
EPS = 0.001  # seconds: a source frame this close after a frame's time still counts as on it
AUDIO_BATCH = 32
AHEAD = max(1, min(4, (os.cpu_count() or 2) // 2))  # segment processes started ahead of the encoder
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


def _vbv(w, h, fps):
    """(maxrate, bufsize) in kbit/s for an H.264 encode of w x h at fps.

    maxrate = 6 Mbps x (w*h*fps) / (1920*1080*30), clamped to 4-20 Mbps; bufsize = 2 x maxrate. So
    1080p30 gets 6M/12M and 1080p60 12M/24M."""
    rate = float(fps) if fps else 30.0
    mbps = VBV_REF_MBPS * (int(w) * int(h) * rate) / (1920 * 1080 * 30)
    mbps = min(VBV_MAX_MBPS, max(VBV_MIN_MBPS, mbps))
    maxrate = int(round(mbps * 1000))
    return maxrate, 2 * maxrate


def gop_frames(fps, preset):
    """The keyframe interval, in frames, for a preset at fps (at least 1)."""
    return max(1, round(float(fps) * PRESETS[preset]["gop_s"]))


def video_encode_args(cfg, preset, fps, w, h, key_args=()):
    """The libx264 arguments of a render: CRF capped by VBV, a short closed GOP (x264's default is
    closed), keyframes forced at chapter/scene starts (key_args), High profile.

    The VBV buffer starts half full (1 s at maxrate, not x264's 90 %), so the first second of the file
    -- what a viewer joining over a slow link fetches first -- can't burst to ~2.5x maxrate."""
    g = gop_frames(fps, preset)
    maxrate, bufsize = _vbv(w, h, fps)
    return ["-c:v", "libx264", "-preset", cfg["x264"], "-crf", str(cfg["crf"]),
            "-maxrate", f"{maxrate}k", "-bufsize", f"{bufsize}k", "-rc_init_occupancy", f"{maxrate}k",
            "-pix_fmt", "yuv420p", "-profile:v", "high",
            "-g", str(g), "-keyint_min", str(g), *key_args]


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
    """Fill kind/has_audio/has_video by probing when the cloud didn't say."""
    if entry.get("kind") and entry.get("has_audio") is not None and entry.get("has_video") is not None:
        return entry
    pr = probe(entry["path"])
    entry["kind"] = entry.get("kind") or pr["kind"]
    if entry.get("has_audio") is None:
        entry["has_audio"] = pr["has_audio"]
    if entry.get("has_video") is None:
        entry["has_video"] = pr["has_video"] or pr["kind"] == "image"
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
                    layers.append(Layer(c, index[tid], src, entry["path"], s0, e0, vis0, vis1, rv))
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


def segment_command(ctx, active, a, b, warn=None):
    """The ffmpeg command that writes frames [a, b) of the picture as raw yuv420p to stdout.

    cut-lite: a clip with a transform (x, y, scale) is fitted by its `fit` into the frame scaled by `scale`
    (one resample: the fitted picture times `scale`), then overlaid with its centre at (x * W, y * H) (a title
    draws its block there itself, titles.py); without one, the graph is exactly upstream's."""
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
            k += 1
            t = (c["in"] + (o - L.start) * c["speed"]) / ctx.fps_f
            inputs += ["-ss", f"{max(0.0, t):.6f}", "-noaccurate_seek", "-i", L.path]
            src = f"[{k}:v:0]"
            chain = [f"setpts=PTS/{c['speed']!r}-{EPS}/TB", f"fps=fps={ctx.fps_s}:round=up", "trim=start=0",
                     "setpts=PTS-STARTPTS", *_fit(c["fit"], fw, fh), "format=rgba"]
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
            "-map", "[out]", "-frames:v", str(b - a), *ctx.vsync, "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"]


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
    enc = seg = enc_err = None
    pending = collections.deque()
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
        enc_err = tempfile.TemporaryFile(dir=tmp)  # noqa: SIM115 - closed in finally
        enc_cmd = [ff, "-v", "error", "-hide_banner", "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{W}x{H}",
                   "-framerate", ctx.fps_s, *RAW_INPUT_COLOR, "-i", "pipe:0", "-i", str(wav), *meta_args,
                   "-map", "0:v:0", "-map", "1:a:0",
                   *video_encode_args(cfg, preset, fps, W, H, key_args),
                   "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
                   "-c:a", "aac", "-b:a", cfg["audio_bitrate"], "-ar", str(SR), "-ac", "2",
                   "-metadata", f"title={title or name}",
                   "-movflags", "+faststart", "-f", "mp4", str(part)]
        enc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=enc_err, bufsize=0)
        bg = None
        segs = segments(layers, r0, r1)
        frames_total, done = r1 - r0, 0
        last_report = 0.0
        buf = bytearray(ctx.frame_bytes)
        mv = memoryview(buf)
        have_frame = False

        def start(i):
            if i >= len(segs) or not segs[i][2]:
                return None
            a, b, act = segs[i]
            return _Seg(segment_command(ctx, act, a, b, warn), b - a, tmp)

        def write(data):
            try:
                enc.stdin.write(data)
            except (BrokenPipeError, OSError):
                enc.wait()
                enc_err.seek(0)
                raise OrbError("the encoder stopped: " + " / ".join(
                    enc_err.read().decode("utf-8", "replace").strip().splitlines()[-4:])) from None

        # segments start AHEAD ahead of the one streaming (ffmpeg's start-up and seeking overlap the
        # encoder; each blocks on its full pipe until its turn)
        for j in range(min(AHEAD, len(segs))):
            pending.append(start(j))
        for i, (a, b, act) in enumerate(segs):
            if cancel.is_set():
                raise Cancelled("render cancelled")
            seg = pending.popleft()
            if i + AHEAD < len(segs):
                pending.append(start(i + AHEAD))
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
        for p in [seg, *pending]:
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
        if not keep_temp:
            shutil.rmtree(tmp, ignore_errors=True)
    return {"path": str(out), "manifest_path": str(man_path), "manifest": man, "frames": r1 - r0, "width": W,
            "height": H, "fps": d["fps"], "seconds": round(time.monotonic() - t_start, 3), "preset": preset,
            "range": [r0, r1], "layers": len(layers), "sounds": len(sounds), "segments": len(segs)}
