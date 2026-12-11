"""Round-2 analyzing speed fixes: proven waste only, no quality knobs.

Covers Qwen load placement evidence, text-only hook, decoder
memoization, ffmpeg scale/timeout, frame_wait_sec surfacing, and the
text-only JSON repair retry choice, in the pipeline and the notebook
mirror. HUD crops, frame size, frame count, and taxonomy are
unchanged by design and are not re-litigated here. The VLM switch to
Qwen3 bnb-4bit keeps the same pinned load placement.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

import worker.colab_pipeline as pipeline_mod
from worker.colab_pipeline import (
    FRAME_H,
    FRAME_W,
    HUD_H,
    HUD_W,
    QWEN_MAX_NEW_TOKENS,
    build_qwen_json_retry_messages,
    draft_hook_text,
    extract_frame_ffmpeg,
    extract_slice_frames,
    qwen_placement_evidence,
    qwen_retry_needs_images,
    repair_and_parse_qwen_json,
)

NOTEBOOK = Path("worker/SIDE-AI-EDITOR-Colab-v2.ipynb")
PIPELINE = Path("worker/colab_pipeline.py")


def _notebook_cell(index: int) -> str:
    nb = json.loads(NOTEBOOK.read_text(encoding="utf-8"))
    return "".join(nb["cells"][index]["source"])


def _image_parts(messages) -> list:
    return [
        part
        for msg in messages
        for part in msg["content"]
        if isinstance(part, dict) and part.get("type") == "image"
    ]


# ---------------------------------------------------------------------------
# 1. Qwen load placement
# ---------------------------------------------------------------------------


def test_qwen_load_args_pinned_in_pipeline_and_notebook() -> None:
    pipeline_source = PIPELINE.read_text(encoding="utf-8")
    assert '"dtype": torch_module.float16' in pipeline_source
    assert '"device_map": "cuda"' in pipeline_source
    assert '"attn_implementation": "sdpa"' in pipeline_source
    assert '"low_cpu_mem_usage": True' in pipeline_source
    assert 'device_map="auto"' not in pipeline_source
    notebook_source = _notebook_cell(5)
    assert '"dtype": torch.float16' in notebook_source
    assert '"device_map": "cuda"' in notebook_source
    assert '"attn_implementation": "sdpa"' in notebook_source
    assert '"low_cpu_mem_usage": True' in notebook_source
    assert 'device_map="auto"' not in notebook_source


def test_placement_evidence_all_cuda_and_mixed() -> None:
    model = SimpleNamespace(
        hf_device_map={"model.embed": 0, "model.layers.0": "cuda:0", "lm_head": "cuda"},
        dtype="torch.float16",
        config=SimpleNamespace(_attn_implementation="sdpa"),
    )
    assert qwen_placement_evidence(model) == {
        "device_map_all_cuda": True,
        "device_map_devices": ["cuda", "cuda:0"],
        "model_dtype": "torch.float16",
        "attn_implementation": "sdpa",
    }
    offloaded = SimpleNamespace(
        hf_device_map={"model.layers.0": "cuda:0", "model.layers.27": "cpu"},
        config=SimpleNamespace(dtype="torch.bfloat16", attn_implementation="eager"),
    )
    evidence = qwen_placement_evidence(offloaded)
    assert evidence["device_map_all_cuda"] is False
    assert evidence["device_map_devices"] == ["cpu", "cuda:0"]
    assert evidence["model_dtype"] == "torch.bfloat16"
    assert evidence["attn_implementation"] == "eager"


def test_placement_evidence_honest_nulls() -> None:
    nulls = {
        "device_map_all_cuda": None,
        "device_map_devices": None,
        "model_dtype": None,
        "attn_implementation": None,
    }
    assert qwen_placement_evidence(None) == nulls
    assert qwen_placement_evidence(SimpleNamespace()) == nulls
    assert qwen_placement_evidence(SimpleNamespace(hf_device_map={})) == nulls


# ---------------------------------------------------------------------------
# 2. Hook frame drop
# ---------------------------------------------------------------------------


def test_draft_hook_text_sends_no_image() -> None:
    captured = {}

    def fake_generate(messages, max_new_tokens=64):
        captured["messages"] = messages
        captured["max_new_tokens"] = max_new_tokens
        return "Berani menantang dia di depan gengnya?"

    hook = draft_hook_text(
        "kamu berani menantang aku sekarang",
        "gang sempit malam hari",
        fake_generate,
        attention_line="kamu berani menantang aku sekarang",
    )
    assert hook
    assert captured["max_new_tokens"] == 64
    assert _image_parts(captured["messages"]) == []
    prompt = captured["messages"][1]["content"][0]["text"]
    assert "kamu berani menantang aku sekarang" in prompt
    assert "gang sempit malam hari" in prompt
    assert "Ringkasan visual hanya konteks lokasi" in prompt


def test_notebook_hook_is_text_only() -> None:
    cell6 = _notebook_cell(6)
    assert "def _draft_hook_text(transcript: str, visual_summary: str, attention_line" in cell6
    assert '{"type": "image", "image": frame}' not in cell6
    assert "frames[nearest]" not in cell6
    assert "nearest = min(" not in cell6
    assert "Ringkasan visual hanya konteks lokasi" in cell6
    assert "generate_qwen(hook_messages, max_new_tokens=64)" in cell6


# ---------------------------------------------------------------------------
# 3. Frame extraction: decoder memoization, ffmpeg scale and timeout
# ---------------------------------------------------------------------------


@pytest.fixture()
def _clear_decoder_memo():
    pipeline_mod._OPENCV_UNDECODABLE_VIDEO_PATHS.clear()
    yield
    pipeline_mod._OPENCV_UNDECODABLE_VIDEO_PATHS.clear()


class _FakeCv2:
    CAP_PROP_FPS = 5
    CAP_PROP_POS_FRAMES = 1
    COLOR_BGR2RGB = 4

    def __init__(self, readable_frames: int) -> None:
        self.readable_frames = readable_frames
        self.captures = 0

    def VideoCapture(self, path):  # noqa: N802 - mirrors the cv2 API name
        self.captures += 1
        outer = self

        class _Cap:
            def __init__(self) -> None:
                self.reads = 0

            def get(self, prop):
                return 30.0

            def set(self, prop, value):
                return True

            def read(self):
                self.reads += 1
                if self.reads <= outer.readable_frames:
                    return True, object()
                return False, None

            def release(self):
                pass

        return _Cap()

    @staticmethod
    def cvtColor(frame, code):  # noqa: N802 - mirrors the cv2 API name
        return frame


def _fill_all(monkeypatch) -> None:
    def fake_fill(video_path, frames, hud_crops, frame_times, target_times, visual_config=None):
        have = {round(float(t), 2) for t in frame_times}
        for t in target_times:
            if round(float(t), 2) not in have:
                frames.append(Image.new("RGB", (FRAME_W, FRAME_H)))
                hud_crops.append(Image.new("RGB", (HUD_W, HUD_H)))
                frame_times.append(round(float(t), 2))
        order = sorted(range(len(frame_times)), key=lambda k: frame_times[k])
        return (
            [frames[k] for k in order],
            [hud_crops[k] for k in order],
            [frame_times[k] for k in order],
        )

    monkeypatch.setattr(pipeline_mod, "fill_missing_frames", fake_fill)


@pytest.mark.usefixtures("_clear_decoder_memo")
def test_decoder_memoization_skips_opencv_after_zero_yield(tmp_path, monkeypatch) -> None:
    _fill_all(monkeypatch)
    monkeypatch.setattr(
        Image, "fromarray", lambda arr, mode=None: Image.new("RGB", (1920, 1080))
    )
    video = tmp_path / "av1.webm"
    cv2 = _FakeCv2(readable_frames=0)
    frames, _hud, frame_times = extract_slice_frames(video, 0.0, 180.0, 5, cv2, Image)
    assert len(frames) == 5
    assert frame_times == [18.0, 54.0, 90.0, 126.0, 162.0]
    assert cv2.captures == 1
    # Same file, next slice: OpenCV is not tried again.
    extract_slice_frames(video, 150.0, 330.0, 5, cv2, Image)
    assert cv2.captures == 1
    # A different file still gets its own OpenCV try.
    extract_slice_frames(tmp_path / "other.mp4", 0.0, 180.0, 5, cv2, Image)
    assert cv2.captures == 2


@pytest.mark.usefixtures("_clear_decoder_memo")
def test_decoder_memoization_never_on_partial_yield(tmp_path, monkeypatch) -> None:
    _fill_all(monkeypatch)
    monkeypatch.setattr(
        Image, "fromarray", lambda arr, mode=None: Image.new("RGB", (1920, 1080))
    )
    video = tmp_path / "partial.mp4"
    cv2 = _FakeCv2(readable_frames=2)
    frames, _hud, _times = extract_slice_frames(video, 0.0, 180.0, 5, cv2, Image)
    assert len(frames) == 5
    extract_slice_frames(video, 150.0, 330.0, 5, cv2, Image)
    assert cv2.captures == 2


def test_ffmpeg_frame_scales_before_png_and_times_out_at_20s(monkeypatch, tmp_path) -> None:
    captured = {}

    def fake_run(cmd, **kwargs):
        captured["cmd"] = cmd
        captured["timeout"] = kwargs.get("timeout")
        return SimpleNamespace(returncode=1, stderr="boom")

    monkeypatch.setattr(subprocess, "run", fake_run)
    assert extract_frame_ffmpeg(tmp_path / "vod.mp4", 12.5) is None
    assert captured["timeout"] == 20
    cmd = captured["cmd"]
    assert cmd[cmd.index("-vf") + 1] == f"scale={FRAME_W}:{FRAME_H}"
    assert cmd.index("-vf") < cmd.index("-frames:v")


def test_notebook_frame_extraction_mirror() -> None:
    cell4 = _notebook_cell(4)
    assert "timeout_sec=20" in cell4
    assert 'f"scale={FRAME_W}:{FRAME_H}"' in cell4
    assert "_OPENCV_UNDECODABLE_VIDEO_PATHS" in cell4
    assert "_skip_opencv" in cell4
    assert "Hanya dapat" in cell4


# ---------------------------------------------------------------------------
# 4. frame_wait_sec
# ---------------------------------------------------------------------------


def test_frame_wait_sec_in_pipeline_and_notebook() -> None:
    pipeline_src = PIPELINE.read_text(encoding="utf-8")
    assert 'slice_timings["frame_wait_sec"]' in pipeline_src
    assert 'timings.record("frame_wait_sec", frame_wait_sec)' in pipeline_src
    assert 'slice_timings["frame_extract_sec"]' in pipeline_src
    cell6 = _notebook_cell(6)
    assert 'slice_timings["frame_wait_sec"]' in cell6
    assert '_record_timing("frame_wait_sec", _frame_wait_sec)' in cell6


# ---------------------------------------------------------------------------
# 5. Text-only JSON repair retry
# ---------------------------------------------------------------------------

ORIGINAL_MESSAGES = [
    {"role": "system", "content": [{"type": "text", "text": "system prompt"}]},
    {
        "role": "user",
        "content": [
            {"type": "image", "image": object()},
            {"type": "image", "image": object()},
            {"type": "text", "text": "Analisis slice"},
        ],
    },
]
MALFORMED_BUT_COMPLETE = (
    '{"kategori_utama": "lucu", "skor": {"lucu": 7.5} '
    '"layak_render": true, "ringkasan_visual": "ngobrol", '
    '"hud_verbatim": [] "hud_events": [], "proper_noun_corrections": []}'
)


def test_retry_default_is_text_only_with_schema_and_preserve_instruction() -> None:
    messages, used_images = build_qwen_json_retry_messages(
        MALFORMED_BUT_COMPLETE, ORIGINAL_MESSAGES, generated_tokens=210
    )
    assert used_images is False
    assert _image_parts(messages) == []
    # System prompt kept, original user turn (with images) dropped.
    assert messages[0]["role"] == "system"
    prompt = messages[1]["content"][0]["text"]
    assert MALFORMED_BUT_COMPLETE in prompt
    for key in ("kategori_utama", "skor", "layak_render", "ringkasan_visual",
                "hud_verbatim", "hud_events", "proper_noun_corrections",
                "momen_mulai_detik", "attention_line"):
        assert key in prompt
    assert "Pertahankan semua nilai" in prompt
    assert "Perbaiki HANYA sintaks" in prompt


def test_retry_full_image_only_when_truncated() -> None:
    # No closing brace at all.
    messages, used_images = build_qwen_json_retry_messages(
        '{"kategori_utama": "lucu", "skor": {"lucu": 7.5',
        ORIGINAL_MESSAGES,
        generated_tokens=40,
    )
    assert used_images is True
    assert len(_image_parts(messages)) == 2
    # Near the generation cap, even with an inner closing brace.
    messages, used_images = build_qwen_json_retry_messages(
        MALFORMED_BUT_COMPLETE,
        ORIGINAL_MESSAGES,
        generated_tokens=QWEN_MAX_NEW_TOKENS - 1,
    )
    assert used_images is True
    assert len(_image_parts(messages)) == 2
    # Unknown generated count does not force images on complete raw.
    assert qwen_retry_needs_images(MALFORMED_BUT_COMPLETE, None) is False
    assert qwen_retry_needs_images(MALFORMED_BUT_COMPLETE, 210) is False
    assert qwen_retry_needs_images("not json", 210) is True
    assert qwen_retry_needs_images("", 0) is True


def test_repair_contract_still_exactly_one_retry() -> None:
    calls = []

    def fake_retry(bad: str) -> str:
        calls.append(bad)
        messages, used_images = build_qwen_json_retry_messages(
            bad, ORIGINAL_MESSAGES, generated_tokens=210
        )
        assert used_images is False
        assert _image_parts(messages) == []
        return (
            '{"kategori_utama": "netral", "skor": {"lucu": 0}, '
            '"layak_render": false, "ringkasan_visual": "ok", '
            '"hud_verbatim": [], "hud_events": [], '
            '"proper_noun_corrections": []}'
        )

    # Single-quoted pseudo-JSON: beyond the regex repair, so the
    # single retry runs and its text-only form is what gets sent.
    bad = "{'kategori_utama': 'lucu', 'skor': {'lucu': 7.5}, 'layak_render': True}"
    parsed, _raw = repair_and_parse_qwen_json(bad, retry_fn=fake_retry)
    assert parsed["kategori_utama"] == "netral"
    assert len(calls) == 1


def test_notebook_retry_mirror() -> None:
    cell6 = _notebook_cell(6)
    assert "_build_qwen_json_retry_messages" in cell6
    assert "_qwen_retry_needs_images" in cell6
    assert "Pertahankan semua nilai" in cell6
    assert "max_new_tokens=QWEN_MAX_NEW_TOKENS" in cell6
    assert "temperature=0.2" in cell6
    # The old always-full-image retry text is gone from both surfaces.
    assert "kurang koma antar field" not in cell6
    assert "kurang koma antar field" not in PIPELINE.read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# OOM fix (live job mxj7wt88): sequential residency + fragmentation
# ---------------------------------------------------------------------------


def test_expandable_segments_set_before_torch_import() -> None:
    source = PIPELINE.read_text(encoding="utf-8")
    assert 'os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")' in source
    assert source.index("PYTORCH_CUDA_ALLOC_CONF") < source.index("import torch")
    assert "PYTORCH_CUDA_ALLOC_CONF" in _notebook_cell(3)


def test_whisper_unloaded_before_qwen_load_with_evidence() -> None:
    source = PIPELINE.read_text(encoding="utf-8")
    unload = source.index("del pipe, stt_model, stt_processor, result")
    release = source.index("released = release_cuda_memory(torch)")
    qwen_load = source.index("vlm_model = loader_cls.from_pretrained")
    assert unload < release < qwen_load
    assert "gpu_before_unload" in source
    assert "gpu_after_unload" in source
    assert "reset_peak_memory_stats" in source
    assert "torch.inference_mode()" in source
    assert "del inp, gen_ids, out_ids" in source


def test_release_cuda_memory_calls_empty_and_ipc() -> None:
    calls = []
    cuda = SimpleNamespace(
        empty_cache=lambda: calls.append("empty"),
        ipc_collect=lambda: calls.append("ipc"),
        memory_allocated=lambda: 10_000_000,
        memory_reserved=lambda: 20_000_000,
        max_memory_allocated=lambda: 30_000_000,
        max_memory_reserved=lambda: 40_000_000,
    )
    evidence = pipeline_mod.release_cuda_memory(SimpleNamespace(cuda=cuda))
    assert calls == ["empty", "ipc"]
    assert evidence["gpu_allocated_mb"] == 10.0
    assert evidence["gpu_reserved_mb"] == 20.0
