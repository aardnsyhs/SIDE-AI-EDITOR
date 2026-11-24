"""
Test suite for Phase 4 Slice 4A: Unified Multi-Modal Candidate Scorer.

Validates:
1. Continuous engine noise without an interesting event (highway driving penalized).
2. Vehicle pursuit with low dialogue.
3. Comedic dialogue with minimal visual movement.
4. Gunfire with supporting visual evidence.
5. Dense but uninteresting conversation.
6. Missing audio modality handling.
7. Missing visual modality handling.
8. Conflicting modality evidence (VISUAL_ONLY vs AUDIO_ONLY).
9. Speech segments crossing 10-second interval boundaries.
10. Acoustic events crossing 10-second interval boundaries.
11. Events near VOD boundaries (start/end clamping, no negative timestamps).
12. Candidate duration and context handling (PRD 30-90s bracket, 3-5s pre, 2-4s post context).
13. Duplicate event suppression.
14. Overlapping candidate resolution (>60% IoU suppressed).
15. Stable candidate identity.
16. Source identity and timestamp validation.
17. Schema compatibility with review workspace.
18. Serialization and deserialization roundtrip.
"""

import json
import os
import tempfile
import pytest

from scripts.intelligence.candidate_models import (
    CandidateHighlight,
    HighlightProposalLedger,
    SCENARIO_COMBAT_ACTION,
    SCENARIO_COMEDIC_MOMENT,
    SCENARIO_CONFRONTATION,
    SCENARIO_POLICE_ENCOUNTER,
    SCENARIO_VEHICLE_PURSUIT,
    CONCORDANCE_CONCORDANT,
    CONCORDANCE_TRIPLE_CONCORDANT,
    CONCORDANCE_VISUAL_ONLY,
    CONCORDANCE_AUDIO_ONLY,
)
from scripts.intelligence.candidate_scorer import CandidateScorer
from scripts.intelligence.timeline_integrator import TimelineIntegrator
from scripts.intelligence.window_clusterer import WindowClusterer


class TestCandidateScorer:

    def setup_method(self):
        self.integrator = TimelineIntegrator()
        self.clusterer = WindowClusterer(min_duration_s=30.0, max_duration_s=90.0)
        self.scorer = CandidateScorer()

    # 1. Continuous engine noise without an interesting event
    def test_continuous_engine_noise_without_event_penalized(self):
        duration = 120.0
        # High motion throughout but zero speech and zero high-impact acoustics
        triage = {
            "vod_id": "vod_highway",
            "triage_intervals": [
                {"start_sec": i * 10.0, "end_sec": (i + 1) * 10.0, "peak_motion": 50.0, "mean_motion": 35.0}
                for i in range(12)
            ]
        }
        timeline = self.integrator.integrate(duration, triage_ledger=triage, expected_vod_id="vod_highway")
        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)

        assert len(ledger.candidates) > 0
        cand = ledger.candidates[0]
        # Should be penalized for continuous highway driving without RP event
        assert "continuous_highway_motion" in cand.score_breakdown.penalties
        assert cand.ranking_score < 0.45

    # 2. Vehicle pursuit with low dialogue
    def test_vehicle_pursuit_with_low_dialogue(self):
        duration = 100.0
        detailed = {
            "vod_id": "vod_pursuit",
            "intervals": [
                {
                    "start_sec": 30.0,
                    "end_sec": 50.0,
                    "speech_segments": [
                        {"start_sec": 35.0, "end_sec": 38.0, "text": "Suspect is fleeing north!"}
                    ],
                    "acoustic_events": [
                        {"display_name": "Siren", "category": "emergency", "confidence": 0.92, "start_sec": 32.0, "end_sec": 48.0},
                        {"display_name": "Tire screech", "category": "vehicle", "confidence": 0.85, "start_sec": 40.0, "end_sec": 43.0},
                    ]
                }
            ]
        }
        triage = {
            "vod_id": "vod_pursuit",
            "triage_intervals": [
                {"start_sec": 30.0, "end_sec": 40.0, "peak_motion": 65.0, "mean_motion": 40.0},
                {"start_sec": 40.0, "end_sec": 50.0, "peak_motion": 70.0, "mean_motion": 45.0},
            ]
        }
        timeline = self.integrator.integrate(duration, triage_ledger=triage, detailed_evidence=detailed)
        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)

        assert len(ledger.candidates) >= 1
        pursuit = ledger.candidates[0]
        assert pursuit.scenario == SCENARIO_VEHICLE_PURSUIT
        assert pursuit.confidence >= 0.80
        assert pursuit.ranking_score >= 0.65
        assert pursuit.suggested_crop_offset_x == 0.60  # pursuit framing bias

    # 3. Comedic dialogue with minimal visual movement
    def test_comedic_dialogue_with_minimal_movement(self):
        duration = 80.0
        detailed = {
            "vod_id": "vod_comedy",
            "intervals": [
                {
                    "start_sec": 20.0,
                    "end_sec": 40.0,
                    "speech_segments": [
                        {"start_sec": 22.0, "end_sec": 26.0, "text": "Lu kenapa pakai baju badut wkwk"},
                        {"start_sec": 28.0, "end_sec": 32.0, "text": "Biar disangka bos mafia bro"}
                    ],
                    "acoustic_events": [
                        {"display_name": "Laughter", "category": "reaction", "confidence": 0.90, "start_sec": 32.5, "end_sec": 36.0}
                    ]
                }
            ]
        }
        timeline = self.integrator.integrate(duration, detailed_evidence=detailed)
        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)

        assert len(ledger.candidates) >= 1
        comedy = ledger.candidates[0]
        assert comedy.scenario == SCENARIO_COMEDIC_MOMENT
        assert comedy.confidence >= 0.75
        assert "Laughter" in [a.get("display_name") for a in comedy.acoustic_events]

    # 4. Gunfire with supporting visual evidence
    def test_gunfire_combat_action(self):
        duration = 100.0
        detailed = {
            "vod_id": "vod_combat",
            "intervals": [
                {
                    "start_sec": 40.0,
                    "end_sec": 55.0,
                    "acoustic_events": [
                        {"display_name": "Gunshot, gunfire", "category": "combat", "confidence": 0.95, "start_sec": 42.0, "end_sec": 48.0}
                    ]
                }
            ]
        }
        triage = {
            "vod_id": "vod_combat",
            "triage_intervals": [
                {"start_sec": 40.0, "end_sec": 50.0, "peak_motion": 75.0, "mean_motion": 50.0}
            ]
        }
        timeline = self.integrator.integrate(duration, triage_ledger=triage, detailed_evidence=detailed)
        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)

        assert len(ledger.candidates) >= 1
        combat = ledger.candidates[0]
        assert combat.scenario == SCENARIO_COMBAT_ACTION
        assert combat.confidence >= 0.85

    # 5. Dense but uninteresting conversation
    def test_dense_uninteresting_conversation(self):
        duration = 90.0
        # Monotone conversation without acoustic triggers or motion
        detailed = {
            "vod_id": "vod_chitchat",
            "intervals": [
                {
                    "start_sec": 10.0,
                    "end_sec": 30.0,
                    "speech_segments": [
                        {"start_sec": 12.0, "end_sec": 18.0, "text": "Iya kemarin saya cuma jalan-jalan keliling kota"},
                        {"start_sec": 20.0, "end_sec": 28.0, "text": "Nggak ada kerjaan lain jadi santai aja dulu"}
                    ]
                }
            ]
        }
        timeline = self.integrator.integrate(duration, detailed_evidence=detailed)
        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)

        assert len(ledger.candidates) >= 1
        cand = ledger.candidates[0]
        # Should not be classified as high-intensity combat or pursuit
        assert cand.scenario in ("CHARACTER_INTERACTION", "OTHER", "UNKNOWN")
        assert cand.ranking_score < 0.55

    # 6. Missing audio modality
    def test_missing_audio_modality_graceful_handling(self):
        duration = 60.0
        triage = {
            "vod_id": "vod_silent",
            "triage_intervals": [
                {"start_sec": 10.0, "end_sec": 20.0, "peak_motion": 60.0, "mean_motion": 35.0}
            ]
        }
        timeline = self.integrator.integrate(duration, triage_ledger=triage, detailed_evidence=None)
        assert "DETAILED_SPEECH" in timeline.missing_modalities
        assert "ACOUSTIC_EVENTS" in timeline.missing_modalities

        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)
        assert len(ledger.candidates) >= 1
        cand = ledger.candidates[0]
        assert cand.concordance == CONCORDANCE_VISUAL_ONLY

    # 7. Missing visual modality
    def test_missing_visual_modality_graceful_handling(self):
        duration = 60.0
        detailed = {
            "vod_id": "vod_radio",
            "intervals": [
                {
                    "start_sec": 15.0,
                    "end_sec": 35.0,
                    "speech_segments": [{"start_sec": 16.0, "end_sec": 22.0, "text": "Dispatch standby for backup"}]
                }
            ]
        }
        timeline = self.integrator.integrate(duration, detailed_evidence=detailed, visual_evidence=None, triage_ledger=None)
        assert "VISUAL_SCENES" in timeline.missing_modalities
        assert "COARSE_TRIAGE" in timeline.missing_modalities

        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)
        assert len(ledger.candidates) >= 1
        cand = ledger.candidates[0]
        assert cand.concordance == CONCORDANCE_AUDIO_ONLY

    # 8. Conflicting modality evidence
    def test_conflicting_modality_evidence(self):
        duration = 60.0
        # High visual motion burst but audio indicates ambient calm
        triage = {
            "vod_id": "vod_conflict",
            "triage_intervals": [
                {"start_sec": 10.0, "end_sec": 20.0, "peak_motion": 70.0, "mean_motion": 40.0}
            ]
        }
        timeline = self.integrator.integrate(duration, triage_ledger=triage)
        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)

        assert len(ledger.candidates) >= 1
        cand = ledger.candidates[0]
        assert cand.concordance == CONCORDANCE_VISUAL_ONLY

    # 9. Speech segments crossing 10-second boundaries
    def test_speech_crossing_10s_boundary(self):
        duration = 50.0
        # Segment 1 starts in interval 0, ends at 10.5; interval 1 repeats continuation
        detailed = {
            "vod_id": "vod_crossing",
            "intervals": [
                {
                    "start_sec": 0.0,
                    "end_sec": 10.0,
                    "speech_segments": [
                        {"start_sec": 7.0, "end_sec": 10.5, "text": "Semua unit segera merapat ke lokasi"}
                    ]
                },
                {
                    "start_sec": 10.0,
                    "end_sec": 20.0,
                    "speech_segments": [
                        {"start_sec": 7.0, "end_sec": 11.2, "text": "Semua unit segera merapat ke lokasi sekarang"}
                    ]
                }
            ]
        }
        timeline = self.integrator.integrate(duration, detailed_evidence=detailed)
        # Should be deduplicated into a single continuous segment
        assert len(timeline.speech_segments) == 1
        merged_seg = timeline.speech_segments[0]
        assert merged_seg["start_sec"] == 7.0
        assert merged_seg["end_sec"] >= 10.5

    # 10. Acoustic events crossing 10-second boundaries
    def test_acoustic_events_crossing_10s_boundary(self):
        duration = 60.0
        detailed = {
            "vod_id": "vod_siren_cross",
            "intervals": [
                {
                    "start_sec": 0.0,
                    "end_sec": 10.0,
                    "acoustic_events": [
                        {"display_name": "Siren", "category": "emergency", "confidence": 0.90, "start_sec": 5.0, "end_sec": 10.0}
                    ]
                },
                {
                    "start_sec": 10.0,
                    "end_sec": 20.0,
                    "acoustic_events": [
                        {"display_name": "Siren", "category": "emergency", "confidence": 0.92, "start_sec": 10.0, "end_sec": 16.0}
                    ]
                }
            ]
        }
        timeline = self.integrator.integrate(duration, detailed_evidence=detailed)
        # Contiguous sirens should merge into one continuous siren event
        assert len(timeline.acoustic_events) == 1
        siren = timeline.acoustic_events[0]
        assert siren["start_sec"] == 5.0
        assert siren["end_sec"] == 16.0

    # 11. Events near VOD boundaries (clamping and limitation flags)
    def test_events_near_vod_boundaries(self):
        duration = 45.0
        detailed = {
            "vod_id": "vod_bounds",
            "intervals": [
                {
                    "start_sec": 0.0,
                    "end_sec": 10.0,
                    "acoustic_events": [
                        {"display_name": "Gunshot, gunfire", "category": "combat", "confidence": 0.95, "start_sec": 0.5, "end_sec": 2.0}
                    ]
                }
            ]
        }
        timeline = self.integrator.integrate(duration, detailed_evidence=detailed)
        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)

        assert len(ledger.candidates) >= 1
        cand = ledger.candidates[0]
        # Window start cannot be negative
        assert cand.window_start_sec == 0.0
        assert "INCOMPLETE_PRE_CONTEXT_VOD_START" in cand.limitations

    # 12. Candidate duration and context handling (30-90s bracket)
    def test_candidate_duration_and_context_handling(self):
        duration = 200.0
        # Core event is 10 seconds long at t=50..60s
        detailed = {
            "vod_id": "vod_bracket",
            "intervals": [
                {
                    "start_sec": 50.0,
                    "end_sec": 60.0,
                    "speech_segments": [{"start_sec": 50.0, "end_sec": 60.0, "text": "Target terlihat jelas"}]
                }
            ]
        }
        timeline = self.integrator.integrate(duration, detailed_evidence=detailed)
        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)

        assert len(ledger.candidates) >= 1
        cand = ledger.candidates[0]
        # Must be expanded to at least 30.0s
        assert cand.window_duration_sec >= 30.0
        assert cand.window_duration_sec <= 90.0
        assert cand.core_start_sec == 50.0
        assert cand.core_end_sec == 60.0
        assert cand.pre_context_sec >= 4.0
        assert cand.post_context_sec >= 3.0

    # 13. Duplicate event suppression
    def test_duplicate_event_suppression(self):
        duration = 60.0
        detailed = {
            "vod_id": "vod_dup",
            "intervals": [
                {
                    "start_sec": 10.0,
                    "end_sec": 20.0,
                    "speech_segments": [
                        {"start_sec": 12.0, "end_sec": 15.0, "text": "Lari sekarang!"},
                        {"start_sec": 12.0, "end_sec": 15.0, "text": "Lari sekarang!"}
                    ]
                }
            ]
        }
        timeline = self.integrator.integrate(duration, detailed_evidence=detailed)
        assert len(timeline.speech_segments) == 1

    # 14. Overlapping candidate resolution
    def test_overlapping_candidate_resolution(self):
        duration = 100.0
        detailed = {
            "vod_id": "vod_overlap",
            "intervals": [
                {
                    "start_sec": 20.0,
                    "end_sec": 30.0,
                    "speech_segments": [{"start_sec": 22.0, "end_sec": 28.0, "text": "Event satu"}]
                },
                {
                    "start_sec": 24.0,
                    "end_sec": 34.0,
                    "speech_segments": [{"start_sec": 25.0, "end_sec": 31.0, "text": "Event dua overlap"}]
                }
            ]
        }
        timeline = self.integrator.integrate(duration, detailed_evidence=detailed)
        windows = self.clusterer.cluster_and_window(timeline)
        # Should be clustered together, not fragmented into separate overlapping candidates
        assert len(windows) == 1

    # 15. Stable candidate identity
    def test_stable_candidate_identity(self):
        duration = 100.0
        detailed = {
            "vod_id": "vod_id_test",
            "intervals": [
                {
                    "start_sec": 30.0,
                    "end_sec": 50.0,
                    "acoustic_events": [
                        {"display_name": "Siren", "category": "emergency", "confidence": 0.90, "start_sec": 32.0, "end_sec": 45.0}
                    ]
                }
            ]
        }
        timeline = self.integrator.integrate(duration, detailed_evidence=detailed)
        windows = self.clusterer.cluster_and_window(timeline)
        ledger = self.scorer.score_and_rank(windows, timeline)

        assert len(ledger.candidates) >= 1
        cand = ledger.candidates[0]
        assert cand.candidate_id.startswith("cand_")
        assert cand.id == cand.candidate_id

    # 16. Source identity and timestamp validation
    def test_source_identity_and_timestamp_validation(self):
        duration = 50.0
        triage = {
            "vod_id": "vod_alpha",
            "triage_intervals": [{"start_sec": 0.0, "end_sec": 10.0}]
        }
        detailed = {
            "vod_id": "vod_beta",  # Mismatch!
            "intervals": [{"start_sec": 0.0, "end_sec": 10.0}]
        }
        timeline = self.integrator.integrate(duration, triage_ledger=triage, detailed_evidence=detailed, expected_vod_id="vod_alpha")
        assert any("VOD ID mismatch" in w for w in timeline.validation_warnings)

    # 17. Schema compatibility with review workspace
    def test_schema_compatibility_with_workspace(self):
        cand = CandidateHighlight(
            candidate_id="cand_test_01",
            scenario="CONFRONTATION",
            ranking_score=0.88,
            confidence=0.85,
            concordance="CONCORDANT",
            core_start_sec=10.0,
            core_end_sec=25.0,
            pre_context_sec=4.0,
            post_context_sec=3.0,
            window_start_sec=6.0,
            window_end_sec=36.0,
            window_duration_sec=30.0,
            suggested_trim_in_sec=10.0,
            suggested_trim_out_sec=25.0,
            suggested_crop_offset_x=0.50,
            trigger_reason="Heated confrontation",
            reasoning_tags=["rich_dialogue", "turn_taking"],
            speech_summary="Turun dari mobil!",
            speech_segments=[{"start_sec": 10.0, "end_sec": 12.0, "text": "Turun dari mobil!"}],
            acoustic_events=[],
        )
        d = cand.to_dict()
        # Verify both primary and workspace alias keys exist
        assert d["id"] == "cand_test_01"
        assert d["candidate_id"] == "cand_test_01"
        assert d["scenario"] == "CONFRONTATION"
        assert d["scenario_type"] == "CONFRONTATION"
        assert d["confidence"] == 0.85
        assert d["overall_confidence"] == 0.85
        assert d["ranking_score"] == 0.88
        assert d["original_start_sec"] == 6.0
        assert d["original_end_sec"] == 36.0
        assert d["trim_start_sec"] == 10.0
        assert d["trim_end_sec"] == 25.0
        assert d["crop_offset_x"] == 0.50

    # 18. Serialization and deserialization roundtrip
    def test_serialization_and_deserialization_roundtrip(self):
        cand = CandidateHighlight(
            candidate_id="cand_roundtrip_01",
            scenario="VEHICLE_PURSUIT",
            ranking_score=0.91,
            confidence=0.89,
            concordance="TRIPLE_CONCORDANT",
            core_start_sec=20.0,
            core_end_sec=50.0,
            pre_context_sec=4.0,
            post_context_sec=3.0,
            window_start_sec=16.0,
            window_end_sec=53.0,
            window_duration_sec=37.0,
            suggested_trim_in_sec=18.0,
            suggested_trim_out_sec=52.0,
            suggested_crop_offset_x=0.60,
            trigger_reason="High speed police chase",
            reasoning_tags=["siren_detected", "high_motion"],
        )
        ledger = HighlightProposalLedger(
            vod_id="vod_roundtrip",
            job_id="job_roundtrip_01",
            total_duration_sec=120.0,
            candidates=[cand],
            summary={"count": 1},
        )

        with tempfile.NamedTemporaryFile(suffix=".json", delete=False) as tf:
            tf_path = tf.name

        try:
            ledger.save(tf_path)
            loaded = HighlightProposalLedger.load(tf_path)
            assert loaded.vod_id == "vod_roundtrip"
            assert len(loaded.candidates) == 1
            lc = loaded.candidates[0]
            assert lc.candidate_id == "cand_roundtrip_01"
            assert lc.scenario == "VEHICLE_PURSUIT"
            assert lc.ranking_score == 0.91
            assert lc.window_duration_sec == 37.0
        finally:
            if os.path.exists(tf_path):
                os.unlink(tf_path)

    # 19. Task A: Window boundary metadata and actual pre/post margins
    def test_actual_pre_and_post_margin_calculations(self):
        duration = 300.0

        # Case 1: Normal window without expansion (core event is 40s long)
        detailed_normal = {
            "vod_id": "vod_margin_normal",
            "intervals": [
                {
                    "start_sec": 50.0,
                    "end_sec": 90.0,
                    "speech_segments": [{"start_sec": 50.0, "end_sec": 90.0, "text": "Continuous conversation"}]
                }
            ]
        }
        timeline_normal = self.integrator.integrate(duration, detailed_evidence=detailed_normal)
        windows_normal = self.clusterer.cluster_and_window(timeline_normal)
        assert len(windows_normal) == 1
        w_norm = windows_normal[0]
        # Core: 50.0 to 90.0. Pre requested: 4.0, Post requested: 3.0.
        # Window: 46.0 to 93.0 (47.0s duration >= 30.0s). No expansion needed.
        assert w_norm.core_start_sec == 50.0
        assert w_norm.core_end_sec == 90.0
        assert w_norm.pre_context_sec == 4.0
        assert w_norm.post_context_sec == 3.0
        assert w_norm.actual_pre_margin_sec == 4.0
        assert w_norm.actual_post_margin_sec == 3.0
        assert w_norm.window_start_sec == 46.0
        assert w_norm.window_end_sec == 93.0

        # Case 2: Minimum 30-second expansion (core event is 10s long)
        detailed_min = {
            "vod_id": "vod_margin_min",
            "intervals": [
                {
                    "start_sec": 50.0,
                    "end_sec": 60.0,
                    "speech_segments": [{"start_sec": 50.0, "end_sec": 60.0, "text": "Short trigger"}]
                }
            ]
        }
        timeline_min = self.integrator.integrate(duration, detailed_evidence=detailed_min)
        windows_min = self.clusterer.cluster_and_window(timeline_min)
        assert len(windows_min) == 1
        w_min = windows_min[0]
        # Core: 50.0 to 60.0 (10s). Initial padding: 46.0 to 63.0 (17s).
        # Expansion needed: 13.0s -> 6.5s pre, 6.5s post -> window: 39.5 to 69.5 (30.0s).
        assert w_min.window_duration_sec == 30.0
        assert w_min.pre_context_sec == 4.0
        assert w_min.post_context_sec == 3.0
        assert w_min.actual_pre_margin_sec == 10.5
        assert w_min.actual_post_margin_sec == 9.5
        assert w_min.actual_pre_margin_sec == round(w_min.core_start_sec - w_min.window_start_sec, 3)
        assert w_min.actual_post_margin_sec == round(w_min.window_end_sec - w_min.core_end_sec, 3)

        # Case 3: VOD boundary clamping at start
        detailed_clamp = {
            "vod_id": "vod_margin_clamp",
            "intervals": [
                {
                    "start_sec": 2.0,
                    "end_sec": 8.0,
                    "speech_segments": [{"start_sec": 2.0, "end_sec": 8.0, "text": "Early trigger"}]
                }
            ]
        }
        timeline_clamp = self.integrator.integrate(duration, detailed_evidence=detailed_clamp)
        windows_clamp = self.clusterer.cluster_and_window(timeline_clamp)
        assert len(windows_clamp) == 1
        w_clamp = windows_clamp[0]
        # Window start clamped to 0.0
        assert w_clamp.window_start_sec == 0.0
        assert w_clamp.actual_pre_margin_sec == 2.0
        assert w_clamp.pre_context_sec == 2.0
        assert "INCOMPLETE_PRE_CONTEXT_VOD_START" in w_clamp.limitations

        # Case 4: Maximum 90-second partitioning
        detailed_long = {
            "vod_id": "vod_margin_long",
            "intervals": [
                {
                    "start_sec": 20.0,
                    "end_sec": 140.0,  # 120s long cluster
                    "speech_segments": [
                        {"start_sec": 25.0, "end_sec": 45.0, "text": "Part one"},
                        {"start_sec": 85.0, "end_sec": 135.0, "text": "Part two"}
                    ]
                }
            ]
        }
        timeline_long = self.integrator.integrate(duration, detailed_evidence=detailed_long)
        windows_long = self.clusterer.cluster_and_window(timeline_long)
        assert len(windows_long) >= 2
        for w in windows_long:
            assert w.window_duration_sec <= 90.0
            assert w.actual_pre_margin_sec == round(w.core_start_sec - w.window_start_sec, 3)
            assert w.actual_post_margin_sec == round(w.window_end_sec - w.core_end_sec, 3)

    # 20. Task B: Temporal visual coverage vs motion intensity
    def test_temporal_visual_coverage_calculations(self):
        duration = 100.0

        # Sub-test 1: Full temporal coverage (observed scene covers window completely)
        visual_full = {
            "vod_id": "vod_cov_full",
            "scene_intervals": [
                {"start_sec": 0.0, "end_sec": 100.0, "scene_type": "EXPLORATION", "confidence": 0.75}
            ]
        }
        detailed_full = {
            "vod_id": "vod_cov_full",
            "intervals": [
                {"start_sec": 30.0, "end_sec": 60.0, "speech_segments": [{"start_sec": 30.0, "end_sec": 60.0, "text": "Shootout"}]}
            ]
        }
        timeline_full = self.integrator.integrate(duration, detailed_evidence=detailed_full, visual_evidence=visual_full)
        windows_full = self.clusterer.cluster_and_window(timeline_full)
        ledger_full = self.scorer.score_and_rank(windows_full, timeline_full)
        assert len(ledger_full.candidates) >= 1
        cand_full = ledger_full.candidates[0]
        assert cand_full.evidence_quality.visual_coverage_pct == 1.0

        # Sub-test 2: Partial temporal coverage (15s scene inside 30s window -> 50% coverage)
        visual_part = {
            "vod_id": "vod_cov_part",
            "scene_intervals": [
                {"start_sec": 35.0, "end_sec": 50.0, "scene_type": "VEHICLE_PURSUIT", "confidence": 0.80}
            ]
        }
        detailed_part = {
            "vod_id": "vod_cov_part",
            "intervals": [
                {"start_sec": 35.0, "end_sec": 45.0, "speech_segments": [{"start_sec": 35.0, "end_sec": 45.0, "text": "Chase"}]}
            ]
        }
        timeline_part = self.integrator.integrate(duration, detailed_evidence=detailed_part, visual_evidence=visual_part)
        windows_part = self.clusterer.cluster_and_window(timeline_part)
        ledger_part = self.scorer.score_and_rank(windows_part, timeline_part)
        assert len(ledger_part.candidates) >= 1
        cand_part = ledger_part.candidates[0]
        # Window is 30s long; scene is 15s long -> 15 / 30 = 0.50
        assert cand_part.evidence_quality.visual_coverage_pct == 0.50

        # Sub-test 3: Overlapping scene intervals without double counting
        visual_overlap = {
            "vod_id": "vod_cov_overlap",
            "scene_intervals": [
                {"start_sec": 30.0, "end_sec": 45.0, "scene_type": "COMBAT", "confidence": 0.80},
                {"start_sec": 40.0, "end_sec": 55.0, "scene_type": "COMBAT", "confidence": 0.80}
            ]
        }
        detailed_overlap = {
            "vod_id": "vod_cov_overlap",
            "intervals": [
                {"start_sec": 32.0, "end_sec": 42.0, "speech_segments": [{"start_sec": 32.0, "end_sec": 42.0, "text": "Action"}]}
            ]
        }
        timeline_overlap = self.integrator.integrate(duration, detailed_evidence=detailed_overlap, visual_evidence=visual_overlap)
        windows_overlap = self.clusterer.cluster_and_window(timeline_overlap)
        ledger_overlap = self.scorer.score_and_rank(windows_overlap, timeline_overlap)
        cand_overlap = ledger_overlap.candidates[0]
        # Merged range is [30.0, 55.0] = 25s covered. Window is ~30s. Coverage = 25 / 30 = 0.833
        assert cand_overlap.evidence_quality.visual_coverage_pct == round(25.0 / cand_overlap.window_duration_sec, 3)

        # Sub-test 4: Short isolated motion burst (high motion intensity, but empty scene observations)
        triage_burst = {
            "vod_id": "vod_burst",
            "triage_intervals": [
                {"start_sec": 20.0, "end_sec": 30.0, "peak_motion": 70.0, "mean_motion": 40.0}
            ]
        }
        timeline_burst = self.integrator.integrate(duration, triage_ledger=triage_burst, visual_evidence=None)
        windows_burst = self.clusterer.cluster_and_window(timeline_burst)
        ledger_burst = self.scorer.score_and_rank(windows_burst, timeline_burst)
        cand_burst = ledger_burst.candidates[0]
        # Temporal visual coverage is 0.0 because no visual scene intervals exist
        assert cand_burst.evidence_quality.visual_coverage_pct == 0.0
        # Peak motion intensity reflects motion intensity separately
        assert cand_burst.evidence_quality.peak_motion_intensity > 0.50

        # Sub-test 5: Out of window visual interval (scene is at t=80..90s, window is at t=20..50s)
        visual_out = {
            "vod_id": "vod_cov_out",
            "scene_intervals": [
                {"start_sec": 80.0, "end_sec": 90.0, "scene_type": "COMBAT", "confidence": 0.80}
            ]
        }
        detailed_out = {
            "vod_id": "vod_cov_out",
            "intervals": [
                {"start_sec": 20.0, "end_sec": 30.0, "speech_segments": [{"start_sec": 20.0, "end_sec": 30.0, "text": "Out"}]}
            ]
        }
        timeline_out = self.integrator.integrate(duration, detailed_evidence=detailed_out, visual_evidence=visual_out)
        windows_out = self.clusterer.cluster_and_window(timeline_out)
        ledger_out = self.scorer.score_and_rank(windows_out, timeline_out)
        cand_out = ledger_out.candidates[0]
        assert cand_out.evidence_quality.visual_coverage_pct == 0.0

