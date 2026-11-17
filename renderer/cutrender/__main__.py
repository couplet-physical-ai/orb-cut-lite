"""`python3 -m cutrender <command>`: the Orb Cut Lite renderer CLI (README.md is the contract).

Every command writes JSON to stdout, one object per line: `progress` / `warning` events while it
works, then one final object (`done`, the probe result, or the problem list), or `{"event": "error",
"message": ...}` with exit code 1. SIGTERM / SIGINT cancel: ffmpeg children are killed, partial
output is removed, the last line is an error event with `"cancelled": true`, and the exit code is 130.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path

from . import doc as cutdoc
from . import render as R
from .errors import Cancelled, OrbError

EXIT_OK, EXIT_ERROR, EXIT_USAGE, EXIT_CANCELLED = 0, 1, 2, 130
STEP_AUDIO, STEP_RENDER, STEP_PROXY = "Mixing audio", "Rendering", "Making the edit proxy"
CANCEL_GRACE_S = 1.0  # after a signal: let the job stop by itself this long, then kill its ffmpeg children
JOIN_LIMIT_S = 20.0
THROTTLE_S = 0.2

_out_lock = threading.Lock()
_stdout_gone = threading.Event()  # the reader closed our stdout: treated as a cancel


def emit(obj):
    line = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
    with _out_lock:
        if _stdout_gone.is_set():
            return
        try:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        except (BrokenPipeError, ValueError):
            _stdout_gone.set()
            try:  # so the interpreter's own flush at exit stays quiet
                os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
            except (OSError, ValueError):
                pass


# --------------------------------------------------------------------------- child processes

_children = []
_children_lock = threading.Lock()
_RealPopen = subprocess.Popen


class _TrackedPopen(_RealPopen):
    """subprocess.Popen that remembers every child, so a cancel can kill them all."""

    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        with _children_lock:
            _children[:] = [p for p in _children if p.returncode is None]
            _children.append(self)


def _track_children():
    subprocess.Popen = _TrackedPopen  # subprocess.run and the vendored modules look it up at call time


def kill_children():
    with _children_lock:
        live = list(_children)
    for p in live:
        try:
            if p.poll() is None:
                p.kill()
        except OSError:
            pass


# --------------------------------------------------------------------------- running a job


def run_job(job, cleanup=()):
    """Run job(cancel) in a worker thread; SIGTERM/SIGINT set `cancel`, then kill the ffmpeg children.
    Returns (result, error, cancelled). `cleanup`: callables run after a cancel or an error."""
    cancel = threading.Event()
    box = {}
    signalled = {"at": None, "n": 0}

    def target():
        try:
            box["result"] = job(cancel)
        except BaseException as e:  # noqa: BLE001 - reported by the main thread
            box["error"] = e

    def on_signal(_signum, _frame):
        signalled["n"] += 1
        if signalled["at"] is None:
            signalled["at"] = time.monotonic()
        cancel.set()

    old = {}
    for s in (signal.SIGTERM, signal.SIGINT):
        try:
            old[s] = signal.signal(s, on_signal)
        except ValueError:  # not the main thread (embedded use): no signal handling
            pass
    worker = threading.Thread(target=target, name="cutrender-job", daemon=True)
    worker.start()
    try:
        killed = False
        while worker.is_alive():
            worker.join(0.05)
            if _stdout_gone.is_set() and signalled["at"] is None:
                on_signal(None, None)
            at = signalled["at"]
            if at is not None:
                now = time.monotonic()
                if now - at >= CANCEL_GRACE_S or signalled["n"] > 1:
                    kill_children()  # again each round: a job may start one more before it notices
                    killed = True
                if killed and now - at >= JOIN_LIMIT_S:
                    break
    finally:
        for s, h in old.items():
            signal.signal(s, h)
    cancelled = cancel.is_set() and "result" not in box  # a signal after the job finished cancels nothing
    err = box.get("error")
    if cancelled or err is not None:
        kill_children()
        for fn in cleanup:
            try:
                fn()
            except Exception:  # noqa: BLE001 - best effort
                pass
    return box.get("result"), err, cancelled


def finish(result, err, cancelled, done=None):
    """Emit the final line for a job and return the exit code."""
    if cancelled:
        emit({"event": "error", "message": "cancelled", "cancelled": True})
        return EXIT_CANCELLED
    if err is not None:
        return report_error(err)
    emit(done(result) if done else result)
    return EXIT_OK


def report_error(err):
    if isinstance(err, Cancelled):
        emit({"event": "error", "message": str(err) or "cancelled", "cancelled": True})
        return EXIT_CANCELLED
    ev = {"event": "error", "message": str(err)}
    if isinstance(err, cutdoc.DocError):
        ev["problems"] = err.problems
    elif not isinstance(err, OrbError):
        ev["message"] = f"{type(err).__name__}: {err}"
        traceback.print_exception(type(err), err, err.__traceback__, file=sys.stderr)
    emit(ev)
    return EXIT_ERROR


class Progress:
    """`progress` events (label, done, total, unit, step, steps), at most one per THROTTLE_S per step
    except a step's first and last."""

    def __init__(self, steps):
        self.steps = list(steps)
        self.last = {}

    def __call__(self, label, done, total, unit):
        now = time.monotonic()
        prev = self.last.get(label)
        final = total and done >= total
        if prev is not None and not final and now - prev[0] < THROTTLE_S:
            return
        if prev is not None and prev[1] == (done, total):
            return
        self.last[label] = (now, (done, total))
        step = self.steps.index(label) + 1 if label in self.steps else None
        emit({"event": "progress", "label": label, "done": done, "total": total, "unit": unit, "step": step,
              "steps": len(self.steps)})


# --------------------------------------------------------------------------- inputs


def load_json(path, what):
    try:
        text = sys.stdin.read() if str(path) == "-" else Path(path).read_text(encoding="utf-8")
    except OSError as e:
        raise OrbError(f"can't read {what} {path}: {e.strerror or e}") from None
    try:
        return json.loads(text)
    except ValueError as e:
        raise OrbError(f"{what} {path} is not JSON: {e}") from None


def load_media(path):
    """MEDIA.json -> render's media table {id: {path, kind, has_audio, has_video}}. Values are a path or
    {"path", "kind"?, "has_audio"?, "has_video"?}; relative paths are against MEDIA.json's folder."""
    if path is None:
        return {}
    raw = load_json(path, "the media table")
    if not isinstance(raw, dict):
        raise OrbError("the media table must be a JSON object: {media id: path or {path, kind?, has_audio?}}")
    base = Path.cwd() if str(path) == "-" else Path(path).resolve().parent
    out = {}
    for mid, v in raw.items():
        entry = {"path": v} if isinstance(v, str) else dict(v) if isinstance(v, dict) else None
        if not entry or not isinstance(entry.get("path"), str) or not entry["path"]:
            raise OrbError(f"media {mid!r}: give a file path (or an object with \"path\")")
        p = Path(entry["path"]).expanduser()
        kind = entry.get("kind")
        if kind not in (None, "video", "image", "audio"):
            raise OrbError(f"media {mid!r}: kind must be video, image or audio")
        out[mid] = {"path": str(p if p.is_absolute() else base / p), "kind": kind,
                    "has_audio": entry.get("has_audio"),
                    "has_video": entry.get("has_video") if entry.get("has_video") is not None
                    else (None if kind is None else kind in ("video", "image"))}
    return out


def check_media(doc, media, clips=None):
    """An OrbError naming every media id a clip needs that is not in the table or not on disk."""
    hidden = {t.get("id") for t in doc.get("tracks") or [] if t.get("hidden")}
    not_listed, not_found = [], []
    for c in doc.get("clips") if clips is None else clips:
        mid = c.get("media")
        if not mid or c.get("track") in hidden:
            continue
        e = media.get(mid)
        if e is None:
            if mid not in not_listed:
                not_listed.append(mid)
        elif not os.path.exists(e["path"]) and e["path"] not in not_found:
            not_found.append(e["path"])
    parts = []
    if not_listed:
        parts.append(f"not in the media table: {', '.join(not_listed)}")
    if not_found:
        parts.append(f"files not found: {', '.join(not_found)}")
    if parts:
        raise OrbError("the timeline uses media that is missing (" + "; ".join(parts) + ")")


def has_sound(doc, media):
    """Whether rendering mixes any audio (orb/cut/ops.py has_sound, on render's media table)."""
    tracks = {t.get("id"): t for t in doc.get("tracks") or []}
    for c in doc.get("clips") or []:
        m = media.get(c.get("media"))
        t = tracks.get(c.get("track")) or {}
        if (m and m.get("has_audio") and m.get("kind") != "image" and not t.get("muted") and not t.get("hidden")
                and (c.get("volume") is None or c.get("volume") > 0)):
            return True
    return False


# --------------------------------------------------------------------------- commands


def cmd_render(a):
    out = Path(a.out).expanduser().resolve()
    man_path = Path(a.manifest).expanduser().resolve() if a.manifest else out.with_suffix(".cut.json")
    staging = out.parent / f".{out.name}.{os.getpid()}.cutrender"
    if (a.start is not None or a.end is not None) and a.chapter is not None:
        raise OrbError("give --chapter or --start/--end, not both")
    doc = load_json(a.doc, "the document")
    media = load_media(a.media)
    cutdoc.validate(doc)
    check_media(doc, media)
    d = cutdoc.normalized(doc)
    total = cutdoc.duration(d)
    if a.chapter is not None:
        ch = cutdoc.find_chapter(d, a.chapter)
        rng = cutdoc.chapter_range(d, ch) if ch else None
        if rng:
            total = max(0, min(rng[1], total) - rng[0])
    elif a.start is not None or a.end is not None:
        r0 = a.start or 0
        total = max(0, (total if a.end is None else min(a.end, total)) - r0)
    frame_range = (a.start or 0, a.end) if (a.start is not None or a.end is not None) else None

    def job(cancel):
        used = {c.get("media") for c in d["clips"] if c.get("media")}
        for mid in used:
            if mid in media:
                if cancel.is_set():
                    raise Cancelled("render cancelled")
                R._complete(media[mid])  # probe once here; plan() reuses the filled entry
        steps = ([STEP_AUDIO] if has_sound(d, media) else []) + [STEP_RENDER]
        prog = Progress(steps)
        frames_total = total or 1

        def on_progress(stage, frac, _msg):
            if stage == "video":
                prog(STEP_RENDER, round(frac * frames_total), frames_total, "frames")
            elif stage == "audio" and STEP_AUDIO in steps:
                prog(STEP_AUDIO, round(frac * 1000), 1000, "permille")
            elif stage == "prepare":
                first = steps[0]
                prog(first, 0, 1000 if first == STEP_AUDIO else frames_total,
                     "permille" if first == STEP_AUDIO else "frames")
            elif stage == "finish" and frac >= 1:
                prog(STEP_RENDER, frames_total, frames_total, "frames")

        staging.mkdir(parents=True, exist_ok=True)
        try:
            res = R.render(doc, media, staging, name="render", title=a.title or out.stem, preset=a.preset,
                           chapter=a.chapter, cut_id=a.cut_id, doc_version=a.doc_version, on_progress=on_progress,
                           warn=lambda m: emit({"event": "warning", "message": m}), cancel=cancel,
                           frame_range=frame_range)
            if cancel.is_set():
                raise Cancelled("render cancelled")
            man_path.parent.mkdir(parents=True, exist_ok=True)
            os.replace(res["manifest_path"], man_path)
            os.replace(res["path"], out)
        finally:
            shutil.rmtree(staging, ignore_errors=True)
        return res

    def done(res):
        return {"event": "done", "path": str(out), "manifest": str(man_path), "frames": res["frames"],
                "width": res["width"], "height": res["height"], "fps": res["fps"], "seconds": res["seconds"],
                "preset": res["preset"], "range": res["range"], "chapters": len(res["manifest"]["chapters"]),
                "scenes": len(res["manifest"]["scenes"])}

    out.parent.mkdir(parents=True, exist_ok=True)
    return finish(*run_job(job, [lambda: shutil.rmtree(staging, ignore_errors=True)]), done=done)


def cmd_frame(a):
    from .frame import render_frame

    out = Path(a.out).expanduser().resolve()
    doc = load_json(a.doc, "the document")
    media = load_media(a.media)
    cutdoc.validate(doc)
    n = a.frame
    check_media(doc, media, [c for c in doc.get("clips") or [] if isinstance(c, dict) and cutdoc.is_int(
        c.get("start")) and c["start"] <= n < cutdoc.clip_end(c)])

    def job(cancel):
        return render_frame(doc, media, n, out, width=a.width, cancel=cancel, quality=a.quality,
                            warn=lambda m: emit({"event": "warning", "message": m}))

    part = out.with_name(f".{out.name}.part")
    return finish(*run_job(job, [lambda: part.unlink(missing_ok=True)]), done=lambda r: {"event": "done", **r})


_FORMAT_MIME = {"png_pipe": "image/png", "jpeg_pipe": "image/jpeg", "webp_pipe": "image/webp", "gif": "image/gif",
                "bmp_pipe": "image/bmp", "tiff_pipe": "image/tiff", "wav": "audio/wav", "mp3": "audio/mpeg",
                "flac": "audio/flac", "ogg": "audio/ogg", "aiff": "audio/aiff", "aac": "audio/aac",
                "avi": "video/x-msvideo"}


def _mime(pr):
    if pr["mime"] != "application/octet-stream":
        return pr["mime"]
    fmt = pr.get("format") or ""
    if fmt in _FORMAT_MIME:
        return _FORMAT_MIME[fmt]
    if fmt.startswith("mov,mp4"):
        return "audio/mp4" if pr["kind"] == "audio" else "video/mp4"
    if fmt.startswith("matroska"):
        return "video/webm" if pr.get("codec") in ("vp8", "vp9", "av1") else "video/x-matroska"
    return pr["mime"]


def cmd_probe(a):
    from .probe import probe

    path = Path(a.file).expanduser()
    if not path.is_file():
        raise OrbError(f"no such file: {path}")
    pr = probe(path)
    image = pr["kind"] == "image"
    emit({"kind": pr["kind"], "mime": _mime(pr), "duration_frames": 0 if image else pr["duration_frames"] or 0,
          "fps": None if image else pr["fps"], "width": pr["width"], "height": pr["height"],
          "has_audio": bool(pr["has_audio"]), "has_video": bool(pr["has_video"]),
          "duration_seconds": 0 if image else pr["duration_s"], "codec": pr["codec"], "format": pr.get("format")})
    return EXIT_OK


def cmd_check(a):
    doc = load_json(a.doc, "the document")
    problems = cutdoc.problems(doc)
    emit(problems)
    return EXIT_ERROR if problems else EXIT_OK


def cmd_poster(a):
    from .probe import kind_of, poster, probe

    src = Path(a.file).expanduser()
    out = Path(a.out).expanduser().resolve()
    if not src.is_file():
        raise OrbError(f"no such file: {src}")
    part = out.with_name(f".{out.name}.part")

    def job(_cancel):
        try:
            kind = probe(src)["kind"]
        except OrbError:
            kind = kind_of(src)
        data = poster(src, kind, width=a.width, max_bytes=a.max_bytes)
        if data is None:
            raise OrbError(f"no poster for {src.name} (ffmpeg could not make one within {a.max_bytes} bytes)")
        out.parent.mkdir(parents=True, exist_ok=True)
        part.write_bytes(data)
        os.replace(part, out)
        return {"event": "done", "path": str(out), "bytes": len(data), "kind": kind}

    return finish(*run_job(job, [lambda: part.unlink(missing_ok=True)]))


def cmd_proxy(a):
    from .proxy import make_proxy

    src = Path(a.file).expanduser()
    out = Path(a.out).expanduser().resolve()
    if not src.is_file():
        raise OrbError(f"no such file: {src}")
    part = out.with_name(f".{out.name}.part")
    prog = Progress([STEP_PROXY])

    def job(cancel):
        return make_proxy(src, out, cancel=cancel, on_progress=lambda d, t: prog(STEP_PROXY, d, t, "frames"))

    return finish(*run_job(job, [lambda: part.unlink(missing_ok=True)]), done=lambda r: {"event": "done", **r})


# --------------------------------------------------------------------------- main


def _frame_arg(text):
    try:
        v = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a whole frame: {text!r}") from None
    if v < 0:
        raise argparse.ArgumentTypeError("frames are >= 0")
    return v


def parser():
    p = argparse.ArgumentParser(prog="python3 -m cutrender", description="The Orb Cut Lite renderer (JSON lines out).")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("render", help="render a document to a frame-exact MP4 + manifest")
    r.add_argument("--doc", required=True, help="orb-cut/1 document (JSON file, - for stdin)")
    r.add_argument("--media", help="media table JSON: {media id: path or {path, kind?, has_audio?}}")
    r.add_argument("--out", required=True, help="the MP4 to write")
    r.add_argument("--preset", choices=sorted(R.PRESETS), default="preview")
    r.add_argument("--chapter", help="only this chapter (id, name or 1-based number)")
    r.add_argument("--start", type=_frame_arg, help="first timeline frame (default 0)")
    r.add_argument("--end", type=_frame_arg, help="timeline frame to stop before (default: the sequence's end)")
    r.add_argument("--manifest", help="where the orb-cut-render/1 manifest goes (default: OUT with .cut.json)")
    r.add_argument("--title", help="the MP4's title metadata (default: OUT's name)")
    r.add_argument("--cut-id", help="the manifest's `cut`")
    r.add_argument("--doc-version", type=int, help="the manifest's `doc_version`")
    f = sub.add_parser("frame", help="one composited timeline frame as a JPEG")
    f.add_argument("--doc", required=True)
    f.add_argument("--media")
    f.add_argument("--frame", required=True, type=_frame_arg)
    f.add_argument("--out", required=True)
    f.add_argument("--width", type=int, help="JPEG width (default: the doc's); height keeps the aspect")
    f.add_argument("--quality", type=int, default=3, choices=range(2, 32), metavar="2-31",
                   help="JPEG q (2 best, default 3)")
    pr = sub.add_parser("probe", help="what a media file is (JSON)")
    pr.add_argument("file")
    c = sub.add_parser("check", help="validate a document: problems as a JSON list (exit 1 if any)")
    c.add_argument("--doc", required=True)
    po = sub.add_parser("poster", help="a poster JPEG of a media file")
    po.add_argument("file")
    po.add_argument("--out", required=True)
    po.add_argument("--max-bytes", type=int, default=98304)
    po.add_argument("--width", type=int, default=320)
    px = sub.add_parser("proxy", help="a short-GOP H.264 edit proxy of a video")
    px.add_argument("file")
    px.add_argument("--out", required=True)
    return p


COMMANDS = {"render": cmd_render, "frame": cmd_frame, "probe": cmd_probe, "check": cmd_check, "poster": cmd_poster,
            "proxy": cmd_proxy}


def main(argv=None):
    args = parser().parse_args(argv)
    _track_children()

    def early_term(_signum, _frame):  # a SIGTERM before (or after) the job: same exit as a cancel
        raise KeyboardInterrupt

    try:
        signal.signal(signal.SIGTERM, early_term)
    except ValueError:  # not the main thread
        pass
    try:
        return COMMANDS[args.cmd](args)
    except BaseException as e:  # noqa: BLE001 - every failure is one JSON line
        if isinstance(e, SystemExit):
            raise
        if isinstance(e, KeyboardInterrupt):
            emit({"event": "error", "message": "cancelled", "cancelled": True})
            return EXIT_CANCELLED
        return report_error(e)


if __name__ == "__main__":
    sys.exit(main())
