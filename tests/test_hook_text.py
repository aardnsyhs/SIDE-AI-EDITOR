"""End-to-end unit tests for the 1.5s prepended hook segment (hook_text)."""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path

from scripts.intelligence.library_manager import TECH_01_HOOK_WINDOW_SEC
from scripts.typography_utils import create_ass_subtitle_file
from worker.colab_pipeline import HOOK_MAX_WORDS, draft_hook_text, normalize_hook_text
from worker.import_colab_transcript import build_review_state
from worker.merge_colab_candidates import shift_candidate


def _sample_candidate(hook_text: str | None = "UDAH SAMA-SAMA SUKA TAPI NGGAK ADA KEPASTIAN?") -> dict:
    cand = {
        "candidate_id": "colab-slice_001-001",
        "scenario": "CONFRONTATION",
        "ranking_score": 0.85,
        "confidence": 0.85,
        "concordance": "AUDIO_ONLY",
        "core_start_sec": 0.5,
        "core_end_sec": 28.0,
        "window_start_sec": 0.0,
        "window_end_sec": 30.0,
        "window_duration_sec": 30.0,
        "suggested_trim_in_sec": 0.5,
        "suggested_trim_out_sec": 28.0,
        "suggested_crop_offset_x": 0.5,
        "speech_segments": [
            {
                "start_sec": 0.5,
                "end_sec": 2.5,
                "text": "Udah sama sama suka tapi nggak ada kepastian",
                "words": [
                    {"word": "Udah", "start_sec": 0.5, "end_sec": 0.9},
                    {"word": "sama", "start_sec": 1.0, "end_sec": 1.4},
                    {"word": "suka", "start_sec": 1.5, "end_sec": 2.4},
                ],
            }
        ],
        "provenance": {"source": "colab-plane1-v2", "worker_commit": "8306fc7"},
    }
    if hook_text is not None:
        cand["hook_text"] = hook_text
    return cand


def test_qwen_prompt_drafts_hook_text_mocked() -> None:
    captured_prompts: list[str] = []
    captured_messages: list = []

    def fake_generate(messages, max_new_tokens=64):
        captured_messages.append(messages)
        captured_prompts.append(messages[1]["content"][-1]["text"])
        return '"UDAH SAMA-SAMA SUKA TAPI NGGAK ADA KEPASTIAN?"\n'

    hook = draft_hook_text(
        "Udah sama-sama suka tapi nggak ada kepastian.",
        "Dua karakter berdebat di pinggir jalan malam hari.",
        fake_generate,
    )
    assert captured_prompts
    assert "1,5 detik" in captured_prompts[0]
    # Text only: no frame rides along with the hook generate.
    assert all(
        part.get("type") != "image"
        for msg in captured_messages[0]
        for part in msg["content"]
    )
    assert hook == "UDAH SAMA-SAMA SUKA TAPI NGGAK ADA KEPASTIAN?"
    assert len(hook.split()) <= HOOK_MAX_WORDS

    long_hook = normalize_hook_text(" ".join(f"w{i}" for i in range(15)))
    assert len(long_hook.split()) == HOOK_MAX_WORDS

    # Notebook hook persistence stays in sync (cell 6 writes qwen_raw).
    nb = json.loads(Path("worker/SIDE-AI-EDITOR-Colab-v2.ipynb").read_text(encoding="utf-8"))
    cell6_src = "".join(nb["cells"][6]["source"])
    assert '"hook_text": hook_text' in cell6_src
    assert "frames[nearest]" not in cell6_src
    assert '{"type": "image", "image": frame}' not in cell6_src


def test_merge_preserves_hook_text_verbatim() -> None:
    cand = _sample_candidate("KENAPA DIA KABUR PAS POLISI DATANG?")
    shifted = shift_candidate(cand, offset=180.0, job_id="vod_subslice_180s_002")
    assert shifted["hook_text"] == "KENAPA DIA KABUR PAS POLISI DATANG?"
    assert shifted["core_start_sec"] == 180.5


def test_importer_carries_hook_text_present_and_missing() -> None:
    cand_with = _sample_candidate("KENAPA BARU BILANG SEKARANG?")
    cand_missing = _sample_candidate(hook_text=None)
    cand_missing["candidate_id"] = "colab-slice_002-001"
    merged = {"vod_id": "vod_1", "job_id": "job_vod_1_abc"}
    cards_by_id = {
        "colab-slice_001-001": [],
        "colab-slice_002-001": [],
    }
    state, created, updated, _warnings = build_review_state(
        existing=None,
        candidates=[cand_with, cand_missing],
        cards_by_id=cards_by_id,
        merged=merged,
        job_id="job_vod_1_abc",
        imported_at="2026-12-09T00:00:00Z",
    )
    assert created == 2
    assert updated == 0
    assert state["candidates"]["colab-slice_001-001"]["hook_text"] == "KENAPA BARU BILANG SEKARANG?"
    assert state["candidates"]["colab-slice_002-001"]["hook_text"] == ""


def test_ass_hook_segment_shifts_captions_no_suppression() -> None:
    cards = [
        {"startFrame": 15, "endFrame": 80, "text": "EARLY CARD"},
        {"startFrame": 90, "endFrame": 180, "text": "LATE CARD"},
    ]
    with tempfile.TemporaryDirectory() as tmp:
        ass_with_hook = os.path.join(tmp, "with_hook.ass")
        create_ass_subtitle_file(
            cards,
            "[ SIDE ] • oX",
            10.0,
            ass_with_hook,
            hook_text="UDAH SAMA-SAMA SUKA TAPI NGGAK ADA KEPASTIAN?",
            hook_duration_sec=TECH_01_HOOK_WINDOW_SEC,
        )
        content = Path(ass_with_hook).read_text(encoding="utf-8")

        sub_line = next(ln for ln in content.splitlines() if ln.startswith("Style: Subtitle,"))
        hook_line = next(ln for ln in content.splitlines() if ln.startswith("Style: Hook,"))
        sub_size = float(sub_line.split(",")[2])
        hook_fields = hook_line.split(",")
        hook_size = float(hook_fields[2])
        assert hook_size > sub_size
        assert hook_fields[3] == "&H00FFFFFF"  # white primary
        assert hook_fields[5] == "&HFF000000"  # outline color transparent
        assert hook_fields[16] == "0"          # no outline width
        assert hook_fields[17] == "2"          # soft shadow depth
        assert hook_fields[7] == "-1"          # bold
        assert hook_fields[18] == "5"          # centered mid-frame alignment

        hook_dialogues = [ln for ln in content.splitlines() if ",Hook,," in ln]
        assert 1 <= len(hook_dialogues) <= 3
        assert all(",0:00:00.00,0:00:01.50,Hook," in ln for ln in hook_dialogues)
        # No persistent headline after the hook segment.
        assert "Headline" not in content

        # The hook is prepended, not overlaid: no card is suppressed, and
        # clip-relative cards shift +1.5s (early 0.25s -> 1.75s, late
        # 1.5s -> 3.0s). Watermark covers hook + clip (11.5s).
        assert "Dialogue: 1,0:00:01.75,0:00:02.83,Subtitle" in content
        assert "EARLY CARD" in content
        assert "Dialogue: 1,0:00:03.00,0:00:04.50,Subtitle" in content
        assert "LATE CARD" in content
        assert "Dialogue: 0,0:00:00.00,0:00:11.50,Watermark" in content

        # Without hook_text, cards stay clip-relative and unshifted
        ass_no_hook = os.path.join(tmp, "no_hook.ass")
        create_ass_subtitle_file(cards, "[ SIDE ] • oX", 10.0, ass_no_hook, hook_text="")
        no_hook_content = Path(ass_no_hook).read_text(encoding="utf-8")
        assert "EARLY CARD" in no_hook_content
        assert "LATE CARD" in no_hook_content
        assert ",Hook,," not in no_hook_content
