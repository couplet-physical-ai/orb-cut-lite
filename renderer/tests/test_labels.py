"""cut-lite (POLISH item 11): the storyboard's label strips wrap to two lines.

`wrap` / `label_lines` (pure, with a character-count predicate standing in for a font), the spec's
`lines` and `short`, and the drawn strips: Pillow and ffmpeg drawtext each put a long label on two
lines and a short one on one centred line.
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tests import support as S  # noqa: E402

from cutrender import labels as L  # noqa: E402
from cutrender.errors import OrbError  # noqa: E402
from cutrender.probe import has_filter  # noqa: E402

LONG = "0:06;22 · “sunrise.mp4” -> “layout-robot.mp4” (crossfade)"
SHORT = "0:06;22 · “sunrise” -> “layout-robot” (crossfade)"


def chars(n):
    """a line fits when it has at most n characters"""
    return lambda s: len(s) <= n


class WrapTest(unittest.TestCase):
    def test_fits_one_line_as_is(self):
        self.assertEqual(L.wrap(LONG, chars(80)), [LONG])
        self.assertEqual(L.wrap("  0:02   ·  “Intro”  ", chars(80)), ["0:02 · “Intro”"])  # whitespace collapsed
        self.assertEqual(L.wrap("", chars(10)), [""])

    def test_prefers_a_break_before_the_arrow(self):
        # the greedy fill would be "0:06;22 · “sunrise.mp4” -> “layout-robot.mp4”" / "(crossfade)"
        self.assertEqual(L.wrap(LONG, chars(46)), ["0:06;22 · “sunrise.mp4”", "-> “layout-robot.mp4” (crossfade)"])
        self.assertEqual(L.wrap(SHORT, chars(30)), ["0:06;22 · “sunrise”", "-> “layout-robot” (crossfade)"])

    def test_prefers_a_break_after_the_dot(self):
        name = "0:02 · “A very long clip name with many words in it here”"
        self.assertEqual(L.wrap(name, chars(50)), ["0:02 ·", "“A very long clip name with many words in it here”"])

    def test_greedy_when_no_preferred_break_lets_the_rest_fit(self):
        # before "->" would leave 33 characters for line 2
        self.assertEqual(L.wrap(LONG, chars(30)), ["0:06;22 · “sunrise.mp4” ->", "“layout-robot.mp4” (crossfade)"])
        self.assertEqual(L.wrap("one two three four five six", chars(14)), ["one two three", "four five six"])

    def test_too_long_for_two_lines_ends_line_two_with_an_ellipsis(self):
        got = L.wrap(LONG, chars(24))
        self.assertEqual(got, ["0:06;22 · “sunrise.mp4”", "-> “layout-robot.mp4” (…"])
        self.assertTrue(all(len(x) <= 24 for x in got))
        # cut, it still never ends a line on "->" when another break will do
        self.assertEqual(L.wrap(SHORT, chars(24)), ["0:06;22 · “sunrise”", "-> “layout-robot” (cros…"])
        self.assertEqual(L.wrap("one two three four five six seven", chars(10), 3), ["one two", "three four", "five six…"])

    def test_breaks_a_word_only_when_it_is_wider_than_a_line(self):
        self.assertEqual(L.wrap("supercalifragilistic word", chars(10)), ["supercalif", "ragilisti…"])
        self.assertEqual(L.wrap("0:01 · “abcdefghijklmnop”", chars(12)), ["0:01 ·", "“abcdefghij…"])

    def test_one_line_only_cuts(self):
        self.assertEqual(L.wrap(LONG, chars(20), 1), ["0:06;22 · “sunrise.…"])

    def test_label_lines_uses_the_short_form_only_when_the_label_is_long(self):
        self.assertEqual(L.label_lines(LONG, SHORT, chars(80), 2), [LONG])  # fits: extensions kept
        self.assertEqual(L.label_lines(LONG, SHORT, chars(50), 2), [SHORT])  # too long: short, one line
        self.assertEqual(L.label_lines(LONG, SHORT, chars(30), 2), ["0:06;22 · “sunrise”", "-> “layout-robot” (crossfade)"])
        self.assertEqual(L.label_lines(LONG, None, chars(46), 2), ["0:06;22 · “sunrise.mp4”", "-> “layout-robot.mp4” (crossfade)"])


class SpecTest(unittest.TestCase):
    def spec(self, **kw):
        raw = {"width": 320, "height": 44, "size": 14.4, "labels": [{"text": "a", "out": "/tmp/x.png"}], **kw}
        return L._spec(raw)

    def test_fit_lines(self):
        self.assertEqual(L.fit_lines(28, 14), 1)  # the old one-line strip
        self.assertEqual(L.fit_lines(44, 14.4), 2)  # server/render/storyboard.ts labelStrip(320)
        self.assertEqual(L.fit_lines(34, 11), 2)
        self.assertEqual(L.fit_lines(68, 22), 2)
        self.assertEqual(L.fit_lines(500, 10), L.MAX_LINES)

    def test_lines_default_to_what_fits_and_are_capped_by_it(self):
        self.assertEqual(self.spec()[3], 2)
        self.assertEqual(self.spec(lines=1)[3], 1)
        self.assertEqual(self.spec(lines=3)[3], 2)  # only two fit 44 px
        self.assertEqual(self.spec(height=28, size=14, lines=2)[3], 1)
        with self.assertRaises(OrbError):
            self.spec(lines="two")

    def test_short_is_optional(self):
        items = L._spec({"width": 320, "height": 44, "size": 14, "labels": [
            {"text": LONG, "short": SHORT, "out": "/tmp/a.png"}, {"text": "b", "out": "/tmp/b.png"},
            {"text": "c", "short": " ", "out": "/tmp/c.png"}]})[-1]
        self.assertEqual([(t, s) for t, s, _ in items], [(LONG, SHORT), ("b", None), ("c", None)])


def ink(path, x0, x1):
    """(first, last) pixel rows of a strip with light text between columns x0..x1 (None: no text)"""
    (data,), w, h = S.frames(path)
    rows = [y for y in range(h) if any(max(data[(y * w + x) * 3:(y * w + x) * 3 + 3]) > 120 for x in range(x0, x1))]
    return (rows[0], rows[-1]) if rows else None


@unittest.skipUnless(S.HAVE_FFMPEG, "needs ffmpeg")
class DrawTest(unittest.TestCase):
    """A 200 px strip (11 px text, 34 px high: labelStrip(200)): the long label on two lines, a short one on one."""

    W, H, SIZE = 200, 34, 11

    def draw(self, tag):
        tmp = S.scratch()
        outs = [tmp / f"{tag}_{i}.png" for i in range(2)]
        done = L.draw_labels({"width": self.W, "height": self.H, "size": self.SIZE, "lines": 2,
                              "bg": "#1B1E24", "color": "#E6E8EB",
                              "labels": [{"text": LONG, "short": SHORT, "out": str(outs[0])},
                                         {"text": "0:03;10 · “Arrival”", "out": str(outs[1])}]})
        self.assertEqual((done["labels"], done["width"], done["height"], done["lines"]), (2, self.W, self.H, 2))
        return done, outs

    def check(self, outs):
        for p in outs:
            _, w, h = S.frames(p)
            self.assertEqual((w, h), (self.W, self.H))
        two, one = ink(outs[0], 0, self.W), ink(outs[1], 0, self.W)
        self.assertIsNotNone(two)
        self.assertIsNotNone(one)
        self.assertGreater(two[1] - two[0], 1.5 * self.SIZE, two)  # two lines of text
        self.assertLess(one[1] - one[0], 1.2 * self.SIZE, one)  # one line ...
        self.assertLess(abs((one[0] + one[1]) / 2 - self.H / 2), self.SIZE * 0.4, one)  # ... centred
        self.assertTrue(two[0] > 0 and two[1] < self.H - 1, two)  # inside the strip
        # nothing but the band in the right margin
        self.assertIsNone(ink(outs[1], self.W - 4, self.W))

    @unittest.skipUnless(S.have_pillow(), "Pillow is not installed")
    def test_pillow(self):
        done, outs = self.draw("pillow")
        self.assertEqual(done["drawn_with"], "pillow")
        self.check(outs)

    @unittest.skipUnless(S.HAVE_FFMPEG and has_filter("drawtext"), "this ffmpeg has no drawtext")
    def test_drawtext(self):
        with mock.patch.object(L, "have_pillow", lambda: False):
            done, outs = self.draw("drawtext")
        self.assertEqual(done["drawn_with"], "drawtext")
        self.check(outs)
        self.assertEqual(sorted(p.name for p in outs[0].parent.iterdir()), sorted(p.name for p in outs))  # no text files left


if __name__ == "__main__":
    unittest.main()
