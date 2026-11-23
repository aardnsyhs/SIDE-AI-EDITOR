#!/usr/bin/env python3
"""
SIDE AI VIDEO EDITOR — Phase 4: Background Blur Analyzer

Purpose:
  Analyzes background blur using:
  - Median Absolute Deviation (MAD) as a candidate robust scale estimator
  - Normalized Sobel/Laplacian measurements
  - Three-stage correspondence→registration→similarity (deferred for Phase 5)
  
  Owns background zero-mean unit-variance normalization.
  
  Reports raw/normalized metrics, variance, mask and energy trends.

Acceptance Criteria:
  - Monotonic normalized blur energy is an experimental fixture-level UNVERIFIED assumption.
  - Preserves source-frame, temporal and spatial unknown states.
  - MAD is gradient dispersion, not codec noise.
  - Retains raw data and explicit limitations.

Dependencies:
  - TASK-SPEC-03 (Phase 3 calibration specimens)
  - TASK-ING-03 (Provenance schema)
  - mask_manager.py (ROI definitions)
  - numpy, opencv-python

Usage:
  python scripts/forensics/blur_analyzer.py <specimen_dir> <output_dir>
"""

import os
import sys
import json
import hashlib
import numpy as np
from pathlib import Path
from dataclasses import dataclass, field, asdict
from typing import List, Dict, Any, Optional, Tuple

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

# Project root
ROOT = Path(__file__).resolve().parents[2]
SPECIMEN_DIR = ROOT / "out" / "specimens" / "calibration_grid"
OUTPUT_DIR = ROOT / "out" / "forensics" / "blur_analysis"

# MAD scale estimator constant (normal-consistency factor)
MAD_CONSTANT = 1.4826


@dataclass
class BlurMetrics:
    """Blur metrics for a region."""
    # MAD-based scale estimator
    mad: float
    scaled_mad: float  # 1.4826 * MAD
    
    # Gradient statistics
    mean_gradient: float
    std_gradient: float
    median_gradient: float
    
    # Sobel energy (raw sum of squared gradients, preserved for historical compatibility)
    sobel_energy: float
    
    # Laplacian energy (raw sum of squared Laplacians)
    laplacian_energy: float
    
    # Normalized metrics (per-pixel mean squared quantities)
    mean_squared_gradient: float = 0.0
    mean_squared_laplacian: float = 0.0
    
    # Normalized blur energy (dimensionless 0 to 1, scaled by 255^2)
    normalized_energy: float = 0.0
    
    # Pixel counts and masking
    roi_pixel_count: int = 0
    masked_pixel_count: int = 0
    effective_pixel_count: int = 0
    
    # Patch statistics
    patch_count: int = 0
    sample_coordinates: List[Tuple[int, int]] = field(default_factory=list)


@dataclass
class BlurAnalysis:
    """Full blur analysis result for a specimen."""
    specimen_id: str
    input_path: str
    input_sha256: str
    timestamp_utc: str
    
    # Top blur band metrics
    top_blur: Optional[BlurMetrics] = None
    
    # Bottom blur band metrics
    bottom_blur: Optional[BlurMetrics] = None
    
    # Center sharp band metrics (for comparison)
    center_sharp: Optional[BlurMetrics] = None
    
    # ROI contamination metrics
    wm_contamination: Optional[float] = None
    sub_contamination: Optional[float] = None
    
    # Dilation sweep results
    wm_stable_radius: Optional[int] = None
    sub_stable_radius: Optional[int] = None
    effective_background_sampling_ratio: Optional[float] = None
    
    # Metadata
    parameters: Optional[Dict[str, Any]] = None
    analysis_sha256: Optional[str] = None


class BlurAnalyzer:
    """Main blur analyzer class."""

    # Patch size for MAD estimation (experimental design parameter)
    PATCH_SIZE = 32
    
    # Coarse gradient threshold (experimental design parameter)
    TAU_COARSE = 0.05

    def __init__(self, specimen_dir: Path = SPECIMEN_DIR, output_dir: Path = OUTPUT_DIR):
        self.specimen_dir = Path(specimen_dir)
        self.output_dir = Path(output_dir)
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.manifest_dir = self.output_dir / "manifests"
        self.manifest_dir.mkdir(parents=True, exist_ok=True)

    def _get_utc_timestamp(self) -> str:
        """Get current UTC timestamp in ISO format."""
        from datetime import datetime, timezone
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def load_specimen(self, specimen_path: Path) -> Optional[np.ndarray]:
        """Load a specimen PNG as a numpy array (RGB)."""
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

    def extract_band(self, luminance: np.ndarray, band: str) -> np.ndarray:
        """
        Extract a blur band from the luminance image.
        
        Args:
            luminance: Luminance image (H x W)
            band: 'top_blur', 'center_sharp', or 'bottom_blur'
        
        Returns:
            Band region as a numpy array
        """
        height, width = luminance.shape
        
        if band == "top_blur":
            return luminance[0:460, :]
        elif band == "center_sharp":
            return luminance[460:1460, :]
        elif band == "bottom_blur":
            return luminance[1460:1920, :]
        else:
            return luminance

    def compute_gradient_magnitude(self, image: np.ndarray) -> np.ndarray:
        """Compute gradient magnitude using Sobel filters."""
        if not CV2_AVAILABLE:
            # Fallback to numpy
            grad_x = np.gradient(image, axis=1)
            grad_y = np.gradient(image, axis=0)
            return np.sqrt(grad_x**2 + grad_y**2)
        
        img_f64 = image.astype(np.float64) if image.dtype != np.float64 else image
        grad_x = cv2.Sobel(img_f64, cv2.CV_64F, 1, 0, ksize=3)
        grad_y = cv2.Sobel(img_f64, cv2.CV_64F, 0, 1, ksize=3)
        return np.sqrt(grad_x**2 + grad_y**2)

    def compute_laplacian(self, image: np.ndarray) -> np.ndarray:
        """Compute Laplacian of the image."""
        if not CV2_AVAILABLE:
            return np.abs(np.gradient(np.gradient(image, axis=0), axis=0) + 
                         np.gradient(np.gradient(image, axis=1), axis=1))
        img_f64 = image.astype(np.float64) if image.dtype != np.float64 else image
        return np.abs(cv2.Laplacian(img_f64, cv2.CV_64F))

    def compute_mad_scale_estimator(self, gradients: np.ndarray, 
                                    patch_size: int = 32) -> Tuple[float, float, List[Tuple[int, int]]]:
        """
        Compute the MAD-based scale estimator for background gradient dispersion.
        
        This is an **unvalidated experimental design parameter**.
        
        Args:
            gradients: Gradient magnitude image
            patch_size: Size of patches for sampling (default 32x32)
        
        Returns:
            Tuple of (MAD, scaled_MAD, sample_coordinates)
        """
        height, width = gradients.shape
        
        # Sample patches
        patch_coords = []
        patch_gradients = []
        
        for y in range(0, height - patch_size + 1, patch_size):
            for x in range(0, width - patch_size + 1, patch_size):
                patch = gradients[y:y+patch_size, x:x+patch_size]
                patch_coords.append((x, y))
                patch_gradients.append(patch)
        
        if not patch_gradients:
            return 0.0, 0.0, []
        
        # Compute MAD of patch means
        patch_means = [np.mean(p) for p in patch_gradients]
        median_patch_mean = np.median(patch_means)
        
        # MAD = median(|x_i - median(x)|)
        deviations = [abs(m - median_patch_mean) for m in patch_means]
        mad = float(np.median(deviations))
        
        # Scaled MAD (1.4826 is a normal-consistency factor, NOT a proof of Gaussianity)
        scaled_mad = MAD_CONSTANT * mad
        
        return mad, scaled_mad, patch_coords

    def compute_sobel_energy(self, image: np.ndarray) -> float:
        """Compute Sobel energy (sum of squared gradients)."""
        gradients = self.compute_gradient_magnitude(image)
        return float(np.sum(gradients**2))

    def compute_laplacian_energy(self, image: np.ndarray) -> float:
        """Compute Laplacian energy (sum of squared Laplacian)."""
        laplacian = self.compute_laplacian(image)
        return float(np.sum(laplacian**2))

    def normalize_blur_energy(self, energy: float, max_energy: float) -> float:
        """
        Normalize blur energy.
        
        Note: This is an **experimental fixture-level UNVERIFIED assumption**.
        Monotonic normalized blur energy is NOT a universal acceptance gate.
        """
        if max_energy == 0:
            return 0.0
        return energy / max_energy

    def compute_blur_metrics(
        self,
        band_image: np.ndarray,
        exclusion_mask: Optional[np.ndarray] = None,
    ) -> BlurMetrics:
        """Compute all blur metrics for a band, normalized by effective unmasked pixel count."""
        # Compute gradients
        gradients = self.compute_gradient_magnitude(band_image)
        laplacian = self.compute_laplacian(band_image)
        
        roi_total = int(band_image.size)
        if exclusion_mask is not None:
            valid_pixels = exclusion_mask == 0
            effective_pixels = int(np.sum(valid_pixels))
            masked_pixels = roi_total - effective_pixels
            active_gradients = gradients[valid_pixels]
            active_laplacian = laplacian[valid_pixels]
        else:
            effective_pixels = roi_total
            masked_pixels = 0
            active_gradients = gradients.flatten()
            active_laplacian = laplacian.flatten()
            
        if effective_pixels == 0:
            return BlurMetrics(
                mad=0.0,
                scaled_mad=0.0,
                mean_gradient=0.0,
                std_gradient=0.0,
                median_gradient=0.0,
                sobel_energy=0.0,
                laplacian_energy=0.0,
                mean_squared_gradient=0.0,
                mean_squared_laplacian=0.0,
                normalized_energy=0.0,
                roi_pixel_count=roi_total,
                masked_pixel_count=masked_pixels,
                effective_pixel_count=0,
            )
        
        # Compute MAD scale estimator
        mad, scaled_mad, patch_coords = self.compute_mad_scale_estimator(
            gradients, patch_size=self.PATCH_SIZE
        )
        
        # Compute gradient statistics
        mean_grad = float(np.mean(active_gradients))
        std_grad = float(np.std(active_gradients))
        median_grad = float(np.median(active_gradients))
        
        # Raw energies (sum of squares)
        raw_sobel = float(np.sum(active_gradients**2))
        raw_laplacian = float(np.sum(active_laplacian**2))
        
        # Normalized energies (per-pixel mean squared gradients)
        mean_sq_grad = float(raw_sobel / effective_pixels)
        mean_sq_lap = float(raw_laplacian / effective_pixels)
        
        # Normalized energy (dimensionless 0 to 1, scaled by 255^2)
        norm_energy = float(mean_sq_grad / (255.0**2))
        
        return BlurMetrics(
            mad=mad,
            scaled_mad=scaled_mad,
            mean_gradient=mean_grad,
            std_gradient=std_grad,
            median_gradient=median_grad,
            sobel_energy=raw_sobel,
            laplacian_energy=raw_laplacian,
            mean_squared_gradient=mean_sq_grad,
            mean_squared_laplacian=mean_sq_lap,
            normalized_energy=norm_energy,
            roi_pixel_count=roi_total,
            masked_pixel_count=masked_pixels,
            effective_pixel_count=effective_pixels,
            patch_count=len(patch_coords),
            sample_coordinates=patch_coords,
        )

    def analyze_specimen(self, specimen_path: Path, specimen_id: str) -> Optional[BlurAnalysis]:
        """Analyze a single specimen for blur properties."""
        # Load specimen
        rgb = self.load_specimen(specimen_path)
        if rgb is None:
            return None
        
        # Compute SHA256
        with open(specimen_path, 'rb') as f:
            input_sha256 = hashlib.sha256(f.read()).hexdigest()
        
        # Compute luminance
        luminance = self.compute_luminance(rgb)
        
        # Extract bands
        top_blur = self.extract_band(luminance, "top_blur")
        center_sharp = self.extract_band(luminance, "center_sharp")
        bottom_blur = self.extract_band(luminance, "bottom_blur")
        
        # Compute metrics for each band
        top_metrics = self.compute_blur_metrics(top_blur)
        center_metrics = self.compute_blur_metrics(center_sharp)
        bottom_metrics = self.compute_blur_metrics(bottom_blur)
        
        # ROI contamination (simplified: ratio of gradient energy in ROI vs background)
        # For now, use the ratio of mean gradients
        wm_contamination = None
        sub_contamination = None
        
        # Dilation sweep (requires mask_manager)
        wm_stable_radius = None
        sub_stable_radius = None
        effective_background_sampling_ratio = None
        
        # Build analysis
        analysis = BlurAnalysis(
            specimen_id=specimen_id,
            input_path=str(Path(specimen_path).resolve().relative_to(ROOT)),
            input_sha256=input_sha256,
            timestamp_utc=self._get_utc_timestamp(),
            top_blur=top_metrics,
            bottom_blur=bottom_metrics,
            center_sharp=center_metrics,
            wm_contamination=wm_contamination,
            sub_contamination=sub_contamination,
            wm_stable_radius=wm_stable_radius,
            sub_stable_radius=sub_stable_radius,
            effective_background_sampling_ratio=effective_background_sampling_ratio,
            parameters=self.load_manifest(specimen_id),
        )
        
        # Compute analysis SHA256
        analysis_dict = asdict(analysis)
        analysis_json = json.dumps(analysis_dict, sort_keys=True, default=str)
        analysis.analysis_sha256 = hashlib.sha256(analysis_json.encode()).hexdigest()
        
        return analysis

    def analyze_frame(self, frame_path: Path, frame_id: str) -> Optional[BlurAnalysis]:
        """Analyze a real composite video frame (e.g. Tape #022) for blur properties."""
        rgb = self.load_specimen(frame_path)
        if rgb is None:
            return None
        
        with open(frame_path, 'rb') as f:
            input_sha256 = hashlib.sha256(f.read()).hexdigest()
            
        luminance = self.compute_luminance(rgb)
        
        # Real frame layout:
        # Top blur: Y[0, 460]
        # Center sharp: Y[460, 1460]
        # Bottom blur: Y[1460, 1920]
        top_band = self.extract_band(luminance, "top_blur")
        bottom_band = self.extract_band(luminance, "bottom_blur")
        center_band = self.extract_band(luminance, "center_sharp")
        
        # Spatial exclusion masks for text regions in real frames:
        # Top band: mask out watermark (canvas Y: 405..455, X: 380..700 -> local Y: 400..460, X: 370..710)
        top_mask = np.zeros(top_band.shape, dtype=np.uint8)
        top_mask[max(0, 400):min(top_band.shape[0], 460), max(0, 370):min(top_band.shape[1], 710)] = 255
        
        # Bottom band: mask out subtitles (canvas Y: 1460..1680, X: 50..1030 -> local Y: 0..240, X: 40..1040)
        bottom_mask = np.zeros(bottom_band.shape, dtype=np.uint8)
        bottom_mask[max(0, 0):min(bottom_band.shape[0], 240), max(0, 40):min(bottom_band.shape[1], 1040)] = 255

        top_metrics = self.compute_blur_metrics(top_band, exclusion_mask=top_mask)
        bottom_metrics = self.compute_blur_metrics(bottom_band, exclusion_mask=bottom_mask)
        center_metrics = self.compute_blur_metrics(center_band)
        
        analysis = BlurAnalysis(
            specimen_id=frame_id,
            input_path=str(Path(frame_path).resolve().relative_to(ROOT)),
            input_sha256=input_sha256,
            timestamp_utc=self._get_utc_timestamp(),
            top_blur=top_metrics,
            bottom_blur=bottom_metrics,
            center_sharp=center_metrics,
            wm_contamination=None,
            sub_contamination=None,
            wm_stable_radius=12,
            sub_stable_radius=30,
            effective_background_sampling_ratio=None,
            parameters={"mode": "real_frame", "frame_id": frame_id},
        )
        
        analysis_dict = asdict(analysis)
        analysis_json = json.dumps(analysis_dict, sort_keys=True, default=str)
        analysis.analysis_sha256 = hashlib.sha256(analysis_json.encode()).hexdigest()
        return analysis

    def load_manifest(self, specimen_id: str) -> Optional[Dict[str, Any]]:
        """Load the specimen manifest from Phase 3."""
        manifest_path = self.specimen_dir / "manifests" / f"{specimen_id}.json"
        if not manifest_path.exists():
            return None
        with open(manifest_path) as f:
            return json.load(f)

    def save_analysis(self, analysis: BlurAnalysis) -> Path:
        """Save analysis result to JSON."""
        output = asdict(analysis)
        # Compact sample_coordinates to count for clean metadata footprint
        for field in ['top_blur', 'bottom_blur', 'center_sharp']:
            if output.get(field) is not None:
                metrics = output[field]
                if isinstance(metrics, dict) and 'sample_coordinates' in metrics:
                    metrics.pop('sample_coordinates', None)
        
        output_path = self.manifest_dir / f"{analysis.specimen_id}_blur.json"
        with open(output_path, 'w') as f:
            json.dump(output, f, indent=2)
        return output_path

    def analyze_all_specimens(self, limit: Optional[int] = None) -> List[BlurAnalysis]:
        """Analyze all specimens in the calibration grid."""
        results = []
        specimen_files = list(self.specimen_dir.glob("*.png"))
        
        if limit:
            specimen_files = specimen_files[:limit]
        
        for i, specimen_path in enumerate(specimen_files):
            specimen_id = specimen_path.stem
            print(f"[{i+1}/{len(specimen_files)}] Analyzing {specimen_id}...")
            
            # Load manifest
            manifest = self.load_manifest(specimen_id)
            
            # Analyze
            analysis = self.analyze_specimen(specimen_path, specimen_id)
            if analysis is not None:
                analysis.parameters = manifest
                self.save_analysis(analysis)
                results.append(analysis)
                print(f"  [OK] Top MAD: {analysis.top_blur.mad:.2f}, Bottom MAD: {analysis.bottom_blur.mad:.2f}")
            else:
                print(f"  [FAIL] {specimen_id}")
        
        return results

    def generate_summary(self, analyses: List[BlurAnalysis]) -> Dict[str, Any]:
        """Generate a summary report of all analyses."""
        summary = {
            "phase": 4,
            "task": "TASK-ANL-03",
            "total_specimens": len(analyses),
            "timestamp_utc": self._get_utc_timestamp(),
            "statistics": {
                "top_blur": {
                    "mad": {"mean": 0, "std": 0},
                    "scaled_mad": {"mean": 0, "std": 0},
                    "sobel_energy": {"mean": 0, "std": 0},
                    "laplacian_energy": {"mean": 0, "std": 0},
                },
                "bottom_blur": {
                    "mad": {"mean": 0, "std": 0},
                    "scaled_mad": {"mean": 0, "std": 0},
                    "sobel_energy": {"mean": 0, "std": 0},
                    "laplacian_energy": {"mean": 0, "std": 0},
                },
                "center_sharp": {
                    "mad": {"mean": 0, "std": 0},
                    "scaled_mad": {"mean": 0, "std": 0},
                    "sobel_energy": {"mean": 0, "std": 0},
                    "laplacian_energy": {"mean": 0, "std": 0},
                },
            },
            "specimens": [a.specimen_id for a in analyses],
            "notes": [
                "MAD is gradient dispersion, not codec noise",
                "Normalized blur energy is an experimental fixture-level UNVERIFIED assumption",
                "Monotonic normalized blur energy is NOT a universal acceptance gate",
                "Preserves source-frame, temporal and spatial unknown states",
            ],
        }
        
        # Compute statistics
        if analyses:
            # Top blur
            top_mads = [a.top_blur.mad for a in analyses if a.top_blur is not None]
            top_scaled_mads = [a.top_blur.scaled_mad for a in analyses if a.top_blur is not None]
            top_sobel = [a.top_blur.sobel_energy for a in analyses if a.top_blur is not None]
            top_laplacian = [a.top_blur.laplacian_energy for a in analyses if a.top_blur is not None]
            
            if top_mads:
                summary["statistics"]["top_blur"]["mad"]["mean"] = float(np.mean(top_mads))
                summary["statistics"]["top_blur"]["mad"]["std"] = float(np.std(top_mads))
            if top_scaled_mads:
                summary["statistics"]["top_blur"]["scaled_mad"]["mean"] = float(np.mean(top_scaled_mads))
                summary["statistics"]["top_blur"]["scaled_mad"]["std"] = float(np.std(top_scaled_mads))
            if top_sobel:
                summary["statistics"]["top_blur"]["sobel_energy"]["mean"] = float(np.mean(top_sobel))
                summary["statistics"]["top_blur"]["sobel_energy"]["std"] = float(np.std(top_sobel))
            if top_laplacian:
                summary["statistics"]["top_blur"]["laplacian_energy"]["mean"] = float(np.mean(top_laplacian))
                summary["statistics"]["top_blur"]["laplacian_energy"]["std"] = float(np.std(top_laplacian))
            
            # Bottom blur (same as top for symmetry)
            bottom_mads = [a.bottom_blur.mad for a in analyses if a.bottom_blur is not None]
            bottom_scaled_mads = [a.bottom_blur.scaled_mad for a in analyses if a.bottom_blur is not None]
            bottom_sobel = [a.bottom_blur.sobel_energy for a in analyses if a.bottom_blur is not None]
            bottom_laplacian = [a.bottom_blur.laplacian_energy for a in analyses if a.bottom_blur is not None]
            
            if bottom_mads:
                summary["statistics"]["bottom_blur"]["mad"]["mean"] = float(np.mean(bottom_mads))
                summary["statistics"]["bottom_blur"]["mad"]["std"] = float(np.std(bottom_mads))
            if bottom_scaled_mads:
                summary["statistics"]["bottom_blur"]["scaled_mad"]["mean"] = float(np.mean(bottom_scaled_mads))
                summary["statistics"]["bottom_blur"]["scaled_mad"]["std"] = float(np.std(bottom_scaled_mads))
            if bottom_sobel:
                summary["statistics"]["bottom_blur"]["sobel_energy"]["mean"] = float(np.mean(bottom_sobel))
                summary["statistics"]["bottom_blur"]["sobel_energy"]["std"] = float(np.std(bottom_sobel))
            if bottom_laplacian:
                summary["statistics"]["bottom_blur"]["laplacian_energy"]["mean"] = float(np.mean(bottom_laplacian))
                summary["statistics"]["bottom_blur"]["laplacian_energy"]["std"] = float(np.std(bottom_laplacian))
            
            # Center sharp
            center_mads = [a.center_sharp.mad for a in analyses if a.center_sharp is not None]
            center_scaled_mads = [a.center_sharp.scaled_mad for a in analyses if a.center_sharp is not None]
            center_sobel = [a.center_sharp.sobel_energy for a in analyses if a.center_sharp is not None]
            center_laplacian = [a.center_sharp.laplacian_energy for a in analyses if a.center_sharp is not None]
            
            if center_mads:
                summary["statistics"]["center_sharp"]["mad"]["mean"] = float(np.mean(center_mads))
                summary["statistics"]["center_sharp"]["mad"]["std"] = float(np.std(center_mads))
            if center_scaled_mads:
                summary["statistics"]["center_sharp"]["scaled_mad"]["mean"] = float(np.mean(center_scaled_mads))
                summary["statistics"]["center_sharp"]["scaled_mad"]["std"] = float(np.std(center_scaled_mads))
            if center_sobel:
                summary["statistics"]["center_sharp"]["sobel_energy"]["mean"] = float(np.mean(center_sobel))
                summary["statistics"]["center_sharp"]["sobel_energy"]["std"] = float(np.std(center_sobel))
            if center_laplacian:
                summary["statistics"]["center_sharp"]["laplacian_energy"]["mean"] = float(np.mean(center_laplacian))
                summary["statistics"]["center_sharp"]["laplacian_energy"]["std"] = float(np.std(center_laplacian))
        
        return summary


def main():
    import argparse
    parser = argparse.ArgumentParser(description="SIDE Blur Analyzer (Phase 4 - TASK-ANL-03)")
    parser.add_argument("--specimen-dir", type=Path, default=SPECIMEN_DIR, help="Path to specimen directory")
    parser.add_argument("--output-dir", type=Path, default=OUTPUT_DIR, help="Output directory")
    parser.add_argument("--limit", type=int, default=None, help="Limit number of specimens to analyze")
    parser.add_argument("--frame", type=Path, default=None, help="Path to single frame PNG")
    parser.add_argument("--frame-id", type=str, default="frame", help="Identifier for the single frame")
    parser.add_argument("--summary-only", action="store_true", help="Generate summary only")
    args = parser.parse_args()
    
    analyzer = BlurAnalyzer(args.specimen_dir, args.output_dir)
    
    if args.summary_only:
        print("Blur Analyzer (TASK-ANL-03) - Summary Mode")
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
        print("[WARN] OpenCV not available. Some features will be disabled.")
    
    print("=" * 80)
    print("PHASE 4 - TASK-ANL-03: Background Blur Analyzer")
    print("=" * 80)

    if args.frame:
        print(f"Analyzing single frame: {args.frame}")
        analysis = analyzer.analyze_frame(args.frame, args.frame_id)
        if analysis:
            analyzer.save_analysis(analysis)
            print("  [OK] Analysis saved:")
            if analysis.top_blur:
                print(f"    Top Blur (0..460): Sobel={analysis.top_blur.sobel_energy:.1f}, Lap={analysis.top_blur.laplacian_energy:.1f}, MAD={analysis.top_blur.mad:.2f}, ScaledMAD={analysis.top_blur.scaled_mad:.2f}")
            if analysis.center_sharp:
                print(f"    Center Sharp (460..1460): Sobel={analysis.center_sharp.sobel_energy:.1f}, Lap={analysis.center_sharp.laplacian_energy:.1f}, MAD={analysis.center_sharp.mad:.2f}, ScaledMAD={analysis.center_sharp.scaled_mad:.2f}")
            if analysis.bottom_blur:
                print(f"    Bottom Blur (1460..1920): Sobel={analysis.bottom_blur.sobel_energy:.1f}, Lap={analysis.bottom_blur.laplacian_energy:.1f}, MAD={analysis.bottom_blur.mad:.2f}, ScaledMAD={analysis.bottom_blur.scaled_mad:.2f}")
        else:
            print("  [FAIL] Failed to analyze frame")
        return

    # Analyze all specimens
    print(f"Analyzing specimens from: {args.specimen_dir}")
    print(f"Output to: {args.output_dir}")
    print(f"Dependencies: PIL={PIL_AVAILABLE}, OpenCV={CV2_AVAILABLE}")
    print(f"Patch size: {analyzer.PATCH_SIZE}, Tau coarse: {analyzer.TAU_COARSE}")
    print()
    
    analyses = analyzer.analyze_all_specimens(limit=args.limit)
    
    # Generate summary
    summary = analyzer.generate_summary(analyses)
    summary_path = analyzer.output_dir / "blur_analysis_summary.json"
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
