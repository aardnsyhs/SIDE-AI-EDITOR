"""Regression tests for Workstream 2: context lead-in, summary grounding, signals, and concat."""

from __future__ import annotations

from pathlib import Path

import pytest

from scripts.render_orchestrator import (
    build_concat_segments_filter,
    is_non_contiguous_segments,
    retime_subtitles_for_segments,
)
from worker.colab_pipeline import (
    build_candidates_from_slices,
    build_context_summary,
    detect_core_secondary_signals,
    select_context_lead_in,
)
from worker.import_colab_transcript import build_review_state


def _make_seg(start: float, end: float, text: str) -> dict:
    words = text.split()
    step = (end - start) / max(1, len(words))
    return {
        "start_sec": start,
        "end_sec": end,
        "text": text,
        "words": [
            {"word": w, "start_sec": round(start + i * step, 3), "end_sec": round(start + (i + 1) * step, 3)}
            for i, w in enumerate(words)
        ],
    }


def test_select_context_lead_in_picks_natural_boundary_5_to_15s() -> None:
    segs = [
        _make_seg(40.0, 44.0, "kita bahas dulu masalah gudang"),
        _make_seg(45.0, 50.0, "siapa yang pegang kunci malam ini"),
        _make_seg(51.0, 72.0, "jangan lari sini kamu"),
    ]
    ctx = select_context_lead_in(segs, core_start=51.0, core_end=72.0, slice_start=0.0)
    assert ctx["context_missing"] is False
    assert ctx["context_start_sec"] == 45.0
    assert ctx["context_end_sec"] == 51.0
    assert ctx["context_reason"] == "dialogue_boundary_pre_core"
    assert 5.0 <= (ctx["context_end_sec"] - ctx["context_start_sec"]) <= 15.0


def test_select_context_lead_in_reports_context_missing_honestly() -> None:
    segs = [_make_seg(0.0, 20.0, "langsung mulai tanpa dialog sebelumnya")]
    ctx = select_context_lead_in(segs, core_start=0.0, core_end=20.0, slice_start=0.0)
    assert ctx["context_missing"] is True
    assert ctx["context_reason"] == "context_missing"
    assert ctx["context_start_sec"] == 0.0
    assert ctx["context_end_sec"] == 0.0


def test_build_context_summary_grounded_and_no_invented_names() -> None:
    ctx_segs = [_make_seg(45.0, 50.0, "bonar tanya soal uang sewa ruko")]
    core_segs = [_make_seg(51.0, 65.0, "bayar sekarang atau tutup toko")]
    summary, source = build_context_summary(ctx_segs, core_segs, context_missing=False)
    assert source == "transcript_grounded"
    assert "Bonar" in summary
    assert "ruko" in summary
    assert "\n" not in summary

    miss_summary, miss_source = build_context_summary([], core_segs, context_missing=True)
    assert miss_source == "missing_context_fallback"
    assert "tidak tersedia" in miss_summary


def test_secondary_signal_laughter_surfaced_on_confrontation_slice() -> None:
    core_segs = [_make_seg(51.0, 65.0, "wkwk lucu banget sih kamu marah-marah")]
    signals = detect_core_secondary_signals(core_segs, "konfrontasi")
    assert "tawa terdeteksi" in signals

    slice_results = [
        {
            "slice_index": 0,
            "slice_start_sec": 30.0,
            "slice_end_sec": 90.0,
            "parsed": {
                "kategori_utama": "konfrontasi",
                "skor": {"lucu": 3.0, "grup": 1.0, "romantis": 0.0, "konfrontasi": 8.0, "aksi": 2.0, "kejar_kejaran": 0.0, "polisi": 0.0},
                "layak_render": True,
                "ringkasan_visual": "Dua karakter berdebat di pinggir jalan.",
                "hud_verbatim": [],
                "hud_events": [],
                "proper_noun_corrections": [],
            },
            "hook_text": "MARAH TAPI KETAWA?",
        }
    ]
    all_segs = [_make_seg(20.0, 28.0, "bonar datang bawa map merah"), *core_segs]
    cands = build_candidates_from_slices(slice_results, all_segs, 100.0, "job_ctx_1", {"source": "colab"})
    assert len(cands) == 1
    c = cands[0]
    assert c["context_missing"] is False
    assert c["context_start_sec"] == 20.0
    assert c["context_end_sec"] == c["core_start_sec"]
    assert c["suggested_trim_in_sec"] == 20.0
    assert "tawa terdeteksi" in c["secondary_signals"]
    assert c["provenance"]["context_reason"] == "dialogue_boundary_pre_core"
    assert c["provenance"]["context_summary_source"] == "transcript_grounded"


def test_import_colab_transcript_carries_context_fields() -> None:
    cand = {
        "candidate_id": "c-1",
        "window_start_sec": 38.0,
        "window_end_sec": 65.0,
        "suggested_trim_in_sec": 38.0,
        "suggested_trim_out_sec": 65.0,
        "context_start_sec": 38.0,
        "context_end_sec": 51.0,
        "context_missing": False,
        "context_summary": 'Konteks: "Bonar datang"',
        "secondary_signals": ["tawa terdeteksi"],
        "hook_text": "KENAPA MARAH?",
        "speech_segments": [_make_seg(38.0, 65.0, "bonar datang sekarang")],
        "provenance": {"context_reason": "dialogue_boundary_pre_core"},
    }
    merged = {"job_id": "job_ctx_1", "vod_id": "vod_1", "candidates": [cand]}
    state, created, updated, _ = build_review_state(
        None,
        [cand],
        {"c-1": []},
        merged,
        "job_ctx_1",
        "2026-12-12T00:00:00Z",
    )
    assert created == 1 and updated == 0
    entry = state["candidates"]["c-1"]
    assert entry["context_start_sec"] == 38.0
    assert entry["context_end_sec"] == 51.0
    assert entry["context_missing"] is False
    assert entry["context_summary"] == 'Konteks: "Bonar datang"'
    assert entry["secondary_signals"] == ["tawa terdeteksi"]


def test_non_contiguous_render_concat_and_subtitle_retiming() -> None:
    segs = [
        {"start_sec": 10.0, "end_sec": 18.0},
        {"start_sec": 30.0, "end_sec": 45.0},
    ]
    assert is_non_contiguous_segments(segs) is True
    vf, af, total = build_concat_segments_filter(segs, fade_sec=0.0)
    assert "concat=n=2:v=1:a=0[vcat]" in vf
    assert "concat=n=2:v=0:a=1[acat]" in af
    assert "afade=t=in" in af
    assert total == pytest.approx(23.0, abs=0.01)

    cards = [
        {
            "id": "c1",
            "start_sec": 12.0,
            "end_sec": 15.0,
            "text": "konteks",
            "words": [{"word": "konteks", "start_sec": 12.0, "end_sec": 15.0}],
        },
        {
            "id": "c2",
            "start_sec": 32.0,
            "end_sec": 36.0,
            "text": "inti",
            "words": [{"word": "inti", "start_sec": 32.0, "end_sec": 36.0}],
        },
    ]
    retimed, out_dur = retime_subtitles_for_segments(cards, segs, fade_sec=0.0, fps=60)
    assert out_dur == pytest.approx(23.0, abs=0.01)
    assert len(retimed) == 2
    assert retimed[0]["start_sec"] == pytest.approx(2.0, abs=0.01)
    assert retimed[1]["start_sec"] == pytest.approx(10.0, abs=0.01)
    assert retimed[1]["startFrame"] == 600
    assert retimed[1]["words"][0]["start_sec"] == pytest.approx(10.0, abs=0.01)


def test_render_candidate_wires_non_contiguous_render_segments(tmp_path, monkeypatch) -> None:
    import scripts.render_orchestrator as ro

    cand = {
        "candidate_id": "cand_nc_1",
        "trim_start_sec": 10.0,
        "trim_end_sec": 45.0,
        "render_segments": [
            {"start_sec": 10.0, "end_sec": 18.0},
            {"start_sec": 30.0, "end_sec": 45.0},
        ],
        "hook_text": "KENAPA KABUR?",
        "subtitle_cards": [
            {"id": "c1", "start_sec": 12.0, "end_sec": 15.0, "text": "konteks"},
            {"id": "c2", "start_sec": 32.0, "end_sec": 36.0, "text": "inti"},
        ],
    }

    captured: dict = {}

    def fake_materialize(src, segs, out_p, *, fade_sec=0.0):
        captured["segs"] = segs
        return 23.0

    def fake_master(src, t_start, dur, out_audio, **_kw):
        captured["audio_dur"] = dur
        return True

    def fake_fused(src, t_start, dur, x_off, ass_p, aud_p, out_mp4, **kw):
        captured["fused_dur"] = dur
        captured["hook_dur"] = kw.get("hook_duration_sec")
        Path(out_mp4).write_bytes(b"mp4")
        return True, "h264_qsv"

    monkeypatch.setattr(ro, "materialize_non_contiguous_source", fake_materialize)
    monkeypatch.setattr(ro, "master_candidate_audio", fake_master)
    monkeypatch.setattr(ro, "probe_hardware_encoder", lambda **_kw: "h264_qsv")
    monkeypatch.setattr(ro, "render_fused_qsv_ass", fake_fused)
    monkeypatch.setattr(ro, "create_ass_subtitle_file", lambda *a, **k: None)

    res = ro.render_candidate(cand, "vod.mp4", tmp_path, "job_nc_1", engine="ffmpeg")
    assert res["status"] == "SUCCESS"
    assert len(captured["segs"]) == 2
    assert captured["audio_dur"] == pytest.approx(23.0, abs=0.01)
    assert captured["fused_dur"] == pytest.approx(23.0, abs=0.01)
    assert captured["hook_dur"] == pytest.approx(1.5, abs=0.01)
    assert res["duration_sec"] == pytest.approx(24.5, abs=0.01)
    assert res["clip_duration_sec"] == pytest.approx(23.0, abs=0.01)
    assert res["hook_duration_sec"] == pytest.approx(1.5, abs=0.01)


def test_create_ass_subtitle_file_applies_custom_subtitle_style(tmp_path: Path) -> None:
    from scripts.render_orchestrator import create_ass_subtitle_file

    ass_out = tmp_path / "styled.ass"
    create_ass_subtitle_file(
        [{"id": "c1", "startFrame": 30, "endFrame": 150, "start_sec": 0.5, "end_sec": 2.5, "text": "HALO WARGA"}],
        "[ SIDE ] • oX",
        4.0,
        str(ass_out),
        subtitle_style={"fontSizePx": 64, "textColor": "#FACC15", "anchorY": 1480},
    )
    text = ass_out.read_text(encoding="utf-8")
    assert "Style: Subtitle," in text
    assert "&H0015CCFA" in text
    assert "\\pos(540,1480)" in text


def test_measure_subtitle_onset_error_synthetic_audio(tmp_path: Path) -> None:
    import math
    import wave
    import numpy as np
    from scripts.render_orchestrator import measure_subtitle_onset_error

    sr = 16000
    dur = 5.0
    n = int(sr * dur)
    samples = np.zeros(n, dtype=np.float32)
    # Speech bursts at 1.0..1.6s and 3.5..4.1s
    for s_t, e_t in ((1.0, 1.6), (3.5, 4.1)):
        i0, i1 = int(s_t * sr), int(e_t * sr)
        t = np.arange(i1 - i0, dtype=np.float32) / sr
        samples[i0:i1] = 0.25 * np.sin(2 * math.pi * 440.0 * t)
    wav_p = tmp_path / "onset_syn.wav"
    with wave.open(str(wav_p), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes((samples * 32767.0).astype(np.int16).tobytes())

    res = measure_subtitle_onset_error(
        str(wav_p),
        [
            {"word": "halo", "start_sec": 1.04, "end_sec": 1.5},
            {"word": "warga", "start_sec": 3.52, "end_sec": 4.0},
        ],
    )
    assert res["count"] == 2
    assert res["median_sec"] == pytest.approx(0.03, abs=0.03)
    assert len(res["iqr_sec"]) == 2


def test_ass_unspoken_dimmed_parity(tmp_path: Path) -> None:
    from scripts.render_orchestrator import create_ass_subtitle_file

    card = {
        "id": "c1", "startFrame": 30, "endFrame": 150, "start_sec": 0.5, "end_sec": 2.5, "text": "HALO WARGA SEMUA",
        "words": [
            {"word": "HALO", "start_sec": 0.5, "end_sec": 1.0},
            {"word": "WARGA", "start_sec": 1.0, "end_sec": 1.6},
            {"word": "SEMUA", "start_sec": 1.6, "end_sec": 2.2},
        ],
    }
    ass_out = tmp_path / "dim.ass"
    create_ass_subtitle_file([card], "[ SIDE ] • oX", 4.0, str(ass_out),
                             subtitle_style={"unspokenMode": "dimmed"})
    assert "\\1a&H40&" in ass_out.read_text(encoding="utf-8")
    ass_full = tmp_path / "full.ass"
    create_ass_subtitle_file([card], "[ SIDE ] • oX", 4.0, str(ass_full),
                             subtitle_style={"unspokenMode": "off"})
    assert "\\1a&H40&" not in ass_full.read_text(encoding="utf-8")


def test_filter_hallucinated_words() -> None:
    from scripts.render_orchestrator import filter_hallucinated_words

    cards = [{
        "id": "c1", "start_sec": 0.0, "end_sec": 3.0,
        "text": "halo kaset kaset kaset warga",
        "words": [
            {"word": "halo", "start_sec": 0.0, "end_sec": 0.5, "confidence": 0.9},
            {"word": "kaset", "start_sec": 0.5, "end_sec": 1.0, "confidence": 0.1},
            {"word": "kaset", "start_sec": 1.0, "end_sec": 1.5},
            {"word": "kaset", "start_sec": 1.5, "end_sec": 2.0},
            {"word": "warga", "start_sec": None, "end_sec": None},
        ],
    }]
    out, dropped = filter_hallucinated_words(cards)
    assert dropped == 3
    assert [w["word"] for w in out[0]["words"]] == ["halo", "kaset"]
