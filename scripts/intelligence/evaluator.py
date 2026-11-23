"""
SIDE Reference Evaluator and Ranking System (V1.1.0)
Implements an explainable, multi-criteria scoring algorithm with strict
epistemic evidence tiers (OBSERVED, METADATA_INFERRED, NOT_ANALYZED).
Never assigns editing technique scores based on keyword matching alone.
"""

import sys
from pathlib import Path

# Ensure repository root is on sys.path
BASE_DIR = Path(__file__).resolve().parent.parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from typing import Dict, Any, List, Optional
from scripts.intelligence.models import EvaluationScores, ReferenceItem


class ReferenceEvaluator:
    """Evaluates reference videos with explicit evidence separation."""

    RP_KEYWORDS = [
        "gta rp", "gtarp", "gta 5 rp", "gta v rp", "roleplay", "indopride",
        "kotakita", "alterlife", "eclipse rp", "nopixel", "state rp",
    ]

    def evaluate(self, item: ReferenceItem) -> EvaluationScores:
        title_lower = (item.title or "").lower()
        tags_lower = [t.lower() for t in item.tags]
        text_corpus = f"{title_lower} {' '.join(tags_lower)}".strip()

        is_quarantined = getattr(item, "quarantine_status", "ACTIVE") == "QUARANTINED"

        # 1. Content Relevance (0.0 - 10.0)
        # Uses candidate-owned metadata only; discovery_query is excluded from relevance evidence.
        rp_matches = sum(1 for kw in self.RP_KEYWORDS if kw in text_corpus)
        if item.collection_type == "internal":
            content_rel = 10.0
            rel_tier = "OBSERVED"
            rel_rationale = "Internal ground truth deliverable for SIDE GTA V RP."
        elif is_quarantined:
            content_rel = 0.0
            rel_tier = "UNVERIFIED"
            rel_rationale = f"Quarantined record: {getattr(item, 'quarantine_reason', 'Unverified')}"
        elif rp_matches >= 2:
            content_rel = 9.0
            rel_tier = "METADATA_INFERRED"
            rel_rationale = f"Strong GTA V RP topic alignment ({rp_matches} RP keyword matches in candidate title/tags)."
        elif rp_matches == 1:
            content_rel = 7.5
            rel_tier = "METADATA_INFERRED"
            rel_rationale = "Direct GTA V RP keyword match in candidate title or tags."
        elif "gta" in text_corpus:
            content_rel = 6.0
            rel_tier = "METADATA_INFERRED"
            rel_rationale = "General GTA content; roleplay context probable."
        else:
            content_rel = 4.0
            rel_tier = "METADATA_INFERRED"
            rel_rationale = "Peripheral gameplay content; roleplay context unconfirmed."

        # 2. Editing Technique Value (0.0 - 10.0 or None)
        # CRITICAL RULE: Never award technique scores without actual audiovisual analysis!
        if item.collection_type == "internal" and item.pacing_metrics:
            tech_val = 9.5
            tech_tier = "OBSERVED"
            tech_rationale = "Empirically measured @side.ox brand pacing, typography stroke, and blur geometry."
        elif item.pacing_metrics is not None and item.analysis_state == "ANALYZED":
            asl = item.pacing_metrics.asl_sec
            cpm = item.pacing_metrics.cuts_per_minute
            if 1.5 <= asl <= 4.5 and cpm >= 12.0:
                tech_val = 9.0
                tech_tier = "OBSERVED"
                tech_rationale = f"Observed short-form pacing: ASL={asl:.2f}s, Cuts/Min={cpm:.1f}."
            elif asl < 1.5:
                tech_val = 7.5
                tech_tier = "OBSERVED"
                tech_rationale = f"Observed rapid montage cutting style: ASL={asl:.2f}s."
            else:
                tech_val = 6.5
                tech_tier = "OBSERVED"
                tech_rationale = f"Observed slower narrative pacing: ASL={asl:.2f}s."
        else:
            # Metadata-only reference: NO technique score can be claimed
            tech_val = None
            tech_tier = "NOT_ANALYZED"
            tech_rationale = "Audiovisual stream not analyzed; editing technique score withheld per evidence policy."

        # 3. Technical Analyzability (0.0 - 10.0)
        if item.analysis_state == "ANALYZED" and item.video_metadata:
            tech_ana = 10.0
            ana_tier = "OBSERVED"
            ana_rationale = "Complete video and audio streams analyzed locally."
        elif is_quarantined:
            tech_ana = 0.0
            ana_tier = "UNVERIFIED"
            ana_rationale = "Quarantined reference; stream analyzability invalid."
        elif item.duration_sec and (15.0 <= item.duration_sec <= 90.0):
            tech_ana = 8.5
            ana_tier = "METADATA_INFERRED"
            ana_rationale = f"Target short-form duration: {item.duration_sec:.1f}s from verified metadata."
        elif item.duration_sec and item.duration_sec < 180.0:
            tech_ana = 7.0
            ana_tier = "METADATA_INFERRED"
            ana_rationale = f"Moderate duration ({item.duration_sec:.1f}s); suitable for pacing extraction."
        elif item.duration_sec:
            tech_ana = 5.0
            ana_tier = "METADATA_INFERRED"
            ana_rationale = f"Long-form content ({item.duration_sec:.1f}s); requires pre-segmentation."
        else:
            tech_ana = 4.0
            ana_tier = "METADATA_INFERRED"
            ana_rationale = "Duration unavailable in metadata; stream analyzability unverified."

        # 4. Source Accessibility (0.0 - 10.0)
        if item.accessibility_status == "LOCALLY_AVAILABLE":
            src_acc = 10.0
            acc_tier = "OBSERVED"
            acc_rationale = "Locally available on disk without network dependency."
        elif is_quarantined:
            src_acc = 0.0
            acc_tier = "UNVERIFIED"
            acc_rationale = f"Failed URL or invalid metadata: {getattr(item, 'quarantine_reason', 'Unverified')}"
        elif item.accessibility_status in ["PUBLIC", "VERIFIED_PUBLIC"]:
            src_acc = 8.5
            acc_tier = "METADATA_INFERRED"
            acc_rationale = "Publicly accessible on official video platform via verified oEmbed/API."
        elif item.accessibility_status == "REQUIRES_PERMISSION":
            src_acc = 3.0
            acc_tier = "METADATA_INFERRED"
            acc_rationale = "Restricted or login-gated content."
        elif item.accessibility_status in ["FILE_NOT_FOUND", "INVALID_URL"]:
            src_acc = 0.0
            acc_tier = "UNVERIFIED"
            acc_rationale = "Referenced URL or file path is invalid/missing."
        else:
            src_acc = 5.0
            acc_tier = "METADATA_INFERRED"
            acc_rationale = "Search indexing available; stream accessibility unverified."

        # 5. Evaluation Confidence (0.0 - 1.0)
        if item.analysis_state == "ANALYZED":
            conf = 1.0
            conf_rationale = "Fully validated with empirical video and audio metrics."
        elif is_quarantined:
            conf = 0.0
            conf_rationale = "Zero confidence: record is quarantined."
        elif item.metadata_source in ["youtube_oembed", "official_api"]:
            conf = 0.85
            conf_rationale = "Verified via official platform oEmbed endpoint."
        elif item.metadata_source == "youtube_web_search":
            conf = 0.80
            conf_rationale = "Extracted from live YouTube web search results."
        elif item.metadata_source == "search_index":
            conf = 0.65
            conf_rationale = "Extracted from search engine snippet index."
        else:
            conf = 0.40
            conf_rationale = "Preliminary discovery metadata; verification pending."

        # Composite Rank (0.0 - 10.0)
        if is_quarantined:
            composite = 0.0
        elif tech_val is not None:
            # Full audiovisual analysis available
            composite = round(
                (content_rel * 0.30) +
                (tech_val * 0.35) +
                (tech_ana * 0.15) +
                (src_acc * 0.10) +
                (conf * 10.0 * 0.10),
                2,
            )
        else:
            # Metadata-only reference: rank computed across available dimensions
            # Weights: Relevance (45%), Analyzability (25%), Accessibility (15%), Confidence (15%)
            composite = round(
                (content_rel * 0.45) +
                (tech_ana * 0.25) +
                (src_acc * 0.15) +
                (conf * 10.0 * 0.15),
                2,
            )

        return EvaluationScores(
            content_relevance=round(content_rel, 2),
            content_relevance_tier=rel_tier,
            editing_technique_value=tech_val,
            editing_technique_tier=tech_tier,
            technical_analyzability=round(tech_ana, 2),
            technical_analyzability_tier=ana_tier,
            source_accessibility=round(src_acc, 2),
            source_accessibility_tier=acc_tier,
            evaluation_confidence=round(conf, 2),
            composite_rank=composite,
            rationales={
                "content_relevance": rel_rationale,
                "editing_technique_value": tech_rationale,
                "technical_analyzability": ana_rationale,
                "source_accessibility": acc_rationale,
                "evaluation_confidence": conf_rationale,
            },
        )

    def evaluate_curation(
        self,
        candidate: ReferenceItem,
        active_library_items: Optional[List[Dict[str, Any]]] = None,
    ):
        from scripts.intelligence.curation_engine import CurationScorer
        return CurationScorer().evaluate_candidate(candidate, active_library_items=active_library_items)
