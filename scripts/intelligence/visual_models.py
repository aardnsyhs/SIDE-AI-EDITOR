"""
Visual Data Models & Evidence Structures (Slice 3B.3 - Visual Scene Probing).

Defines structured entities, frame observations, temporal scene intervals,
and audio-visual correlated moments. Adheres to fail-closed provenance rules:
every observation explicitly records whether it was directly observed,
model-predicted, or inferred.
"""

from dataclasses import dataclass, field
import json
import os
from typing import Dict, List, Optional

# ---------------------------------------------------------------------------
# Provenance and Category Constants
# ---------------------------------------------------------------------------

PROVENANCE_OBSERVED = "DIRECTLY_OBSERVED"
PROVENANCE_OCR_OBSERVED = "DIRECTLY_OBSERVED_OCR"
PROVENANCE_MODEL_PREDICTED = "MODEL_PREDICTED"
PROVENANCE_INFERRED = "INFERRED"
PROVENANCE_UNCERTAIN = "UNCERTAIN"

HUD_EVENT_KILL_FEED = "HUD_KILL_FEED"
HUD_EVENT_MONEY_TRANSFER = "HUD_MONEY_TRANSFER"
HUD_EVENT_POLICE_DISPATCH = "HUD_POLICE_DISPATCH"
HUD_EVENT_CHAT_LOG = "HUD_CHAT_LOG"

SCENE_COMBAT = "COMBAT"
SCENE_VEHICLE_PURSUIT = "VEHICLE_PURSUIT"
SCENE_COLLISION = "COLLISION"
SCENE_POLICE_ENCOUNTER = "POLICE_ENCOUNTER"
SCENE_CONFRONTATION = "CONFRONTATION"
SCENE_GROUP_INTERACTION = "GROUP_INTERACTION"
SCENE_AMBIENT_TRANSITION = "AMBIENT_TRANSITION"
SCENE_UNCERTAIN = "UNCERTAIN"

CONCORDANCE_CONCORDANT = "CONCORDANT"
CONCORDANCE_VISUAL_ONLY = "VISUAL_ONLY"
CONCORDANCE_AUDIO_ONLY = "AUDIO_ONLY"
CONCORDANCE_DISCORDANT = "DISCORDANT"


# ---------------------------------------------------------------------------
# Spatial & Entity Models
# ---------------------------------------------------------------------------

@dataclass
class BoundingBox:
    """Normalized bounding box (0.0 to 1.0 relative to frame dimensions)."""
    x: float
    y: float
    width: float
    height: float

    def to_dict(self) -> dict:
        return {
            "x": round(self.x, 4),
            "y": round(self.y, 4),
            "width": round(self.width, 4),
            "height": round(self.height, 4),
        }

    @classmethod
    def from_dict(cls, d: dict) -> "BoundingBox":
        return cls(
            x=float(d.get("x", 0.0)),
            y=float(d.get("y", 0.0)),
            width=float(d.get("width", 0.0)),
            height=float(d.get("height", 0.0)),
        )


@dataclass
class DetectedEntity:
    """Visual entity detected in a video frame."""
    class_name: str
    confidence: float
    box: Optional[BoundingBox] = None
    provenance: str = PROVENANCE_MODEL_PREDICTED

    def to_dict(self) -> dict:
        return {
            "class_name": self.class_name,
            "confidence": round(self.confidence, 4),
            "box": self.box.to_dict() if self.box else None,
            "provenance": self.provenance,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "DetectedEntity":
        box_data = d.get("box")
        box = BoundingBox.from_dict(box_data) if box_data else None
        return cls(
            class_name=d.get("class_name", "unknown"),
            confidence=float(d.get("confidence", 0.0)),
            box=box,
            provenance=d.get("provenance", PROVENANCE_UNCERTAIN),
        )


# ---------------------------------------------------------------------------
# Frame Observation Model
# ---------------------------------------------------------------------------

@dataclass
class VisualFrameObservation:
    """Single sampled video frame observation at an exact timeline timestamp."""
    timestamp_sec: float
    frame_index: int
    entities: List[DetectedEntity] = field(default_factory=list)
    motion_intensity: float = 0.0
    luminance_mean: float = 0.0
    strobe_score: float = 0.0
    is_camera_cut: bool = False

    def to_dict(self) -> dict:
        return {
            "timestamp_sec": round(self.timestamp_sec, 3),
            "frame_index": self.frame_index,
            "entities": [e.to_dict() for e in self.entities],
            "motion_intensity": round(self.motion_intensity, 4),
            "luminance_mean": round(self.luminance_mean, 4),
            "strobe_score": round(self.strobe_score, 4),
            "is_camera_cut": self.is_camera_cut,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "VisualFrameObservation":
        return cls(
            timestamp_sec=float(d.get("timestamp_sec", 0.0)),
            frame_index=int(d.get("frame_index", 0)),
            entities=[DetectedEntity.from_dict(e) for e in d.get("entities", [])],
            motion_intensity=float(d.get("motion_intensity", 0.0)),
            luminance_mean=float(d.get("luminance_mean", 0.0)),
            strobe_score=float(d.get("strobe_score", 0.0)),
            is_camera_cut=bool(d.get("is_camera_cut", False)),
        )


# ---------------------------------------------------------------------------
# Temporal Scene Interval
# ---------------------------------------------------------------------------

@dataclass
class VisualSceneInterval:
    """Aggregated temporal scene interval representing a continuous visual situation."""
    interval_index: int
    start_sec: float
    end_sec: float
    scene_type: str = SCENE_UNCERTAIN
    confidence: float = 0.0
    entity_counts: Dict[str, int] = field(default_factory=dict)
    camera_cuts: int = 0
    mean_motion: float = 0.0
    evidence_signals: List[str] = field(default_factory=list)
    provenance: str = PROVENANCE_INFERRED

    def to_dict(self) -> dict:
        return {
            "interval_index": self.interval_index,
            "start_sec": round(self.start_sec, 3),
            "end_sec": round(self.end_sec, 3),
            "scene_type": self.scene_type,
            "confidence": round(self.confidence, 4),
            "entity_counts": self.entity_counts,
            "camera_cuts": self.camera_cuts,
            "mean_motion": round(self.mean_motion, 4),
            "evidence_signals": self.evidence_signals,
            "provenance": self.provenance,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "VisualSceneInterval":
        return cls(
            interval_index=int(d.get("interval_index", 0)),
            start_sec=float(d.get("start_sec", 0.0)),
            end_sec=float(d.get("end_sec", 0.0)),
            scene_type=d.get("scene_type", SCENE_UNCERTAIN),
            confidence=float(d.get("confidence", 0.0)),
            entity_counts=d.get("entity_counts", {}),
            camera_cuts=int(d.get("camera_cuts", 0)),
            mean_motion=float(d.get("mean_motion", 0.0)),
            evidence_signals=d.get("evidence_signals", []),
            provenance=d.get("provenance", PROVENANCE_UNCERTAIN),
        )


# ---------------------------------------------------------------------------
# Audio-Visual Correlated Moment
# ---------------------------------------------------------------------------

@dataclass
class CorrelatedMoment:
    """Multimodal highlight candidate event correlating visual and audio evidence."""
    moment_index: int
    start_sec: float
    end_sec: float
    primary_scenario: str
    confidence: float
    concordance: str
    visual_scene_type: str
    speech_summary: str
    acoustic_events: List[str]
    reasoning: str

    def to_dict(self) -> dict:
        return {
            "moment_index": self.moment_index,
            "start_sec": round(self.start_sec, 3),
            "end_sec": round(self.end_sec, 3),
            "primary_scenario": self.primary_scenario,
            "confidence": round(self.confidence, 4),
            "concordance": self.concordance,
            "visual_scene_type": self.visual_scene_type,
            "speech_summary": self.speech_summary,
            "acoustic_events": self.acoustic_events,
            "reasoning": self.reasoning,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "CorrelatedMoment":
        return cls(
            moment_index=int(d.get("moment_index", 0)),
            start_sec=float(d.get("start_sec", 0.0)),
            end_sec=float(d.get("end_sec", 0.0)),
            primary_scenario=d.get("primary_scenario", SCENE_UNCERTAIN),
            confidence=float(d.get("confidence", 0.0)),
            concordance=d.get("concordance", CONCORDANCE_DISCORDANT),
            visual_scene_type=d.get("visual_scene_type", SCENE_UNCERTAIN),
            speech_summary=d.get("speech_summary", ""),
            acoustic_events=d.get("acoustic_events", []),
            reasoning=d.get("reasoning", ""),
        )


@dataclass
class HudOcrEvent:
    """Structured GTA V RP HUD event extracted offline via OCR."""
    event_type: str
    text: str
    timestamp_sec: float
    end_sec: float
    confidence: float
    roi_name: str
    provenance: str = PROVENANCE_OCR_OBSERVED
    ocr_engine: str = "windows_winrt_ocr"

    def to_dict(self) -> dict:
        return {
            "event_type": self.event_type,
            "text": self.text,
            "timestamp_sec": round(self.timestamp_sec, 3),
            "end_sec": round(self.end_sec, 3),
            "confidence": round(self.confidence, 4),
            "roi_name": self.roi_name,
            "provenance": self.provenance,
            "ocr_engine": self.ocr_engine,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "HudOcrEvent":
        ts = float(d.get("timestamp_sec", 0.0))
        return cls(
            event_type=str(d.get("event_type", HUD_EVENT_CHAT_LOG)),
            text=str(d.get("text", "")),
            timestamp_sec=ts,
            end_sec=float(d.get("end_sec", ts)),
            confidence=float(d.get("confidence", 0.0)),
            roi_name=str(d.get("roi_name", "unknown")),
            provenance=str(d.get("provenance", PROVENANCE_UNCERTAIN)),
            ocr_engine=str(d.get("ocr_engine", "unknown")),
        )


# ---------------------------------------------------------------------------
# Complete Visual Scene & Multimodal Evidence Container
# ---------------------------------------------------------------------------

@dataclass
class VisualSceneEvidence:
    """Root persistence model for visual scene probing and multimodal correlation."""
    vod_id: str
    job_id: str
    total_duration_sec: float
    status: str
    observations_count: int = 0
    scene_intervals: List[VisualSceneInterval] = field(default_factory=list)
    correlated_moments: List[CorrelatedMoment] = field(default_factory=list)
    hud_ocr_events: List[HudOcrEvent] = field(default_factory=list)
    summary: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "vod_id": self.vod_id,
            "job_id": self.job_id,
            "total_duration_sec": round(self.total_duration_sec, 3),
            "status": self.status,
            "observations_count": self.observations_count,
            "scene_intervals": [s.to_dict() for s in self.scene_intervals],
            "correlated_moments": [c.to_dict() for c in self.correlated_moments],
            "hud_ocr_events": [h.to_dict() for h in self.hud_ocr_events],
            "summary": self.summary,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "VisualSceneEvidence":
        return cls(
            vod_id=d.get("vod_id", ""),
            job_id=d.get("job_id", ""),
            total_duration_sec=float(d.get("total_duration_sec", 0.0)),
            status=d.get("status", "NOT_STARTED"),
            observations_count=int(d.get("observations_count", 0)),
            scene_intervals=[VisualSceneInterval.from_dict(s) for s in d.get("scene_intervals", [])],
            correlated_moments=[CorrelatedMoment.from_dict(c) for c in d.get("correlated_moments", [])],
            hud_ocr_events=[HudOcrEvent.from_dict(h) for h in d.get("hud_ocr_events", [])],
            summary=d.get("summary", {}),
        )

    def save(self, filepath: str) -> None:
        """Atomically persist evidence JSON to disk via temporary file."""
        tmp_path = filepath + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(self.to_dict(), f, indent=2)
        os.replace(tmp_path, filepath)

    @classmethod
    def load(cls, filepath: str) -> "VisualSceneEvidence":
        with open(filepath, "r", encoding="utf-8") as f:
            return cls.from_dict(json.load(f))
