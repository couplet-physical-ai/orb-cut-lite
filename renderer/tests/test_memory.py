"""cutrender/render.py's memory budget (cut-lite): the estimates, memory_plan, and that render() keeps to the plan.

Unit-level: layers are built by hand with the media facts plan() would read (width, height, pix_fmt, codec), so no
large media is needed; the render checks use the tiny synthetic clips. The estimates' calibration (measured peaks
on ffmpeg 9 / 5.1) is in renderer/README.md (Memory)."""
from __future__ import annotations

import functools
import hashlib
import os
import shutil
import subprocess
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
        # measured on Debian trixie's ffmpeg 7.1 with nothing queued in front of x264 (MiB, renderer/README.md)
        for w, h, x264, t, la, got in ((3840, 2160, "medium", 1, 10, 624), (3840, 2160, "medium", 1, 15, 742),
                                       (3840, 2160, "medium", 1, 30, 1090), (3840, 2160, "medium", 2, 15, 888),
                                       (3840, 2160, "medium", 2, 30, 1235), (3840, 2160, "medium", 3, 30, 1313),
                                       (3840, 2160, "slow", 1, 30, 1144), (3840, 2160, "slow", 2, 30, 1277),
                                       (1920, 1080, "medium", 1, 15, 231), (1920, 1080, "medium", 3, 40, 440),
                                       (960, 540, "veryfast", 3, 10, 107)):
            est = R.encoder_bytes(w, h, t, la, x264, queued=0) / MB
            self.assertAlmostEqual(est, got, delta=0.06 * got, msg=(w, x264, t, la))
        # what ffmpeg 7.x queues in front of x264 when nothing holds it back: 2 threads, 30, 3840x2160 -> 1560
        self.assertAlmostEqual(R.encoder_bytes(3840, 2160, 2, 30, queued=R.ENC_QUEUED) / MB, 1560, delta=0.06 * 1560)
        # each look-ahead frame of a 4K picture: about 23 MiB
        self.assertAlmostEqual((R.encoder_bytes(3840, 2160, 1, 31) - R.encoder_bytes(3840, 2160, 1, 30)) / MB, 23,
                               delta=1)

    def test_flow_slack(self):
        self.assertEqual((R.flow_slack(3840, 2160), R.flow_slack(1920, 1080), R.flow_slack(160, 90), R.flow_slack(7680, 4320)),
                         (4, 11, 32, 4))

    def test_x264_delay(self):
        # x264's i_delay (encoder.c) + 1 for ffmpeg's wrapper: the look-ahead (b-adapt 2: at least 4x the B-frames),
        # frame threads - 1, the threaded look-ahead's B-frames + 1
        self.assertEqual(R.x264_delay("medium", 1, 40), 41)
        self.assertEqual(R.x264_delay("medium", 3, 40), 40 + 2 + 4 + 1)
        self.assertEqual(R.x264_delay("veryfast", 2, 10), 10 + 1 + 4 + 1)
        self.assertEqual(R.x264_delay("slow", 1, 10), 12 + 1)  # b-adapt 2 decides 12 frames ahead
        self.assertEqual(R.x264_delay("slow", 1, 50), 51)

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
            p = R.memory_plan(ctx, segs, "final", budget=900 * MB, cpus=cpus, room=None)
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
        p = R.memory_plan(ctx, segs, "final", budget=900 * MB, cpus=2, room=None)
        self.assertEqual((p.enc_threads, p.lookahead), (3, None))  # x264's own: 1.5 a core, the preset's lookahead
        self.assertEqual(p.seg_threads, [2, 2])
        self.assertLessEqual(sum(p.seg_bytes), p.seg_budget)  # the next one starts while the first streams
        big = R.memory_plan(ctx, segs, "final", budget=8192 * MB, cpus=12, room=None)
        self.assertEqual((big.enc_threads, big.lookahead, big.seg_threads), (18, None, [4, 4]))  # as before the budget

    def test_more_cores_never_mean_more_than_the_budget(self):
        ctx = ctx_for()
        a = layer(CARD, 0, 300)
        segs = R.segments([a], 0, 300)
        for cpus in (1, 2, 4, 12, 64, 256):
            p = R.memory_plan(ctx, segs, "final", budget=900 * MB, cpus=cpus, room=None)
            enc = R.encoder_bytes(1920, 1080, p.enc_threads, p.lookahead or 40)
            self.assertLessEqual(R.PY_MB * MB + 2 * ctx.frame_bytes + enc + max(p.seg_bytes), 900 * MB, cpus)
            self.assertLessEqual(p.enc_threads, max(1, cpus * 3 // 2))
            self.assertLessEqual(p.seg_threads[0], min(R.DEC_THREADS_MAX, cpus))
        self.assertEqual(R.memory_plan(ctx, segs, "final", budget=900 * MB, cpus=1, room=None).enc_threads, 1)

    def test_preview_keeps_its_lookahead(self):
        ctx = ctx_for(960, 540)
        segs = R.segments(the_section(), 129, 259)
        p = R.memory_plan(ctx, segs, "preview", budget=900 * MB, cpus=2, room=None)
        self.assertEqual((p.enc_threads, p.lookahead), (3, None))
        self.assertEqual(R.memory_plan(ctx, segs, "preview", budget=256 * MB, cpus=2, room=None).lookahead, None)  # 10 < GOP


UHD = {"width": 3840, "height": 2160, "pix_fmt": "yuv420p", "codec": "h264"}


def uhd_cut():
    """Cut a9993305's shape: 3840x2160 at 60 fps, full-frame 4K H.264 plates cut together (one layer a segment)."""
    ctx = ctx_for(3840, 2160, 60)
    plates = [layer(UHD, 259 * k, 259 * (k + 1), cid=f"c{k}") for k in range(3)]
    return ctx, R.segments(plates, 0, 259 * 3)


class Plan4K(unittest.TestCase):
    """cut-lite: a 3840x2160 picture. x264 alone needs 624 MiB at 1 thread and lookahead 10 there (1090 at 30): no
    plan fits 900 MB, so the render runs at 1 thread within what the service has left, or is refused."""

    def need(self, ctx, p, preset):
        la = p.lookahead or R.PRESETS[preset]["lookahead"]
        return R.PY_MB * MB + 2 * ctx.frame_bytes + R.encoder_bytes(3840, 2160, p.enc_threads, la,
                                                                      R.PRESETS[preset]["x264"]) + max(p.seg_bytes)

    def test_no_x264_setting_fits_900_mb(self):
        ctx, segs = uhd_cut()
        floor = R.PY_MB * MB + 2 * ctx.frame_bytes + R.encoder_bytes(3840, 2160, 1, 10) + R.segment_bytes(ctx, segs[0][2])
        self.assertGreater(floor, 900 * MB)

    def test_within_the_room_the_service_has(self):
        ctx, segs = uhd_cut()
        gop = R.gop_frames(60, "final")
        for preset in ("final", "master"):
            for cpus in (2, 12):
                # today's server: a 1.86 GiB service, Node holding ~80 MiB, 250 MiB headroom
                p = R.memory_plan(ctx, segs, preset, budget=900 * MB, cpus=cpus, room=1574 * MB)
                self.assertTrue(p.over_budget)
                self.assertEqual(p.enc_threads, 1, (preset, cpus))
                self.assertGreaterEqual(p.lookahead, R.LOOKAHEAD_FLOOR)
                self.assertLess(p.lookahead, gop)  # 4K on 2 GB: a little under the GOP's 30 frames
                self.assertLessEqual(self.need(ctx, p, preset), 1574 * MB)
                self.assertEqual(p.need, self.need(ctx, p, preset))
                # the longest look-ahead that fits: one more frame would not
                one_more = R.encoder_bytes(3840, 2160, 1, p.lookahead + 1, R.PRESETS[preset]["x264"])
                self.assertGreater(R.PY_MB * MB + 2 * ctx.frame_bytes + one_more + max(p.seg_bytes), 1574 * MB)
                self.assertEqual(p.seg_threads, [1, 1, 1])
                self.assertEqual(p.flow_window, R.x264_delay(R.PRESETS[preset]["x264"], 1, p.lookahead) + 4)  # 32 MiB: 4 4K frames at least
            # plenty of room (or a 4 GB server with the same budget): the preset's own look-ahead, still 1 thread
            p = R.memory_plan(ctx, segs, preset, budget=900 * MB, cpus=2, room=3000 * MB)
            self.assertEqual((p.enc_threads, p.lookahead, p.over_budget), (1, None, True))
            # a budget that holds it (ORB_RENDER_MEMORY_MB raised with the server): as at 1080p
            p = R.memory_plan(ctx, segs, preset, budget=4096 * MB, cpus=2, room=None)
            self.assertFalse(p.over_budget)
            self.assertEqual((p.enc_threads, p.lookahead), (3, None))

    def test_refused_when_even_preview_look_ahead_does_not_fit(self):
        ctx, segs = uhd_cut()
        for preset in ("final", "master"):
            with self.assertRaisesRegex(R.OrbError, r"needs about 1\.\d\d GB of memory \(3840x2160 at 60 fps, "
                                        + preset + r": x264 with 1 thread and a 10-frame look-ahead\), more than "
                                        r"this server can give a render now \(about 944 MB\)"):
                R.memory_plan(ctx, segs, preset, budget=900 * MB, cpus=2, room=900 * MB)
            with self.assertRaisesRegex(R.OrbError, r"about 0 MB"):
                R.memory_plan(ctx, segs, preset, budget=900 * MB, cpus=2, room=-50 * MB)  # the service is full

    def test_no_known_limit_runs_at_the_gop(self):
        ctx, segs = uhd_cut()
        p = R.memory_plan(ctx, segs, "final", budget=900 * MB, cpus=2, room=None)  # a Mac: over the budget, as before
        self.assertEqual((p.enc_threads, p.lookahead, p.over_budget), (1, 30, True))

    def test_more_cores_never_mean_more_than_the_room(self):
        ctx, segs = uhd_cut()
        for cpus in (1, 2, 4, 12, 64):
            for room in (1300, 1574, 2000):
                p = R.memory_plan(ctx, segs, "master", budget=900 * MB, cpus=cpus, room=room * MB)
                self.assertLessEqual(p.need, room * MB, (cpus, room))

    def test_1080p_is_unchanged(self):
        ctx = ctx_for(1920, 1080, 60)
        segs = R.segments([layer(CARD, 0, 259, cid="a"), layer(CARD, 259, 518, cid="b")], 0, 518)
        for room in (None, 1574 * MB):
            p = R.memory_plan(ctx, segs, "final", budget=900 * MB, cpus=2, room=room)
            self.assertEqual((p.enc_threads, p.lookahead, p.over_budget), (3, None, False))
            m = R.memory_plan(ctx, segs, "master", budget=900 * MB, cpus=2, room=room)
            self.assertEqual((m.enc_threads, m.lookahead, m.over_budget), (3, None, False))
            self.assertLessEqual(m.need, 900 * MB)


class ServiceRoom(unittest.TestCase):
    """service_room: the service's cgroup limit less what it holds that can't be reclaimed, less the headroom."""

    def tree(self, files):
        root = S.scratch() / "cg"
        for rel, text in files.items():
            f = root / rel
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(text)
        return root

    def room(self, files, platform="linux"):
        root = self.tree(files)
        with mock.patch.object(R, "CGROUP_ROOT", root / "sys"), mock.patch.object(R, "PROC_SELF", root / "proc"), \
                mock.patch.object(R.sys, "platform", platform):
            return R.service_room()

    def test_the_service_limit(self):
        svc = "sys/system.slice/orb-cut-lite.service/"
        files = {"proc/cgroup": "0::/system.slice/orb-cut-lite.service\n",
                 "proc/status": "Name:\tpython3\nRssAnon:\t   20480 kB\n",
                 svc + "memory.max": str(1904 * MB), svc + "memory.high": "max",
                 svc + "memory.current": str(300 * MB),
                 svc + "memory.stat": f"anon {80 * MB}\nfile {200 * MB}\nshmem {10 * MB}\n",
                 "sys/system.slice/memory.max": "max"}
        # used: 300 - 200 file + 10 shmem = 110, less this python's 20 = 90; 1904 - 90 - 250 headroom
        self.assertEqual(self.room(files), (1904 - 90 - R.SERVICE_HEADROOM_MB) * MB)
        files[svc + "memory.high"] = str(1740 * MB)  # the lower of high and max
        self.assertEqual(self.room(files), (1740 - 90 - R.SERVICE_HEADROOM_MB) * MB)
        files["sys/system.slice/memory.max"] = str(1024 * MB)  # a parent's lower limit wins
        self.assertEqual(self.room(files), (1024 - 0 - R.SERVICE_HEADROOM_MB) * MB)  # its own usage files are absent

    def test_no_limit(self):
        self.assertIsNone(self.room({"proc/cgroup": "0::/a\n", "sys/a/memory.max": "max"}))
        self.assertIsNone(self.room({"proc/cgroup": "1:memory:/a\n"}))  # cgroup v1
        self.assertIsNone(self.room({}))
        self.assertIsNone(self.room({"proc/cgroup": "0::/a\n", "sys/a/memory.max": "1000"}, platform="darwin"))
        # a container's own namespace: the limit sits on its root
        self.assertEqual(self.room({"proc/cgroup": "0::/\n", "sys/memory.max": str(2048 * MB),
                                    "sys/memory.current": "0"}), (2048 - R.SERVICE_HEADROOM_MB) * MB)


class EncoderFlow(unittest.TestCase):
    """_EncoderFlow: frames go into the encoder only while fewer than its window are inside it."""

    def test_follow_reads_the_progress(self):
        flow = R._EncoderFlow(5)
        flow.follow(iter([b"frame=0\n", b"fps=0.0\n", b"progress=continue\n", b"frame=7\n", b"frame=bad\n",
                          b"frame=3\n", b"progress=end\n"]))
        self.assertEqual((flow.encoded, flow.alive), (7, False))  # never goes back; ended with the stream

    def test_wait_holds_writes_to_the_window(self):
        flow, cancel = R._EncoderFlow(3), threading.Event()
        flow.wait(2, cancel)  # 2 inside, window 3: at once
        released = threading.Event()

        def writer():
            flow.wait(3, cancel)  # 3 inside: waits for one to come out
            released.set()

        th = threading.Thread(target=writer)
        th.start()
        self.assertFalse(released.wait(0.4))
        flow.follow(iter([b"frame=1\n"]))  # one written out (and the stream ends)
        self.assertTrue(released.wait(2))
        th.join()

    def test_cancel_and_stall(self):
        flow, cancel = R._EncoderFlow(2), threading.Event()
        cancel.set()
        with self.assertRaises(R.Cancelled):
            flow.wait(5, cancel)
        flow = R._EncoderFlow(2, stall_s=0.3)  # nothing ever comes out: the window grows instead of a deadlock
        flow.wait(5, threading.Event())
        self.assertGreaterEqual(flow.window, 6)
        self.assertGreaterEqual(flow.grown, 1)


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class Commands(unittest.TestCase):
    def test_segment_and_encoder_arguments(self):
        ctx = ctx_for(160, 90)
        vid = R.Layer({"id": "v", "start": 0, "in": 0, "out": 30, "speed": 1.0, "fit": "contain", "opacity": 1.0},
                      0, "video", str(S.sources()["red"]), 0, 30, 0, 30, [], {})
        img = R.Layer({"id": "i", "start": 0, "in": 0, "out": 30, "speed": 1.0, "fit": "contain", "opacity": 1.0},
                      1, "image", str(S.sources()["still"]), 0, 30, 0, 30, [], {})
        ctx.pull = True  # ffmpeg 7.x: the video is a movie source decoding with those threads
        graph = Path(next(a for a in R.segment_command(ctx, [vid, img], 10, 20, threads=2)
                          if str(a).endswith(".txt"))).read_text()
        self.assertIn(":dec_threads=2,", graph)
        ctx.pull = False  # other versions: an -i input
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


class PulledSources(unittest.TestCase):
    """ffmpeg 7.x (cut-lite): a segment's videos are `movie` sources in the graph, not -i inputs (7.x decodes -i inputs
    ahead into the graph: 1.9 GB for the 8-layer segment of cut b4fdb6c2). Unit-level: the commands for major 7."""

    def ctx(self, major):
        with mock.patch.object(R, "ffmpeg_major", lambda: major), mock.patch.object(R, "has_filter", lambda n: True):
            return ctx_for(160, 90)

    def test_only_ffmpeg_7_pulls(self):
        self.assertEqual({m: self.ctx(m).pull for m in (0, 5, 6, 7, 8, 9)},
                         {0: False, 5: False, 6: False, 7: True, 8: False, 9: False})
        with mock.patch.object(R, "ffmpeg_major", lambda: 7), mock.patch.object(R, "has_filter", lambda n: False):
            self.assertFalse(ctx_for(160, 90).pull)  # an ffmpeg without the movie filter keeps -i

    def test_the_section_on_7_has_no_video_inputs(self):
        ctx = self.ctx(7)
        sec = the_section()
        for L in sec:
            L.path = f"/media/{L.clip['id']}.mp4"
        still = R.Layer({"id": "i", "start": 207, "in": 0, "out": 52, "speed": 1.0, "fit": "contain", "opacity": 1.0},
                        9, "image", "/media/still.png", 207, 259, 207, 259, [], {})
        src = (0, R.Fraction(1, 15360), 0, ())
        with mock.patch.object(R, "_video_source", lambda p: src):
            cmd = R.segment_command(ctx, [*sec, still], 207, 259, threads=1)
        self.assertEqual(cmd.count("-i"), 1)  # only the still
        self.assertNotIn("-noaccurate_seek", cmd)
        graph = Path(next(a for a in cmd if str(a).endswith(".txt"))).read_text()
        self.assertEqual(graph.count("movie=filename="), 8)
        self.assertIn("movie=filename=/media/card.mp4:si=0:seek_point=2.600000:dec_threads=1,"
                      "tpad=stop=1:stop_mode=clone,setpts=PTS-39936,setpts=PTS/1.0-0.001/TB,", graph)
        self.assertIn("[0:v:0]", graph)  # the still is input 0
        self.assertEqual(graph.count("trim=end_frame="), 8)
        with mock.patch.object(R, "_video_source", lambda p: None):  # ffprobe can't tell: -i as before
            cmd = R.segment_command(ctx, sec, 207, 259, threads=1)
        self.assertEqual(cmd.count("-i"), 8)
        nine = R.segment_command(self.ctx(9), sec, 207, 259, threads=1)
        self.assertEqual(nine.count("-i"), 8)

    def test_the_offset_is_ffmpegs(self):
        """av_rescale_q(ss + start time, 1/1000000, time base): to nearest, halves away from zero."""
        L = layer(CARD)
        for tb, start_us, ss, want in ((R.Fraction(1, 15360), 0, "2.600000", "PTS-39936"),
                                       (R.Fraction(1, 12288), 0, "2.933333", "PTS-36045"),
                                       (R.Fraction(1, 90000), -23220, "2.600000", "PTS-231910"),
                                       (R.Fraction(1, 90000), 0, "0.000150", "PTS-14"),
                                       (R.Fraction(1, 90000), -300, "0.000150", "PTS+14"),
                                       (R.Fraction(1, 30), 0, "0.000000", "PTS+0")):
            with mock.patch.object(R, "_video_source", lambda p, s=(0, tb, start_us, ()): s):
                chain = R._movie_chain(L, ss, None)
            self.assertEqual(chain[-1], f"setpts={want}", (tb, start_us, ss))
            self.assertIn(":dec_threads=0", chain[0])  # no plan: the decoder's own threads

    def test_autorotate_is_ffmpegs(self):
        def sd(m):
            rows = [m[i:i + 3] for i in (0, 3, 6)]
            text = "\n" + "".join(f"{i:08x}: " + "".join(f"{x:11d}" for x in r) + "\n" for i, r in enumerate(rows))
            return [{"side_data_type": "Display Matrix", "displaymatrix": text}]
        one, z, w = 65536, 0, 1 << 30
        # the matrices `-display_rotation R [-display_hflip|-display_vflip]` writes
        cases = {(z, -one, z, one, z, z, z, z, w): ("transpose=cclock",),  # 90
                 (z, -one, z, -one, z, z, z, z, w): ("transpose=clock_flip",),  # 90, hflip
                 (-one, z, z, z, -one, z, z, z, w): ("hflip", "vflip"),  # 180
                 (z, one, z, -one, z, z, z, z, w): ("transpose=clock",),  # 270
                 (one, z, z, z, -one, z, z, z, w): ("vflip",),  # vflip (or 180, hflip)
                 (one, z, z, z, one, z, z, z, w): (),
                 (56755, -32767, z, 32767, 56755, z, z, z, w): ("rotate=330.000000*PI/180",)}  # 30
        for m, want in cases.items():
            self.assertEqual(R._autorotate(sd(list(m))), want, m)
        self.assertEqual(R._autorotate([]), ())
        self.assertIsNone(R._autorotate([{"side_data_type": "Display Matrix", "displaymatrix": "?"}]))

    def test_file_names_are_escaped_twice(self):
        self.assertEqual(R._lavfi_value("/m/a.mp4"), "/m/a.mp4")
        self.assertEqual(R._lavfi_value("/m/o'd d:x,[1];.mp4"), "/m/o\\\\\\'d\\\\\\ d\\\\:x\\,\\[1\\]\\;.mp4")


@functools.lru_cache(maxsize=1)
def pull_sources():
    """Sources that test _movie_chain's sameness: 24 fps with B-frames and a keyframe every 2 s (a seek decodes from
    far before), a file that starts at 0.4 s, a name the graph must escape, display matrices (ffmpeg >= 6)."""
    d = S.scratch("cutrender-pull-")
    pal = S.sources()["pal"]
    out = {"b24": d / "b24.mp4", "late": d / "late.mp4", "odd": d / "o'dd, [x]; y:z.mp4"}
    S.ff("-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=4", "-c:v", "libx264", "-g", "48", "-bf", "2",
         "-pix_fmt", "yuv420p", str(out["b24"]))
    S.ff("-i", str(pal), "-c", "copy", "-output_ts_offset", "0.4", str(out["late"]))
    shutil.copy(pal, out["odd"])
    for name, args in (("r90", ["-display_rotation", "90"]), ("r90h", ["-display_rotation", "90", "-display_hflip"]),
                       ("r180", ["-display_rotation", "180"]), ("r270", ["-display_rotation", "270"]),
                       ("rv", ["-display_vflip"]), ("r30", ["-display_rotation", "30"])):
        try:
            S.ff(*args, "-i", str(pal), "-c", "copy", str(d / f"{name}.mp4"))
            out[name] = d / f"{name}.mp4"
        except subprocess.CalledProcessError:  # ffmpeg 5.1 can't write a display matrix
            out[name] = pal
    return out


@unittest.skipUnless(S.HAVE_FFMPEG and R.has_filter("movie"), "needs ffmpeg with the movie filter")
class PulledSourcesSamePictures(unittest.TestCase):
    """Every segment's frames from `movie` sources (ffmpeg 7.x's path) are those of -i inputs, bit for bit: seeks into
    B-frame GOPs, speed, fades and crossfades, a start time, a source ending inside a segment, rotations, odd names."""

    def test_every_segment(self):
        src = pull_sources()
        d = S.mkdoc([])
        d["tracks"] = [{"id": f"t_v{k}", "kind": "video", "name": f"V{k}", "muted": False, "locked": False,
                        "hidden": False} for k in range(1, 6)]
        small = lambda x, y, s=0.45: {"transform": {"x": x, "y": y, "scale": s}}  # noqa: E731
        d["clips"] = [
            {"id": "a", "track": "t_v1", "media": "m_b24", "start": 0, "in": 31, "out": 111, "fade_out": 10},
            {"id": "b", "track": "t_v1", "media": "m_late", "start": 70, "in": 3, "out": 63,
             "transition_in": {"kind": "crossfade", "frames": 10}},
            {"id": "c", "track": "t_v2", "media": "m_r90h", "start": 10, "in": 2, "out": 47, "speed": 1.5,
             **small(0.3, 0.3)},
            {"id": "d", "track": "t_v3", "media": "m_odd", "start": 20, "in": 40, "out": 100, **small(0.7, 0.3, 0.4)},
            {"id": "e", "track": "t_v4", "media": "m_r30", "start": 25, "in": 7, "out": 40, **small(0.5, 0.7)},
            {"id": "f", "track": "t_v5", "media": "m_still", "start": 30, "in": 0, "out": 20, **small(0.8, 0.8, 0.3)},
            {"id": "g", "track": "t_v2", "media": "m_r90", "start": 60, "in": 11, "out": 50, "speed": 0.75,
             **small(0.3, 0.7)},
            {"id": "h", "track": "t_v3", "media": "m_r180", "start": 90, "in": 0, "out": 30, **small(0.7, 0.7)},
            {"id": "i", "track": "t_v4", "media": "m_r270", "start": 100, "in": 5, "out": 30, "fade_in": 6,
             **small(0.5, 0.5)},
            {"id": "j", "track": "t_v5", "media": "m_rv", "start": 95, "in": 0, "out": 35, "opacity": 0.6},
            # b24 is 4 s (120 frames here): it ends at frame 70, inside this clip and a segment
            {"id": "k", "track": "t_v5", "media": "m_b24", "start": 52, "in": 102, "out": 140, **small(0.2, 0.8)}]
        d = D.normalized(d)
        media = R.media_table(None, {f"m_{k}": v for k, v in {**S.sources(), **src}.items()})
        layers, _ = R.plan(d, media)
        tmp = S.scratch()
        plain, pulled = R._Ctx(d, 160, 90, tmp, None), R._Ctx(d, 160, 90, tmp, None)
        plain.pull, pulled.pull = False, True
        segs = R.segments(layers, 0, D.duration(d))
        self.assertGreater(len(segs), 12)
        for a, b, act in segs:
            if not act:
                continue
            want = subprocess.run(R.segment_command(plain, act, a, b, threads=1), capture_output=True, check=True)
            cmd = R.segment_command(pulled, act, a, b, threads=1)
            self.assertNotIn("-noaccurate_seek", cmd)  # every video is a movie source
            got = subprocess.run(cmd, capture_output=True, check=True)
            self.assertEqual(len(got.stdout), (b - a) * plain.frame_bytes, (a, b))
            self.assertEqual(hashlib.md5(got.stdout).hexdigest(), hashlib.md5(want.stdout).hexdigest(),
                             (a, b, [L.clip["id"] for L in act]))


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
                mock.patch.object(R, "memory_budget", lambda: budget), mock.patch.object(R, "AHEAD", 4), \
                mock.patch.object(R, "service_room", lambda: None):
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
        self.assertEqual(tight["memory"].enc_threads, 1)  # over any budget: 1 x264 thread
        self.assertTrue(tight["memory"].over_budget)
        self.assertEqual(tight_pics, roomy_pics)  # the composited frames, bit for bit

    def test_a_window_smaller_than_x264s_delay_widens_and_keeps_the_pictures(self):
        """The flow control never deadlocks: with a window of 1 (x264 needs 40 frames before it gives one back) the
        writes stall, the window grows, the render finishes with the same pictures."""
        _r, _p, pics = self.run_with(8192 * MB)
        real = R._EncoderFlow
        flows = []

        def tiny(_window):
            flows.append(real(1, stall_s=0.3))
            return flows[-1]

        with mock.patch.object(R, "_EncoderFlow", tiny):
            _r2, _p2, pics2 = self.run_with(8192 * MB)
        self.assertEqual(pics2, pics)
        if R.ffmpeg_major() >= 6:  # 5.1 counts the frames it hands x264, not those it writes: it never waits on x264
            self.assertGreaterEqual(flows[0].grown, 1)


if __name__ == "__main__":
    unittest.main()
