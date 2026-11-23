"""
Synthetic-only and deterministic tests for Phase 4 Forensic Analyzers.
Tests:
  - MaskManager (TASK-ANL-03)
  - TypographyAnalyzer (TASK-ANL-01)
  - ShadowAnalyzer (TASK-ANL-02)
  - BlurAnalyzer (TASK-ANL-03)
  - SeamAnalyzer (TASK-ANL-04)
"""

import sys
import unittest
import numpy as np
import cv2
from pathlib import Path

# Ensure project root is in sys.path
ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.forensics.mask_manager import MaskManager, ROI
from scripts.forensics.typography_analyzer import TypographyAnalyzer, BoundingBox
from scripts.forensics.shadow_analyzer import ShadowAnalyzer
from scripts.forensics.blur_analyzer import BlurAnalyzer
from scripts.forensics.seam_analyzer import SeamAnalyzer, SeamMechanism


class TestMaskManager(unittest.TestCase):
    """Tests for MaskManager ROI definitions and dilation sensitivity sweeps."""

    def setUp(self):
        self.mgr = MaskManager(canvas_width=1080, canvas_height=1920)

    def test_default_rois_exist(self):
        expected_rois = ["watermark", "subtitle", "top_blur", "center_sharp", "bottom_blur"]
        for name in expected_rois:
            roi = self.mgr.get_roi(name)
            self.assertIsNotNone(roi, f"ROI {name} must exist")
            self.assertGreater(roi.width, 0)
            self.assertGreater(roi.height, 0)

    def test_roi_dimensions(self):
        top_blur = self.mgr.get_roi("top_blur")
        self.assertEqual(top_blur.y_min, 0)
        self.assertEqual(top_blur.y_max, 460)

        center = self.mgr.get_roi("center_sharp")
        self.assertEqual(center.y_min, 460)
        self.assertEqual(center.y_max, 1460)

        bottom_blur = self.mgr.get_roi("bottom_blur")
        self.assertEqual(bottom_blur.y_min, 1460)
        self.assertEqual(bottom_blur.y_max, 1920)

    def test_create_dilation_mask(self):
        roi = ROI(name="test", x_min=50, y_min=50, x_max=100, y_max=100)
        mask = self.mgr.create_dilation_mask(roi, radius=6)
        self.assertEqual(mask.shape, (1920, 1080))
        self.assertGreater(np.sum(mask > 0), roi.area)

    def test_sweep_dilation_radius_stabilization(self):
        masks = self.mgr.sweep_dilation_radius("watermark", min_radius=6, max_radius=20, step=2)
        self.assertGreater(len(masks), 2)
        # Verify stabilization is achieved
        stabilized = any(m.is_stabilized for m in masks)
        self.assertTrue(stabilized, "Dilation sweep should stabilize as annular rate flattens")


class TestTypographyAnalyzer(unittest.TestCase):
    """Tests for TypographyAnalyzer EDT stem width, skeleton thinning, and stroke measurement."""

    def setUp(self):
        self.analyzer = TypographyAnalyzer()

    def test_bounding_box_properties(self):
        bbox = BoundingBox(x_min=10, y_min=20, x_max=60, y_max=80)
        self.assertEqual(bbox.width, 50)
        self.assertEqual(bbox.height, 60)
        self.assertEqual(bbox.area, 3000)
        self.assertEqual(bbox.center, (35.0, 50.0))

    def test_binarize_text(self):
        lum = np.zeros((100, 100), dtype=np.float32)
        lum[30:70, 30:70] = 200.0  # text block
        binary = self.analyzer.binarize_text(lum, threshold=0.5)
        self.assertEqual(binary[50, 50], 255)
        self.assertEqual(binary[10, 10], 0)

    def test_compute_stem_width_edt(self):
        # Create a synthetic vertical stroke of width 12px
        binary = np.zeros((100, 100), dtype=np.uint8)
        binary[20:80, 44:56] = 255  # width = 12px (44 to 56)
        bbox = BoundingBox(x_min=40, y_min=15, x_max=60, y_max=85)
        stem_width = self.analyzer.compute_stem_width_edt(binary, bbox)
        self.assertIsNotNone(stem_width)
        # Expected distance field maximum is half-width (6px), reported stem is 2 * 6 = 12px
        self.assertAlmostEqual(stem_width, 12.0, delta=2.0)

    def test_zhang_suen_thinning_and_skeleton(self):
        binary = np.zeros((50, 50), dtype=np.uint8)
        binary[10:40, 20:30] = 255  # 10px wide rectangle
        skeleton = self.analyzer.zhang_suen_thinning(binary)
        self.assertGreater(np.sum(skeleton > 0), 0)
        # Skeleton should be substantially thinner than original 10px bar
        skel_width_cols = np.sum(skeleton > 0, axis=1)
        active_rows = skel_width_cols[skel_width_cols > 0]
        self.assertTrue(np.all(active_rows <= 2))

    def test_measure_stroke_thickness(self):
        # Create synthetic stroked glyph:
        # Inner fill: 200 luminance (white/yellow) from x=40..60, y=40..60
        # Outer stroke: 20 luminance (black) with 3px width on all sides (x=37..63, y=37..63)
        # Background: 100 luminance (ambient gray)
        rgb = np.full((100, 100, 3), 100, dtype=np.uint8)
        # Black stroke 3px around fill
        rgb[37:64, 37:64] = 20
        # White fill
        rgb[40:61, 40:61] = 220
        bbox = BoundingBox(x_min=35, y_min=35, x_max=65, y_max=65)
        res = self.analyzer.measure_stroke_thickness(rgb, bbox)
        self.assertIsNotNone(res)
        self.assertAlmostEqual(res["median_px"], 3.0, delta=1.0)
        self.assertEqual(res["mode_px"], 3.0)

    def test_mask_iou(self):
        mask_a = np.zeros((50, 50), dtype=np.uint8)
        mask_b = np.zeros((50, 50), dtype=np.uint8)
        mask_a[10:30, 10:30] = 255  # 400 pixels
        mask_b[10:30, 20:40] = 255  # 400 pixels, overlap 200 pixels
        iou = self.analyzer.mask_iou(mask_a, mask_b)
        self.assertIsNotNone(iou)
        # Intersection = 200, Union = 600, IoU = 1/3
        self.assertAlmostEqual(iou, 200.0 / 600.0, places=4)


class TestShadowAnalyzer(unittest.TestCase):
    """Tests for ShadowAnalyzer cross-correlation, directional profiling, and identifiability detection."""

    def setUp(self):
        self.analyzer = ShadowAnalyzer()

    def test_synthetic_shadow_offset_recovery(self):
        # Known synthetic shadow offset recovery: dx=4, dy=4, blur=4 -> recovered within +/-1px
        ref = np.zeros((100, 100), dtype=np.uint8)
        ref[30:50, 30:50] = 255

        shadow = np.zeros((100, 100), dtype=np.uint8)
        shadow[34:54, 34:54] = 180
        shadow = cv2.GaussianBlur(shadow, (5, 5), 1.5)

        dx, dy, conf, is_id, msg = self.analyzer.compute_template_correlation(shadow, ref)
        self.assertTrue(is_id, f"Expected identifiable shadow, got {msg}")
        self.assertIsNotNone(dx)
        self.assertIsNotNone(dy)
        self.assertAlmostEqual(dx, 4.0, delta=1.0)
        self.assertAlmostEqual(dy, 4.0, delta=1.0)
        self.assertGreater(conf, 0.7)

    def test_inconclusive_flat_background(self):
        # Inconclusive case detection on flat background (zero shadow -> is_identifiable=False)
        ref = np.zeros((100, 100), dtype=np.uint8)
        ref[30:50, 30:50] = 255
        flat_shadow = np.zeros((100, 100), dtype=np.uint8)

        dx, dy, conf, is_id, msg = self.analyzer.compute_template_correlation(flat_shadow, ref)
        self.assertFalse(is_id)
        self.assertIsNone(dx)
        self.assertIsNone(dy)
        self.assertIn("Inconclusive", msg)

    def test_directional_profile_dominant_angle(self):
        # Create shadow displaced along (dx=4, dy=4)
        ref = np.zeros((100, 100), dtype=np.uint8)
        ref[30:50, 30:50] = 255

        shadow = np.zeros((100, 100), dtype=np.uint8)
        shadow[34:54, 34:54] = 180

        profile = self.analyzer.compute_directional_profile(shadow, ref)
        self.assertIsInstance(profile, dict)
        self.assertEqual(len(profile), 8)


class TestBlurAnalyzer(unittest.TestCase):
    """Tests for BlurAnalyzer gradient energy and MAD robust scale estimation."""

    def setUp(self):
        self.analyzer = BlurAnalyzer()

    def test_band_extraction_dimensions(self):
        lum = np.zeros((1920, 1080), dtype=np.float32)
        top = self.analyzer.extract_band(lum, "top_blur")
        center = self.analyzer.extract_band(lum, "center_sharp")
        bottom = self.analyzer.extract_band(lum, "bottom_blur")

        self.assertEqual(top.shape, (460, 1080))
        self.assertEqual(center.shape, (1000, 1080))
        self.assertEqual(bottom.shape, (460, 1080))

    def test_sobel_and_laplacian_energy(self):
        flat = np.full((100, 100), 128, dtype=np.float32)
        noisy = np.random.RandomState(42).uniform(0, 255, (100, 100)).astype(np.float32)

        energy_flat = self.analyzer.compute_sobel_energy(flat)
        energy_noisy = self.analyzer.compute_sobel_energy(noisy)
        self.assertEqual(energy_flat, 0.0)
        self.assertGreater(energy_noisy, 10000.0)

    def test_mad_scale_estimator(self):
        grad = np.random.RandomState(42).normal(loc=10.0, scale=2.0, size=(128, 128)).astype(np.float32)
        mad, scaled_mad, coords = self.analyzer.compute_mad_scale_estimator(grad, patch_size=32)
        self.assertGreater(mad, 0.0)
        self.assertAlmostEqual(scaled_mad, 1.4826 * mad, places=4)
        self.assertEqual(len(coords), 16)  # (128/32) * (128/32) = 16

    def test_normalized_gradient_energy_scale_invariance(self):
        pattern = np.tile(np.arange(10, dtype=np.float32), (10, 1))
        small = np.tile(pattern, (5, 5))
        large = np.tile(pattern, (10, 10))
        m_small = self.analyzer.compute_blur_metrics(small)
        m_large = self.analyzer.compute_blur_metrics(large)
        ratio = m_large.mean_squared_gradient / m_small.mean_squared_gradient
        self.assertAlmostEqual(ratio, 1.0, delta=0.2)

    def test_exclusion_mask_removes_text(self):
        flat = np.full((100, 100), 50.0, dtype=np.float32)
        contaminated = flat.copy()
        contaminated[40:60, 40:60] = 255.0
        mask = np.zeros((100, 100), dtype=bool)
        mask[35:65, 35:65] = True
        m_unmasked = self.analyzer.compute_blur_metrics(contaminated)
        m_masked = self.analyzer.compute_blur_metrics(contaminated, exclusion_mask=mask)
        self.assertGreater(m_unmasked.mean_squared_gradient, 1000.0)
        self.assertEqual(m_masked.mean_squared_gradient, 0.0)
        self.assertEqual(m_masked.effective_pixel_count, 10000 - 30 * 30)


class TestSeamAnalyzer(unittest.TestCase):
    """Tests for SeamAnalyzer gradient discontinuities and multi-label mechanisms."""

    def setUp(self):
        self.analyzer = SeamAnalyzer()

    def test_detect_seams(self):
        # Create image with a strong horizontal step discontinuity at Y=100
        lum = np.zeros((200, 200), dtype=np.float32)
        lum[100:, :] = 200.0  # Sharp boundary at Y=100
        seams = self.analyzer.detect_seams(lum)
        self.assertTrue(any(abs(s - 100) <= 1 for s in seams), f"Expected seam near Y=100, got: {seams}")

    def test_known_seam_not_a_defect(self):
        lum = np.zeros((1920, 1080), dtype=np.float32)
        verdict = self.analyzer.analyze_seam_at_position(lum, 460)
        self.assertIn(SeamMechanism.COMPOSITING_BOUNDARY, verdict.mechanisms)
        self.assertFalse(verdict.is_defect, "Known compositing boundary must not be classified as a defect")


if __name__ == "__main__":
    unittest.main()
