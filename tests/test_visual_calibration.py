"""
SIDE AI VIDEO EDITOR — Visual Calibration Regression Tests
Verifies Single Source of Truth, configuration compliance, font integrity, and prevents obsolete defaults.
"""

import os
import json
import unittest
import struct
import hashlib
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

class TestVisualCalibration(unittest.TestCase):

    def setUp(self):
        with open(BASE_DIR / "config/typography.json", "r", encoding="utf-8") as f:
            self.typo = json.load(f)
        with open(BASE_DIR / "config/layout.json", "r", encoding="utf-8") as f:
            self.layout = json.load(f)

    def test_authoritative_watermark_configuration(self):
        wm = self.typo.get("watermark", {})
        self.assertEqual(wm.get("font_family"), "Montserrat")
        self.assertEqual(wm.get("font_weight"), 700)
        self.assertEqual(wm.get("font_size_px"), 38)
        self.assertEqual(wm.get("opacity"), 0.90)
        self.assertEqual(wm.get("anchor_y"), 428)
        self.assertFalse(wm.get("shadow", {}).get("enabled", True))

    def test_montserrat_font_asset_integrity(self):
        font_path = BASE_DIR / "public/fonts/Montserrat-Bold.ttf"
        self.assertTrue(font_path.exists(), "Montserrat-Bold.ttf missing in public/fonts/")
        data = font_path.read_bytes()
        
        # Verify valid TTF signature (not HTML)
        self.assertNotIn(b"<!DOCTYPE html>", data[:64], "Montserrat-Bold.ttf is HTML!")
        self.assertIn(data[:4], [b"\x00\x01\x00\x00", b"OTTO", b"true", b"typ1"], "Invalid font signature")
        
        # Verify SHA-256
        h = hashlib.sha256(data).hexdigest()
        self.assertEqual(h, "9cb7dc18ee6175ab86bea008eb7aff1992ea7b06933964d5e2e864090206c20a")
        
        # Verify OS/2 weight class 700
        num_tables = struct.unpack(">H", data[4:6])[0]
        weight_class = None
        for i in range(num_tables):
            off = 12 + i * 16
            tag = data[off:off+4]
            offset = struct.unpack(">I", data[off+8:off+12])[0]
            if tag == b"OS/2":
                weight_class = struct.unpack(">H", data[offset+4:offset+6])[0]
                break
        self.assertEqual(weight_class, 700, f"Expected weight class 700, got {weight_class}")

    def test_authoritative_subtitle_configuration(self):
        sub = self.typo.get("subtitles", {})
        self.assertEqual(sub.get("font_family"), "Bungee Regular")
        self.assertEqual(sub.get("font_size_px"), 54)
        self.assertEqual(sub.get("stroke_width_px"), 6.0)
        self.assertEqual(sub.get("anchor_y"), 1562)
        
        # Directional shadow configuration
        shadow = sub.get("shadow", {})
        self.assertTrue(shadow.get("enabled", False), "Subtitle directional shadow should be enabled")
        self.assertEqual(shadow.get("offset_x_px"), 3)
        self.assertEqual(shadow.get("offset_y_px"), 3)
        self.assertEqual(shadow.get("blur_px"), 4)
        self.assertEqual(shadow.get("color"), "rgba(0, 0, 0, 0.70)")

    def test_subtitle_paint_order_enforced(self):
        with open(BASE_DIR / "src/components/Subtitle.tsx", "r", encoding="utf-8") as f:
            sub_code = f.read()
        self.assertIn('paintOrder: "stroke fill"', sub_code, "Subtitle.tsx must enforce paintOrder: 'stroke fill'")

    def test_authoritative_layout_configuration(self):
        canvas = self.layout.get("canvas", {})
        self.assertEqual(canvas.get("width"), 1080)
        self.assertEqual(canvas.get("height"), 1920)
        self.assertEqual(canvas.get("fps"), 60)

        tb = self.layout.get("bands", {}).get("top_blur", {})
        self.assertEqual(tb.get("filter_type"), "gblur")
        self.assertEqual(tb.get("blur_sigma"), 12)
        self.assertEqual(tb.get("brightness_offset"), -0.02)

        cs = self.layout.get("bands", {}).get("center_sharp", {})
        self.assertEqual(cs.get("width"), 1080)
        self.assertEqual(cs.get("height"), 1000)
        self.assertEqual(cs.get("y_start"), 460)

    def test_no_obsolete_defaults_in_pipeline(self):
        with open(BASE_DIR / "scripts/qsv_pipeline.py", "r", encoding="utf-8") as f:
            qsv_code = f.read()
        self.assertNotIn("boxblur=25:25", qsv_code, "Obsolete BoxBlur 25 found in qsv_pipeline.py")
        self.assertNotIn("brightness=-0.15", qsv_code, "Obsolete brightness -0.15 found in qsv_pipeline.py")

    def test_qsv_pipeline_command_generation(self):
        import sys
        sys.path.insert(0, str(BASE_DIR / "scripts"))
        from qsv_pipeline import build_qsv_command

        cmd = build_qsv_command("test_in.mp4", "test_out.mp4")
        cmd_str = " ".join(cmd)
        self.assertIn("gblur=sigma=12", cmd_str)
        self.assertIn("eq=brightness=-0.02", cmd_str)
        self.assertIn("overlay=0:460", cmd_str)

if __name__ == '__main__':
    unittest.main()
