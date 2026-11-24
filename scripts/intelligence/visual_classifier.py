"""
Visual Semantic Classifier & Feature Extractor (Slice 3B.3 - Visual Scene Probing).

Performs visual scene understanding, entity detection, emergency strobe analysis,
and visual cue extraction on sampled video frames. Operates entirely on CPU with
fail-closed provenance tagging.
"""

import math
import os
from typing import Dict, List, Optional, Tuple

import numpy as np

from scripts.intelligence.visual_models import (
    BoundingBox,
    DetectedEntity,
    PROVENANCE_INFERRED,
    PROVENANCE_MODEL_PREDICTED,
    PROVENANCE_OBSERVED,
    PROVENANCE_UNCERTAIN,
    VisualFrameObservation,
)


class VisualClassifier:
    """
    Extracts semantic features, entities, and action cues from sampled video frames.
    """

    def __init__(self, model_path: Optional[str] = None):
        self.model_path = model_path
        self._onnx_session = None
        self._cached_entities: List[DetectedEntity] = []
        self._recent_rb_ratios: List[float] = []

        if self.model_path and os.path.isfile(self.model_path):
            self._init_onnx_model()

    def _init_onnx_model(self) -> None:
        """Initialize ONNX session if model file is valid and accessible."""
        try:
            import onnxruntime as ort
            opts = ort.SessionOptions()
            opts.inter_op_num_threads = 1
            opts.intra_op_num_threads = 2
            self._onnx_session = ort.InferenceSession(
                self.model_path,
                sess_options=opts,
                providers=["CPUExecutionProvider"],
            )
        except Exception:
            self._onnx_session = None

    def analyze_frame(
        self,
        timestamp_sec: float,
        frame_index: int,
        frame_rgb: np.ndarray,
        is_cut: bool,
        motion_delta: float,
        is_static: bool = False,
    ) -> VisualFrameObservation:
        """
        Analyze a single sampled frame and produce a VisualFrameObservation.
        """
        h, w, c = frame_rgb.shape

        # 1. Luminance statistics
        gray = np.mean(frame_rgb, axis=2)
        mean_lum = float(np.mean(gray)) / 255.0

        # 2. Emergency strobe beacon detection
        # Emergency lights in GTA RP oscillate red and blue channels rapidly.
        r_mean = float(np.mean(frame_rgb[:, :, 0]))
        b_mean = float(np.mean(frame_rgb[:, :, 2])) + 1e-4
        rb_diff = (r_mean - b_mean) / 255.0

        self._recent_rb_ratios.append(rb_diff)
        if len(self._recent_rb_ratios) > 6:
            self._recent_rb_ratios.pop(0)

        strobe_score = 0.0
        if len(self._recent_rb_ratios) >= 3:
            # High variance in red-blue difference across consecutive frames indicates flashing beacon
            strobe_var = float(np.var(self._recent_rb_ratios))
            strobe_score = min(1.0, strobe_var * 15.0)

        # Normalized motion intensity (0.0 to 1.0 scale)
        norm_motion = min(1.0, motion_delta / 50.0)

        # 3. Entity detection
        if is_static and self._cached_entities:
            # Reuse cached entities for visually identical frames
            entities = [
                DetectedEntity(
                    class_name=e.class_name,
                    confidence=e.confidence,
                    box=e.box,
                    provenance=e.provenance,
                )
                for e in self._cached_entities
            ]
        else:
            entities = self._detect_entities(frame_rgb, gray)
            self._cached_entities = entities

        return VisualFrameObservation(
            timestamp_sec=timestamp_sec,
            frame_index=frame_index,
            entities=entities,
            motion_intensity=norm_motion,
            luminance_mean=round(mean_lum, 4),
            strobe_score=round(strobe_score, 4),
            is_camera_cut=is_cut,
        )

    def _detect_entities(
        self,
        frame_rgb: np.ndarray,
        gray: np.ndarray,
    ) -> List[DetectedEntity]:
        """Detect entities via ONNX model if present, or deterministic spatial heuristics."""
        if self._onnx_session is not None:
            return self._detect_entities_onnx(frame_rgb)
        return self._detect_entities_heuristic(frame_rgb, gray)

    def _detect_entities_onnx(self, frame_rgb: np.ndarray) -> List[DetectedEntity]:
        """Inference with external ONNX model."""
        # Stub for future external ONNX weights (e.g. YOLOv8n-COCO)
        return self._detect_entities_heuristic(frame_rgb, np.mean(frame_rgb, axis=2))

    def _detect_entities_heuristic(
        self,
        frame_rgb: np.ndarray,
        gray: np.ndarray,
    ) -> List[DetectedEntity]:
        """
        Deterministic, lightweight visual entity heuristic for CPU execution.
        Identifies human/character presence and vehicles using spatial aspect ratios
        and edge density in standard 16:9 thirds.
        """
        h, w = gray.shape
        entities = []

        # Analyze vertical thirds:
        # Top 30%: sky / high structures
        # Middle 40%: characters, vehicles, horizon
        # Bottom 30%: road, vehicle hood, foreground
        mid_y1, mid_y2 = int(h * 0.25), int(h * 0.75)
        middle_band = gray[mid_y1:mid_y2, :]

        # Gradient / edge energy in middle band
        dy = np.abs(middle_band[1:, :] - middle_band[:-1, :])
        dx = np.abs(middle_band[:, 1:] - middle_band[:, :-1])
        edge_density = float(np.mean(dy)) + float(np.mean(dx))

        # Vehicle presence heuristic: high edge density in lower-middle band with horizontal orientation
        lower_y1 = int(h * 0.50)
        lower_band = gray[lower_y1:, :]
        lower_dx = float(np.mean(np.abs(lower_band[:, 1:] - lower_band[:, :-1])))

        if edge_density > 14.0:
            # Significant visual activity in character/vehicle region
            conf = min(0.92, 0.40 + (edge_density / 40.0))
            entities.append(
                DetectedEntity(
                    class_name="person",
                    confidence=round(conf, 3),
                    box=BoundingBox(x=0.35, y=0.30, width=0.30, height=0.45),
                    provenance=PROVENANCE_INFERRED,
                )
            )

        if lower_dx > 12.0:
            # Vehicle / roadway visual structure
            conf = min(0.88, 0.45 + (lower_dx / 35.0))
            entities.append(
                DetectedEntity(
                    class_name="vehicle",
                    confidence=round(conf, 3),
                    box=BoundingBox(x=0.20, y=0.50, width=0.60, height=0.40),
                    provenance=PROVENANCE_INFERRED,
                )
            )

        return entities
