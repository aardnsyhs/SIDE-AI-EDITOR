"""Unit tests for the Qwen3-VL-8B experiment swap (branch qwen3-vl-8b).

The pipeline keeps every 2.5-era behavior (prompts, max_new_tokens=1200,
repetition_penalty=1.15, JSON repair, hook drafting, 5 frames + HUD crops,
Whisper path, chunked upload, heartbeat) and changes only what the new
model strictly requires:
- loader class Qwen3VLForConditionalGeneration (verified in transformers
  4.57.1; the guessed name Qwen3_VLForConditionalGeneration does not exist),
- model id Qwen/Qwen3-VL-8B-Instruct,
- qwen-vl-utils 0.0.14 (0.0.11 has no image_patch_size parameter),
- process_vision_info(..., image_patch_size=16): Qwen3-VL patch_size is 16,
  so images must land on multiples of 32, not 28,
- processor(..., do_resize=False): qwen-vl-utils already resized.

No existing Qwen2.5-VL test was deleted or rewritten: the 2.5 path is
covered by the unchanged suites (JSON repair, hook text, frame fallback,
heartbeat, import transcript), which must keep passing on this branch.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from PIL import Image

from worker.colab_pipeline import (
    FRAME_H,
    FRAME_W,
    HOOK_MAX_WORDS,
    N_FRAMES,
    PINNED_PACKAGES,
    VLM_IMAGE_PATCH_SIZE,
    VLM_MODEL_ID,
    build_vlm_inputs,
    frame_outputs,
    load_vlm_model,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
PIPELINE_PATH = REPO_ROOT / "worker" / "colab_pipeline.py"
NOTEBOOK_PATH = REPO_ROOT / "worker" / "SIDE-AI-EDITOR-Colab-v2.ipynb"


def _pipeline_source() -> str:
    return PIPELINE_PATH.read_text(encoding="utf-8")


def _notebook_cells() -> list[str]:
    nb = json.loads(NOTEBOOK_PATH.read_text(encoding="utf-8"))
    return ["".join(cell["source"]) for cell in nb["cells"]]


# ---------------------------------------------------------------------------
# Constants and pins
# ---------------------------------------------------------------------------


def test_vlm_constants() -> None:
    assert VLM_MODEL_ID == "Qwen/Qwen3-VL-8B-Instruct"
    assert VLM_IMAGE_PATCH_SIZE == 16  # patch 16 * merge 2 = grid factor 32


def test_pinned_packages_bump_qwen_vl_utils_only() -> None:
    assert "transformers==4.57.1" in PINNED_PACKAGES  # unchanged, satisfies >= 4.57
    assert "qwen-vl-utils==0.0.14" in PINNED_PACKAGES
    assert "qwen-vl-utils==0.0.11" not in PINNED_PACKAGES
    assert "accelerate==1.10.0" in PINNED_PACKAGES
    assert "bitsandbytes==0.48.0" in PINNED_PACKAGES
    assert "opencv-python-headless==4.10.0.84" in PINNED_PACKAGES


# ---------------------------------------------------------------------------
# Mocked loader: model id, loader class, 4-bit config
# ---------------------------------------------------------------------------


def test_load_vlm_model_uses_qwen3_id_and_4bit_config() -> None:
    calls: list[dict] = []

    class _FakeLoader:
        @classmethod
        def from_pretrained(cls, model_id, **kwargs):
            calls.append({"model_id": model_id, **kwargs})
            return "fake-vlm-model"

    fake_bnb = object()
    assert load_vlm_model(_FakeLoader, fake_bnb) == "fake-vlm-model"
    assert len(calls) == 1
    assert calls[0]["model_id"] == "Qwen/Qwen3-VL-8B-Instruct"
    assert calls[0]["quantization_config"] is fake_bnb
    assert calls[0]["device_map"] == "auto"


def test_pipeline_source_uses_qwen3_loader_class() -> None:
    src = _pipeline_source()
    assert "Qwen3VLForConditionalGeneration" in src
    assert "Qwen2_5_VLForConditionalGeneration" not in src
    assert "Qwen3_VLForConditionalGeneration" not in src
    assert "Qwen/Qwen2.5-VL-7B-Instruct" not in src
    assert "load_vlm_model(Qwen3VLForConditionalGeneration, bnb_config)" in src
    assert "AutoProcessor.from_pretrained(VLM_MODEL_ID)" in src


def test_four_bit_config_unchanged() -> None:
    src = _pipeline_source()
    assert "load_in_4bit=True" in src
    assert "bnb_4bit_compute_dtype=torch.float16" in src
    assert "bnb_4bit_use_double_quant=True" in src


def test_generation_settings_unchanged() -> None:
    src = _pipeline_source()
    assert "max_new_tokens=1200" in src
    assert "repetition_penalty=1.15" in src
    assert "Extracting keyframes and running Qwen3-VL-8B-Instruct..." in src


# ---------------------------------------------------------------------------
# Mocked input building: 32-grid preprocessing, no double resize
# ---------------------------------------------------------------------------


class _FakeProcessor:
    def __init__(self) -> None:
        self.template_calls: list[dict] = []
        self.calls: list[dict] = []

    def apply_chat_template(self, messages, tokenize=False, add_generation_prompt=True):
        self.template_calls.append(
            {
                "messages": messages,
                "tokenize": tokenize,
                "add_generation_prompt": add_generation_prompt,
            }
        )
        return "TEMPLATE"

    def __call__(self, **kwargs):
        self.calls.append(kwargs)
        return "fake-batch"


def test_build_vlm_inputs_passes_patch_size_16_and_no_resize() -> None:
    vision_calls: list[dict] = []

    def _fake_process_vision_info(messages, image_patch_size):
        vision_calls.append({"messages": messages, "image_patch_size": image_patch_size})
        return ["fake-image"], None

    processor = _FakeProcessor()
    messages = [{"role": "user", "content": [{"type": "text", "text": "hi"}]}]
    assert build_vlm_inputs(processor, _fake_process_vision_info, messages) == "fake-batch"

    assert len(vision_calls) == 1
    assert vision_calls[0]["image_patch_size"] == 16
    assert processor.template_calls[0]["tokenize"] is False
    assert processor.template_calls[0]["add_generation_prompt"] is True

    assert len(processor.calls) == 1
    call = processor.calls[0]
    assert call["text"] == ["TEMPLATE"]
    assert call["images"] == ["fake-image"]
    assert call["videos"] is None
    assert call["padding"] is True
    assert call["return_tensors"] == "pt"
    assert call["do_resize"] is False


def test_old_qwen_vl_utils_without_patch_size_param_would_fail() -> None:
    """qwen-vl-utils 0.0.11 has no image_patch_size parameter, so the
    pinned 0.0.14 is required: a 0.0.11-style callable raises TypeError."""

    def _old_process_vision_info(messages):
        return [], None

    with pytest.raises(TypeError):
        build_vlm_inputs(_FakeProcessor(), _old_process_vision_info, [])


# ---------------------------------------------------------------------------
# Real grid check (runs only where qwen-vl-utils is installed)
# ---------------------------------------------------------------------------


def test_real_vision_resize_lands_on_multiples_of_32() -> None:
    qwen_vl_utils = pytest.importorskip("qwen_vl_utils")
    img = Image.new("RGB", (1920, 1080), (10, 20, 30))
    full, hud = frame_outputs(img)
    assert full.size == (FRAME_W, FRAME_H)
    assert hud.size == (FRAME_W, int(FRAME_H * 0.40))

    msgs = [
        {
            "role": "user",
            "content": [
                {"type": "image", "image": full},
                {"type": "image", "image": hud},
                {"type": "text", "text": "hi"},
            ],
        }
    ]
    imgs16, _ = qwen_vl_utils.process_vision_info(msgs, image_patch_size=16)
    assert [im.size for im in imgs16] == [(960, 544), (960, 224)]
    assert all(w % 32 == 0 and h % 32 == 0 for im in imgs16 for w, h in [im.size])

    # The old default (patch 14, factor 28) does NOT land on 32: this is
    # why the parameter change is required, not cosmetic.
    imgs14, _ = qwen_vl_utils.process_vision_info(msgs)
    assert [im.size for im in imgs14] == [(952, 532), (952, 224)]
    assert not all(w % 32 == 0 and h % 32 == 0 for im in imgs14 for w, h in [im.size])


# ---------------------------------------------------------------------------
# Notebook stays in sync with the pipeline
# ---------------------------------------------------------------------------


def test_notebook_synced_with_qwen3_swap() -> None:
    cells = _notebook_cells()
    assert "Qwen2.5" not in "".join(cells)
    assert "Qwen2_5" not in "".join(cells)
    assert "qwen-vl-utils==0.0.11" not in "".join(cells)

    assert "Qwen/Qwen3-VL-8B-Instruct" in cells[0]  # markdown overview
    assert "qwen-vl-utils==0.0.14" in cells[2]  # install cell
    assert "transformers==4.57.1" in cells[2]  # unchanged

    cell5 = cells[5]
    assert "Qwen3VLForConditionalGeneration" in cell5
    assert '"Qwen/Qwen3-VL-8B-Instruct"' in cell5
    assert "process_vision_info(messages, image_patch_size=16)" in cell5
    assert "do_resize=False" in cell5
    assert "max_new_tokens=1200" in cell5
    assert "repetition_penalty=1.15" in cell5

    cell6 = cells[6]
    assert "process_vision_info(retry_msgs, image_patch_size=16)" in cell6
    assert "do_resize=False" in cell6
    assert '"model": "Qwen/Qwen3-VL-8B-Instruct"' in cell6

    cell7 = cells[7]
    assert '"vlm_model": "Qwen/Qwen3-VL-8B-Instruct"' in cell7


# ---------------------------------------------------------------------------
# 2.5-era behavior preserved (nothing else changed)
# ---------------------------------------------------------------------------


def test_unchanged_pipeline_invariants() -> None:
    assert N_FRAMES == 5
    assert (FRAME_W, FRAME_H) == (960, 540)
    assert HOOK_MAX_WORDS == 10
    src = _pipeline_source()
    assert "Kamu adalah editor TikTok/Shorts @side.ox" in src  # system prompt
    assert "repair_and_parse_qwen_json(raw_output, retry_fn=_retry_qwen_json)" in src
    assert "draft_hook_text(transkrip_penuh" in src
    assert "openai/whisper-large-v3-turbo" in src
