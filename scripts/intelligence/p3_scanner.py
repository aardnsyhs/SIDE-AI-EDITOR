"""
P3 Ambient Interval Scanner.

Scans P3_AMBIENT intervals using YAMNet acoustic classification.
Promotes intervals with high-confidence combat or emergency acoustic events
to P1_MULTIMODAL for subsequent detailed speech transcription and visual review.
"""

from typing import List, Optional, Tuple

import numpy as np

from scripts.intelligence.audio_models import (
    AcousticEvent,
    IntervalDetailedResult,
    P1_MULTIMODAL,
    P3_AMBIENT,
)
from scripts.intelligence.yamnet_classifier import YAMNetClassifier

# Dynamic promotion thresholds for P3 intervals
PROMOTION_THRESHOLDS = {
    "combat": 0.45,       # Gunfire or explosion in stationary scenes
    "emergency": 0.50,    # Police or emergency sirens
}


class P3Scanner:
    """
    Evaluates P3_AMBIENT audio intervals for unexpected high-value acoustic events.
    """

    def __init__(
        self,
        classifier: YAMNetClassifier,
        promotion_thresholds: Optional[dict] = None,
    ):
        self.classifier = classifier
        self.promotion_thresholds = dict(PROMOTION_THRESHOLDS)
        if promotion_thresholds:
            self.promotion_thresholds.update(promotion_thresholds)

    def scan_interval(
        self,
        interval_index: int,
        start_sec: float,
        end_sec: float,
        audio_pcm: np.ndarray,
    ) -> IntervalDetailedResult:
        """Scan one P3 interval for acoustic events and evaluate promotion."""
        events = self.classifier.classify_audio(audio_pcm, start_offset_sec=start_sec)

        promoted, promoted_to = self._evaluate_promotion(events)

        return IntervalDetailedResult(
            interval_index=interval_index,
            start_sec=start_sec,
            end_sec=end_sec,
            source_priority=P3_AMBIENT,
            speech_segments=[],
            acoustic_events=events,
            dialogue_density=0.0,
            promoted=promoted,
            promoted_to_priority=promoted_to,
        )

    def _evaluate_promotion(
        self, events: List[AcousticEvent]
    ) -> Tuple[bool, Optional[str]]:
        """Determine if detected acoustic events warrant promoting this interval."""
        combat_indices = self.classifier.class_map.get_combat_indices()
        emergency_indices = self.classifier.class_map.get_emergency_indices()

        for event in events:
            if event.class_index in combat_indices:
                if event.peak_score >= self.promotion_thresholds["combat"]:
                    return True, P1_MULTIMODAL
            elif event.class_index in emergency_indices:
                if event.peak_score >= self.promotion_thresholds["emergency"]:
                    return True, P1_MULTIMODAL

        return False, None
