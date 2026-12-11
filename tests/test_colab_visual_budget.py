"""Visual-token budget and OOM retry (live jobs mxj7wt88/mxj8j1k4).

Qwen3 bnb-4bit prefill at 5x960x540 + 5x960x216 HUD crops allocated
14.20 GiB on a 14.56 GiB T4 and OOM'd. Compact default must cut
visual tokens enough to project peak below 13.5 GiB, standard must
restore the old geometry, and a CUDA OOM must retry the slice once
at the reduced profile with provenance, never silently.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from PIL import Image

from worker.colab_pipeline import (
    DEFAULT_VISUAL_PROFILE,
    FRAME_H,
    FRAME_W,
    GPU_PEAK_TARGET_GIB,
    HUD_H,
    HUD_W,
    build_qwen_user_prompt,
    build_slice_messages,
    estimate_qwen_memory_budget,
    estimate_visual_tokens,
    frame_outputs,
    is_cuda_oom,
    resolve_visual_profile,
    run_with_oom_retry,
    select_visual_inputs,
    slice_results_from_qwen_raw,
    visual_config_record,
)

NOTEBOOK = Path("worker/SIDE-AI-EDITOR-Colab-v2.ipynb")
PIPELINE = Path("worker/colab_pipeline.py")


class _FakeCudaOom(RuntimeError):
    pass


_FakeCudaOom.__name__ = "OutOfMemoryError"


def test_compact_is_default_and_cuts_visual_tokens() -> None:
    assert DEFAULT_VISUAL_PROFILE == "compact"
    assert (FRAME_W, FRAME_H, HUD_W, HUD_H) == (768, 432, 768, 160)
    compact = resolve_visual_profile()
    standard = resolve_visual_profile("standard")
    reduced = resolve_visual_profile("reduced")
    # Qwen3 grid: patch 16, merge 2.
    assert estimate_visual_tokens(standard, 5, 16) == 3600
    assert estimate_visual_tokens(compact, 5, 16) == 2280
    assert estimate_visual_tokens(reduced, 5, 16) == 660
    budget = estimate_qwen_memory_budget(compact, 5, 16)
    assert budget["visual_tokens_removed"] == 1320
    assert budget["projected_peak_gib"] < GPU_PEAK_TARGET_GIB
    assert budget["capacity_gib"] == 14.56
    assert budget["transient_peak_stage"] == "first_slice_main_generate_prefill"


def test_visual_profile_allowlist_fails_closed() -> None:
    with pytest.raises(ValueError):
        resolve_visual_profile("huge")


def test_frame_outputs_profiles() -> None:
    img = Image.new("RGB", (1920, 1080), (0, 0, 255))
    full, hud = frame_outputs(img)
    assert full.size == (768, 432)
    assert hud.size == (768, 160)
    full, hud = frame_outputs(img, resolve_visual_profile("standard"))
    assert full.size == (960, 540)
    assert hud.size == (960, 216)


def test_select_visual_inputs_reduced_drops_hud_and_frames() -> None:
    frames = [Image.new("RGB", (768, 432)) for _ in range(5)]
    hud = [Image.new("RGB", (768, 160)) for _ in range(5)]
    times = [18.0, 54.0, 90.0, 126.0, 162.0]
    sel_frames, sel_hud, sel_times = select_visual_inputs(
        frames, hud, times, resolve_visual_profile("reduced")
    )
    assert [f.size for f in sel_frames] == [(640, 352)] * 3
    assert sel_hud == []
    assert sel_times == [18.0, 90.0, 162.0]


def test_messages_and_prompt_without_hud_crops() -> None:
    reduced = resolve_visual_profile("reduced")
    frames = [Image.new("RGB", (640, 352)) for _ in range(3)]
    prompt = build_qwen_user_prompt(
        0.0, 180.0, 411.3, [30.0, 90.0, 150.0], "[0-8] halo", hud_crops=False
    )
    assert "tanpa crop HUD" in prompt
    messages = build_slice_messages(
        "sys", frames, [], [30.0, 90.0, 150.0], prompt, reduced
    )
    images = [
        part
        for part in messages[1]["content"]
        if isinstance(part, dict) and part.get("type") == "image"
    ]
    assert len(images) == 3


def test_oom_retry_once_with_loud_callback() -> None:
    calls = []
    oom_seen = []

    def primary():
        calls.append("primary")
        raise _FakeCudaOom("CUDA out of memory. Tried to allocate 128.00 MiB.")

    def reduced():
        calls.append("reduced")
        return "ok"

    result, retried = run_with_oom_retry(
        primary, reduced, on_oom=lambda exc: oom_seen.append(str(exc))
    )
    assert (result, retried) == ("ok", True)
    assert calls == ["primary", "reduced"]
    assert len(oom_seen) == 1


def test_oom_retry_second_failure_propagates() -> None:
    def boom():
        raise _FakeCudaOom("CUDA out of memory")

    with pytest.raises(RuntimeError):
        run_with_oom_retry(boom, boom)


def test_non_oom_error_never_retries() -> None:
    def bad():
        raise ValueError("bad json")

    with pytest.raises(ValueError):
        run_with_oom_retry(bad, lambda: "ok")
    assert is_cuda_oom(_FakeCudaOom("CUDA out of memory"))
    assert not is_cuda_oom(ValueError("capacity unavailable"))


def test_visual_provenance_record_and_checkpoint_roundtrip() -> None:
    record = visual_config_record(
        resolve_visual_profile("reduced"),
        5,
        16,
        requested_profile="compact",
        oom_retry=True,
    )
    assert record == {
        "profile": "reduced",
        "requested_profile": "compact",
        "frame_count": 3,
        "frame_width": 640,
        "frame_height": 352,
        "hud_crop_count": 0,
        "hud_width": 0,
        "hud_height": 0,
        "estimated_visual_tokens": 660,
        "oom_retry": True,
    }
    restored = slice_results_from_qwen_raw(
        {
            "slices": [
                {
                    "slice_index": 0,
                    "slice_start_sec": 0.0,
                    "slice_end_sec": 180.0,
                    "raw": "{}",
                    "parsed": {},
                    "hook_text": "",
                    "frame_times_sec": [30.0, 90.0, 150.0],
                    "timings_sec": {"visual_oom_retry": True},
                    "visual_config": record,
                }
            ]
        }
    )
    assert restored[0]["visual_config"] == record


def test_pipeline_and_notebook_mirror_visual_budget() -> None:
    source = PIPELINE.read_text(encoding="utf-8")
    for needle in (
        '"compact"',
        '"standard"',
        '"reduced"',
        "run_with_oom_retry",
        "visual_oom_retry",
        "--visual-profile",
        "SIDE_VISUAL_PROFILE",
    ):
        assert needle in source
    nb = json.loads(NOTEBOOK.read_text(encoding="utf-8"))
    notebook = "\n".join("".join(cell.get("source", [])) for cell in nb["cells"])
    for needle in (
        "VISUAL_PROFILE",
        "768",
        "160",
        "_run_with_oom_retry",
        "visual_oom_retry",
        "visual_config",
    ):
        assert needle in notebook
