"""Unit tests for the Colab durability layer, Phase 1 (pipeline resume).

Covers: --resume-from-stage (transcribe / analyze / validate), restored
artifact validation with fallback to the earlier stage, hook storage in
qwen_raw.json, frame re-extraction on analyze resume, validate resume
with no model load, peak-memory fields in progress.json, and the
notebook mirror. Model loads are faked (no real Whisper/Qwen downloads,
no GPU); only the resume/validation logic runs for real.
"""

from __future__ import annotations

import argparse
import ast
import contextlib
import json
import subprocess
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

import worker.colab_pipeline as pipeline_mod
from worker.colab_pipeline import (
    load_restored_qwen,
    load_restored_whisper,
    peak_memory_fields,
    run_pipeline,
    validate_restored_candidates,
    validate_restored_done,
    validate_restored_qwen,
    validate_restored_whisper,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
NOTEBOOK_PATH = REPO_ROOT / "worker" / "SIDE-AI-EDITOR-Colab-v2.ipynb"

QWEN_JSON = json.dumps(
    {
        "kategori_utama": "seru",
        "skor": {"lucu": 1.0, "seru": 8.0, "romantis": 0.0},
        "layak_render": True,
        "ringkasan_visual": "Aksi kejar-kejaran malam",
        "hud_verbatim": ["$500"],
        "hud_events": ["HUD_MONEY_TRANSFER"],
        "proper_noun_corrections": [],
    }
)
QWEN_PARSED = json.loads(QWEN_JSON)
HOOK_TEXT = "Siapa yang berani menantang Wandau?"
JOB_ID = "job_test_1"

WHISPER_FIXTURE = {
    "model": "openai/whisper-large-v3-turbo",
    "language": "indonesian",
    "text": "halo dunia",
    "segments": [
        {
            "start_sec": 0.0,
            "end_sec": 1.0,
            "text": "halo dunia",
            "words": [
                {"word": "halo", "start_sec": 0.0, "end_sec": 0.5},
                {"word": "dunia", "start_sec": 0.5, "end_sec": 1.0},
            ],
        }
    ],
}

QWEN_FIXTURE = {
    "model": "Qwen/Qwen2.5-VL-7B-Instruct",
    "quantization": "4-bit",
    "raw": QWEN_JSON,
    "parsed": dict(QWEN_PARSED),
    "hook_text": HOOK_TEXT,
    "frame_times_sec": [3.0, 9.0, 15.0, 21.0, 27.0],
    "duration_sec": 30.0,
}


# ---------------------------------------------------------------------------
# Restored-artifact validators (pure, no models)
# ---------------------------------------------------------------------------


def test_validate_restored_whisper_valid() -> None:
    assert validate_restored_whisper(WHISPER_FIXTURE)


def test_validate_restored_whisper_rejects_missing_keys() -> None:
    for bad in (
        {k: v for k, v in WHISPER_FIXTURE.items() if k != "model"},
        {k: v for k, v in WHISPER_FIXTURE.items() if k != "text"},
        {**WHISPER_FIXTURE, "text": "   "},
        {**WHISPER_FIXTURE, "segments": []},
        {**WHISPER_FIXTURE, "segments": [{"start_sec": None, "end_sec": 1.0, "text": "x"}]},
        {**WHISPER_FIXTURE, "segments": "bukan list"},
        None,
        "bukan dict",
    ):
        assert not validate_restored_whisper(bad)


def test_load_restored_whisper_corrupt_and_missing(tmp_path: Path) -> None:
    assert load_restored_whisper(tmp_path) is None
    (tmp_path / "whisper.json").write_text("{bukan json", encoding="utf-8")
    assert load_restored_whisper(tmp_path) is None
    (tmp_path / "whisper.json").write_text(
        json.dumps({**WHISPER_FIXTURE, "segments": []}), encoding="utf-8"
    )
    assert load_restored_whisper(tmp_path) is None
    (tmp_path / "whisper.json").write_text(
        json.dumps(WHISPER_FIXTURE), encoding="utf-8"
    )
    assert load_restored_whisper(tmp_path) == WHISPER_FIXTURE


def test_validate_restored_qwen_valid() -> None:
    assert validate_restored_qwen(QWEN_FIXTURE)
    # No hook_text yet (old artifact): the shape validator still passes;
    # the pipeline falls back to analyze for the missing hook separately.
    assert validate_restored_qwen({k: v for k, v in QWEN_FIXTURE.items() if k != "hook_text"})
    # The pipeline may append "limitations" after its own assert.
    with_limits = {
        **QWEN_FIXTURE,
        "parsed": {**QWEN_PARSED, "limitations": ["x"]},
    }
    assert validate_restored_qwen(with_limits)


def test_validate_restored_qwen_rejects_bad_shape() -> None:
    for bad in (
        {k: v for k, v in QWEN_FIXTURE.items() if k != "raw"},
        {**QWEN_FIXTURE, "parsed": {k: v for k, v in QWEN_PARSED.items() if k != "skor"}},
        {**QWEN_FIXTURE, "parsed": {**QWEN_PARSED, "extra": 1}},
        {**QWEN_FIXTURE, "parsed": {**QWEN_PARSED, "kategori_utama": "aneh"}},
        {**QWEN_FIXTURE, "parsed": {**QWEN_PARSED, "skor": {"lucu": 99, "seru": 1, "romantis": 0}}},
        {**QWEN_FIXTURE, "parsed": {**QWEN_PARSED, "layak_render": "true"}},
        None,
    ):
        assert not validate_restored_qwen(bad)


def test_load_restored_qwen_corrupt_and_missing(tmp_path: Path) -> None:
    assert load_restored_qwen(tmp_path) is None
    (tmp_path / "qwen_raw.json").write_text("not json", encoding="utf-8")
    assert load_restored_qwen(tmp_path) is None


def test_candidates_and_done_job_id_check() -> None:
    good_candidates = {"job_id": JOB_ID, "candidates": [{"candidate_id": "colab-x-001"}]}
    assert validate_restored_candidates(good_candidates, JOB_ID)
    assert not validate_restored_candidates(
        {"job_id": "job_other", "candidates": [{"candidate_id": "colab-x-001"}]}, JOB_ID
    )
    assert not validate_restored_candidates({"job_id": JOB_ID, "candidates": []}, JOB_ID)
    assert validate_restored_done({"job_id": JOB_ID, "candidates": 1}, JOB_ID)
    assert validate_restored_done({"job_id": JOB_ID, "candidates": 0}, JOB_ID)
    assert not validate_restored_done({"job_id": "job_other", "candidates": 1}, JOB_ID)
    assert not validate_restored_done({"job_id": JOB_ID, "candidates": -1}, JOB_ID)
    assert not validate_restored_done({"job_id": JOB_ID}, JOB_ID)


# ---------------------------------------------------------------------------
# Peak memory fields
# ---------------------------------------------------------------------------


def test_peak_memory_fields_present_with_fake_torch(monkeypatch) -> None:
    fake_cuda = SimpleNamespace(
        is_available=lambda: True,
        memory_allocated=lambda: 123_456_789,
        memory_reserved=lambda: 234_567_890,
    )
    fake_torch = types.ModuleType("torch")
    fake_torch.cuda = fake_cuda
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    fields = peak_memory_fields()
    assert fields["peak_host_rss_mb"] > 0
    assert fields["peak_gpu_allocated_mb"] == pytest.approx(123.5)
    assert fields["peak_gpu_reserved_mb"] == pytest.approx(234.6)


def test_peak_memory_fields_never_raise_without_torch(monkeypatch) -> None:
    monkeypatch.setitem(sys.modules, "torch", None)
    fields = peak_memory_fields()
    assert fields["peak_host_rss_mb"] > 0
    assert "peak_gpu_allocated_mb" not in fields


def test_peak_memory_rss_large_linux_value_is_kib_not_bytes(monkeypatch) -> None:
    """Regression: ru_maxrss is KiB on Linux. The 2026-12-07 incident
    peaked 11.6 GiB host RSS (~12,165,120 KiB); a magnitude heuristic
    misreads that as bytes and reports ~12 MB instead of ~11,880 MB.
    The unit must come from the platform, not the size."""
    import resource

    monkeypatch.setattr(
        resource,
        "getrusage",
        lambda _who: SimpleNamespace(ru_maxrss=12_165_120),
    )
    monkeypatch.setitem(sys.modules, "torch", None)
    fields = peak_memory_fields()
    assert fields["peak_host_rss_mb"] == pytest.approx(11_880.0)


def test_peak_memory_rss_macos_value_is_bytes(monkeypatch) -> None:
    """On macOS ru_maxrss is bytes, so the same field reads as bytes."""
    import resource

    monkeypatch.setattr(
        resource,
        "getrusage",
        lambda _who: SimpleNamespace(ru_maxrss=12_165_120_000),
    )
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setitem(sys.modules, "torch", None)
    fields = peak_memory_fields()
    assert fields["peak_host_rss_mb"] == pytest.approx(12_165.1)


# ---------------------------------------------------------------------------
# Fake Colab runtime (torch / transformers / cv2 / qwen_vl_utils)
# ---------------------------------------------------------------------------


class _FakeTensor:
    shape = (1, 10)

    def __getitem__(self, key):
        return self


class _FakeInputs(dict):
    def __init__(self) -> None:
        super().__init__(input_ids=[0] * 10)
        self.input_ids = _FakeTensor()

    def to(self, device):
        return self


class _FakeGenIds:
    def __getitem__(self, key):
        return self


class _FakeProcessor:
    def __init__(self, calls: dict, decode_queue: list) -> None:
        self._calls = calls
        self._queue = decode_queue

    def apply_chat_template(self, msgs, tokenize=False, add_generation_prompt=True):
        return "prompt"
    def __call__(self, text=None, images=None, videos=None, padding=True, return_tensors=None, do_resize=True):
        return _FakeInputs()

    def decode(self, ids, skip_special_tokens=True):
        if len(self._queue) > 1:
            return self._queue.pop(0)
        return self._queue[0]

    @property
    def tokenizer(self):
        return object()

    @property
    def feature_extractor(self):
        return object()


class _FakePipe:
    def __init__(self, result: dict) -> None:
        self._result = result

    def __call__(self, audio, **kwargs):
        return self._result


@pytest.fixture()
def colab_fakes(monkeypatch):
    """Install fake heavy modules in sys.modules and stub subprocess.

    Returns (calls, decode_queue): calls counts model loads and frame
    reads, so tests can assert a stage was skipped. The decode queue
    feeds Qwen generate calls in order: main JSON first, hook text
    second.
    """
    calls: dict = {"whisper_load": 0, "qwen_load": 0, "frames": 0}
    decode_queue = [QWEN_JSON, HOOK_TEXT]

    fake_torch = types.ModuleType("torch")
    fake_torch.float16 = "float16"
    fake_torch.inference_mode = contextlib.nullcontext
    fake_torch.cuda = SimpleNamespace(
        is_available=lambda: True,
        empty_cache=lambda: None,
        memory_allocated=lambda: 123_456_789,
        memory_reserved=lambda: 234_567_890,
    )
    monkeypatch.setitem(sys.modules, "torch", fake_torch)

    transformers = types.ModuleType("transformers")

    class _FakeWhisperModel:
        @classmethod
        def from_pretrained(cls, *args, **kwargs):
            calls["whisper_load"] += 1
            return object()

    class _FakeAutoProcessor:
        @classmethod
        def from_pretrained(cls, *args, **kwargs):
            return _FakeProcessor(calls, decode_queue)

    class _FakeBitsAndBytesConfig:
        def __init__(self, *args, **kwargs):
            pass

    class _FakeQwenModel:
        @classmethod
        def from_pretrained(cls, *args, **kwargs):
            calls["qwen_load"] += 1
            return SimpleNamespace(generate=lambda **kw: _FakeGenIds())

    def _fake_pipeline(task, model=None, tokenizer=None, feature_extractor=None, dtype=None):
        return _FakePipe(
            {
                "text": "halo dunia",
                "chunks": [
                    {"text": "halo", "timestamp": [0.0, 0.5]},
                    {"text": "dunia", "timestamp": [0.5, 1.0]},
                ],
            }
        )

    transformers.AutoModelForSpeechSeq2Seq = _FakeWhisperModel
    transformers.AutoProcessor = _FakeAutoProcessor
    transformers.BitsAndBytesConfig = _FakeBitsAndBytesConfig
    transformers.Qwen2_5_VLForConditionalGeneration = _FakeQwenModel
    transformers.Qwen3VLForConditionalGeneration = _FakeQwenModel
    transformers.pipeline = _fake_pipeline
    monkeypatch.setitem(sys.modules, "transformers", transformers)
    # No snapshot_download in this fake: model download measurement is
    # unavailable and must stay null instead of touching the network.
    monkeypatch.setitem(sys.modules, "huggingface_hub", types.ModuleType("huggingface_hub"))

    cv2 = types.ModuleType("cv2")
    cv2.CAP_PROP_FPS = 5
    cv2.CAP_PROP_FRAME_COUNT = 7
    cv2.CAP_PROP_POS_FRAMES = 1
    cv2.COLOR_BGR2RGB = 4

    class _FakeCapture:
        def get(self, prop):
            if prop == cv2.CAP_PROP_FPS:
                return 30.0
            if prop == cv2.CAP_PROP_FRAME_COUNT:
                return 900
            return 0

        def set(self, prop, value):
            return True

        def read(self):
            calls["frames"] += 1
            return True, object()

        def release(self):
            pass

    cv2.VideoCapture = lambda path: _FakeCapture()
    cv2.cvtColor = lambda frame, code: frame
    monkeypatch.setitem(sys.modules, "cv2", cv2)

    qwen_vl_utils = types.ModuleType("qwen_vl_utils")
    qwen_vl_utils.process_vision_info = lambda msgs, image_patch_size=None: ([], [])
    monkeypatch.setitem(sys.modules, "qwen_vl_utils", qwen_vl_utils)

    monkeypatch.setattr(
        subprocess, "run", lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="", stderr="")
    )
    monkeypatch.setattr(pipeline_mod, "install_dependencies", lambda: None)
    monkeypatch.setattr(
        Image, "fromarray", lambda arr, mode=None: Image.new("RGB", (1920, 1080))
    )
    return calls, decode_queue


def _make_args(tmp_path: Path, resume_from_stage: str = "transcribe") -> argparse.Namespace:
    video = tmp_path / "slice.mp4"
    video.write_bytes(b"mp4")
    return argparse.Namespace(
        video_path=str(video),
        output_dir=str(tmp_path / "output"),
        job_id=JOB_ID,
        notebook_commit="testsha",
        snapshot_commit=None,
        progress_file=None,
        install_deps=False,
        resume_from_stage=resume_from_stage,
    )


def _write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------------------------------------------------------------------
# run_pipeline with faked models
# ---------------------------------------------------------------------------


def test_full_run_writes_all_artifacts_and_hook(tmp_path: Path, colab_fakes, monkeypatch) -> None:
    calls, _queue = colab_fakes
    payloads: list[dict] = []
    orig_write = pipeline_mod.write_progress

    def _rec(progress_path, stage, percent, message, **extra):
        payloads.append({"stage": stage, "percent": percent, **extra})
        return orig_write(progress_path, stage, percent, message, **extra)

    monkeypatch.setattr(pipeline_mod, "write_progress", _rec)
    args = _make_args(tmp_path)
    assert run_pipeline(args) == 0
    out = tmp_path / "output"
    assert json.loads((out / "whisper.json").read_text(encoding="utf-8"))["text"] == "halo dunia"
    qwen_raw = json.loads((out / "qwen_raw.json").read_text(encoding="utf-8"))
    assert qwen_raw["hook_text"] == HOOK_TEXT
    assert qwen_raw["frame_times_sec"] == [3.0, 9.0, 15.0, 21.0, 27.0]
    assert qwen_raw["duration_sec"] == 30.0
    candidates = json.loads((out / "candidates.json").read_text(encoding="utf-8"))
    assert candidates["candidates"][0]["hook_text"] == HOOK_TEXT
    assert candidates["job_id"] == JOB_ID
    done = json.loads((out / ".done").read_text(encoding="utf-8"))
    assert done == {"job_id": JOB_ID, "candidates": 1, "layak_render": True}
    assert json.loads((out / "progress.json").read_text(encoding="utf-8"))["stage"] == "done"
    assert calls["whisper_load"] == 1
    assert calls["qwen_load"] == 1
    assert calls["frames"] == 5
    # Peak memory was recorded in a progress write before a model load.
    assert any("peak_host_rss_mb" in p for p in payloads)
    assert any("peak_gpu_allocated_mb" in p for p in payloads)


def test_analyze_resume_skips_whisper(tmp_path: Path, colab_fakes) -> None:
    calls, _queue = colab_fakes
    args = _make_args(tmp_path, resume_from_stage="analyze")
    _write_json(tmp_path / "output" / "whisper.json", WHISPER_FIXTURE)
    assert run_pipeline(args) == 0
    assert calls["whisper_load"] == 0
    assert calls["qwen_load"] == 1
    assert calls["frames"] == 5
    qwen_raw = json.loads((tmp_path / "output" / "qwen_raw.json").read_text(encoding="utf-8"))
    assert qwen_raw["hook_text"] == HOOK_TEXT
    candidates = json.loads((tmp_path / "output" / "candidates.json").read_text(encoding="utf-8"))
    assert candidates["candidates"][0]["hook_text"] == HOOK_TEXT


def test_analyze_resume_missing_whisper_falls_back_to_transcribe(
    tmp_path: Path, colab_fakes
) -> None:
    calls, _queue = colab_fakes
    args = _make_args(tmp_path, resume_from_stage="analyze")
    assert run_pipeline(args) == 0
    assert calls["whisper_load"] == 1
    assert calls["qwen_load"] == 1


@pytest.mark.parametrize(
    "bad_whisper",
    [
        "{bukan json",
        json.dumps({**WHISPER_FIXTURE, "segments": []}),
        json.dumps({k: v for k, v in WHISPER_FIXTURE.items() if k != "text"}),
    ],
)
def test_analyze_resume_corrupt_whisper_falls_back_to_transcribe(
    tmp_path: Path, colab_fakes, bad_whisper: str
) -> None:
    calls, _queue = colab_fakes
    args = _make_args(tmp_path, resume_from_stage="analyze")
    out = tmp_path / "output"
    out.mkdir(parents=True, exist_ok=True)
    (out / "whisper.json").write_text(bad_whisper, encoding="utf-8")
    assert run_pipeline(args) == 0
    assert calls["whisper_load"] == 1
    assert calls["qwen_load"] == 1


def test_validate_resume_skips_both_models(tmp_path: Path, colab_fakes) -> None:
    calls, _queue = colab_fakes
    args = _make_args(tmp_path, resume_from_stage="validate")
    _write_json(tmp_path / "output" / "whisper.json", WHISPER_FIXTURE)
    _write_json(tmp_path / "output" / "qwen_raw.json", QWEN_FIXTURE)
    assert run_pipeline(args) == 0
    assert calls["whisper_load"] == 0
    assert calls["qwen_load"] == 0
    assert calls["frames"] == 0
    candidates = json.loads((tmp_path / "output" / "candidates.json").read_text(encoding="utf-8"))
    assert candidates["candidates"][0]["hook_text"] == HOOK_TEXT
    assert candidates["candidates"][0]["scenario"] == "CONFRONTATION"
    assert json.loads((tmp_path / "output" / ".done").read_text(encoding="utf-8"))["job_id"] == JOB_ID


def test_validate_resume_drops_stale_wrong_job_artifacts(tmp_path: Path, colab_fakes) -> None:
    calls, _queue = colab_fakes
    args = _make_args(tmp_path, resume_from_stage="validate")
    _write_json(tmp_path / "output" / "whisper.json", WHISPER_FIXTURE)
    _write_json(tmp_path / "output" / "qwen_raw.json", QWEN_FIXTURE)
    _write_json(
        tmp_path / "output" / "candidates.json",
        {"job_id": "job_other", "candidates": [{"candidate_id": "colab-other-001"}]},
    )
    _write_json(
        tmp_path / "output" / ".done",
        {"job_id": "job_other", "candidates": 1, "layak_render": True},
    )
    assert run_pipeline(args) == 0
    assert calls["qwen_load"] == 0
    candidates = json.loads((tmp_path / "output" / "candidates.json").read_text(encoding="utf-8"))
    assert candidates["job_id"] == JOB_ID
    assert json.loads((tmp_path / "output" / ".done").read_text(encoding="utf-8"))["job_id"] == JOB_ID


def test_validate_resume_missing_hook_falls_back_to_analyze(tmp_path: Path, colab_fakes) -> None:
    calls, _queue = colab_fakes
    args = _make_args(tmp_path, resume_from_stage="validate")
    _write_json(tmp_path / "output" / "whisper.json", WHISPER_FIXTURE)
    _write_json(
        tmp_path / "output" / "qwen_raw.json",
        {k: v for k, v in QWEN_FIXTURE.items() if k != "hook_text"},
    )
    assert run_pipeline(args) == 0
    assert calls["whisper_load"] == 0
    assert calls["qwen_load"] == 1
    assert calls["frames"] == 5


def test_validate_resume_missing_frame_metadata_derives_duration(
    tmp_path: Path, colab_fakes
) -> None:
    calls, _queue = colab_fakes
    args = _make_args(tmp_path, resume_from_stage="validate")
    _write_json(tmp_path / "output" / "whisper.json", WHISPER_FIXTURE)
    _write_json(
        tmp_path / "output" / "qwen_raw.json",
        {
            k: v
            for k, v in QWEN_FIXTURE.items()
            if k not in ("frame_times_sec", "duration_sec")
        },
    )
    assert run_pipeline(args) == 0
    assert calls["qwen_load"] == 0
    assert calls["frames"] == 0
    candidates = json.loads((tmp_path / "output" / "candidates.json").read_text(encoding="utf-8"))
    assert candidates["candidates"][0]["provenance"]["frame_times_sec"] == [
        3.0,
        9.0,
        15.0,
        21.0,
        27.0,
    ]
    assert candidates["total_duration_sec"] == 30.0


def test_resume_invalid_stage_raises(tmp_path: Path, colab_fakes) -> None:
    args = _make_args(tmp_path, resume_from_stage="bogus")
    with pytest.raises(ValueError, match="resume-from-stage"):
        run_pipeline(args)


def test_argparse_rejects_invalid_resume_stage(monkeypatch) -> None:
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "colab_pipeline.py",
            "--video-path",
            "x.mp4",
            "--notebook-commit",
            "abc",
            "--resume-from-stage",
            "bogus",
        ],
    )
    with pytest.raises(SystemExit) as excinfo:
        pipeline_mod.main()
    assert excinfo.value.code == 2


# ---------------------------------------------------------------------------
# Notebook mirror
# ---------------------------------------------------------------------------


def _notebook_cells() -> list[str]:
    nb = json.loads(NOTEBOOK_PATH.read_text(encoding="utf-8"))
    return ["".join(cell["source"]) for cell in nb["cells"] if cell["cell_type"] == "code"]


def test_notebook_is_valid_json() -> None:
    nb = json.loads(NOTEBOOK_PATH.read_text(encoding="utf-8"))
    assert nb["nbformat"] == 4


def test_notebook_cells_parse_as_python() -> None:
    cells = _notebook_cells()
    for idx, src in enumerate(cells):
        if idx == 1:
            continue  # cell 2 runs %pip magic, not valid Python by design
        ast.parse(src)


def test_notebook_cell1_defines_resume_stage() -> None:
    cell1 = _notebook_cells()[0]
    assert 'RESUME_FROM_STAGE = "transcribe"' in cell1


def test_notebook_cell3_restores_whisper() -> None:
    cell3 = _notebook_cells()[2]
    assert "_whisper_restored" in cell3
    assert "whisper.json" in cell3
    assert "if not _whisper_restored:" in cell3


def test_notebook_cell4_restores_frame_times() -> None:
    cell4 = _notebook_cells()[3]
    assert "_validate_resume" in cell4
    assert "frame_times_sec" in cell4
    assert "qwen_raw.json" in cell4


def test_notebook_cell5_skips_qwen_load_on_validate_resume() -> None:
    cell5 = _notebook_cells()[4]
    assert 'RESUME_FROM_STAGE == "validate"' in cell5
    assert "load Qwen dilewati" in cell5


def test_notebook_cell5_load_gated_on_restore_outcome() -> None:
    """Regression: cell 5 must skip the Qwen load only when cell 4
    actually restored qwen_raw.json. Gating on the config alone left a
    NameError (vlm_model undefined) when the restore failed and cell 6
    fell back to generate."""
    cell4 = _notebook_cells()[3]
    cell5 = _notebook_cells()[4]
    assert "_qwen_restored" in cell4
    assert "_qwen_restored" in cell5
    assert 'globals().get("_qwen_restored", False)' in cell5


def test_notebook_cell5_loads_qwen_when_restore_failed(colab_fakes) -> None:
    """Dynamic check of the cell-5 gate: RESUME_FROM_STAGE is
    validate but cell 4 could not restore qwen_raw.json, so cell 5
    must load Qwen, or cell 6 would crash with NameError."""
    calls, _decode = colab_fakes
    cell5 = _notebook_cells()[4]
    ns: dict = {"RESUME_FROM_STAGE": "validate", "_qwen_restored": False}
    exec(compile(cell5, "<notebook-cell-5>", "exec"), ns)
    assert calls["qwen_load"] == 1
    assert "vlm_model" in ns
    assert "vlm_processor" in ns


def test_notebook_cell5_skips_qwen_load_when_restored(colab_fakes) -> None:
    """The other side of the gate: a successful restore still skips
    the Qwen load, so a validate resume needs no model."""
    calls, _decode = colab_fakes
    cell5 = _notebook_cells()[4]
    ns: dict = {"RESUME_FROM_STAGE": "validate", "_qwen_restored": True}
    exec(compile(cell5, "<notebook-cell-5>", "exec"), ns)
    assert calls["qwen_load"] == 0
    assert "vlm_model" not in ns


def test_notebook_cell6_restores_qwen_and_stores_hook() -> None:
    cell6 = _notebook_cells()[5]
    assert "_qwen_restored" in cell6
    assert '"hook_text": hook_text' in cell6
    assert '"frame_times_sec": frame_times' in cell6
    assert '"duration_sec": round(duration_sec, 3)' in cell6
    assert "max_new_tokens=QWEN_MAX_NEW_TOKENS" in cell6
    assert "max_new_tokens=1200" not in cell6
    assert "repair_and_parse_qwen_json" in cell6


def test_notebook_cell6_reuses_cell4_restore() -> None:
    """Cell 6 must reuse the qwen_raw.json validated by cell 4
    (_restored_qwen_raw), not re-read the file: the load decision in
    cell 5 and the generate decision here must agree, or the fallback
    crashes."""
    cell6 = _notebook_cells()[5]
    assert "_restored_qwen_raw" in cell6


def test_notebook_cell7_uses_stored_hook_first() -> None:
    cell7 = _notebook_cells()[6]
    assert '"hook_text" not in globals()' in cell7
    assert "qwen_raw.json" in cell7 or "hook_text" in cell7
