#!/usr/bin/env python3
"""
SIDE AI VIDEO EDITOR — Phase 4: Spatial Mask Manager

Purpose:
  Exclusively owns spatial ROI definitions and mutual exclusion dilation mask generation.
  
  Supports:
  - ROI contamination checks
  - Dilation sensitivity sweeps
  - Continuous parametric sweeps for watermark and subtitle regions

Acceptance Criteria:
  - Provides spatial ROI definitions for watermark and subtitle regions.
  - Generates mutual exclusion dilation masks.
  - Evaluates annular gradient energy for contamination boundary checks.

Dependencies:
  - numpy, opencv-python

Usage:
  python scripts/forensics/mask_manager.py <config_path>
"""

import json
import numpy as np
from pathlib import Path
from dataclasses import dataclass, asdict
from typing import List, Dict, Any, Optional, Tuple

try:
    import cv2
    CV2_AVAILABLE = True
except ImportError:
    CV2_AVAILABLE = False

# Project root
ROOT = Path(__file__).resolve().parents[2]


@dataclass
class ROI:
    """Region of Interest definition."""
    name: str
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
    
    def to_mask(self, shape: Tuple[int, int]) -> np.ndarray:
        """Create a binary mask for this ROI."""
        mask = np.zeros(shape, dtype=np.uint8)
        mask[self.y_min:self.y_max, self.x_min:self.x_max] = 255
        return mask


@dataclass
class DilationMask:
    """Dilation mask with contamination boundary checks."""
    roi: ROI
    radius: int
    mask: np.ndarray
    annular_energy: float
    is_stabilized: bool


class MaskManager:
    """Manages spatial ROIs and dilation masks."""

    # Default radii for watermark and subtitle
    DEFAULT_R_WM = 12  # px
    DEFAULT_R_SUB = 30  # px
    
    # Sweep ranges
    R_WM_SWEEP = range(6, 25, 2)  # 6, 8, ..., 24
    R_SUB_SWEEP = range(15, 61, 5)  # 15, 20, ..., 60

    def __init__(self, canvas_width: int = 1080, canvas_height: int = 1920):
        self.canvas_width = canvas_width
        self.canvas_height = canvas_height
        self.rois: Dict[str, ROI] = {}
        self._initialize_rois()

    def _initialize_rois(self):
        """Initialize default ROIs for SIDE layout."""
        # Based on config/layout.json: 460px top blur, 1000px center, 460px bottom blur
        # Watermark: Y=428 (32px above seam at Y=460)
        # Subtitle: Y=1562 (center of bottom band)
        
        # Watermark ROI (centered horizontally, around Y=428)
        wm_height = 50  # Approximate watermark height
        wm_y_min = max(0, 428 - wm_height // 2)
        wm_y_max = min(self.canvas_height, 428 + wm_height // 2)
        wm_x_min = self.canvas_width // 4  # Centered
        wm_x_max = 3 * self.canvas_width // 4
        self.rois["watermark"] = ROI(
            name="watermark",
            x_min=wm_x_min,
            y_min=wm_y_min,
            x_max=wm_x_max,
            y_max=wm_y_max,
        )
        
        # Subtitle ROI (centered horizontally, around Y=1562)
        sub_height = 60  # Approximate subtitle height
        sub_y_min = max(0, 1562 - sub_height // 2)
        sub_y_max = min(self.canvas_height, 1562 + sub_height // 2)
        sub_x_min = self.canvas_width // 4
        sub_x_max = 3 * self.canvas_width // 4
        self.rois["subtitle"] = ROI(
            name="subtitle",
            x_min=sub_x_min,
            y_min=sub_y_min,
            x_max=sub_x_max,
            y_max=sub_y_max,
        )
        
        # Top blur band
        self.rois["top_blur"] = ROI(
            name="top_blur",
            x_min=0,
            y_min=0,
            x_max=self.canvas_width,
            y_max=460,
        )
        
        # Center sharp band
        self.rois["center_sharp"] = ROI(
            name="center_sharp",
            x_min=0,
            y_min=460,
            x_max=self.canvas_width,
            y_max=1460,
        )
        
        # Bottom blur band
        self.rois["bottom_blur"] = ROI(
            name="bottom_blur",
            x_min=0,
            y_min=1460,
            x_max=self.canvas_width,
            y_max=self.canvas_height,
        )

    def get_roi(self, name: str) -> Optional[ROI]:
        """Get an ROI by name."""
        return self.rois.get(name)

    def create_dilation_mask(self, roi: ROI, radius: int) -> np.ndarray:
        """Create a dilation mask for an ROI."""
        if not CV2_AVAILABLE:
            raise RuntimeError("OpenCV is required for dilation mask generation")
        
        # Create ROI mask
        mask = roi.to_mask((self.canvas_height, self.canvas_width))
        
        # Dilate
        kernel = np.ones((radius, radius), np.uint8)
        dilated = cv2.dilate(mask, kernel, iterations=1)
        
        return dilated

    def compute_annular_gradient_energy(self, image: np.ndarray, roi: ROI,
                                         inner_radius: int, outer_radius: int) -> float:
        """
        Compute annular gradient energy for contamination boundary checks.
        Computes the average gradient magnitude in the annular band between
        inner_radius and outer_radius around the ROI contour.
        """
        if not CV2_AVAILABLE:
            return 0.0
        
        # Compute gradients
        grad_x = cv2.Sobel(image, cv2.CV_64F, 1, 0, ksize=3)
        grad_y = cv2.Sobel(image, cv2.CV_64F, 0, 1, ksize=3)
        gradient_magnitude = np.sqrt(grad_x**2 + grad_y**2)
        
        # Annular mask: dilation(outer) minus dilation(inner)
        inner_mask = self.create_dilation_mask(roi, inner_radius) if inner_radius > 0 else roi.to_mask(image.shape[:2])
        outer_mask = self.create_dilation_mask(roi, outer_radius)
        annular_mask = (outer_mask > 0) & (inner_mask == 0)
        
        if np.any(annular_mask):
            return float(np.mean(gradient_magnitude[annular_mask]))
        return 0.0

    def compute_annular_edge_energy(self, roi: ROI,
                                     inner_radius: int, outer_radius: int) -> float:
        """
        Compute annular pixel area for an ROI between inner and outer dilation radii.
        """
        inner_mask = self.create_dilation_mask(roi, inner_radius) if inner_radius > 0 else roi.to_mask((self.canvas_height, self.canvas_width))
        outer_mask = self.create_dilation_mask(roi, outer_radius)
        annular_mask = (outer_mask > 0) & (inner_mask == 0)
        return float(np.sum(annular_mask))

    def sweep_dilation_radius(self, roi_name: str, 
                             min_radius: int = 6, max_radius: int = 24, step: int = 2,
                             image: Optional[np.ndarray] = None) -> List[DilationMask]:
        """
        Perform a continuous parametric sweep of dilation radii.
        
        Args:
            roi_name: Name of the ROI to sweep
            min_radius: Minimum radius
            max_radius: Maximum radius
            step: Step size
            image: Optional image to compute gradient energy, otherwise uses annular pixel area
        
        Returns:
            List of DilationMask objects with contamination metrics
        """
        roi = self.get_roi(roi_name)
        if roi is None:
            return []
        
        results = []
        for radius in range(min_radius, max_radius + 1, step):
            mask = self.create_dilation_mask(roi, radius)
            inner_r = max(0, radius - step)
            
            if image is not None:
                annular_energy = self.compute_annular_gradient_energy(image, roi, inner_r, radius)
            else:
                annular_energy = self.compute_annular_edge_energy(roi, inner_r, radius)
            
            # Check if stabilized (energy change rate flattens)
            is_stabilized = False
            if len(results) >= 2:
                prev_energy = results[-1].annular_energy
                prev_prev_energy = results[-2].annular_energy
                if prev_prev_energy > 0:
                    rel_change = abs(prev_energy - prev_prev_energy) / prev_prev_energy
                    if rel_change < 0.15:
                        is_stabilized = True
                elif prev_energy == prev_prev_energy:
                    is_stabilized = True
            
            results.append(DilationMask(
                roi=roi,
                radius=radius,
                mask=mask,
                annular_energy=annular_energy,
                is_stabilized=is_stabilized,
            ))
        
        return results

    def find_stable_radius(self, roi_name: str, 
                           min_radius: int = 6, max_radius: int = 24, step: int = 2,
                           image: Optional[np.ndarray] = None) -> Optional[int]:
        """
        Find the radius where annular energy stabilizes.
        """
        dilation_masks = self.sweep_dilation_radius(roi_name, min_radius, max_radius, step, image=image)
        for dm in dilation_masks:
            if dm.is_stabilized:
                return dm.radius
        return None

    def compute_effective_background_sampling_ratio(self, roi_name: str, 
                                                     dilation_radius: int) -> float:
        """
        Compute the effective background sampling ratio after dilation.
        
        Args:
            roi_name: Name of the ROI
            dilation_radius: Dilation radius
        
        Returns:
            Ratio of background retained after dilation (0-1)
        """
        roi = self.get_roi(roi_name)
        if roi is None:
            return 0.0
        
        # Create dilation mask
        dilated_mask = self.create_dilation_mask(roi, dilation_radius)
        
        # Total pixels in ROI
        total_pixels = roi.area
        
        # Pixels in dilated mask
        dilated_pixels = np.sum(dilated_mask > 0)
        
        # Background pixels = dilated - original
        background_pixels = dilated_pixels - total_pixels
        
        # Total possible background in canvas
        total_background = self.canvas_width * self.canvas_height - total_pixels
        
        if total_background == 0:
            return 1.0
        
        return float(background_pixels) / float(total_background)

    def generate_roi_mask(self, roi_name: str, dilation_radius: int = 0) -> np.ndarray:
        """
        Generate a binary mask for an ROI with optional dilation.
        
        Args:
            roi_name: Name of the ROI
            dilation_radius: Dilation radius (0 = no dilation)
        
        Returns:
            Binary mask (255 = ROI, 0 = background)
        """
        roi = self.get_roi(roi_name)
        if roi is None:
            return np.zeros((self.canvas_height, self.canvas_width), dtype=np.uint8)
        
        if dilation_radius <= 0:
            return roi.to_mask((self.canvas_height, self.canvas_width))
        
        return self.create_dilation_mask(roi, dilation_radius)

    def save_roi_definitions(self, output_path: Path) -> None:
        """Save ROI definitions to JSON."""
        definitions = {name: asdict(roi) for name, roi in self.rois.items()}
        with open(output_path, 'w') as f:
            json.dump(definitions, f, indent=2)


def main():
    import argparse
    parser = argparse.ArgumentParser(description="SIDE Mask Manager (Phase 4 - TASK-ANL-03)")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "out" / "forensics" / "masks", 
                        help="Output directory for mask definitions")
    args = parser.parse_args()
    
    manager = MaskManager()
    
    print("=" * 80)
    print("PHASE 4 - TASK-ANL-03: Mask Manager")
    print("=" * 80)
    print(f"Canvas: {manager.canvas_width}x{manager.canvas_height}")
    print(f"ROIs: {list(manager.rois.keys())}")
    print()
    
    # Print ROI dimensions
    for name, roi in manager.rois.items():
        print(f"  {name}: ({roi.x_min}, {roi.y_min}) - ({roi.x_max}, {roi.y_max}), "
              f"Size: {roi.width}x{roi.height}")
    
    # Save ROI definitions
    args.output_dir.mkdir(parents=True, exist_ok=True)
    roi_path = args.output_dir / "roi_definitions.json"
    manager.save_roi_definitions(roi_path)
    print(f"\nROI definitions saved to: {roi_path.relative_to(ROOT)}")
    
    # Test dilation sweep for watermark
    print("\n[TEST] Watermark dilation sweep (r=6 to 24, step=2):")
    wm_masks = manager.sweep_dilation_radius("watermark", 6, 24, 2)
    for dm in wm_masks:
        print(f"  r={dm.radius}: energy={dm.annular_energy:.1f}, stabilized={dm.is_stabilized}")
    
    # Test dilation sweep for subtitle
    print("\n[TEST] Subtitle dilation sweep (r=15 to 60, step=5):")
    sub_masks = manager.sweep_dilation_radius("subtitle", 15, 60, 5)
    for dm in sub_masks:
        print(f"  r={dm.radius}: energy={dm.annular_energy:.1f}, stabilized={dm.is_stabilized}")
    
    print("\n" + "=" * 80)


if __name__ == "__main__":
    main()
