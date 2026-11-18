"""cutrender/doc.py: the orb-cut/1 rules (ported from orb tests/test_cut_doc.py; the live/cloud parts are
not vendored). fixtures/cut-docs.json is Studio's shared fixture (orb app/tests/fixtures @ e9a7357)."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tests import support  # noqa: E402,F401 - puts renderer/ on sys.path

from cutrender import doc as D  # noqa: E402
from cutrender.errors import OrbError  # noqa: E402

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "cut-docs.json"


def base():
    d = D.default_doc()
    d["clips"] = [
        {"id": "c_a", "track": "t_v1", "media": "m_1", "start": 0, "in": 0, "out": 90},
        {"id": "c_b", "track": "t_v1", "media": "m_2", "start": 80, "in": 0, "out": 60,
         "transition_in": {"kind": "crossfade", "frames": 10}},
        {"id": "c_t", "track": "t_o1", "media": None, "start": 10, "in": 0, "out": 30,
         "generator": {"kind": "title", "text": "Hi"}},
    ]
    d["scenes"] = [{"id": "s_1", "name": "One", "start": 0, "end": 60},
                   {"id": "s_2", "name": "Two", "start": 60, "end": 100},
                   {"id": "s_3", "name": "Three", "start": 120, "end": 140}]
    d["chapters"] = [{"id": "ch_1", "name": "Act 1", "scenes": ["s_1", "s_2"]},
                     {"id": "ch_2", "name": "Act 2", "scenes": ["s_3"]}]
    d["markers"] = [{"id": "k_1", "frame": 12, "name": "beat"}]
    return d


RULES = [
    (lambda d: d.update(schema="orb-cut/2"), "doc.schema"),
    (lambda d: d.update(fps=0), "doc.fps"),
    (lambda d: d.update(width=1.5), "doc.width"),
    (lambda d: d["clips"][0].update(start=1.0), "must be an integer frame"),
    (lambda d: d["clips"][0].update(start=True), "must be an integer frame"),
    (lambda d: d["clips"][0].update(out=0), "must be greater than in"),
    (lambda d: d["clips"][0].update(track="t_nope"), "is not a track"),
    (lambda d: d["clips"][1].update(id="c_a"), "used twice"),
    (lambda d: d["clips"][0].update(speed=5), "speed"),
    (lambda d: d["clips"][0].update(opacity=1.5), "opacity"),
    (lambda d: d["clips"][0].update(fit="stretch"), "fit"),
    (lambda d: d["clips"][2].update(generator=None), "needs a generator"),
    (lambda d: d["clips"][2].update(track="t_a1"), "only go on video/overlay"),
    (lambda d: d["clips"][1].update(transition_in=None), "overlaps 'c_a' by 10 frames"),
    (lambda d: d["clips"][1].update(transition_in={"kind": "crossfade", "frames": 5}), "but its transition_in is 5"),
    (lambda d: d["clips"][1].update(transition_in={"kind": "wipe", "frames": 10}), "transition_in.kind"),
    (lambda d: d["clips"][1].update(start=0, transition_in={"kind": "crossfade", "frames": 200}), "can't cover all"),
    (lambda d: d["scenes"][1].update(start=50), "don't overlap"),
    (lambda d: d["scenes"][0].update(end=0), "greater than start"),
    (lambda d: d["chapters"][0].update(scenes=["s_1", "s_3"]), "consecutive"),
    (lambda d: d["chapters"][1].update(scenes=["s_2", "s_3"]), "already in chapter"),
    (lambda d: d["chapters"][0].update(scenes=["s_x"]), "is not a scene"),
    (lambda d: d["chapters"][0].update(scenes=[]), "1 or more"),
    (lambda d: d["markers"][0].update(frame=-1), "markers[0].frame"),
    (lambda d: d.update(clips={}), "must be an array"),
    # cut-lite: clip.transform {x, y, scale}
    (lambda d: d["clips"][0].update(transform=[0.5, 0.5]), "clips[0].transform: must be an object"),
    (lambda d: d["clips"][0].update(transform={"x": 1.2}), "clips[0].transform.x"),
    (lambda d: d["clips"][0].update(transform={"y": -0.1}), "clips[0].transform.y"),
    (lambda d: d["clips"][2].update(transform={"scale": 0.01}), "clips[2].transform.scale"),
    (lambda d: d["clips"][2].update(transform={"scale": 5}), "clips[2].transform.scale"),
    (lambda d: d["clips"][0].update(transform={"x": "0.5"}), "clips[0].transform.x"),
]


class DocRules(unittest.TestCase):
    def test_default_and_base_docs_are_valid(self):
        self.assertEqual(D.problems(D.default_doc()), [])
        self.assertEqual(D.problems(base()), [])
        self.assertEqual([t["name"] for t in D.default_doc()["tracks"]], ["V1", "V2", "Titles", "A1"])

    def test_duration_rounds_half_up_like_javascript(self):
        self.assertEqual(D.clip_frames({"start": 0, "in": 0, "out": 5, "speed": 2.0}), 3)  # 2.5 -> 3
        self.assertEqual(D.clip_frames({"start": 0, "in": 0, "out": 7, "speed": 2.0}), 4)  # 3.5 -> 4
        self.assertEqual(D.clip_frames({"start": 0, "in": 0, "out": 10, "speed": 3.0}), 3)
        self.assertEqual(D.duration(base()), 140)
        d = base()
        d["tracks"][0]["hidden"] = True
        self.assertEqual(D.duration(d), 40)  # only the title is left
        self.assertEqual(D.duration(D.default_doc()), 0)

    def test_rules(self):
        for i, (mutate, needle) in enumerate(RULES):
            with self.subTest(i=i, needle=needle):
                d = base()
                mutate(d)
                p = D.problems(d)
                self.assertTrue(p, "expected a problem")
                self.assertTrue(any(needle in x for x in p), p)

    def test_transform_rule_and_defaults(self):
        """cut-lite: transform is optional (absent or null = full frame), each key optional, other keys kept."""
        d = base()
        d["clips"][0]["transform"] = {"x": 0.9, "y": 0.1, "scale": 0.15, "rotation": 0}
        d["clips"][1]["transform"] = None
        d["clips"][2]["transform"] = {"scale": 4}
        self.assertEqual(D.problems(d), [])
        self.assertEqual(D.transform_of(d["clips"][0]), (0.9, 0.1, 0.15))
        self.assertIsNone(D.transform_of(d["clips"][1]))
        self.assertEqual(D.transform_of(d["clips"][2]), (0.5, 0.5, 4.0))
        self.assertEqual(D.transform_of({"transform": {}}), (0.5, 0.5, 1.0))
        self.assertIsNone(D.transform_of({}))
        self.assertEqual(D.normalized(d)["clips"][0]["transform"]["rotation"], 0)  # kept as written

    def test_unknown_keys_and_gaps_are_fine(self):
        d = base()
        d["ext"] = {"future": {"x": 1}}
        d["clips"][0]["ext"] = {"keyframes": []}
        d["clips"][0]["whatever"] = 3
        d["scenes"].append({"id": "s_4", "start": 500, "end": 501})
        self.assertEqual(D.problems(d), [])
        self.assertIs(D.validate(d), d)  # never rewritten

    def test_size_cap(self):
        d = base()
        d["ext"] = {"blob": "x" * (D.MAX_DOC_BYTES + 10)}
        with self.assertRaises(D.DocError) as e:
            D.validate(d)
        self.assertIn("limit is", str(e.exception))

    def test_doc_error_is_an_orb_error_with_all_problems(self):
        d = base()
        d["fps"] = -1
        d["clips"][0]["out"] = 0
        with self.assertRaises(OrbError) as e:
            D.validate(d)
        self.assertEqual(len(e.exception.problems), 2)

    def test_chapter_lookup_and_range(self):
        d = base()
        self.assertEqual(D.find_chapter(d, "ch_2")["name"], "Act 2")
        self.assertEqual(D.find_chapter(d, "act 1")["id"], "ch_1")
        self.assertEqual(D.find_chapter(d, "2")["id"], "ch_2")
        self.assertIsNone(D.find_chapter(d, "nope"))
        self.assertEqual(D.chapter_range(d, d["chapters"][0]), (0, 100))

    def test_colors(self):
        self.assertEqual(D.parse_color("#fff"), (255, 255, 255, 1.0))
        self.assertEqual(D.parse_color("#FF7212"), (255, 114, 18, 1.0))
        r, g, b, a = D.parse_color("rgba(0,0,0,.5)")
        self.assertEqual(((r, g, b), a), ((0, 0, 0), 0.5))
        self.assertAlmostEqual(D.parse_color("#00000080")[3], 128 / 255)
        self.assertIsNone(D.parse_color("nonsense", default=None))
        with self.assertRaises(ValueError):
            D.parse_color("nonsense")

    def test_timecode(self):
        self.assertEqual(D.timecode(0, 30), "0:00.00")
        self.assertEqual(D.timecode(1234, 30), "0:41.04")
        self.assertEqual(D.timecode(30 * 3600 + 15, 30), "1:00:00.15")

    def test_normalized_fills_defaults_and_keeps_unknown_keys(self):
        d = base()
        d["clips"][0]["whatever"] = 1
        n = D.normalized(d)
        c = n["clips"][0]
        self.assertEqual((c["speed"], c["volume"], c["opacity"], c["fit"], c["fade_in"], c["fade_out"]),
                         (1.0, 1.0, 1.0, "contain", 0, 0))
        self.assertEqual(c["whatever"], 1)
        self.assertNotIn("speed", d["clips"][0])  # a copy

    def test_shared_fixture_verdicts(self):
        """Studio's validateDoc is held to these verdicts by orb's app tests: doc.py must agree."""
        cases = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]
        self.assertGreater(len(cases), 40)
        for c in cases:
            with self.subTest(case=c["name"]):
                self.assertEqual(D.problems(c["doc"]) == [], c["valid"], D.problems(c["doc"]))


if __name__ == "__main__":
    unittest.main()
