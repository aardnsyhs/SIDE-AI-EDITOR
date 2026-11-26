"""
Regression tests for Block 1: GTA V RP HUD OCR (PRD Section 3.2).

Covers:
  - Configurable ROI loading and pixel coordinate clamping
  - Selective sparse timestamp sampling (not every 60fps frame)
  - Event categorization (kill feed, money transfer, police dispatch, chat log)
  - Confidence filtering and fail-closed provenance
  - Temporal deduplication across consecutive sampled frames
  - CandidateScorer integration (supporting evidence only; no score distortion when absent/unreliable/chat-only)
  - VisualSceneEvidence serialization backward compatibility
"""

import json
import os
import sys
from pathlib import Path

import cv2
import numpy as np
import pytest

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from scripts.intelligence.candidate_scorer import CandidateScorer
from scripts.intelligence.hud_ocr import (
    HudOcrAnalyzer,
    HudRoi,
    classify_hud_line,
    deduplicate_hud_events,
    load_hud_ocr_config,
    validate_hud_ocr_config,
)
from scripts.intelligence.timeline_integrator import TimelineIntegrator
from scripts.intelligence.visual_models import (
    HUD_EVENT_CHAT_LOG,
    HUD_EVENT_KILL_FEED,
    HUD_EVENT_MONEY_TRANSFER,
    HUD_EVENT_POLICE_DISPATCH,
    HudOcrEvent,
    PROVENANCE_OCR_OBSERVED,
    PROVENANCE_UNCERTAIN,
    VisualSceneEvidence,
)
from scripts.intelligence.window_clusterer import CandidateWindow, WindowClusterer


def test_load_default_hud_ocr_config_rois():
    cfg = load_hud_ocr_config()
    categories = {r.category for r in cfg["rois"]}
    assert HUD_EVENT_KILL_FEED in categories
    assert HUD_EVENT_MONEY_TRANSFER in categories
    assert HUD_EVENT_POLICE_DISPATCH in categories
    assert HUD_EVENT_CHAT_LOG in categories

    bounds = cfg["rois"][0].to_pixel_bounds(1920, 1080)
    assert 0 <= bounds[0] < bounds[2] <= 1920
    assert 0 <= bounds[1] < bounds[3] <= 1080


def test_validate_hud_ocr_config_rejects_invalid_roi():
    with pytest.raises(ValueError, match="Invalid normalized bounds"):
        validate_hud_ocr_config({
            "rois": [{"name": "bad", "category": HUD_EVENT_KILL_FEED, "x": 1.2, "y": 0.1, "width": 0.2, "height": 0.2}]
        })


def test_classify_hud_categories_and_confidence_filtering():
    cat_k, conf_k = classify_hud_line("Budi killed Ucok [AK-47]", HUD_EVENT_CHAT_LOG)
    assert cat_k == HUD_EVENT_KILL_FEED
    assert conf_k >= 0.70

    cat_m, conf_m = classify_hud_line("+$286.352 Bank Transfer", HUD_EVENT_CHAT_LOG)
    assert cat_m == HUD_EVENT_MONEY_TRANSFER
    assert conf_m >= 0.70

    cat_d, conf_d = classify_hud_line("911 DISPATCH: Bank Robbery in Paleto", HUD_EVENT_CHAT_LOG)
    assert cat_d == HUD_EVENT_POLICE_DISPATCH
    assert conf_d >= 0.70

    cat_c, conf_c = classify_hud_line("@ucokkkkkaj: RAWRRR", HUD_EVENT_CHAT_LOG)
    assert cat_c == HUD_EVENT_CHAT_LOG
    assert conf_c >= 0.65

    _, conf_noise = classify_hud_line("??!", HUD_EVENT_CHAT_LOG)
    assert conf_noise < 0.55


def test_selective_sampling_deduplication_and_scan_video(tmp_path):
    # Create synthetic 10s video @ 10fps (100 total frames)
    vod_path = str(tmp_path / "synthetic_rp.mp4")
    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(vod_path, fourcc, 10.0, (640, 360))
    for i in range(100):
        frame = np.zeros((360, 640, 3), dtype=np.uint8)
        # Put slight dynamic brightness change so ROI isn't static
        frame[:, :, :] = (i * 2) % 200
        writer.write(frame)
    writer.release()

    calls = 0

    def mock_backend(crop_rgb, roi):
        nonlocal calls
        calls += 1
        if roi.name == "police_dispatch":
            return [("911 DISPATCH: Store Robbery", 0.92), ("### noise", 0.20)]
        if roi.name == "money_transfer":
            return [("+$15000", 0.88)]
        return []

    cfg = {
        "sample_interval_sec": 2.0,
        "min_confidence": 0.55,
        "dedup_window_sec": 8.0,
        "dedup_similarity_threshold": 0.80,
        "rois": [
            {"name": "police_dispatch", "category": HUD_EVENT_POLICE_DISPATCH, "x": 0.05, "y": 0.05, "width": 0.90, "height": 0.25},
            {"name": "money_transfer", "category": HUD_EVENT_MONEY_TRANSFER, "x": 0.70, "y": 0.05, "width": 0.25, "height": 0.25},
        ],
    }
    analyzer = HudOcrAnalyzer(config=cfg, ocr_fn=mock_backend)
    ts_list = analyzer.select_sample_timestamps(10.0)
    # Sparse timestamps (~5 samples for 10s, nowhere near all 100 frames)
    assert len(ts_list) == 5

    events = analyzer.scan_video(vod_path, duration_sec=10.0)
    # 5 timestamps * 2 ROIs = 10 calls (vs 200 ROI calls if every frame processed)
    assert calls <= 10
    # Low-confidence noise item filtered out, duplicates merged into 2 distinct events
    assert len(events) == 2
    by_type = {e.event_type: e for e in events}
    assert HUD_EVENT_POLICE_DISPATCH in by_type
    assert HUD_EVENT_MONEY_TRANSFER in by_type
    assert by_type[HUD_EVENT_POLICE_DISPATCH].provenance == PROVENANCE_OCR_OBSERVED
    assert by_type[HUD_EVENT_POLICE_DISPATCH].end_sec > by_type[HUD_EVENT_POLICE_DISPATCH].timestamp_sec


def test_deduplicate_hud_events_merges_near_duplicates():
    ev1 = HudOcrEvent(HUD_EVENT_KILL_FEED, "PlayerA killed PlayerB", 10.0, 12.0, 0.80, "kill_feed")
    ev2 = HudOcrEvent(HUD_EVENT_KILL_FEED, "PlayerA killed PlayerB", 12.0, 14.0, 0.85, "kill_feed")
    ev3 = HudOcrEvent(HUD_EVENT_KILL_FEED, "PlayerA killed PlayerB", 30.0, 32.0, 0.78, "kill_feed")
    merged = deduplicate_hud_events([ev1, ev2, ev3], dedup_window_sec=8.0)
    assert len(merged) == 2
    assert merged[0].timestamp_sec == 10.0
    assert merged[0].end_sec == 14.0
    assert merged[0].confidence == 0.85
    assert merged[1].timestamp_sec == 30.0


def test_candidate_scorer_ocr_supporting_evidence_only():
    integrator = TimelineIntegrator()
    scorer = CandidateScorer()
    clusterer = WindowClusterer()

    detailed = {
        "vod_id": "vod_ocr",
        "intervals": [{
            "interval_index": 0,
            "start_sec": 0.0,
            "end_sec": 40.0,
            "speech_segments": [{
                "start_sec": 5.0,
                "end_sec": 18.0,
                "text": "cepat cabut polisi udah datang di depan bank sekarang",
                "avg_logprob": -0.30,
                "words": [{"word": w, "start_sec": 5.0 + i * 0.5, "end_sec": 5.4 + i * 0.5}
                          for i, w in enumerate(["cepat", "cabut", "polisi", "udah", "datang", "di", "depan", "bank", "sekarang"])],
            }],
            "acoustic_events": [],
        }],
    }

    # 1. Baseline without OCR
    tl_base = integrator.integrate(40.0, detailed_evidence=detailed, visual_evidence=None, expected_vod_id="vod_ocr")
    wins_base = clusterer.cluster_and_window(tl_base)
    res_base = scorer.score_and_rank(wins_base, tl_base)
    assert len(res_base.candidates) == 1
    base_score = res_base.candidates[0].ranking_score

    # 2. Chat-only OCR + unreliable/UNCERTAIN OCR -> score MUST remain identical to baseline
    vis_chat_only = {
        "vod_id": "vod_ocr",
        "scene_intervals": [],
        "hud_ocr_events": [
            HudOcrEvent(HUD_EVENT_CHAT_LOG, "@viewer: mantap bang", 6.0, 10.0, 0.85, "chat_logs_right").to_dict(),
            HudOcrEvent(HUD_EVENT_KILL_FEED, "bad text", 8.0, 10.0, 0.30, "kill_feed", provenance=PROVENANCE_UNCERTAIN).to_dict(),
        ],
    }
    tl_chat = integrator.integrate(40.0, detailed_evidence=detailed, visual_evidence=vis_chat_only, expected_vod_id="vod_ocr")
    res_chat = scorer.score_and_rank(clusterer.cluster_and_window(tl_chat), tl_chat)
    assert res_chat.candidates[0].ranking_score == pytest.approx(base_score, abs=1e-6)
    assert "hud_ocr:hud_chat_log" in res_chat.candidates[0].visual_cues

    # 3. High-signal dispatch OCR supporting active speech -> bounded small corroboration bonus <= 0.06
    vis_dispatch = {
        "vod_id": "vod_ocr",
        "scene_intervals": [],
        "hud_ocr_events": [
            HudOcrEvent(HUD_EVENT_POLICE_DISPATCH, "911 DISPATCH: Bank Robbery", 7.0, 11.0, 0.90, "police_dispatch").to_dict(),
        ],
    }
    tl_disp = integrator.integrate(40.0, detailed_evidence=detailed, visual_evidence=vis_dispatch, expected_vod_id="vod_ocr")
    res_disp = scorer.score_and_rank(clusterer.cluster_and_window(tl_disp), tl_disp)
    assert 0.0 < (res_disp.candidates[0].ranking_score - base_score) <= 0.0601
    assert "hud_ocr:hud_police_dispatch" in res_disp.candidates[0].visual_cues

    # 4. OCR alone with NO speech/acoustics/motion -> WindowClusterer produces 0 candidates
    tl_ocr_only = integrator.integrate(40.0, detailed_evidence=None, visual_evidence=vis_dispatch, expected_vod_id="vod_ocr")
    assert clusterer.cluster_and_window(tl_ocr_only) == []


def test_visual_scene_evidence_backward_compatible_roundtrip():
    legacy = {"vod_id": "v1", "job_id": "j1", "total_duration_sec": 30.0, "status": "COMPLETED"}
    loaded = VisualSceneEvidence.from_dict(legacy)
    assert loaded.hud_ocr_events == []

    ev = HudOcrEvent(HUD_EVENT_MONEY_TRANSFER, "+$5000", 4.0, 6.0, 0.88, "money_transfer")
    loaded.hud_ocr_events.append(ev)
    d = loaded.to_dict()
    reloaded = VisualSceneEvidence.from_dict(d)
    assert len(reloaded.hud_ocr_events) == 1
    assert reloaded.hud_ocr_events[0].text == "+$5000"
