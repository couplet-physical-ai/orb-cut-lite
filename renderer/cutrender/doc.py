"""The Orb Cut timeline document, `orb-cut/1` (docs/cut.md#the-timeline-document).

All timeline positions are integer frames at `doc.fps`. Studio's model, this renderer and the cloud's
validator enforce the same rules (validate()); unknown keys are kept everywhere (forward compatible).
"""
from __future__ import annotations

import copy
import json
import math
import re
import secrets

from .errors import OrbError

SCHEMA = "orb-cut/1"
MAX_DOC_BYTES = 4 * 1024 * 1024
TRACK_KINDS = ("video", "overlay", "audio")
FITS = ("contain", "cover", "fill")
TRANSITIONS = ("crossfade", "dip_black")
GENERATORS = ("title", "solid")
ALIGNS = ("center", "lower_third", "top")
SPEED_MIN, SPEED_MAX = 0.25, 4.0
# cut-lite: clip.transform {x, y, scale} (shared/model/transform.ts): the layer's centre as a fraction of the
# frame and a multiplier of its fitted size
TRANSFORM_SCALE_MIN, TRANSFORM_SCALE_MAX = 0.05, 4.0
# cut-lite (0.4.1): doc.loudness {lufs, true_peak_db} (shared/model/loudness.ts): the master-bus target an export
# masters its mix to (master.py); absent or null = off
LOUDNESS_LUFS_MIN, LOUDNESS_LUFS_MAX = -30.0, -8.0
TRUE_PEAK_MIN, TRUE_PEAK_MAX, TRUE_PEAK_DEFAULT = -9.0, 0.0, -1.0
MAX_FRAME = 2**31 - 1  # the cloud's integer columns and every client's int32 math
_B36 = "0123456789abcdefghijklmnopqrstuvwxyz"


class DocError(OrbError):
    """A document that breaks the rules: `problems` lists each one (`path: problem`)."""

    def __init__(self, problems):
        self.problems = list(problems)
        more = len(self.problems) - 5
        super().__init__("not a valid orb-cut/1 document: " + "; ".join(self.problems[:5])
                         + (f" (and {more} more)" if more > 0 else ""))


def new_id(prefix):
    """`c_k3j9x0a1bz`: a prefix and 10 random base-36 characters (clients make doc ids)."""
    return f"{prefix}_" + "".join(secrets.choice(_B36) for _ in range(10))


def default_doc(fps=30, width=1920, height=1080):
    """A new cut's document (the cloud's default): 30 fps 1920x1080, tracks V1, V2, Titles (overlay), A1."""
    return {"schema": SCHEMA, "fps": fps, "width": width, "height": height, "sample_rate": 48000,
            "background": "#000000",
            "tracks": [{"id": tid, "kind": kind, "name": name, "muted": False, "locked": False, "hidden": False}
                       for tid, kind, name in (("t_v1", "video", "V1"), ("t_v2", "video", "V2"),
                                               ("t_o1", "overlay", "Titles"), ("t_a1", "audio", "A1"))],
            "clips": [], "scenes": [], "chapters": [], "markers": [], "ext": {}}


def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def round_half_up(x):
    """JavaScript's Math.round (half up, also for negatives), so Studio and the CLI agree on every frame."""
    return math.floor(x + 0.5)


def speed_of(clip):
    s = clip.get("speed")
    return float(s) if is_num(s) and s > 0 else 1.0


def clip_frames(clip):
    """A clip's length on the timeline: round((out - in) / speed)."""
    return max(0, round_half_up((clip["out"] - clip["in"]) / speed_of(clip)))


def clip_end(clip):
    return clip["start"] + clip_frames(clip)


def tracks_by_id(doc):
    return {t["id"]: t for t in doc.get("tracks") or [] if isinstance(t, dict) and "id" in t}


def duration(doc):
    """Sequence duration in frames: the latest clip end over the tracks that are not hidden (0 if empty)."""
    hidden = {t.get("id") for t in doc.get("tracks") or [] if isinstance(t, dict) and t.get("hidden")}
    return max((clip_end(c) for c in doc.get("clips") or [] if c.get("track") not in hidden), default=0)


def chapter_range(doc, chapter):
    """(start, end) of a chapter: its first scene's start to its last scene's end."""
    scenes = {s["id"]: s for s in doc.get("scenes") or []}
    picked = [scenes[i] for i in chapter.get("scenes") or [] if i in scenes]
    if not picked:
        return None
    return min(s["start"] for s in picked), max(s["end"] for s in picked)


def find_chapter(doc, ref):
    """A chapter by id, by name (case-insensitive) or by its 1-based number."""
    chs = doc.get("chapters") or []
    for c in chs:
        if c.get("id") == ref:
            return c
    for c in chs:
        if str(c.get("name", "")).lower() == str(ref).lower():
            return c
    if str(ref).isdigit() and 1 <= int(ref) <= len(chs):
        return chs[int(ref) - 1]
    return None


_HEX = re.compile(r"^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
_FUNC = re.compile(r"^rgba?\(\s*([^)]*)\)$", re.IGNORECASE)
NAMED = {"black": (0, 0, 0, 1.0), "white": (255, 255, 255, 1.0), "transparent": (0, 0, 0, 0.0),
         "red": (255, 0, 0, 1.0), "green": (0, 128, 0, 1.0), "blue": (0, 0, 255, 1.0),
         "gray": (128, 128, 128, 1.0), "grey": (128, 128, 128, 1.0)}


_RAISE = object()


def parse_color(text, default=_RAISE):
    """'#fff', '#ff7212', '#ff721280', 'rgb(…)', 'rgba(0,0,0,.5)', 'black' -> (r, g, b, a 0..1)."""
    if text is None and default is not _RAISE:
        return default
    t = str(text).strip()
    if t.lower() in NAMED:
        return NAMED[t.lower()]
    m = _HEX.match(t)
    if m:
        h = m.group(1)
        if len(h) in (3, 4):
            h = "".join(ch * 2 for ch in h)
        r, g, b = (int(h[i:i + 2], 16) for i in (0, 2, 4))
        a = int(h[6:8], 16) / 255 if len(h) == 8 else 1.0
        return r, g, b, a
    m = _FUNC.match(t)
    if m:
        parts = [p.strip() for p in re.split(r"[,\s/]+", m.group(1).strip()) if p.strip()]
        try:
            if len(parts) in (3, 4):
                rgb = [max(0, min(255, round(float(p[:-1]) * 2.55 if p.endswith("%") else float(p))))
                       for p in parts[:3]]
                a = 1.0
                if len(parts) == 4:
                    p = parts[3]
                    a = float(p[:-1]) / 100 if p.endswith("%") else float(p)
                return rgb[0], rgb[1], rgb[2], max(0.0, min(1.0, a))
        except ValueError:
            pass
    if default is not _RAISE:
        return default
    raise ValueError(f"not a colour: {text!r}")


class _Checker:
    """The cloud's validator (orb-studio-cloud src/app/cutdoc.py), rule for rule and message for message."""

    def __init__(self):
        self.errors = []

    def err(self, path, problem):
        self.errors.append(f"{path}: {problem}")

    def obj(self, v, path):
        if not isinstance(v, dict):
            self.err(path, "must be an object")
            return False
        return True

    def lst(self, parent, key, path):
        v = parent.get(key, [])
        if v is None:
            return []
        if not isinstance(v, list):
            self.err(f"{path}.{key}", "must be an array")
            return []
        return v

    def frame(self, item, key, path, *, required=True, lo=0):
        if key not in item or item[key] is None:
            if required:
                self.err(f"{path}.{key}", "is required (an integer frame)")
            return False
        v = item[key]
        if not is_int(v):
            self.err(f"{path}.{key}", f"must be an integer frame (got {json.dumps(v)[:40]})")
            return False
        if v < lo or v > MAX_FRAME:
            self.err(f"{path}.{key}", f"must be between {lo} and {MAX_FRAME} (got {v})")
            return False
        return True

    def string(self, item, key, path, *, required=False, limit=2000):
        if key not in item or item[key] is None:
            if required:
                self.err(f"{path}.{key}", "is required (a string)")
            return False
        v = item[key]
        if not isinstance(v, str):
            self.err(f"{path}.{key}", "must be a string")
            return False
        if len(v) > limit:
            self.err(f"{path}.{key}", f"is longer than {limit} characters")
            return False
        return True

    def ident(self, item, path, seen):
        v = item.get("id")
        if not isinstance(v, str) or not v.strip() or len(v) > 100:
            self.err(f"{path}.id", "is required (a non-empty string of up to 100 characters)")
            return None
        if v in seen:
            self.err(f"{path}.id", f"{v!r} is used twice")
            return None
        seen.add(v)
        return v

    def number(self, item, key, path, lo, hi):
        if key not in item or item[key] is None:
            return
        v = item[key]
        if not is_num(v) or v > hi or v < lo:
            self.err(f"{path}.{key}", f"must be a number at least {lo} and at most {hi}")

    def boolean(self, item, key, path):
        if key in item and item[key] is not None and not isinstance(item[key], bool):
            self.err(f"{path}.{key}", "must be true or false")

    def ext(self, item, path):
        if "ext" in item and item["ext"] is not None and not isinstance(item["ext"], dict):
            self.err(f"{path}.ext", "must be an object")


def _problems(doc):
    c = _Checker()
    if not isinstance(doc, dict):
        return ["doc: must be an object"]
    if doc.get("schema") != SCHEMA:
        c.err("doc.schema", f"must be {SCHEMA!r} (got {json.dumps(doc.get('schema'))[:40]})")
    if "fps" not in doc or not is_num(doc["fps"]) or not 0 < doc["fps"] <= 1000:
        c.err("doc.fps", "must be a number greater than 0 and at most 1000")
    for key in ("width", "height"):
        if key not in doc or not is_int(doc[key]) or not 1 <= doc[key] <= 16384:
            c.err(f"doc.{key}", "must be an integer from 1 to 16384")
    if "sample_rate" in doc and (not is_int(doc["sample_rate"]) or not 8000 <= doc["sample_rate"] <= 384000):
        c.err("doc.sample_rate", "must be an integer from 8000 to 384000")
    c.string(doc, "background", "doc", limit=100)
    c.ext(doc, "doc")
    loud = doc.get("loudness")  # cut-lite: optional {lufs, true_peak_db} or null; other keys allowed
    if loud is not None:
        if not isinstance(loud, dict):
            c.err("doc.loudness", "must be an object ({lufs, true_peak_db}) or null")
        else:
            if loud.get("lufs") is None:
                c.err("doc.loudness.lufs", f"is required (a number from {LOUDNESS_LUFS_MIN:g} to {LOUDNESS_LUFS_MAX:g} LUFS)")
            c.number(loud, "lufs", "doc.loudness", LOUDNESS_LUFS_MIN, LOUDNESS_LUFS_MAX)
            c.number(loud, "true_peak_db", "doc.loudness", TRUE_PEAK_MIN, TRUE_PEAK_MAX)
    tracks = {}
    seen = set()
    for i, t in enumerate(c.lst(doc, "tracks", "doc")):
        path = f"doc.tracks[{i}]"
        if not c.obj(t, path):
            continue
        tid = c.ident(t, path, seen)
        if t.get("kind") not in TRACK_KINDS:
            c.err(f"{path}.kind", f"must be one of {', '.join(TRACK_KINDS)}")
        elif tid is not None:
            tracks[tid] = t["kind"]
        c.string(t, "name", path, limit=200)
        for flag in ("muted", "locked", "hidden"):
            c.boolean(t, flag, path)
        c.ext(t, path)
    _clips(c, doc, tracks)
    scenes = _scenes(c, doc)
    _chapters(c, doc, scenes)
    seen = set()
    for i, m in enumerate(c.lst(doc, "markers", "doc")):
        path = f"doc.markers[{i}]"
        if not c.obj(m, path):
            continue
        c.ident(m, path, seen)
        c.frame(m, "frame", path)
        c.string(m, "name", path, limit=500)
        c.ext(m, path)
    return c.errors


def _clips(c, doc, tracks):
    seen, by_track = set(), {}
    for i, clip in enumerate(c.lst(doc, "clips", "doc")):
        path = f"doc.clips[{i}]"
        if not c.obj(clip, path):
            continue
        before = len(c.errors)
        c.ident(clip, path, seen)
        track = clip.get("track")
        if not isinstance(track, str) or track not in tracks:
            c.err(f"{path}.track", f"{json.dumps(track)[:60]} is not a track in doc.tracks")
        media, generator = clip.get("media"), clip.get("generator")
        if media is None:
            if not isinstance(generator, dict) or not isinstance(generator.get("kind"), str):
                c.err(f"{path}.media", 'is null, so the clip needs a generator ({"kind": "title"|"solid", …})')
            elif tracks.get(track) == "audio":
                c.err(f"{path}.media", "generated clips (media null) only go on video/overlay tracks")
        elif not isinstance(media, str) or not media.strip() or len(media) > 100:
            c.err(f"{path}.media", "must be a media id (string) or null")
        if generator is not None and not isinstance(generator, dict):
            c.err(f"{path}.generator", "must be an object or null")
        ok_start = c.frame(clip, "start", path)
        ok_in = c.frame(clip, "in", path)
        ok_out = c.frame(clip, "out", path)
        if ok_in and ok_out and clip["out"] <= clip["in"]:
            c.err(f"{path}.out", f"must be greater than in ({clip['in']}), got {clip['out']}")
        c.number(clip, "speed", path, SPEED_MIN, SPEED_MAX)
        c.number(clip, "volume", path, 0.0, 16.0)
        c.number(clip, "opacity", path, 0.0, 1.0)
        if "fit" in clip and clip["fit"] is not None and clip["fit"] not in FITS:
            c.err(f"{path}.fit", f"must be one of {', '.join(FITS)}")
        c.frame(clip, "fade_in", path, required=False)
        c.frame(clip, "fade_out", path, required=False)
        tf = clip.get("transform")  # cut-lite: optional {x, y, scale}, each optional; other keys allowed
        if tf is not None:
            if not isinstance(tf, dict):
                c.err(f"{path}.transform", "must be an object ({x, y, scale}) or null")
            else:
                c.number(tf, "x", f"{path}.transform", 0.0, 1.0)
                c.number(tf, "y", f"{path}.transform", 0.0, 1.0)
                c.number(tf, "scale", f"{path}.transform", TRANSFORM_SCALE_MIN, TRANSFORM_SCALE_MAX)
        tr = clip.get("transition_in")
        if tr is not None:
            if not isinstance(tr, dict):
                c.err(f"{path}.transition_in", "must be an object or null")
            else:
                if tr.get("kind") not in TRANSITIONS:
                    c.err(f"{path}.transition_in.kind", f"must be one of {', '.join(TRANSITIONS)}")
                c.frame(tr, "frames", f"{path}.transition_in", lo=1)
        c.string(clip, "name", path, limit=500)
        c.ext(clip, path)
        if len(c.errors) == before and ok_start and isinstance(track, str):
            by_track.setdefault(track, []).append((i, path, clip))
    for track, items in by_track.items():
        items = sorted(items, key=lambda x: (x[2]["start"], x[0]))
        prev = None
        for item in items:
            _, path, clip = item
            if prev is not None:
                pclip = prev[2]
                pend, end = clip_end(pclip), clip_end(clip)
                if clip["start"] < pend:
                    overlap = pend - clip["start"]
                    tr = clip.get("transition_in")
                    frames = tr.get("frames") if isinstance(tr, dict) else None
                    where = f"{path} (track {track!r})"
                    if not is_int(frames):
                        c.err(where, f"overlaps {pclip.get('id')!r} by {overlap} frames; clips on one track "
                              "only overlap by the frames a transition_in declares")
                    elif overlap > frames:
                        c.err(where, f"overlaps {pclip.get('id')!r} by {overlap} frames but its transition_in "
                              f"is {frames} frames")
                    elif clip["start"] <= pclip["start"] or end <= pend:
                        c.err(where, f"a transition can't cover all of {pclip.get('id')!r}")
            prev = item


def _scenes(c, doc):
    ids, seen = [], set()
    prev_end = prev_id = None
    for i, s in enumerate(c.lst(doc, "scenes", "doc")):
        path = f"doc.scenes[{i}]"
        if not c.obj(s, path):
            continue
        sid = c.ident(s, path, seen)
        if sid is not None:
            ids.append(sid)
        ok = c.frame(s, "start", path) & c.frame(s, "end", path)
        if ok:
            if s["end"] <= s["start"]:
                c.err(f"{path}.end", f"must be greater than start ({s['start']}), got {s['end']}")
            elif prev_end is not None and s["start"] < prev_end:
                c.err(f"{path}.start", f"scenes are sorted by start and don't overlap: starts at {s['start']}, "
                      f"before {prev_id!r} ends ({prev_end})")
            else:
                prev_end, prev_id = s["end"], s.get("id")
        c.string(s, "name", path, limit=500)
        c.string(s, "notes", path, limit=20000)
        c.ext(s, path)
    return ids


def _chapters(c, doc, scenes):
    order = {sid: i for i, sid in enumerate(scenes)}
    owner, seen = {}, set()
    for i, ch in enumerate(c.lst(doc, "chapters", "doc")):
        path = f"doc.chapters[{i}]"
        if not c.obj(ch, path):
            continue
        cid = c.ident(ch, path, seen) or f"#{i}"
        refs = ch.get("scenes")
        if not isinstance(refs, list) or not refs:
            c.err(f"{path}.scenes", "must list 1 or more scene ids")
            continue
        idx = []
        for j, ref in enumerate(refs):
            if not isinstance(ref, str) or ref not in order:
                c.err(f"{path}.scenes[{j}]", f"{json.dumps(ref)[:60]} is not a scene in doc.scenes")
                continue
            if ref in owner:
                c.err(f"{path}.scenes[{j}]", f"scene {ref!r} is already in chapter {owner[ref]!r} (a scene belongs to "
                      "at most one chapter)")
                continue
            owner[ref] = cid
            idx.append(order[ref])
        if idx and idx != list(range(idx[0], idx[0] + len(idx))):
            c.err(f"{path}.scenes", "must be scenes that are consecutive in scene order (e.g. the 2nd, 3rd and 4th)")
        c.string(ch, "name", path, limit=500)
        c.string(ch, "notes", path, limit=20000)
        c.ext(ch, path)


def validate(doc, size=True):
    """Raise DocError listing what breaks the rules (the cloud's validator, Studio's model and this
    agree rule for rule); returns doc unchanged."""
    if size:
        try:
            n = len(json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode())
        except (TypeError, ValueError) as e:
            raise DocError([f"doc: is not JSON ({e})"]) from e
        if n > MAX_DOC_BYTES:
            raise DocError([f"doc: is {n} bytes, the limit is {MAX_DOC_BYTES}"])
    p = _problems(doc)
    if p:
        raise DocError(p)
    return doc


def problems(doc):
    """validate() as a list (empty when valid)."""
    try:
        validate(doc)
    except DocError as e:
        return e.problems
    return []


def normalized(doc):
    """A deep copy with every optional field filled in (what the renderer reads); unknown keys stay."""
    d = copy.deepcopy(doc)
    d.setdefault("sample_rate", 48000)
    d.setdefault("background", "#000000")
    for k in ("tracks", "clips", "scenes", "chapters", "markers"):
        d[k] = d.get(k) or []
    for t in d["tracks"]:
        for k in ("muted", "locked", "hidden"):
            t[k] = bool(t.get(k))
    for c in d["clips"]:
        c["speed"] = speed_of(c)
        c["volume"] = float(c["volume"]) if is_num(c.get("volume")) else 1.0
        c["opacity"] = float(c["opacity"]) if is_num(c.get("opacity")) else 1.0
        c["fit"] = c.get("fit") or "contain"
        c["fade_in"] = c.get("fade_in") or 0
        c["fade_out"] = c.get("fade_out") or 0
        c.setdefault("transition_in", None)
        c.setdefault("generator", None)
        c.setdefault("media", None)
    return d


def loudness_of(doc):
    """cut-lite: the doc's master loudness target as (lufs, true_peak_db) with the default ceiling filled in, or None
    when it is off (absent, null)."""
    loud = doc.get("loudness")
    if not isinstance(loud, dict) or not is_num(loud.get("lufs")):
        return None
    tp = loud.get("true_peak_db")
    return float(loud["lufs"]), float(tp) if is_num(tp) else TRUE_PEAK_DEFAULT


def transform_of(clip):
    """cut-lite: a clip's transform as (x, y, scale) with the defaults (0.5, 0.5, 1) filled in and clamped to
    the valid ranges, or None when the clip has none (the full-frame layout, pixel for pixel as before)."""
    tf = clip.get("transform")
    if not isinstance(tf, dict):
        return None

    def num(k, default, lo, hi):
        v = tf.get(k)
        v = float(v) if is_num(v) else default
        return min(hi, max(lo, v))

    return (num("x", 0.5, 0.0, 1.0), num("y", 0.5, 0.0, 1.0),
            num("scale", 1.0, TRANSFORM_SCALE_MIN, TRANSFORM_SCALE_MAX))


def media_ids(doc):
    """The media ids the document's clips use, in first-use order."""
    out = []
    for c in doc.get("clips") or []:
        m = c.get("media")
        if m and m not in out:
            out.append(m)
    return out


def summary(doc):
    """One line: '42 clips on 4 tracks, 1:23.4, 6 scenes in 2 chapters'."""
    fps = doc.get("fps") or 30
    n = duration(doc)
    return (f"{len(doc.get('clips') or [])} clips on {len(doc.get('tracks') or [])} tracks, {timecode(n, fps)}, "
            f"{len(doc.get('scenes') or [])} scenes in {len(doc.get('chapters') or [])} chapters")


def timecode(frames, fps):
    """1234 frames at 30 fps -> '0:41.13' (m:ss.ff), or 'h:mm:ss.ff' past an hour."""
    fps_i = max(1, round(fps))
    total = int(frames // fps_i)
    ff = int(frames - total * fps_i)
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}.{ff:02d}" if h else f"{m}:{s:02d}.{ff:02d}"
