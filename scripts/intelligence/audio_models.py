"""
Slice 3B.2 audio and semantic evidence models.

Defines JSON-serializable evidence records for detailed speech transcription,
acoustic event classification, and multi-modal interval fusion.

Design rules:
  - Preserves source priority using existing coarse_analyzer constants:
    "P1_MULTIMODAL", "P2A_DIALOGUE", "P2B_SILENT_ACTION", "P3_AMBIENT".
  - Never fabricates confidence or highlight scores; absent evidence stays None.
  - Distinguishes incomplete/canceled processing from completed processing.
"""

import json
import os
from dataclasses import asdict, dataclass, field
from typing import Dict, List, Optional

from scripts.intelligence.data_models import (
    STATUS_COMPLETED,
    STATUS_FAILED,
    STATUS_NOT_STARTED,
    STATUS_PARTIAL,
    STATUS_CANCELED,
    now_iso_utc,
)

# Canonical priority constants from coarse_analyzer
P1_MULTIMODAL = "P1_MULTIMODAL"
P2A_DIALOGUE = "P2A_DIALOGUE"
P2B_SILENT_ACTION = "P2B_SILENT_ACTION"
P3_AMBIENT = "P3_AMBIENT"

VALID_PRIORITIES = {
    P1_MULTIMODAL,
    P2A_DIALOGUE,
    P2B_SILENT_ACTION,
    P3_AMBIENT,
}

# Word alignment status flags
ALIGNMENT_ALIGNED = "ALIGNED"
ALIGNMENT_UNCERTAIN = "UNCERTAIN"


@dataclass
class WordTiming:
    """Word-level timing and decoder token probability.

    token_probability is the language-model decoder softmax probability,
    not a calibrated acoustic alignment confidence.
    """

    word: str
    start_sec: float
    end_sec: float
    token_probability: float
    alignment_status: str = ALIGNMENT_ALIGNED

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "WordTiming":
        return cls(
            word=str(d["word"]),
            start_sec=float(d["start_sec"]),
            end_sec=float(d["end_sec"]),
            token_probability=float(d["token_probability"]),
            alignment_status=str(d.get("alignment_status", ALIGNMENT_ALIGNED)),
        )


@dataclass
class SpeechSegment:
    """Detailed speech transcription segment with word timings."""

    start_sec: float
    end_sec: float
    text: str
    avg_logprob: float
    no_speech_prob: float
    compression_ratio: float
    words: List[WordTiming] = field(default_factory=list)

    def to_dict(self) -> dict:
        d = asdict(self)
        d["words"] = [w.to_dict() for w in self.words]
        return d

    @classmethod
    def from_dict(cls, d: dict) -> "SpeechSegment":
        return cls(
            start_sec=float(d["start_sec"]),
            end_sec=float(d["end_sec"]),
            text=str(d["text"]),
            avg_logprob=float(d["avg_logprob"]),
            no_speech_prob=float(d["no_speech_prob"]),
            compression_ratio=float(d["compression_ratio"]),
            words=[WordTiming.from_dict(w) for w in d.get("words", [])],
        )


@dataclass
class AcousticEvent:
    """Discrete acoustic observation aggregated across sliding frames."""

    class_index: int
    mid: str
    display_name: str
    start_sec: float
    end_sec: float
    peak_score: float
    mean_score: float
    frame_count: int = 1
    review_required: bool = False

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "AcousticEvent":
        return cls(
            class_index=int(d["class_index"]),
            mid=str(d["mid"]),
            display_name=str(d["display_name"]),
            start_sec=float(d["start_sec"]),
            end_sec=float(d["end_sec"]),
            peak_score=float(d["peak_score"]),
            mean_score=float(d["mean_score"]),
            frame_count=int(d.get("frame_count", 1)),
            review_required=bool(d.get("review_required", False)),
        )


@dataclass
class IntervalDetailedResult:
    """Detailed audio and semantic analysis for one timeline interval."""

    interval_index: int
    start_sec: float
    end_sec: float
    source_priority: str
    speech_segments: List[SpeechSegment] = field(default_factory=list)
    acoustic_events: List[AcousticEvent] = field(default_factory=list)
    dialogue_density: float = 0.0
    promoted: bool = False
    promoted_to_priority: Optional[str] = None
    processing_status: str = STATUS_COMPLETED
    error_message: Optional[str] = None

    def to_dict(self) -> dict:
        return {
            "interval_index": self.interval_index,
            "start_sec": self.start_sec,
            "end_sec": self.end_sec,
            "source_priority": self.source_priority,
            "speech_segments": [s.to_dict() for s in self.speech_segments],
            "acoustic_events": [e.to_dict() for e in self.acoustic_events],
            "dialogue_density": self.dialogue_density,
            "promoted": self.promoted,
            "promoted_to_priority": self.promoted_to_priority,
            "processing_status": self.processing_status,
            "error_message": self.error_message,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "IntervalDetailedResult":
        return cls(
            interval_index=int(d["interval_index"]),
            start_sec=float(d["start_sec"]),
            end_sec=float(d["end_sec"]),
            source_priority=str(d["source_priority"]),
            speech_segments=[SpeechSegment.from_dict(s) for s in d.get("speech_segments", [])],
            acoustic_events=[AcousticEvent.from_dict(e) for e in d.get("acoustic_events", [])],
            dialogue_density=float(d.get("dialogue_density", 0.0)),
            promoted=bool(d.get("promoted", False)),
            promoted_to_priority=d.get("promoted_to_priority"),
            processing_status=str(d.get("processing_status", STATUS_COMPLETED)),
            error_message=d.get("error_message"),
        )


@dataclass
class DetailedAnalysisEvidence:
    """Top-level ledger containing all detailed audio & semantic observations."""

    vod_id: str
    job_id: str
    total_duration_sec: float
    status: str = STATUS_NOT_STARTED
    intervals: List[IntervalDetailedResult] = field(default_factory=list)
    summary: Dict[str, object] = field(default_factory=dict)
    created_utc: str = field(default_factory=now_iso_utc)
    updated_utc: str = field(default_factory=now_iso_utc)

    def to_dict(self) -> dict:
        return {
            "schema_kind": "detailed_analysis_evidence",
            "vod_id": self.vod_id,
            "job_id": self.job_id,
            "total_duration_sec": self.total_duration_sec,
            "status": self.status,
            "intervals": [i.to_dict() for i in self.intervals],
            "summary": dict(self.summary),
            "created_utc": self.created_utc,
            "updated_utc": self.updated_utc,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "DetailedAnalysisEvidence":
        if d.get("schema_kind") != "detailed_analysis_evidence":
            raise ValueError("Invalid schema_kind: expected detailed_analysis_evidence")
        evidence = cls(
            vod_id=str(d["vod_id"]),
            job_id=str(d["job_id"]),
            total_duration_sec=float(d["total_duration_sec"]),
            status=str(d.get("status", STATUS_NOT_STARTED)),
            intervals=[IntervalDetailedResult.from_dict(i) for i in d.get("intervals", [])],
            summary=dict(d.get("summary", {})),
        )
        evidence.created_utc = d.get("created_utc", evidence.created_utc)
        evidence.updated_utc = d.get("updated_utc", evidence.updated_utc)
        return evidence

    def save(self, filepath: str) -> None:
        """Atomic write to JSON file."""
        self.updated_utc = now_iso_utc()
        os.makedirs(os.path.dirname(os.path.abspath(filepath)), exist_ok=True)
        tmp_path = filepath + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(self.to_dict(), fh, indent=2)
        os.replace(tmp_path, filepath)

    @classmethod
    def load(cls, filepath: str) -> "DetailedAnalysisEvidence":
        with open(filepath, "r", encoding="utf-8") as fh:
            return cls.from_dict(json.load(fh))
