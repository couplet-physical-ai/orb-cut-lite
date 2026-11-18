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
"""
from __future__ import annotations

import os
import subprocess
import textwrap
from pathlib import Path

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


def render_title(gen, width, height, scale, out):
    """Draw a title generator onto a transparent width x height PNG at `out`. `scale`: render pixels per
    document pixel (style.size is in document pixels). Returns `out`, or None when neither Pillow nor
    ffmpeg's drawtext is available."""
    out = Path(out)
    if have_pillow():
        _pillow(gen, width, height, scale, out)
        return out
    if has_filter("drawtext"):
        _drawtext(gen, width, height, scale, out)
        return out
    return None


def _font(bold, size):
    from PIL import ImageFont

    path, idx = font_file(bold)
    if path:
        for i in ([idx] if idx is not None else [None]) + ([0] if idx else []):
            try:
                return ImageFont.truetype(path, round(size), index=i or 0)
            except OSError:
                continue
    try:
        return ImageFont.load_default(round(size))
    except TypeError:
        return ImageFont.load_default()


def _wrap(draw, text, font, max_w):
    """Greedy word wrap to max_w pixels (explicit newlines kept)."""
    lines = []
    for para in str(text).split("\n"):
        words, cur = para.split(), ""
        for w in words:
            trial = f"{cur} {w}".strip()
            if not cur or draw.textlength(trial, font=font) <= max_w:
                cur = trial
            else:
                lines.append(cur)
                cur = w
        lines.append(cur)
    return lines or [""]


def _pillow(gen, W, H, scale, out):
    from PIL import Image, ImageDraw

    size, color, bg = style_of(gen, scale)
    align = (gen or {}).get("align") or "center"
    text, sub = str((gen or {}).get("text") or ""), str((gen or {}).get("subtitle") or "")
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    tf, sf = _font(True, size), _font(False, max(8.0, size * 0.5))
    max_w = W * (0.62 if align == "lower_third" else 0.84)
    t_lines = _wrap(d, text, tf, max_w) if text else []
    s_lines = _wrap(d, sub, sf, max_w) if sub else []
    t_lh, s_lh = round(size * 1.18), round(size * 0.5 * 1.3)
    gap = round(size * 0.22) if t_lines and s_lines else 0

    def width_of(lines, f):
        return max((d.textlength(x, font=f) for x in lines), default=0)

    tw = max(width_of(t_lines, tf), width_of(s_lines, sf))
    th = len(t_lines) * t_lh + gap + len(s_lines) * s_lh
    if tw <= 0 or th <= 0:
        img.save(out)
        return
    px, py = round(size * 0.5), round(size * 0.32)
    accent = 0  # cut-lite: no accent bar (upstream: a red-to-orange stripe on lower thirds)
    bw, bh = round(tw) + 2 * px + accent, th + 2 * py
    if align == "lower_third":
        bx, by = round(W * 0.06), round(H * 0.86) - bh
    elif align == "top":
        bx, by = (W - bw) // 2, round(H * 0.08)
    else:
        bx, by = (W - bw) // 2, (H - bh) // 2
    radius = round(size * 0.16)
    if bg[3] > 0:
        box = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        ImageDraw.Draw(box).rounded_rectangle((bx, by, bx + bw - 1, by + bh - 1), radius=radius,
                                              fill=(bg[0], bg[1], bg[2], round(bg[3] * 255)))
        img = Image.alpha_composite(img, box)
        d = ImageDraw.Draw(img)
    fill = (color[0], color[1], color[2], round(color[3] * 255))
    sub_fill = (color[0], color[1], color[2], round(color[3] * 255 * 0.85))

    def draw_lines(draw, dy=0.0, solid=None):
        y = by + py + dy
        for lines, f, lh, fl in ((t_lines, tf, t_lh, fill), (s_lines, sf, s_lh, sub_fill)):
            for ln in lines:
                lw = draw.textlength(ln, font=f)
                x = bx + accent + px if align == "lower_third" else bx + (bw - lw) / 2
                draw.text((x, y + lh / 2), ln, font=f, fill=solid or fl, anchor="lm")
                y += lh
            if lines is t_lines:
                y += gap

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


def _drawtext(gen, W, H, scale, out):
    size, color, bg = style_of(gen, scale)
    align = (gen or {}).get("align") or "center"
    text, sub = str((gen or {}).get("text") or ""), str((gen or {}).get("subtitle") or "")
    chars = max(8, int(W * (0.62 if align == "lower_third" else 0.84) / (size * 0.55)))
    t_lines = textwrap.wrap(text, chars) if text else []
    s_lines = textwrap.wrap(sub, chars * 2) if sub else []
    ss = max(8.0, size * 0.5)
    pad = round(size * 0.3)
    t_lh, s_lh = round(size * 1.25) + pad, round(ss * 1.3) + pad
    th = len(t_lines) * t_lh + len(s_lines) * s_lh
    if align == "lower_third":
        y0, xexpr = round(H * 0.86) - th, str(round(W * 0.06) + pad)
    elif align == "top":
        y0, xexpr = round(H * 0.08) + pad, "(w-text_w)/2"
    else:
        y0, xexpr = (H - th) // 2 + pad, "(w-text_w)/2"
    parts = [f"color=c=black@0:s={W}x{H}:r=1,format=rgba"]
    tmp = Path(str(out) + ".d")
    tmp.mkdir(exist_ok=True)
    y = y0
    for i, (ln, bold, sz, lh) in enumerate([(x, True, size, t_lh) for x in t_lines] + [(x, False, ss, s_lh) for x in s_lines]):
        tf = tmp / f"line{i}.txt"
        tf.write_text(ln, encoding="utf-8")
        font, _idx = font_file(bold)
        opts = [f"textfile='{_esc(tf)}'", f"fontsize={round(sz)}", f"fontcolor={_hexa(color)}", f"x={xexpr}", f"y={y}"]
        if bg[3] > 0:
            opts.append(f"box=1:boxcolor={_hexa(bg)}:boxborderw={pad}")
        else:  # cut-lite: no box, a shadow (drawtext's is hard-edged, offset like the preview's)
            opts.append(f"shadowcolor=black@{SHADOW_ALPHA:.2f}:shadowx=0:shadowy={max(1, round(sz * 0.05))}")
        if font:  # a .ttc gives its first face
            opts.insert(0, f"fontfile='{_esc(font)}'")
        parts.append("drawtext=" + ":".join(opts))
        y += lh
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
