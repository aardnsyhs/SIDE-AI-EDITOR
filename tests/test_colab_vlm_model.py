"""Regression tests for selectable Colab VLM checkpoints.

Default is the pre-quantized static bnb-4bit Qwen3 build; Qwen2.5
stays selectable as the runtime-quantized fallback. Mocks mirror the
real loader/processor call shapes, not invented ones.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location(
    "colab_pipeline_vlm_test", ROOT / "worker/colab_pipeline.py"
)
assert _spec is not None and _spec.loader is not None
pipeline = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pipeline)


def test_default_vlm_is_prequantized_qwen3() -> None:
    config = pipeline.resolve_vlm_model()
    assert config["key"] == "qwen3-vl-8b-bnb-4bit"
    assert config["model_id"] == "unsloth/Qwen3-VL-8B-Instruct-bnb-4bit"
    assert config["loader_class"] == "Qwen3VLForConditionalGeneration"
    assert config["image_patch_size"] == 16
    assert config["prequantized"] is True
    assert config["quantization"] == "bnb-4bit-prequantized"
    assert pipeline.N_FRAMES == 5
    assert pipeline.QWEN_MAX_NEW_TOKENS == 640


def test_fallback_vlm_is_qwen25_runtime_quantized() -> None:
    by_key = pipeline.resolve_vlm_model("qwen2.5-vl-7b")
    by_repo = pipeline.resolve_vlm_model("Qwen/Qwen2.5-VL-7B-Instruct")
    assert by_key == by_repo
    assert by_key["loader_class"] == "Qwen2_5_VLForConditionalGeneration"
    assert by_key["image_patch_size"] == 14
    assert by_key["prequantized"] is False
    assert by_key["quantization"] == "4-bit"


def test_unknown_vlm_selection_fails_closed() -> None:
    with pytest.raises(ValueError, match="--vlm-model must be one of"):
        pipeline.resolve_vlm_model("someone/else-4bit")


class _FakeBitsAndBytesConfig:
    def __init__(self, **kwargs):
        self.kwargs = kwargs


def test_prequantized_load_skips_runtime_quantization() -> None:
    torch = SimpleNamespace(float16="float16")
    kwargs = pipeline.vlm_load_kwargs(
        pipeline.resolve_vlm_model(), torch, _FakeBitsAndBytesConfig
    )
    assert kwargs == {
        "dtype": "float16",
        "device_map": "cuda",
        "attn_implementation": "sdpa",
        "low_cpu_mem_usage": True,
    }


def test_fallback_load_keeps_runtime_quantization() -> None:
    torch = SimpleNamespace(float16="float16")
    kwargs = pipeline.vlm_load_kwargs(
        pipeline.resolve_vlm_model("qwen2.5-vl-7b"),
        torch,
        _FakeBitsAndBytesConfig,
    )
    assert kwargs["dtype"] == "float16"
    assert kwargs["device_map"] == "cuda"
    assert kwargs["attn_implementation"] == "sdpa"
    assert kwargs["low_cpu_mem_usage"] is True
    assert kwargs["quantization_config"].kwargs == {
        "load_in_4bit": True,
        "bnb_4bit_compute_dtype": "float16",
        "bnb_4bit_use_double_quant": True,
    }


class _FakeInputs:
    def to(self, device):
        assert device == "cuda"
        return self


class _FakeProcessor:
    def __init__(self):
        self.calls = []

    def apply_chat_template(self, messages, tokenize=False, add_generation_prompt=True):
        assert tokenize is False
        assert add_generation_prompt is True
        return "prompt"

    def __call__(self, **kwargs):
        self.calls.append(kwargs)
        return _FakeInputs()


@pytest.mark.parametrize(
    ("selection", "patch_size"),
    [("qwen3-vl-8b-bnb-4bit", 16), ("qwen2.5-vl-7b", 14)],
)
def test_build_vlm_inputs_uses_model_grid(selection, patch_size) -> None:
    seen = {}

    def process_vision_info(messages, image_patch_size=None):
        seen["image_patch_size"] = image_patch_size
        return ["image"], []

    processor = _FakeProcessor()
    messages = [{"role": "user", "content": [{"type": "text", "text": "halo"}]}]
    result = pipeline.build_vlm_inputs(
        processor,
        process_vision_info,
        messages,
        pipeline.resolve_vlm_model(selection),
    )
    assert isinstance(result, _FakeInputs)
    assert seen["image_patch_size"] == patch_size
    assert processor.calls == [
        {
            "text": ["prompt"],
            "images": ["image"],
            "videos": [],
            "padding": True,
            "return_tensors": "pt",
            "do_resize": False,
        }
    ]


def test_dependency_pins_and_model_ids_align_across_surfaces() -> None:
    assert "qwen-vl-utils==0.0.14" in pipeline.PINNED_PACKAGES
    assert "transformers==4.57.1" in pipeline.PINNED_PACKAGES
    assert "bitsandbytes==0.48.0" in pipeline.PINNED_PACKAGES

    cli_client = (ROOT / "electron/colab/cliClient.js").read_text(encoding="utf-8")
    assert '"qwen-vl-utils==0.0.14"' in cli_client
    assert "qwen-vl-utils==0.0.11" not in cli_client

    notebook = json.loads(
        (ROOT / "worker/SIDE-AI-EDITOR-Colab-v2.ipynb").read_text(encoding="utf-8")
    )
    notebook_src = "\n".join(
        "".join(cell.get("source", [])) for cell in notebook["cells"]
    )
    assert "qwen-vl-utils==0.0.14" in notebook_src
    assert "qwen-vl-utils==0.0.11" not in notebook_src
    assert 'VLM_MODEL = "qwen3-vl-8b-bnb-4bit"' in notebook_src
    assert "unsloth/Qwen3-VL-8B-Instruct-bnb-4bit" in notebook_src
    assert "Qwen/Qwen2.5-VL-7B-Instruct" in notebook_src
    assert "image_patch_size=VLM_CONFIG" in notebook_src
    assert "do_resize=False" in notebook_src

    spec = (ROOT / "docs/colab-cli-wsl-spec.md").read_text(encoding="utf-8")
    assert "qwen-vl-utils==0.0.14" in spec
    assert "qwen-vl-utils==0.0.11" not in spec

    vlm_js = (ROOT / "electron/colab/vlmModel.js").read_text(encoding="utf-8")
    for config in pipeline.VLM_MODELS.values():
        assert config["model_id"] in vlm_js
    for key in pipeline.VLM_MODELS:
        assert key in vlm_js
