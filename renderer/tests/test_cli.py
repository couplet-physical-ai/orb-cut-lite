"""`python3 -m cutrender`: every command end to end in a subprocess (JSON lines, exit codes, files)."""
from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tests import support as S  # noqa: E402

from cutrender.probe import has_filter  # noqa: E402

PAL, near, px = S.PAL, S.near, S.px
PROGRESS_KEYS = {"event", "label", "done", "total", "unit", "step", "steps"}


def env(extra_path=None):
    e = dict(os.environ)
    parts = [str(extra_path)] if extra_path else []
    e["PYTHONPATH"] = os.pathsep.join([*parts, str(S.RENDERER)])
    e.pop("PYTHONSTARTUP", None)
    return e


def cli(*args, extra_path=None, stdin=None, timeout=120):
    """(exit code, [JSON objects from stdout], stderr). Every stdout line must be JSON."""
    r = subprocess.run([sys.executable, "-m", "cutrender", *map(str, args)], capture_output=True, text=True,
                       env=env(extra_path), input=stdin, timeout=timeout, cwd=str(S.RENDERER.parent))
    lines = [json.loads(ln) for ln in r.stdout.splitlines() if ln.strip()]
    return r.returncode, lines, r.stderr


def write_json(path, obj):
    path.write_text(json.dumps(obj), encoding="utf-8")
    return path


# Linux reads /proc (CI's node:22-bookworm-slim image has no `ps`); macOS asks ps.
LINUX_PROC = sys.platform.startswith("linux") and os.path.exists("/proc/self/stat")


def _proc_stat(pid):
    """(state, ppid) of `pid` from /proc/<pid>/stat, None when it is gone"""
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8", errors="replace") as f:
            stat = f.read()
    except OSError:
        return None
    rest = stat[stat.rindex(")") + 2:].split()  # "pid (comm) state ppid ...": comm may hold spaces
    return rest[0], int(rest[1])


def _ps(*args):
    try:
        return subprocess.run(["ps", *args], capture_output=True, text=True)
    except FileNotFoundError as e:
        raise RuntimeError("cannot list processes: no /proc (Linux) and no ps") from e


def children_of(pid):
    if LINUX_PROC:
        kids = []
        for name in os.listdir("/proc"):
            st = _proc_stat(name) if name.isdigit() else None
            if st and st[1] == pid:
                kids.append(int(name))
        return kids
    r = _ps("-A", "-o", "pid=,ppid=")
    if r.returncode != 0:
        raise RuntimeError(f"ps failed: {r.stderr}")
    return [int(a) for a, b in (ln.split() for ln in r.stdout.splitlines() if ln.strip()) if int(b) == pid]


def alive(pid):
    """running (a zombie is not)"""
    if LINUX_PROC:
        st = _proc_stat(pid)
        return st is not None and st[0] not in ("Z", "X")
    stat = _ps("-o", "stat=", "-p", str(pid)).stdout.strip()
    return bool(stat) and not stat.startswith("Z")


TIMELINE = [
    {"id": "c1", "track": "t_v1", "media": "m_red", "start": 0, "out": 30},
    {"id": "c2", "track": "t_v1", "media": "m_lime", "start": 20, "out": 30,
     "transition_in": {"kind": "crossfade", "frames": 10}},
    {"id": "c3", "track": "t_v2", "media": "m_blue", "start": 60, "out": 20},
    {"id": "c4", "track": "t_v1", "media": "m_pal", "start": 70, "in": 7, "out": 37, "speed": 2.0},
]
SCENES = [{"id": "s1", "name": "Red", "start": 0, "end": 30}, {"id": "s2", "name": "Green", "start": 30, "end": 60},
          {"id": "s3", "name": "Blue", "start": 60, "end": 85}]
CHAPTERS = [{"id": "ch1", "name": "Act 1", "scenes": ["s1", "s2"]}, {"id": "ch2", "name": "Act 2", "scenes": ["s3"]}]
EXPECT = {0: PAL[0], 20: PAL[0], 25: (128, 128, 0), 30: PAL[1], 50: (0x33, 0x66, 0x99), 60: PAL[2], 80: PAL[5],
          82: PAL[0], 84: PAL[1]}


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class CliRender(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = S.scratch()
        src = S.sources()
        # the media table: plain paths, objects, and one path relative to MEDIA.json's folder
        shutil.copy(src["pal"], cls.tmp / "pal.mp4")
        cls.media = write_json(cls.tmp / "media.json", {
            "m_red": str(src["red"]), "m_lime": {"path": str(src["lime"]), "kind": "video", "has_audio": True},
            "m_blue": {"path": str(src["blue"])}, "m_pal": "pal.mp4"})
        cls.doc = write_json(cls.tmp / "doc.json",
                             S.mkdoc(TIMELINE, scenes=SCENES, chapters=CHAPTERS, bg="#336699"))
        cls.out = cls.tmp / "renders" / "cut.mp4"
        cls.rc, cls.lines, cls.err = cli("render", "--doc", cls.doc, "--media", cls.media, "--out", cls.out,
                                         "--preset", "final", "--cut-id", "cut-1", "--doc-version", "7")

    def test_render_done_line_files_and_frames(self):
        self.assertEqual(self.rc, 0, self.err)
        done = self.lines[-1]
        self.assertEqual(done["event"], "done")
        self.assertEqual(done["path"], str(self.out.resolve()))
        self.assertEqual(done["manifest"], str(self.out.resolve().with_suffix(".cut.json")))
        self.assertEqual((done["frames"], done["width"], done["height"], done["fps"]), (85, S.W, S.H, 30))
        self.assertIsInstance(done["seconds"], (int, float))
        self.assertEqual(S.count_frames(self.out), (85, "30/1"))
        self.assertEqual([c[0] for c in S.chapters_of(self.out)], ["Act 1", "Act 2"])
        man = json.loads(Path(done["manifest"]).read_text())
        self.assertEqual((man["schema"], man["cut"], man["doc_version"], man["duration_frames"]),
                         ("orb-cut-render/1", "cut-1", 7, 85))
        self.assertEqual([c["id"] for c in man["chapters"]], ["ch1", "ch2"])
        self.assertEqual(sorted(p.name for p in self.out.parent.iterdir()), ["cut.cut.json", "cut.mp4"])  # no leftovers
        fr = S.frames(self.out)
        bad = {n: (px(fr, n), w) for n, w in EXPECT.items() if not near(px(fr, n), w)}
        self.assertFalse(bad)
        self.assertGreater(S.audio_rms(self.out, 0.1, 0.6), 0.05)

    def test_progress_lines(self):
        prog = [ln for ln in self.lines if ln["event"] == "progress"]
        self.assertTrue(prog)
        for p in prog:
            self.assertEqual(set(p), PROGRESS_KEYS, p)
        self.assertEqual([(p["label"], p["step"], p["steps"]) for p in prog][0], ("Mixing audio", 1, 2))
        render = [p for p in prog if p["label"] == "Rendering"]
        self.assertTrue(all((p["step"], p["steps"], p["unit"], p["total"]) == (2, 2, "frames", 85) for p in render))
        dones = [p["done"] for p in render]
        self.assertEqual(dones, sorted(dones))
        self.assertEqual(dones[-1], 85)
        labels = [p["label"] for p in prog]
        self.assertEqual(labels, sorted(labels, key=["Mixing audio", "Rendering"].index))  # steps in order
        self.assertEqual({ln["event"] for ln in self.lines} - {"progress", "warning"}, {"done"})

    def test_chapter_and_range_and_manifest_path(self):
        out = self.tmp / "ch.mp4"
        man = self.tmp / "elsewhere" / "ch.json"
        rc, lines, err = cli("render", "--doc", self.doc, "--media", self.media, "--out", out, "--chapter", "Act 2",
                             "--manifest", man)
        self.assertEqual(rc, 0, err)
        self.assertEqual((lines[-1]["frames"], lines[-1]["range"], lines[-1]["manifest"]),
                         (25, [60, 85], str(man.resolve())))
        self.assertEqual(json.loads(man.read_text())["chapters"][0]["end"], 25)
        self.assertEqual(S.count_frames(out)[0], 25)
        out2 = self.tmp / "rng.mp4"
        rc, lines, err = cli("render", "--doc", self.doc, "--media", self.media, "--out", out2, "--start", "25",
                             "--end", "65")
        self.assertEqual(rc, 0, err)
        self.assertEqual((lines[-1]["frames"], lines[-1]["range"]), (40, [25, 65]))
        render = [ln for ln in lines if ln["event"] == "progress" and ln["label"] == "Rendering"]
        self.assertEqual(render[-1]["total"], 40)
        fr = S.frames(out2)
        self.assertTrue(near(px(fr, 0), (128, 128, 0)), px(fr, 0))
        rc, lines, _ = cli("render", "--doc", self.doc, "--media", self.media, "--out", self.tmp / "x.mp4",
                           "--start", "1", "--chapter", "1")
        self.assertEqual((rc, lines[-1]["event"]), (1, "error"))
        self.assertIn("not both", lines[-1]["message"])

    def test_partial_export_needs_only_the_media_inside_its_range(self):
        """cut-lite (FIXES item 1): a chapter / range export is given only the media of the clips inside its
        range (the server fetches no more); every other clip still shapes durations and transitions."""
        src = S.sources()
        act2 = write_json(self.tmp / "act2.json", {"m_blue": {"path": str(src["blue"]), "name": "blue.mp4"},
                                                   "m_pal": str(self.tmp / "pal.mp4")})
        for preset in ("preview", "final", "master"):
            out = self.tmp / f"act2-{preset}.mp4"
            rc, lines, err = cli("render", "--doc", self.doc, "--media", act2, "--out", out, "--chapter", "Act 2",
                                 "--preset", preset)
            self.assertEqual(rc, 0, (err, lines[-1]))
            self.assertEqual((lines[-1]["frames"], lines[-1]["range"]), (25, [60, 85]))
            self.assertEqual(set(lines[-1]["audio_levels"]), {"lufs", "peak_db", "mean_db", "true_peak_db"})  # the mix, measured
            fr = S.frames(out)
            for n in (0, 20, 22, 24):  # timeline 60, 80, 82, 84
                self.assertTrue(near(px(fr, n), EXPECT[60 + n]), (preset, n, px(fr, n)))
        out = self.tmp / "tail.mp4"
        rc, lines, err = cli("render", "--doc", self.doc, "--media", act2, "--out", out, "--start", "55", "--end", "85")
        self.assertEqual(rc, 0, (err, lines[-1]))
        self.assertEqual(lines[-1]["range"], [55, 85])
        fr = S.frames(out)
        self.assertTrue(near(px(fr, 0), (0x33, 0x66, 0x99)), px(fr, 0))  # 55: the background, nothing drawn
        self.assertTrue(near(px(fr, 5), PAL[2]), px(fr, 5))
        # a range that does need missing media: the clips and media are named, with the reason
        rc, lines, _ = cli("render", "--doc", self.doc, "--media", act2, "--out", self.tmp / "no.mp4", "--start", "25",
                           "--end", "65")
        self.assertEqual((rc, lines[-1]["event"]), (1, "error"))
        msg = lines[-1]["message"]
        for want in ("in frames 25-65", "m_red", "c1", "m_lime", "c2", "not in the media table"):
            self.assertIn(want, msg)
        self.assertNotIn("m_blue", msg)
        self.assertFalse((self.tmp / "no.mp4").exists())

    def test_render_errors(self):
        bad = S.mkdoc(TIMELINE)
        bad["clips"][0]["out"] = 0
        rc, lines, _ = cli("render", "--doc", write_json(self.tmp / "bad.json", bad), "--media", self.media,
                           "--out", self.tmp / "bad.mp4")
        self.assertEqual(rc, 1)
        self.assertEqual(lines[-1]["event"], "error")
        self.assertTrue(any("must be greater than in" in p for p in lines[-1]["problems"]))
        partial = write_json(self.tmp / "partial.json", {"m_red": str(S.sources()["red"]), "m_lime": "/nope/x.mp4"})
        rc, lines, _ = cli("render", "--doc", self.doc, "--media", partial, "--out", self.tmp / "m.mp4")
        self.assertEqual(rc, 1)
        msg = lines[-1]["message"]
        self.assertIn("m_blue", msg)
        self.assertIn("/nope/x.mp4", msg)
        self.assertFalse((self.tmp / "m.mp4").exists() or (self.tmp / "bad.mp4").exists())
        rc, lines, _ = cli("render", "--doc", write_json(self.tmp / "empty.json", S.mkdoc([])), "--out",
                           self.tmp / "e.mp4")
        self.assertEqual((rc, lines[-1]["event"]), (1, "error"))
        self.assertIn("empty", lines[-1]["message"])
        r = subprocess.run([sys.executable, "-m", "cutrender", "render", "--doc", str(self.doc)], capture_output=True,
                           text=True, env=env())
        self.assertEqual(r.returncode, 2)  # usage: --out is required

    def test_frame_matches_the_render(self):
        for n, want in EXPECT.items():
            out = self.tmp / f"f{n}.jpg"
            rc, lines, err = cli("frame", "--doc", self.doc, "--media", self.media, "--frame", n, "--out", out)
            self.assertEqual(rc, 0, err)
            done = lines[-1]
            self.assertEqual((done["event"], done["frame"], done["width"], done["height"], done["in_sequence"]),
                             ("done", n, S.W, S.H, True))
            self.assertEqual(out.read_bytes()[:2], b"\xff\xd8")
            got = px(S.frames(out), 0)
            self.assertTrue(near(got, want), (n, got, want))

    def test_frame_width_past_end_and_partial_media(self):
        out = self.tmp / "small.jpg"
        rc, lines, err = cli("frame", "--doc", self.doc, "--media", self.media, "--frame", 60, "--out", out,
                             "--width", 80)
        self.assertEqual(rc, 0, err)
        fr = S.frames(out)
        self.assertEqual((fr[1], fr[2], lines[-1]["width"], lines[-1]["height"]), (80, 44, 80, 44))
        self.assertTrue(near(px(fr, 0), PAL[2]))
        rc, lines, err = cli("frame", "--doc", self.doc, "--media", self.media, "--frame", 500, "--out", out)
        self.assertEqual(rc, 0, err)
        self.assertFalse(lines[-1]["in_sequence"])
        self.assertTrue(near(px(S.frames(out), 0), (0x33, 0x66, 0x99)))  # the background
        # at frame 65 only c3 (V2, m_blue) is on screen: the table needs nothing else
        only_blue = write_json(self.tmp / "blue.json", {"m_blue": str(S.sources()["blue"])})
        rc, lines, err = cli("frame", "--doc", self.doc, "--media", only_blue, "--frame", 65, "--out", out)
        self.assertEqual(rc, 0, err)
        self.assertTrue(near(px(S.frames(out), 0), PAL[2]))
        rc, lines, _ = cli("frame", "--doc", self.doc, "--media", only_blue, "--frame", 25, "--out", out)
        self.assertEqual(rc, 1)
        self.assertIn("m_red", lines[-1]["message"])


def title_doc(tmp):
    gen = {"kind": "title", "text": "HELLO", "subtitle": "world", "align": "lower_third",
           "style": {"color": "#ffffff", "bg": "#000000", "size": 40}}
    return write_json(tmp / "title.json", S.mkdoc([{"id": "t", "track": "t_o1", "media": None, "start": 0, "out": 6,
                                                    "generator": gen}], bg="#FF1010", w=320, h=180))


def dark_pixels(path):
    data, w, h = S.frames(path)
    f = data[0]
    return sum(1 for y in range(h // 2, h) for x in range(w) if max(f[(y * w + x) * 3:(y * w + x) * 3 + 3]) < 40)


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class CliTitles(unittest.TestCase):
    def setUp(self):
        self.tmp = S.scratch()

    @unittest.skipUnless(S.have_pillow(), "Pillow is not installed")
    def test_title_frame_with_pillow(self):
        out = self.tmp / "t.jpg"
        rc, lines, err = cli("frame", "--doc", title_doc(self.tmp), "--frame", 2, "--out", out)
        self.assertEqual(rc, 0, err)
        self.assertGreater(dark_pixels(out), 200)  # the lower third's box
        self.assertFalse([ln for ln in lines if ln["event"] == "warning"])

    def test_title_frame_without_pillow_importable(self):
        """A fake PIL package that fails to import: the drawtext path (or, on an ffmpeg without drawtext,
        a warning and no title)."""
        block = self.tmp / "noPIL"
        (block / "PIL").mkdir(parents=True)
        (block / "PIL" / "__init__.py").write_text("raise ImportError('Pillow blocked for this test')\n")
        out = self.tmp / "t.jpg"
        rc, lines, err = cli("frame", "--doc", title_doc(self.tmp), "--frame", 2, "--out", out, extra_path=block)
        self.assertEqual(rc, 0, err)
        warnings = [ln["message"] for ln in lines if ln["event"] == "warning"]
        if has_filter("drawtext"):
            self.assertFalse(warnings)
            self.assertGreater(dark_pixels(out), 200)
        else:
            self.assertTrue(any("titles need Pillow" in w for w in warnings), warnings)
            self.assertTrue(near(px(S.frames(out), 0), (255, 16, 16)))
        self.assertTrue(near(px(S.frames(out), 0, x=10, y=10), (255, 16, 16)))


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class CliTools(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = S.scratch()
        cls.src = S.sources()

    def test_probe(self):
        rc, (v,), _ = cli("probe", self.src["red"])
        self.assertEqual(rc, 0)
        self.assertEqual({k: v[k] for k in ("kind", "mime", "duration_frames", "fps", "width", "height", "has_audio")},
                         {"kind": "video", "mime": "video/mp4", "duration_frames": 60, "fps": 30.0, "width": S.W,
                          "height": S.H, "has_audio": True})
        self.assertAlmostEqual(v["duration_seconds"], 2.0, delta=0.05)
        rc, (i,), _ = cli("probe", self.src["still"])
        self.assertEqual((rc, i["kind"], i["mime"], i["duration_frames"], i["fps"], i["width"], i["height"],
                          i["has_audio"]), (0, "image", "image/png", 0, None, 80, 45, False))
        rc, (a,), _ = cli("probe", self.src["tone"])
        self.assertEqual((rc, a["kind"], a["mime"], a["has_audio"], a["duration_frames"]), (0, "audio", "audio/wav",
                                                                                           True, 30))
        bare = self.tmp / "upload-1234"  # an upload stored without an extension
        shutil.copy(self.src["red"], bare)
        rc, (b,), _ = cli("probe", bare)
        self.assertEqual((rc, b["kind"], b["mime"], b["duration_frames"]), (0, "video", "video/mp4", 60))
        png = self.tmp / "upload-5678"
        shutil.copy(self.src["still"], png)
        rc, (p,), _ = cli("probe", png)
        self.assertEqual((p["kind"], p["mime"]), ("image", "image/png"))
        rc, lines, _ = cli("probe", self.tmp / "missing.mp4")
        self.assertEqual((rc, lines[-1]["event"]), (1, "error"))
        junk = self.tmp / "junk.txt"
        junk.write_text("not media")
        rc, lines, _ = cli("probe", junk)
        self.assertEqual((rc, lines[-1]["event"]), (1, "error"))

    def test_levels(self):
        """cut-lite (FIXES item 5): integrated LUFS, sample peak and mean dB of a file's audio."""
        rc, (t,), err = cli("levels", self.src["tone"])
        self.assertEqual(rc, 0, err)
        lv = t["audio_levels"]
        self.assertTrue(t["has_audio"])
        self.assertAlmostEqual(lv["peak_db"], -18.1, delta=0.5)  # lavfi's sine: amplitude 1/8
        self.assertAlmostEqual(lv["mean_db"], -21.1, delta=0.5)
        self.assertAlmostEqual(lv["true_peak_db"], lv["peak_db"], delta=0.5)  # a sine: true peak ~ sample peak
        self.assertTrue(-30 < lv["lufs"] < -15, lv)
        rc, (s,), _ = cli("levels", self.src["still"])
        self.assertEqual((rc, s), (0, {"audio_levels": None, "has_audio": False}))
        silent = self.tmp / "silent.wav"
        S.ff("-f", "lavfi", "-i", "anullsrc=d=1", str(silent))
        rc, (q,), _ = cli("levels", silent)
        self.assertEqual((rc, q["audio_levels"]["lufs"]), (0, None))  # silence has no loudness
        rc, lines, _ = cli("levels", self.tmp / "missing.wav")
        self.assertEqual((rc, lines[-1]["event"]), (1, "error"))

    def test_labels(self):
        """cut-lite (FIXES item 4): the storyboard's label strips, all in one run."""
        outs = [self.tmp / "lbl" / f"label_{i:03d}.png" for i in range(2)]
        spec = write_json(self.tmp / "labels.json", {
            "width": 320, "height": 28, "size": 14, "bg": "#1B1E24", "color": "#E6E8EB",
            "labels": [{"text": "0:02;15 · “Intro” -> “Body” (crossfade)", "out": str(outs[0])},
                       {"text": "a label far too long for the strip " * 4, "out": str(outs[1])}]})
        rc, lines, err = cli("labels", "--spec", spec)
        self.assertEqual(rc, 0, err)
        done = lines[-1]
        self.assertEqual((done["event"], done["labels"], done["width"], done["height"]), ("done", 2, 320, 28))
        for p in outs:
            data, w, h = S.frames(p)
            self.assertEqual((w, h), (320, 28))
            self.assertTrue(near(px((data, w, h), 0, x=315, y=14), (0x1B, 0x1E, 0x24)))  # the band
            if done["text"]:  # light text on the left
                f = data[0]
                self.assertTrue(any(max(f[(y * w + x) * 3:(y * w + x) * 3 + 3]) > 150 for y in range(4, 24) for x in range(6, 60)))
        rc, lines, _ = cli("labels", "--spec", write_json(self.tmp / "bad.json", {"width": 0, "height": 28, "labels": []}))
        self.assertEqual((rc, lines[-1]["event"]), (1, "error"))

    def test_check(self):
        good = write_json(self.tmp / "good.json", S.mkdoc(TIMELINE))
        rc, lines, _ = cli("check", "--doc", good)
        self.assertEqual((rc, lines), (0, [[]]))
        bad = S.mkdoc(TIMELINE)
        bad["fps"] = 0
        bad["clips"][1]["transition_in"] = None
        rc, lines, _ = cli("check", "--doc", write_json(self.tmp / "bad.json", bad))
        self.assertEqual(rc, 1)
        self.assertEqual(len(lines), 1)
        problems = lines[0]
        self.assertIsInstance(problems, list)
        self.assertTrue(any(p.startswith("doc.fps") for p in problems), problems)
        self.assertTrue(any("overlaps 'c1' by 10 frames" in p for p in problems), problems)
        rc, lines, _ = cli("check", "--doc", "-", stdin=json.dumps(S.mkdoc([])))
        self.assertEqual((rc, lines), (0, [[]]))
        (self.tmp / "nojson.json").write_text("{nope")
        rc, lines, _ = cli("check", "--doc", self.tmp / "nojson.json")
        self.assertEqual((rc, lines[-1]["event"]), (1, "error"))

    def test_poster(self):
        out = self.tmp / "poster.jpg"
        rc, lines, err = cli("poster", self.src["pal"], "--out", out)
        self.assertEqual(rc, 0, err)
        data = out.read_bytes()
        self.assertEqual(data[:2], b"\xff\xd8")
        self.assertEqual((lines[-1]["event"], lines[-1]["bytes"], lines[-1]["kind"]), ("done", len(data), "video"))
        self.assertLessEqual(len(data), 98304)
        rc, lines, err = cli("poster", self.src["still"], "--out", self.tmp / "still.jpg", "--max-bytes", 4000)
        self.assertEqual((rc, lines[-1]["kind"]), (0, "image"), err)
        self.assertLessEqual(lines[-1]["bytes"], 4000)
        # an audio poster is a waveform in teal on near-black: no orange (cut-lite)
        wave = self.tmp / "wave.jpg"
        rc, lines, err = cli("poster", self.src["tone"], "--out", wave)
        if rc == 0 and lines[-1].get("event") == "done":
            (data, w, h), lit = S.frames(wave), []
            for i in range(0, len(data[0]), 3):
                r, g, b = data[0][i:i + 3]
                if max(r, g, b) > 120:
                    lit.append((r, g, b))
            self.assertTrue(lit, "the waveform is drawn")
            r, g, b = (sum(c[k] for c in lit) / len(lit) for k in range(3))
            self.assertGreater(g, r + 40, (r, g, b))  # teal: green/blue above red
            self.assertGreater(b, r + 30, (r, g, b))
        rc, lines, _ = cli("poster", self.src["pal"], "--out", self.tmp / "tiny.jpg", "--max-bytes", 50)
        self.assertEqual((rc, lines[-1]["event"]), (1, "error"))
        self.assertFalse((self.tmp / "tiny.jpg").exists())

    def test_proxy(self):
        src = self.tmp / "hd.mov"
        S.ff("-f", "lavfi", "-i", "testsrc2=s=1280x720:r=25:d=2", "-f", "lavfi", "-i",
             "sine=frequency=500:sample_rate=44100:d=2", "-c:v", "libx264", "-preset", "ultrafast", "-g", "250",
             "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "1", "-shortest", str(src))
        out = self.tmp / "proxies" / "hd.mp4"
        rc, lines, err = cli("proxy", src, "--out", out)
        self.assertEqual(rc, 0, err)
        prog = [ln for ln in lines if ln["event"] == "progress"]
        self.assertTrue(prog)
        for p in prog:
            self.assertEqual(set(p), PROGRESS_KEYS)
            self.assertEqual((p["label"], p["unit"], p["step"], p["steps"]), ("Making the edit proxy", "frames", 1, 1))
        done = lines[-1]
        self.assertEqual((done["event"], done["frames"], done["width"], done["height"], done["fps"],
                          done["fps_fraction"], done["has_audio"]), ("done", 50, 960, 540, 25.0, "25/1", True))
        self.assertEqual(S.count_frames(out), (50, "25/1"))
        info = S.streams(out)
        v = next(s for s in info["streams"] if s["codec_type"] == "video")
        a = next(s for s in info["streams"] if s["codec_type"] == "audio")
        self.assertEqual((v["codec_name"], v["pix_fmt"], v["profile"]), ("h264", "yuv420p", "High"))
        self.assertEqual((a["codec_name"], a["sample_rate"], a["channels"]), ("aac", "48000", 2))
        keys = [round(t * 25) for t, _s, k in S.video_packets(out) if k]
        self.assertEqual(keys, list(range(0, 50, 5)))  # a keyframe every 5 frames, and only there
        atoms = S.top_atoms(out)
        self.assertLess(atoms.index("moov"), atoms.index("mdat"))
        self.assertEqual(sorted(p.name for p in out.parent.iterdir()), ["hd.mp4"])
        # small, silent, 30 fps: not upscaled, no audio track
        silent = self.tmp / "silent.mp4"
        S.ff("-i", str(self.src["pal"]), "-an", "-c:v", "copy", str(silent))
        rc, lines, err = cli("proxy", silent, "--out", self.tmp / "silent-proxy.mp4")
        self.assertEqual(rc, 0, err)
        self.assertEqual((lines[-1]["width"], lines[-1]["height"], lines[-1]["frames"], lines[-1]["has_audio"]),
                         (S.W, S.H, 60, False))
        self.assertEqual([s["codec_type"] for s in S.streams(self.tmp / "silent-proxy.mp4")["streams"]], ["video"])
        fr = S.frames(self.tmp / "silent-proxy.mp4")
        for n in (0, 7, 33, 59):  # frame n of the proxy is source frame n
            self.assertTrue(near(px(fr, n), PAL[(n // 5) % 6], tol=24), (n, px(fr, n)))
        rc, lines, _ = cli("proxy", self.src["still"], "--out", self.tmp / "img.mp4")
        self.assertEqual((rc, lines[-1]["event"]), (1, "error"))
        self.assertIn("only videos", lines[-1]["message"])


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class CliCancel(unittest.TestCase):
    def setUp(self):
        self.tmp = S.scratch()

    def _start(self, *args):
        return subprocess.Popen([sys.executable, "-m", "cutrender", *map(str, args)], stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True, env=env(), cwd=str(S.RENDERER.parent))

    def _cancel_after_progress(self, proc, label, sig):
        lines = []
        for ln in proc.stdout:
            obj = json.loads(ln)
            lines.append(obj)
            if obj["event"] == "progress" and obj["label"] == label and obj["done"] > 0:
                break
        else:
            self.fail(f"no {label} progress before the end: {lines} {proc.stderr.read()}")
        kids = children_of(proc.pid)
        t0 = time.monotonic()
        proc.send_signal(sig)
        rest, err = proc.communicate(timeout=30)
        took = time.monotonic() - t0
        lines += [json.loads(ln) for ln in rest.splitlines() if ln.strip()]
        return lines, kids, took, err

    def test_sigterm_cancels_a_render_and_removes_partial_output(self):
        clips = [{"id": f"c{i}", "track": "t_v1", "media": ["m_red", "m_lime", "m_blue"][i % 3], "start": i * 60,
                  "out": 60} for i in range(20)]  # 1200 frames of 1080p at the final preset: many seconds
        doc = write_json(self.tmp / "long.json", S.mkdoc(clips, w=1920, h=1080))
        media = write_json(self.tmp / "media.json", {f"m_{k}": str(v) for k, v in S.sources().items()})
        out = self.tmp / "out" / "long.mp4"
        proc = self._start("render", "--doc", doc, "--media", media, "--out", out, "--preset", "final")
        lines, kids, took, err = self._cancel_after_progress(proc, "Rendering", signal.SIGTERM)
        self.assertEqual(proc.returncode, 130, err)
        self.assertEqual(lines[-1], {"event": "error", "message": "cancelled", "cancelled": True})
        self.assertLess(took, 10)
        self.assertTrue(kids, "the render had no ffmpeg children when it was cancelled")
        time.sleep(0.2)
        self.assertFalse([k for k in kids if alive(k)], "ffmpeg children outlived the cancel")
        self.assertFalse(out.exists())
        self.assertEqual(list(out.parent.iterdir()), [])  # no staging dir, no .part, no manifest

    def test_sigint_cancels_a_proxy(self):
        clip, src = self.tmp / "clip.mp4", self.tmp / "long.mp4"
        S.ff("-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=2", "-c:v", "libx264", "-preset", "ultrafast",
             "-crf", "35", "-pix_fmt", "yuv420p", str(clip))
        S.ff("-stream_loop", "150", "-i", str(clip), "-c", "copy", str(src))  # 302 s, made by copying
        out = self.tmp / "px" / "long-proxy.mp4"
        proc = self._start("proxy", src, "--out", out)
        lines, _kids, took, err = self._cancel_after_progress(proc, "Making the edit proxy", signal.SIGINT)
        self.assertEqual(proc.returncode, 130, err)
        self.assertTrue(lines[-1]["cancelled"])
        self.assertLess(took, 10)
        self.assertEqual(list(out.parent.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
