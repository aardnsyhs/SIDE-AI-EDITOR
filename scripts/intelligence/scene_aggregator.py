"""
Temporal Scene Aggregator (Slice 3B.3 - Visual Scene Probing).

Aggregates individual timestamped frame observations into coherent temporal
scene intervals, detecting GTA V RP gameplay situations without over-fragmentation.
"""

from typing import Dict, List, Optional
import numpy as np

from scripts.intelligence.visual_models import (
    PROVENANCE_INFERRED,
    PROVENANCE_UNCERTAIN,
    SCENE_AMBIENT_TRANSITION,
    SCENE_COLLISION,
    SCENE_COMBAT,
    SCENE_CONFRONTATION,
    SCENE_GROUP_INTERACTION,
    SCENE_POLICE_ENCOUNTER,
    SCENE_UNCERTAIN,
    SCENE_VEHICLE_PURSUIT,
    VisualFrameObservation,
    VisualSceneInterval,
)

# Minimum scene duration in seconds to avoid micro-fragmentation
MIN_SCENE_DURATION_S = 4.0


class SceneAggregator:
    """
    Groups frame observations into temporal scene intervals with semantic classification.
    """

    def __init__(self, target_interval_duration_s: float = 10.0):
        self.target_interval_duration_s = target_interval_duration_s

    def aggregate(
        self,
        observations: List[VisualFrameObservation],
    ) -> List[VisualSceneInterval]:
        """
        Partition observations into temporal scene intervals and classify each interval.
        """
        if not observations:
            return []

        # Group observations into chunks of approximately target_interval_duration_s,
        # or split on major camera cut clusters.
        intervals: List[VisualSceneInterval] = []
        chunk: List[VisualFrameObservation] = []
        interval_idx = 0

        for obs in observations:
            chunk.append(obs)
            chunk_duration = chunk[-1].timestamp_sec - chunk[0].timestamp_sec

            if chunk_duration >= self.target_interval_duration_s:
                iv = self._classify_chunk(interval_idx, chunk)
                intervals.append(iv)
                interval_idx += 1
                chunk = []

        if chunk:
            # Final chunk
            iv = self._classify_chunk(interval_idx, chunk)
            intervals.append(iv)

        return intervals

    def _classify_chunk(
        self,
        interval_idx: int,
        chunk: List[VisualFrameObservation],
    ) -> VisualSceneInterval:
        """Classify a contiguous window of frame observations."""
        start_sec = chunk[0].timestamp_sec
        # Approximate end timestamp based on last observation plus 1 frame step
        if len(chunk) > 1:
            step = chunk[1].timestamp_sec - chunk[0].timestamp_sec
        else:
            step = 1.0
        end_sec = chunk[-1].timestamp_sec + step

        # Compute aggregate metrics
        motions = [obs.motion_intensity for obs in chunk]
        mean_motion = float(np.mean(motions)) if motions else 0.0
        peak_motion = float(np.max(motions)) if motions else 0.0
        cut_count = sum(1 for obs in chunk if obs.is_camera_cut)
        max_strobe = max((obs.strobe_score for obs in chunk), default=0.0)

        # Entity counts
        entity_counts: Dict[str, int] = {}
        for obs in chunk:
            for entity in obs.entities:
                entity_counts[entity.class_name] = entity_counts.get(entity.class_name, 0) + 1

        person_count = entity_counts.get("person", 0)
        vehicle_count = entity_counts.get("vehicle", 0)

        duration = max(0.001, end_sec - start_sec)
        cut_rate = cut_count / duration

        evidence_signals: List[str] = []
        scene_type = SCENE_UNCERTAIN
        confidence = 0.50

        # Scenario decision tree with explicit evidence tracking:
        if max_strobe >= 0.30 or "police_vehicle" in entity_counts:
            scene_type = SCENE_POLICE_ENCOUNTER
            confidence = min(0.92, 0.55 + max_strobe * 0.4)
            evidence_signals.append(f"EMERGENCY_STROBE_DETECTED (score={max_strobe:.2f})")
            if vehicle_count > 0:
                evidence_signals.append("VEHICLE_PRESENT")

        elif cut_rate >= 0.25 and mean_motion >= 0.35 and person_count > 0:
            scene_type = SCENE_COMBAT
            confidence = min(0.90, 0.50 + mean_motion * 0.4)
            evidence_signals.append(f"RAPID_CAMERA_CUTS (rate={cut_rate:.2f}/s)")
            evidence_signals.append(f"HIGH_COMBAT_MOTION (mean={mean_motion:.2f})")
            evidence_signals.append("CHARACTERS_PRESENT")

        elif vehicle_count > 0 and peak_motion >= 0.65 and mean_motion < 0.30:
            # Sudden impact spike followed by drop
            scene_type = SCENE_COLLISION
            confidence = 0.78
            evidence_signals.append(f"IMPACT_MOTION_SPIKE (peak={peak_motion:.2f})")
            evidence_signals.append("VEHICLE_PRESENT")

        elif vehicle_count > 0 and mean_motion >= 0.40:
            scene_type = SCENE_VEHICLE_PURSUIT
            confidence = min(0.88, 0.45 + mean_motion * 0.45)
            evidence_signals.append(f"SUSTAINED_HIGH_VEHICLE_MOTION (mean={mean_motion:.2f})")

        elif person_count >= 2 and mean_motion <= 0.22:
            scene_type = SCENE_CONFRONTATION
            confidence = 0.72
            evidence_signals.append(f"CLOSE_CHARACTER_PROXIMITY (observations={person_count})")
            evidence_signals.append(f"LOW_STATIC_MOTION (mean={mean_motion:.2f})")

        elif person_count >= 3:
            scene_type = SCENE_GROUP_INTERACTION
            confidence = 0.70
            evidence_signals.append(f"MULTIPLE_CHARACTERS_GATHERED (observations={person_count})")

        elif mean_motion <= 0.15 and person_count == 0 and vehicle_count == 0:
            scene_type = SCENE_AMBIENT_TRANSITION
            confidence = 0.85
            evidence_signals.append("CALM_LOW_MOTION_SCENERY")

        else:
            scene_type = SCENE_UNCERTAIN
            confidence = 0.40
            evidence_signals.append("INSUFFICIENT_OR_AMBIGUOUS_EVIDENCE")

        return VisualSceneInterval(
            interval_index=interval_idx,
            start_sec=round(start_sec, 3),
            end_sec=round(end_sec, 3),
            scene_type=scene_type,
            confidence=round(confidence, 3),
            entity_counts=entity_counts,
            camera_cuts=cut_count,
            mean_motion=round(mean_motion, 4),
            evidence_signals=evidence_signals,
            provenance=PROVENANCE_INFERRED,
        )
