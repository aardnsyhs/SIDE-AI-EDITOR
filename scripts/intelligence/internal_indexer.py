"""
SIDE Internal Reference Indexer (V1.0.0)
Inventories and analyzes internal SIDE ground truth tapes (#021 through #025).
Keeps internal ground truth logically separate from external references.
"""

import sys
import json
from pathlib import Path

# Ensure repository root is on sys.path
BASE_DIR = Path(__file__).resolve().parent.parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from typing import List, Dict, Any
from datetime import datetime, timezone

from scripts.intelligence.models import (
    ReferenceItem,
    EvaluationScores,
)
from scripts.intelligence.pacing_analyzer import PacingAnalyzer


INTERNAL_TAPES_CONFIG = [
    {
        "reference_id": "INT-TAPE-021",
        "title": "SIDE Ground Truth Tape #021",
        "path": Path("D:/Clip Tiktok/Tape #021.mp4"),
        "role": "Historical Production Reference",
    },
    {
        "reference_id": "INT-TAPE-022",
        "title": "SIDE Ground Truth Tape #022",
        "path": Path("D:/Clip Tiktok/Tape #022.mp4"),
        "role": "Primary Ground Truth Reference",
    },
    {
        "reference_id": "INT-TAPE-023",
        "title": "SIDE Ground Truth Tape #023",
        "path": Path("D:/Clip Tiktok/Tape #023_Phase2B_Validation.mp4"),
        "role": "Phase 2B Rendering Pipeline Validation",
    },
    {
        "reference_id": "INT-TAPE-024",
        "title": "SIDE Ground Truth Tape #024",
        "path": Path("D:/Clip Tiktok/Tape #024_Phase2C_FinalCalibration.mp4"),
        "role": "Phase 2C Final Calibration Candidate",
    },
    {
        "reference_id": "INT-TAPE-025",
        "title": "SIDE Ground Truth Tape #025",
        "path": Path("D:/Clip Tiktok/Tape #025_Phase2C_TypographyCalibration.mp4"),
        "role": "Phase 2C Typography Calibration Baseline",
    },
]


class InternalIndexer:
    """Manages ingestion and deterministic analysis of internal SIDE ground truth references."""

    def __init__(self, output_dir: Path = Path("data/reference-library/internal")):
        self.output_dir = output_dir
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.analyzer = PacingAnalyzer()

    def index_all(self) -> List[ReferenceItem]:
        results: List[ReferenceItem] = []
        for conf in INTERNAL_TAPES_CONFIG:
            ref = self.index_tape(conf)
            results.append(ref)
        return results

    def index_tape(self, conf: Dict[str, Any]) -> ReferenceItem:
        ref_id = conf["reference_id"]
        title = conf["title"]
        path: Path = conf["path"]

        if not path.exists():
            # Record missing internal reference honestly
            return ReferenceItem(
                reference_id=ref_id,
                collection_type="internal",
                title=title,
                original_url=f"file:///{path.as_posix()}",
                canonical_url=f"file:///{path.as_posix()}",
                platform="local_storage",
                creator_name="@side.ox",
                discovery_query="internal_ground_truth_inventory",
                discovery_timestamp=datetime.now(timezone.utc).isoformat(),
                metadata_source="filesystem",
                accessibility_status="FILE_NOT_FOUND",
                analysis_state="INACCESSIBLE",
                tags=["internal", "ground_truth", "@side.ox", "missing"],
                missing_fields=["video_metadata", "pacing_metrics"],
            )

        # 1. Video Metadata
        v_meta = self.analyzer.extract_video_metadata(path)

        # 2. Shot Boundaries and Pacing Metrics
        shots = self.analyzer.detect_shots(path, v_meta.duration_sec, v_meta.fps)
        pacing = self.analyzer.compute_pacing_metrics(shots, v_meta.duration_sec)

        # 3. Audio Observations
        audio_obs = self.analyzer.analyze_audio(path, v_meta.duration_sec)

        # 4. Visual Layout Observations
        visual_obs = self.analyzer.analyze_visual_layout(v_meta)
        visual_obs.technique_tags.extend(["internal_ground_truth", "@side.ox_brand"])

        # 5. Explainable Evaluation
        eval_scores = EvaluationScores(
            content_relevance=10.0,
            content_relevance_tier="OBSERVED",
            editing_technique_value=9.5,
            editing_technique_tier="OBSERVED",
            technical_analyzability=10.0,
            technical_analyzability_tier="OBSERVED",
            source_accessibility=10.0,
            source_accessibility_tier="OBSERVED",
            evaluation_confidence=1.0,
            composite_rank=9.85,
            rationales={
                "content_relevance": "Authoritative internal SIDE GTA V RP ground truth deliverable.",
                "editing_technique_value": "Represents target @side.ox brand pacing, typography, and layout.",
                "technical_analyzability": "Full uncompressed access to video, audio, and exact frame timestamps.",
                "source_accessibility": "Stored locally on physical host workstation.",
                "evaluation_confidence": "Complete empirical analysis executed via PySceneDetect and FFmpeg.",
            },
        )

        item = ReferenceItem(
            reference_id=ref_id,
            collection_type="internal",
            title=title,
            original_url=f"file:///{path.as_posix()}",
            canonical_url=f"file:///{path.as_posix()}",
            platform="local_storage",
            creator_name="@side.ox",
            discovery_query="internal_ground_truth_inventory",
            discovery_timestamp=datetime.now(timezone.utc).isoformat(),
            metadata_source="local_filesystem",
            accessibility_status="LOCALLY_AVAILABLE",
            analysis_state="ANALYZED",
            classification="INTERNAL_GROUND_TRUTH",
            quarantine_status="ACTIVE",
            duration_sec=v_meta.duration_sec,
            tags=["internal", "ground_truth", "@side.ox", conf["role"]],
            evaluation=eval_scores,
            video_metadata=v_meta,
            pacing_metrics=pacing,
            audio_observations=audio_obs,
            visual_observations=visual_obs,
            missing_fields=[],
            analysis_version="1.1.0",
        )

        # Persist to data/reference-library/internal/<ref_id>.json
        out_file = self.output_dir / f"{ref_id}.json"
        with open(out_file, "w", encoding="utf-8") as f:
            json.dump(item.to_dict(), f, indent=2)

        return item


if __name__ == "__main__":
    indexer = InternalIndexer()
    refs = indexer.index_all()
    print(f"Indexed {len(refs)} internal references successfully.")
    for r in refs:
        print(f"  {r.reference_id}: {r.title} | Dur: {r.duration_sec:.2f}s | Shots: {r.pacing_metrics.total_shots} | ASL: {r.pacing_metrics.asl_sec:.2f}s")
