"""
Candidate Highlight Data Models (Phase 4 Slice 4A - Unified Multi-Modal Scorer).

Defines strongly-typed, verifiable data models for candidate highlights,
distinct temporal boundaries (core event vs context padding vs candidate window),
independent ranking scores, classification confidence, evidence quality metrics,
and explainability tags.
"""

from dataclasses import asdict, dataclass, field
import json
import os
import time
from typing import Dict, List, Optional, Any

# Canonical scenario types supported by multimodal evidence
SCENARIO_VEHICLE_PURSUIT = "VEHICLE_PURSUIT"
SCENARIO_COMBAT_ACTION = "COMBAT_ACTION"
SCENARIO_POLICE_ENCOUNTER = "POLICE_ENCOUNTER"
SCENARIO_CONFRONTATION = "CONFRONTATION"
SCENARIO_COMEDIC_MOMENT = "COMEDIC_MOMENT"
SCENARIO_CHARACTER_INTERACTION = "CHARACTER_INTERACTION"
SCENARIO_OTHER = "OTHER"
SCENARIO_UNKNOWN = "UNKNOWN"

SUPPORTED_SCENARIOS = {
    SCENARIO_VEHICLE_PURSUIT,
    SCENARIO_COMBAT_ACTION,
    SCENARIO_POLICE_ENCOUNTER,
    SCENARIO_CONFRONTATION,
    SCENARIO_COMEDIC_MOMENT,
    SCENARIO_CHARACTER_INTERACTION,
    SCENARIO_OTHER,
    SCENARIO_UNKNOWN,
}

# Concordance categories
CONCORDANCE_TRIPLE_CONCORDANT = "TRIPLE_CONCORDANT"  # Speech + acoustics + visual motion
CONCORDANCE_CONCORDANT = "CONCORDANT"                # 2 modalities corroborate
CONCORDANCE_AUDIO_ONLY = "AUDIO_ONLY"
CONCORDANCE_VISUAL_ONLY = "VISUAL_ONLY"
CONCORDANCE_DISCORDANT = "DISCORDANT"

# Review states
REVIEW_PENDING = "PENDING"
REVIEW_APPROVED = "APPROVED"
REVIEW_REJECTED = "REJECTED"


def now_iso_utc() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


@dataclass
class EvidenceQualityMetrics:
    """Quantitative completeness and reliability metrics for supporting evidence.
    
    Distinguishes temporal visual scene coverage (proportion of candidate window
    covered by observed visual scene intervals) from peak motion intensity.
    """
    audio_coverage_pct: float = 0.0
    speech_coverage_pct: float = 0.0
    visual_coverage_pct: float = 0.0       # Non-overlapping temporal scene coverage in window
    peak_motion_intensity: float = 0.0     # Normalized peak motion signal in window
    concordance_level: str = CONCORDANCE_AUDIO_ONLY
    missing_modalities: List[str] = field(default_factory=list)
    has_clipping_or_glitch: bool = False

    def to_dict(self) -> dict:
        return {
            "audio_coverage_pct": round(self.audio_coverage_pct, 3),
            "speech_coverage_pct": round(self.speech_coverage_pct, 3),
            "visual_coverage_pct": round(self.visual_coverage_pct, 3),
            "peak_motion_intensity": round(self.peak_motion_intensity, 3),
            "concordance_level": self.concordance_level,
            "missing_modalities": self.missing_modalities,
            "has_clipping_or_glitch": self.has_clipping_or_glitch,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "EvidenceQualityMetrics":
        return cls(
            audio_coverage_pct=float(d.get("audio_coverage_pct", 0.0)),
            speech_coverage_pct=float(d.get("speech_coverage_pct", 0.0)),
            visual_coverage_pct=float(d.get("visual_coverage_pct", 0.0)),
            peak_motion_intensity=float(d.get("peak_motion_intensity", 0.0)),
            concordance_level=d.get("concordance_level", CONCORDANCE_AUDIO_ONLY),
            missing_modalities=list(d.get("missing_modalities", [])),
            has_clipping_or_glitch=bool(d.get("has_clipping_or_glitch", False)),
        )


@dataclass
class ScoreBreakdown:
    """Transparent heuristic score components and applied penalties."""
    audio_component: float = 0.0
    speech_component: float = 0.0
    visual_component: float = 0.0
    concordance_bonus: float = 0.0
    penalties: Dict[str, float] = field(default_factory=dict)
    raw_composite: float = 0.0
    final_score: float = 0.0

    def to_dict(self) -> dict:
        return {
            "audio_component": round(self.audio_component, 4),
            "speech_component": round(self.speech_component, 4),
            "visual_component": round(self.visual_component, 4),
            "concordance_bonus": round(self.concordance_bonus, 4),
            "penalties": {k: round(v, 4) for k, v in self.penalties.items()},
            "raw_composite": round(self.raw_composite, 4),
            "final_score": round(self.final_score, 4),
        }

    @classmethod
    def from_dict(cls, d: dict) -> "ScoreBreakdown":
        return cls(
            audio_component=float(d.get("audio_component", 0.0)),
            speech_component=float(d.get("speech_component", 0.0)),
            visual_component=float(d.get("visual_component", 0.0)),
            concordance_bonus=float(d.get("concordance_bonus", 0.0)),
            penalties={k: float(v) for k, v in d.get("penalties", {}).items()},
            raw_composite=float(d.get("raw_composite", 0.0)),
            final_score=float(d.get("final_score", 0.0)),
        )


@dataclass
class CandidateHighlight:
    """Canonical model for a single proposed highlight moment."""
    candidate_id: str
    scenario: str
    ranking_score: float
    confidence: float
    concordance: str

    # Distinct temporal boundaries (PRD Section 3.4)
    core_start_sec: float
    core_end_sec: float
    pre_context_sec: float          # Initial requested pre-event context
    post_context_sec: float         # Initial requested post-event context
    window_start_sec: float
    window_end_sec: float
    window_duration_sec: float

    # Suggested editing trim boundaries (defaults to active event framing)
    suggested_trim_in_sec: float
    suggested_trim_out_sec: float
    suggested_crop_offset_x: float = 0.50

    # Actual elapsed margins from window edges to core event
    actual_pre_margin_sec: float = 0.0   # Actual pre-margin from window_start to core_start
    actual_post_margin_sec: float = 0.0  # Actual post-margin from core_end to window_end

    # Evidence details & references
    trigger_reason: str = ""
    reasoning_tags: List[str] = field(default_factory=list)
    limitations: List[str] = field(default_factory=list)
    speech_summary: str = ""
    speech_segments: List[dict] = field(default_factory=list)
    acoustic_events: List[dict] = field(default_factory=list)
    visual_cues: List[str] = field(default_factory=list)

    # Detailed scoring & quality metrics
    score_breakdown: Optional[ScoreBreakdown] = None
    evidence_quality: Optional[EvidenceQualityMetrics] = None

    # Workspace status & notes
    status: str = REVIEW_PENDING
    notes: str = ""
    provenance: Dict[str, Any] = field(default_factory=dict)

    @property
    def id(self) -> str:
        """Alias for workspace UI and legacy compatibility."""
        return self.candidate_id

    def to_dict(self) -> dict:
        """Serializes candidate highlight to JSON-compatible dictionary."""
        return {
            # Canonical identifiers and classifications
            "candidate_id": self.candidate_id,
            "id": self.candidate_id,  # Workspace UI alias
            "scenario": self.scenario,
            "scenario_type": self.scenario,  # Workspace synthesizer alias
            "ranking_score": round(self.ranking_score, 4),
            "confidence": round(self.confidence, 4),
            "overall_confidence": round(self.confidence, 4),  # Workspace alias
            "concordance": self.concordance,

            # Boundaries
            "core_start_sec": round(self.core_start_sec, 3),
            "core_end_sec": round(self.core_end_sec, 3),
            "pre_context_sec": round(self.pre_context_sec, 3),
            "post_context_sec": round(self.post_context_sec, 3),
            "actual_pre_margin_sec": round(self.actual_pre_margin_sec, 3),
            "actual_post_margin_sec": round(self.actual_post_margin_sec, 3),
            "window_start_sec": round(self.window_start_sec, 3),
            "window_end_sec": round(self.window_end_sec, 3),
            "window_duration_sec": round(self.window_duration_sec, 3),
            "original_start_sec": round(self.window_start_sec, 3),  # UI alias
            "original_end_sec": round(self.window_end_sec, 3),      # UI alias
            "original_duration": round(self.window_duration_sec, 3),# UI alias

            # Suggested trims & crop
            "suggested_trim_in_sec": round(self.suggested_trim_in_sec, 3),
            "suggested_trim_out_sec": round(self.suggested_trim_out_sec, 3),
            "trim_start_sec": round(self.suggested_trim_in_sec, 3),  # UI alias
            "trim_end_sec": round(self.suggested_trim_out_sec, 3),    # UI alias
            "suggested_crop_offset_x": round(self.suggested_crop_offset_x, 3),
            "crop_offset_x": round(self.suggested_crop_offset_x, 3),  # UI alias

            # Explanations and tags
            "trigger_reason": self.trigger_reason,
            "reasoning_tags": list(self.reasoning_tags),
            "limitations": list(self.limitations),
            "speech_summary": self.speech_summary,
            "speech_segments": self.speech_segments,
            "acoustic_events": self.acoustic_events,
            "visual_cues": list(self.visual_cues),

            # Quality and breakdown
            "score_breakdown": self.score_breakdown.to_dict() if self.score_breakdown else None,
            "evidence_quality": self.evidence_quality.to_dict() if self.evidence_quality else None,

            # State
            "status": self.status,
            "notes": self.notes,
            "provenance": self.provenance,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "CandidateHighlight":
        score_bd_data = d.get("score_breakdown")
        score_bd = ScoreBreakdown.from_dict(score_bd_data) if score_bd_data else None

        eq_data = d.get("evidence_quality")
        eq = EvidenceQualityMetrics.from_dict(eq_data) if eq_data else None

        # Resolve primary and alias fields safely
        cid = str(d.get("candidate_id") or d.get("id") or "cand_unknown")
        scen = str(d.get("scenario") or d.get("scenario_type") or SCENARIO_UNKNOWN)
        r_score = float(d.get("ranking_score", d.get("confidence", 0.5)))
        conf = float(d.get("confidence", d.get("overall_confidence", 0.5)))
        conc = str(d.get("concordance", CONCORDANCE_AUDIO_ONLY))

        w_start = float(d.get("window_start_sec", d.get("original_start_sec", 0.0)))
        w_end = float(d.get("window_end_sec", d.get("original_end_sec", w_start + 30.0)))
        w_dur = float(d.get("window_duration_sec", d.get("original_duration", w_end - w_start)))

        core_s = float(d.get("core_start_sec", w_start))
        core_e = float(d.get("core_end_sec", w_end))
        pre_c = float(d.get("pre_context_sec", max(0.0, core_s - w_start)))
        post_c = float(d.get("post_context_sec", max(0.0, w_end - core_e)))
        act_pre = float(d.get("actual_pre_margin_sec", max(0.0, core_s - w_start)))
        act_post = float(d.get("actual_post_margin_sec", max(0.0, w_end - core_e)))

        trim_in = float(d.get("suggested_trim_in_sec", d.get("trim_start_sec", w_start)))
        trim_out = float(d.get("suggested_trim_out_sec", d.get("trim_end_sec", w_end)))
        crop_x = float(d.get("suggested_crop_offset_x", d.get("crop_offset_x", 0.50)))

        return cls(
            candidate_id=cid,
            scenario=scen,
            ranking_score=r_score,
            confidence=conf,
            concordance=conc,
            core_start_sec=core_s,
            core_end_sec=core_e,
            pre_context_sec=pre_c,
            post_context_sec=post_c,
            actual_pre_margin_sec=act_pre,
            actual_post_margin_sec=act_post,
            window_start_sec=w_start,
            window_end_sec=w_end,
            window_duration_sec=w_dur,
            suggested_trim_in_sec=trim_in,
            suggested_trim_out_sec=trim_out,
            suggested_crop_offset_x=crop_x,
            trigger_reason=str(d.get("trigger_reason", "")),
            reasoning_tags=list(d.get("reasoning_tags", [])),
            limitations=list(d.get("limitations", [])),
            speech_summary=str(d.get("speech_summary", "")),
            speech_segments=list(d.get("speech_segments", [])),
            acoustic_events=list(d.get("acoustic_events", [])),
            visual_cues=list(d.get("visual_cues", [])),
            score_breakdown=score_bd,
            evidence_quality=eq,
            status=str(d.get("status", REVIEW_PENDING)),
            notes=str(d.get("notes", "")),
            provenance=dict(d.get("provenance", {})),
        )


@dataclass
class HighlightProposalLedger:
    """Top-level ledger containing all synthesized candidate highlight proposals."""
    vod_id: str
    job_id: str
    total_duration_sec: float
    generated_at: str = field(default_factory=now_iso_utc)
    generator_version: str = "1.0.0"
    candidates: List[CandidateHighlight] = field(default_factory=list)
    summary: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "vod_id": self.vod_id,
            "job_id": self.job_id,
            "total_duration_sec": round(self.total_duration_sec, 3),
            "generated_at": self.generated_at,
            "generator_version": self.generator_version,
            "candidates": [c.to_dict() for c in self.candidates],
            "summary": self.summary,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "HighlightProposalLedger":
        return cls(
            vod_id=str(d.get("vod_id", "")),
            job_id=str(d.get("job_id", "")),
            total_duration_sec=float(d.get("total_duration_sec", 0.0)),
            generated_at=str(d.get("generated_at", now_iso_utc())),
            generator_version=str(d.get("generator_version", "1.0.0")),
            candidates=[CandidateHighlight.from_dict(c) for c in d.get("candidates", [])],
            summary=dict(d.get("summary", {})),
        )

    def save(self, filepath: str) -> None:
        """Atomically saves ledger to disk via temporary file."""
        tmp_path = f"{filepath}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(self.to_dict(), f, indent=2)
        os.replace(tmp_path, filepath)

    @classmethod
    def load(cls, filepath: str) -> "HighlightProposalLedger":
        with open(filepath, "r", encoding="utf-8") as f:
            return cls.from_dict(json.load(f))

