#!/usr/bin/env python3
"""
SIDE AI VIDEO EDITOR: Directional Text Shadow Forensics Analyzer (Corrected V2)

Purpose:
  Forensic analysis of directional text shadows using spatial template
  cross-correlation, morphological directional profiling, and local ROI error
  evaluation. Replaces invalid single-Gaussian nonlinear fitting of distributed text.

Architecture:
  - Text Component Separation: Separates bright text fill, dark stroke outline,
    and shadow field based on local luminance and distance fields.
  - Spatial Template Correlation: Recovers directional offset vector (dx, dy)
    by cross-correlating text silhouette template with shadow field.
  - Morphological Angular Profile: Samples shadow extension along 8 radial angles.
  - Identifiability & Limitations: Explicitly reports confidence score and marks
    inconclusive cases when no identifiable shadow signal exists.
  - Local ROI Metrics: Calculates RMSE and energy strictly within the local text/shadow
    bounding neighborhood, eliminating empty-canvas sparsity bias.
"""

import sys
import json
import hashlib
import argparse
from pathlib import Path
from typing import Dict, List, Optional, Tuple, Any
from dataclasses import dataclass, field, asdict
from datetime import datetime, timezone

import numpy as np

try:
    from PIL import Image
    PIL_AVAILABLE = True
except ImportError:
    PIL_AVAILABLE = False

try:
    import cv2
    CV2_AVAILABLE = True
except ImportError:
    CV2_AVAILABLE = False


ROOT = Path(__file__).resolve().parents[2]
SPECIMEN_DIR = ROOT / "out" / "specimens" / "calibration_grid"
OUTPUT_DIR = ROOT / "out" / "forensics" / "shadow_analysis"


@dataclass
class ShadowParameters:
    """Estimated shadow parameters from spatial template correlation."""
    offset_x_px: Optional[float]
    offset_y_px: Optional[float]
    spread_px: Optional[float]
    angle_deg: Optional[float]
    magnitude_px: Optional[float]
    confidence: float = 0.0
    is_identifiable: bool = True
    method: str = "spatial_template_correlation"
    limitations: List[str] = field(default_factory=list)


@dataclass
class ShadowAnalysis:
    """Full shadow analysis result for a specimen or real video frame."""
    specimen_id: str
    input_path: str
    input_sha256: str
    timestamp_utc: str
    
    # Recovered parameters
    shadow_params: Optional[ShadowParameters] = None
    
    # Polar angular profile
    angular_profile: Optional[Dict[str, float]] = None
    peak_angle_deg: Optional[float] = None
    peak_magnitude: Optional[float] = None
    
    # Template correlation metrics
    correlation_peak: Optional[float] = None
    correlation_offset_x: Optional[float] = None
    correlation_offset_y: Optional[float] = None
    
    # Local ROI metrics (measured strictly over text/shadow neighborhood)
    roi_rmse: Optional[float] = None
    roi_shadow_energy: Optional[float] = None
    
    # Diagnostics & Identifiability
    is_identifiable: bool = True
    diagnostic_message: str = "OK"
    
    # Non-parametric centroids for reference
    text_centroid: Optional[Tuple[float, float]] = None
    shadow_centroid: Optional[Tuple[float, float]] = None
    
    # Metadata & provenance
    parameters: Optional[Dict[str, Any]] = None
    analysis_sha256: Optional[str] = None


class ShadowAnalyzer:
    """Main shadow analyzer class using spatial template cross-correlation."""

    CORRELATION_THRESHOLD = 0.25  # Minimum normalized cross-correlation peak for identifiability
    MAX_SEARCH_OFFSET = 18       # Search window in pixels (+/- 18px)

    def __init__(self, specimen_dir: Path = SPECIMEN_DIR, output_dir: Path = OUTPUT_DIR):
        self.specimen_dir = Path(specimen_dir)
        self.output_dir = Path(output_dir)
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.manifest_dir = self.output_dir / "manifests"
        self.manifest_dir.mkdir(parents=True, exist_ok=True)

    def _get_utc_timestamp(self) -> str:
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def load_specimen(self, specimen_path: Path) -> Optional[np.ndarray]:
        if not PIL_AVAILABLE:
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
        return 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]

    def extract_text_region(self, rgb: np.ndarray, region: str = "subtitle") -> Optional[np.ndarray]:
        height, width = rgb.shape[:2]
        if region == "watermark":
            y_start, y_end = 0, min(300, height)
            x_start, x_end = 0, width // 2
        elif region == "subtitle":
            y_start, y_end = 0, min(300, height)
            x_start, x_end = width // 2, width
        elif region == "frame_subtitle":
            y_start, y_end = 1460, min(1680, height)
            x_start, x_end = 50, min(1030, width)
        else:
            y_start, y_end = 0, height
            x_start, x_end = 0, width
        
        return rgb[y_start:y_end, x_start:x_end]

    def separate_text_components(self, rgb_crop: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray, float]:
        """
        Separate text fill, stroke outline, and shadow field from background.
        
        Returns:
            fill_mask: High-luminance glyph fill (uint8 0/255)
            stroke_mask: Dark outline immediately adjacent to fill (uint8 0/255)
            shadow_field: Continuous non-negative shadow intensity outside text
            bg_luminance: Estimated ambient background luminance
        """
        lum = self.compute_luminance(rgb_crop)
        h, w = lum.shape
        
        # High-luminance text fill (white or bright yellow)
        fill_mask = (lum > 140).astype(np.uint8) * 255
        
        # Estimate background luminance from peripheral corners
        corner_samples = np.concatenate([
            lum[:15, :15].flatten(),
            lum[:15, -15:].flatten(),
            lum[-15:, :15].flatten(),
            lum[-15:, -15:].flatten(),
        ])
        bg_lum = float(np.median(corner_samples)) if corner_samples.size > 0 else 0.0
        
        # Stroke: dark boundary adjacent to fill
        kernel = np.ones((3, 3), np.uint8)
        dilated_fill = cv2.dilate(fill_mask, kernel, iterations=4)
        stroke_mask = ((lum < max(15.0, bg_lum - 15.0)) & (dilated_fill > 0) & (fill_mask == 0)).astype(np.uint8) * 255
        
        # Combined text silhouette
        text_silhouette = fill_mask | stroke_mask
        
        # Shadow field: darkened background pixels outside the text silhouette
        # Shadow causes luminance drop below ambient background
        if bg_lum > 15.0:
            shadow_raw = np.clip(bg_lum - lum, 0, bg_lum)
        else:
            # For dark/black background, drop shadows cannot produce a dark-cast;
            # check for inverted/bright shadow or return zero
            shadow_raw = np.zeros_like(lum)
            
        shadow_raw[text_silhouette > 0] = 0.0
        
        return fill_mask, stroke_mask, shadow_raw, bg_lum

    def compute_template_correlation(
        self, shadow_field: np.ndarray, text_mask: np.ndarray
    ) -> Tuple[Optional[float], Optional[float], float, bool, str]:
        """
        Recover displacement (dx, dy) via spatial normalized cross-correlation.
        """
        if not CV2_AVAILABLE:
            return None, None, 0.0, False, "OpenCV not available"
            
        y_indices, x_indices = np.where(text_mask > 0)
        if len(y_indices) < 50:
            return None, None, 0.0, False, "Text mask has insufficient glyph pixels (< 50 px)"
            
        total_shadow = float(np.sum(shadow_field))
        if total_shadow < 100.0:
            return None, None, 0.0, False, "Inconclusive: No detectable shadow field outside text (shadow energy near zero)"
            
        y1, y2 = int(np.min(y_indices)), int(np.max(y_indices))
        x1, x2 = int(np.min(x_indices)), int(np.max(x_indices))
        pad = self.MAX_SEARCH_OFFSET
        
        template = text_mask[y1:y2+1, x1:x2+1].astype(np.float32)
        h_t, w_t = template.shape
        
        # Search window in shadow field
        sy1 = max(0, y1 - pad)
        sy2 = min(shadow_field.shape[0], y2 + pad + 1)
        sx1 = max(0, x1 - pad)
        sx2 = min(shadow_field.shape[1], x2 + pad + 1)
        
        search_area = shadow_field[sy1:sy2, sx1:sx2].astype(np.float32)
        if search_area.shape[0] < h_t or search_area.shape[1] < w_t:
            return None, None, 0.0, False, "Search area smaller than template"
            
        # Match template using normalized cross-correlation
        res = cv2.matchTemplate(search_area, template, cv2.TM_CCORR_NORMED)
        _, max_val, _, max_loc = cv2.minMaxLoc(res)
        
        # Convert match location back to relative offset from unshifted position
        expected_x = x1 - sx1
        expected_y = y1 - sy1
        dx = float(max_loc[0] - expected_x)
        dy = float(max_loc[1] - expected_y)
        
        confidence = float(max_val)
        if confidence < self.CORRELATION_THRESHOLD:
            return (
                None, None, confidence, False,
                f"Inconclusive: Peak correlation {confidence:.4f} below threshold {self.CORRELATION_THRESHOLD:.2f}"
            )
            
        return dx, dy, confidence, True, f"Identifiable: Peak correlation {confidence:.4f} at offset ({dx:.1f}, {dy:.1f})px"

    def compute_directional_profile(self, shadow_field: np.ndarray, text_mask: np.ndarray) -> Dict[str, float]:
        """Measure average shadow extension in 8 cardinal and diagonal directions."""
        if not CV2_AVAILABLE:
            return {}
            
        edges = cv2.Canny(text_mask, 50, 150)
        edge_pts = np.argwhere(edges > 0)
        if len(edge_pts) == 0:
            return {}
            
        directions = [
            ("0", (1, 0)),
            ("45", (1, 1)),
            ("90", (0, 1)),
            ("135", (-1, 1)),
            ("180", (-1, 0)),
            ("225", (-1, -1)),
            ("270", (0, -1)),
            ("315", (1, -1)),
        ]
        
        profile = {}
        h, w = shadow_field.shape
        for label, (dx, dy) in directions:
            lengths = []
            for ey, ex in edge_pts:
                r = 0
                nx, ny = ex + dx, ey + dy
                while 0 <= nx < w and 0 <= ny < h and shadow_field[ny, nx] > 2.0 and r < 30:
                    r += 1
                    nx += dx
                    ny += dy
                lengths.append(r)
            profile[label] = float(np.mean(lengths)) if lengths else 0.0
            
        return profile

    def estimate_spread_sigma(self, shadow_field: np.ndarray, text_mask: np.ndarray, dx: float, dy: float) -> Optional[float]:
        """Estimate shadow edge blur spread sigma along the offset direction."""
        mag = np.sqrt(dx**2 + dy**2)
        if mag == 0:
            return 0.0
        ux = dx / mag
        uy = dy / mag
        
        edges = cv2.Canny(text_mask, 50, 150)
        edge_pts = np.argwhere(edges > 0)
        if len(edge_pts) == 0:
            return None
            
        h, w = shadow_field.shape
        extents = []
        for ey, ex in edge_pts:
            r = 0
            while r < 30:
                nx = int(round(ex + (mag + r) * ux))
                ny = int(round(ey + (mag + r) * uy))
                if 0 <= nx < w and 0 <= ny < h:
                    if shadow_field[ny, nx] <= 2.0:
                        extents.append(r)
                        break
                else:
                    break
                r += 1
                
        if not extents:
            return None
        # Median roll-off width divided by ~2.56 approximates Gaussian sigma (10-90% transition)
        median_rolloff = float(np.median(extents))
        return float(np.clip(median_rolloff / 2.56, 0.5, 12.0))

    def compute_local_roi_rmse(
        self, shadow_field: np.ndarray, text_mask: np.ndarray, dx: Optional[float], dy: Optional[float]
    ) -> Tuple[Optional[float], float]:
        """Compute RMSE strictly within local text-and-shadow ROI to avoid empty-canvas bias."""
        if dx is None or dy is None:
            # Measure variance of shadow field in text neighborhood
            kernel = np.ones((15, 15), np.uint8)
            roi_mask = cv2.dilate(text_mask, kernel, iterations=2)
            roi_pixels = shadow_field[roi_mask > 0]
            if roi_pixels.size == 0:
                return None, 0.0
            return float(np.std(roi_pixels)), float(np.sum(roi_pixels**2))
            
        h, w = shadow_field.shape
        M = np.float32([[1, 0, dx], [0, 1, dy]])
        shifted_model = cv2.warpAffine((text_mask > 0).astype(np.float32), M, (w, h))
        
        # Dilate text mask to define local evaluation ROI
        kernel = np.ones((11, 11), np.uint8)
        roi_mask = cv2.dilate(text_mask, kernel, iterations=2)
        roi_indices = np.where(roi_mask > 0)
        
        if len(roi_indices[0]) == 0:
            return None, 0.0
            
        # Normalize shadow field in ROI for error calculation
        actual_roi = shadow_field[roi_indices]
        max_act = np.max(actual_roi) if np.max(actual_roi) > 0 else 1.0
        norm_actual = actual_roi / max_act
        
        model_roi = shifted_model[roi_indices]
        rmse = float(np.sqrt(np.mean((norm_actual - model_roi)**2)))
        shadow_energy = float(np.sum(actual_roi**2))
        
        return rmse, shadow_energy

    def analyze_crop(self, rgb_crop: np.ndarray, specimen_id: str, input_path: str, input_sha256: str) -> ShadowAnalysis:
        fill_mask, stroke_mask, shadow_field, bg_lum = self.separate_text_components(rgb_crop)
        text_mask = fill_mask | stroke_mask
        
        dx, dy, conf, is_id, diag_msg = self.compute_template_correlation(shadow_field, text_mask)
        profile = self.compute_directional_profile(shadow_field, text_mask)
        
        peak_ang = None
        peak_mag = None
        if profile:
            peak_item = max(profile.items(), key=lambda x: x[1])
            peak_ang = float(peak_item[0])
            peak_mag = peak_item[1]
            
        spread = None
        angle = None
        magnitude = None
        limitations = []
        
        if is_id and dx is not None and dy is not None:
            magnitude = float(np.sqrt(dx**2 + dy**2))
            angle = float(np.degrees(np.arctan2(dy, dx)) % 360)
            spread = self.estimate_spread_sigma(shadow_field, text_mask, dx, dy)
        else:
            limitations.append(diag_msg)
            if bg_lum <= 15.0:
                limitations.append("Pure black background: dark drop shadows cannot contrast against black canvas")
                
        roi_rmse, roi_energy = self.compute_local_roi_rmse(shadow_field, text_mask, dx, dy)
        
        params = ShadowParameters(
            offset_x_px=dx,
            offset_y_px=dy,
            spread_px=spread,
            angle_deg=angle,
            magnitude_px=magnitude,
            confidence=conf,
            is_identifiable=is_id,
            limitations=limitations,
        )
        
        # Centroids
        y_t, x_t = np.where(text_mask > 0)
        tc = (float(np.mean(x_t)), float(np.mean(y_t))) if len(x_t) > 0 else None
        
        y_s, x_s = np.where(shadow_field > 2.0)
        sc = (float(np.mean(x_s)), float(np.mean(y_s))) if len(x_s) > 0 else None
        
        analysis = ShadowAnalysis(
            specimen_id=specimen_id,
            input_path=input_path,
            input_sha256=input_sha256,
            timestamp_utc=self._get_utc_timestamp(),
            shadow_params=params,
            angular_profile=profile,
            peak_angle_deg=peak_ang,
            peak_magnitude=peak_mag,
            correlation_peak=conf,
            correlation_offset_x=dx,
            correlation_offset_y=dy,
            roi_rmse=roi_rmse,
            roi_shadow_energy=roi_energy,
            is_identifiable=is_id,
            diagnostic_message=diag_msg,
            text_centroid=tc,
            shadow_centroid=sc,
        )
        
        analysis_dict = asdict(analysis)
        analysis_json = json.dumps(analysis_dict, sort_keys=True, default=str)
        analysis.analysis_sha256 = hashlib.sha256(analysis_json.encode()).hexdigest()
        
        return analysis

    def analyze_specimen(self, specimen_path: Path, specimen_id: str) -> Optional[ShadowAnalysis]:
        rgb = self.load_specimen(specimen_path)
        if rgb is None:
            return None
        with open(specimen_path, 'rb') as f:
            input_sha256 = hashlib.sha256(f.read()).hexdigest()
        crop = self.extract_text_region(rgb, region="subtitle")
        if crop is None:
            return None
        return self.analyze_crop(
            crop, specimen_id, str(Path(specimen_path).resolve().relative_to(ROOT)), input_sha256
        )

    def analyze_frame(self, frame_path: Path, frame_id: str) -> Optional[ShadowAnalysis]:
        rgb = self.load_specimen(frame_path)
        if rgb is None:
            return None
        with open(frame_path, 'rb') as f:
            input_sha256 = hashlib.sha256(f.read()).hexdigest()
        crop = self.extract_text_region(rgb, region="frame_subtitle")
        if crop is None:
            return None
        return self.analyze_crop(
            crop, frame_id, str(Path(frame_path).resolve().relative_to(ROOT)), input_sha256
        )

    def load_manifest(self, specimen_id: str) -> Optional[Dict[str, Any]]:
        manifest_path = self.specimen_dir / "manifests" / f"{specimen_id}.json"
        if not manifest_path.exists():
            return None
        with open(manifest_path) as f:
            return json.load(f)

    def save_analysis(self, analysis: ShadowAnalysis) -> Path:
        output_path = self.manifest_dir / f"{analysis.specimen_id}_shadow.json"
        with open(output_path, 'w') as f:
            json.dump(asdict(analysis), f, indent=2)
        return output_path

    def analyze_all_specimens(self, limit: Optional[int] = None) -> List[ShadowAnalysis]:
        results = []
        specimen_files = list(self.specimen_dir.glob("*.png"))
        if limit:
            specimen_files = specimen_files[:limit]
        for i, specimen_path in enumerate(specimen_files):
            specimen_id = specimen_path.stem
            print(f"[{i+1}/{len(specimen_files)}] Analyzing {specimen_id}...")
            manifest = self.load_manifest(specimen_id)
            analysis = self.analyze_specimen(specimen_path, specimen_id)
            if analysis is not None:
                analysis.parameters = manifest
                self.save_analysis(analysis)
                results.append(analysis)
                offset_str = f"({analysis.shadow_params.offset_x_px}, {analysis.shadow_params.offset_y_px})" if analysis.is_identifiable else "Inconclusive"
                print(f"  [{'OK' if analysis.is_identifiable else 'INCONCLUSIVE'}] Offset: {offset_str}, Conf: {analysis.correlation_peak:.2f}")
            else:
                print(f"  [FAIL] {specimen_id}")
        return results

    def generate_summary(self, analyses: List[ShadowAnalysis]) -> Dict[str, Any]:
        identifiable = [a for a in analyses if a.is_identifiable and a.shadow_params and a.shadow_params.offset_x_px is not None]
        offsets_x = [a.shadow_params.offset_x_px for a in identifiable]
        offsets_y = [a.shadow_params.offset_y_px for a in identifiable]
        spreads = [a.shadow_params.spread_px for a in identifiable if a.shadow_params.spread_px is not None]
        confidences = [a.correlation_peak for a in analyses if a.correlation_peak is not None]
        rmses = [a.roi_rmse for a in identifiable if a.roi_rmse is not None]

        return {
            "phase": 4,
            "task": "TASK-ANL-02",
            "method": "spatial_template_correlation",
            "total_analyzed": len(analyses),
            "identifiable_count": len(identifiable),
            "inconclusive_count": len(analyses) - len(identifiable),
            "timestamp_utc": self._get_utc_timestamp(),
            "statistics": {
                "offset_x": {"mean": float(np.mean(offsets_x)), "std": float(np.std(offsets_x))} if offsets_x else None,
                "offset_y": {"mean": float(np.mean(offsets_y)), "std": float(np.std(offsets_y))} if offsets_y else None,
                "spread": {"mean": float(np.mean(spreads)), "std": float(np.std(spreads))} if spreads else None,
                "confidence": {"mean": float(np.mean(confidences)), "std": float(np.std(confidences))} if confidences else None,
                "roi_rmse": {"mean": float(np.mean(rmses)), "std": float(np.std(rmses))} if rmses else None,
            },
            "specimens": [a.specimen_id for a in analyses],
        }


def main():
    parser = argparse.ArgumentParser(description="SIDE Directional Shadow Forensics Analyzer")
    parser.add_argument("--frame", type=str, help="Path to a single video frame to analyze")
    parser.add_argument("--frame-id", type=str, default="frame", help="Identifier for the single video frame")
    parser.add_argument("--limit", type=int, help="Limit number of specimens to analyze")
    parser.add_argument("--specimen-dir", type=str, default=str(SPECIMEN_DIR), help="Path to specimen directory")
    parser.add_argument("--output-dir", type=str, default=str(OUTPUT_DIR), help="Path to output directory")
    args = parser.parse_args()

    analyzer = ShadowAnalyzer(specimen_dir=Path(args.specimen_dir), output_dir=Path(args.output_dir))

    if args.frame:
        frame_path = Path(args.frame)
        res = analyzer.analyze_frame(frame_path, args.frame_id)
        if res:
            out_file = analyzer.save_analysis(res)
            print(f"Saved frame shadow analysis to: {out_file}")
            print(f"  Identifiable: {res.is_identifiable}")
            print(f"  Diagnostic:   {res.diagnostic_message}")
            if res.shadow_params:
                print(f"  Offset:       ({res.shadow_params.offset_x_px}, {res.shadow_params.offset_y_px})")
                print(f"  Confidence:   {res.shadow_params.confidence:.4f}")
        return

    analyses = analyzer.analyze_all_specimens(limit=args.limit)
    summary = analyzer.generate_summary(analyses)
    summary_path = analyzer.output_dir / "shadow_analysis_summary.json"
    with open(summary_path, 'w') as f:
        json.dump(summary, f, indent=2)
    print(f"Saved shadow summary to: {summary_path}")


if __name__ == "__main__":
    main()
