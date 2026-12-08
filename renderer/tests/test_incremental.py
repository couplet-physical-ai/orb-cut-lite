"""cutrender/render.py (cut-lite): incremental export. The picture is encoded in chunks that a chunk cache keeps; a
re-export after a change renders only the chunks the change touches, and the file is the same as a full render.
"""
from __future__ import annotations

import copy
import json
import math
import os
import subprocess
import sys
import threading
import time
import unittest
from fractions import Fraction
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tests import support as S  # noqa: E402

from cutrender import render as R  # noqa: E402
from cutrender.errors import Cancelled, OrbError  # noqa: E402
from cutrender.probe import has_filter  # noqa: E402

FPS = 30  # S.sources() are 30 fps: the chunk grid is 60 frames, a piece under 8 frames joins the next


def can_draw_titles():
    return S.have_pillow() or (S.HAVE_FFMPEG and has_filter("drawtext"))


def overlay(kind, start, length, value):
    """An overlay clip: a title (value: its text) or a half-size solid (value: its colour)."""
    if kind == "title":
        gen = {"kind": "title", "text": value, "align": "lower_third", "style": {"size": 240}}
        return {"id": "o", "track": "t_o1", "media": None, "start": start, "out": length, "generator": gen}
    return {"id": "o", "track": "t_o1", "media": None, "start": start, "out": length,
            "generator": {"kind": "solid", "color": value}, "transform": {"x": 0.5, "y": 0.5, "scale": 0.5}}


def three_shots(kind, start=70, length=30, value=None, shift=0):
    """pal 0-60, red 60-120, blue 120-180 (all moved by `shift`), and an overlay over part of the red shot."""
    value = value or ("HELLO" if kind == "title" else "#00FF00")
    clips = [{"id": "a", "track": "t_v1", "media": "m_pal", "start": shift, "out": 60},
             {"id": "b", "track": "t_v1", "media": "m_red", "start": shift + 60, "out": 60},
             {"id": "c", "track": "t_v1", "media": "m_blue", "start": shift + 120, "out": 60},
             overlay(kind, shift + start, length, value)]
    if shift:
        clips.append({"id": "z", "track": "t_v1", "media": "m_lime", "start": 0, "out": shift})
    return S.mkdoc(clips, bg="#000000")


def psnr(f1, f2):
    """PSNR (dB) of two raw rgb24 frames (inf when equal)."""
    se = sum((a - b) * (a - b) for a, b in zip(f1, f2))
    return math.inf if se == 0 else 10 * math.log10(255 * 255 * len(f1) / se)


def ffprobe_json(path, *what):
    out = subprocess.run([S.FP, "-v", "error", "-select_streams", "v:0", *what, "-of", "json", str(path)],
                         capture_output=True, check=True).stdout
    return json.loads(out)


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg and ffprobe")
class Incremental(unittest.TestCase):
    def setUp(self):
        self.tmp = S.scratch()
        self.cache = self.tmp / "cache"

    def render(self, doc, name, cache=True, **kw):
        kw.setdefault("preset", "final")
        return R.render(doc, S.media(), self.tmp, name=name, chunk_cache=self.cache if cache else None, **kw)

    def assert_same_as_full(self, r, doc, name):
        """r's file has the frames, timestamps and pictures of a full render (no cache) of doc."""
        full = self.render(doc, name + "-full", cache=False)
        self.assertEqual((full["rendered_frames"], full["reused_frames"]), (full["frames"], 0))
        a, b = S.frames(r["path"]), S.frames(full["path"])
        self.assertEqual(len(a[0]), len(b[0]))
        self.assertEqual(len(a[0]), r["frames"])
        worst = min(psnr(x, y) for x, y in zip(a[0], b[0]))
        self.assertGreater(worst, 45)
        pa, pb = S.video_packets(r["path"]), S.video_packets(full["path"])
        self.assertEqual([round(t, 6) for t, _s, _k in pa], [round(t, 6) for t, _s, _k in pb])
        sa, sb = S.streams(r["path"]), S.streams(full["path"])
        self.assertEqual(sa, sb)  # codecs, colour, profile, duration

    def change_one_overlay(self, kind):
        first = self.render(three_shots(kind), "v1")
        self.assertEqual(first["frames"], 180)
        self.assertEqual((first["rendered_frames"], first["reused_frames"]), (180, 0))
        # pal | red | red + overlay | red | blue: [0,60) [60,70) [70,100) [100,120) [120,180)
        self.assertEqual(first["chunks"], 5)
        again = self.render(three_shots(kind), "v1-again")
        self.assertEqual((again["rendered_frames"], again["reused_frames"], again["chunks_reused"]), (0, 180, 5))
        changed = three_shots(kind, value="WORLD" if kind == "title" else "#FF00FF")
        r = self.render(changed, "v2")
        self.assertEqual((r["rendered_frames"], r["reused_frames"]), (30, 150))  # only the overlay's chunk
        self.assert_same_as_full(r, changed, "v2")
        moved = three_shots(kind, start=80, value="WORLD" if kind == "title" else "#FF00FF")
        r = self.render(moved, "v3")
        # [60,80) [80,110) [110,120) are new; the pal and blue shots are reused
        self.assertEqual((r["rendered_frames"], r["reused_frames"]), (60, 120))
        self.assert_same_as_full(r, moved, "v3")

    def test_a_changed_solid_renders_only_its_chunk(self):
        self.change_one_overlay("solid")

    @unittest.skipUnless(can_draw_titles(), "titles need Pillow or an ffmpeg with drawtext")
    def test_a_changed_title_renders_only_its_chunk(self):
        self.change_one_overlay("title")

    def test_moving_shots_along_the_timeline_reuses_them(self):
        """Chunk keys are relative to the chunk's first frame and the grid starts with each shot: a shot that moves
        keeps its chunks."""
        self.render(three_shots("solid"), "before")
        r = self.render(three_shots("solid", shift=30), "after")
        self.assertEqual((r["frames"], r["rendered_frames"], r["reused_frames"]), (210, 30, 180))  # the new lime clip
        self.assert_same_as_full(r, three_shots("solid", shift=30), "after")

    def test_a_damaged_cache_file_is_rendered_again(self):
        doc = three_shots("solid")
        self.render(doc, "one")
        files = sorted(self.cache.glob("*.mp4"), key=lambda p: p.stat().st_size)
        self.assertEqual(len(files), 5)
        victim = files[-1]
        data = victim.read_bytes()
        victim.write_bytes(data[: len(data) // 2])  # cut short
        (self.cache / files[0].name).write_bytes(b"not an mp4")
        data = bytearray(files[1].read_bytes())  # a flipped byte in the picture: its avcC and frame count still fit
        data[len(data) // 3] ^= 0xFF
        files[1].write_bytes(bytes(data))
        r = self.render(doc, "two")
        self.assertEqual(r["chunks_reused"], 2)
        self.assertLess(r["rendered_frames"], 180)
        self.assert_same_as_full(r, doc, "two")
        self.assertEqual(self.render(doc, "three")["rendered_frames"], 0)  # repaired

    def test_media_identity_is_part_of_the_key(self):
        doc = three_shots("solid")
        self.render(doc, "one")
        media = copy.deepcopy(S.media())
        media["m_red"]["sha256"] = "ab" * 32  # the server's content hash: different bytes, same path
        r = R.render(doc, media, self.tmp, name="two", preset="final", chunk_cache=self.cache)
        self.assertEqual(r["rendered_frames"], 60)  # the red shot (with and without the overlay)
        r = R.render(doc, media, self.tmp, name="three", preset="final", chunk_cache=self.cache)
        self.assertEqual(r["rendered_frames"], 0)

    def test_a_fully_cached_export_needs_no_encoder_memory(self):
        """memory_plan runs only for chunks to render: with every chunk cached, a server without the memory for x264
        (a 4K cut while other work runs) still exports; a change then needs it again."""
        doc = three_shots("solid")
        self.render(doc, "one")
        with mock.patch.object(R, "service_room", lambda: 1):
            r = self.render(doc, "two")
            self.assertEqual(r["rendered_frames"], 0)
            with self.assertRaisesRegex(OrbError, "more than this server can give"):
                self.render(three_shots("solid", value="#FF00FF"), "three")

    def test_presets_have_their_own_chunks(self):
        doc = three_shots("solid")
        self.render(doc, "final")
        r = self.render(doc, "preview", preset="preview")
        self.assertEqual(r["reused_frames"], 0)
        self.assertEqual(self.render(doc, "preview2", preset="preview")["reused_frames"], 180)

    def test_progress_never_goes_back_and_counts_reused_frames(self):
        self.render(three_shots("solid"), "one")
        events = []
        self.render(three_shots("solid", value="#123456"), "two", on_progress=lambda *a: events.append(a))
        vids = [f for s, f, _m in events if s == "video"]
        self.assertEqual(vids, sorted(vids))
        self.assertAlmostEqual(vids[0], 150 / 180)  # the reused frames are done from the start
        self.assertEqual(vids[-1], 1.0)

    def test_cached_chunks_whose_headers_disagree_are_settled_by_the_encoder(self):
        """All chunks from the cache, one with other SPS/PPS (a valid file, checksum and all): this render's encoder
        decides which headers are right, the odd one is rendered again, and the file joins cleanly."""
        doc = three_shots("solid")
        self.render(doc, "one")
        first = min(self.cache.glob("*.mp4"), key=lambda p: p.stat().st_mtime_ns)  # [0, 60): the palette shot
        other = self.tmp / "other.mp4"
        S.ff("-f", "lavfi", "-i", f"color=c=gray:s={S.W}x{S.H}:r=30", "-frames:v", "60", "-c:v", "libx264",
             "-profile:v", "main", "-pix_fmt", "yuv420p", str(other))
        key = first.name.split(".")[0]
        first.unlink()
        other.rename(self.cache / f"{key}.{R.file_sha256(other)}.mp4")
        r = self.render(doc, "two")
        self.assertEqual((r["chunks_reused"], r["rendered_frames"]), (4, 60))
        self.assert_same_as_full(r, doc, "two")

    def test_cancel_leaves_nothing_in_the_cache(self):
        stop = threading.Event()
        parts = []
        write = R._RunEncoder.write

        def cancel_mid_chunk(enc, data, cancel):  # 70 frames in: the second chunk's file open, the third's begun
            write(enc, data, cancel)
            if enc.written == 70 and not stop.is_set():
                deadline = time.monotonic() + 10
                while not enc.files() and time.monotonic() < deadline:
                    time.sleep(0.01)
                parts.extend(enc.files())
                stop.set()

        with mock.patch.object(R._RunEncoder, "write", cancel_mid_chunk), \
                self.assertRaisesRegex(OrbError, "cancelled") as cm:
            R.render(three_shots("solid"), S.media(), self.tmp, name="c", preset="final", cancel=stop,
                     chunk_cache=self.cache)
        self.assertIsInstance(cm.exception, Cancelled)
        self.assertTrue(parts)
        self.assertEqual({p.parent for p in parts}, {self.cache.resolve()})  # the encoder wrote into the cache...
        self.assertFalse(any(p.exists() for p in parts))  # ...and its partial chunks are gone
        self.assertEqual([p.name for p in self.cache.iterdir() if not p.name.endswith(".mp4")], [])
        self.assertFalse(list(self.tmp.glob("*.mp4")) or list(self.tmp.glob(".*.part")))

    def test_consecutive_chunks_are_one_encode(self):
        """A first export is one x264 run cut into chunk files; a re-export with two separate chunks missing runs
        two encoders of one chunk each, and its file still equals a full render."""
        made = []
        init = R._RunEncoder.__init__

        def count(enc, cmd, chunks, *a, **kw):
            made.append([(ch.a, ch.b) for ch in chunks])
            init(enc, cmd, chunks, *a, **kw)

        doc = three_shots("solid")
        with mock.patch.object(R._RunEncoder, "__init__", count):
            first = self.render(doc, "one")
        self.assertEqual(made, [[(0, 60), (60, 70), (70, 100), (100, 120), (120, 180)]])
        self.assertEqual((first["chunks"], first["rendered_frames"]), (5, 180))
        self.assertEqual(len(list(self.cache.glob("*.mp4"))), 5)
        self.assertEqual([p.name for p in self.cache.iterdir() if not p.name.endswith(".mp4")], [])
        changed = copy.deepcopy(doc)
        changed["clips"][0]["transform"] = {"scale": 1.1}  # the pal shot [0, 60)
        changed["clips"][2]["transform"] = {"scale": 1.1}  # the blue shot [120, 180)
        made.clear()
        with mock.patch.object(R._RunEncoder, "__init__", count):
            r = self.render(changed, "two")
        self.assertEqual(made, [[(0, 60)], [(120, 180)]])
        self.assertEqual((r["rendered_frames"], r["reused_frames"]), (120, 60))
        self.assert_same_as_full(r, changed, "two")

    def test_a_cache_directory_with_a_percent_sign(self):
        """The segment muxer's file pattern escapes the directory."""
        cache = self.tmp / "100% cache"
        r = R.render(three_shots("solid"), S.media(), self.tmp, name="pct", preset="final", chunk_cache=cache)
        self.assertEqual(r["rendered_frames"], 180)
        self.assertEqual(len(list(cache.glob("*.mp4"))), 5)
        self.assertEqual(S.count_frames(r["path"])[0], 180)

    def test_without_a_cache_nothing_is_kept(self):
        r = self.render(three_shots("solid"), "nocache", cache=False)
        self.assertEqual((r["rendered_frames"], r["chunks"]), (180, 5))
        self.assertFalse(self.cache.exists())

    def test_repeated_chunks_of_one_export_are_not_reused_frames(self):
        """A long slate is three identical chunks, encoded once: still nothing came from an earlier export."""
        doc = S.mkdoc([{"id": "s", "track": "t_v1", "media": None, "start": 0, "out": 180,
                        "generator": {"kind": "solid", "color": "#336699"}}])
        r = self.render(doc, "slate", cache=False)
        self.assertEqual((r["chunks"], r["chunks_reused"], r["reused_frames"], r["rendered_frames"]), (3, 0, 0, 180))
        self.assertEqual(S.count_frames(r["path"])[0], 180)

    def test_a_relative_cache_directory(self):
        cwd = os.getcwd()
        os.chdir(self.tmp)
        try:
            r = R.render(three_shots("solid"), S.media(), self.tmp, name="rel", preset="final", chunk_cache="rel")
        finally:
            os.chdir(cwd)
        self.assertEqual(r["rendered_frames"], 180)
        self.assertEqual(len(list((self.tmp / "rel").glob("*.mp4"))), 5)

    @unittest.skipIf(hasattr(os, "geteuid") and os.geteuid() == 0, "root writes anywhere")
    def test_a_cache_it_cannot_write_is_only_read(self):
        self.render(three_shots("solid"), "one")
        before = sorted(p.name for p in self.cache.iterdir())
        self.cache.chmod(0o555)
        try:
            changed = three_shots("solid", value="#FF00FF")
            r = self.render(changed, "two")
            self.assertEqual((r["rendered_frames"], r["reused_frames"]), (30, 150))
            self.assertEqual(sorted(p.name for p in self.cache.iterdir()), before)
        finally:
            self.cache.chmod(0o755)
        self.assert_same_as_full(r, changed, "two")

    def test_a_chunk_after_its_video_stream_ended_still_holds_the_last_picture(self):
        """A shot whose video ends 1 s in (its audio runs on) holds its last picture to the end. A missing chunk
        past that end is rendered from a segment start before it, not seeked past the end (nothing to hold)."""
        src = self.tmp / "short.mp4"
        S.ff("-f", "lavfi", "-i", f"color=c=red:s={S.W}x{S.H}:r=30:d=1", "-f", "lavfi", "-i",
             "sine=frequency=500:sample_rate=48000:d=5", "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p",
             "-c:a", "aac", str(src))
        media = {**S.media(), "m_short": {"path": str(src)}}
        doc = S.mkdoc([{"id": "a", "track": "t_v1", "media": "m_short", "start": 0, "out": 150}], bg="#000000")
        def render(name, cache=self.cache):
            return R.render(doc, media, self.tmp, name=name, preset="final", chunk_cache=cache)
        first = render("first")
        self.assertEqual((first["chunks"], first["rendered_frames"]), (3, 150))
        files = sorted(self.cache.glob("*.mp4"), key=lambda p: p.stat().st_mtime_ns)
        for p in files[1:]:  # [60, 120) and [120, 150): evicted
            p.unlink()
        again = render("again")
        self.assertEqual((again["rendered_frames"], again["reused_frames"]), (90, 60))
        full = render("full", cache=None)
        a, b = S.frames(again["path"]), S.frames(full["path"])
        self.assertEqual(len(a[0]), 150)
        self.assertGreater(min(psnr(x, y) for x, y in zip(a[0], b[0])), 45)
        self.assertGreater(psnr(a[0][-1], S.frames(first["path"])[0][-1]), 45)  # red to the end, not black

    def test_fractional_frame_rate_timestamps_are_exact(self):
        """The joins add no drift: each frame's timestamp is exactly its index over the frame rate (the concat
        list gives every chunk its exact duration; without it ffmpeg 5.1 drifted by ticks at each join)."""
        for fps, rate in ((30000 / 1001, "30000/1001"), (60, "60/1")):
            doc = three_shots("solid")
            doc["fps"] = fps
            r = self.render(doc, f"rate-{fps:.0f}")
            self.assertEqual(S.count_frames(r["path"]), (180, rate))
            pk = ffprobe_json(r["path"], "-show_entries", "packet=pts,dts:stream=time_base")
            num, den = (int(x) for x in pk["streams"][0]["time_base"].split("/"))
            step = Fraction(den, num) / R.fps_fraction(fps)  # ticks per frame
            pts = sorted(int(p["pts"]) for p in pk["packets"])
            self.assertEqual(pts, [round(i * step) for i in range(180)])
            dts = [int(p["dts"]) for p in pk["packets"]]
            self.assertTrue(all(b > a for a, b in zip(dts, dts[1:])))
            self.assertAlmostEqual(float(S.streams(r["path"])["format"]["duration"]), 180 / fps, delta=0.03)

    def test_chapter_starts_stay_keyframes_inside_a_chunk(self):
        doc = three_shots("solid")
        doc["scenes"] = [{"id": "s1", "name": "A", "start": 0, "end": 63}, {"id": "s2", "name": "B", "start": 63,
                                                                             "end": 180}]
        r = self.render(doc, "scenes")
        keys, _gaps = S.key_gaps(S.video_packets(r["path"]), 6.0)
        self.assertTrue(any(abs(k - 63 / FPS) < 1e-3 for k in keys), keys)  # 3 frames into [60, 70): forced


class Bounds(unittest.TestCase):
    def L(self, vis0, vis1, track=0):
        return R.Layer({"id": f"x{vis0}"}, track, "solid", None, vis0, vis1, vis0, vis1)

    def test_a_long_shot_is_cut_on_a_grid_from_its_start(self):
        a = self.L(10, 300)
        segs = R.segments([a], 0, 300)
        self.assertEqual(R.chunk_bounds(segs, [], 0, 300, 30),
                         [(0, 10), (10, 70), (70, 130), (130, 190), (190, 250), (250, 300)])

    def test_short_pieces_join_the_next_and_the_last_joins_the_one_before(self):
        a = self.L(0, 125)
        segs = R.segments([a], 0, 125)
        self.assertEqual(R.chunk_bounds(segs, [3], 0, 125, 30), [(0, 60), (60, 125)])  # 3 and 120 are too close
        self.assertEqual(R.chunk_bounds(segs, [], 0, 4, 30), [(0, 4)])

    def test_a_cut_inside_a_long_shot_keeps_the_shot_grid(self):
        base, top = self.L(0, 300), self.L(100, 150, track=1)
        segs = R.segments([base, top], 0, 300)
        self.assertEqual(R.chunk_bounds(segs, [], 0, 300, 30),
                         [(0, 60), (60, 100), (100, 120), (120, 150), (150, 180), (180, 240), (240, 300)])

    def test_the_minimum_scales_with_the_frame_rate(self):
        a = self.L(0, 1000)
        segs = R.segments([a], 0, 1000)
        got = R.chunk_bounds(segs, [], 0, 1000, 60)
        self.assertEqual(got[0], (0, 120))
        self.assertTrue(all(b - a_ >= 15 for a_, b in got))

    def test_keys_are_relative_and_cover_the_layers(self):
        common = {"w": 2}
        a, b = self.L(0, 200), self.L(300, 500)
        a.clip.update({"fit": "contain", "opacity": 1, "generator": {"kind": "solid", "color": "#ff0000"}})
        b.clip.update({"fit": "contain", "opacity": 1, "generator": {"kind": "solid", "color": "#ff0000"}})
        segs = R.segments([a, b], 0, 500)
        k1 = R.chunk_key(common, 0, 60, segs, [], {})
        k2 = R.chunk_key(common, 300, 360, segs, [], {})
        self.assertEqual(k1, k2)  # the same content 300 frames later
        self.assertNotEqual(k1, R.chunk_key(common, 200, 260, segs, [], {}))  # the gap
        self.assertNotEqual(k1, R.chunk_key({"w": 4}, 0, 60, segs, [], {}))
        self.assertNotEqual(k1, R.chunk_key(common, 0, 60, segs, [30], {}))  # a forced keyframe inside

    def test_concat_durations_add_up_exactly(self):
        chunks = [R.Chunk(a, b, path=Path(f"/x/{a}.mp4")) for a, b in ((0, 7), (7, 70), (70, 133), (133, 200))]
        text = R.concat_list(chunks, 0, 30000 / 1001)
        us = [int(line.split()[1][:-2]) for line in text.splitlines() if line.startswith("duration")]
        self.assertEqual(sum(us), round(200 * 1001 / 30000 * 1e6))
        self.assertIn("file '/x/0.mp4'", text)
        weird = R.concat_list([R.Chunk(0, 1, path=Path("/x/it's.mp4"))], 0, 30)
        self.assertIn("file '/x/it'\\''s.mp4'", weird)

    def test_mp4_video_info_reads_the_avcc_and_frame_count(self):
        if not S.HAVE_FFMPEG:
            self.skipTest("needs ffmpeg")
        p = S.sources()["red"]
        info = R.mp4_video_info(p)
        self.assertIsNotNone(info)
        self.assertEqual(info[1], 60)
        self.assertEqual(info[0][0], 1)  # avcC version
        tmp = S.scratch()
        (tmp / "junk.mp4").write_bytes(b"\0\0\0\x08free" * 3)
        self.assertIsNone(R.mp4_video_info(tmp / "junk.mp4"))
        self.assertIsNone(R.mp4_video_info(tmp / "missing.mp4"))
        self.assertIsNone(R.mp4_video_info(S.sources()["tone"]))


class Identity(unittest.TestCase):
    def test_sha256_wins_else_path_size_and_mtime(self):
        tmp = S.scratch()
        p = tmp / "a.bin"
        p.write_bytes(b"x")
        self.assertEqual(R.media_identity({"path": str(p), "sha256": "AB" * 32}), "sha256:" + "ab" * 32)
        one = R.media_identity({"path": str(p)})
        os.utime(p, ns=(1, 1))
        self.assertNotEqual(R.media_identity({"path": str(p)}), one)

    def test_the_title_fonts_are_part_of_the_machinery(self):
        ff = R.ffmpeg_exe()
        ident = R.renderer_identity.__wrapped__  # (cached per process: a render is one process)
        base = ident(ff)
        tmp = S.scratch()
        for name in ("InterDisplay-SemiBold.ttf", "InterDisplay-Medium.ttf"):
            (tmp / name).write_bytes(b"another font")
        with mock.patch.dict(os.environ, {"ORB_TITLE_FONT_DIR": str(tmp)}):
            self.assertNotEqual(ident(ff), base)
        self.assertEqual(ident(ff), base)


if __name__ == "__main__":
    unittest.main()
