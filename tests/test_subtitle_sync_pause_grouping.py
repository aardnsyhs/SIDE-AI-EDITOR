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


# --- Card end cap across silence + preview/export parity (2026-12-11) ---
# Live defect: "ITU BERAPA YA? TERIMA KASIH," stayed ~20s across
# silence, then ~11s had no captions; export subtitles also differed
# from preview subtitles. Expected values mirror the JS tests in
# tests/electron/subtitle_sync_pause_grouping.test.js exactly.


def test_segment_final_word_absorbing_silence_does_not_stick_card():
    cards = importer.build_subtitle_cards(
        [
            _segment(
                [
                    ("itu", 10.0, 10.2),
                    ("berapa", 10.2, 10.55),
                    ("ya", 10.55, 10.75),
                    ("terima", 10.75, 11.05),
                    # DTW absorbed the following silence into the
                    # segment-final word; no next word exists for the
                    # pause-break grouping to see.
                    ("kasih", 11.05, 31.05),
                ]
            ),
            _segment(
                [("lanjut", 42.0, 42.3), ("lagi", 42.3, 42.55), ("bro", 42.55, 42.8)]
            ),
        ]
    )
    assert cards[0]["end_sec"] == 11.85
    assert cards[0]["words"][4]["end_sec"] == 11.85
    assert cards[1]["start_sec"] == 42.0


def test_wordless_segment_with_silence_tail_caps_card_duration():
    cards = importer.build_subtitle_cards(
        [
            {
                "start_sec": 10.0,
                "end_sec": 35.0,
                "text": "itu berapa ya terima kasih",
            }
        ]
    )
    assert len(cards) == 1
    assert cards[0]["end_sec"] == 15.0
    # Interpolated words stay inside the capped card.
    assert cards[0]["words"][-1]["end_sec"] == 15.0


def _legacy_stuck_card():
    return {
        "id": "sub-1",
        "start_sec": 110.0,
        "end_sec": 131.0,
        "text": "itu berapa ya terima kasih",
        "source": "ai",
        "emphasis_words": ["KASIH"],
        "words": [
            {"word": "itu", "start_sec": 110.0, "end_sec": 110.2},
            {"word": "berapa", "start_sec": 110.2, "end_sec": 110.55},
            {"word": "ya", "start_sec": 110.55, "end_sec": 110.75},
            {"word": "terima", "start_sec": 110.75, "end_sec": 111.05},
            {
                "word": "kasih",
                "start_sec": 111.05,
                "end_sec": 111.4,
                "emphasis": True,
            },
        ],
    }


def test_legacy_card_caps_at_last_word_plus_hold():
    legacy = _legacy_stuck_card()
    assert importer.card_display_end_sec(legacy) == 111.65
    display = importer.normalize_subtitle_cards_for_display([legacy])
    # Display end carries the +0.15s Whisper bias correction.
    assert display[0]["end_sec"] == 111.8
    assert display[0]["text"] == "ITU BERAPA YA TERIMA KASIH"


def test_legacy_card_spanning_internal_pause_splits():
    legacy = {
        "id": "sub-1",
        "start_sec": 10.0,
        "end_sec": 31.0,
        "text": "bang tunggu dulu itu mobil",
        "source": "ai",
        "words": [
            {"word": "bang", "start_sec": 10.0, "end_sec": 10.22},
            {"word": "tunggu", "start_sec": 10.22, "end_sec": 10.48},
            {"word": "dulu", "start_sec": 10.48, "end_sec": 10.7},
            {"word": "itu", "start_sec": 30.0, "end_sec": 30.2},
            {"word": "mobil", "start_sec": 30.2, "end_sec": 30.5},
        ],
    }
    display = importer.normalize_subtitle_cards_for_display([legacy])
    assert [
        (c["id"], c["start_sec"], c["end_sec"], c["text"]) for c in display
    ] == [
        # +0.15s Whisper bias correction on the display sequence.
        ("sub-1", 10.15, 11.1, "BANG TUNGGU DULU"),
        ("sub-1-p2", 30.15, 30.9, "ITU MOBIL"),
    ]


def test_edited_text_drops_stale_words_and_manual_untouched():
    edited = {
        "id": "sub-1",
        "start_sec": 10.0,
        "end_sec": 11.4,
        "text": "teks hasil edit final",
        "source": "ai",
        "words": [
            {"word": "itu", "start_sec": 10.0, "end_sec": 10.2},
            {"word": "berapa", "start_sec": 10.2, "end_sec": 10.55},
            {"word": "ya", "start_sec": 10.55, "end_sec": 10.75},
        ],
    }
    manual = {
        "id": "sub-manual-1",
        "start_sec": 118.0,
        "end_sec": 122.0,
        "text": "sirine keras",
        "source": "manual",
    }
    display = importer.normalize_subtitle_cards_for_display([edited, manual])
    assert "words" not in display[0]
    assert display[0]["text"] == "TEKS HASIL EDIT FINAL"
    assert display[1]["end_sec"] == 122.0


def _ass_subtitle_events(ass_text):
    """Parse (start, end, plain_text) for Subtitle Dialogue events."""
    import re

    events = []
    for line in ass_text.splitlines():
        if not line.startswith("Dialogue:"):
            continue
        fields = line.split(",", 9)
        if len(fields) < 10 or fields[3] != "Subtitle":
            continue

        def _sec(stamp):
            h, m, s = stamp.split(":")
            return int(h) * 3600 + int(m) * 60 + float(s)

        plain = re.sub(r"\{[^}]*\}", "", fields[9]).strip()
        events.append((_sec(fields[1]), _sec(fields[2]), plain))
    return events


def test_ass_events_match_display_sequence_and_hook_shift(tmp_path):
    """Same input -> same card sequence/timings in preview data and ASS.

    The handoff sequence is the canonical display sequence shifted to
    clip-relative seconds (what projectSubtitleCardsForHandoff emits);
    the ASS builder must render exactly those cards, with no event
    spanning the silence after the capped card. A prepended hook is a
    pure +hookDuration shift of the same sequence, with no card
    suppressed for starting inside the old hook window.
    """
    from scripts import typography_utils

    stored = [
        _legacy_stuck_card(),
        {
            "id": "sub-2",
            "start_sec": 115.0,
            "end_sec": 116.0,
            "text": "lanjut lagi bro",
            "source": "ai",
            "words": [
                {"word": "lanjut", "start_sec": 115.0, "end_sec": 115.3},
                {"word": "lagi", "start_sec": 115.3, "end_sec": 115.55},
                {"word": "bro", "start_sec": 115.55, "end_sec": 115.8},
            ],
        },
    ]
    preview = importer.normalize_subtitle_cards_for_display(stored)
    clip_cards = importer.shift_subtitle_cards(preview, -110.0)
    for card in clip_cards:
        card["startFrame"] = round(card["start_sec"] * 60)
        card["endFrame"] = round(card["end_sec"] * 60)
        for i, w in enumerate(card.get("words") or []):
            w["token_index"] = i

    resolved = typography_utils.resolve_subtitle_cards(
        {"subtitle_cards": clip_cards}, 110.0, 125.0
    )
    assert [c["text"] for c in resolved] == [c["text"] for c in preview]
    assert [(c["startFrame"], c["endFrame"]) for c in resolved] == [
        (c["startFrame"], c["endFrame"]) for c in clip_cards
    ]

    ass_path = tmp_path / "parity.ass"
    typography_utils.create_ass_subtitle_file(
        resolved, "[ SIDE ] • oX", 15.0, str(ass_path), hook_text=""
    )
    events = _ass_subtitle_events(ass_path.read_text(encoding="utf-8"))
    assert events, "expected subtitle events"
    # Every event text is a preview card verbatim or one wrapped line
    # of it (60px caption wraps long cards; preview wraps identically
    # at the same max width).
    preview_texts = {c["text"] for c in preview}
    for _, _, text in events:
        assert any(text == t or text in t for t in preview_texts), text
    # Card 1 spans exactly its capped window (frame-quantized); the
    # silence between its end and card 2 has no subtitle event.
    card1 = [e for e in events if e[0] < clip_cards[1]["start_sec"] - 0.02]
    # Card 1 stored start was clip 0; display adds the +0.15s bias.
    assert min(e[0] for e in card1) == 0.15
    assert abs(max(e[1] for e in card1) - clip_cards[0]["end_sec"]) <= 0.02
    assert not any(
        clip_cards[0]["end_sec"] + 0.02 < start < clip_cards[1]["start_sec"] - 0.02
        for start, _, _ in events
    )

    # Hook prepend: shift by 1.5s; the card that started near clip 0
    # (inside the old hook window) survives at 1.65s, unsuppressed.
    shifted = importer.shift_subtitle_cards(clip_cards, 1.5)
    resolved_shifted = typography_utils.resolve_subtitle_cards(
        {"subtitle_cards": shifted}, 110.0, 126.5
    )
    ass_shifted = tmp_path / "parity_hook.ass"
    typography_utils.create_ass_subtitle_file(
        resolved_shifted,
        "[ SIDE ] • oX",
        16.5,
        str(ass_shifted),
        hook_text="",
    )
    shifted_events = _ass_subtitle_events(
        ass_shifted.read_text(encoding="utf-8")
    )
    for _, _, text in shifted_events:
        assert any(text == t or text in t for t in preview_texts), text
    assert min(start for start, _, _ in shifted_events) == 1.65


def test_ai_cards_shift_by_whisper_bias_manual_untouched() -> None:
    # Mirror of the JS bias correction: FA-Bench measured Whisper
    # boundaries ~150ms early, so AI display cards/words shift +0.15s;
    # manual timing is authoritative and never shifts.
    importer = _load_importer()
    display = importer.normalize_subtitle_cards_for_display(
        [
            {
                "id": "sub-1",
                "start_sec": 10.0,
                "end_sec": 11.0,
                "text": "halo dunia",
                "source": "ai",
                "words": [
                    {"word": "halo", "start_sec": 10.0, "end_sec": 10.4},
                    {"word": "dunia", "start_sec": 10.4, "end_sec": 10.9},
                ],
            },
            {
                "id": "sub-2",
                "start_sec": 12.0,
                "end_sec": 13.0,
                "text": "manual edit",
                "source": "manual",
            },
        ]
    )
    assert display[0]["start_sec"] == 10.15
    assert display[0]["words"][0]["start_sec"] == 10.15
    assert display[0]["words"][1]["start_sec"] == 10.55
    assert display[1]["start_sec"] == 12.0
