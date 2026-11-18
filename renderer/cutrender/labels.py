"""Storyboard label strips (cut-lite; not in upstream orb): `python3 -m cutrender labels --spec SPEC.json`.

The storyboard (server/render/storyboard.ts) draws each cell's label in a strip BELOW the frame, so
the label never hides a top title or caption. This draws every strip of a board in one process:
SPEC.json is {"width": W, "height": H, "size": PX, "bg": "#16181D", "color": "#E8EAED",
"labels": [{"text": "0:02;15 · “Intro”", "out": "/abs/label_000.png"}, ...]}. Each strip is a W x H
PNG: the background colour and the text left-aligned at `size` px (the bundled Inter Medium, the
title font's family), cut with "…" when too long. Pillow draws it; without Pillow, ffmpeg's
drawtext; with neither, the strips are blank and `text` is false in the done line.
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

from .doc import parse_color
from .errors import OrbError
from .probe import ffmpeg_exe, has_filter
from .titles import font_file, have_pillow

MAX_LABELS = 64


def _spec(raw):
    if not isinstance(raw, dict):
        raise OrbError("the label spec must be a JSON object: {width, height, size, labels: [{text, out}]}")
    try:
        w, h = int(raw["width"]), int(raw["height"])
        size = float(raw.get("size") or h * 0.5)
    except (KeyError, TypeError, ValueError):
        raise OrbError("the label spec needs whole width and height (px) and a size") from None
    if not (2 <= w <= 4096 and 2 <= h <= 512):
        raise OrbError("label strips are 2..4096 px wide and 2..512 px high")
    labels = raw.get("labels")
    if not isinstance(labels, list) or not labels or len(labels) > MAX_LABELS:
        raise OrbError(f"labels: 1..{MAX_LABELS} items of {{text, out}}")
    out = []
    for i, it in enumerate(labels):
        if not isinstance(it, dict) or not isinstance(it.get("out"), str) or not it["out"]:
            raise OrbError(f"labels[{i}]: needs \"out\" (a file path)")
        out.append((str(it.get("text") or ""), Path(it["out"]).expanduser()))
    bg = parse_color(raw.get("bg") or "#16181D", default=(22, 24, 29, 1.0))
    color = parse_color(raw.get("color") or "#E8EAED", default=(232, 234, 237, 1.0))
    return w, h, max(6.0, min(size, h * 0.9)), bg, color, out


def _fit(draw, text, font, max_w):
    """`text`, cut with an ellipsis so it fits max_w px."""
    if draw.textlength(text, font=font) <= max_w:
        return text
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if draw.textlength(text[:mid].rstrip() + "…", font=font) <= max_w:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo].rstrip() + "…"


def _pillow(w, h, size, bg, color, items):
    from PIL import Image, ImageDraw, ImageFont

    path, idx = font_file(False)
    try:
        font = ImageFont.truetype(path, round(size), index=idx or 0) if path else ImageFont.load_default(round(size))
    except (OSError, TypeError):
        font = ImageFont.load_default()
    pad = max(2, round(size * 0.55))
    for text, out in items:
        img = Image.new("RGB", (w, h), tuple(bg[:3]))
        d = ImageDraw.Draw(img)
        line = _fit(d, " ".join(text.split()), font, w - 2 * pad)
        d.text((pad, h / 2), line, font=font, fill=tuple(color[:3]), anchor="lm")
        out.parent.mkdir(parents=True, exist_ok=True)
        img.save(out)


def _esc(v):
    return str(v).replace("\\", "\\\\").replace("'", "'\\\\\\''").replace(":", "\\:")


def _drawtext(w, h, size, bg, color, items):
    ff = ffmpeg_exe()
    font, _idx = font_file(False)
    pad = max(2, round(size * 0.55))
    chars = max(4, int((w - 2 * pad) / (size * 0.55)))
    for text, out in items:
        line = " ".join(text.split())
        if len(line) > chars:
            line = line[:chars - 1].rstrip() + "…"
        out.parent.mkdir(parents=True, exist_ok=True)
        tf = out.with_suffix(".txt")
        tf.write_text(line, encoding="utf-8")
        opts = [f"textfile='{_esc(tf)}'", f"fontsize={round(size)}",
                f"fontcolor=0x{color[0]:02x}{color[1]:02x}{color[2]:02x}", f"x={pad}", "y=(h-text_h)/2"]
        if font:
            opts.insert(0, f"fontfile='{_esc(font)}'")
        cmd = [ff, "-v", "error", "-y", "-f", "lavfi", "-i",
               f"color=c=0x{bg[0]:02x}{bg[1]:02x}{bg[2]:02x}:s={w}x{h}:r=1", "-vf", "drawtext=" + ":".join(opts),
               "-frames:v", "1", str(out)]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
        tf.unlink(missing_ok=True)
        if r.returncode != 0:
            raise OrbError("drawing a label failed: " + " / ".join(r.stderr.strip().splitlines()[-3:]))


def _blank(w, h, bg, items):
    ff = ffmpeg_exe()
    for _text, out in items:
        out.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run([ff, "-v", "error", "-y", "-f", "lavfi", "-i",
                        f"color=c=0x{bg[0]:02x}{bg[1]:02x}{bg[2]:02x}:s={w}x{h}:r=1", "-frames:v", "1", str(out)],
                       capture_output=True, timeout=60, check=True)


def draw_labels(raw):
    """Draw every strip of a spec (see the module doc); returns the done line's fields."""
    w, h, size, bg, color, items = _spec(raw)
    if have_pillow():
        _pillow(w, h, size, bg, color, items)
        how = "pillow"
    elif has_filter("drawtext"):
        _drawtext(w, h, size, bg, color, items)
        how = "drawtext"
    else:
        _blank(w, h, bg, items)
        how = None
    return {"labels": len(items), "width": w, "height": h, "text": how is not None, "drawn_with": how}


def load_spec(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except OSError as e:
        raise OrbError(f"can't read the label spec {path}: {e.strerror or e}") from None
    except ValueError as e:
        raise OrbError(f"the label spec {path} is not JSON: {e}") from None
