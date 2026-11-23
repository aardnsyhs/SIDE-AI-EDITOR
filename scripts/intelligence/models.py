"""
SIDE Intelligence Data Models (V1.1.0)
Defines structured schemas for reference metadata, evaluation scores,
pacing profiles, quarantine states, and library representations.
"""

from dataclasses import dataclass, field, asdict
from typing import List, Dict, Optional, Any
from datetime import datetime, timezone


@dataclass
class VideoMetadata:
    path: str
    filename: str
    size_bytes: int
    sha256: str
    duration_sec: float
    width: int
    height: int
    fps: float
    fps_rational: str
    video_codec: str
    audio_codec: str
    audio_channels: int
    audio_sample_rate: int
    frame_count: int


@dataclass
class ShotBoundary:
    index: int
    start_sec: float
    end_sec: float
    duration_sec: float
    start_frame: int
    end_frame: int


@dataclass
class PacingMetrics:
    total_shots: int
    asl_sec: float
    median_shot_sec: float
    min_shot_sec: float
    max_shot_sec: float
    std_shot_sec: float
    cuts_per_minute: float
    short_shot_ratio: float
    long_shot_ratio: float
    opening_3s_cuts: int
    opening_10s_cuts: int
    middle_rhythm_asl: float
    ending_rhythm_asl: float
    temporal_bins: List[Dict[str, Any]] = field(default_factory=list)
    shot_boundaries: List[Dict[str, Any]] = field(default_factory=list)


@dataclass
class AudioTechniqueObservations:
    mean_volume_db: Optional[float] = None
    max_volume_db: Optional[float] = None
    dialogue_density: Optional[float] = None
    speech_to_pause_ratio: Optional[float] = None
    silence_intervals_count: Optional[int] = None
    relative_loudness_pattern: str = "unknown"
    audio_visual_sync_notes: str = ""


@dataclass
class VisualTechniqueObservations:
    layout_type: str = "unknown"
    aspect_ratio: str = "unknown"
    crop_style: str = "unknown"
    background_treatment: str = "unknown"
    watermark_detected: bool = False
    subtitle_detected: bool = False
    motion_intensity: float = 0.0
    technique_tags: List[str] = field(default_factory=list)


@dataclass
class EvaluationScores:
    content_relevance: float
    content_relevance_tier: str
    editing_technique_value: Optional[float]
    editing_technique_tier: str
    technical_analyzability: float
    technical_analyzability_tier: str
    source_accessibility: float
    source_accessibility_tier: str
    evaluation_confidence: float
    composite_rank: Optional[float]
    rationales: Dict[str, str] = field(default_factory=dict)


@dataclass
class ScoringDimension:
    name: str
    raw_score: Optional[float]
    configured_weight: float
    normalized_weight: Optional[float]
    epistemic_state: str
    provenance: Optional[str]
    rationale: str


@dataclass
class CurationEvaluation:
    status: str
    is_complete: bool
    curation_priority_score: Optional[float]
    evidence_coverage: float
    tier: Optional[int]
    redundancy_penalty: float
    epistemic_level: str = "METADATA_TRIAGE"
    is_empirical_editing_quality: bool = False
    scoring_dimensions: Dict[str, Any] = field(default_factory=dict)
    exclusion_reason: Optional[str] = None


@dataclass
class DurationObservation:
    source: str
    raw_value: Any
    normalized_sec: Optional[float] = None
    retrieval_timestamp: Optional[str] = None
    confidence: Optional[str] = None


@dataclass
class AcquisitionGates:
    technical_access_status: str
    technical_access_rationale: str
    rights_and_permission_status: str
    rights_and_permission_rationale: str
    license_type: Optional[str] = None
    platform_terms_compliance_status: str = "RESTRICTED"
    platform_terms_compliance_rationale: str = ""
    overall_acquisition_authorized: bool = False
    intended_operation: str = "AUDIOVISUAL_ANALYSIS"
    operation_permissions: Dict[str, bool] = field(default_factory=dict)
    requires_attribution: bool = False
    sharealike_obligations: bool = False
    transport_verifier: Optional[str] = None
    transport_verification_timestamp: Optional[str] = None


@dataclass
class ReferenceItem:
    reference_id: str
    collection_type: str
    title: str
    original_url: str
    canonical_url: str
    platform: str
    creator_name: str
    discovery_query: str
    discovery_timestamp: str
    metadata_source: str
    accessibility_status: str
    analysis_state: str
    classification: str = "PREDEFINED_URL_INGESTED"
    quarantine_status: str = "ACTIVE"
    quarantine_reason: Optional[str] = None
    discovery_provider: Optional[str] = None
    publication_date: Optional[str] = None
    view_count: Optional[int] = None
    duration_sec: Optional[float] = None
    tags: List[str] = field(default_factory=list)
    evaluation: Optional[EvaluationScores] = None
    video_metadata: Optional[VideoMetadata] = None
    pacing_metrics: Optional[PacingMetrics] = None
    audio_observations: Optional[AudioTechniqueObservations] = None
    visual_observations: Optional[VisualTechniqueObservations] = None
    missing_fields: List[str] = field(default_factory=list)
    analysis_version: str = "1.1.0"
    last_updated: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    curation_evaluation: Optional[CurationEvaluation] = None
    acquisition_gates: Optional[AcquisitionGates] = None
    query_family: Optional[str] = None
    description: Optional[str] = None
    caption: Optional[str] = None
    channel_metadata: Optional[Dict[str, Any]] = None
    duration_observations: List[Dict[str, Any]] = field(default_factory=list)
    transport_verification: Optional[Dict[str, Any]] = None

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)
