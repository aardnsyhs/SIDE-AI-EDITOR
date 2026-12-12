"""
Tests for SIDE AI Rendering Pipeline Orchestrator.
Verifies single-source-of-truth compliance, subtitle card generation,
hardware encoder probing, and end-to-end rendering on fixture clip.
"""

import json
import os
import shutil
import sys
from pathlib import Path

import pytest

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from scripts.qsv_pipeline import build_qsv_command  # noqa: E402 - repo-root sys.path bootstrap above
from scripts.render_orchestrator import (  # noqa: E402 - repo-root sys.path bootstrap above
    build_audio_master_command,
    build_base_filter_graph,
    build_remotion_props,
    build_ttf_text_width_measurer,
    build_video_encode_args,
    chunk_speech_to_subtitle_cards,
    create_ass_subtitle_file,
    get_audio_config,
    get_layout_config,
    get_typography_config,
    probe_hardware_encoder,
    read_ttf_libass_scale_factor,
    render_candidate,
    render_fused_qsv_ass,
    render_typography_ffmpeg_ass,
    render_typography_ffmpeg_ass_ex,
    resolve_audio_settings,
    resolve_font_file_path,
    resolve_qa_subtitle_payload,
    resolve_subtitle_cards,
    resolve_typography_settings,
    run_qa_check,
    verify_post_encode_audio_ceiling,
    wrap_subtitle_lines,
    write_qa_metadata_file,
)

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
    assert typo["subtitles"]["stroke_width_px"] == 0  # no black outline (Mazino 2026-12-11)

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
    assert len(cards) == 1  # canonical grouping: 6 words, one card
    assert cards[0]["text"] == "SATU DUA TIGA EMPAT LIMA ENAM"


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
    assert overrides["subtitleStrokeWidth"] == 0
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
    # Derived TTF scale factors: Bungee 2574/1000 -> 54px CSS = 139.0 ASS; Montserrat 1219/1000 -> 38px CSS = 46.32 ASS
    bungee_scale = read_ttf_libass_scale_factor(resolve_font_file_path("Bungee Regular", "assets/fonts/Bungee-Regular.ttf"))
    mont_scale = read_ttf_libass_scale_factor(resolve_font_file_path("Montserrat", None, 700))
    assert bungee_scale == pytest.approx(2.574, abs=1e-4)
    assert mont_scale == pytest.approx(1.219, abs=1e-4)

    ass_default = tmp_path / "default.ass"
    create_ass_subtitle_file(
        [{"id": "s1", "startFrame": 0, "endFrame": 60, "text": "HELLO"}],
        "[ SIDE ] • oX",
        duration_sec=2.0,
        ass_path=str(ass_default),
    )
    default_txt = ass_default.read_text(encoding="utf-8")
    # No outline: OutlineColour transparent, Outline 0, soft shadow depth 2, BackColour alpha 0.60.
    assert "Style: Subtitle,Bungee Regular,139,&H00FFFFFF,&H00000000,&HFF000000,&H66000000,0,0,0,0,100,100,0,0,1,0,2,5,80,80,0,1" in default_txt
    assert "Style: Watermark,Montserrat,46.32,&H1AFFFFFF,&H00000000,&H00000000,&H00000000,-1,0,0,0,100,100,3.04,0,1,0,0,5,80,80,0,1" in default_txt
    assert "{\\pos(540,428)}[ SIDE ] • oX" in default_txt
    assert "{\\pos(540,1562)}HELLO" in default_txt

    # Mutated config scales subtitle and watermark ASS sizes independently without fixed constants
    import copy
    custom = copy.deepcopy(get_typography_config())
    custom["subtitles"]["stroke_width_px"] = 4.0
    custom["subtitles"]["font_size_px"] = 48
    custom["subtitles"]["anchor_y"] = 1600
    custom["subtitles"]["shadow"] = {"enabled": False, "offset_x_px": 0, "offset_y_px": 0, "blur_px": 0, "color": "rgba(0, 0, 0, 0.70)"}
    custom["watermark"]["font_size_px"] = 40
    monkeypatch.setattr("scripts.render_orchestrator.get_typography_config", lambda: custom)

    ass_custom = tmp_path / "custom.ass"
    create_ass_subtitle_file([{"id": "s2", "startFrame": 0, "endFrame": 30, "text": "TES"}], "[ SIDE ] • oX", duration_sec=2.0, ass_path=str(ass_custom))
    custom_txt = ass_custom.read_text(encoding="utf-8")
    expected_sub = f"{round(48 * bungee_scale, 2):g}"
    expected_wm = f"{round(40 * mont_scale, 2):g}"
    assert f"Style: Subtitle,Bungee Regular,{expected_sub},&H00FFFFFF,&H00000000,&H00000000,&HFF000000,0,0,0,0,100,100,0,0,1,2,0,5,80,80,0,1" in custom_txt
    assert f"Style: Watermark,Montserrat,{expected_wm}," in custom_txt
    assert "{\\pos(540,1600)}TES" in custom_txt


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

    bad_ttf = tmp_path / "not_a_font.ttf"
    bad_ttf.write_bytes(b"<!DOCTYPE html>not a font")
    with pytest.raises(ValueError, match="Invalid font file signature"):
        read_ttf_libass_scale_factor(bad_ttf)

    with pytest.raises(FileNotFoundError):
        resolve_font_file_path("Bungee Regular", "assets/fonts/nonexistent.ttf")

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
    assert settings["internal_true_peak_dbtp"] == -3.2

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
        assert "loudnorm=I=-16.0:TP=-3.2:LRA=3.5" in af_val
        assert "alimiter=limit=" in af_val
        assert "highpass=f=80" in af_val


def test_post_encode_true_peak_verification_catches_and_accepts(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "scripts.render_orchestrator.measure_decoded_audio_ebur128",
        lambda _p: {"integrated_lufs": -16.1, "lra_lu": 3.2, "true_peak_dbtp": -2.3},
    )
    over = verify_post_encode_audio_ceiling(str(tmp_path / "over.aac"), enforce_lufs_range=True)
    assert over["true_peak_passed"] is False
    assert over["passed"] is False

    monkeypatch.setattr(
        "scripts.render_orchestrator.measure_decoded_audio_ebur128",
        lambda _p: {"integrated_lufs": -16.1, "lra_lu": 3.2, "true_peak_dbtp": -2.5},
    )
    boundary = verify_post_encode_audio_ceiling(str(tmp_path / "ok.aac"), enforce_lufs_range=True)
    assert boundary["true_peak_passed"] is True
    assert boundary["lufs_passed"] is True
    assert boundary["passed"] is True


def test_master_candidate_audio_real_aac_stays_under_ceiling(tmp_path):
    if not FIXTURE_CLIP.exists():
        pytest.skip("Fixture test_clip.mp4 not found")
    from scripts.render_orchestrator import master_candidate_audio
    out_aac = tmp_path / "mastered.aac"
    assert master_candidate_audio(str(FIXTURE_CLIP), 0.0, 2.0, str(out_aac)) is True
    post = verify_post_encode_audio_ceiling(str(out_aac), max_true_peak_dbtp=-2.5)
    assert post["true_peak_passed"] is True
    assert post["true_peak_dbtp"] <= -2.5


def test_ass_multiline_natural_wrap_and_line_height(tmp_path, monkeypatch):
    sub_font = resolve_font_file_path("Bungee Regular", "assets/fonts/Bungee-Regular.ttf")
    measure_fn = build_ttf_text_width_measurer(sub_font, 54.0)

    # Greedy CSS-compatible wrap fits RINGGU AMA SUI DANZO LAGI (~855px <= 920px) then NGEJAR
    lines = wrap_subtitle_lines("RINGGU AMA SUI DANZO LAGI NGEJAR", measure_fn, 920.0)
    assert lines == ["RINGGU AMA SUI DANZO LAGI", "NGEJAR"]

    ass_file = tmp_path / "multiline_natural.ass"
    create_ass_subtitle_file(
        [{"id": "c2", "startFrame": 0, "endFrame": 120, "text": "RINGGU AMA SUI DANZO LAGI NGEJAR"}],
        "[ SIDE ] • oX",
        duration_sec=3.0,
        ass_path=str(ass_file),
    )
    txt = ass_file.read_text(encoding="utf-8")
    assert "WrapStyle: 1" in txt
    # 54px * 1.2 line_height = 64.8px pitch -> centered around Y=1562 (+/- 32.4px)
    assert "{\\pos(540,1529.6)}RINGGU AMA SUI DANZO LAGI" in txt
    assert "{\\pos(540,1594.4)}NGEJAR" in txt

    # Explicit line_height config change dynamically shifts vertical line pitch
    import copy
    custom = copy.deepcopy(get_typography_config())
    custom["subtitles"]["line_height"] = 1.5
    monkeypatch.setattr("scripts.render_orchestrator.get_typography_config", lambda: custom)

    ass_tall = tmp_path / "multiline_tall.ass"
    create_ass_subtitle_file(
        [{"id": "c2t", "startFrame": 0, "endFrame": 120, "text": "RINGGU AMA SUI DANZO LAGI NGEJAR"}],
        "[ SIDE ] • oX",
        duration_sec=3.0,
        ass_path=str(ass_tall),
    )
    tall_txt = ass_tall.read_text(encoding="utf-8")
    # 54 * 1.5 = 81.0 -> 1562 +/- 40.5 = 1521.5 and 1602.5
    assert "{\\pos(540,1521.5)}RINGGU AMA SUI DANZO LAGI" in tall_txt
    assert "{\\pos(540,1602.5)}NGEJAR" in tall_txt


def test_ass_explicit_newline_and_single_word_overflow(tmp_path):
    sub_font = resolve_font_file_path("Bungee Regular", "assets/fonts/Bungee-Regular.ttf")
    measure_fn = build_ttf_text_width_measurer(sub_font, 54.0)

    # Intentional explicit newline breaks line even when combined width < 920px
    ass_exp = tmp_path / "explicit_newline.ass"
    create_ass_subtitle_file(
        [{"id": "ce", "startFrame": 0, "endFrame": 90, "text": "SATU DUA\nTIGA EMPAT"}],
        "[ SIDE ] • oX",
        duration_sec=2.0,
        ass_path=str(ass_exp),
    )
    exp_txt = ass_exp.read_text(encoding="utf-8")
    assert "{\\pos(540,1529.6)}SATU DUA" in exp_txt
    assert "{\\pos(540,1594.4)}TIGA EMPAT" in exp_txt

    # Single oversized token without spaces breaks safely inside max_width_px
    broken = wrap_subtitle_lines("A" * 40, measure_fn, 920.0)
    assert len(broken) >= 2
    assert all(measure_fn(line) <= 920.0 for line in broken)


def test_resolve_typography_fails_without_line_height_or_max_width():
    import copy
    no_lh = copy.deepcopy(get_typography_config())
    del no_lh["subtitles"]["line_height"]
    with pytest.raises(ValueError, match="line_height"):
        resolve_typography_settings(no_lh)

    no_mw = copy.deepcopy(get_typography_config())
    del no_mw["subtitles"]["max_width_px"]
    with pytest.raises(ValueError, match="max_width_px"):
        resolve_typography_settings(no_mw)


def test_stage3_1_qa_payload_provenance_and_empty_vs_missing(tmp_path):
    pop = resolve_qa_subtitle_payload(
        {"candidate_id": "c1", "subtitle_cards": [{"startFrame": 10, "endFrame": 70, "text": "HI"}]},
        rendered_subtitle_cards=[{"id": "sub-1", "startFrame": 10, "endFrame": 70, "text": "HI"}],
        job_id="j1",
        output_path="out/c1.mp4",
        trim_start=0.0,
        trim_end=2.0,
    )
    assert pop["subtitle_source"] == "authoritative_subtitle_cards"
    assert pop["candidate_id"] == "c1"
    assert len(pop["subtitle_cards"]) == 1

    emp = resolve_qa_subtitle_payload(
        {"candidate_id": "c2", "subtitle_cards": [], "speech_segments": [{"start_sec": 0.1, "end_sec": 1.0, "text": "OLD"}]},
        rendered_subtitle_cards=[],
        job_id="j1",
        output_path="out/c2.mp4",
        trim_start=0.0,
        trim_end=2.0,
    )
    assert emp["subtitle_source"] == "explicit_empty_subtitle_cards"
    assert emp["subtitle_cards"] == []

    legacy = resolve_qa_subtitle_payload(
        {"candidate_id": "c3", "speech_segments": [{"start_sec": 0.1, "end_sec": 1.0, "text": "LEGACY"}]},
        rendered_subtitle_cards=[{"id": "sub-1", "startFrame": 6, "endFrame": 60, "text": "LEGACY"}],
        job_id="j1",
        output_path="out/c3.mp4",
        trim_start=0.0,
        trim_end=2.0,
    )
    assert legacy["subtitle_source"] == "legacy_speech_segments"

    # Missing subtitle metadata must stay None rather than fabricating an empty list
    missing = resolve_qa_subtitle_payload(
        {"candidate_id": "c4"},
        rendered_subtitle_cards=[],
        job_id="j1",
        output_path="out/c4.mp4",
        trim_start=0.0,
        trim_end=2.0,
    )
    assert missing is None

    # Provenance mismatch fails closed
    with pytest.raises(ValueError, match="candidate_id mismatch"):
        write_qa_metadata_file(pop, tmp_path, candidate_id="other", output_path="out/c1.mp4")
    with pytest.raises(ValueError, match="output_path mismatch"):
        write_qa_metadata_file(pop, tmp_path, candidate_id="c1", output_path="out/other.mp4")


@pytest.mark.skipif(not FIXTURE_CLIP.exists(), reason="Fixture test_clip.mp4 not found")
def test_stage3_1_orchestrator_real_handoff_populated_empty_edited_missing(tmp_path):
    out_dir = tmp_path / "renders"

    # Scenario C: Edited card overrides stale speech_segments and drives QA timestamp selection
    cand_edited = {
        "candidate_id": "s31_edited",
        "trim_start_sec": 0.1,
        "trim_end_sec": 1.6,
        "crop_9_16": {"x_offset_pct": 0.50},
        "watermark": {"text": "[ SIDE ] • oX"},
        "speech_segments": [{"start_sec": 0.1, "end_sec": 0.5, "text": "STALE AI TEXT"}],
        "subtitle_cards": [{"id": "sub-ed", "startFrame": 18, "endFrame": 72, "text": "EDITED LINE"}],
    }
    res_ed = render_candidate(
        candidate=cand_edited,
        source_path=str(FIXTURE_CLIP),
        output_dir=out_dir,
        job_id="job_s31_ed",
        engine="ffmpeg",
        encoder_pref="cpu",
        allow_short_fixture=True,
    )
    qa_ed = res_ed["qa_result"]
    assert qa_ed["gates"]["subtitles"]["state"] == "POPULATED"
    assert qa_ed["gates"]["subtitles"]["card_count"] == 1
    assert qa_ed["gates"]["subtitles"]["checks"]["subtitle_present_as_expected"] is True
    assert qa_ed["gates"]["subtitles"]["checks"]["subtitle_center_y_valid"] is True
    assert qa_ed["gates"]["subtitles"]["checks"]["subtitle_exterior_stroke_valid"] is True
    assert "s31_edited_qa_metadata_" in qa_ed["qa_metadata_source"]
    assert 0.75 in qa_ed["gates"]["subtitles"]["sampled_timestamps"]
    assert qa_ed["gates"]["duration"]["status"] == "PASS"
    assert qa_ed["validation_mode"] == "test_short_fixture"

    # Scenario B: Explicit empty list resolves EXPLICIT_EMPTY (never INDETERMINATE)
    cand_empty = {
        "candidate_id": "s31_empty",
        "trim_start_sec": 0.1,
        "trim_end_sec": 1.6,
        "crop_9_16": {"x_offset_pct": 0.50},
        "watermark": {"text": "[ SIDE ] • oX"},
        "speech_segments": [{"start_sec": 0.2, "end_sec": 1.2, "text": "STALE AI MUST NOT BURN"}],
        "subtitle_cards": [],
    }
    res_emp = render_candidate(
        candidate=cand_empty,
        source_path=str(FIXTURE_CLIP),
        output_dir=out_dir,
        job_id="job_s31_emp",
        engine="ffmpeg",
        encoder_pref="cpu",
        allow_short_fixture=True,
    )
    qa_emp = res_emp["qa_result"]
    assert qa_emp["gates"]["subtitles"]["state"] == "EXPLICIT_EMPTY"
    assert qa_emp["gates"]["subtitles"]["status"] == "PASS"
    assert qa_emp["gates"]["subtitles"]["checks"]["subtitle_absent_as_expected"] is True

    # Scenario E: Missing metadata stays INDETERMINATE and fail-closed,
    # while independently measured gates still report their real status.
    cand_missing = {
        "candidate_id": "s31_missing",
        "trim_start_sec": 0.1,
        "trim_end_sec": 1.6,
        "crop_9_16": {"x_offset_pct": 0.50},
        "watermark": {"text": "[ SIDE ] • oX"},
    }
    res_miss = render_candidate(
        candidate=cand_missing,
        source_path=str(FIXTURE_CLIP),
        output_dir=out_dir,
        job_id="job_s31_miss",
        engine="ffmpeg",
        encoder_pref="cpu",
        allow_short_fixture=True,
    )
    assert res_miss["qa_passed"] is False
    assert res_miss["qa_result"]["status"] == "INDETERMINATE"
    assert res_miss["qa_result"]["seven_gates"]["gate_3_frame_rate"]["status"] == "PASS"
    assert res_miss["qa_result"]["seven_gates"]["gate_5_watermark"]["status"] == "PASS"
    assert res_miss["qa_result"]["gates"]["subtitles"]["status"] == "INDETERMINATE"


@pytest.mark.skipif(not FIXTURE_CLIP.exists(), reason="Fixture test_clip.mp4 not found")
def test_stage3_1_candidate_isolation_invalid_metadata_and_safe_cleanup(tmp_path):
    review_state_file = tmp_path / "review_state.json"
    review_state_file.write_text(json.dumps({"edited": True}), encoding="utf-8")

    handoff_data = {
        "job_id": "job_s31_iso",
        "source_path": str(FIXTURE_CLIP),
        "approved_candidates": [
            {
                "candidate_id": "iso_pop",
                "trim_start_sec": 0.1,
                "trim_end_sec": 1.5,
                "crop_9_16": {"x_offset_pct": 0.4},
                "watermark": {"text": "[ SIDE ] • oX"},
                "subtitle_cards": [{"id": "p1", "startFrame": 12, "endFrame": 66, "text": "ALPHA"}],
            },
            {
                "candidate_id": "iso_empty",
                "trim_start_sec": 0.1,
                "trim_end_sec": 1.5,
                "crop_9_16": {"x_offset_pct": 0.6},
                "watermark": {"text": "[ SIDE ] • oX"},
                "subtitle_cards": [],
            },
        ],
    }
    handoff_file = tmp_path / "render_handoff.json"
    handoff_file.write_text(json.dumps(handoff_data), encoding="utf-8")

    out_dir = tmp_path / "iso_out"
    from scripts.render_orchestrator import render_handoff
    summary = render_handoff(
        str(handoff_file),
        output_dir=str(out_dir),
        engine="ffmpeg",
        encoder="cpu",
        allow_short_fixture=True,
    )
    r_pop, r_emp = summary["renders"]
    assert r_pop["candidate_id"] == "iso_pop"
    assert r_pop["qa_result"]["gates"]["subtitles"]["state"] == "POPULATED"
    assert r_pop["qa_result"]["gates"]["subtitles"]["card_count"] == 1
    assert r_emp["candidate_id"] == "iso_empty"
    assert r_emp["qa_result"]["gates"]["subtitles"]["state"] == "EXPLICIT_EMPTY"
    assert r_emp["qa_result"]["gates"]["subtitles"]["card_count"] == 0
    assert review_state_file.exists() and handoff_file.exists()

    # Scenario F: Unreadable or invalid metadata fails QA honestly via run_qa_check & render_candidate
    bad_meta = tmp_path / "bad_meta.json"
    bad_meta.write_text("{not valid json", encoding="utf-8")
    qa_bad = run_qa_check(r_pop["output_path"], metadata_path=str(bad_meta), allow_short_fixture=True)
    assert qa_bad["passed"] is False
    assert qa_bad["status"] in ("ERROR", "FAIL")
    assert qa_bad["qa_exit_code"] != 0

    res_bad_override = render_candidate(
        candidate=handoff_data["approved_candidates"][0],
        source_path=str(FIXTURE_CLIP),
        output_dir=out_dir,
        job_id="job_s31_bad",
        engine="ffmpeg",
        encoder_pref="cpu",
        qa_metadata_path=str(tmp_path / "nonexistent_meta.json"),
        allow_short_fixture=True,
    )
    assert res_bad_override["qa_passed"] is False
    assert res_bad_override["qa_result"]["status"] in ("ERROR", "FAIL")

    # Scenario G: Concurrent / sibling temp metadata survival on render cancellation or error
    sibling_dir = BASE_DIR / "out/render_temp" / "job_s31_cancel_c1_sibling"
    sibling_dir.mkdir(parents=True, exist_ok=True)
    sibling_meta = sibling_dir / "c1_qa_metadata.json"
    sibling_meta.write_text('{"subtitle_cards": []}', encoding="utf-8")
    try:
        with pytest.raises(RuntimeError, match="Simulated cancellation"):
            cand_cancel = dict(handoff_data["approved_candidates"][0], candidate_id="c1")
            render_candidate(
                candidate=cand_cancel,
                source_path=str(FIXTURE_CLIP),
                output_dir=out_dir,
                job_id="job_s31_cancel",
                engine="ffmpeg",
                encoder_pref="cpu",
                event_callback=lambda ev: (_ for _ in ()).throw(RuntimeError("Simulated cancellation"))
                if ev.get("stage") == "PACKAGING" else None,
            )
        assert sibling_meta.exists(), "Concurrent sibling temp metadata must not be deleted"
        assert review_state_file.exists() and handoff_file.exists()
    finally:
        shutil.rmtree(sibling_dir, ignore_errors=True)


def test_fused_filter_graph_and_video_encode_args(tmp_path):
    ass_file = tmp_path / "subs.ass"
    ass_file.write_text("[Script Info]\n", encoding="utf-8")

    base_graph = build_base_filter_graph(0.25, ass_path=None, out_label="base_video")
    assert "gblur=sigma=12,eq=brightness=-0.02" in base_graph
    assert "(in_w-1080)*0.2500" in base_graph
    assert "overlay=0:460[base_video]" in base_graph

    fused_graph = build_base_filter_graph(0.5, ass_path=str(ass_file), out_label="out_v")
    assert "overlay=0:460,ass=" in fused_graph
    assert fused_graph.endswith("[out_v]")

    assert build_video_encode_args("h264_qsv", "icq") == [
        "-c:v", "h264_qsv",
        "-preset", "veryfast",
        "-global_quality", "21",
        "-pix_fmt", "nv12",
    ]
    assert "-b:v" in build_video_encode_args("h264_qsv", "vbr16m")
    assert build_video_encode_args("libx264") == [
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "16",
        "-pix_fmt", "yuv420p",
    ]


def test_render_fused_qsv_ass_fallback_and_failure_cleanup(tmp_path, monkeypatch, capsys):
    import scripts.render_orchestrator as ro

    ass_file = tmp_path / "subs.ass"
    audio_file = tmp_path / "mastered.aac"
    final_out = tmp_path / "cand_fallback.mp4"
    ass_file.write_text("[Script Info]\n", encoding="utf-8")
    audio_file.write_bytes(b"aac")

    calls = []

    class FakeRes:
        def __init__(self, returncode, stderr=b""):
            self.returncode = returncode
            self.stderr = stderr

    def fake_run_fallback_succeeds(cmd, stdout=None, stderr=None):
        calls.append(cmd)
        out_target = Path(cmd[-1])
        if "-c:v" in cmd and cmd[cmd.index("-c:v") + 1] == "h264_qsv":
            out_target.write_bytes(b"corrupt_partial_qsv_bytes")
            return FakeRes(1, b"QSV session creation failed")
        out_target.write_bytes(b"valid_libx264_mp4_bytes")
        return FakeRes(0)

    monkeypatch.setattr(ro.subprocess, "run", fake_run_fallback_succeeds)
    ok, actual_enc = render_fused_qsv_ass(
        source_path=str(FIXTURE_CLIP),
        trim_start=0.0,
        duration=5.0,
        x_offset_pct=0.5,
        ass_path=str(ass_file),
        audio_path=str(audio_file),
        final_out_path=str(final_out),
        encoder="h264_qsv",
        fallback_allowed=True,
    )
    captured = capsys.readouterr().out
    assert ok is True
    assert actual_enc == "libx264"
    assert final_out.exists() and final_out.read_bytes() == b"valid_libx264_mp4_bytes"
    assert not list(tmp_path.glob(".*.tmp.mp4"))
    fallback_events = [json.loads(line) for line in captured.splitlines() if "encoder_fallback" in line]
    assert len(fallback_events) == 1
    assert fallback_events[0]["from"] == "h264_qsv"
    assert fallback_events[0]["to"] == "libx264"

    # Both QSV and software fallback fail: fail closed with zero output and zero lingering tmp files
    both_fail_out = tmp_path / "cand_both_fail.mp4"

    def fake_run_all_fail(cmd, stdout=None, stderr=None):
        Path(cmd[-1]).write_bytes(b"partial")
        return FakeRes(1, b"encode failure")

    monkeypatch.setattr(ro.subprocess, "run", fake_run_all_fail)
    ok_fail, enc_fail = render_fused_qsv_ass(
        source_path=str(FIXTURE_CLIP),
        trim_start=0.0,
        duration=5.0,
        x_offset_pct=0.5,
        ass_path=str(ass_file),
        audio_path=str(audio_file),
        final_out_path=str(both_fail_out),
        encoder="h264_qsv",
        fallback_allowed=True,
    )
    assert ok_fail is False
    assert enc_fail == "libx264"
    assert not both_fail_out.exists()
    assert not list(tmp_path.glob(".*.tmp.mp4"))


def test_render_typography_ffmpeg_ass_ex_qsv_and_bool_wrapper(tmp_path, monkeypatch):
    import scripts.render_orchestrator as ro

    base_mp4 = tmp_path / "base.mp4"
    ass_file = tmp_path / "subs.ass"
    out_mp4 = tmp_path / "visual.mp4"
    base_mp4.write_bytes(b"base")
    ass_file.write_text("[Script Info]\n", encoding="utf-8")

    encoders_attempted = []

    class FakeRes:
        def __init__(self, returncode, stderr=b""):
            self.returncode = returncode
            self.stderr = stderr

    def fake_run(cmd, stdout=None, stderr=None):
        enc = cmd[cmd.index("-c:v") + 1]
        encoders_attempted.append(enc)
        out_p = Path(cmd[-1])
        if enc == "h264_qsv":
            out_p.write_bytes(b"partial")
            return FakeRes(1, b"qsv err")
        out_p.write_bytes(b"ok")
        return FakeRes(0)

    monkeypatch.setattr(ro.subprocess, "run", fake_run)
    ok_ex, used_enc = render_typography_ffmpeg_ass_ex(str(base_mp4), str(ass_file), str(out_mp4))
    assert ok_ex is True
    assert used_enc == "libx264"
    assert encoders_attempted == ["h264_qsv", "libx264"]

    ok_bool = render_typography_ffmpeg_ass(str(base_mp4), str(ass_file), str(out_mp4))
    assert ok_bool is True and isinstance(ok_bool, bool)


def test_render_candidate_fused_ffmpeg_end_to_end_and_timings(tmp_path):
    if not FIXTURE_CLIP.exists():
        pytest.skip("Fixture clip not found")

    cand = {
        "candidate_id": "cand_fused_41",
        "trim_start_sec": 0.0,
        "trim_end_sec": 5.0,
        "crop_9_16": {"x_offset_pct": 0.5},
        "subtitle_cards": [
            {"id": "c1", "startFrame": 12, "endFrame": 150, "text": "FUSED QSV TEST"},
        ],
    }
    res = render_candidate(
        candidate=cand,
        source_path=str(FIXTURE_CLIP),
        output_dir=tmp_path,
        job_id="job_fused_41",
        engine="ffmpeg",
        encoder_pref="auto",
        allow_short_fixture=True,
    )
    assert res["status"] == "SUCCESS"
    assert res["engine"] == "ffmpeg_ass"
    assert res["encoder"] in ("h264_qsv", "libx264")
    assert Path(res["output_path"]).exists()
    assert not list(tmp_path.glob(".*.tmp.mp4"))

    timings = res["stage_timings_sec"]
    assert timings["render_mode"] == "fused_single_pass"
    assert timings["base_video_sec"] == 0.0
    assert timings["packaging_sec"] == 0.0
    assert timings["fused_video_mux_sec"] > 0.0
    assert timings["total_pipeline_sec"] > 0.0


def test_render_orchestrator_subprocess_outside_repo_cwd_and_without_pythonpath(tmp_path):
    """
    Reproduce Electron's subprocess launch context:
    configured project Python, cwd outside repo root, no pre-populated PYTHONPATH,
    verifying internal scripts.* imports succeed and execution enters render_handoff.
    """
    import subprocess

    script_path = BASE_DIR / "scripts" / "render_orchestrator.py"
    env = os.environ.copy()
    env.pop("PYTHONPATH", None)
    env.update({
        "OMP_NUM_THREADS": "4",
        "MKL_NUM_THREADS": "4",
        "OPENBLAS_NUM_THREADS": "4",
        "PYTHONUNBUFFERED": "1",
    })

    # 1. CLI entrypoint initializes cleanly from outside repo root
    help_res = subprocess.run(
        [sys.executable, str(script_path), "--help"],
        cwd=str(tmp_path),
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert "ModuleNotFoundError" not in help_res.stderr
    assert help_res.returncode == 0, f"Expected exit 0 from --help, got {help_res.returncode}: {help_res.stderr}"

    # 2. --handoff invocation enters render_handoff past all module imports
    handoff_file = tmp_path / "render_handoff.json"
    handoff_file.write_text(
        json.dumps({
            "job_id": "job_bootstrap_test",
            "source_path": str(tmp_path / "missing_source.mp4"),
            "approved_candidates": [{"candidate_id": "bootstrap_candidate"}],
        }),
        encoding="utf-8",
    )
    run_res = subprocess.run(
        [
            sys.executable,
            str(script_path),
            "--handoff", str(handoff_file),
            "--output-dir", str(tmp_path / "out"),
            "--engine", "ffmpeg",
            "--encoder", "auto",
        ],
        cwd=str(tmp_path),
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert "ModuleNotFoundError" not in run_res.stderr
    events = [json.loads(line) for line in run_res.stdout.splitlines() if line.strip().startswith("{")]
    assert any(
        ev.get("event") == "error" and "Source VOD file not found" in str(ev.get("message", ""))
        for ev in events
    ), f"Expected structured handoff validation error past module init; stdout={run_res.stdout!r}, stderr={run_res.stderr!r}"


def test_render_candidate_hook_segment_prepended_real_render(tmp_path):
    """Synthetic real render: hook segment first, then clip, duration adds up."""
    import subprocess

    if shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None:
        pytest.skip("ffmpeg/ffprobe not available")
    source = tmp_path / "synthetic_source.mp4"
    gen = subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=6",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
            str(source),
        ],
        capture_output=True, text=True, timeout=120,
    )
    assert gen.returncode == 0, gen.stderr[-500:]

    cand = {
        "candidate_id": "cand_hook_segment",
        # Non-zero trim: seeked input timestamps must not collapse the
        # silent hook segment (adelay NOPTS regression).
        "trim_start_sec": 1.0,
        "trim_end_sec": 5.0,
        "crop_9_16": {"x_offset_pct": 0.5},
        "hook_text": "KENAPA DIA KABUR SEKARANG?",
        "subtitle_cards": [
            {"id": "c1", "startFrame": 15, "endFrame": 120, "text": "EARLY CARD"},
        ],
    }
    res = render_candidate(
        candidate=cand,
        source_path=str(source),
        output_dir=tmp_path / "renders",
        job_id="job_hook_segment",
        engine="ffmpeg",
        encoder_pref="cpu",
        allow_short_fixture=True,
    )
    assert res["status"] == "SUCCESS"
    # Duration metadata accounts the prepended hook: 1.5 + 4.0 clip.
    assert res["hook_duration_sec"] == pytest.approx(1.5)
    assert res["clip_duration_sec"] == pytest.approx(4.0)
    assert res["duration_sec"] == pytest.approx(5.5)
    assert res["mode1_bumbu"]["hook_duration_sec"] == pytest.approx(1.5)
    # SFX on render timeline: transition pop at hook end.
    assert 1.5 in res["mode1_bumbu"]["sfx_times_sec"]

    probe = subprocess.run(
        [
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", res["output_path"],
        ],
        capture_output=True, text=True, timeout=60,
    )
    assert probe.returncode == 0, probe.stderr[-500:]
    assert float(probe.stdout.strip()) == pytest.approx(5.5, abs=0.15)

    # No dialogue under the hook: mean volume of the first 1.4s is silence
    # (the transition SFX pop lands at 1.5s, outside this window), while
    # the clip segment carries the 440 Hz tone.
    def mean_volume(start: float, dur: float) -> float:
        out = subprocess.run(
            [
                "ffmpeg", "-ss", str(start), "-t", str(dur),
                "-i", res["output_path"], "-af", "volumedetect",
                "-f", "null", "-",
            ],
            capture_output=True, text=True, timeout=60,
        )
        for line in out.stderr.splitlines():
            if "mean_volume:" in line:
                return float(line.rsplit(":", 1)[1].strip().split()[0])
        raise AssertionError(f"volumedetect missing in {out.stderr[-500:]}")

    assert mean_volume(0.0, 1.4) < -60.0
    assert mean_volume(2.0, 2.0) > -40.0


def test_encoder_default_matches_18_20mbps_expectation():
    from scripts.render_orchestrator import DEFAULT_QUALITY_MODE

    assert DEFAULT_QUALITY_MODE == "vbr18m"
    args = build_video_encode_args("h264_qsv")
    assert args[args.index("-b:v") + 1] == "18M"
    assert args[args.index("-maxrate") + 1] == "20M"
    # ICQ remains selectable, not the production default path.
    assert "-global_quality" in build_video_encode_args("h264_qsv", "icq")
