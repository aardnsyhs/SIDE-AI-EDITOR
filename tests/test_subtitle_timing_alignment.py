"""Regression tests for subtitle timing sanitize + forced alignment.

Evidence shape (live whisper.json candidate): overlapping words, a
manufactured 0.01s "Hai", duplicate starts, hallucinated words
(ceng/kodanya/kaset), and a blind +150ms display shift. These tests pin
the replacement contract: monotonic non-overlapping sanitized words,
degenerate/duplicate drops, confidence preservation, energy-onset
forced alignment with measured-offset provenance, and display
normalization that never re-shifts measured-corrected words.
"""

from __future__ import annotations

import json
import math
import wave
from pathlib import Path

from worker.colab_pipeline import (
    build_speech_segments,
    compute_energy_envelope,
    load_wav_envelope,
    refine_word_onsets,
    sanitize_speech_segments,
    sanitize_timed_words,
    transcribe_audio_windowed,
)
from worker.import_colab_transcript import (
    build_subtitle_cards,
    normalize_subtitle_cards_for_display,
)


def _indexed(words):
    return [(i, dict(w)) for i, w in enumerate(words)]


def _assert_monotonic_non_overlapping(words):
    for prev, curr in zip(words, words[1:], strict=False):
        assert curr["start_sec"] >= prev["end_sec"] - 0.001
    for w in words:
        assert w["end_sec"] - w["start_sec"] >= 0.02 - 0.001


# ---------------------------------------------------------------------------
# Sanitizer
# ---------------------------------------------------------------------------


def test_sanitize_drops_degenerate_hai_and_zero_duration():
    kept, report = sanitize_timed_words(
        _indexed(
            [
                {"word": "Hai", "start_sec": 1.0, "end_sec": 1.01},
                {"word": "bang", "start_sec": 1.02, "end_sec": 1.5},
                {"word": "dulu", "start_sec": 1.6, "end_sec": 1.6},
                {"word": "sini", "start_sec": 1.7, "end_sec": 2.1},
            ]
        )
    )
    assert [w["word"] for _, w in kept] == ["bang", "sini"]
    assert report["dropped_degenerate_duration"] == 2
    _assert_monotonic_non_overlapping([w for _, w in kept])


def test_sanitize_duplicate_starts_keep_higher_confidence():
    kept, report = sanitize_timed_words(
        _indexed(
            [
                {"word": "kaset", "start_sec": 5.0, "end_sec": 5.4, "confidence": 0.2},
                {"word": "kaget", "start_sec": 5.0, "end_sec": 5.45, "confidence": 0.9},
                {"word": "banget", "start_sec": 5.5, "end_sec": 6.0},
            ]
        )
    )
    assert [w["word"] for _, w in kept] == ["kaget", "banget"]
    assert kept[0][1]["confidence"] == 0.9
    assert report["dropped_duplicate_start"] == 1


def test_sanitize_same_text_overlap_duplicate_dropped():
    kept, report = sanitize_timed_words(
        _indexed(
            [
                {"word": "tunggu", "start_sec": 2.0, "end_sec": 2.6},
                {"word": "Tunggu", "start_sec": 2.1, "end_sec": 2.65},
                {"word": "dulu", "start_sec": 2.7, "end_sec": 3.1},
            ]
        )
    )
    assert [w["word"] for _, w in kept] == ["tunggu", "dulu"]
    assert report["dropped_duplicate_word"] == 1
    _assert_monotonic_non_overlapping([w for _, w in kept])


def test_sanitize_different_word_overlap_split_at_midpoint():
    kept, report = sanitize_timed_words(
        _indexed(
            [
                {"word": "bang", "start_sec": 1.0, "end_sec": 1.6},
                {"word": "tunggu", "start_sec": 1.4, "end_sec": 2.0},
            ]
        )
    )
    words = [w for _, w in kept]
    assert [w["word"] for w in words] == ["bang", "tunggu"]
    assert words[0]["end_sec"] == 1.5
    assert words[1]["start_sec"] == 1.5
    assert report["trimmed_overlaps"] == 1
    _assert_monotonic_non_overlapping(words)


def test_sanitize_contained_hallucination_dropped():
    kept, report = sanitize_timed_words(
        _indexed(
            [
                {"word": "jangan", "start_sec": 3.0, "end_sec": 4.0},
                {"word": "ceng", "start_sec": 3.2, "end_sec": 3.35},
                {"word": "pergi", "start_sec": 4.1, "end_sec": 4.6},
            ]
        )
    )
    assert [w["word"] for _, w in kept] == ["jangan", "pergi"]
    assert report["dropped_contained_overlap"] == 1
    _assert_monotonic_non_overlapping([w for _, w in kept])


def test_sanitize_preserves_confidence_and_rejects_invalid():
    kept, report = sanitize_timed_words(
        _indexed(
            [
                {"word": "halo", "start_sec": 0.0, "end_sec": 0.4, "score": 0.77},
                {"word": "rusak", "start_sec": float("nan"), "end_sec": 1.0},
                {"word": "", "start_sec": 0.5, "end_sec": 0.9},
                {"word": "dunia", "start_sec": 0.5, "end_sec": 1.0, "confidence": 1.5},
            ]
        )
    )
    words = [w for _, w in kept]
    assert [w["word"] for w in words] == ["halo", "dunia"]
    assert words[0]["confidence"] == 0.77
    # Out-of-range confidence is not stored as a fake number.
    assert "confidence" not in words[1]
    assert report["dropped_invalid"] == 2


def test_sanitize_speech_segments_legacy_checkpoint():
    segments, report = sanitize_speech_segments(
        [
            {
                "start_sec": 1.0,
                "end_sec": 2.0,
                "text": "Hai bang tunggu",
                "words": [
                    {"word": "Hai", "start_sec": 1.0, "end_sec": 1.01},
                    {"word": "bang", "start_sec": 1.0, "end_sec": 1.6},
                    {"word": "tunggu", "start_sec": 1.4, "end_sec": 2.0},
                ],
            }
        ]
    )
    assert len(segments) == 1
    assert segments[0]["text"] == "bang tunggu"
    _assert_monotonic_non_overlapping(segments[0]["words"])
    assert report["kept_words"] == 2


def test_build_speech_segments_carries_confidence_and_alignment():
    segments = build_speech_segments(
        [
            {
                "word": "halo",
                "start_sec": 1.15,
                "end_sec": 1.6,
                "confidence": 0.8,
                "alignment_status": "ALIGNED",
                "timing_source": "energy_onset",
                "onset_delta_sec": 0.15,
            }
        ]
    )
    word = segments[0]["words"][0]
    assert word["confidence"] == 0.8
    assert word["alignment_status"] == "ALIGNED"
    assert word["timing_source"] == "energy_onset"
    assert word["onset_delta_sec"] == 0.15


# ---------------------------------------------------------------------------
# Energy-onset forced alignment math
# ---------------------------------------------------------------------------


def _burst_envelope(bursts, duration_sec=8.0, frame_sec=0.01, level=0.5):
    frames = int(duration_sec / frame_sec)
    envelope = [0.0] * frames
    for start, end in bursts:
        for i in range(round(start / frame_sec), round(end / frame_sec)):
            envelope[i] = level
    return envelope


def test_alignment_measures_150ms_offset_and_applies_to_unaligned():
    # True onsets at 1.15/3.15/5.15; Whisper starts 150ms early.
    # "dua" is continuous speech right after "satu" (no separable onset),
    # so it must receive the measured correction, not a fake alignment.
    envelope = _burst_envelope([(1.15, 2.2), (3.15, 3.7), (5.15, 5.7)])
    kept, prov = refine_word_onsets(
        _indexed(
            [
                {"word": "satu", "start_sec": 1.0, "end_sec": 1.65},
                {"word": "dua", "start_sec": 1.65, "end_sec": 2.2},
                {"word": "tiga", "start_sec": 3.0, "end_sec": 3.6},
                {"word": "empat", "start_sec": 5.0, "end_sec": 5.6},
            ]
        ),
        envelope,
    )
    words = {w["word"]: w for _, w in kept}
    assert words["satu"]["start_sec"] == 1.15
    assert words["satu"]["alignment_status"] == "ALIGNED"
    assert words["satu"]["onset_delta_sec"] == 0.15
    assert prov["method"] == "energy_onset_refinement"
    assert prov["onset_samples"] == 3
    assert prov["measured_offset_sec"] == 0.15
    assert prov["measured_offset_mad_sec"] == 0.0
    assert prov["correction_reliable"] is True
    assert prov["correction_applied_sec"] == 0.15
    assert prov["timing_corrected"] is True
    assert words["dua"]["timing_source"] == "measured_offset"
    assert words["dua"]["start_sec"] >= 1.65  # shifted, then overlap-trimmed
    _assert_monotonic_non_overlapping([w for _, w in kept])


def test_alignment_drops_low_energy_hallucination():
    envelope = _burst_envelope([(1.15, 1.7), (3.15, 3.7), (5.15, 5.7)])
    kept, prov = refine_word_onsets(
        _indexed(
            [
                {"word": "satu", "start_sec": 1.0, "end_sec": 1.6},
                {"word": "kodanya", "start_sec": 2.2, "end_sec": 2.6},
                {"word": "tiga", "start_sec": 3.0, "end_sec": 3.6},
                {"word": "empat", "start_sec": 5.0, "end_sec": 5.6},
            ]
        ),
        envelope,
    )
    assert [w["word"] for _, w in kept] == ["satu", "tiga", "empat"]
    assert prov["dropped_low_energy_words"] == 1


def test_alignment_unreliable_offset_not_applied():
    # Onset deltas disagree wildly (MAD > 0.12): measured but not applied.
    envelope = _burst_envelope([(1.0, 1.6), (3.3, 3.9), (5.05, 5.6), (7.3, 8.4)], 9.0)
    kept, prov = refine_word_onsets(
        _indexed(
            [
                {"word": "a", "start_sec": 1.0, "end_sec": 1.55},
                {"word": "b", "start_sec": 3.0, "end_sec": 3.85},
                {"word": "c", "start_sec": 5.0, "end_sec": 5.55},
                {"word": "d", "start_sec": 7.0, "end_sec": 7.85},
                {"word": "e", "start_sec": 7.9, "end_sec": 8.4},
            ]
        ),
        envelope,
    )
    assert prov["onset_samples"] >= 3
    assert prov["correction_reliable"] is False
    assert prov["correction_applied_sec"] == 0.0
    assert prov["measured_offset_words"] == 0
    assert prov["timing_corrected"] is False


def test_alignment_no_onsets_is_honest_none():
    envelope = [0.4] * 800  # constant loud game audio, no separable onset
    kept, prov = refine_word_onsets(
        _indexed([{"word": "halo", "start_sec": 1.0, "end_sec": 1.5}]),
        envelope,
    )
    assert prov["method"] == "none"
    assert prov["measured_offset_sec"] is None
    assert prov["timing_corrected"] is False
    assert kept[0][1]["start_sec"] == 1.0


def test_envelope_and_wav_loading_math(tmp_path: Path):
    sr = 16000
    samples = [0.0] * sr + [0.5] * sr
    envelope = compute_energy_envelope(samples, sr)
    assert len(envelope) == 200
    assert envelope[50] == 0.0
    assert math.isclose(envelope[150], 0.5, abs_tol=1e-6)

    wav_path = tmp_path / "burst.wav"
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(b"\x00\x00" * sr)
        wf.writeframes(int(0.5 * 32767).to_bytes(2, "little", signed=True) * sr)
    loaded = load_wav_envelope(wav_path)
    assert len(loaded) == 200
    assert loaded[50] == 0.0
    assert math.isclose(loaded[150], 0.5, abs_tol=0.01)


def test_transcribe_stores_chunk_confidence_when_available(tmp_path: Path):
    wav_path = tmp_path / "short.wav"
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x00\x00" * 16000 * 5)

    def fake_pipe(_audio, **_kwargs):
        return {
            "text": "halo dunia",
            "chunks": [
                {"text": "halo", "timestamp": (0.5, 0.9), "score": 0.83},
                {"text": "dunia", "timestamp": (1.0, 1.5)},
            ],
        }

    out = transcribe_audio_windowed(fake_pipe, wav_path)
    assert out["word_items"][0]["confidence"] == 0.83
    assert "confidence" not in out["word_items"][1]


# ---------------------------------------------------------------------------
# Display normalization: measured replaces blind +150ms
# ---------------------------------------------------------------------------


def test_importer_corrected_card_not_shifted_legacy_card_shifted():
    timing = {
        "method": "energy_onset_refinement",
        "timing_corrected": True,
        "measured_offset_sec": 0.15,
        "correction_applied_sec": 0.15,
    }
    corrected = build_subtitle_cards(
        [
            {
                "start_sec": 10.0,
                "end_sec": 11.0,
                "text": "halo dunia",
                "words": [
                    {
                        "word": "halo",
                        "start_sec": 10.0,
                        "end_sec": 10.4,
                        "alignment_status": "ALIGNED",
                        "timing_source": "energy_onset",
                        "confidence": 0.8,
                    },
                    {
                        "word": "dunia",
                        "start_sec": 10.5,
                        "end_sec": 11.0,
                        "timing_source": "measured_offset",
                    },
                ],
            }
        ],
        subtitle_timing=timing,
    )
    assert corrected[0]["timing_corrected"] is True
    assert corrected[0]["words"][0]["confidence"] == 0.8
    assert corrected[0]["words"][0]["token_probability"] == 0.8
    display = normalize_subtitle_cards_for_display(corrected)
    assert display[0]["start_sec"] == 10.0
    assert display[0]["words"][0]["start_sec"] == 10.0

    legacy = build_subtitle_cards(
        [
            {
                "start_sec": 10.0,
                "end_sec": 11.0,
                "text": "halo dunia",
                "words": [
                    {"word": "halo", "start_sec": 10.0, "end_sec": 10.4},
                    {"word": "dunia", "start_sec": 10.5, "end_sec": 11.0},
                ],
            }
        ]
    )
    legacy_display = normalize_subtitle_cards_for_display(legacy)
    assert legacy_display[0]["start_sec"] == 10.15
    assert legacy_display[0]["words"][0]["start_sec"] == 10.15


def test_importer_sanitizes_legacy_overlapping_words():
    cards = build_subtitle_cards(
        [
            {
                "start_sec": 1.0,
                "end_sec": 2.0,
                "text": "Hai bang tunggu",
                "words": [
                    {"word": "Hai", "start_sec": 1.0, "end_sec": 1.01},
                    {"word": "bang", "start_sec": 1.0, "end_sec": 1.6},
                    {"word": "tunggu", "start_sec": 1.4, "end_sec": 2.0},
                ],
            }
        ]
    )
    assert cards[0]["text"] == "bang tunggu"
    _assert_monotonic_non_overlapping(cards[0]["words"])


# ---------------------------------------------------------------------------
# Notebook mirror
# ---------------------------------------------------------------------------


def test_notebook_mirrors_subtitle_timing():
    nb = json.loads(
        Path("worker/SIDE-AI-EDITOR-Colab-v2.ipynb").read_text(encoding="utf-8")
    )
    cell3 = "".join(nb["cells"][3]["source"])
    cell7 = "".join(nb["cells"][7]["source"])
    cell8 = "".join(nb["cells"][8]["source"])
    for needle in (
        "def sanitize_timed_words(",
        "def refine_word_onsets(",
        "def load_wav_envelope(",
        "sanitize_timed_words(_timed_indexed)",
        "refine_word_onsets(_timed_clean, _envelope)",
        '"subtitle_timing": subtitle_timing',
        "chunk_confidence = _word_confidence(chunk)",
    ):
        assert needle in cell3, needle
    assert '"subtitle_timing": globals().get("subtitle_timing")' in cell7
    assert 'seg_words[i - 1]["end_sec"]' in cell8
    # The old manufactured-duration normalization is gone.
    assert 'w["end_sec"] = max(w["end_sec"], w["start_sec"] + 0.01)' not in cell3
