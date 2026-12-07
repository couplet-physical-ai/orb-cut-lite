"""cutrender/render.py: frame-exact renders of synthetic clips (lavfi), checked pixel by pixel.

Ported from orb tests/test_cut_render.py: frame count, colours at exact frames (layering, trims,
speed, crossfade midpoint, dip to black, fades, opacity, fit), titles, chapters, the manifest, the
audio, GOP/VBV flags. Left out: the 3 s high-motion noise bitrate test (slow; the VBV flags are still
checked on the encoder command) and the cloud-validator parity check (not vendored).
"""
from __future__ import annotations

import json
import math
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tests import support as S  # noqa: E402

from cutrender import doc as D  # noqa: E402
from cutrender import render as R  # noqa: E402
from cutrender import titles  # noqa: E402
from cutrender.errors import OrbError  # noqa: E402
from cutrender.probe import has_filter  # noqa: E402

PAL = S.PAL
near, px = S.near, S.px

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


def main_doc():
    return S.mkdoc(TIMELINE, scenes=SCENES, chapters=CHAPTERS, bg="#336699")


def render(doc, tmp, **kw):
    kw.setdefault("preset", "final")
    return R.render(doc, S.media(), tmp, name=kw.pop("name", "t"), **kw)


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class MainTimeline(unittest.TestCase):
    """One render of a 4-clip, 2-track timeline with scenes and chapters, checked many ways."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = S.scratch()
        cls.doc = main_doc()
        cls.events = []
        cls.r = R.render(cls.doc, S.media(), cls.tmp, name="main", preset="final", cut_id="cut-1", doc_version=7,
                         on_progress=lambda *a: cls.events.append(a))
        cls.fr = S.frames(cls.r["path"])

    def test_exact_frame_count_and_format(self):
        r = self.r
        self.assertEqual(D.duration(self.doc), 85)
        self.assertEqual((r["frames"], r["range"]), (85, [0, 85]))
        self.assertEqual(S.count_frames(r["path"]), (85, "30/1"))
        info = S.streams(r["path"])
        v = next(s for s in info["streams"] if s["codec_type"] == "video")
        a = next(s for s in info["streams"] if s["codec_type"] == "audio")
        self.assertEqual((v["codec_name"], v["pix_fmt"], v.get("color_space"), v.get("profile")),
                         ("h264", "yuv420p", "bt709", "High"))
        self.assertEqual((a["codec_name"], a["sample_rate"], a["channels"]), ("aac", "48000", 2))
        self.assertLess(abs(float(info["format"]["duration"]) - 85 / 30), 0.03)

    def test_pixels_layering_trims_speed_crossfade(self):
        self.assertEqual(len(self.fr[0]), 85)
        expect = {0: PAL[0], 19: PAL[0], 20: PAL[0], 25: (128, 128, 0), 29: (26, 230, 0), 30: PAL[1], 49: PAL[1],
                  50: (0x33, 0x66, 0x99), 59: (0x33, 0x66, 0x99), 60: PAL[2], 79: PAL[2],
                  # c4: source frame 7 + 2 * (t - 70); V2's blue covers it until 80
                  80: PAL[5], 81: PAL[5], 82: PAL[0], 83: PAL[0], 84: PAL[1]}
        bad = {n: (px(self.fr, n), want) for n, want in expect.items() if not near(px(self.fr, n), want)}
        self.assertFalse(bad)

    def test_chapters_manifest_and_progress(self):
        r = self.r
        ch = S.chapters_of(r["path"])
        self.assertEqual([c[0] for c in ch], ["Act 1", "Act 2"])
        self.assertAlmostEqual(ch[0][1], 0)
        self.assertAlmostEqual(ch[0][2], 2.0, delta=0.01)
        self.assertAlmostEqual(ch[1][1], 2.0, delta=0.01)
        self.assertAlmostEqual(ch[1][2], 85 / 30, delta=0.01)
        man = json.loads(Path(r["manifest_path"]).read_text())
        self.assertEqual(man, r["manifest"])
        self.assertEqual((man["schema"], man["cut"], man["doc_version"]), ("orb-cut-render/1", "cut-1", 7))
        self.assertEqual((man["duration_frames"], man["fps"], man["width"], man["height"]), (85, 30, S.W, S.H))
        self.assertEqual([(c["id"], c["start"], c["end"], c["scenes"]) for c in man["chapters"]],
                         [("ch1", 0, 60, ["s1", "s2"]), ("ch2", 60, 85, ["s3"])])
        self.assertEqual([(s["id"], s["start"], s["end"]) for s in man["scenes"]],
                         [("s1", 0, 30), ("s2", 30, 60), ("s3", 60, 85)])
        self.assertLessEqual({"prepare", "audio", "video", "finish"}, {e[0] for e in self.events})
        vids = [e[1] for e in self.events if e[0] == "video"]
        self.assertEqual(vids, sorted(vids))
        self.assertEqual(vids[-1], 1.0)

    def test_audio_follows_the_clips(self):
        p = self.r["path"]
        self.assertGreater(S.audio_rms(p, 0.1, 0.6), 0.05)  # red's tone
        self.assertLess(S.audio_rms(p, 1.72, 1.95), 0.003)  # the gap 50-60: silence
        self.assertGreater(S.audio_rms(p, 2.05, 2.6), 0.05)  # blue's tone
        raw = S.subprocess.run([S.FF, "-v", "error", "-i", p, "-f", "s16le", "-ac", "1", "-ar", "48000", "-"],
                               capture_output=True, check=True).stdout
        self.assertLessEqual(abs(len(raw) // 2 - 85 * 1600), 1024)  # the sequence's length, give or take an AAC frame

    def test_keyframes_every_half_second_and_moov_first(self):
        keys, gaps = S.key_gaps(S.video_packets(self.r["path"]), 85 / 30)
        self.assertAlmostEqual(keys[0], 0, delta=1e-3)
        self.assertLessEqual(max(gaps), 0.5 + 1 / 30 + 1e-3, gaps)
        for f in (30, 60):  # chapter/scene starts stay keyframes
            self.assertTrue(any(abs(k - f / 30) < 1e-3 for k in keys), (f, keys))
        atoms = S.top_atoms(self.r["path"])
        self.assertLess(atoms.index("moov"), atoms.index("mdat"), atoms)


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class Renders(unittest.TestCase):
    def setUp(self):
        self.tmp = S.scratch()

    def test_trims_and_speeds_hit_exact_source_frames(self):
        doc = S.mkdoc([
            {"id": "a", "track": "t_v1", "media": "m_pal", "start": 0, "in": 7, "out": 37},
            {"id": "b", "track": "t_v1", "media": "m_pal", "start": 30, "in": 0, "out": 10, "speed": 0.5},
            {"id": "c", "track": "t_v1", "media": "m_pal", "start": 50, "in": 0, "out": 30, "speed": 1.5},
            {"id": "d", "track": "t_v1", "media": "m_pal", "start": 70, "in": 3, "out": 15, "speed": 4.0},
        ])
        r = render(doc, self.tmp)
        self.assertEqual(r["frames"], 73)  # d: round(12 / 4) = 3 frames
        fr = S.frames(r["path"])
        self.assertEqual(len(fr[0]), 73)

        def idx(srcframe):
            return PAL[(srcframe // 5) % 6]

        checks = {t: idx(7 + t) for t in range(30)}
        for i in range(20):
            checks[30 + i] = idx(math.floor(i * 0.5))
            checks[50 + i] = idx(math.floor(i * 1.5))
        for i in range(3):
            checks[70 + i] = idx(3 + 4 * i)
        bad = {n: (px(fr, n), want) for n, want in checks.items() if not near(px(fr, n), want)}
        self.assertFalse(bad)

    def test_fps_conversion_24_source_into_30(self):
        p = self.tmp / "pal24.mp4"
        S.ff("-i", str(S.sources()["pal"]), "-vf", "setpts=N/24/TB", "-r", "24", "-c:v", "libx264", "-qp", "0", "-an",
             str(p))
        doc = S.mkdoc([{"id": "a", "track": "t_v1", "media": "m_x", "start": 0, "in": 0, "out": 30}])
        r = R.render(doc, {"m_x": {"path": str(p)}}, self.tmp, name="x", preset="final")
        fr = S.frames(r["path"])
        for t in range(30):
            want = PAL[(math.floor(t / 30 * 24 + 1e-9) // 5) % 6]  # the latest 24 fps frame at or before t
            self.assertTrue(near(px(fr, t), want), (t, px(fr, t), want))

    def test_dip_to_black_fades_and_opacity(self):
        doc = S.mkdoc([
            {"id": "a", "track": "t_v1", "media": "m_red", "start": 0, "out": 30},
            {"id": "b", "track": "t_v1", "media": "m_lime", "start": 20, "out": 30,
             "transition_in": {"kind": "dip_black", "frames": 10}},
            {"id": "c", "track": "t_v1", "media": "m_blue", "start": 60, "out": 20, "fade_in": 10, "fade_out": 4},
            {"id": "d", "track": "t_v1", "media": "m_red", "start": 80, "out": 10},
            {"id": "e", "track": "t_v2", "media": "m_lime", "start": 80, "out": 10, "opacity": 0.5},
        ])
        r = render(doc, self.tmp)
        fr = S.frames(r["path"])
        expect = {19: PAL[0], 20: PAL[0], 22: (153, 0, 0), 24: (51, 0, 0), 25: (0, 0, 0), 27: (0, 102, 0),
                  30: PAL[1], 49: PAL[1], 55: (0, 0, 0),
                  60: (0, 0, 0), 65: (0, 0, 128), 70: PAL[2], 76: PAL[2], 77: (0, 0, 191), 79: (0, 0, 64),
                  85: (128, 128, 0)}
        bad = {n: (px(fr, n), want) for n, want in expect.items() if not near(px(fr, n), want)}
        self.assertFalse(bad)

    def test_fit_modes_images_and_solids(self):
        doc = S.mkdoc([
            {"id": "a", "track": "t_v1", "media": "m_white43", "start": 0, "out": 10, "fit": "contain"},
            {"id": "b", "track": "t_v1", "media": "m_white43", "start": 10, "out": 10, "fit": "cover"},
            {"id": "c", "track": "t_v1", "media": "m_white43", "start": 20, "out": 10, "fit": "fill"},
            {"id": "d", "track": "t_v1", "media": "m_still", "start": 30, "out": 10},
            {"id": "e", "track": "t_o1", "media": None, "start": 40, "out": 10,
             "generator": {"kind": "solid", "color": "#FF7212"}},
            {"id": "f", "track": "t_v1", "media": "m_tone", "start": 40, "out": 10},  # audio only: no picture
        ], bg="#000000")
        r = render(doc, self.tmp)
        fr = S.frames(r["path"])
        self.assertTrue(near(px(fr, 5, x=4), (0, 0, 0)) and near(px(fr, 5), (255, 255, 255)))  # pillarboxed 4:3
        self.assertTrue(near(px(fr, 15, x=4), (255, 255, 255)) and near(px(fr, 25, x=4), (255, 255, 255)))
        self.assertTrue(near(px(fr, 35, x=4), (255, 255, 0)) and near(px(fr, 39), (255, 255, 0)))  # held still
        self.assertTrue(near(px(fr, 45), (255, 114, 18)))
        self.assertGreater(S.audio_rms(r["path"], 40 / 30 + 0.05, 50 / 30 - 0.05), 0.05)  # the wav is heard

    def test_hidden_and_muted_tracks(self):
        doc = S.mkdoc([
            {"id": "a", "track": "t_v1", "media": "m_red", "start": 0, "out": 30},
            {"id": "b", "track": "t_v2", "media": "m_blue", "start": 0, "out": 40},
        ])
        doc["tracks"][1]["hidden"] = True
        doc["tracks"][0]["muted"] = True
        r = render(doc, self.tmp)
        self.assertEqual(r["frames"], 30)  # the hidden track doesn't count toward the duration
        fr = S.frames(r["path"])
        self.assertTrue(near(px(fr, 10), PAL[0]))
        self.assertLess(S.audio_rms(r["path"], 0.1, 0.9), 0.003)  # muted: silence
        self.assertEqual(S.streams(r["path"])["streams"][1]["codec_type"], "audio")  # still an audio track

    def test_chapter_render_and_scene_chapters(self):
        scenes = [{"id": "s1", "name": "Red", "start": 0, "end": 30},
                  {"id": "s2", "name": "Blue", "start": 40, "end": 60}]
        doc = S.mkdoc([{"id": "a", "track": "t_v1", "media": "m_red", "start": 0, "out": 30},
                       {"id": "b", "track": "t_v1", "media": "m_blue", "start": 30, "out": 30}], scenes=scenes,
                      chapters=[{"id": "ch9", "name": "Finale", "scenes": ["s2"]}])
        r = render(doc, self.tmp, chapter="Finale", name="cut")
        self.assertTrue(r["path"].endswith("cut-Finale.mp4"))
        self.assertEqual(r["range"], [40, 60])
        self.assertEqual(S.count_frames(r["path"])[0], 20)
        self.assertEqual(r["manifest"]["chapters"],
                         [{"id": "ch9", "name": "Finale", "start": 0, "end": 20, "scenes": ["s2"], "color": None}])
        self.assertEqual([(s["id"], s["start"], s["end"]) for s in r["manifest"]["scenes"]], [("s2", 0, 20)])
        fr = S.frames(r["path"])
        self.assertTrue(near(px(fr, 0), PAL[2]) and near(px(fr, 19), PAL[2]))
        ch = S.chapters_of(r["path"])
        self.assertEqual([c[0] for c in ch], ["Finale"])
        self.assertAlmostEqual(ch[0][2], 20 / 30, delta=0.01)
        doc["chapters"] = []  # no chapters: the scenes become the MP4's chapters
        r2 = render(doc, self.tmp, name="scenes")
        self.assertEqual([c[0] for c in S.chapters_of(r2["path"])], ["Red", "Blue"])
        with self.assertRaisesRegex(OrbError, "no chapter"):
            render(doc, self.tmp, chapter="nope")

    def test_frame_range(self):
        """cut-lite's frame_range: frames [start, end) of the sequence, manifest counted from start."""
        r = render(main_doc(), self.tmp, name="rng", frame_range=(25, 65))
        self.assertEqual((r["frames"], r["range"]), (40, [25, 65]))
        self.assertEqual(S.count_frames(r["path"])[0], 40)
        fr = S.frames(r["path"])
        self.assertTrue(near(px(fr, 0), (128, 128, 0)), px(fr, 0))  # timeline 25: the crossfade midpoint
        self.assertTrue(near(px(fr, 35), PAL[2]), px(fr, 35))  # timeline 60: blue
        man = r["manifest"]
        self.assertEqual([(s["id"], s["start"], s["end"]) for s in man["scenes"]],
                         [("s1", 0, 5), ("s2", 5, 35), ("s3", 35, 40)])
        r2 = render(main_doc(), self.tmp, name="tail", frame_range=(80, None))
        self.assertEqual(r2["range"], [80, 85])
        r3 = render(main_doc(), self.tmp, name="clamped", frame_range=(80, 500))
        self.assertEqual(r3["range"], [80, 85])
        with self.assertRaisesRegex(OrbError, "hold nothing"):
            render(main_doc(), self.tmp, name="none", frame_range=(90, 100))
        with self.assertRaisesRegex(OrbError, "not both"):
            render(main_doc(), self.tmp, name="both", frame_range=(0, 10), chapter="Act 1")

    def test_preview_is_at_most_960_wide(self):
        doc = S.mkdoc([{"id": "a", "track": "t_v1", "media": "m_red", "start": 0, "out": 6}], w=1280, h=720)
        r = R.render(doc, S.media(), self.tmp, name="p", preset="preview")
        self.assertEqual((r["width"], r["height"]), (960, 540))
        self.assertEqual(S.count_frames(r["path"])[0], 6)
        fr = S.frames(r["path"])
        self.assertEqual((fr[1], fr[2]), (960, 540))
        self.assertTrue(near(px(fr, 3), PAL[0]))
        self.assertEqual(R.output_size({"width": 1921, "height": 1081}, "final"), (1920, 1080))
        self.assertEqual(R.output_size({"width": 640, "height": 360}, "preview"), (640, 360))

    def test_fifty_plus_clips(self):
        names = ["m_red", "m_lime", "m_blue"]
        clips = [{"id": f"c{i}", "track": "t_v1" if i % 2 == 0 else "t_v2", "media": names[i % 3], "start": i * 3,
                  "in": i % 7, "out": i % 7 + 4} for i in range(54)]  # each overlaps the next on the other track
        r = render(S.mkdoc(clips), self.tmp, name="many", preset="preview")
        self.assertEqual((r["layers"], r["sounds"]), (54, 54))
        self.assertEqual(S.count_frames(r["path"])[0], 53 * 3 + 4)
        fr = S.frames(r["path"])
        for i in (0, 17, 53):
            self.assertTrue(near(px(fr, i * 3 + 1), PAL[i % 3]), i)  # the later clip is on top (or alone)
        self.assertGreater(S.audio_rms(r["path"], 0.5, 4.5), 0.05)

    def test_cancel_and_missing_media(self):
        doc = S.mkdoc([{"id": "a", "track": "t_v1", "media": "m_red", "start": 0, "out": 60},
                       {"id": "b", "track": "t_v1", "media": "m_blue", "start": 60, "out": 60}])
        stop = threading.Event()

        def prog(stage, _frac, _msg):
            if stage == "video":
                stop.set()

        with self.assertRaisesRegex(OrbError, "cancelled"):
            R.render(doc, S.media(), self.tmp, name="c", preset="final", on_progress=prog, cancel=stop)
        self.assertFalse(list(self.tmp.glob("*.mp4")) or list(self.tmp.glob(".*.part")))
        with self.assertRaisesRegex(OrbError, "not on this computer"):
            R.render(doc, {"m_red": {"path": str(S.sources()["red"])}}, self.tmp, name="m")
        with self.assertRaisesRegex(OrbError, "empty"):
            R.render(S.mkdoc([]), {}, self.tmp, name="e")

    def test_the_encoder_command_has_the_vbv_and_gop_flags(self):
        """cut-lite: the picture is encoded in chunks (one encoder each, the same flags), then joined with the audio
        by stream copy: the audio and container flags are on that last command."""
        seen, muxes, audio = [], [], []
        real = R.subprocess.Popen

        def spy(cmd, *a, **kw):
            if "pipe:0" in cmd:
                seen.append(list(cmd))
            if "concat" in cmd:
                muxes.append(list(cmd))
            if "aac" in cmd:
                audio.append(list(cmd))
            return real(cmd, *a, **kw)

        doc = S.mkdoc([{"id": "a", "track": "t_v1", "media": "m_red", "start": 0, "out": 20}])
        doc["fps"] = 60
        with mock.patch.object(R.subprocess, "Popen", spy):
            for preset in ("final", "preview", "master"):
                seen.clear()
                muxes.clear()
                audio.clear()
                R.render(doc, S.media(), self.tmp, name=f"flags-{preset}", preset=preset)
                (cmd,) = seen  # 20 frames: one chunk
                opt = {cmd[i]: cmd[i + 1] for i in range(len(cmd) - 1) if cmd[i].startswith("-")}
                self.assertEqual(opt["-g"], "30")  # 0.5 s at 60 fps
                self.assertEqual(opt["-keyint_min"], "30")
                self.assertEqual((opt["-maxrate"], opt["-bufsize"], opt["-rc_init_occupancy"]),
                                 ("10000k", "20000k", "10000k") if preset == "master" else ("4000k", "8000k", "4000k"))
                self.assertEqual((opt["-colorspace"], opt["-color_primaries"], opt["-color_trc"]), ("bt709",) * 3)
                self.assertEqual((opt["-progress"], opt["-stats_period"]), ("pipe:1", R.FLOW_REPORT_S))  # flow control
                self.assertEqual((opt["-crf"], opt["-profile:v"]), (str(R.PRESETS[preset]["crf"]), "high"))
                self.assertEqual((opt["-preset"], opt["-c:v"], opt["-x264-params"]),
                                 (R.PRESETS[preset]["x264"], "libx264", "stitchable=1:vbv-end=0.5"))
                self.assertIn("-an", cmd)  # the picture only
                # no chapters/scenes: only the IDR in front of the chunk's end padding, whose packets are dropped
                self.assertEqual((opt["-force_key_frames"], opt["-bsf:v"]), ("expr:eq(n,20)", "noise=drop=gte(n\\,20)"))
                (mux,) = muxes
                mo = {mux[i]: mux[i + 1] for i in range(len(mux) - 1) if mux[i].startswith("-")}
                self.assertEqual((mo["-c:v"], mo["-c:a"], mo["-movflags"]), ("copy", "copy", "+faststart"))
                (aac,) = [c for c in audio if "-c:a" in c]  # the mix's AAC, encoded beside the picture
                self.assertEqual(aac[aac.index("-b:a") + 1], R.PRESETS[preset]["audio_bitrate"])
                self.assertEqual(S.count_frames(self.tmp / f"flags-{preset}.mp4"), (20, "60/1"))


class Math(unittest.TestCase):
    def test_vbv_and_gop_math(self):
        self.assertEqual(R._vbv(1920, 1080, 30), (6000, 12000))
        self.assertEqual(R._vbv(1920, 1080, 60), (12000, 24000))
        self.assertEqual(R._vbv(160, 90, 30), (4000, 8000))  # floor 4 Mbps
        self.assertEqual(R._vbv(3840, 2160, 60), (20000, 40000))  # ceiling 20 Mbps
        self.assertEqual(R._vbv(1920, 1080, 30000 / 1001)[0], 5994)
        self.assertEqual((R.gop_frames(60, "final"), R.gop_frames(30, "final"), R.gop_frames(30, "preview")),
                         (30, 15, 15))
        self.assertEqual(R.gop_frames(1, "final"), 1)  # never 0
        self.assertEqual(R.PRESETS["final"]["crf"], 20)
        self.assertEqual((R.PRESETS["final"]["x264"], R.PRESETS["preview"]["x264"]), ("medium", "veryfast"))
        self.assertEqual(R.PRESETS["final"]["gop_s"], 0.5)
        self.assertEqual(R.PRESETS["preview"]["gop_s"], 0.5)

    def test_master_preset(self):
        """cut-lite: an upload master for X / YouTube: full size, x264 slow CRF 15, AAC 320k, the same GOP rules and a
        VBV cap of 20 Mbps at 1080p30 scaled by the square root of the pixel rate (10-100 Mbps)."""
        m = R.PRESETS["master"]
        self.assertEqual((m["max_width"], m["x264"], m["crf"], m["audio_bitrate"], m["gop_s"], m["lookahead"]),
                         (None, "slow", 15, "320k", 0.5, 50))
        self.assertEqual(R.output_size({"width": 3840, "height": 2160}, "master"), (3840, 2160))
        self.assertEqual(R._vbv(1920, 1080, 30, "master"), (20000, 40000))
        self.assertEqual(R._vbv(1920, 1080, 60, "master"), (28284, 56568))
        self.assertEqual(R._vbv(3840, 2160, 30, "master"), (40000, 80000))
        self.assertEqual(R._vbv(3840, 2160, 60, "master"), (56569, 113138))  # ~57 Mbps; final keeps its 20
        self.assertEqual(R._vbv(3840, 2160, 60, "final"), (20000, 40000))
        self.assertEqual(R._vbv(160, 90, 30, "master"), (10000, 20000))  # floor 10 Mbps
        self.assertEqual(R._vbv(7680, 4320, 120, "master"), (100000, 200000))  # ceiling 100 Mbps
        self.assertEqual(R.gop_frames(60, "master"), 30)
        args = R.video_encode_args(m, "master", 60, 3840, 2160)
        opt = {args[i]: args[i + 1] for i in range(len(args) - 1) if args[i].startswith("-")}
        self.assertEqual((opt["-preset"], opt["-crf"], opt["-maxrate"], opt["-bufsize"], opt["-g"], opt["-profile:v"]),
                         ("slow", "15", "56569k", "113138k", "30", "high"))


def title_doc(align="center", text="HELLO", subtitle=None, bg="rgba(0,0,0,0)"):
    # style.size is px at 1080 lines (cut-lite): 240 draws 40 px letters in this 180-line doc
    gen = {"kind": "title", "text": text, "align": align, "style": {"color": "#ffffff", "bg": bg, "size": 240}}
    if subtitle:
        gen["subtitle"] = subtitle
    return S.mkdoc([{"id": "t", "track": "t_o1", "media": None, "start": 0, "out": 6, "generator": gen}],
                   bg="#FF1010", w=320, h=180)


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class Titles(unittest.TestCase):
    def setUp(self):
        self.tmp = S.scratch()

    @unittest.skipUnless(S.have_pillow(), "Pillow is not installed")
    def test_titles_with_pillow(self):
        r = R.render(title_doc(), {}, self.tmp, name="title", preset="final")
        data, w, h = fr = S.frames(r["path"])
        row = [data[3][(h // 2 * w + x) * 3:(h // 2 * w + x) * 3 + 3] for x in range(w)]
        self.assertGreater(sum(1 for p in row if min(p) > 200), 5)  # letters across the middle
        self.assertTrue(near(px(fr, 3, x=10, y=10), (255, 16, 16)))  # the rest is the background

    @unittest.skipUnless(S.have_pillow(), "Pillow is not installed")
    def test_lower_third_has_no_accent_stripe(self):
        """cut-lite removed upstream's red-to-orange bar on the left edge of lower thirds."""
        doc = title_doc("lower_third", subtitle="world", bg="#000000")
        doc["background"] = "#808080"
        r = R.render(doc, {}, self.tmp, name="lt", preset="final")
        data, w, h = S.frames(r["path"])
        f = data[3]
        warm = sum(1 for y in range(h) for x in range(w)
                   if f[(y * w + x) * 3] > 180 and f[(y * w + x) * 3 + 2] < 90)
        self.assertEqual(warm, 0)
        dark = sum(1 for y in range(h // 2, h) for x in range(w) if max(f[(y * w + x) * 3:(y * w + x) * 3 + 3]) < 40)
        self.assertGreater(dark, 200)  # the box is there

    @unittest.skipUnless(S.have_pillow(), "Pillow is not installed")
    def test_centre_title_box_only_when_asked_like_the_preview(self):
        """cut-lite: a centre title without style.bg has no box (a soft shadow); with style.bg it has one."""
        def frame(name, style):
            doc = S.mkdoc([{"id": "t", "track": "t_o1", "media": None, "start": 0, "out": 6,
                            "generator": {"kind": "title", "text": "HELLO", "align": "center", "style": style}}],
                          bg="#808080", w=640, h=360)
            r = R.render(doc, {}, self.tmp, name=name, preset="final")
            data, w, h = S.frames(r["path"])
            f = data[3]
            pix = [f[i:i + 3] for i in range(0, len(f), 3)]
            # darker than the grey background: under a 50% box (~64) or a shadow
            return sum(1 for p in pix if max(p) < 100), sum(1 for p in pix if max(p) < 120)

        dark_plain, shaded_plain = frame("plain", {"size": 300})  # 100 px in this 360-line doc (px at 1080 lines)
        dark_boxed, _ = frame("boxed", {"size": 300, "bg": "rgba(0,0,0,.5)"})
        self.assertGreater(dark_boxed, 15000)  # the box behind the title
        self.assertLess(dark_plain, dark_boxed / 4)  # no box by default
        self.assertGreater(shaded_plain, 300)  # but a shadow around the letters

    @unittest.skipUnless(S.HAVE_FFMPEG and has_filter("drawtext"), "this ffmpeg has no drawtext")
    def test_titles_with_drawtext_when_no_pillow(self):
        with mock.patch.object(titles, "have_pillow", lambda: False):
            r = R.render(title_doc("lower_third", subtitle="world", bg="#000000"), {}, self.tmp, name="dt",
                         preset="final")
        data, w, h = fr = S.frames(r["path"])
        dark = sum(1 for x in range(w) for y in range(h // 2, h)
                   if max(data[2][(y * w + x) * 3:(y * w + x) * 3 + 3]) < 40)
        self.assertGreater(dark, 200)  # the box behind the lower third
        self.assertTrue(near(px(fr, 2, x=10, y=10), (255, 16, 16)))

    def test_bundled_fonts_are_inter_4_1(self):
        """cut-lite: renderer/fonts holds Inter 4.1's static Display SemiBold + Medium (the preview's face)
        and the OFL, byte for byte as in the release zip (VENDORED.md)."""
        import hashlib

        want = {"InterDisplay-SemiBold.ttf": "0310d7a325896129730c6c8cf9a6e0f81ee258bedf77b1ff059b2a7b75f74e02",
                "InterDisplay-Medium.ttf": "99665c256585aeaab2d06950c2d7715cca8fd7883c2d0e7a421b8b287e1f17de",
                "Inter-LICENSE.txt": "262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a"}
        for name, sha in want.items():
            self.assertEqual(hashlib.sha256((titles.BUNDLED_FONT_DIR / name).read_bytes()).hexdigest(), sha, name)

    def test_font_lookup_prefers_inter(self):
        """Bundled Inter first; ORB_TITLE_FONT_DIR overrides it; the system lookup only without either."""
        import shutil

        with mock.patch.dict("os.environ", {}, clear=False):
            import os

            os.environ.pop(titles.FONT_DIR_ENV, None)
            self.assertEqual(titles.font_file(True), (str(titles.BUNDLED_FONT_DIR / "InterDisplay-SemiBold.ttf"), None))
            self.assertEqual(titles.font_file(False), (str(titles.BUNDLED_FONT_DIR / "InterDisplay-Medium.ttf"), None))
            other = self.tmp / "fonts"
            other.mkdir()
            shutil.copy(titles.BUNDLED_FONT_DIR / "InterDisplay-SemiBold.ttf", other)
            os.environ[titles.FONT_DIR_ENV] = str(other)
            self.assertEqual(titles.font_file(True), (str(other / "InterDisplay-SemiBold.ttf"), None))
            # a file the override lacks comes from the bundle
            self.assertEqual(titles.font_file(False), (str(titles.BUNDLED_FONT_DIR / "InterDisplay-Medium.ttf"), None))
            os.environ.pop(titles.FONT_DIR_ENV)
            with mock.patch.object(titles, "BUNDLED_FONT_DIR", self.tmp / "nothing"):
                self.assertEqual(titles.font_file(True), next(
                    ((p, i) for p, i in titles.BOLD if Path(p).exists()), (None, None)))  # upstream's lookup

    @unittest.skipUnless(S.have_pillow(), "Pillow is not installed")
    def test_a_title_is_drawn_in_inter(self):
        """The rendered letters have Inter Display SemiBold's width (DejaVu/Helvetica would not), centre and
        lower third."""
        from PIL import Image, ImageDraw, ImageFont

        def ink_width(a):
            box = a.point(lambda v: 255 if v > 240 else 0).getbbox()  # opaque text only (box 50%, shadow <= 55%)
            return box and box[2] - box[0]

        ref = Image.new("L", (1920, 300), 0)
        ImageDraw.Draw(ref).text((20, 150), "HELLO WORLD", fill=255, anchor="lm",
                                 font=ImageFont.truetype(str(titles.BUNDLED_FONT_DIR / "InterDisplay-SemiBold.ttf"), 100))
        want = ink_width(ref)
        for align in ("center", "lower_third"):
            out = self.tmp / f"inter-{align}.png"
            gen = {"kind": "title", "text": "HELLO WORLD", "align": align, "style": {"size": 100}}
            self.assertEqual(titles.render_title(gen, 1920, 1080, 1.0, out), out)
            got = ink_width(Image.open(out).getchannel("A"))
            self.assertIsNotNone(got, align)
            self.assertLessEqual(abs(got - want), 2, (align, got, want))

    def test_titles_left_out_with_a_warning_when_nothing_can_draw_them(self):
        warnings = []
        with mock.patch.object(titles, "have_pillow", lambda: False), \
                mock.patch.object(titles, "has_filter", lambda _name: False):
            r = R.render(title_doc(), {}, self.tmp, name="none", preset="final", warn=warnings.append)
        self.assertTrue(any("titles need Pillow" in w for w in warnings), warnings)
        fr = S.frames(r["path"])
        self.assertTrue(near(px(fr, 3), (255, 16, 16)))  # just the background


# --------------------------------------------------------------------------- cut-lite: clip transform (FIXES D1)

def frame_rgb(doc, media, n):
    """([rgb24 bytes], w, h) of timeline frame n (S.frames' shape: px(fr, 0, ...)) through frame.raw_frame (the render's segment graph), lossless."""
    import subprocess
    import tempfile

    from cutrender import frame as F
    from cutrender.probe import ffmpeg_exe

    with tempfile.TemporaryDirectory() as tmp:
        raw, w, h, _info = F.raw_frame(doc, media, n, tmp=tmp)
    rgb = subprocess.run([ffmpeg_exe(), "-v", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{w}x{h}",
                          "-i", "pipe:0", "-vf", "scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=rgb24",
                          "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], input=raw, capture_output=True,
                         check=True).stdout
    return [rgb], w, h


def bbox(fr, test, step=1):
    """(x0, y0, x1, y1), exclusive ends, of the pixels where test((r, g, b)) holds, or None."""
    (data,), w, h = fr
    xs, ys = [], []
    for y in range(0, h, step):
        row = y * w * 3
        for x in range(0, w, step):
            o = row + x * 3
            if test((data[o], data[o + 1], data[o + 2])):
                xs.append(x)
                ys.append(y)
    return (min(xs), min(ys), max(xs) + 1, max(ys) + 1) if xs else None


def have_raqm():
    try:
        from PIL import features
    except ImportError:
        return False
    return bool(features.check("raqm"))


def near_box(got, want, tol=2):
    return got is not None and all(abs(a - b) <= tol for a, b in zip(got, want))


def is_col(rgb, tol=40):
    return lambda p: all(abs(a - b) <= tol for a, b in zip(p, rgb))


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class Transform(unittest.TestCase):
    """clip.transform {x, y, scale}: the fitted layer scaled about its centre, its centre at (x * W, y * H);
    no transform = upstream's full-frame graph, pixel for pixel."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = S.scratch()
        cls.logo = cls.tmp / "logo.png"  # a square "logo": 64x64 opaque yellow
        S.ff("-f", "lavfi", "-i", "color=c=yellow:s=64x64,format=rgba", "-frames:v", "1", str(cls.logo))
        cls.photo = cls.tmp / "photo.png"  # 4:3 cyan
        S.ff("-f", "lavfi", "-i", "color=c=cyan:s=160x120,format=rgb24", "-frames:v", "1", str(cls.photo))
        cls.media = {**S.media(), "m_logo": {"path": str(cls.logo)}, "m_photo": {"path": str(cls.photo)}}

    def doc(self, clips, bg="#000000"):
        return S.mkdoc(clips, bg=bg, w=640, h=360)

    def test_logo_top_right_at_15_percent(self):
        # position top_right, scale 0.15, margin 4 % of 360: fitted 360x360 -> 54x54, centre (598.6, 41.4)
        tf = {"x": 598.6 / 640, "y": 41.4 / 360, "scale": 0.15}
        d = self.doc([{"id": "v", "track": "t_v1", "media": "m_blue", "start": 0, "out": 30},
                      {"id": "logo", "track": "t_v2", "media": "m_logo", "start": 0, "out": 30, "transform": tf}])
        fr = frame_rgb(d, self.media, 5)
        self.assertTrue(near_box(bbox(fr, is_col((255, 255, 0))), (572, 14, 626, 68), 1), bbox(fr, is_col((255, 255, 0))))
        self.assertTrue(near(px(fr, 0, x=320, y=180), (0, 0, 255)))  # the picture under it is untouched

    def test_image_centred_at_half_scale(self):
        d = self.doc([{"id": "p", "track": "t_v1", "media": "m_photo", "start": 0, "out": 30,
                       "transform": {"x": 0.5, "y": 0.5, "scale": 0.5}}])
        fr = frame_rgb(d, self.media, 3)
        # contain: 480x360, half: 240x180 around (320, 180)
        self.assertTrue(near_box(bbox(fr, is_col((0, 255, 255))), (200, 90, 440, 270), 1), bbox(fr, is_col((0, 255, 255))))

    def test_solid_and_video_cover_with_transforms(self):
        d = self.doc([{"id": "s", "track": "t_v1", "media": None, "start": 0, "out": 30,
                       "generator": {"kind": "solid", "color": "#00ff00"}, "transform": {"x": 0.25, "y": 0.75, "scale": 0.5}},
                      {"id": "v", "track": "t_v2", "media": "m_red", "start": 0, "out": 30, "fit": "cover",
                       "transform": {"x": 0.75, "y": 0.25, "scale": 0.5}}], bg="#404040")
        fr = frame_rgb(d, self.media, 3)
        self.assertTrue(near_box(bbox(fr, is_col((0, 255, 0))), (0, 180, 320, 360), 1), bbox(fr, is_col((0, 255, 0))))
        self.assertTrue(near_box(bbox(fr, is_col((255, 0, 0))), (320, 0, 640, 180), 1), bbox(fr, is_col((255, 0, 0))))
        self.assertTrue(near(px(fr, 0, x=480, y=270), (64, 64, 64)))  # the background shows elsewhere

    def test_partly_off_frame_and_opacity_and_fades_still_apply(self):
        d = self.doc([{"id": "s", "track": "t_v1", "media": None, "start": 0, "out": 30, "opacity": 0.5, "fade_in": 10,
                       "generator": {"kind": "solid", "color": "#ffffff"}, "transform": {"x": 0, "y": 0, "scale": 0.5}}])
        fr = frame_rgb(d, self.media, 20)  # after the fade: 50 % white over black
        self.assertTrue(near_box(bbox(fr, lambda p: p[0] > 60), (0, 0, 160, 90), 1), bbox(fr, lambda p: p[0] > 60))
        self.assertTrue(near(px(fr, 0, x=80, y=45), (128, 128, 128)))
        mid = frame_rgb(d, self.media, 5)  # half way through the fade: 25 %
        self.assertTrue(near(px(mid, 0, x=80, y=45), (64, 64, 64)), px(mid, 0, x=80, y=45))

    def test_no_transform_is_upstreams_graph(self):
        """Absent or null transform: the overlay is centred exactly as upstream and nothing is scaled; an explicit
        null renders the same pixels as no key at all."""
        clips = [{"id": "v", "track": "t_v1", "media": "m_red", "start": 0, "out": 30},
                 {"id": "i", "track": "t_v2", "media": "m_photo", "start": 0, "out": 30},
                 {"id": "s", "track": "t_o1", "media": None, "start": 0, "out": 30,
                  "generator": {"kind": "solid", "color": "#00ff0080"}}]
        d = D.normalized(self.doc(clips))
        layers, _ = R.plan(d, self.media)
        ctx = R._Ctx(d, 640, 360, self.tmp, None)
        cmd = R.segment_command(ctx, layers, 0, 1)
        text = Path(next(a for a in cmd if str(a).endswith(".txt"))).read_text()  # the graph script
        self.assertEqual(text.count("overlay=x=(main_w-overlay_w)/2:y=(main_h-overlay_h)/2:format=rgb:eof_action=repeat"), 3)
        self.assertEqual(text.count("scale=w=640:h=360"), 2)  # the video and the photo, fitted to the frame
        self.assertIn("color=c=0x00ff00@0.5020:s=640x360", text)
        with_null = self.doc([{**c, "transform": None} for c in clips])
        self.assertEqual(frame_rgb(self.doc(clips), self.media, 4)[0], frame_rgb(with_null, self.media, 4)[0])


@unittest.skipUnless(S.HAVE_FFMPEG and S.have_pillow(), "needs ffmpeg and Pillow")
class TransformTitles(unittest.TestCase):
    """A title with a transform: its block (the box rectangle) centred at (x * W, y * H), `scale` times its size,
    laid out as without the transform (align picks the look)."""

    def setUp(self):
        self.tmp = S.scratch()

    def title(self, gen, tf=None, w=640, h=360, bg="#808080"):
        c = {"id": "t", "track": "t_o1", "media": None, "start": 0, "out": 6, "generator": gen}
        if tf is not None:
            c["transform"] = tf
        return frame_rgb(S.mkdoc([c], bg=bg, w=w, h=h), {}, 2)

    def test_block_lands_where_the_transform_says(self):
        gen = {"kind": "title", "text": "Edit Drills", "subtitle": "Orb Cut Lite", "align": "center",
               "style": {"size": 180, "bg": "#00ff00"}}  # 60 px in this 360-line doc, an opaque green box
        green = is_col((0, 255, 0), 60)
        x0, y0, x1, y1 = bbox(self.title(gen), green)
        bw, bh = x1 - x0, y1 - y0
        self.assertTrue(near_box((x0, y0), ((640 - bw) // 2, (360 - bh) // 2), 1))
        # top_left at half size: the block's corner at the 4 % margin (14.4 px of 360)
        m = 0.04 * 360
        tf = {"x": (m + bw * 0.5 / 2) / 640, "y": (m + bh * 0.5 / 2) / 360, "scale": 0.5}
        got = bbox(self.title(gen, tf), green)
        self.assertTrue(near_box(got, (m, m, m + bw * 0.5, m + bh * 0.5), 2), (got, bw, bh))
        # a lower third keeps its look (left-aligned) when moved: centred at (0.5, 0.5), full size
        lt = {**gen, "align": "lower_third"}
        lx0, ly0, lx1, ly1 = bbox(self.title(lt), green)
        got = bbox(self.title(lt, {"x": 0.5, "y": 0.5, "scale": 1}), green)
        lw, lh = lx1 - lx0, ly1 - ly0
        self.assertTrue(near_box(got, (320 - lw / 2, 180 - lh / 2, 320 + lw / 2, 180 + lh / 2), 1), (got, lw, lh))

    def test_scaled_title_keeps_its_wrap_and_proportions(self):
        gen = {"kind": "title", "text": "A long title that has to wrap onto a second line here", "align": "center",
               "style": {"size": 150, "bg": "#00ff00"}}
        green = is_col((0, 255, 0), 60)
        x0, y0, x1, y1 = bbox(self.title(gen), green)
        gx0, gy0, gx1, gy1 = got = bbox(self.title(gen, {"x": 0.5, "y": 0.5, "scale": 0.5}), green)
        # the same lines (the height is all line heights and padding: exact), centred; the width within the
        # glyphs' hinting (Pillow without raqm rounds advances at each size)
        self.assertLessEqual(abs((gy1 - gy0) - (y1 - y0) / 2), 2, (got, (x0, y0, x1, y1)))
        self.assertLessEqual(abs((gx0 + gx1) / 2 - 320), 1.5, got)
        self.assertLessEqual(abs((gy0 + gy1) / 2 - 180), 1.5, got)
        self.assertLessEqual(abs((gx1 - gx0) - (x1 - x0) / 2), 2 if have_raqm() else 0.06 * (x1 - x0), (got, (x0, x1)))


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class LowerThirdBox(unittest.TestCase):
    """FIXES 3: the lower third's box covers BOTH lines (name and role), with Pillow and with drawtext. (mcp2's
    1:1 frame showed the role line outside the box: the box was there, but its lower part lay over the
    letterbox's black, where a 50 % black box can't be seen.)"""

    def setUp(self):
        self.tmp = S.scratch()

    def check(self, fr):
        blue = bbox(fr, is_col((0, 0, 255), 70))
        white = bbox(fr, lambda p: min(p) > 200)
        self.assertIsNotNone(blue)
        self.assertIsNotNone(white)
        # every white (text) pixel lies inside the box, with the padding around it
        self.assertLessEqual(blue[0] + 4, white[0])
        self.assertLessEqual(blue[1] + 4, white[1])
        self.assertGreaterEqual(blue[2] - 4, white[2])
        self.assertGreaterEqual(blue[3] - 4, white[3])
        return blue, white

    def doc(self):
        gen = {"kind": "title", "text": "Ada Park", "subtitle": "Site Lead", "align": "lower_third",
               "style": {"bg": "#0000ff"}}
        return S.mkdoc([{"id": "t", "track": "t_o1", "media": None, "start": 0, "out": 6, "generator": gen}],
                       bg="#808080", w=1080, h=1080)

    @unittest.skipUnless(S.have_pillow(), "Pillow is not installed")
    def test_pillow(self):
        blue, white = self.check(frame_rgb(self.doc(), {}, 2))
        # px at 1080 lines: a 64 px name, the box's bottom at 86 % of the height
        self.assertTrue(abs(blue[3] - round(1080 * 0.86)) <= 1, blue)
        self.assertTrue(abs(blue[0] - round(1080 * 0.06)) <= 1, blue)

    @unittest.skipUnless(S.HAVE_FFMPEG and has_filter("drawtext"), "this ffmpeg has no drawtext")
    def test_drawtext_one_box_like_pillow(self):
        with mock.patch.object(titles, "have_pillow", lambda: False):
            blue, _white = self.check(frame_rgb(self.doc(), {}, 2))
        if S.have_pillow():  # the same block as Pillow's, within a few pixels (kerning: Pillow needs raqm)
            want = bbox(frame_rgb(self.doc(), {}, 2), is_col((0, 0, 255), 70))
            self.assertTrue(near_box(blue, want, 3 if have_raqm() else 8), (blue, want))


class TitleLayoutFixture(unittest.TestCase):
    """titles.layout() is what fixtures/title-layouts.json says (scripts/title-metrics.py wrote it); the preview's
    shared/model/transform.ts titleLayout is checked against the same file (tests/model/transform.test.ts)."""

    @unittest.skipUnless(S.have_pillow() and have_raqm(), "needs Pillow with raqm (kerning, as the fixture)")
    def test_pillow_layout_matches_the_fixture(self):
        cases = json.loads((Path(__file__).resolve().parent / "fixtures" / "title-layouts.json").read_text("utf-8"))
        self.assertGreater(len(cases["cases"]), 40)
        for c in cases["cases"]:
            with self.subTest(c["name"]):
                lay = titles.layout(c["generator"], c["width"], c["height"], c["height"] / 1080,
                                    tuple(c["transform"]) if c["transform"] else None)
                want = c["layout"]
                if want is None:
                    self.assertIsNone(lay)
                    continue
                # x and width: text shaping differs a little between Pillow/HarfBuzz/FreeType builds
                # (Debian bookworm's Pillow 9.4, the CI and CT image, is up to ~1.2 % narrower or wider
                # than Pillow 12 on a Mac); y and height are exact.
                x, y, w, h = lay["box"]
                wx, wy, ww, wh = want["box"]
                slack = max(2, round(0.015 * ww))
                self.assertEqual((y, h), (wy, wh), (lay["box"], want["box"]))
                self.assertLessEqual(abs(w - ww), slack, (lay["box"], want["box"]))
                self.assertLessEqual(abs((x + w / 2) - (wx + ww / 2)), slack, (lay["box"], want["box"]))
                self.assertEqual([(t, top, lh) for t, _b, _fp, top, lh, _w in lay["lines"]],
                                 [(ln["text"], ln["top"], ln["height"]) for ln in want["lines"]])

    def test_metrics_measure_like_pillow(self):
        """metrics.text_width (the drawtext path's widths) is Pillow's textlength with raqm, to 1/64 px a glyph."""
        from cutrender import metrics

        texts = ["Site week one", "AVATAR Tower", "Yard crew", "Élodie Ångström", "“Quoted” — 2026…", "(1/2) #3 @x"]
        if not (S.have_pillow() and have_raqm()):
            self.assertAlmostEqual(metrics.text_width("AV", "title", 2048), 2615, delta=1)  # kerned: A + V = 2829
            return
        from PIL import ImageFont

        for role, name in (("title", "InterDisplay-SemiBold.ttf"), ("subtitle", "InterDisplay-Medium.ttf")):
            for size in (13, 32, 64, 100):
                f = ImageFont.truetype(str(titles.BUNDLED_FONT_DIR / name), size)
                for t in texts:
                    # Pillow positions each glyph to 1/64 px
                    self.assertAlmostEqual(metrics.text_width(t, role, size), f.getlength(t), delta=len(t) / 64,
                                           msg=(role, t))


if __name__ == "__main__":
    unittest.main()
