"""Storyboard label strips (cut-lite; not in upstream orb): `python3 -m cutrender labels --spec SPEC.json`.

The storyboard (server/render/storyboard.ts) draws each cell's label in a strip BELOW the frame, so
the label never hides a top title or caption. This draws every strip of a board in one process:
SPEC.json is {"width": W, "height": H, "size": PX, "lines": 2, "bg": "#16181D", "color": "#E8EAED",
"labels": [{"text": "0:02;15 · “Intro.mp4”", "short": "0:02;15 · “Intro”", "out": "/abs/label_000.png"}, ...]}.
Each strip is a W x H PNG: the background colour and the text left-aligned at `size` px (the bundled
Inter Medium, the title font's family), on up to `lines` lines (default and cap: as many as fit H),
the block centred vertically. A label that fits one line is drawn as is; a longer one is drawn as
its `short` form (when given: e.g. without file extensions) and wrapped (`wrap`): at spaces,
preferring a break after " · " or before "->" when the rest still fits, a word broken only when it
is wider than a line by itself, and the last line cut with "…" when it still does not fit. Pillow
draws it; without Pillow, ffmpeg's drawtext (one filter per line, widths estimated); with neither,
the strips are blank and `text` is false in the done line.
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
MAX_LINES = 4
#: a line's height, in text sizes
LINE_HEIGHT = 1.22
#: where a wrapped label prefers to break: after these words, before those
BREAK_AFTER = frozenset({"·", "|"})
BREAK_BEFORE = frozenset({"->", "→"})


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
        short = it.get("short")
        out.append((str(it.get("text") or ""), str(short) if isinstance(short, str) and short.strip() else None,
                    Path(it["out"]).expanduser()))
    bg = parse_color(raw.get("bg") or "#16181D", default=(22, 24, 29, 1.0))
    color = parse_color(raw.get("color") or "#E8EAED", default=(232, 234, 237, 1.0))
    size = max(6.0, min(size, h * 0.9))
    try:
        want = int(raw.get("lines") or MAX_LINES)
    except (TypeError, ValueError):
        raise OrbError("lines must be a whole number (1..4)") from None
    return w, h, size, min(max(1, want), fit_lines(h, size)), bg, color, out


def fit_lines(h, size):
    """how many text lines of `size` px fit a strip `h` px high (1..MAX_LINES; a little room above and below)"""
    return max(1, min(MAX_LINES, int((h - 0.4 * size) // (size * LINE_HEIGHT))))


def ellipsize(text, fits):
    """`text`, cut with "…" so that `fits` (one line) accepts it."""
    if fits(text):
        return text
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if fits(text[:mid].rstrip() + "…"):
            lo = mid
        else:
            hi = mid - 1
    return text[:lo].rstrip() + "…"


def _lead(words, fits):
    """how many leading words fit one line (0: not even the first)"""
    k = 0
    while k < len(words) and fits(" ".join(words[:k + 1])):
        k += 1
    return k


def _wraps_in(words, fits, n):
    """`words` wrap greedily into at most `n` lines without breaking a word"""
    while words:
        k = _lead(words, fits)
        if n <= 0 or k == 0:
            return False
        words, n = words[k:], n - 1
    return True


def _split_word(word, fits):
    """a word wider than a line: its longest head that fits (at least one character) and the rest"""
    k = 1
    while k < len(word) and fits(word[:k + 1]):
        k += 1
    return word[:k], word[k:]


def _nice(words, j):
    """a preferred break before words[j]: after a "·", before a "->" """
    return words[j - 1] in BREAK_AFTER or (j < len(words) and words[j] in BREAK_BEFORE)


def _loose(words, j):
    """a break before words[j] that neither ends a line on "->" nor starts one with "·" """
    return words[j - 1] not in BREAK_BEFORE and (j >= len(words) or words[j] not in BREAK_AFTER)


def wrap(text, fits, lines=2):
    """`text` (whitespace collapsed) as at most `lines` lines that `fits` accepts (a predicate on one
    line). Breaks at spaces; when the rest still fits, the last break after " · " or before "->" wins
    over a fuller first line (so "0:06 · “A” -> “B” (crossfade)" breaks before "->"); a word wider than
    a line is broken; the last line is cut with "…" when the text does not fit."""
    words = text.split()
    whole = " ".join(words)
    if not words or fits(whole):
        return [whole]
    out = []
    while words:
        left = lines - len(out)
        rest = " ".join(words)
        if left <= 1 or fits(rest):
            out.append(ellipsize(rest, fits))
            break
        k = _lead(words, fits)
        if k == 0:
            head, tail = _split_word(words[0], fits)
            out.append(head)
            words = [tail, *words[1:]] if tail else words[1:]
            continue
        if _wraps_in(words[k:], fits, left - 1):
            # the rest fits: the latest preferred break (that still lets it fit) over a fuller line
            k = max((j for j in range(1, k + 1) if _wraps_in(words[j:], fits, left - 1)), key=lambda j: (_nice(words, j), _loose(words, j), j))
        else:
            k = max(range(1, k + 1), key=lambda j: (_loose(words, j), j))
        out.append(" ".join(words[:k]))
        words = words[k:]
    return out


def label_lines(text, short, fits, lines):
    """the lines drawn for one label: `text` when it fits one line, else `short` (or `text`) wrapped"""
    one = " ".join(text.split())
    if fits(one):
        return [one]
    return wrap(short if short else one, fits, lines)


def _tops(h, size, n):
    """the vertical centre of each of `n` lines, the block centred in a strip `h` px high"""
    lh = size * LINE_HEIGHT
    return [h / 2 + (i - (n - 1) / 2) * lh for i in range(n)]


def _pillow(w, h, size, lines, bg, color, items):
    from PIL import Image, ImageDraw, ImageFont

    path, idx = font_file(False)
    try:
        font = ImageFont.truetype(path, round(size), index=idx or 0) if path else ImageFont.load_default(round(size))
    except (OSError, TypeError):
        font = ImageFont.load_default()
    pad = max(2, round(size * 0.55))
    for text, short, out in items:
        img = Image.new("RGB", (w, h), tuple(bg[:3]))
        d = ImageDraw.Draw(img)
        rows = label_lines(text, short, lambda s, d=d: d.textlength(s, font=font) <= w - 2 * pad, lines)
        for y, row in zip(_tops(h, size, len(rows)), rows):
            d.text((pad, y), row, font=font, fill=tuple(color[:3]), anchor="lm")
        out.parent.mkdir(parents=True, exist_ok=True)
        img.save(out)


def _esc(v):
    return str(v).replace("\\", "\\\\").replace("'", "'\\\\\\''").replace(":", "\\:")


def _drawtext(w, h, size, lines, bg, color, items):
    """ffmpeg drawtext: one filter (and one text file) per line; widths estimated at 0.55 em a character"""
    ff = ffmpeg_exe()
    font, _idx = font_file(False)
    pad = max(2, round(size * 0.55))
    chars = max(4, int((w - 2 * pad) / (size * 0.55)))
    for text, short, out in items:
        rows = label_lines(text, short, lambda s: len(s) <= chars, lines)
        out.parent.mkdir(parents=True, exist_ok=True)
        filters, files = [], []
        for i, (y, row) in enumerate(zip(_tops(h, size, len(rows)), rows)):
            tf = out.with_name(f"{out.stem}.{i}.txt")
            tf.write_text(row, encoding="utf-8")
            files.append(tf)
            # y is the line's top: its centre less half the font's ascent + descent (stable across lines)
            opts = [f"textfile='{_esc(tf)}'", f"fontsize={round(size)}",
                    f"fontcolor=0x{color[0]:02x}{color[1]:02x}{color[2]:02x}", f"x={pad}",
                    f"y={y:.1f}-(ascent-descent)/2"]
            if font:
                opts.insert(0, f"fontfile='{_esc(font)}'")
            filters.append("drawtext=" + ":".join(opts))
        cmd = [ff, "-v", "error", "-y", "-f", "lavfi", "-i",
               f"color=c=0x{bg[0]:02x}{bg[1]:02x}{bg[2]:02x}:s={w}x{h}:r=1", "-vf", ",".join(filters),
               "-frames:v", "1", str(out)]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
        for tf in files:
            tf.unlink(missing_ok=True)
        if r.returncode != 0:
            raise OrbError("drawing a label failed: " + " / ".join(r.stderr.strip().splitlines()[-3:]))


def _blank(w, h, bg, items):
    ff = ffmpeg_exe()
    for _text, _short, out in items:
        out.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run([ff, "-v", "error", "-y", "-f", "lavfi", "-i",
                        f"color=c=0x{bg[0]:02x}{bg[1]:02x}{bg[2]:02x}:s={w}x{h}:r=1", "-frames:v", "1", str(out)],
                       capture_output=True, timeout=60, check=True)


def draw_labels(raw):
    """Draw every strip of a spec (see the module doc); returns the done line's fields."""
    w, h, size, lines, bg, color, items = _spec(raw)
    if have_pillow():
        _pillow(w, h, size, lines, bg, color, items)
        how = "pillow"
    elif has_filter("drawtext"):
        _drawtext(w, h, size, lines, bg, color, items)
        how = "drawtext"
    else:
        _blank(w, h, bg, items)
        how = None
    return {"labels": len(items), "width": w, "height": h, "lines": lines, "text": how is not None, "drawn_with": how}


def load_spec(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except OSError as e:
        raise OrbError(f"can't read the label spec {path}: {e.strerror or e}") from None
    except ValueError as e:
        raise OrbError(f"the label spec {path} is not JSON: {e}") from None
