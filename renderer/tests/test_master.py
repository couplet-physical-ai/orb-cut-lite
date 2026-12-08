"""cut-lite (0.4.1): master-bus loudness (doc.loudness, cutrender/master.py).

A loud and a quiet synthetic mix both land within 0.5 LU of the target with the true peak of the ENCODED MP4
under the ceiling, for every preset and for a range export; a doc without a target renders exactly the audio it
did before 0.4.1 (same graph, same encoder command, no mastering).
"""
from __future__ import annotations

import hashlib
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tests import support as S  # noqa: E402

from cutrender import doc as D  # noqa: E402
from cutrender import master as M  # noqa: E402
from cutrender import render as R  # noqa: E402
from cutrender.probe import audio_levels  # noqa: E402

FPS = 30
SECONDS = 8


def _music(path, amplitude, kicks):
    """Pink noise (the bed) with 4 Hz decaying sine 'kicks' on top: music-like crest factor and inter-sample peaks."""
    expr = f"{kicks}*sin(2*PI*60*t)*exp(-18*mod(t\\,0.5))"
    S.ff("-f", "lavfi", "-i", f"anoisesrc=color=pink:amplitude={amplitude}:seed=7:sample_rate=48000:d={SECONDS}",
         "-f", "lavfi", "-i", f"aevalsrc={expr}|{expr}:s=48000:d={SECONDS}",
         "-filter_complex", "[0:a]aformat=channel_layouts=stereo[n];[n][1:a]amix=inputs=2:normalize=0,"
         "aformat=sample_fmts=flt", "-c:a", "pcm_f32le", str(path))
    return path


_SRC = {}


def sources():
    if not _SRC:
        d = S.scratch("cutrender-master-")
        _SRC["m_loud"] = {"path": str(_music(d / "loud.wav", 0.9, 0.9))}  # about -9 LUFS, peaks over 0 dBTP
        _SRC["m_quiet"] = {"path": str(_music(d / "quiet.wav", 0.03, 0.05))}  # about -36 LUFS
    return _SRC


def doc(media_id, loudness="absent"):
    d = S.mkdoc([{"id": "c_a", "track": "t_a1", "media": media_id, "start": 0, "out": SECONDS * FPS}])
    if loudness != "absent":
        d["loudness"] = loudness
    return d


def render(d, tmp, **kw):
    kw.setdefault("preset", "final")
    return R.render(d, sources(), tmp, name=kw.pop("name", "t"), **kw)


def audio_md5(path):
    raw = subprocess.run([S.FF, "-v", "error", "-i", str(path), "-map", "0:a:0", "-c", "copy", "-f", "adts", "-"],
                         capture_output=True, check=True).stdout
    return hashlib.md5(raw).hexdigest()


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class Mastering(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = S.scratch()

    def check(self, r, target, ceiling):
        lv = audio_levels(r["path"])  # the encoded MP4, as delivered
        self.assertLessEqual(abs(lv["lufs"] - target), 0.5, lv)
        self.assertLessEqual(lv["true_peak_db"], ceiling, lv)
        self.assertEqual(r["mastering"]["target_lufs"], target)
        self.assertEqual(r["mastering"]["ceiling_db"], ceiling)
        self.assertEqual(r["mastering"]["lufs"], lv["lufs"])  # what it reports is the file's own measure
        return lv

    def test_a_loud_mix_comes_down_under_the_ceiling(self):
        before = audio_levels(sources()["m_loud"]["path"])
        self.assertGreater(before["true_peak_db"], 0.0)  # the source peaks over full scale
        r = render(doc("m_loud", {"lufs": -14, "true_peak_db": -1}), self.tmp, name="loud")
        self.check(r, -14, -1)

    def test_a_loud_mix_pushed_harder_is_limited(self):
        r = render(doc("m_loud", {"lufs": -11}), self.tmp, name="loud11", preset="preview")  # default ceiling -1
        self.assertEqual(r["mastering"]["mode"], "limit")
        self.check(r, -11, -1.0)

    def test_a_quiet_mix_comes_up(self):
        before = audio_levels(sources()["m_quiet"]["path"])
        self.assertLess(before["lufs"], -30)
        for preset in ("preview", "final", "master"):
            with self.subTest(preset=preset):
                r = render(doc("m_quiet", {"lufs": -14, "true_peak_db": -1}), self.tmp, name=f"q-{preset}",
                           preset=preset)
                self.check(r, -14, -1)

    def test_a_low_target_with_gain_only(self):
        r = render(doc("m_loud", {"lufs": -23, "true_peak_db": -2}), self.tmp, name="ebu")
        self.assertEqual(r["mastering"]["mode"], "gain")
        self.check(r, -23, -2)

    def test_a_range_export_masters_the_range(self):
        d = doc("m_loud", {"lufs": -16, "true_peak_db": -1.5})
        d["clips"].append({"id": "c_q", "track": "t_a1", "media": "m_quiet", "start": SECONDS * FPS, "in": 0,
                           "out": SECONDS * FPS})
        r = render(d, self.tmp, name="range", frame_range=(SECONDS * FPS + 30, 2 * SECONDS * FPS - 30))
        self.check(r, -16, -1.5)  # only the quiet part is exported: it is what reaches -16

    def test_silence_is_left_as_it_is(self):
        d = S.mkdoc([{"id": "c1", "track": "t_v1", "media": "m_red", "start": 0, "out": 30}])
        d["tracks"][0]["muted"] = True
        d["loudness"] = {"lufs": -14}
        warns = []
        r = R.render(d, S.media(), self.tmp, name="silent", preset="preview", warn=warns.append)
        self.assertEqual(r["mastering"]["mode"], "none")
        self.assertTrue(any("no measurable loudness" in w for w in warns), warns)


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class OffByDefault(unittest.TestCase):
    """No target: the audio graph, the encoder command and the bytes are what they were before 0.4.1."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = S.scratch()

    def test_no_mastering_and_the_same_audio(self):
        with mock.patch.object(R, "master_mix", side_effect=AssertionError("mastered without a target")):
            a = render(doc("m_loud"), self.tmp, name="absent")
            b = render(doc("m_loud", None), self.tmp, name="null")
        self.assertIsNone(a["mastering"])
        self.assertIsNone(b["mastering"])
        self.assertEqual(audio_md5(a["path"]), audio_md5(b["path"]))
        lv = audio_levels(a["path"])
        src = audio_levels(sources()["m_loud"]["path"])
        self.assertLessEqual(abs(lv["lufs"] - src["lufs"]), 1.0)  # nothing levelled it (AAC's lowpass takes a little)

    def test_the_encoder_command_is_the_pre_041_one(self):
        cmd = M.aac_command("a.wav", "a.m4a", "192k")
        self.assertEqual(cmd[1:], ["-v", "error", "-nostdin", "-y", "-i", "a.wav", "-c:a", "aac", "-b:a", "192k",
                                   "-ar", "48000", "-ac", "2", "-f", "mp4", "a.m4a"])
        self.assertEqual(M.AAC_SETTINGS[0], ("default", ()))  # a mastered mix tries the plain encode first

    def test_loudness_of(self):
        self.assertIsNone(D.loudness_of({}))
        self.assertIsNone(D.loudness_of({"loudness": None}))
        self.assertEqual(D.loudness_of({"loudness": {"lufs": -14}}), (-14.0, -1.0))
        self.assertEqual(D.loudness_of({"loudness": {"lufs": -16, "true_peak_db": -2}}), (-16.0, -2.0))


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class Limiter(unittest.TestCase):
    def test_the_limiter_keeps_the_mix_in_sync(self):
        """alimiter's look-ahead delay is compensated: a click stays on its sample, the length is exact."""
        tmp = S.scratch()
        src, dst = tmp / "click.wav", tmp / "out.wav"
        n, at = 48000, 12345
        S.ff("-f", "lavfi", "-i", f"aevalsrc='0.05*sin(2*PI*220*t)+0.9*eq(n\\,{at})':s=48000:d=1", "-ac", "2",
             "-c:a", "pcm_f32le", str(src))
        M._apply(src, dst, 0.0, -6.0, n, None)
        raw = subprocess.run([S.FF, "-v", "error", "-i", str(dst), "-f", "f32le", "-ac", "1", "-"],
                             capture_output=True, check=True).stdout
        import struct
        xs = struct.unpack(f"<{len(raw) // 4}f", raw)
        self.assertEqual(len(xs), n)
        peak = max(range(len(xs)), key=lambda i: abs(xs[i]))
        self.assertLessEqual(abs(peak - at), 3, peak)

    def test_delay_formula(self):
        self.assertEqual(M.limiter_delay(192000, 5), 959)
        self.assertEqual(M.limiter_delay(48000, 5), 239)


class Validation(unittest.TestCase):
    def test_loudness_rules(self):
        base = D.default_doc()
        D.validate({**base, "loudness": {"lufs": -14, "true_peak_db": -1}})
        D.validate({**base, "loudness": None})
        D.validate({**base, "loudness": {"lufs": -14, "future": 1}})  # other keys are kept
        for bad, where in (({"lufs": -5}, "loudness.lufs"), ({"lufs": -40}, "loudness.lufs"), ({}, "loudness.lufs"),
                           ({"lufs": -14, "true_peak_db": 1}, "loudness.true_peak_db"),
                           ({"lufs": "-14"}, "loudness.lufs"), ("loud", "doc.loudness")):
            with self.subTest(bad=bad), self.assertRaisesRegex(D.DocError, where):
                D.validate({**base, "loudness": bad})


if __name__ == "__main__":
    unittest.main()
