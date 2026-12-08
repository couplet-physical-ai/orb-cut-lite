"""ffmpeg/ffprobe for Orb Cut: what a media file is (probe) and its poster JPEG (≤ 96 KB)."""
from __future__ import annotations

import functools
import json
import mimetypes
import os
import re
import shutil
import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path

from .errors import OrbError

POSTER_MAX = 96 * 1024
VIDEO_EXT = {".mp4", ".m4v", ".mov", ".webm", ".mkv", ".avi"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff"}
AUDIO_EXT = {".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".aif", ".aiff"}
MIME = {".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
        ".mkv": "video/x-matroska", ".avi": "video/x-msvideo", ".png": "image/png", ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp",
        ".tif": "image/tiff", ".tiff": "image/tiff", ".wav": "audio/wav", ".mp3": "audio/mpeg",
        ".m4a": "audio/mp4", ".aac": "audio/aac", ".flac": "audio/flac", ".ogg": "audio/ogg",
        ".opus": "audio/ogg", ".aif": "audio/aiff", ".aiff": "audio/aiff"}
EXT_FOR_MIME = {"video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm", "image/png": ".png",
                "image/jpeg": ".jpg", "image/webp": ".webp", "audio/wav": ".wav", "audio/mpeg": ".mp3",
                "audio/mp4": ".m4a"}
_IMAGE_FORMATS = ("image2", "png_pipe", "jpeg_pipe", "webp_pipe", "gif", "bmp_pipe", "tiff_pipe")


def ffmpeg_exe():
    """ffmpeg on PATH or Homebrew's (orb.mjplay.ffmpeg_exe does the same for --video)."""
    ff = os.environ.get("ORB_FFMPEG") or shutil.which("ffmpeg") or next(
        (p for p in ("/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg") if os.path.exists(p)), None)
    if not ff:
        raise OrbError("Orb Cut needs ffmpeg (macOS: brew install ffmpeg; Linux: apt install ffmpeg)")
    return ff


def ffprobe_exe():
    ff = ffmpeg_exe()
    beside = Path(ff).with_name("ffprobe")
    if beside.exists():
        return str(beside)
    fp = shutil.which("ffprobe")
    if not fp:
        raise OrbError("Orb Cut needs ffprobe (it comes with ffmpeg)")
    return fp


@functools.lru_cache(maxsize=4)
def _ffmpeg_info(ff):
    try:
        out = subprocess.run([ff, "-hide_banner", "-version"], capture_output=True, text=True, timeout=30,
                             check=False).stdout
        filters = subprocess.run([ff, "-hide_banner", "-filters"], capture_output=True, text=True, timeout=30,
                                 check=False).stdout
    except (OSError, subprocess.SubprocessError):
        return 0, set()
    m = re.search(r"ffmpeg version n?(\d+)", out)
    names = {ln.split()[1] for ln in filters.splitlines() if len(ln.split()) > 2 and ln.startswith(" ")}
    return (int(m.group(1)) if m else 0), names


def ffmpeg_major():
    """6 for ffmpeg 6.1 (0 when unknown, e.g. a git build)."""
    return _ffmpeg_info(ffmpeg_exe())[0]


def has_filter(name):
    return name in _ffmpeg_info(ffmpeg_exe())[1]


def script_args(path):
    """The options that read a filter graph from a file: `-/filter_complex FILE` on ffmpeg 7+, else
    `-filter_complex_script FILE` (removed in newer ffmpeg)."""
    major = ffmpeg_major()
    if major >= 7 or (major == 0 and _supports_slash_opt()):
        return ["-/filter_complex", str(path)]
    return ["-filter_complex_script", str(path)]


@functools.lru_cache(maxsize=1)
def _supports_slash_opt():
    ff = ffmpeg_exe()
    try:
        r = subprocess.run([ff, "-v", "error", "-/filter_complex", os.devnull, "-f", "lavfi", "-i", "nullsrc=d=0.04",
                            "-f", "null", "-"], capture_output=True, text=True, timeout=30, check=False)
    except (OSError, subprocess.SubprocessError):
        return False
    return "Unrecognized option" not in r.stderr


def run(cmd, timeout=600, what="ffmpeg"):
    """Run a tool; an OrbError with its last stderr lines if it fails."""
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
    except FileNotFoundError:
        raise OrbError(f"{cmd[0]} is not installed") from None
    except subprocess.TimeoutExpired:
        raise OrbError(f"{what} took longer than {timeout} s") from None
    if r.returncode != 0:
        tail = r.stderr.decode("utf-8", "replace").strip().splitlines()[-4:]
        raise OrbError(f"{what} failed: {' / '.join(tail) or f'exit code {r.returncode}'}")
    return r


def kind_of(path):
    e = Path(path).suffix.lower()
    return "video" if e in VIDEO_EXT else "image" if e in IMAGE_EXT else "audio" if e in AUDIO_EXT else None


def mime_of(path):
    e = Path(path).suffix.lower()
    return MIME.get(e) or mimetypes.guess_type(str(path))[0] or "application/octet-stream"


def _rate(text):
    try:
        f = Fraction(text)
    except (ValueError, ZeroDivisionError, TypeError):
        return None
    return float(f) if f > 0 else None


def probe(path):
    """What a media file holds: {kind, mime, width, height, fps, duration_s, duration_frames, has_audio,
    has_video, codec, format, pix_fmt}. `duration_frames` counts frames at the file's own `fps` (so seconds =
    duration_frames / fps); audio files use fps 30; images have neither."""
    path = Path(path)
    r = run([ffprobe_exe(), "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
            timeout=120, what=f"ffprobe {path.name}")
    info = json.loads(r.stdout or b"{}")
    streams = info.get("streams") or []
    fmt = info.get("format") or {}
    v = next((s for s in streams if s.get("codec_type") == "video"
              and not (s.get("disposition") or {}).get("attached_pic")), None)
    a = next((s for s in streams if s.get("codec_type") == "audio"), None)
    fmt_name = fmt.get("format_name") or ""
    ext_kind = kind_of(path)
    if v is not None and (fmt_name in _IMAGE_FORMATS or ext_kind == "image") and ext_kind != "video":
        kind = "image"
    elif v is not None:
        kind = "video"
    elif a is not None:
        kind = "audio"
    else:
        raise OrbError(f"{path.name}: no video, image or audio in it")
    dur = None
    for d in (fmt.get("duration"), (v or {}).get("duration"), (a or {}).get("duration")):
        try:
            dur = float(d)
            break
        except (TypeError, ValueError):
            continue
    out = {"kind": kind, "mime": mime_of(path), "width": None, "height": None, "fps": None, "duration_s": None,
           "duration_frames": None, "has_audio": a is not None, "has_video": v is not None and kind != "audio",
           "codec": (v or a or {}).get("codec_name"), "format": fmt_name,  # cut-lite: + format
           "pix_fmt": (v or {}).get("pix_fmt")}  # cut-lite: the decoded picture's format (render memory estimates)
    if v is not None:
        w, h = v.get("width"), v.get("height")
        rot = 0
        for sd in v.get("side_data_list") or []:
            if "rotation" in sd:
                rot = int(float(sd["rotation"]))
        rot = rot or int(float((v.get("tags") or {}).get("rotate", 0) or 0))
        if rot % 180 and w and h:
            w, h = h, w
        out["width"], out["height"] = w, h
    if kind == "video":
        fps = _rate(v.get("avg_frame_rate")) or _rate(v.get("r_frame_rate")) or 30.0
        fps = round(fps, 3)
        out["fps"] = fps
        if dur is None and v.get("nb_frames"):
            dur = int(v["nb_frames"]) / fps
        out["duration_s"] = dur
        out["duration_frames"] = round(dur * fps) if dur is not None else None
    elif kind == "audio":
        out["fps"] = 30
        out["duration_s"] = dur
        out["duration_frames"] = round(dur * 30) if dur is not None else None
    return out


# cut-lite (FIXES item 5): measured loudness. ebur128 gives the integrated loudness (EBU R128, LUFS; -70 is
# its absolute gate, so anything at or under it is "no measurable loudness": null), volumedetect the
# sample peak (max_volume, dBFS) and the mean volume (dB). One decode of the first audio stream; ffmpeg
# reads the file, nothing is held in memory.
_LEVEL_RE = {
    "lufs": re.compile(r"Integrated loudness:\s*\n\s*I:\s*(-?[\d.]+|-inf|nan)\s*LUFS"),
    "peak_db": re.compile(r"max_volume:\s*(-?[\d.]+|-inf|nan)\s*dB"),
    "mean_db": re.compile(r"mean_volume:\s*(-?[\d.]+|-inf|nan)\s*dB"),
    # cut-lite (0.4.1): ebur128 peak=true: the true peak (4x oversampled), dBTP
    "true_peak_db": re.compile(r"True peak:\s*\n\s*Peak:\s*(-?[\d.]+|-inf|nan)\s*dBFS"),
}
LUFS_GATE = -70.0


def _level(text, key):
    m = _LEVEL_RE[key].search(text)
    if not m:
        return None
    try:
        v = float(m.group(1))
    except ValueError:
        return None
    if v != v or v in (float("inf"), float("-inf")):
        return None
    if key == "lufs" and v <= LUFS_GATE:
        return None
    return round(v, 1)


def audio_levels(path, *, timeout=600):
    """{lufs, peak_db, mean_db, true_peak_db} of a file's first audio stream (each a number with one decimal, or
    None when it can't be measured: silence has no loudness). None when the file has no audio stream."""
    path = Path(path)
    # framelog=verbose: the per-frame lines go to the verbose level (hidden at -v info), the summary stays at
    # info. ("quiet" only exists in newer ffmpeg: 5.1, the server's Debian ffmpeg, refuses it.) peak=true (cut-lite,
    # 0.4.1): the true peak too (a 4x oversampled peak meter: about 300x real time).
    graph = "ebur128=framelog=verbose:peak=true,volumedetect"
    cmd = [ffmpeg_exe(), "-hide_banner", "-nostats", "-nostdin", "-v", "info", "-i", str(path), "-map", "0:a:0",
           "-vn", "-sn", "-dn", "-af", graph, "-f", "null", "-"]
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
    except FileNotFoundError:
        raise OrbError(f"{cmd[0]} is not installed") from None
    except subprocess.TimeoutExpired:
        raise OrbError(f"measuring the loudness of {path.name} took longer than {timeout} s") from None
    text = r.stderr.decode("utf-8", "replace")
    if r.returncode != 0:
        if any(x in text for x in ("matches no streams", "does not contain any stream", "for option 'map'")):
            return None
        tail = text.strip().splitlines()[-3:]
        raise OrbError(f"measuring the loudness of {path.name} failed: {' / '.join(tail) or r.returncode}")
    return {k: _level(text, k) for k in ("lufs", "peak_db", "mean_db", "true_peak_db")}


# cut-lite: audio posters draw the waveform in the bin's teal (web MediaThumb: rgba(126,224,195));
# upstream used the brand orange 0xFF7212, which is the logo's only colour here
WAVE_COLOR = "7EE0C3"


def poster(path, kind=None, *, width=320, max_bytes=POSTER_MAX):
    """A JPEG of the file (a frame a tenth of the way in, the image, or the waveform), at most `max_bytes`
    (96 KB; cut-lite made it a parameter)."""
    path = Path(path)
    kind = kind or kind_of(path) or "video"
    ff = ffmpeg_exe()
    with tempfile.TemporaryDirectory(prefix="orb-poster-") as tmp:
        out = Path(tmp) / "poster.jpg"
        if kind == "audio":
            if not has_filter("showwavespic"):
                return None
            # cut-lite: the waveform is the bin's calm teal (WAVE_COLOR), not upstream's brand orange
            base = [ff, "-v", "error", "-y", "-i", str(path), "-filter_complex",
                    (f"[0:a]aformat=channel_layouts=mono,showwavespic=s={width}x{width * 9 // 16}:colors=0x{WAVE_COLOR}"
                     f"[w];color=c=0x111111:s={width}x{width * 9 // 16}[b];[b][w]overlay=format=auto,format=yuvj420p"),
                    "-frames:v", "1"]
        else:
            seek = []
            if kind == "video":
                try:
                    d = probe(path).get("duration_s") or 0
                except OrbError:
                    d = 0
                seek = ["-ss", f"{min(d * 0.1, 5.0):.3f}"] if d > 0.5 else []
            base = [ff, "-v", "error", "-y", *seek, "-i", str(path),
                    "-vf", f"scale='min({width},iw)':-2:flags=lanczos,format=yuvj420p", "-frames:v", "1"]
        for q in (4, 7, 11, 16, 24, 31):
            try:
                run([*base, "-q:v", str(q), str(out)], timeout=120, what="the poster")
            except OrbError:
                return None
            data = out.read_bytes()
            if len(data) <= max_bytes:
                return data
        return None
