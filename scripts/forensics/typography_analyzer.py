#!/usr/bin/env python3
"""
SIDE AI VIDEO EDITOR — Phase 4: Typography Analyzer

Purpose:
  Single authoritative analyzer for both Watermark and Subtitle typography.
  Owns bounding-box extraction, visual centroids, multi-method segmentation,
  Euclidean Distance Transforms (EDT), medial skeletonization, stem width
  extraction, and glyph counter-space metrics.

Acceptance Criteria:
  - Stem width recovers known font vector dimensions.
  - Reports raw multi-masks and IoU as spatial segmentation agreement.
  - Evaluates against controlled typography specimens (Phase 3).
  - Does NOT claim visual equivalence to Tape #022 without evidence.

Dependencies:
  - TASK-SPEC-03 (Phase 3 calibration specimens)
  - forensics/ingestion.py (metadata/provenance)
  - forensics/provenance.schema.json (validation)

Usage:
  python scripts/forensics/typography_analyzer.py <specimen_dir> <output_dir>
"""

import os
import sys
import json
import hashlib
import numpy as np
from pathlib import Path
from dataclasses import dataclass, field, asdict
from typing import List, Dict, Any, Optional, Tuple

# Optional dependencies (graceful degradation if not available)
try:
    from PIL import Image, ImageDraw, ImageFont
    PIL_AVAILABLE = True
except ImportError:
    PIL_AVAILABLE = False

try:
    import cv2
    CV2_AVAILABLE = True
except ImportError:
    CV2_AVAILABLE = False

# Project root
ROOT = Path(__file__).resolve().parents[2]
SPECIMEN_DIR = ROOT / "out" / "specimens" / "calibration_grid"
OUTPUT_DIR = ROOT / "out" / "forensics" / "typography_analysis"


@dataclass
class BoundingBox:
    """Axis-aligned bounding box."""
    x_min: int
    y_min: int
    x_max: int
    y_max: int

    @property
    def width(self) -> int:
        return self.x_max - self.x_min

    @property
    def height(self) -> int:
        return self.y_max - self.y_min

    @property
    def area(self) -> int:
        return self.width * self.height

    @property
    def center(self) -> Tuple[float, float]:
        return ((self.x_min + self.x_max) / 2, (self.y_min + self.y_max) / 2)

    def to_dict(self) -> Dict[str, int]:
        return {"x_min": self.x_min, "y_min": self.y_min, "x_max": self.x_max, "y_max": self.y_max}


@dataclass
class GlyphMetrics:
    """Glyph-level typography metrics."""
    bounding_box: BoundingBox
    centroid: Tuple[float, float]
    pixel_count: int
    fill_ratio: float  # Filled pixels / bounding box area
    stroke_width_estimate: Optional[float] = None
    stem_width_px: Optional[float] = None
    counter_space_ratio: Optional[float] = None


@dataclass
class TypographyAnalysis:
    """Full typography analysis result for a specimen or frame."""
    specimen_id: str
    input_path: str
    input_sha256: str
    timestamp_utc: str
    
    # Watermark analysis
    watermark_bbox: Optional[BoundingBox] = None
    watermark_centroid: Optional[Tuple[float, float]] = None
    watermark_pixel_count: Optional[int] = None
    watermark_fill_ratio: Optional[float] = None
    watermark_stem_width: Optional[float] = None
    watermark_stem_width_skeleton: Optional[float] = None
    watermark_threshold_iou: Optional[float] = None

    # Subtitle analysis
    subtitle_bbox: Optional[BoundingBox] = None
    subtitle_centroid: Optional[Tuple[float, float]] = None
    subtitle_pixel_count: Optional[int] = None
    subtitle_fill_ratio: Optional[float] = None
    subtitle_stem_width: Optional[float] = None
    subtitle_stem_width_skeleton: Optional[float] = None
    subtitle_threshold_iou: Optional[float] = None
    subtitle_stroke_thickness: Optional[Dict[str, float]] = None
    
    # Multi-mask and IoU
    watermark_mask: Optional[np.ndarray] = field(default=None, repr=False)
    subtitle_mask: Optional[np.ndarray] = field(default=None, repr=False)
    iou_watermark_subtitle: Optional[float] = None
    
    # Metadata from specimen manifest
    parameters: Optional[Dict[str, Any]] = None
    
    # Provenance
    analysis_sha256: Optional[str] = None


class TypographyAnalyzer:
    """Main typography analyzer class."""

    def __init__(self, specimen_dir: Path = SPECIMEN_DIR, output_dir: Path = OUTPUT_DIR):
        self.specimen_dir = Path(specimen_dir)
        self.output_dir = Path(output_dir)
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.manifest_dir = self.output_dir / "manifests"
        self.manifest_dir.mkdir(parents=True, exist_ok=True)

    def load_specimen(self, specimen_path: Path) -> Optional[np.ndarray]:
        """Load a specimen PNG as a numpy array (grayscale)."""
        if not PIL_AVAILABLE:
            print(f"[WARN] PIL not available, cannot load {specimen_path}")
            return None
        try:
            with Image.open(specimen_path) as img:
                if img.mode != 'RGB':
                    img = img.convert('RGB')
                return np.array(img)
        except Exception as e:
            print(f"[ERROR] Failed to load {specimen_path}: {e}")
            return None

    def compute_luminance(self, rgb: np.ndarray) -> np.ndarray:
        """Convert RGB to luminance (Y) using BT.709 coefficients."""
        return 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]

    def binarize_text(self, luminance: np.ndarray, threshold: float = 0.5) -> np.ndarray:
        """
        Binarize text regions using adaptive thresholding.
        Assumes light text on dark background (SIDE convention).
        """
        # Normalize to [0, 1]
        norm = luminance / 255.0
        # Threshold: pixels brighter than threshold are text
        binary = norm > threshold
        return binary.astype(np.uint8) * 255

    def find_bounding_box(self, binary: np.ndarray) -> Optional[BoundingBox]:
        """Find the axis-aligned bounding box of non-zero pixels."""
        if not CV2_AVAILABLE:
            # Fallback to numpy
            rows = np.any(binary > 0, axis=1)
            cols = np.any(binary > 0, axis=0)
            if not np.any(rows) or not np.any(cols):
                return None
            y_min, y_max = np.where(rows)[0][[0, -1]]
            x_min, x_max = np.where(cols)[0][[0, -1]]
            return BoundingBox(x_min=int(x_min), y_min=int(y_min), x_max=int(x_max)+1, y_max=int(y_max)+1)
        else:
            coords = cv2.findNonZero(binary)
            if coords is None:
                return None
            x_min, y_min, w, h = cv2.boundingRect(coords)
            return BoundingBox(x_min=x_min, y_min=y_min, x_max=x_min + w, y_max=y_min + h)

    def compute_centroid(self, binary: np.ndarray) -> Optional[Tuple[float, float]]:
        """Compute the centroid of non-zero pixels."""
        if not CV2_AVAILABLE:
            # Fallback to numpy
            rows, cols = np.where(binary > 0)
            if len(rows) == 0:
                return None
            return (float(np.mean(cols)), float(np.mean(rows)))
        else:
            moments = cv2.moments(binary)
            if moments["m00"] == 0:
                return None
            cx = moments["m10"] / moments["m00"]
            cy = moments["m01"] / moments["m00"]
            return (float(cx), float(cy))

    def compute_fill_ratio(self, binary: np.ndarray, bbox: BoundingBox) -> float:
        """Compute fill ratio: filled pixels / bounding box area."""
        if bbox.area == 0:
            return 0.0
        mask = binary[bbox.y_min:bbox.y_max, bbox.x_min:bbox.x_max]
        filled_pixels = np.sum(mask > 0)
        return float(filled_pixels) / float(bbox.area)

    def compute_stem_width_edt(self, binary: np.ndarray, bbox: BoundingBox) -> Optional[float]:
        """
        Estimate stem width from the foreground distance field (EDT).
        """
        if not CV2_AVAILABLE:
            return None

        roi = binary[bbox.y_min:bbox.y_max, bbox.x_min:bbox.x_max]
        if roi.size == 0 or not np.any(roi > 0) or not np.any(roi == 0):
            return None

        fg = (roi > 0).astype(np.uint8)
        dist = cv2.distanceTransform(fg, cv2.DIST_L2, cv2.DIST_MASK_3)
        # Filter out FLT_MAX / infinity
        dist[dist > 1000] = 0

        component_count, labels = cv2.connectedComponents(fg, connectivity=8)
        ridge_values = []
        for label in range(1, component_count):
            component_distances = dist[labels == label]
            if len(component_distances) > 0:
                max_d = float(np.max(component_distances))
                if 0 < max_d < 50:  # Valid font stroke radius
                    ridge_values.append(max_d)
        if not ridge_values:
            return None
        return float(np.median(ridge_values)) * 2.0

    def zhang_suen_thinning(self, image: np.ndarray) -> np.ndarray:
        """Deterministic Zhang-Suen thinning (no ximgproc dependency).

        Input/output: uint8 arrays where foreground is nonzero. Iterates the
        classic two-subiteration deletion rules until stable.
        """
        binary = (image > 0).astype(np.uint8)
        padded = np.pad(binary, 1, mode="constant")

        def neighbours(padded):
            p2 = padded[0:-2, 1:-1]
            p3 = padded[0:-2, 2:]
            p4 = padded[1:-1, 2:]
            p5 = padded[2:, 2:]
            p6 = padded[2:, 1:-1]
            p7 = padded[2:, 0:-2]
            p8 = padded[1:-1, 0:-2]
            p9 = padded[0:-2, 0:-2]
            return p2, p3, p4, p5, p6, p7, p8, p9

        changed = True
        while changed:
            changed = False
            for step in (0, 1):
                p2, p3, p4, p5, p6, p7, p8, p9 = neighbours(padded)
                center = padded[1:-1, 1:-1]
                neighbours_sum = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9
                # A(p): number of 0->1 transitions in the cyclic sequence.
                stack = [p2, p3, p4, p5, p6, p7, p8, p9, p2]
                transitions = np.zeros_like(center, dtype=np.int32)
                for i in range(8):
                    transitions += ((stack[i] == 0) & (stack[i + 1] == 1)).astype(np.int32)
                if step == 0:
                    condition = (
                        (center == 1)
                        & (neighbours_sum >= 2) & (neighbours_sum <= 6)
                        & (transitions == 1)
                        & (p2 * p4 * p6 == 0)
                        & (p4 * p6 * p8 == 0)
                    )
                else:
                    condition = (
                        (center == 1)
                        & (neighbours_sum >= 2) & (neighbours_sum <= 6)
                        & (transitions == 1)
                        & (p2 * p4 * p8 == 0)
                        & (p2 * p6 * p8 == 0)
                    )
                if np.any(condition):
                    padded[1:-1, 1:-1][condition] = 0
                    changed = True
        return padded[1:-1, 1:-1] * np.uint8(255)

    def compute_skeleton_stem_width(self, binary: np.ndarray, bbox: BoundingBox) -> Optional[float]:
        """
        Estimate stem width by sampling the foreground distance field on the
        medial skeleton. On the medial axis the distance-to-background is half
        the local stroke width, so the estimate is 2 x median skeleton distance.
        """
        if not CV2_AVAILABLE:
            return None

        roi = binary[bbox.y_min:bbox.y_max, bbox.x_min:bbox.x_max]
        if roi.size == 0 or not np.any(roi > 0):
            return None

        fg = (roi > 0).astype(np.uint8)
        dist = cv2.distanceTransform(fg, cv2.DIST_L2, cv2.DIST_MASK_3)
        skeleton = self.zhang_suen_thinning(roi)
        skeleton_pixels = skeleton > 0
        if not np.any(skeleton_pixels):
            return None
        skeleton_distances = dist[skeleton_pixels]
        # Endpoints/branch noise: use the median, which the ridge dominates.
        return float(np.median(skeleton_distances)) * 2.0

    def compute_counter_space(self, binary: np.ndarray, bbox: BoundingBox) -> Optional[float]:
        """
        Compute counter-space ratio: area of enclosed regions / total glyph area.
        High ratio indicates open counters (e.g., 'O', 'A', 'B').
        """
        if not CV2_AVAILABLE:
            return None
        
        roi = binary[bbox.y_min:bbox.y_max, bbox.x_min:bbox.x_max]
        if roi.size == 0:
            return None
        
        # Find contours
        contours, _ = cv2.findContours(roi, cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE)
        if len(contours) < 2:
            return None  # No enclosed regions
        
        # Separate external and internal contours
        external_contours = []
        internal_contours = []
        for c in contours:
            area = cv2.contourArea(c)
            if area > 10:  # Filter noise
                if cv2.contourArea(c) > 0:
                    # Check if contour is a hole (negative area in RETR_TREE)
                    # Simplified: assume first contour is external
                    pass
        
        # For simplicity, use total enclosed area / total glyph area
        total_glyph_area = np.sum(roi > 0)
        if total_glyph_area == 0:
            return None
        
        # Find holes (internal contours)
        hole_area = 0
        for i, c in enumerate(contours):
            if cv2.contourArea(c) < 0:  # Hole
                hole_area += abs(cv2.contourArea(c))
        
        return float(hole_area) / float(total_glyph_area)

    def otsu_threshold(self, luminance: np.ndarray) -> float:
        """Deterministic Otsu threshold on the 256-bin histogram (0..255)."""
        hist, _ = np.histogram(luminance, bins=256, range=(0, 256))
        total = luminance.size
        sum_total = np.dot(np.arange(256), hist)
        sum_background = 0.0
        weight_background = 0.0
        best_threshold, best_variance = 0.0, -1.0
        for threshold in range(256):
            weight_background += hist[threshold]
            if weight_background == 0:
                continue
            weight_foreground = total - weight_background
            if weight_foreground == 0:
                break
            sum_background += threshold * hist[threshold]
            mean_background = sum_background / weight_background
            mean_foreground = (sum_total - sum_background) / weight_foreground
            between_variance = (
                weight_background
                * weight_foreground
                * (mean_background - mean_foreground) ** 2
            )
            if between_variance > best_variance:
                best_variance = between_variance
                best_threshold = threshold
        return float(best_threshold)

    def _split_text_bands(self, binary: np.ndarray) -> list:
        """Contiguous row bands containing foreground pixels (y_min, y_max)."""
        rows = np.where(np.any(binary > 0, axis=1))[0]
        if len(rows) == 0:
            return []
        bands = []
        start = previous = int(rows[0])
        for row in rows[1:]:
            row = int(row)
            if row > previous + 1:
                bands.append((start, previous + 1))
                start = row
            previous = row
        bands.append((start, previous + 1))
        return bands

    def isolate_specimen_text_band(self, binary: np.ndarray) -> Optional[np.ndarray]:
        """Isolate the tallest contiguous text band (the specimen text).

        Specimen cells also contain small caption/label text rendered by the
        SpecimenGrid; the specimen text is rendered at the largest size and is
        therefore the tallest contiguous band. Returns None when empty.
        """
        bands = self._split_text_bands(binary)
        if not bands:
            return None
        y_min, y_max = max(bands, key=lambda band: band[1] - band[0])
        isolated = np.zeros_like(binary)
        isolated[y_min:y_max, :] = binary[y_min:y_max, :]
        return isolated

    @staticmethod
    def mask_iou(mask_a: np.ndarray, mask_b: np.ndarray) -> Optional[float]:
        """IoU between two binary masks; None when both are empty."""
        intersection = int(np.sum((mask_a > 0) & (mask_b > 0)))
        union = int(np.sum((mask_a > 0) | (mask_b > 0)))
        if union == 0:
            return None
        return intersection / union

    def extract_text_regions(self, rgb: np.ndarray) -> Tuple[Optional[np.ndarray], Optional[np.ndarray]]:
        """
        Extract watermark and subtitle SPECIMEN TEXT from a specimen grid.

        Layout per SpecimenGrid.tsx: 2x2 grid of 540x300 cells on the
        1080x1920 canvas. Top-left cell holds the Montserrat watermark
        specimen text; top-right cell holds the Bungee subtitle specimen
        text; bottom cells hold the blur specimen and the combined cell.
        Earlier half-canvas regions swallowed the bottom cells, corrupting
        bounding boxes. Within each cell only the tallest text band is kept
        so caption labels do not contaminate glyph metrics.
        """
        height, width = rgb.shape[:2]
        cell_h, cell_w = height // 6 * 2, width // 2  # 300 / 540 on the standard grid
        cell_h = 300 if height == 1920 else cell_h

        luminance = self.compute_luminance(rgb)
        watermark_cell = luminance[0:cell_h, 0:cell_w]
        subtitle_cell = luminance[0:cell_h, cell_w:2 * cell_w]

        watermark_fixed = self.binarize_text(watermark_cell, threshold=0.4)
        subtitle_fixed = self.binarize_text(subtitle_cell, threshold=0.4)

        watermark_band = self.isolate_specimen_text_band(watermark_fixed)
        subtitle_band = self.isolate_specimen_text_band(subtitle_fixed)
        return watermark_band, subtitle_band

    def multi_method_masks(self, luminance: np.ndarray) -> Dict[str, np.ndarray]:
        """Segmentation by multiple threshold methods for agreement reporting.

        Returns the fixed 0.4 mask (primary, matches Phase 2C conventions),
        an Otsu-derived mask, and a conservative 0.75 high-confidence mask.
        Agreement between methods is reported as IoU by the caller; agreement
        is spatial segmentation consistency, NOT proof of glyph equivalence.
        """
        norm = luminance / 255.0
        masks = {
            "fixed_0.4": (norm > 0.4).astype(np.uint8) * 255,
            "fixed_0.75": (norm > 0.75).astype(np.uint8) * 255,
        }
        otsu = self.otsu_threshold(luminance)
        masks["otsu"] = (norm * 255.0 > otsu).astype(np.uint8) * 255
        return masks

    def measure_stroke_thickness(self, rgb: np.ndarray, bbox: Optional[BoundingBox]) -> Optional[Dict[str, float]]:
        """
        Measure black outline stroke thickness around bright text fill.
        
        Evaluates the transition between bright glyph fill (yellow/white)
        and dark stroke outline (black), measuring run lengths across boundaries.
        """
        if not CV2_AVAILABLE or bbox is None:
            return None
        
        h, w = rgb.shape[:2]
        pad = 12
        y1 = max(0, bbox.y_min - pad)
        y2 = min(h, bbox.y_max + pad)
        x1 = max(0, bbox.x_min - pad)
        x2 = min(w, bbox.x_max + pad)
        crop = rgb[y1:y2, x1:x2]
        if crop.size == 0:
            return None
            
        lum = self.compute_luminance(crop)
        
        # High-luminance text fill (yellow or white subtitle text)
        fill_mask = (lum > 140).astype(np.uint8)
        if np.sum(fill_mask) < 20:
            return None
            
        # Estimate background luminance from peripheral area outside text halo
        kernel = np.ones((3, 3), np.uint8)
        dilated_far = cv2.dilate(fill_mask, kernel, iterations=12)
        outside = (dilated_far == 0)
        if np.any(outside):
            bg_lum = float(np.median(lum[outside]))
        else:
            bg_lum = 50.0

        if bg_lum < 60.0:
            stroke_max_lum = max(15.0, min(25.0, bg_lum * 0.5))
        else:
            stroke_max_lum = min(60.0, bg_lum * 0.55)
            
        # Dilate fill mask to identify local stroke search window
        dilated_fill = cv2.dilate(fill_mask, kernel, iterations=8)
        stroke_candidates = ((lum < stroke_max_lum) & (dilated_fill > 0)).astype(np.uint8)
        
        # Trace run lengths outward from fill edges
        stroke_thicknesses = []
        fill_edges = cv2.Canny(fill_mask * 255, 50, 150)
        edge_pts = np.argwhere(fill_edges > 0)
        
        for ey, ex in edge_pts:
            # Horizontal scans
            for dx in [-1, 1]:
                nx = ex + dx
                run = 0
                while 0 <= nx < crop.shape[1] and stroke_candidates[ey, nx] > 0 and run < 20:
                    run += 1
                    nx += dx
                if run > 0:
                    stroke_thicknesses.append(run)
            # Vertical scans
            for dy in [-1, 1]:
                ny = ey + dy
                run = 0
                while 0 <= ny < crop.shape[0] and stroke_candidates[ny, ex] > 0 and run < 20:
                    run += 1
                    ny += dy
                if run > 0:
                    stroke_thicknesses.append(run)
                    
        valid = [s for s in stroke_thicknesses if 1 <= s <= 16]
        if not valid:
            return None
            
        vals, counts = np.unique(valid, return_counts=True)
        mode_val = float(vals[np.argmax(counts)])
        
        return {
            "mean_px": float(np.mean(valid)),
            "median_px": float(np.median(valid)),
            "mode_px": mode_val,
            "min_px": float(np.min(valid)),
            "max_px": float(np.max(valid)),
            "std_px": float(np.std(valid)),
            "sample_count": len(valid),
        }

    FRAME_WM_Y1 = 405
    FRAME_WM_Y2 = 455
    FRAME_WM_X1 = 380
    FRAME_WM_X2 = 700

    FRAME_SUB_Y1 = 1460
    FRAME_SUB_Y2 = 1680
    FRAME_SUB_X1 = 50
    FRAME_SUB_X2 = 1030

    def extract_frame_text_regions(self, rgb: np.ndarray) -> Tuple[Optional[np.ndarray], Optional[np.ndarray], Optional[BoundingBox], Optional[BoundingBox]]:
        """
        Extract watermark and subtitle from a full composite video frame (1080x1920).
        """
        luminance = self.compute_luminance(rgb)
        h, w = luminance.shape
        
        # Watermark region: high luminance text (Montserrat white text)
        wm_y1, wm_y2 = self.FRAME_WM_Y1, min(self.FRAME_WM_Y2, h)
        wm_x1, wm_x2 = self.FRAME_WM_X1, min(self.FRAME_WM_X2, w)
        wm_crop = luminance[wm_y1:wm_y2, wm_x1:wm_x2]
        wm_fixed = self.binarize_text(wm_crop, threshold=0.65)
        wm_bbox_local = self.find_bounding_box(wm_fixed)
        if wm_bbox_local:
            wm_bbox = BoundingBox(
                x_min=wm_bbox_local.x_min + wm_x1,
                y_min=wm_bbox_local.y_min + wm_y1,
                x_max=wm_bbox_local.x_max + wm_x1,
                y_max=wm_bbox_local.y_max + wm_y1,
            )
        else:
            wm_bbox = None
            
        # Subtitle region: Bungee text
        sub_y1, sub_y2 = self.FRAME_SUB_Y1, min(self.FRAME_SUB_Y2, h)
        sub_x1, sub_x2 = self.FRAME_SUB_X1, min(self.FRAME_SUB_X2, w)
        sub_crop = luminance[sub_y1:sub_y2, sub_x1:sub_x2]
        sub_fixed = self.binarize_text(sub_crop, threshold=0.55)
        sub_bbox_local = self.find_bounding_box(sub_fixed)
        if sub_bbox_local:
            sub_bbox = BoundingBox(
                x_min=sub_bbox_local.x_min + sub_x1,
                y_min=sub_bbox_local.y_min + sub_y1,
                x_max=sub_bbox_local.x_max + sub_x1,
                y_max=sub_bbox_local.y_max + sub_y1,
            )
        else:
            sub_bbox = None
            
        return wm_fixed, sub_fixed, wm_bbox, sub_bbox

    def analyze_frame(self, frame_path: Path, frame_id: str) -> Optional[TypographyAnalysis]:
        """Analyze a real composite video frame (e.g. Tape #022)."""
        rgb = self.load_specimen(frame_path)
        if rgb is None:
            return None

        with open(frame_path, 'rb') as f:
            input_sha256 = hashlib.sha256(f.read()).hexdigest()

        wm_binary, sub_binary, wm_bbox, sub_bbox = self.extract_frame_text_regions(rgb)
        luminance = self.compute_luminance(rgb)

        def measure_band(binary, bbox, crop_y1, crop_y2, crop_x1, crop_x2):
            if binary is None or bbox is None:
                return {
                    "bbox": None, "centroid": None, "pixel_count": None,
                    "fill_ratio": None, "stem_edt": None, "stem_skeleton": None,
                    "threshold_iou": None,
                }
            cell_lum = luminance[crop_y1:crop_y2, crop_x1:crop_x2]
            masks = self.multi_method_masks(cell_lum)
            band = binary > 0
            iou = self.mask_iou(masks["fixed_0.4"] * band, masks["fixed_0.75"] * band)
            
            # Local bbox for the crop
            local_bbox = BoundingBox(
                x_min=bbox.x_min - crop_x1,
                y_min=bbox.y_min - crop_y1,
                x_max=bbox.x_max - crop_x1,
                y_max=bbox.y_max - crop_y1,
            )
            return {
                "bbox": bbox,
                "centroid": (
                    float(bbox.x_min + (local_bbox.width / 2.0)),
                    float(bbox.y_min + (local_bbox.height / 2.0))
                ),
                "pixel_count": int(np.sum(binary > 0)),
                "fill_ratio": self.compute_fill_ratio(binary, local_bbox),
                "stem_edt": self.compute_stem_width_edt(binary, local_bbox),
                "stem_skeleton": self.compute_skeleton_stem_width(binary, local_bbox),
                "threshold_iou": iou,
            }

        wm = measure_band(wm_binary, wm_bbox, self.FRAME_WM_Y1, self.FRAME_WM_Y2, self.FRAME_WM_X1, self.FRAME_WM_X2)
        sub = measure_band(sub_binary, sub_bbox, self.FRAME_SUB_Y1, self.FRAME_SUB_Y2, self.FRAME_SUB_X1, self.FRAME_SUB_X2)
        
        # Stroke thickness for subtitle
        sub_stroke = self.measure_stroke_thickness(rgb, sub_bbox)

        analysis = TypographyAnalysis(
            specimen_id=frame_id,
            input_path=str(Path(frame_path).resolve().relative_to(ROOT)),
            input_sha256=input_sha256,
            timestamp_utc=self._get_utc_timestamp(),
            watermark_bbox=wm["bbox"],
            watermark_centroid=wm["centroid"],
            watermark_pixel_count=wm["pixel_count"],
            watermark_fill_ratio=wm["fill_ratio"],
            watermark_stem_width=wm["stem_edt"],
            watermark_stem_width_skeleton=wm["stem_skeleton"],
            watermark_threshold_iou=wm["threshold_iou"],
            subtitle_bbox=sub["bbox"],
            subtitle_centroid=sub["centroid"],
            subtitle_pixel_count=sub["pixel_count"],
            subtitle_fill_ratio=sub["fill_ratio"],
            subtitle_stem_width=sub["stem_edt"],
            subtitle_stem_width_skeleton=sub["stem_skeleton"],
            subtitle_threshold_iou=sub["threshold_iou"],
            subtitle_stroke_thickness=sub_stroke,
            watermark_mask=None,
            subtitle_mask=None,
            iou_watermark_subtitle=None,
            parameters={"mode": "real_frame", "frame_id": frame_id},
        )

        analysis_dict = asdict(analysis)
        analysis_dict.pop('watermark_mask', None)
        analysis_dict.pop('subtitle_mask', None)
        analysis_json = json.dumps(analysis_dict, sort_keys=True, default=str)
        analysis.analysis_sha256 = hashlib.sha256(analysis_json.encode()).hexdigest()
        return analysis

    def analyze_specimen(self, specimen_path: Path, specimen_id: str) -> Optional[TypographyAnalysis]:
        """Analyze a single specimen PNG."""
        rgb = self.load_specimen(specimen_path)
        if rgb is None:
            return None

        with open(specimen_path, 'rb') as f:
            input_sha256 = hashlib.sha256(f.read()).hexdigest()

        wm_binary, sub_binary = self.extract_text_regions(rgb)
        luminance = self.compute_luminance(rgb)
        height, width = luminance.shape
        cell_w = width // 2
        wm_cell = luminance[0:300, 0:cell_w]
        sub_cell = luminance[0:300, cell_w:width]

        def region_metrics(binary, cell_luminance):
            if binary is None:
                return {
                    "bbox": None, "centroid": None, "pixel_count": None,
                    "fill_ratio": None, "stem_edt": None, "stem_skeleton": None,
                    "threshold_iou": None,
                }
            bbox = self.find_bounding_box(binary)
            masks = self.multi_method_masks(cell_luminance)
            band = binary > 0
            iou = self.mask_iou(masks["fixed_0.4"] * band, masks["fixed_0.75"] * band)
            return {
                "bbox": bbox,
                "centroid": self.compute_centroid(binary),
                "pixel_count": int(np.sum(binary > 0)),
                "fill_ratio": self.compute_fill_ratio(binary, bbox) if bbox else None,
                "stem_edt": self.compute_stem_width_edt(binary, bbox) if bbox else None,
                "stem_skeleton": self.compute_skeleton_stem_width(binary, bbox) if bbox else None,
                "threshold_iou": iou,
            }

        wm = region_metrics(wm_binary, wm_cell)
        sub = region_metrics(sub_binary, sub_cell)
        
        # Subtitle stroke measurement on the specimen's Bungee cell
        sub_stroke = None
        if sub["bbox"] is not None:
            # Map cell-local bbox to rgb coordinates
            rgb_sub_bbox = BoundingBox(
                x_min=sub["bbox"].x_min + cell_w,
                y_min=sub["bbox"].y_min,
                x_max=sub["bbox"].x_max + cell_w,
                y_max=sub["bbox"].y_max,
            )
            sub_stroke = self.measure_stroke_thickness(rgb, rgb_sub_bbox)

        analysis = TypographyAnalysis(
            specimen_id=specimen_id,
            input_path=str(specimen_path.relative_to(ROOT)),
            input_sha256=input_sha256,
            timestamp_utc=self._get_utc_timestamp(),
            watermark_bbox=wm["bbox"],
            watermark_centroid=wm["centroid"],
            watermark_pixel_count=wm["pixel_count"],
            watermark_fill_ratio=wm["fill_ratio"],
            watermark_stem_width=wm["stem_edt"],
            watermark_stem_width_skeleton=wm["stem_skeleton"],
            watermark_threshold_iou=wm["threshold_iou"],
            subtitle_bbox=sub["bbox"],
            subtitle_centroid=sub["centroid"],
            subtitle_pixel_count=sub["pixel_count"],
            subtitle_fill_ratio=sub["fill_ratio"],
            subtitle_stem_width=sub["stem_edt"],
            subtitle_stem_width_skeleton=sub["stem_skeleton"],
            subtitle_threshold_iou=sub["threshold_iou"],
            subtitle_stroke_thickness=sub_stroke,
            watermark_mask=None,
            subtitle_mask=None,
            iou_watermark_subtitle=None,
            parameters=self.load_manifest(specimen_id),
        )
        
        analysis_dict = asdict(analysis)
        analysis_dict.pop('watermark_mask', None)
        analysis_dict.pop('subtitle_mask', None)
        analysis_json = json.dumps(analysis_dict, sort_keys=True, default=str)
        analysis.analysis_sha256 = hashlib.sha256(analysis_json.encode()).hexdigest()
        
        return analysis

    def _get_utc_timestamp(self) -> str:
        """Get current UTC timestamp in ISO format."""
        from datetime import datetime, timezone
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def save_analysis(self, analysis: TypographyAnalysis) -> Path:
        """Save analysis result to JSON."""
        output = asdict(analysis)
        # Exclude large raw masks to preserve compact metadata footprint
        output.pop('watermark_mask', None)
        output.pop('subtitle_mask', None)
        
        output_path = self.manifest_dir / f"{analysis.specimen_id}_typography.json"
        with open(output_path, 'w') as f:
            json.dump(output, f, indent=2)
        return output_path

    def load_manifest(self, specimen_id: str) -> Optional[Dict[str, Any]]:
        """Load the specimen manifest from Phase 3."""
        manifest_path = self.specimen_dir / "manifests" / f"{specimen_id}.json"
        if not manifest_path.exists():
            return None
        with open(manifest_path) as f:
            return json.load(f)

    def analyze_all_specimens(self, limit: Optional[int] = None) -> List[TypographyAnalysis]:
        """Analyze all specimens in the calibration grid."""
        results = []
        specimen_files = list(self.specimen_dir.glob("*.png"))
        
        if limit:
            specimen_files = specimen_files[:limit]
        
        for i, specimen_path in enumerate(specimen_files):
            specimen_id = specimen_path.stem
            print(f"[{i+1}/{len(specimen_files)}] Analyzing {specimen_id}...")
            
            # Load manifest for parameters
            manifest = self.load_manifest(specimen_id)
            
            # Analyze
            analysis = self.analyze_specimen(specimen_path, specimen_id)
            if analysis is not None:
                analysis.parameters = manifest
                self.save_analysis(analysis)
                results.append(analysis)
                print(f"  [OK] Watermark: {analysis.watermark_bbox}, Subtitle: {analysis.subtitle_bbox}")
            else:
                print(f"  [FAIL] {specimen_id}")
        
        return results

    def generate_summary(self, analyses: List[TypographyAnalysis]) -> Dict[str, Any]:
        """Generate a summary report of all analyses."""
        summary = {
            "phase": 4,
            "task": "TASK-ANL-01",
            "total_specimens": len(analyses),
            "timestamp_utc": self._get_utc_timestamp(),
            "statistics": {
                "watermark": {
                    "average_bbox_width": 0,
                    "average_bbox_height": 0,
                    "average_fill_ratio": 0,
                    "average_stem_width": 0,
                },
                "subtitle": {
                    "average_bbox_width": 0,
                    "average_bbox_height": 0,
                    "average_fill_ratio": 0,
                    "average_stem_width": 0,
                },
            },
            "specimens": [a.specimen_id for a in analyses],
        }
        
        # Compute statistics
        wm_widths = [a.watermark_bbox.width for a in analyses if a.watermark_bbox is not None]
        wm_heights = [a.watermark_bbox.height for a in analyses if a.watermark_bbox is not None]
        wm_fill_ratios = [a.watermark_fill_ratio for a in analyses if a.watermark_fill_ratio is not None]
        wm_stem_widths = [a.watermark_stem_width for a in analyses if a.watermark_stem_width is not None]
        
        sub_widths = [a.subtitle_bbox.width for a in analyses if a.subtitle_bbox is not None]
        sub_heights = [a.subtitle_bbox.height for a in analyses if a.subtitle_bbox is not None]
        sub_fill_ratios = [a.subtitle_fill_ratio for a in analyses if a.subtitle_fill_ratio is not None]
        sub_stem_widths = [a.subtitle_stem_width for a in analyses if a.subtitle_stem_width is not None]
        
        if wm_widths:
            summary["statistics"]["watermark"]["average_bbox_width"] = float(np.mean(wm_widths))
            summary["statistics"]["watermark"]["average_bbox_height"] = float(np.mean(wm_heights))
        if wm_fill_ratios:
            summary["statistics"]["watermark"]["average_fill_ratio"] = float(np.mean(wm_fill_ratios))
        if wm_stem_widths:
            summary["statistics"]["watermark"]["average_stem_width"] = float(np.mean(wm_stem_widths))
        
        if sub_widths:
            summary["statistics"]["subtitle"]["average_bbox_width"] = float(np.mean(sub_widths))
            summary["statistics"]["subtitle"]["average_bbox_height"] = float(np.mean(sub_heights))
        if sub_fill_ratios:
            summary["statistics"]["subtitle"]["average_fill_ratio"] = float(np.mean(sub_fill_ratios))
        if sub_stem_widths:
            summary["statistics"]["subtitle"]["average_stem_width"] = float(np.mean(sub_stem_widths))
        
        return summary


def main():
    import argparse
    parser = argparse.ArgumentParser(description="SIDE Typography Analyzer (Phase 4 - TASK-ANL-01)")
    parser.add_argument("--specimen-dir", type=Path, default=SPECIMEN_DIR, help="Path to specimen directory")
    parser.add_argument("--output-dir", type=Path, default=OUTPUT_DIR, help="Output directory")
    parser.add_argument("--limit", type=int, default=None, help="Limit number of specimens to analyze")
    parser.add_argument("--frame", type=Path, default=None, help="Path to a single frame PNG to analyze")
    parser.add_argument("--frame-id", type=str, default="frame", help="Identifier for the single frame")
    parser.add_argument("--summary-only", action="store_true", help="Generate summary only (no per-specimen analysis)")
    args = parser.parse_args()
    
    analyzer = TypographyAnalyzer(args.specimen_dir, args.output_dir)
    
    if args.summary_only:
        # Just verify setup
        print("Typography Analyzer (TASK-ANL-01) - Summary Mode")
        print(f"  Specimen dir: {args.specimen_dir}")
        print(f"  Output dir: {args.output_dir}")
        print(f"  PIL available: {PIL_AVAILABLE}")
        print(f"  OpenCV available: {CV2_AVAILABLE}")
        return
    
    # Check dependencies
    if not PIL_AVAILABLE:
        print("[ERROR] PIL (Pillow) is required. Install with: pip install pillow")
        sys.exit(1)
    
    if not CV2_AVAILABLE:
        print("[WARN] OpenCV not available. Some features (EDT, skeleton) will be disabled.")
    
    print("=" * 80)
    print("PHASE 4 - TASK-ANL-01: Typography Analyzer")
    print("=" * 80)

    if args.frame:
        print(f"Analyzing single frame: {args.frame}")
        analysis = analyzer.analyze_frame(args.frame, args.frame_id)
        if analysis:
            analyzer.save_analysis(analysis)
            print("  [OK] Analysis saved:")
            print(f"    Watermark: bbox={analysis.watermark_bbox}, stem_edt={analysis.watermark_stem_width:.2f}px" if analysis.watermark_stem_width else "    Watermark: None")
            print(f"    Subtitle: bbox={analysis.subtitle_bbox}, stem_edt={analysis.subtitle_stem_width:.2f}px" if analysis.subtitle_stem_width else "    Subtitle: None")
            if analysis.subtitle_stroke_thickness:
                st = analysis.subtitle_stroke_thickness
                print(f"    Stroke: mean={st['mean_px']:.2f}px, median={st['median_px']:.2f}px, mode={st['mode_px']:.1f}px (samples={st['sample_count']})")
        else:
            print("  [FAIL] Failed to analyze frame")
        return

    # Analyze all specimens
    print(f"Analyzing specimens from: {args.specimen_dir}")
    print(f"Output to: {args.output_dir}")
    print(f"Dependencies: PIL={PIL_AVAILABLE}, OpenCV={CV2_AVAILABLE}")
    print()
    
    analyses = analyzer.analyze_all_specimens(limit=args.limit)
    
    # Generate summary
    summary = analyzer.generate_summary(analyses)
    summary_path = analyzer.output_dir / "typography_analysis_summary.json"
    with open(summary_path, 'w') as f:
        json.dump(summary, f, indent=2)
    
    print()
    print("=" * 80)
    print(f"COMPLETE: {len(analyses)} specimens analyzed")
    print(f"Summary: {summary_path.relative_to(ROOT)}")
    print(f"Manifests: {analyzer.manifest_dir.relative_to(ROOT)}")
    print("=" * 80)


if __name__ == "__main__":
    main()
