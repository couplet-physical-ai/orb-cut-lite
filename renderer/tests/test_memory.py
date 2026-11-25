"""cutrender/render.py's memory budget (cut-lite): the estimates, memory_plan, and that render() keeps to the plan.

Unit-level: layers are built by hand with the media facts plan() would read (width, height, pix_fmt, codec), so no
large media is needed; the render checks use the tiny synthetic clips. The estimates' calibration (measured peaks
on ffmpeg 9 / 5.1) is in renderer/README.md (Memory)."""
from __future__ import annotations

import hashlib
import os
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tests import support as S  # noqa: E402

from cutrender import doc as D  # noqa: E402
from cutrender import render as R  # noqa: E402

MB = R._MB
CARD = {"width": 1920, "height": 1080, "pix_fmt": "yuv420p", "codec": "h264"}
PRORES = {"width": 1920, "height": 1080, "pix_fmt": "yuva444p12le", "codec": "prores"}
WINDOW = {"width": 1280, "height": 720, "pix_fmt": "yuv420p", "codec": "h264"}


def ctx_for(w=1920, h=1080, fps=30):
    d = D.normalized(D.default_doc(fps, w, h))
    return R._Ctx(d, w, h, S.scratch(), threading.Event())


def layer(info, start=0, end=300, scale=None, cid="c"):
    clip = {"id": cid, "start": start, "in": 0, "out": end - start, "speed": 1.0, "fit": "contain", "opacity": 1.0,
            "transform": {"x": 0.5, "y": 0.5, "scale": scale} if scale else None}
    return R.Layer(clip, 0, "video", "/dev/null", start, end, start, end, [], dict(info))


def the_section():
    """The section that took the server down (cut b4fdb6c2, frames 129-259): a 1080p card and a 1080p ProRes 4444
    overlay over 130 frames, six 0.3-scale windows starting every 13 frames from 142."""
    card, top = layer(CARD, 129, 259, cid="card"), layer(PRORES, 129, 259, cid="top")
    wins = [layer(WINDOW, 142 + 13 * k, 259, scale=0.3, cid=f"w{k}") for k in range(6)]
    return [card, *wins, top]


class Estimates(unittest.TestCase):
    def test_frame_bytes(self):
        px = 1920 * 1080
        for fmt, per in (("yuv420p", 1.5), ("yuvj420p", 1.5), ("nv12", 1.5), ("yuv420p10le", 3), ("p010le", 3),
                         ("yuv422p", 2), ("yuv422p10le", 4), ("yuv444p", 3), ("rgb24", 3), ("gbrp", 3),
                         ("rgba", 4), ("bgra", 4), ("gbrap", 4), ("yuva420p", 2.5), ("yuva444p", 4),
                         ("yuva444p12le", 8), ("rgba64le", 8), ("rgb48be", 6), ("gray", 1), ("gray16le", 2),
                         ("ya8", 2), ("pal8", 1), ("gbrapf32le", 16)):
            self.assertEqual(R.frame_bytes(1920, 1080, fmt), int(px * per), fmt)
        self.assertEqual(R.frame_bytes(1920, 1080, None), px * 4)  # unknown: 4 bytes a pixel

    def test_segment_estimates_grow_with_layers_threads_and_source_size(self):
        ctx = ctx_for()
        sec = the_section()
        self.assertEqual(R.segment_bytes(ctx, [], 1), 0)
        sizes = [R.segment_bytes(ctx, sec[:n], 1) for n in range(1, 9)]
        self.assertEqual(sizes, sorted(sizes))
        self.assertLess(R.segment_bytes(ctx, sec, 1), R.segment_bytes(ctx, sec, 2))
        card, win, top = sec[0], sec[1], sec[-1]
        # a 12-bit 4:4:4:4 1080p picture is 5x a 720p 4:2:0 one; an inter-coded source holds references too
        self.assertGreater(R._layer_bytes(ctx, top, 1), R._layer_bytes(ctx, card, 1))
        self.assertGreater(R._layer_bytes(ctx, card, 1), R._layer_bytes(ctx, win, 1))
        intra = R._layer_bytes(ctx, layer({**CARD, "codec": "mjpeg"}), 1)
        self.assertEqual(R._layer_bytes(ctx, card, 1) - intra, (1 + R.DPB) * R.frame_bytes(1920, 1080, "yuv420p"))
        # calibration points (ffmpeg 9, every queue full): 2 layers ~0.26 GB, the 8-layer segment ~0.55 GB
        self.assertAlmostEqual(R.segment_bytes(ctx, [card, top], 1) / MB, 263, delta=40)
        self.assertAlmostEqual(R.segment_bytes(ctx, sec, 1) / MB, 545, delta=60)

    def test_encoder_estimate(self):
        # measured on ffmpeg 9 at 1080p final: 2 threads + lookahead 40 -> 439 MB, 1 + 20 -> 268, 18 + 40 -> 755
        for t, la, got in ((2, 40, 439), (1, 20, 268), (18, 40, 755)):
            self.assertAlmostEqual(R.encoder_bytes(1920, 1080, t, la) / MB, got, delta=0.1 * got)

    def test_budget_from_the_environment(self):
        with mock.patch.dict(os.environ, {"ORB_RENDER_MEMORY_MB": "2048"}):
            self.assertEqual(R.memory_budget(), 2048 * MB)
        with mock.patch.dict(os.environ, {"ORB_RENDER_MEMORY_MB": " 1500.5 "}):
            self.assertEqual(R.memory_budget(), int(1500.5 * MB))
        with mock.patch.dict(os.environ, {"ORB_RENDER_MEMORY_MB": "10"}):
            self.assertEqual(R.memory_budget(), 256 * MB)  # the floor
        for bad in ("", "lots", "nan", "inf"):
            with mock.patch.dict(os.environ, {"ORB_RENDER_MEMORY_MB": bad}), \
                    mock.patch.object(R.sys, "platform", "linux"):
                self.assertEqual(R.memory_budget(), 900 * MB, bad)
        env = {k: v for k, v in os.environ.items() if k != "ORB_RENDER_MEMORY_MB"}
        with mock.patch.dict(os.environ, env, clear=True):
            with mock.patch.object(R.sys, "platform", "linux"):
                self.assertEqual(R.memory_budget(), 900 * MB)  # the server, whatever its RAM
            pages = {"SC_PAGE_SIZE": 4096}
            with mock.patch.object(R.sys, "platform", "darwin"), \
                    mock.patch.object(R.os, "sysconf", lambda k: pages[k]):
                pages["SC_PHYS_PAGES"] = (16 << 30) // 4096
                self.assertEqual(R.memory_budget(), 2048 * MB)  # a 16 GB Mac: an eighth
                pages["SC_PHYS_PAGES"] = (4 << 30) // 4096
                self.assertEqual(R.memory_budget(), 900 * MB)  # never less than the default


class Plan(unittest.TestCase):
    def test_the_section_that_took_the_server_down(self):
        ctx = ctx_for()
        segs = R.segments(the_section(), 129, 259)
        self.assertEqual([b - a for a, b, _ in segs], [13] * 6 + [52])
        for cpus in (2, 12, 64):
            p = R.memory_plan(ctx, segs, "final", budget=900 * MB, cpus=cpus)
            heavy = max(p.seg_bytes)
            self.assertEqual(p.seg_threads[-1], 1)  # the 8-layer segment decodes single-threaded
            self.assertEqual(p.enc_threads, 2, cpus)  # x264 at its floor, whatever the cores
            self.assertIsNotNone(p.lookahead)
            self.assertGreaterEqual(p.lookahead, R.gop_frames(30, "final"))  # never below the GOP (15)
            self.assertLess(p.lookahead, 40)
            enc = R.encoder_bytes(1920, 1080, p.enc_threads, p.lookahead)
            self.assertLessEqual(R.PY_MB * MB + 2 * ctx.frame_bytes + enc + heavy, 900 * MB)
            # the 7- and 8-layer segments never run at once
            self.assertGreater(p.seg_bytes[-2] + p.seg_bytes[-1], p.seg_budget)

    def test_an_ordinary_cut_keeps_the_encoder_and_pipelines(self):
        ctx = ctx_for()
        a, b = layer(CARD, 0, 300, cid="a"), layer(CARD, 300, 600, cid="b")
        segs = R.segments([a, b], 0, 600)
        p = R.memory_plan(ctx, segs, "final", budget=900 * MB, cpus=2)
        self.assertEqual((p.enc_threads, p.lookahead), (3, None))  # x264's own: 1.5 a core, the preset's lookahead
        self.assertEqual(p.seg_threads, [2, 2])
        self.assertLessEqual(sum(p.seg_bytes), p.seg_budget)  # the next one starts while the first streams
        big = R.memory_plan(ctx, segs, "final", budget=8192 * MB, cpus=12)
        self.assertEqual((big.enc_threads, big.lookahead, big.seg_threads), (18, None, [4, 4]))  # as before the budget

    def test_more_cores_never_mean_more_than_the_budget(self):
        ctx = ctx_for()
        a = layer(CARD, 0, 300)
        segs = R.segments([a], 0, 300)
        for cpus in (1, 2, 4, 12, 64, 256):
            p = R.memory_plan(ctx, segs, "final", budget=900 * MB, cpus=cpus)
            enc = R.encoder_bytes(1920, 1080, p.enc_threads, p.lookahead or 40)
            self.assertLessEqual(R.PY_MB * MB + 2 * ctx.frame_bytes + enc + max(p.seg_bytes), 900 * MB, cpus)
            self.assertLessEqual(p.enc_threads, max(1, cpus * 3 // 2))
            self.assertLessEqual(p.seg_threads[0], min(R.DEC_THREADS_MAX, cpus))
        self.assertEqual(R.memory_plan(ctx, segs, "final", budget=900 * MB, cpus=1).enc_threads, 1)

    def test_preview_keeps_its_lookahead(self):
        ctx = ctx_for(960, 540)
        segs = R.segments(the_section(), 129, 259)
        p = R.memory_plan(ctx, segs, "preview", budget=900 * MB, cpus=2)
        self.assertEqual((p.enc_threads, p.lookahead), (3, None))
        self.assertEqual(R.memory_plan(ctx, segs, "preview", budget=256 * MB, cpus=2).lookahead, None)  # 10 < GOP


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class Commands(unittest.TestCase):
    def test_segment_and_encoder_arguments(self):
        ctx = ctx_for(160, 90)
        vid = R.Layer({"id": "v", "start": 0, "in": 0, "out": 30, "speed": 1.0, "fit": "contain", "opacity": 1.0},
                      0, "video", str(S.sources()["red"]), 0, 30, 0, 30, [], {})
        img = R.Layer({"id": "i", "start": 0, "in": 0, "out": 30, "speed": 1.0, "fit": "contain", "opacity": 1.0},
                      1, "image", str(S.sources()["still"]), 0, 30, 0, 30, [], {})
        cmd = R.segment_command(ctx, [vid, img], 10, 20, threads=2)
        i = cmd.index(str(S.sources()["red"]))
        self.assertEqual(cmd[i - 6:i - 4], ["-threads", "2"])  # the video's decoder, before its -ss
        j = cmd.index(str(S.sources()["still"]))
        self.assertNotIn("-threads", cmd[i + 1:j])  # not the still's
        self.assertEqual("-thread_queue_size" in cmd, R.ffmpeg_major() >= 6)
        self.assertNotIn("-threads", R.segment_command(ctx, [vid], 10, 20))  # None: ffmpeg's default
        graph = Path(next(a for a in cmd if str(a).endswith(".txt"))).read_text()
        self.assertIn("setpts=PTS-STARTPTS,trim=end_frame=10,", graph)  # the input ends with the segment
        args = R.video_encode_args(R.PRESETS["final"], "final", 30, 1920, 1080, threads=2, lookahead=20)
        self.assertEqual(args[args.index("-threads") + 1], "2")
        self.assertEqual(args[args.index("-rc-lookahead") + 1], "20")
        self.assertNotIn("-rc-lookahead", R.video_encode_args(R.PRESETS["final"], "final", 30, 1920, 1080))


def staggered_doc():
    """Five layers starting every 10 frames (five segments), a 60-frame red base under them."""
    d = S.mkdoc([])
    d["tracks"] = [{"id": f"t_v{k}", "kind": "video", "name": f"V{k}", "muted": False, "locked": False,
                    "hidden": False} for k in range(1, 6)]
    names = ["red", "lime", "blue", "pal", "white43"]
    d["clips"] = [{"id": f"c{k}", "track": f"t_v{k + 1}", "media": f"m_{names[k]}", "start": 10 * k, "in": 0,
                   "out": 60 - 10 * k, **({"transform": {"x": 0.2 * k, "y": 0.5, "scale": 0.4}} if k else {})}
                  for k in range(5)]
    return d


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class RenderKeepsThePlan(unittest.TestCase):
    """render() starts segments ahead only within the plan, and the pictures never depend on the budget."""

    def run_with(self, budget):
        live, peak, pics = [0], [0], hashlib.md5()
        real_seg, real_read = R._Seg, R._read_full

        class Seg(real_seg):
            def __init__(self, *a, **kw):
                super().__init__(*a, **kw)
                live[0] += 1
                peak[0] = max(peak[0], live[0])

            def kill(self):
                live[0] -= 1
                super().kill()

        def read(f, mv):
            got = real_read(f, mv)
            if got == len(mv):
                pics.update(mv)
            return got

        tmp = S.scratch()
        with mock.patch.object(R, "_Seg", Seg), mock.patch.object(R, "_read_full", read), \
                mock.patch.object(R, "memory_budget", lambda: budget), mock.patch.object(R, "AHEAD", 4):
            r = R.render(staggered_doc(), S.media(), tmp, name="m", preset="final")
        self.assertEqual(live[0], 0)  # every segment process was ended
        self.assertEqual(S.count_frames(r["path"]), (60, "30/1"))
        return r, peak[0], pics.hexdigest()

    def test_a_tight_budget_runs_one_segment_at_a_time_with_the_same_pictures(self):
        roomy, roomy_peak, roomy_pics = self.run_with(8192 * MB)
        tight, tight_peak, tight_pics = self.run_with(40 * MB)  # below every estimate: nothing runs ahead
        self.assertEqual(roomy["segments"], 5)
        self.assertGreater(roomy_peak, 1)
        self.assertEqual(tight_peak, 1)
        self.assertEqual(tight["memory"].seg_threads, [1] * 5)
        self.assertEqual(tight["memory"].enc_threads, min(2, max(1, R.cpu_count() * 3 // 2)))
        self.assertEqual(tight_pics, roomy_pics)  # the composited frames, bit for bit


if __name__ == "__main__":
    unittest.main()
