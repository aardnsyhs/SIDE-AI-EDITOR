"""Regression tests: subtitle cards must not span a speech pause.

Bug (job mxir1tlx): subtitles appeared ahead of the streamer's voice.
Card construction grouped timed words by fixed count (target 4) inside a
Whisper segment, and segments only split at gaps > 1.0s. A shorter pause
therefore stayed inside one card: post-pause words were displayed on a
card that activated at the pre-pause words, readable up to a
pause-length before they were spoken (1.45s in the fixture below).

Fix: pause-aware grouping in worker/import_colab_transcript.py, mirrored
in shared/subtitleUtils.js (see tests/subtitle-sync-pause-grouping.test.js).
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
IMPORTER_PATH = REPO_ROOT / "worker" / "import_colab_transcript.py"


def _load_importer():
    spec = importlib.util.spec_from_file_location("import_colab_transcript", IMPORTER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


importer = _load_importer()

# Fast RP dialogue with a 0.75s pause after "dulu" (10.70 -> 11.45).
WORDS = [
    ("bang", 10.00, 10.22),
    ("tunggu", 10.22, 10.48),
    ("dulu", 10.48, 10.70),
    ("itu", 11.45, 11.62),
    ("mobil", 11.62, 11.90),
    ("siapa", 11.90, 12.18),
    ("woi", 12.18, 12.40),
    ("gas", 12.40, 12.60),
    ("terus", 12.60, 12.88),
    ("jangan", 12.88, 13.14),
    ("berhenti", 13.14, 13.52),
]


def _segment(words):
    return {
        "start_sec": words[0][1],
        "end_sec": words[-1][2],
        "text": " ".join(w for w, _, _ in words),
        "words": [
            {"word": w, "start_sec": s, "end_sec": e} for w, s, e in words
        ],
    }


def test_card_does_not_span_pause_gap():
    cards = importer.build_subtitle_cards([_segment(WORDS)])
    assert [c["text"] for c in cards] == [
        "bang tunggu dulu",
        "itu mobil siapa woi",
        "gas terus jangan berhenti",
    ]
    # Post-pause card activates exactly when its first word is spoken,
    # not at the pre-pause words (was 10.00, showing "itu" 1.45s early).
    assert cards[1]["start_sec"] == 11.45
    # Nothing is displayed during the pause itself.
    assert cards[0]["end_sec"] == 10.70


def test_card_does_not_span_pause_absorbed_into_word_duration():
    # Contiguous DTW timings: the pause is absorbed into "dulu", whose
    # end stretches to the next word's start (duration 0.97s).
    words = [
        (w, s, 11.45 if w == "dulu" else e) for w, s, e in WORDS
    ]
    cards = importer.build_subtitle_cards([_segment(words)])
    assert cards[0]["text"] == "bang tunggu dulu"
    assert cards[1]["text"] == "itu mobil siapa woi"
    assert cards[1]["start_sec"] == 11.45


def test_card_start_equals_first_word_start_no_lead():
    cards = importer.build_subtitle_cards([_segment(WORDS)])
    for card in cards:
        assert card["start_sec"] == card["words"][0]["start_sec"]


def test_short_phrase_before_pause_stays_small_card():
    words = [
        ("woi", 20.00, 20.20),
        ("bang", 20.20, 20.45),
        # 0.8s pause
        ("lari", 21.25, 21.50),
        ("cepat", 21.50, 21.80),
        ("sekarang", 21.80, 22.15),
        ("juga", 22.15, 22.40),
    ]
    cards = importer.build_subtitle_cards([_segment(words)])
    assert [c["text"] for c in cards] == ["woi bang", "lari cepat sekarang juga"]
    assert cards[1]["start_sec"] == 21.25


def test_no_pause_grouping_unchanged():
    # Existing behaviour: 9 contiguous words split [4, 5].
    words = [
        ("satu", 5.1, 5.5),
        ("dua", 5.6, 6.0),
        ("tiga", 6.1, 6.5),
        ("empat", 6.6, 7.0),
        ("lima", 7.5, 8.0),
        ("enam", 8.1, 8.5),
        ("tujuh", 8.6, 9.0),
        ("delapan", 9.1, 9.5),
        ("sembilan", 9.6, 10.2),
    ]
    # Note: empat->lima gap is 0.5s, but the phrase break lands on the
    # same boundary as the old count grouping, so cards are identical.
    cards = importer.build_subtitle_cards([_segment(words)])
    assert [len(c["words"]) for c in cards] == [4, 5]
    assert cards[0]["start_sec"] == 5.1
    assert cards[0]["end_sec"] == 7.0
    assert cards[1]["start_sec"] == 7.5
    assert cards[1]["end_sec"] == 10.2


def test_word_exactly_at_absorbed_threshold_does_not_break():
    # 11.0 - 10.2 == 0.8000000000000007 in float; epsilon guards the break.
    words = [("polisi", 10.2, 11.0), ("datang", 11.2, 12.0), ("cepat", 12.2, 13.5)]
    cards = importer.build_subtitle_cards([_segment(words)])
    assert [c["text"] for c in cards] == ["polisi datang cepat"]
