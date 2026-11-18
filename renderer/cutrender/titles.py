"""Title cards for Orb Cut: a title generator clip -> a transparent PNG at the render size.

Pillow (when installed: Orb Studio's environment has it) draws a rounded box behind both lines
(cut-lite: without upstream's red-to-orange accent bar on lower thirds); without Pillow, ffmpeg's
drawtext draws each line on its own box. cut-lite: like the editor's preview
(web/cut/lib/preview/generators.ts), only lower thirds get the default box; a centre/top title has a
box only when `style.bg` says so, else a soft shadow (upstream boxed every title, so an export did
not look like the editor). Fonts (cut-lite): Inter, the preview's face, shipped with the renderer
(renderer/fonts: Inter Display 4.1 SemiBold for titles, Medium for subtitles, OFL; the browser draws
Inter's display optical size at title sizes; `ORB_TITLE_FONT_DIR` names another directory holding
those two files), so an export looks the same on every machine; only when they are missing,
upstream's lookup: Helvetica Neue on a Mac, else Inter / Noto Sans /
Liberation Sans / DejaVu Sans.

cut-lite (FIXES D1, 2026-11-18): `transform=(x, y, scale)` places the title BLOCK (the box rectangle:
text + subtitle + padding, drawn or not) centred at (x * width, y * height), laid out at `scale` times
its size (wrap width too, so it wraps as without the transform); `align` still picks the look (box,
left-aligned text for lower thirds). The drawtext fallback lays the block out with the bundled fonts'
metrics (metrics.py) and draws ONE box behind every line, like Pillow (it boxed each line on its own; the box has
square corners).
"""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

from . import metrics
from .doc import parse_color
from .probe import ffmpeg_exe, has_filter

DEFAULT_STYLE = {"color": "#ffffff", "bg": "rgba(0,0,0,.5)", "size": 64}
# cut-lite: the preview's text shadow for box-less titles (0 0.04em 0.25em rgba(0,0,0,.55))
SHADOW_ALPHA = 0.55
# cut-lite: the bundled fonts, the preview's Inter: at title sizes (>= 32 px) the browser draws its display
# optical size (opsz 32), so Inter Display; titles at weight 650 -> SemiBold, subtitles at 500 -> Medium
FONT_DIR_ENV = "ORB_TITLE_FONT_DIR"
BUNDLED_FONT_DIR = Path(__file__).resolve().parent.parent / "fonts"
INTER = {True: "InterDisplay-SemiBold.ttf", False: "InterDisplay-Medium.ttf"}
# (path, ttc index or None); the first that exists wins (after the bundled fonts)
BOLD = [("/System/Library/Fonts/HelveticaNeue.ttc", 1), ("/System/Library/Fonts/Helvetica.ttc", 1),
        ("/Library/Fonts/Inter-SemiBold.ttf", None), ("/usr/share/fonts/truetype/inter/Inter-SemiBold.ttf", None),
        ("/usr/share/fonts/truetype/noto/NotoSans-SemiBold.ttf", None),
        ("/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf", None),
        ("/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf", None),
        ("/usr/share/fonts/liberation-sans/LiberationSans-Bold.ttf", None),
        ("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", None),
        ("/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf", None)]
REGULAR = [("/System/Library/Fonts/HelveticaNeue.ttc", 0), ("/System/Library/Fonts/Helvetica.ttc", 0),
           ("/Library/Fonts/Inter-Regular.ttf", None), ("/usr/share/fonts/truetype/inter/Inter-Regular.ttf", None),
           ("/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf", None),
           ("/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf", None),
           ("/usr/share/fonts/liberation-sans/LiberationSans-Regular.ttf", None),
           ("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", None),
           ("/usr/share/fonts/dejavu/DejaVuSans.ttf", None)]


def font_file(bold):
    """(path, index) of the font for titles (bold) or subtitles: Inter from $ORB_TITLE_FONT_DIR or the
    renderer's own fonts/ (cut-lite), else the first installed system font."""
    env = os.environ.get(FONT_DIR_ENV)
    for d in ([Path(env).expanduser()] if env else []) + [BUNDLED_FONT_DIR]:
        p = d / INTER[bold]
        if p.is_file():
            return str(p), None
    for path, idx in (BOLD if bold else REGULAR):
        if os.path.exists(path):
            return path, idx
    return None, None


def have_pillow():
    try:
        import PIL.ImageDraw  # noqa: F401
    except ImportError:
        return False
    return True


def style_of(gen, scale):
    own = (gen or {}).get("style") or {}
    st = {**DEFAULT_STYLE, **own}
    # cut-lite: the default box is the lower third's only (centre/top titles: shadow, see the docstring)
    if ((gen or {}).get("align") or "center") != "lower_third" and not own.get("bg"):
        st["bg"] = "rgba(0,0,0,0)"
    try:
        size = float(st.get("size") or 64)
    except (TypeError, ValueError):
        size = 64.0
    size = max(8.0, size * scale)
    color = parse_color(st.get("color"), default=(255, 255, 255, 1.0))
    bg = parse_color(st.get("bg"), default=(0, 0, 0, 0.5))
    return size, color, bg


def render_title(gen, width, height, scale, out, transform=None):
    """Draw a title generator onto a transparent width x height PNG at `out`. `scale`: render pixels per
    style.size pixel (cut-lite: render.py passes render px per doc px x doc height / 1080, as style.size is px
    at 1080 lines, the editor's unit). `transform` (cut-lite): None, or (x, y, scale) to centre the block at
    (x * width, y * height), `scale` times its size. Returns `out`, or None when neither Pillow nor ffmpeg's
    drawtext is available."""
    out = Path(out)
    if have_pillow():
        _pillow(gen, width, height, scale, out, transform)
        return out
    if has_filter("drawtext"):
        _drawtext(gen, width, height, scale, out, transform)
        return out
    return None


def _font(bold, size, exact=False):
    from PIL import ImageFont

    path, idx = font_file(bold)
    if path:
        for i in ([idx] if idx is not None else [None]) + ([0] if idx else []):
            try:
                if exact:  # cut-lite: a scaled title keeps its exact size (float sizes: Pillow >= 10.1)
                    try:
                        return ImageFont.truetype(path, max(1.0, size), index=i or 0)
                    except TypeError:
                        pass
                return ImageFont.truetype(path, max(1, round(size)), index=i or 0)
            except OSError:
                continue
    try:
        return ImageFont.load_default(round(size))
    except TypeError:
        return ImageFont.load_default()


def _wrap(width, text, max_w):
    """Greedy word wrap to max_w pixels (explicit newlines kept). cut-lite: `width(text)` measures a line (upstream
    passed a draw and a font)."""
    lines = []
    for para in str(text).split("\n"):
        words, cur = para.split(), ""
        for w in words:
            trial = f"{cur} {w}".strip()
            if not cur or width(trial) <= max_w:
                cur = trial
            else:
                lines.append(cur)
                cur = w
        lines.append(cur)
    return lines or [""]


def _block_origin(align, W, H, bw, bh, transform):
    """The top-left of a bw x bh title block: by `align` (upstream's rules), or (cut-lite) centred at the
    transform's (x * W, y * H)."""
    if transform:
        return round(transform[0] * W - bw / 2), round(transform[1] * H - bh / 2)
    if align == "lower_third":
        return round(W * 0.06), round(H * 0.86) - bh
    if align == "top":
        return (W - bw) // 2, round(H * 0.08)
    return (W - bw) // 2, (H - bh) // 2


def layout(gen, W, H, scale, transform=None, measure=None):
    """cut-lite: where everything of a title goes (upstream's _pillow layout, unchanged without a transform), as a
    dict: size, sub_size (the font sizes), color, bg, align, box (bx, by, bw, bh), pad (px, py), radius and lines
    [(text, is_title, font_px, line_top, line_height, width)], or None when there is nothing to draw.

    `measure(text, is_title, font_px)` gives a line's width: Pillow's textlength by default (fonts at whole pixel
    sizes, exact with a transform), else e.g. metrics.text_width (the drawtext path). shared/model/transform.ts
    `titleLayout` is the same function (the preview draws with it; tests/model/transform.test.ts checks them
    against renderer/tests/fixtures/title-layouts.json)."""
    size, color, bg = style_of(gen, scale)
    k = transform[2] if transform else 1.0  # cut-lite: the block at `scale` times its size
    sub_size = max(8.0, size * 0.5) * k
    size *= k
    align = (gen or {}).get("align") or "center"
    text, sub = str((gen or {}).get("text") or ""), str((gen or {}).get("subtitle") or "")
    exact = transform is not None
    t_px = size if exact else max(1, round(size))
    s_px = sub_size if exact else max(1, round(sub_size))
    if measure is None:
        from PIL import Image, ImageDraw

        d = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
        fonts = {True: _font(True, size, exact), False: _font(False, sub_size, exact)}

        def measure(line, is_title, _px):
            return d.textlength(line, font=fonts[is_title])

    max_w = W * (0.62 if align == "lower_third" else 0.84) * k
    t_lines = _wrap(lambda x: measure(x, True, t_px), text, max_w) if text else []
    s_lines = _wrap(lambda x: measure(x, False, s_px), sub, max_w) if sub else []
    t_lh, s_lh = round(size * 1.18), round(size * 0.5 * 1.3)
    gap = round(size * 0.22) if t_lines and s_lines else 0
    rows = [(x, True, t_px, t_lh) for x in t_lines] + [(x, False, s_px, s_lh) for x in s_lines]
    widths = [measure(x, b, fp) for x, b, fp, _lh in rows]
    tw = max(widths, default=0)
    th = len(t_lines) * t_lh + gap + len(s_lines) * s_lh
    if tw <= 0 or th <= 0:
        return None
    px, py = round(size * 0.5), round(size * 0.32)
    accent = 0  # cut-lite: no accent bar (upstream: a red-to-orange stripe on lower thirds)
    bw, bh = round(tw) + 2 * px + accent, th + 2 * py
    bx, by = _block_origin(align, W, H, bw, bh, transform)
    lines, y = [], by + py
    for i, ((x, b, fp, lh), lw) in enumerate(zip(rows, widths)):
        if i == len(t_lines):
            y += gap
        lines.append((x, b, fp, y, lh, lw))
        y += lh
    return {"size": size, "sub_size": sub_size, "color": color, "bg": bg, "align": align, "box": (bx, by, bw, bh),
            "pad": (px, py), "radius": round(size * 0.16), "lines": lines}


def _pillow(gen, W, H, scale, out, transform=None):
    from PIL import Image, ImageDraw

    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    lay = layout(gen, W, H, scale, transform)
    if lay is None:
        img.save(out)
        return
    size, color, bg, align = lay["size"], lay["color"], lay["bg"], lay["align"]
    bx, by, bw, bh = lay["box"]
    px, _py = lay["pad"]
    exact = transform is not None
    fonts = {True: _font(True, size, exact), False: _font(False, lay["sub_size"], exact)}
    d = ImageDraw.Draw(img)
    if bg[3] > 0:
        box = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        ImageDraw.Draw(box).rounded_rectangle((bx, by, bx + bw - 1, by + bh - 1), radius=lay["radius"],
                                              fill=(bg[0], bg[1], bg[2], round(bg[3] * 255)))
        img = Image.alpha_composite(img, box)
        d = ImageDraw.Draw(img)
    fill = (color[0], color[1], color[2], round(color[3] * 255))
    sub_fill = (color[0], color[1], color[2], round(color[3] * 255 * 0.85))

    def draw_lines(draw, dy=0.0, solid=None):
        for ln, is_title, _fp, top, lh, lw in lay["lines"]:
            x = bx + px if align == "lower_third" else bx + (bw - lw) / 2
            draw.text((x, top + dy + lh / 2), ln, font=fonts[is_title], fill=solid or (fill if is_title else sub_fill),
                      anchor="lm")

    if bg[3] <= 0 and align != "lower_third":
        # cut-lite: no box, so a soft shadow keeps the text readable (the preview's text-shadow)
        from PIL import ImageFilter

        shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        draw_lines(ImageDraw.Draw(shadow), dy=size * 0.04, solid=(0, 0, 0, round(255 * SHADOW_ALPHA * color[3])))
        img = Image.alpha_composite(img, shadow.filter(ImageFilter.GaussianBlur(max(1.0, size * 0.125))))
        d = ImageDraw.Draw(img)
    draw_lines(d)
    img.save(out)


def _esc(v):
    """A value inside a single-quoted filter option."""
    return str(v).replace("\\", "\\\\").replace("'", "'\\\\\\''").replace(":", "\\:")


def _hexa(c):
    return f"0x{c[0]:02x}{c[1]:02x}{c[2]:02x}@{c[3]:.3f}"


def _drawtext(gen, W, H, scale, out, transform=None):
    """cut-lite: layout()'s block with ffmpeg's drawtext: lines measured with metrics.py (the bundled fonts' advances
    and kerning) at drawtext's whole-pixel sizes, ONE box behind every line (square corners), each line on its
    line's centre like Pillow's. Upstream wrapped by a character count and boxed each line on its own."""
    def measure(text, is_title, px):
        return metrics.text_width(text, "title" if is_title else "subtitle", round(px))

    lay = layout(gen, W, H, scale, transform, measure)
    parts = [f"color=c=black@0:s={W}x{H}:r=1,format=rgba"]
    tmp = Path(str(out) + ".d")
    tmp.mkdir(exist_ok=True)
    if lay is not None:
        color, bg, align = lay["color"], lay["bg"], lay["align"]
        bx, by, bw, bh = lay["box"]
        px, _py = lay["pad"]
        # the box: a box-sized colour padded out to the frame with transparency (the part inside the frame);
        # drawbox can't write alpha on rgba (replace=1 crashes ffmpeg 5.1)
        x0, y0, x1, y1 = max(0, bx), max(0, by), min(W, bx + bw), min(H, by + bh)
        if bg[3] > 0 and x1 > x0 and y1 > y0:
            parts[0] = (f"color=c={_hexa(bg)}:s={x1 - x0}x{y1 - y0}:r=1,format=rgba,"
                        f"pad=w={W}:h={H}:x={x0}:y={y0}:color=black@0")
        for i, (ln, is_title, fp, top, lh, lw) in enumerate(lay["lines"]):
            tf = tmp / f"line{i}.txt"
            tf.write_text(ln, encoding="utf-8")
            font, _idx = font_file(is_title)
            fm = metrics.FONTS["title" if is_title else "subtitle"]
            sz = max(1, round(fp))
            # Pillow anchors a line at its middle ("lm": halfway between ascender and descender) on the line's
            # centre; drawtext puts the baseline max_glyph_a below y
            baseline = top + lh / 2 + (fm["ascender"] - fm["descender"]) / 2 / metrics.UPM * sz
            x = bx + px if align == "lower_third" else bx + (bw - lw) / 2
            col = color if is_title else (*color[:3], color[3] * 0.85)
            opts = [f"textfile='{_esc(tf)}'", f"fontsize={sz}", f"fontcolor={_hexa(col)}", f"x={x:.2f}",
                    f"y={baseline:.2f}-max_glyph_a"]
            if bg[3] <= 0 and align != "lower_third":  # no box: a shadow (hard-edged, offset like the preview's)
                opts.append(f"shadowcolor=black@{SHADOW_ALPHA * color[3]:.2f}:shadowx=0:shadowy={max(1, round(sz * 0.05))}")
            if font:  # a .ttc gives its first face
                opts.insert(0, f"fontfile='{_esc(font)}'")
            parts.append("drawtext=" + ":".join(opts))
    script = tmp / "graph.txt"
    script.write_text(",".join(parts), encoding="utf-8")
    from .probe import script_args

    cmd = [ffmpeg_exe(), "-v", "error", "-y", *script_args(script), "-frames:v", "1", str(out)]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=120, check=False)
    for f in tmp.iterdir():
        f.unlink()
    tmp.rmdir()
    if r.returncode != 0:
        from .errors import OrbError

        raise OrbError("drawing a title failed: " + " / ".join(r.stderr.strip().splitlines()[-3:]))
