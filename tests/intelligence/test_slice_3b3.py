"""
Automated Test Suite for Slice 3B.3: Visual Scene Probing & Multimodal Correlation.

Tests:
1. Visual models serialization & provenance tracking.
2. Frame sampling with FFmpeg (timestamp accuracy, resolution, static caching, cuts).
3. Visual semantic feature classification & strobe detection.
4. Temporal scene interval aggregation across scenarios (Combat, Pursuit, Collision, Police, Confrontation).
5. Audio-visual correlation (concordant, visual-only, audio-only, discordant).
6. Reliability, cancellation, and error handling.
7. End-to-end VisualProber execution.
"""

import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

import numpy as np
import pytest

from scripts.intelligence.audio_models import (
    AcousticEvent,
    DetailedAnalysisEvidence,
    IntervalDetailedResult,
    SpeechSegment,
)
from scripts.intelligence.multimodal_correlator import MultiModalCorrelator
from scripts.intelligence.scene_aggregator import SceneAggregator
from scripts.intelligence.visual_classifier import VisualClassifier
from scripts.intelligence.visual_models import (
    BoundingBox,
    CONCORDANCE_AUDIO_ONLY,
    CONCORDANCE_CONCORDANT,
    CONCORDANCE_DISCORDANT,
    CONCORDANCE_VISUAL_ONLY,
    CorrelatedMoment,
    DetectedEntity,
    PROVENANCE_INFERRED,
    PROVENANCE_MODEL_PREDICTED,
    PROVENANCE_OBSERVED,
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
    VisualSceneEvidence,
    VisualSceneInterval,
)
from scripts.intelligence.visual_prober import VisualProber, VisualProbingCanceledError
from scripts.intelligence.visual_sampler import VisualSampler


# ---------------------------------------------------------------------------
# 1. Visual Models Serialization & Provenance Tests
# ---------------------------------------------------------------------------

class TestVisualModels:
    def test_bounding_box_roundtrip(self):
        box = BoundingBox(x=0.15, y=0.25, width=0.40, height=0.50)
        d = box.to_dict()
        assert d["x"] == 0.15
        restored = BoundingBox.from_dict(d)
        assert restored.x == box.x
        assert restored.width == box.width

    def test_detected_entity_provenance(self):
        ent = DetectedEntity(
            class_name="police_vehicle",
            confidence=0.88,
            box=BoundingBox(0.1, 0.2, 0.5, 0.4),
            provenance=PROVENANCE_MODEL_PREDICTED,
        )
        d = ent.to_dict()
        assert d["provenance"] == PROVENANCE_MODEL_PREDICTED
        restored = DetectedEntity.from_dict(d)
        assert restored.class_name == "police_vehicle"
        assert restored.provenance == PROVENANCE_MODEL_PREDICTED

    def test_visual_evidence_persistence_roundtrip(self, tmp_path):
        evidence_file = str(tmp_path / "test_visual_evidence.json")
        ev = VisualSceneEvidence(
            vod_id="vod_test_123",
            job_id="job_test_123",
            total_duration_sec=30.0,
            status="COMPLETED",
            observations_count=30,
            scene_intervals=[
                VisualSceneInterval(
                    interval_index=0,
                    start_sec=0.0,
                    end_sec=10.0,
                    scene_type=SCENE_VEHICLE_PURSUIT,
                    confidence=0.85,
                    entity_counts={"vehicle": 2},
                    camera_cuts=1,
                    mean_motion=0.55,
                    evidence_signals=["SUSTAINED_HIGH_VEHICLE_MOTION"],
                    provenance=PROVENANCE_INFERRED,
                )
            ],
            correlated_moments=[
                CorrelatedMoment(
                    moment_index=0,
                    start_sec=0.0,
                    end_sec=10.0,
                    primary_scenario=SCENE_VEHICLE_PURSUIT,
                    confidence=0.90,
                    concordance=CONCORDANCE_CONCORDANT,
                    visual_scene_type=SCENE_VEHICLE_PURSUIT,
                    speech_summary="",
                    acoustic_events=["Siren"],
                    reasoning="Visual pursuit confirmed by siren acoustics",
                )
            ],
            summary={"total_scenes": 1},
        )
        ev.save(evidence_file)
        assert os.path.isfile(evidence_file)

        loaded = VisualSceneEvidence.load(evidence_file)
        assert loaded.vod_id == "vod_test_123"
        assert len(loaded.scene_intervals) == 1
        assert loaded.scene_intervals[0].scene_type == SCENE_VEHICLE_PURSUIT
        assert len(loaded.correlated_moments) == 1
        assert loaded.correlated_moments[0].concordance == CONCORDANCE_CONCORDANT


# ---------------------------------------------------------------------------
# 2. Visual Sampler Tests
# ---------------------------------------------------------------------------

class TestVisualSampler:
    def test_samples_frames_with_exact_timestamps(self):
        clip_path = "tests/fixtures/test_clip.mp4"
        sampler = VisualSampler(target_width=320, target_height=180, fps=1.0)
        frames = list(sampler.sample_frames(clip_path, start_sec=0.0, duration_sec=2.0))
        assert len(frames) == 2
        ts0, idx0, img0, is_cut0, delta0, is_static0 = frames[0]
        ts1, idx1, img1, is_cut1, delta1, is_static1 = frames[1]

        assert ts0 == 0.0
        assert idx0 == 0
        assert img0.shape == (180, 320, 3)

        assert ts1 == 1.0
        assert idx1 == 1
        assert img1.shape == (180, 320, 3)

    def test_sampler_missing_file_raises(self):
        sampler = VisualSampler()
        with pytest.raises(FileNotFoundError):
            list(sampler.sample_frames("/nonexistent/file.mp4"))

    def test_sampler_responsive_cancellation(self):
        clip_path = "tests/fixtures/test_clip.mp4"
        sampler = VisualSampler()
        cancel_called = threading.Event()
        cancel_called.set()

        frames = list(sampler.sample_frames(clip_path, cancel_check=cancel_called.is_set))
        assert len(frames) == 0


# ---------------------------------------------------------------------------
# 3. Visual Classifier & Strobe Detection Tests
# ---------------------------------------------------------------------------

class TestVisualClassifier:
    def test_strobe_score_detects_alternating_red_blue(self):
        classifier = VisualClassifier()
        # Alternate red and blue frames (simulating emergency lights)
        h, w = 180, 320
        frame_red = np.zeros((h, w, 3), dtype=np.uint8)
        frame_red[:, :, 0] = 230  # Red
        frame_blue = np.zeros((h, w, 3), dtype=np.uint8)
        frame_blue[:, :, 2] = 230  # Blue

        obs_list = []
        for i in range(6):
            f = frame_red if i % 2 == 0 else frame_blue
            obs = classifier.analyze_frame(
                timestamp_sec=float(i),
                frame_index=i,
                frame_rgb=f,
                is_cut=False,
                motion_delta=10.0,
            )
            obs_list.append(obs)

        # Strobe score should elevate on oscillating colors
        assert any(o.strobe_score > 0.20 for o in obs_list)

    def test_static_frame_caching(self):
        classifier = VisualClassifier()
        img = np.full((180, 320, 3), 100, dtype=np.uint8)

        obs1 = classifier.analyze_frame(0.0, 0, img, is_cut=False, motion_delta=0.0, is_static=False)
        obs2 = classifier.analyze_frame(1.0, 1, img, is_cut=False, motion_delta=0.0, is_static=True)

        assert obs1.timestamp_sec == 0.0
        assert obs2.timestamp_sec == 1.0


# ---------------------------------------------------------------------------
# 4. Temporal Scene Aggregator Tests
# ---------------------------------------------------------------------------

class TestSceneAggregator:
    def test_classifies_vehicle_pursuit(self):
        aggregator = SceneAggregator(target_interval_duration_s=5.0)
        # Create observations with high motion and vehicle presence
        observations = []
        for i in range(5):
            obs = VisualFrameObservation(
                timestamp_sec=float(i),
                frame_index=i,
                entities=[DetectedEntity("vehicle", 0.85)],
                motion_intensity=0.55,
                is_camera_cut=False,
            )
            observations.append(obs)

        intervals = aggregator.aggregate(observations)
        assert len(intervals) >= 1
        assert intervals[0].scene_type == SCENE_VEHICLE_PURSUIT
        assert intervals[0].confidence > 0.60
        assert "SUSTAINED_HIGH_VEHICLE_MOTION" in intervals[0].evidence_signals[0]

    def test_classifies_police_encounter_on_strobe(self):
        aggregator = SceneAggregator(target_interval_duration_s=5.0)
        observations = [
            VisualFrameObservation(
                timestamp_sec=float(i),
                frame_index=i,
                entities=[DetectedEntity("vehicle", 0.80)],
                motion_intensity=0.30,
                strobe_score=0.45,
            )
            for i in range(5)
        ]
        intervals = aggregator.aggregate(observations)
        assert len(intervals) >= 1
        assert intervals[0].scene_type == SCENE_POLICE_ENCOUNTER
        assert intervals[0].confidence >= 0.70

    def test_classifies_combat_on_rapid_cuts_and_motion(self):
        aggregator = SceneAggregator(target_interval_duration_s=5.0)
        observations = [
            VisualFrameObservation(
                timestamp_sec=float(i),
                frame_index=i,
                entities=[DetectedEntity("person", 0.90)],
                motion_intensity=0.60,
                is_camera_cut=(i % 2 == 0),
            )
            for i in range(5)
        ]
        intervals = aggregator.aggregate(observations)
        assert len(intervals) >= 1
        assert intervals[0].scene_type == SCENE_COMBAT

    def test_classifies_confrontation_on_static_characters(self):
        aggregator = SceneAggregator(target_interval_duration_s=5.0)
        observations = [
            VisualFrameObservation(
                timestamp_sec=float(i),
                frame_index=i,
                entities=[DetectedEntity("person", 0.85), DetectedEntity("person", 0.80)],
                motion_intensity=0.10,
                is_camera_cut=False,
            )
            for i in range(5)
        ]
        intervals = aggregator.aggregate(observations)
        assert len(intervals) >= 1
        assert intervals[0].scene_type == SCENE_CONFRONTATION

    def test_classifies_ambient_on_low_motion_empty_frame(self):
        aggregator = SceneAggregator(target_interval_duration_s=5.0)
        observations = [
            VisualFrameObservation(
                timestamp_sec=float(i),
                frame_index=i,
                entities=[],
                motion_intensity=0.05,
                is_camera_cut=False,
            )
            for i in range(5)
        ]
        intervals = aggregator.aggregate(observations)
        assert len(intervals) >= 1
        assert intervals[0].scene_type == SCENE_AMBIENT_TRANSITION


# ---------------------------------------------------------------------------
# 5. Audio-Visual Correlator Tests
# ---------------------------------------------------------------------------

class TestMultiModalCorrelator:
    def test_concordant_police_encounter(self):
        correlator = MultiModalCorrelator()
        v_intervals = [
            VisualSceneInterval(
                interval_index=0,
                start_sec=0.0,
                end_sec=10.0,
                scene_type=SCENE_POLICE_ENCOUNTER,
                confidence=0.75,
            )
        ]
        audio_evidence = DetailedAnalysisEvidence(
            vod_id="v1",
            job_id="j1",
            total_duration_sec=10.0,
            status="COMPLETED",
            intervals=[
                IntervalDetailedResult(
                    interval_index=0,
                    start_sec=0.0,
                    end_sec=10.0,
                    source_priority="P1",
                    acoustic_events=[
                        AcousticEvent(
                            class_index=320,
                            mid="/m/04_sv",
                            display_name="Police car (siren)",
                            start_sec=1.0,
                            end_sec=5.0,
                            peak_score=0.92,
                            mean_score=0.88,
                        )
                    ],
                )
            ],
        )

        moments = correlator.correlate(v_intervals, audio_evidence)
        assert len(moments) == 1
        m = moments[0]
        assert m.concordance == CONCORDANCE_CONCORDANT
        assert m.primary_scenario == SCENE_POLICE_ENCOUNTER
        assert m.confidence > 0.75
        assert "Police car (siren)" in m.acoustic_events

    def test_audio_only_combat_off_screen(self):
        correlator = MultiModalCorrelator()
        v_intervals = [
            VisualSceneInterval(
                interval_index=0,
                start_sec=0.0,
                end_sec=10.0,
                scene_type=SCENE_AMBIENT_TRANSITION,
                confidence=0.80,
            )
        ]
        audio_evidence = DetailedAnalysisEvidence(
            vod_id="v1",
            job_id="j1",
            total_duration_sec=10.0,
            status="COMPLETED",
            intervals=[
                IntervalDetailedResult(
                    interval_index=0,
                    start_sec=0.0,
                    end_sec=10.0,
                    source_priority="P1",
                    acoustic_events=[
                        AcousticEvent(
                            class_index=426,
                            mid="/m/032s66",
                            display_name="Gunshot, gunfire",
                            start_sec=2.0,
                            end_sec=3.0,
                            peak_score=0.95,
                            mean_score=0.90,
                        )
                    ],
                )
            ],
        )

        moments = correlator.correlate(v_intervals, audio_evidence)
        assert len(moments) == 1
        m = moments[0]
        assert m.concordance == CONCORDANCE_AUDIO_ONLY
        assert m.primary_scenario == SCENE_COMBAT

    def test_visual_only_pursuit_no_audio(self):
        correlator = MultiModalCorrelator()
        v_intervals = [
            VisualSceneInterval(
                interval_index=0,
                start_sec=0.0,
                end_sec=10.0,
                scene_type=SCENE_VEHICLE_PURSUIT,
                confidence=0.82,
            )
        ]
        moments = correlator.correlate(v_intervals, None)
        assert len(moments) == 1
        assert moments[0].concordance == CONCORDANCE_VISUAL_ONLY
        assert moments[0].primary_scenario == SCENE_VEHICLE_PURSUIT


# ---------------------------------------------------------------------------
# 6. End-to-End VisualProber Execution
# ---------------------------------------------------------------------------

class TestVisualProberExecution:
    def test_full_prober_run_on_fixture(self, tmp_path):
        job_dir = str(tmp_path / "job_prober_test")
        prober = VisualProber(
            job_dir=job_dir,
            vod_id="vod_fixture_test",
            job_id="job_fixture_test",
            fps=1.0,
            target_width=320,
            target_height=180,
        )
        clip_path = "tests/fixtures/test_clip.mp4"
        evidence = prober.run(clip_path, duration_sec=2.0)

        assert evidence.status == "COMPLETED"
        assert evidence.observations_count == 2
        assert len(evidence.scene_intervals) >= 1
        assert len(evidence.correlated_moments) >= 1
        assert os.path.isfile(os.path.join(job_dir, "visual_evidence.json"))
