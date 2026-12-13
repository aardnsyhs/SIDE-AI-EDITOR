"""Reference preset Python mirror + Omni worker parse tests (no GPU)."""

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "worker"))

from scripts.reference_preset import (  # noqa: E402
    build_reference_filter_fragments,
    validate_reference_preset,
)
import reference_analysis as ra  # noqa: E402

BUILTIN = json.loads((ROOT / "config/reference_presets/funny-kuclip.json").read_text())


class TestPresetMirror(unittest.TestCase):
    def test_builtin_validates(self):
        self.assertEqual(validate_reference_preset(BUILTIN), [])

    def test_identity_lock_rejected(self):
        bad = json.loads(json.dumps(BUILTIN))
        bad["identity_lock"]["subtitle_font"] = "Arial"
        self.assertTrue(validate_reference_preset(bad))

    def test_kaggle_backend_accepted(self):
        p = json.loads(json.dumps(BUILTIN))
        p["provenance"] = {"backend": "kaggle-qwen3-omni"}
        self.assertEqual(validate_reference_preset(p), [])

    def test_filter_fragments(self):
        events = [
            {"kind": "flash", "at_sec": 2.0, "duration_sec": 0.12, "opacity": 0.5},
            {"kind": "tint", "at_sec": 4.0, "duration_sec": 0.35,
             "color": "#7dff8a", "opacity": 0.28},
            {"kind": "onomatopoeia", "at_sec": 6.0, "duration_sec": 0.7, "text": "duk"},
            {"kind": "sfx", "at_sec": 6.0, "sfx_kind": "pop"},
            {"kind": "replay", "at_sec": 27.5, "duration_sec": 2.5, "speed": 0.5},
        ]
        frags = build_reference_filter_fragments(events)
        self.assertEqual(len(frags), 3)  # sfx/replay emit no video fragment
        self.assertIn("between(t\\,2.000\\,2.120)", frags[0])
        self.assertIn("colorbalance", frags[1])
        self.assertIn("drawtext=text='duk'", frags[2])

    def test_orchestrator_graph_includes_reference_fragments(self):
        from scripts.render_orchestrator import build_base_filter_graph

        graph = build_base_filter_graph(
            0.5, ass_path="/tmp/x.ass", duration_sec=30,
            reference_events=[{"kind": "flash", "at_sec": 2.0,
                               "duration_sec": 0.12, "opacity": 0.5}],
        )
        self.assertIn("eq=brightness=", graph)
        self.assertLess(graph.index("eq=brightness="), graph.index("ass="))


class TestWorker(unittest.TestCase):
    def test_compact_settings_are_t4_safe(self):
        self.assertEqual(ra.COMPACT["dtype"], "float16")
        self.assertLessEqual(ra.COMPACT["fps"], 1)
        self.assertEqual(ra.COMPACT["max_pixels"], 128 * 28 * 28)
        self.assertLessEqual(ra.COMPACT["max_new_tokens"], 256)
        self.assertTrue(ra.COMPACT["use_audio_in_video"])
        self.assertEqual(ra.CHECKPOINT, "Qwen/Qwen2.5-Omni-7B-AWQ")

    def test_parse_model_preset_strips_identity_and_adds_provenance(self):
        raw = "blah " + json.dumps(BUILTIN) + " trailing"
        preset = ra.parse_model_preset(raw, {"backend": "colab-qwen2.5-omni"})
        self.assertEqual(preset["provenance"]["backend"], "colab-qwen2.5-omni")
        self.assertNotIn("identity_lock", preset)

    def test_parse_rejects_garbage(self):
        with self.assertRaises(ra.ReferenceAnalysisError):
            ra.parse_model_preset("no json here", {})

    def test_notebook_mirror_present(self):
        nb = json.loads((ROOT / "worker/SIDE-AI-EDITOR-Colab-v2.ipynb").read_text())
        src = "".join("".join(c.get("source", [])) for c in nb["cells"])
        self.assertIn("Qwen/Qwen2.5-Omni-7B-AWQ", src)
        self.assertIn("reference_analysis.py", src)


if __name__ == "__main__":
    unittest.main(verbosity=2)
