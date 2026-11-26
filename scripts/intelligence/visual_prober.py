"""
Visual Scene Probing & Multimodal Orchestrator (Slice 3B.3).

Executes end-to-end visual scene probing across source VOD:
1. Samples timestamped frames via VisualSampler.
2. Extracts semantic features and entities via VisualClassifier.
3. Aggregates temporal scene intervals via SceneAggregator.
4. Correlates visual evidence with Slice 3B.2 audio evidence via MultiModalCorrelator.
5. Persists visual_evidence.json with atomic writes and cancellation support.
"""

import math
import os
from typing import Callable, Optional

from scripts.intelligence.audio_models import DetailedAnalysisEvidence
from scripts.intelligence.data_models import (
    STATUS_CANCELED,
    STATUS_COMPLETED,
    STATUS_FAILED,
    STATUS_NOT_STARTED,
    STATUS_PARTIAL,
    DetailedCheckpoint,
)
from scripts.intelligence.hud_ocr import HudOcrAnalyzer
from scripts.intelligence.multimodal_correlator import MultiModalCorrelator
from scripts.intelligence.scene_aggregator import SceneAggregator
from scripts.intelligence.visual_classifier import VisualClassifier
from scripts.intelligence.visual_models import VisualSceneEvidence
from scripts.intelligence.visual_sampler import VisualSampler

VISUAL_EVIDENCE_FILENAME = "visual_evidence.json"
VISUAL_CHECKPOINT_FILENAME = "visual_checkpoint.json"


class VisualProbingCanceledError(Exception):
    """Raised when visual scene probing is canceled."""


class VisualProber:
    """
    Orchestrates the visual scene understanding and multimodal correlation pipeline.
    """

    def __init__(
        self,
        job_dir: str,
        vod_id: str,
        job_id: str,
        fps: float = 1.0,
        target_width: int = 640,
        target_height: int = 360,
        progress_cb: Optional[Callable[[dict], None]] = None,
        enable_hud_ocr: bool = True,
        hud_ocr_analyzer: Optional[HudOcrAnalyzer] = None,
    ):
        self.job_dir = job_dir
        self.vod_id = vod_id
        self.job_id = job_id
        self.progress_cb = progress_cb
        self.sampler = VisualSampler(
            target_width=target_width,
            target_height=target_height,
            fps=fps,
        )
        self.classifier = VisualClassifier()
        self.aggregator = SceneAggregator()
        self.correlator = MultiModalCorrelator()
        self.enable_hud_ocr = bool(enable_hud_ocr)
        self.hud_ocr = hud_ocr_analyzer or (HudOcrAnalyzer() if self.enable_hud_ocr else None)

    def run(
        self,
        vod_path: str,
        duration_sec: float,
        detailed_audio_evidence: Optional[DetailedAnalysisEvidence] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> VisualSceneEvidence:
        """
        Execute visual scene probing and multimodal correlation.
        """
        os.makedirs(self.job_dir, exist_ok=True)
        evidence_path = os.path.join(self.job_dir, VISUAL_EVIDENCE_FILENAME)

        # 1. Initialize checkpoint
        checkpoint = DetailedCheckpoint(
            job_id=self.job_id,
            vod_id=self.vod_id,
            total_units=int(math.ceil(duration_sec)),
            unit_kind="sampled_second",
        )
        checkpoint.save(self.job_dir)

        evidence = VisualSceneEvidence(
            vod_id=self.vod_id,
            job_id=self.job_id,
            total_duration_sec=duration_sec,
            status=STATUS_PARTIAL,
        )

        observations = []
        total_seconds = max(1.0, duration_sec)

        try:
            for ts, frame_idx, frame_rgb, is_cut, delta, is_static in self.sampler.sample_frames(
                vod_path=vod_path,
                start_sec=0.0,
                duration_sec=duration_sec,
                cancel_check=cancel_check,
            ):
                if cancel_check and cancel_check():
                    raise VisualProbingCanceledError("Visual probing canceled during frame sampling")

                obs = self.classifier.analyze_frame(
                    timestamp_sec=ts,
                    frame_index=frame_idx,
                    frame_rgb=frame_rgb,
                    is_cut=is_cut,
                    motion_delta=delta,
                    is_static=is_static,
                )
                observations.append(obs)
                checkpoint.mark_unit_completed(frame_idx)

                # Progress callback
                if self.progress_cb:
                    pct = min(100.0, (ts / total_seconds) * 100.0)
                    self.progress_cb({
                        "stage": "VISUAL_SCENE_PROBING",
                        "percent": round(pct, 1),
                        "timestamp_sec": ts,
                        "frame_index": frame_idx,
                    })

        except VisualProbingCanceledError:
            checkpoint.mark_canceled()
            checkpoint.save(self.job_dir)
            evidence.status = STATUS_CANCELED
            evidence.save(evidence_path)
            raise
        except Exception as exc:
            checkpoint.mark_failed(str(exc))
            checkpoint.save(self.job_dir)
            evidence.status = STATUS_FAILED
            evidence.save(evidence_path)
            raise

        if cancel_check and cancel_check():
            checkpoint.mark_canceled()
            checkpoint.save(self.job_dir)
            evidence.status = STATUS_CANCELED
            evidence.save(evidence_path)
            raise VisualProbingCanceledError("Visual probing canceled after frame sampling")

        # 2. Temporal Scene Aggregation
        scene_intervals = self.aggregator.aggregate(observations)

        # 2B. Selective Offline HUD OCR Extraction (PRD Section 3.2)
        hud_ocr_events = []
        if self.enable_hud_ocr and self.hud_ocr is not None and not (cancel_check and cancel_check()):
            trigger_ts = [
                obs.timestamp_sec for obs in observations
                if obs.is_camera_cut or obs.motion_intensity >= 0.45
            ]
            hud_ocr_events = self.hud_ocr.scan_video(
                vod_path=vod_path,
                duration_sec=duration_sec,
                trigger_timestamps=trigger_ts,
                cancel_check=cancel_check,
            )
            if cancel_check and cancel_check():
                checkpoint.mark_canceled()
                checkpoint.save(self.job_dir)
                evidence.status = STATUS_CANCELED
                evidence.save(evidence_path)
                raise VisualProbingCanceledError("Visual probing canceled during HUD OCR scan")

        # 3. Multimodal Correlation with Audio Evidence
        correlated_moments = self.correlator.correlate(
            scene_intervals=scene_intervals,
            audio_evidence=detailed_audio_evidence,
        )

        # 4. Final Evidence Packaging & Persistence
        summary = {
            "total_observations": len(observations),
            "total_scene_intervals": len(scene_intervals),
            "total_correlated_moments": len(correlated_moments),
            "total_hud_ocr_events": len(hud_ocr_events),
            "scene_type_counts": {},
            "concordance_counts": {},
            "hud_ocr_counts": {},
        }
        for iv in scene_intervals:
            summary["scene_type_counts"][iv.scene_type] = summary["scene_type_counts"].get(iv.scene_type, 0) + 1
        for m in correlated_moments:
            summary["concordance_counts"][m.concordance] = summary["concordance_counts"].get(m.concordance, 0) + 1
        for h in hud_ocr_events:
            summary["hud_ocr_counts"][h.event_type] = summary["hud_ocr_counts"].get(h.event_type, 0) + 1

        evidence.status = STATUS_COMPLETED
        evidence.observations_count = len(observations)
        evidence.scene_intervals = scene_intervals
        evidence.correlated_moments = correlated_moments
        evidence.hud_ocr_events = hud_ocr_events
        evidence.summary = summary
        evidence.save(evidence_path)

        checkpoint.status = STATUS_COMPLETED
        checkpoint.save(self.job_dir)

        return evidence
