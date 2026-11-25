"""
Tests for SIDE AI Rendering Pipeline Orchestrator.
Verifies single-source-of-truth compliance, subtitle card generation,
hardware encoder probing, and end-to-end rendering on fixture clip.
"""

import os
import sys
import json
import pytest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from scripts.render_orchestrator import (
    probe_hardware_encoder,
    chunk_speech_to_subtitle_cards,
    resolve_subtitle_cards,
    get_layout_config,
    get_typography_config,
    get_audio_config,
    resolve_typography_settings,
    resolve_audio_settings,
    build_remotion_props,
    build_audio_master_command,
    create_ass_subtitle_file,
    render_candidate,
)
from scripts.qsv_pipeline import build_qsv_command

FIXTURE_CLIP = BASE_DIR / "tests/fixtures/test_clip.mp4"

def test_single_source_of_truth_configs():
    layout = get_layout_config()
    assert layout["canvas"]["width"] == 1080
    assert layout["canvas"]["height"] == 1920
    assert layout["canvas"]["fps"] == 60
    assert layout["bands"]["top_blur"]["height"] == 460
    assert layout["bands"]["center_sharp"]["height"] == 1000
    assert layout["bands"]["bottom_blur"]["height"] == 460

    typo = get_typography_config()
    assert typo["watermark"]["text"] == "[ SIDE ] • oX"
    assert typo["watermark"]["anchor_y"] == 428
    assert typo["watermark"]["font_size_px"] == 38
    assert typo["subtitles"]["font_family"] == "Bungee Regular"
    assert typo["subtitles"]["anchor_y"] == 1562
    assert typo["subtitles"]["font_size_px"] == 54
    assert typo["subtitles"]["stroke_width_px"] == 6.0

    audio = get_audio_config()
    assert audio["mastering"]["integrated_lufs"] == -16.0
    assert audio["mastering"]["lufs_tolerance"] == 1.0
    assert audio["mastering"]["true_peak_limit_dbfs"] == -2.5
    assert audio["mastering"]["sample_rate_hz"] == 48000
    assert audio["mastering"]["channels"] == 2
    assert audio["mastering"]["codec"] == "aac"
    assert audio["mastering"]["bitrate"] == "192k"

def test_probe_hardware_encoder():
    encoder = probe_hardware_encoder()
    assert encoder in ["h264_qsv", "libx264"]

def test_chunk_speech_to_subtitle_cards():
    segments = [
        {
            "start_sec": 10.0,
            "end_sec": 14.0,
            "text": "Kita harus siap mengkudeta negara ini sekarang juga kawan",
        }
    ]
    cards = chunk_speech_to_subtitle_cards(segments, trim_start=10.0, trim_end=15.0, fps=60)
    assert len(cards) >= 2
    for card in cards:
        assert card["text"] == card["text"].upper()
        assert card["startFrame"] >= 0
        assert card["endFrame"] > card["startFrame"]
        # Words per card should not exceed 6 words
        words = card["text"].split()
        assert len(words) <= 6

def test_create_ass_subtitle_file(tmp_path):
    subtitles = [
        {"id": "sub-1", "startFrame": 30, "endFrame": 90, "text": "MENGKUDETA NEGARA INI"}
    ]
    ass_file = tmp_path / "test.ass"
    create_ass_subtitle_file(subtitles, "[ SIDE ] • oX", duration_sec=2.0, ass_path=str(ass_file))
    assert ass_file.exists()
    content = ass_file.read_text(encoding="utf-8")
    assert "PlayResX: 1080" in content
    assert "PlayResY: 1920" in content
    assert "Montserrat" in content
    assert "Bungee" in content
    assert "MENGKUDETA NEGARA INI" in content

@pytest.mark.skipif(not FIXTURE_CLIP.exists(), reason="Fixture test_clip.mp4 not found")
def test_render_candidate_fixture(tmp_path):
    cand = {
        "candidate_id": "test_fixture_cand",
        "scenario": "CONFRONTATION",
        "trim_start_sec": 0.2,
        "trim_end_sec": 1.5,
        "crop_9_16": {"x_offset_pct": 0.50},
        "watermark": {"text": "[ SIDE ] • oX"},
        "speech_segments": [
            {"start_sec": 0.3, "end_sec": 1.2, "text": "TESTING THE RENDER ENGINE"}
        ]
    }
    events = []
    def on_event(ev):
        events.append(ev)

    out_dir = tmp_path / "renders"
    result = render_candidate(
        candidate=cand,
        source_path=str(FIXTURE_CLIP),
        output_dir=out_dir,
        job_id="test_job_1",
        engine="ffmpeg",
        event_callback=on_event
    )

    assert result["status"] == "SUCCESS"
    assert Path(result["output_path"]).exists()
    assert result["duration_sec"] == pytest.approx(1.3, rel=1e-2)
    assert len(events) >= 5

@pytest.mark.skipif(not FIXTURE_CLIP.exists(), reason="Fixture test_clip.mp4 not found")
def test_render_software_fallback_explicit(tmp_path):
    cand = {
        "candidate_id": "test_cpu_fallback_cand",
        "scenario": "CONFRONTATION",
        "trim_start_sec": 0.2,
        "trim_end_sec": 1.2,
        "crop_9_16": {"x_offset_pct": 0.50},
        "watermark": {"text": "[ SIDE ] • oX"},
        "speech_segments": []
    }
    out_dir = tmp_path / "renders_cpu"
    result = render_candidate(
        candidate=cand,
        source_path=str(FIXTURE_CLIP),
        output_dir=out_dir,
        job_id="test_job_cpu",
        engine="ffmpeg",
        encoder_pref="cpu"
    )

    assert result["status"] == "SUCCESS"
    assert result["encoder"] == "libx264"
    assert Path(result["output_path"]).exists()
    assert result["duration_sec"] == pytest.approx(1.0, rel=1e-2)

def test_render_handoff_invalid_source_raises(tmp_path):
    handoff_data = {
        "job_id": "job_invalid_source",
        "source_path": str(tmp_path / "nonexistent.mp4"),
        "approved_candidates": [{"candidate_id": "c1", "trim_start_sec": 0, "trim_end_sec": 5}]
    }
    h_file = tmp_path / "invalid_handoff.json"
    h_file.write_text(json.dumps(handoff_data), encoding="utf-8")

    from scripts.render_orchestrator import render_handoff
    with pytest.raises(FileNotFoundError):
        render_handoff(str(h_file))

def test_render_handoff_empty_candidates_raises(tmp_path):
    handoff_data = {
        "job_id": "job_empty_candidates",
        "source_path": str(FIXTURE_CLIP),
        "approved_candidates": []
    }
    h_file = tmp_path / "empty_handoff.json"
    h_file.write_text(json.dumps(handoff_data), encoding="utf-8")

    from scripts.render_orchestrator import render_handoff
    with pytest.raises(ValueError, match="No matching approved candidates"):
        render_handoff(str(h_file))

@pytest.mark.skipif(not FIXTURE_CLIP.exists(), reason="Fixture test_clip.mp4 not found")
def test_render_handoff_multiple_candidates(tmp_path):
    handoff_data = {
        "job_id": "job_multi_cand",
        "source_path": str(FIXTURE_CLIP),
        "approved_candidates": [
            {
                "candidate_id": "multi_cand_01",
                "trim_start_sec": 0.2,
                "trim_end_sec": 1.0,
                "crop_9_16": {"x_offset_pct": 0.40},
                "watermark": {"text": "[ SIDE ] • oX"}
            },
            {
                "candidate_id": "multi_cand_02",
                "trim_start_sec": 0.5,
                "trim_end_sec": 1.6,
                "crop_9_16": {"x_offset_pct": 0.60},
                "watermark": {"text": "[ SIDE ] • oX"}
            }
        ]
    }
    h_file = tmp_path / "multi_handoff.json"
    h_file.write_text(json.dumps(handoff_data), encoding="utf-8")

    out_dir = tmp_path / "renders_multi"
    from scripts.render_orchestrator import render_handoff
    summary = render_handoff(str(h_file), output_dir=str(out_dir), engine="ffmpeg", encoder="cpu")

    assert summary["event"] == "completed"
    assert summary["total_rendered"] == 2
    assert len(summary["renders"]) == 2
    assert (out_dir / "multi_cand_01.mp4").exists()
    assert (out_dir / "multi_cand_02.mp4").exists()


def test_resolve_subtitle_cards_omitted_uses_legacy_chunking():
    cand = {
        "candidate_id": "legacy_cand",
        "speech_segments": [
            {"start_sec": 10.0, "end_sec": 14.0, "text": "satu dua tiga empat lima enam"}
        ],
    }
    cards = resolve_subtitle_cards(cand, trim_start=10.0, trim_end=15.0, fps=60)
    assert len(cards) == 2
    assert cards[0]["text"] == "SATU DUA TIGA EMPAT"
    assert cards[1]["text"] == "LIMA ENAM"


def test_resolve_subtitle_cards_populated_overrides_speech_segments():
    cand = {
        "candidate_id": "edited_cand",
        "speech_segments": [
            {"start_sec": 10.0, "end_sec": 14.0, "text": "raw ai text should be ignored"}
        ],
        "subtitle_cards": [
            {"id": "sub-custom-1", "startFrame": 30, "endFrame": 120, "text": "edited indo rp"},
            {"id": "sub-custom-2", "startFrame": 150, "endFrame": 240, "text": "gas terus"},
        ],
    }
    cards = resolve_subtitle_cards(cand, trim_start=10.0, trim_end=15.0, fps=60)
    assert len(cards) == 2
    assert cards[0] == {"id": "sub-custom-1", "startFrame": 30, "endFrame": 120, "text": "EDITED INDO RP"}
    assert cards[1] == {"id": "sub-custom-2", "startFrame": 150, "endFrame": 240, "text": "GAS TERUS"}


def test_resolve_subtitle_cards_explicit_empty_renders_none():
    cand = {
        "candidate_id": "cleared_cand",
        "speech_segments": [
            {"start_sec": 10.0, "end_sec": 14.0, "text": "raw ai text should not burn"}
        ],
        "subtitle_cards": [],
    }
    cards = resolve_subtitle_cards(cand, trim_start=10.0, trim_end=15.0, fps=60)
    assert cards == []


def test_resolve_subtitle_cards_vod_seconds_intersection():
    cand = {
        "candidate_id": "vod_sec_cand",
        "subtitle_cards": [
            {"id": "s1", "start_sec": 8.0, "end_sec": 12.0, "text": "partial left"},
            {"id": "s2", "start_sec": 19.0, "end_sec": 22.0, "text": "partial right"},
            {"id": "s3", "start_sec": 25.0, "end_sec": 27.0, "text": "outside"},
        ],
    }
    cards = resolve_subtitle_cards(cand, trim_start=10.0, trim_end=20.0, fps=60)
    assert len(cards) == 2
    assert cards[0]["startFrame"] == 0
    assert cards[0]["endFrame"] == 120
    assert cards[0]["text"] == "PARTIAL LEFT"
    assert cards[1]["startFrame"] == 540
    assert cards[1]["endFrame"] == 600
    assert cards[1]["text"] == "PARTIAL RIGHT"


def test_resolve_subtitle_cards_invalid_type_raises():
    with pytest.raises(ValueError, match="must be a list"):
        resolve_subtitle_cards({"subtitle_cards": None}, trim_start=0.0, trim_end=5.0)


@pytest.mark.skipif(not FIXTURE_CLIP.exists(), reason="Fixture test_clip.mp4 not found")
def test_render_candidate_explicit_empty_and_edited_subtitles(tmp_path):
    # Edited subtitle_cards overrides speech_segments
    cand_edited = {
        "candidate_id": "cand_edited_render",
        "trim_start_sec": 0.2,
        "trim_end_sec": 1.4,
        "crop_9_16": {"x_offset_pct": 0.50},
        "watermark": {"text": "[ SIDE ] • oX"},
        "speech_segments": [{"start_sec": 0.3, "end_sec": 1.2, "text": "IGNORED LEGACY TEXT"}],
        "subtitle_cards": [{"id": "sub-e1", "startFrame": 6, "endFrame": 60, "text": "CUSTOM EDITED LINE"}],
    }
    out_dir = tmp_path / "renders_p4c1"
    res_edited = render_candidate(
        candidate=cand_edited,
        source_path=str(FIXTURE_CLIP),
        output_dir=out_dir,
        job_id="test_p4c1_edited",
        engine="ffmpeg",
        encoder_pref="cpu",
    )
    assert res_edited["status"] == "SUCCESS"
    assert res_edited["subtitle_count"] == 1

    # Explicit empty subtitle_cards renders 0 subtitles even with speech_segments present
    cand_empty = {
        "candidate_id": "cand_empty_render",
        "trim_start_sec": 0.2,
        "trim_end_sec": 1.4,
        "crop_9_16": {"x_offset_pct": 0.50},
        "watermark": {"text": "[ SIDE ] • oX"},
        "speech_segments": [{"start_sec": 0.3, "end_sec": 1.2, "text": "SHOULD NOT APPEAR"}],
        "subtitle_cards": [],
    }
    res_empty = render_candidate(
        candidate=cand_empty,
        source_path=str(FIXTURE_CLIP),
        output_dir=out_dir,
        job_id="test_p4c1_empty",
        engine="ffmpeg",
        encoder_pref="cpu",
    )
    assert res_empty["status"] == "SUCCESS"
    assert res_empty["subtitle_count"] == 0


def test_remotion_props_use_typography_ssot():
    props = build_remotion_props(
        base_video_filename="base.mp4",
        duration_sec=5.0,
        subtitles=[{"id": "s1", "startFrame": 0, "endFrame": 60, "text": "TEST"}],
    )
    overrides = props["typographyOverrides"]
    assert props["watermarkText"] == "[ SIDE ] • oX"
    assert overrides["subtitleFontSize"] == 54.0
    assert overrides["subtitleStrokeWidth"] == 6.0
    assert overrides["subtitleShadow"] is True
    assert overrides["watermarkFontSize"] == 38.0
    assert overrides["watermarkOpacity"] == 0.90
    assert overrides["watermarkShadow"] is False


def test_remotion_props_follow_typography_config_changes(monkeypatch):
    import copy
    modified = copy.deepcopy(get_typography_config())
    modified["subtitles"]["stroke_width_px"] = 4.5
    modified["subtitles"]["shadow"]["enabled"] = False
    modified["watermark"]["opacity"] = 0.80
    monkeypatch.setattr("scripts.render_orchestrator.get_typography_config", lambda: modified)

    props = build_remotion_props("base.mp4", 4.0, [])
    overrides = props["typographyOverrides"]
    assert overrides["subtitleStrokeWidth"] == 4.5
    assert overrides["subtitleShadow"] is False
    assert overrides["watermarkOpacity"] == 0.80


def test_ass_generation_uses_typography_config_and_converts_alpha(tmp_path, monkeypatch):
    # Default config produces 6px stroke, 3px shadow, and 70% alpha -> &H4D000000
    ass_default = tmp_path / "default.ass"
    create_ass_subtitle_file(
        [{"id": "s1", "startFrame": 0, "endFrame": 60, "text": "HELLO"}],
        "[ SIDE ] • oX",
        duration_sec=2.0,
        ass_path=str(ass_default),
    )
    default_txt = ass_default.read_text(encoding="utf-8")
    assert "Style: Subtitle,Bungee Regular,54,&H00FFFFFF,&H00000000,&H00000000,&H4D000000,0,0,0,0,100,100,0,0,1,6,3,2,80,80,338,1" in default_txt
    assert "Style: Watermark,Montserrat,38,&H1AFFFFFF," in default_txt

    # Mutated config changes ASS style output without fixed constants
    import copy
    custom = copy.deepcopy(get_typography_config())
    custom["subtitles"]["stroke_width_px"] = 4.0
    custom["subtitles"]["font_size_px"] = 48
    custom["subtitles"]["shadow"] = {"enabled": False, "offset_x_px": 0, "offset_y_px": 0, "blur_px": 0, "color": "rgba(0, 0, 0, 0.70)"}
    monkeypatch.setattr("scripts.render_orchestrator.get_typography_config", lambda: custom)

    ass_custom = tmp_path / "custom.ass"
    create_ass_subtitle_file([], "[ SIDE ] • oX", duration_sec=2.0, ass_path=str(ass_custom))
    custom_txt = ass_custom.read_text(encoding="utf-8")
    assert "Style: Subtitle,Bungee Regular,48,&H00FFFFFF,&H00000000,&H00000000,&HFF000000,0,0,0,0,100,100,0,0,1,4,0,2,80,80," in custom_txt


def test_missing_or_malformed_typography_fails_clearly(tmp_path, monkeypatch):
    with pytest.raises(ValueError, match="typography.subtitles"):
        resolve_typography_settings({"watermark": {}})

    bad_shadow = {
        "subtitles": {
            "font_family": "Bungee Regular",
            "anchor_y": 1562,
            "font_size_px": 54,
            "text_color": "#FFFFFF",
            "stroke_color": "#000000",
            "stroke_width_px": 6.0,
            "safe_margin_x_px": 80,
            "shadow": {"enabled": True, "offset_x_px": "bad"},
        },
        "watermark": {
            "text": "[ SIDE ] • oX",
            "font_family": "Montserrat",
            "font_weight": 700,
            "anchor_y": 428,
            "font_size_px": 38,
            "opacity": 0.9,
            "text_color": "rgba(255, 255, 255, 0.90)",
            "shadow": {"enabled": False},
        },
    }
    with pytest.raises(ValueError, match="offset_x_px"):
        resolve_typography_settings(bad_shadow)

    monkeypatch.setattr("scripts.render_orchestrator.get_typography_config", lambda: {"subtitles": {}})
    with pytest.raises(ValueError):
        build_remotion_props("base.mp4", 2.0, [])
    with pytest.raises(ValueError):
        create_ass_subtitle_file([], "[ SIDE ] • oX", 2.0, str(tmp_path / "bad.ass"))


def test_audio_commands_consistent_48khz_across_orchestrator_and_qsv():
    settings = resolve_audio_settings()
    assert settings["sample_rate_hz"] == 48000
    assert settings["channels"] == 2
    assert settings["codec"] == "aac"
    assert settings["bitrate"] == "192k"
    assert settings["integrated_lufs"] == -16.0
    assert settings["lufs_tolerance"] == 1.0
    assert settings["true_peak_limit_dbfs"] == -2.5

    orch_cmd = build_audio_master_command("in.mp4", 1.0, 4.0, "out.aac")
    qsv_cmd = build_qsv_command("in.mp4", "out.mp4", start_time="1.0", duration="4.0")

    for cmd in (orch_cmd, qsv_cmd):
        assert "48000" in cmd
        assert "44100" not in cmd
        assert cmd[cmd.index("-ar") + 1] == "48000"
        assert cmd[cmd.index("-ac") + 1] == "2"
        assert cmd[cmd.index("-c:a") + 1] == "aac"
        assert cmd[cmd.index("-b:a") + 1] == "192k"
        af_val = cmd[cmd.index("-af") + 1]
        assert "loudnorm=I=-16.0:TP=-2.5:LRA=3.5" in af_val
        assert "highpass=f=80" in af_val
