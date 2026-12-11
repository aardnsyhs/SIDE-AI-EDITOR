"""Regression tests for Colab candidate generation, taxonomy, honesty.

Covers: 180s slicing with overlap inside one session, bounded 15-88.5s (+hook)
candidates for a 411.3s input, absolute timestamp offsets, overlap
dedupe, group interaction preserved at low score, placeholder honesty
(no invented crop/acoustic/coverage values), per-slice checkpoint
resume, and single Whisper/Qwen loads with timing instrumentation.
Model boundaries are faked at the same seams as the durability tests
(torch/transformers/cv2 modules); Qwen responses are chosen from the
actual prompt messages the pipeline builds.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import re
import subprocess
import sys
import types
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

import worker.colab_pipeline as pipeline_mod
from worker.colab_pipeline import (
    QWEN_MAX_NEW_TOKENS,
    QWEN_SCORE_KEYS,
    StageTimings,
    build_candidates_from_slices,
    build_qwen_user_prompt,
    measure_model_download,
    normalize_qwen_parsed,
    plan_slices,
    qwen_raw_is_complete,
    record_peak_memory,
    refine_core_bounds,
    run_pipeline,
    scenario_for_qwen,
    slice_transcript_text,
    validate_restored_qwen,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
NOTEBOOK_PATH = REPO_ROOT / "worker" / "SIDE-AI-EDITOR-Colab-v2.ipynb"
JOB_ID = "job_411"


def make_segments(duration: float = 411.3, step: float = 10.0) -> list[dict]:
    segments = []
    t = 0.0
    while t < duration - 1:
        segments.append(
            {
                "start_sec": round(t, 3),
                "end_sec": round(min(t + 8.0, duration), 3),
                "text": f"dialog pada {t:.0f}",
                "words": [
                    {"word": "dialog", "start_sec": round(t, 3), "end_sec": round(t + 1.0, 3)},
                    {"word": "pada", "start_sec": round(t + 1.0, 3), "end_sec": round(t + 2.0, 3)},
                ],
            }
        )
        t += step
    return segments


def make_parsed(category: str, score: float, moment=None, hud_events=None) -> dict:
    skor = {key: 1.0 for key in QWEN_SCORE_KEYS}
    if category in skor:
        skor[category] = score
    parsed = {
        "kategori_utama": category,
        "skor": skor,
        "layak_render": bool(score >= 6.0 and category != "netral"),
        "ringkasan_visual": f"momen {category}",
        "hud_verbatim": [],
        "hud_events": hud_events or [],
        "proper_noun_corrections": [],
    }
    if moment is not None:
        parsed["momen_mulai_detik"], parsed["momen_selesai_detik"] = moment
    return parsed


def slice_result(index, start, end, parsed, hook=""):
    return {
        "slice_index": index,
        "slice_start_sec": float(start),
        "slice_end_sec": float(end),
        "raw": json.dumps(parsed),
        "parsed": parsed,
        "hook_text": hook,
        "frame_times_sec": [start + 18.0 * (i + 1) for i in range(5)],
        "timings_sec": {"qwen_generate_sec": 1.0},
    }


# ---------------------------------------------------------------------------
# Slice planning and core refinement
# ---------------------------------------------------------------------------


def test_plan_slices_411s_overlaps_and_covers() -> None:
    slices = plan_slices(411.3)
    assert [(s["slice_start_sec"], s["slice_end_sec"]) for s in slices] == [
        (0.0, 180.0),
        (150.0, 330.0),
        (300.0, 411.3),
    ]


def test_plan_slices_short_input_single_slice() -> None:
    assert plan_slices(30.0) == [
        {"slice_index": 0, "slice_start_sec": 0.0, "slice_end_sec": 30.0}
    ]
    assert plan_slices(180.0)[0]["slice_end_sec"] == 180.0


def test_plan_slices_short_tail_extends_instead_of_duplicate_slice() -> None:
    slices = plan_slices(331.0)
    assert len(slices) == 2
    assert slices[-1]["slice_end_sec"] == 331.0


def test_refine_core_uses_qwen_moment_clamped_to_slice() -> None:
    parsed = make_parsed("lucu", 8.0, moment=(100.0, 400.0))
    core_start, core_end, source = refine_core_bounds(
        150.0, 330.0, parsed, make_segments(), 411.3
    )
    assert source == "qwen_moment"
    assert 150.0 <= core_start < core_end <= 330.0
    assert core_end - core_start <= 90.0


def test_refine_core_falls_back_to_speech_density() -> None:
    segments = [
        {"start_sec": 200.0, "end_sec": 208.0, "text": "ramai", "words": []},
        {"start_sec": 210.0, "end_sec": 218.0, "text": "sekali", "words": []},
        {"start_sec": 220.0, "end_sec": 228.0, "text": "di sini", "words": []},
    ]
    core_start, core_end, source = refine_core_bounds(
        150.0, 330.0, make_parsed("grup", 7.0), segments, 411.3
    )
    assert source == "speech_density"
    assert core_start <= 200.0 and core_end >= 228.0
    assert 15.0 <= core_end - core_start <= 90.0


def test_slice_transcript_only_contains_slice_segments_with_absolute_times() -> None:
    text = slice_transcript_text(make_segments(), 150.0, 330.0)
    assert "[150.0-158.0]" in text
    assert "[0.0-8.0]" not in text
    assert "[400.0-408.0]" not in text


# ---------------------------------------------------------------------------
# Taxonomy
# ---------------------------------------------------------------------------


def test_taxonomy_scenario_map_covers_clip_types() -> None:
    expected = {
        "lucu": "COMEDIC_MOMENT",
        "grup": "GROUP_INTERACTION",
        "romantis": "CHARACTER_INTERACTION",
        "konfrontasi": "CONFRONTATION",
        "aksi": "COMBAT_ACTION",
        "kejar_kejaran": "VEHICLE_PURSUIT",
        "polisi": "POLICE_ENCOUNTER",
        "netral": "OTHER",
        "seru": "CONFRONTATION",  # legacy checkpoint category
    }
    for category, scenario in expected.items():
        parsed = make_parsed(category, 8.0) if category != "seru" else {
            "kategori_utama": "seru",
            "skor": {"lucu": 1.0, "seru": 8.0, "romantis": 0.0},
            "layak_render": True,
            "ringkasan_visual": "x",
            "hud_verbatim": [],
            "hud_events": [],
            "proper_noun_corrections": [],
        }
        assert scenario_for_qwen(normalize_qwen_parsed(parsed)) == scenario


def test_low_score_group_interaction_is_not_erased_into_other() -> None:
    parsed = make_parsed("grup", 3.5)
    parsed["layak_render"] = True  # model claims layak; machine rule fixes only that
    normalized = normalize_qwen_parsed(parsed)
    assert normalized["kategori_utama"] == "grup"
    assert normalized["layak_render"] is False
    candidates = build_candidates_from_slices(
        [slice_result(0, 0, 180, normalized)], make_segments(180.0), 180.0, JOB_ID,
        {"worker_commit": "abc"},
    )
    assert candidates[0]["scenario"] == "GROUP_INTERACTION"
    assert candidates[0]["layak_render"] is False
    assert candidates[0]["hook_text"] == ""


def test_hud_override_only_breaks_generic_categories() -> None:
    grup = normalize_qwen_parsed(make_parsed("grup", 8.0, hud_events=["HUD_KILL_FEED"]))
    assert scenario_for_qwen(grup) == "GROUP_INTERACTION"
    netral = normalize_qwen_parsed(make_parsed("netral", 1.0, hud_events=["HUD_KILL_FEED"]))
    assert scenario_for_qwen(netral) == "COMBAT_ACTION"


def test_prompt_states_category_and_layak_are_separate() -> None:
    prompt = build_qwen_user_prompt(150.0, 330.0, 411.3, [168.0, 204.0], "[150.0-158.0] halo")
    assert "grup" in prompt and "kejar_kejaran" in prompt and "polisi" in prompt
    assert "WALAUPUN skornya rendah" in prompt
    assert "momen_mulai_detik" in prompt
    assert "150.0 sampai 330.0" in prompt


def test_normalize_rejects_invalid_category_and_score_key() -> None:
    with pytest.raises(ValueError):
        normalize_qwen_parsed(make_parsed("horor", 8.0))
    bad = make_parsed("lucu", 8.0)
    bad["skor"]["horor"] = 5.0
    with pytest.raises(ValueError):
        normalize_qwen_parsed(bad)


# ---------------------------------------------------------------------------
# Candidate building: bounds, offsets, dedupe, honesty
# ---------------------------------------------------------------------------


def test_411s_yields_multiple_bounded_candidates_with_absolute_offsets() -> None:
    results = [
        slice_result(0, 0, 180, make_parsed("lucu", 8.0, (20.0, 70.0)), hook="hook satu"),
        slice_result(1, 150, 330, make_parsed("grup", 4.0, (200.0, 260.0))),
        slice_result(2, 300, 411.3, make_parsed("polisi", 7.0, (340.0, 400.0)), hook="hook tiga"),
    ]
    candidates = build_candidates_from_slices(
        results, make_segments(), 411.3, JOB_ID, {"worker_commit": "abc"}
    )
    assert len(candidates) == 3
    for cand in candidates:
        assert 15.0 <= cand["window_duration_sec"] <= 90.0
        assert cand["window_duration_sec"] < 411.3
        assert 0.0 <= cand["window_start_sec"] <= cand["core_start_sec"]
        assert cand["core_end_sec"] <= cand["window_end_sec"] <= 411.3
        assert cand["window_start_sec"] <= cand["suggested_trim_in_sec"]
        assert cand["suggested_trim_out_sec"] <= cand["window_end_sec"]
        assert cand["actual_pre_margin_sec"] == pytest.approx(
            cand["core_start_sec"] - cand["window_start_sec"]
        )
        # Speech segments keep absolute VOD timestamps inside the window.
        assert cand["speech_segments"]
        assert all(
            cand["window_start_sec"] - 10.0 <= s["start_sec"] < cand["window_end_sec"]
            for s in cand["speech_segments"]
        )
    assert [c["scenario"] for c in candidates] == [
        "COMEDIC_MOMENT",
        "GROUP_INTERACTION",
        "POLICE_ENCOUNTER",
    ]
    assert candidates[1]["core_start_sec"] == 200.0
    assert candidates[2]["speech_segments"][0]["start_sec"] >= 330.0


def test_overlap_duplicate_candidates_dedupe_to_higher_score() -> None:
    results = [
        slice_result(0, 0, 180, make_parsed("lucu", 6.5, (150.0, 178.0)), hook="hook a"),
        slice_result(1, 150, 330, make_parsed("grup", 9.0, (152.0, 180.0)), hook="hook b"),
        slice_result(2, 300, 411.3, make_parsed("polisi", 7.0, (340.0, 400.0)), hook="hook c"),
    ]
    candidates = build_candidates_from_slices(
        results, make_segments(), 411.3, JOB_ID, {"worker_commit": "abc"}
    )
    assert len(candidates) == 2
    kept = candidates[0]
    assert kept["scenario"] == "GROUP_INTERACTION"
    assert kept["provenance"]["merged_slice_indices"] == [0, 1]


def test_placeholder_honesty_no_invented_measurements() -> None:
    results = [slice_result(0, 0, 180, make_parsed("lucu", 8.0, (20.0, 70.0)), hook="h")]
    cand = build_candidates_from_slices(
        results, make_segments(180.0), 180.0, JOB_ID, {"worker_commit": "abc"}
    )[0]
    assert "suggested_crop_offset_x" not in cand
    assert "acoustic_events" not in cand
    assert cand["confidence"] is None
    evidence = cand["evidence_quality"]
    assert "audio_coverage_pct" not in evidence
    assert "visual_coverage_pct" not in evidence
    assert "peak_motion_intensity" not in evidence
    assert "has_clipping_or_glitch" not in evidence
    # Speech coverage is measured from the actual segments in the window.
    assert 0.0 < evidence["speech_coverage_pct"] < 1.0
    breakdown = cand["score_breakdown"]
    assert "audio_component" not in breakdown
    assert "visual_component" not in breakdown
    assert "concordance_bonus" not in breakdown
    assert breakdown["qwen_max_score_10"] == 8.0
    # Ranking is the raw label discounted by measured signals (this
    # fixture has sparse words and no validated attention beat); the
    # raw label above stays untouched and penalties are recorded.
    assert breakdown["final_score"] == cand["ranking_score"] < 0.8
    assert breakdown["ranking_penalties"]


def test_short_input_candidate_stays_bounded() -> None:
    segments = [
        {
            "start_sec": 0.0,
            "end_sec": 1.0,
            "text": "halo dunia",
            "words": [{"word": "halo", "start_sec": 0.0, "end_sec": 0.5}],
        }
    ]
    legacy = {
        "kategori_utama": "seru",
        "skor": {"lucu": 1.0, "seru": 8.0, "romantis": 0.0},
        "layak_render": True,
        "ringkasan_visual": "aksi",
        "hud_verbatim": ["$500"],
        "hud_events": ["HUD_MONEY_TRANSFER"],
        "proper_noun_corrections": [],
    }
    cand = build_candidates_from_slices(
        [slice_result(0, 0, 30, legacy, hook="hook")], segments, 30.0, JOB_ID,
        {"worker_commit": "abc"},
    )[0]
    assert cand["scenario"] == "CONFRONTATION"
    assert 15.0 <= cand["window_duration_sec"] <= 30.0
    assert cand["window_end_sec"] <= 30.0


# ---------------------------------------------------------------------------
# qwen_raw schema v2 validation
# ---------------------------------------------------------------------------


def qwen_raw_payload(complete: bool, slices: list[dict]) -> dict:
    first = slices[0]
    return {
        "model": "unsloth/Qwen3-VL-8B-Instruct-bnb-4bit",
        "quantization": "bnb-4bit-prequantized",
        "raw": first["raw"],
        "parsed": first["parsed"],
        "hook_text": first["hook_text"],
        "frame_times_sec": first["frame_times_sec"],
        "duration_sec": 411.3,
        "schema_version": 2,
        "complete": complete,
        "slices": [
            {
                "slice_index": s["slice_index"],
                "slice_start_sec": s["slice_start_sec"],
                "slice_end_sec": s["slice_end_sec"],
                "raw": s["raw"],
                "parsed": s["parsed"],
                "hook_text": s["hook_text"],
                "frame_times_sec": s["frame_times_sec"],
                "timings_sec": {},
            }
            for s in slices
        ],
    }


def test_qwen_raw_partial_is_shape_valid_but_not_complete() -> None:
    partial = qwen_raw_payload(False, [slice_result(0, 0, 180, make_parsed("lucu", 8.0))])
    assert validate_restored_qwen(partial)
    assert not qwen_raw_is_complete(partial)
    full = qwen_raw_payload(
        True,
        [
            slice_result(0, 0, 180, make_parsed("lucu", 8.0)),
            slice_result(1, 150, 330, make_parsed("grup", 4.0)),
            slice_result(2, 300, 411.3, make_parsed("polisi", 7.0)),
        ],
    )
    assert validate_restored_qwen(full)
    assert qwen_raw_is_complete(full)


def test_qwen_raw_legacy_single_slice_still_complete() -> None:
    legacy = {
        "model": "Qwen/Qwen2.5-VL-7B-Instruct",
        "quantization": "4-bit",
        "raw": "{}",
        "parsed": {
            "kategori_utama": "seru",
            "skor": {"lucu": 1.0, "seru": 8.0, "romantis": 0.0},
            "layak_render": True,
            "ringkasan_visual": "aksi",
            "hud_verbatim": [],
            "hud_events": [],
            "proper_noun_corrections": [],
        },
        "hook_text": "hook",
        "frame_times_sec": [3.0, 9.0, 15.0, 21.0, 27.0],
        "duration_sec": 30.0,
    }
    assert validate_restored_qwen(legacy)
    assert qwen_raw_is_complete(legacy)


# ---------------------------------------------------------------------------
# run_pipeline integration with faked model boundaries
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
    shape = (25,)

    def __getitem__(self, key):
        return self


SLICE_RESPONSES = {
    0.0: ("lucu", 8.0, (20.0, 70.0)),
    150.0: ("grup", 4.0, (200.0, 260.0)),
    300.0: ("polisi", 7.0, (340.0, 400.0)),
}


class _FakeProcessor:
    """Answers from the prompt the pipeline actually built."""

    def __init__(self, calls: dict) -> None:
        self._calls = calls
        self._pending = ""

    def apply_chat_template(self, msgs, tokenize=False, add_generation_prompt=True):
        text = "\n".join(
            part.get("text", "")
            for msg in msgs
            for part in msg["content"]
            if isinstance(part, dict)
        )
        self._calls["prompts"].append(text)
        self._calls.setdefault("image_counts", []).append(
            sum(
                1
                for msg in msgs
                for part in msg["content"]
                if isinstance(part, dict) and part.get("type") == "image"
            )
        )
        if "hook pembuka" in text:
            self._pending = "Siapa yang berani menantang mereka?"
        else:
            match = re.search(r"Analisis slice ([\d.]+) sampai", text)
            start = float(match.group(1)) if match else 0.0
            category, score, moment = SLICE_RESPONSES[start]
            self._pending = json.dumps(make_parsed(category, score, moment))
        return "prompt"
    def __call__(self, text=None, images=None, videos=None, padding=True, return_tensors=None, do_resize=True):
        self._calls.setdefault("processor_do_resize", []).append(do_resize)
        return _FakeInputs()

    def decode(self, ids, skip_special_tokens=True):
        return self._pending

    @property
    def tokenizer(self):
        return object()

    @property
    def feature_extractor(self):
        return object()


@pytest.fixture()
def colab_fakes_411(monkeypatch, tmp_path):
    calls = {
        "whisper_load": 0,
        "qwen_load": 0,
        "frames": 0,
        "prompts": [],
        "model_downloads": [],
        "generate_kwargs": [],
    }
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
            return _FakeProcessor(calls)

    class _FakeBitsAndBytesConfig:
        def __init__(self, *args, **kwargs):
            pass

    class _FakeQwen3Model:
        @classmethod
        def from_pretrained(cls, *args, **kwargs):
            calls["qwen_load"] += 1
            calls["qwen_load_args"] = args
            calls["qwen_load_kwargs"] = kwargs
            calls["qwen_loader_class"] = cls.__name__

            def _generate(**kw):
                calls["generate_kwargs"].append(kw)
                return _FakeGenIds()

            return SimpleNamespace(
                generate=_generate,
                hf_device_map={"model.layers.0": 0, "lm_head": "cuda:0"},
                dtype="torch.float16",
                config=SimpleNamespace(_attn_implementation="sdpa"),
            )

    def _fake_pipeline(task, model=None, tokenizer=None, feature_extractor=None, dtype=None):
        chunks = []
        for seg in make_segments():
            for word in seg["words"]:
                chunks.append(
                    {"text": word["word"], "timestamp": [word["start_sec"], word["end_sec"]]}
                )
        return lambda audio, **kwargs: {"text": "dialog pada", "chunks": chunks}

    transformers.AutoModelForSpeechSeq2Seq = _FakeWhisperModel
    transformers.AutoProcessor = _FakeAutoProcessor
    transformers.BitsAndBytesConfig = _FakeBitsAndBytesConfig
    transformers.Qwen2_5_VLForConditionalGeneration = _FakeQwen3Model
    transformers.Qwen3VLForConditionalGeneration = _FakeQwen3Model
    transformers.pipeline = _fake_pipeline
    monkeypatch.setitem(sys.modules, "transformers", transformers)

    hf_cache = tmp_path / "hf-cache"

    def _fake_snapshot_download(repo_id, allow_patterns=None):
        calls["model_downloads"].append((repo_id, tuple(allow_patterns or ())))
        repo_dir = hf_cache / f"models--{repo_id.replace('/', '--')}"
        blobs = repo_dir / "blobs"
        snapshot = repo_dir / "snapshots" / "test-revision"
        blobs.mkdir(parents=True, exist_ok=True)
        snapshot.mkdir(parents=True, exist_ok=True)
        size = 1024 if "whisper" in repo_id else 4096
        # Real HF layout: physical files under blobs/, snapshot
        # entries are symlinks into blobs/. Byte accounting must
        # count each downloaded byte once, not once per link.
        (blobs / "model-blob").write_bytes(b"x" * size)
        (blobs / "config-blob").write_text("{}", encoding="utf-8")
        for name, blob in (
            ("model.safetensors", "model-blob"),
            ("config.json", "config-blob"),
        ):
            link = snapshot / name
            if not link.exists():
                link.symlink_to(blobs / blob)
        return str(snapshot)

    huggingface_hub = types.ModuleType("huggingface_hub")
    huggingface_hub.snapshot_download = _fake_snapshot_download
    huggingface_hub.constants = SimpleNamespace(HF_HUB_CACHE=str(hf_cache))
    monkeypatch.setitem(sys.modules, "huggingface_hub", huggingface_hub)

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
                return 12339  # 411.3s at 30fps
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
    def _fake_process_vision_info(msgs, image_patch_size=None):
        calls.setdefault("image_patch_sizes", []).append(image_patch_size)
        return [], []

    qwen_vl_utils.process_vision_info = _fake_process_vision_info
    monkeypatch.setitem(sys.modules, "qwen_vl_utils", qwen_vl_utils)

    monkeypatch.setattr(
        subprocess, "run", lambda *args, **kwargs: SimpleNamespace(returncode=0)
    )
    monkeypatch.setattr(pipeline_mod, "install_dependencies", lambda: None)
    monkeypatch.setattr(
        Image, "fromarray", lambda arr, mode=None: Image.new("RGB", (1920, 1080))
    )
    return calls


def _make_args(tmp_path: Path, resume_from_stage: str = "transcribe") -> argparse.Namespace:
    video = tmp_path / "vod.mp4"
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


def test_run_pipeline_411s_slices_once_loaded_models(tmp_path, colab_fakes_411) -> None:
    calls = colab_fakes_411
    assert run_pipeline(_make_args(tmp_path)) == 0
    out = tmp_path / "output"
    assert calls["whisper_load"] == 1
    assert calls["qwen_load"] == 1
    assert [repo_id for repo_id, _patterns in calls["model_downloads"]] == [        "openai/whisper-large-v3",
        "unsloth/Qwen3-VL-8B-Instruct-bnb-4bit",
    ]
    assert calls["frames"] == 15  # 5 frames x 3 slices, extracted once each

    qwen_raw = json.loads((out / "qwen_raw.json").read_text(encoding="utf-8"))
    assert qwen_raw["complete"] is True
    assert qwen_raw["model"] == "unsloth/Qwen3-VL-8B-Instruct-bnb-4bit"
    assert qwen_raw["quantization"] == "bnb-4bit-prequantized"
    assert qwen_raw["schema_version"] == 2
    assert [s["slice_index"] for s in qwen_raw["slices"]] == [0, 1, 2]
    assert qwen_raw["parsed"]["kategori_utama"] == "lucu"  # first-slice mirror
    assert "qwen_generate_sec" in qwen_raw["timings_sec"]
    assert "whisper_transcribe_sec" in qwen_raw["timings_sec"]
    assert "frame_extract_sec" in qwen_raw["timings_sec"]
    for timing_name in (
        "whisper_download_sec",
        "whisper_load_sec",
        "qwen_download_sec",
        "qwen_load_sec",
    ):
        assert qwen_raw["timings_sec"][timing_name] >= 0
    assert qwen_raw["model_timings"]["whisper"]["download_status"] == "ok"
    assert qwen_raw["model_timings"]["whisper"]["downloaded_bytes"] == 1026
    assert qwen_raw["model_timings"]["whisper"]["snapshot_bytes"] == 1026
    assert qwen_raw["model_timings"]["whisper"]["load_sec"] >= 0
    assert qwen_raw["model_timings"]["qwen"]["download_status"] == "ok"
    assert qwen_raw["model_timings"]["qwen"]["downloaded_bytes"] == 4098
    assert qwen_raw["model_timings"]["qwen"]["snapshot_bytes"] == 4098
    assert qwen_raw["model_timings"]["qwen"]["load_sec"] >= 0
    assert qwen_raw["model_timings"]["qwen"]["load_includes_download"] is False
    # Qwen load is pinned (fp16, cuda, sdpa, low CPU mem) and the
    # placement evidence from the loaded model rides model_timings.
    load_kwargs = calls["qwen_load_kwargs"]
    assert load_kwargs["dtype"] == "float16"
    assert load_kwargs["device_map"] == "cuda"
    assert load_kwargs["attn_implementation"] == "sdpa"
    assert load_kwargs["low_cpu_mem_usage"] is True
    # Pre-quantized checkpoint: no second runtime quantization, and
    # Qwen3 preprocessing uses patch 16 with do_resize=False.
    assert "quantization_config" not in load_kwargs
    assert calls["qwen_load_args"] == ("unsloth/Qwen3-VL-8B-Instruct-bnb-4bit",)
    assert calls["image_patch_sizes"] and set(calls["image_patch_sizes"]) == {16}
    assert calls["processor_do_resize"] and set(calls["processor_do_resize"]) == {False}
    qwen_timing = qwen_raw["model_timings"]["qwen"]
    assert qwen_timing["device_map_all_cuda"] is True
    assert qwen_timing["device_map_devices"] == ["cuda:0"]
    assert qwen_timing["model_dtype"] == "torch.float16"
    assert qwen_timing["attn_implementation"] == "sdpa"
    assert qwen_timing["gpu_allocated_mb"] == 123.5
    assert qwen_timing["gpu_reserved_mb"] == 234.6
    assert qwen_timing["gpu_max_allocated_mb"] == 123.5
    assert qwen_timing["gpu_max_reserved_mb"] == 234.6
    assert "frame_wait_sec" in qwen_raw["timings_sec"]
    # Hook generates carry no image; slice generates carry 10.
    for prompt, image_count in zip(
        calls["prompts"], calls["image_counts"], strict=True
    ):
        if "hook pembuka" in prompt:
            assert image_count == 0
        elif "Analisis slice" in prompt:
            assert image_count == 10
    # Generation cap: slice JSON calls use the shared constant, hook
    # calls keep their small cap, and no call pays repetition_penalty.
    assert QWEN_MAX_NEW_TOKENS == 640
    caps = [kw["max_new_tokens"] for kw in calls["generate_kwargs"]]
    assert caps.count(QWEN_MAX_NEW_TOKENS) == 3
    assert all(cap in (QWEN_MAX_NEW_TOKENS, 64) for cap in caps)
    assert all("repetition_penalty" not in kw for kw in calls["generate_kwargs"])
    # Per-slice token accounting from the fake tensors (prompt shape
    # 10, generated shape 25, no retry). Tokens/sec is null when the
    # fake generate rounds to zero seconds, positive otherwise.
    for entry in qwen_raw["slices"]:
        slice_timings = entry["timings_sec"]
        assert slice_timings["frame_extract_sec"] >= 0
        assert slice_timings["frame_wait_sec"] >= 0
        assert slice_timings["prompt_tokens"] == 10
        assert slice_timings["generated_tokens"] == 25
        assert slice_timings["qwen_retry_count"] == 0
        tps = slice_timings["generation_tokens_per_sec"]
        assert tps is None or tps > 0

    data = json.loads((out / "candidates.json").read_text(encoding="utf-8"))
    candidates = data["candidates"]
    assert len(candidates) == 3
    assert all(15.0 <= c["window_duration_sec"] <= 90.0 for c in candidates)
    assert all(c["window_duration_sec"] < 411.3 for c in candidates)
    assert [c["scenario"] for c in candidates] == [
        "COMEDIC_MOMENT",
        "GROUP_INTERACTION",
        "POLICE_ENCOUNTER",
    ]
    # Hook only where layak; the low-score group candidate keeps its
    # category, gets no hook generate, and stays PENDING for review.
    assert candidates[0]["hook_text"]
    assert candidates[1]["hook_text"] == ""
    assert candidates[1]["layak_render"] is False
    assert candidates[2]["hook_text"]
    assert data["summary"]["layak_count"] == 2
    assert data["summary"]["slices"] == 3
    assert data["summary"]["model_timings"] == qwen_raw["model_timings"]
    done = json.loads((out / ".done").read_text(encoding="utf-8"))
    assert done == {"job_id": JOB_ID, "candidates": 3, "layak_render": True}
    progress = json.loads((out / "progress.json").read_text(encoding="utf-8"))
    assert progress["stage"] == "done"
    assert "pipeline_total_sec" in progress["timings_sec"]
    assert progress["model_timings"] == qwen_raw["model_timings"]
    # Slice prompts carry only that slice's transcript.
    slice_prompts = [p for p in calls["prompts"] if "Analisis slice" in p]
    assert len(slice_prompts) == 3
    assert "[400.0-408.0]" not in slice_prompts[0]


def test_validate_resume_from_complete_slices_skips_models(tmp_path, colab_fakes_411) -> None:
    calls = colab_fakes_411
    out = tmp_path / "output"
    out.mkdir(parents=True)
    (out / "whisper.json").write_text(
        json.dumps(
            {
                "model": "openai/whisper-large-v3-turbo",
                "language": "indonesian",
                "text": "dialog pada",
                "segments": make_segments(),
            }
        ),
        encoding="utf-8",
    )
    payload = qwen_raw_payload(
        True,
        [
            slice_result(0, 0, 180, make_parsed("lucu", 8.0, (20.0, 70.0)), hook="hook satu"),
            slice_result(1, 150, 330, make_parsed("grup", 4.0, (200.0, 260.0))),
            slice_result(2, 300, 411.3, make_parsed("polisi", 7.0, (340.0, 400.0)), hook="hook tiga"),
        ],
    )
    (out / "qwen_raw.json").write_text(json.dumps(payload), encoding="utf-8")
    assert run_pipeline(_make_args(tmp_path, resume_from_stage="validate")) == 0
    assert calls["whisper_load"] == 0
    assert calls["qwen_load"] == 0
    assert calls["model_downloads"] == []
    assert calls["frames"] == 0
    data = json.loads((out / "candidates.json").read_text(encoding="utf-8"))
    assert len(data["candidates"]) == 3
    assert data["summary"]["model_timings"] == {"whisper": None, "qwen": None}
    assert data["candidates"][1]["scenario"] == "GROUP_INTERACTION"


def test_analyze_resume_reuses_partial_slices(tmp_path, colab_fakes_411) -> None:
    calls = colab_fakes_411
    out = tmp_path / "output"
    out.mkdir(parents=True)
    (out / "whisper.json").write_text(
        json.dumps(
            {
                "model": "openai/whisper-large-v3-turbo",
                "language": "indonesian",
                "text": "dialog pada",
                "segments": make_segments(),
            }
        ),
        encoding="utf-8",
    )
    partial = qwen_raw_payload(
        False,
        [slice_result(0, 0, 180, make_parsed("lucu", 8.0, (20.0, 70.0)), hook="hook satu")],
    )
    (out / "qwen_raw.json").write_text(json.dumps(partial), encoding="utf-8")
    assert run_pipeline(_make_args(tmp_path, resume_from_stage="analyze")) == 0
    assert calls["whisper_load"] == 0
    assert calls["qwen_load"] == 1
    assert [repo_id for repo_id, _patterns in calls["model_downloads"]] == [
        "unsloth/Qwen3-VL-8B-Instruct-bnb-4bit"
    ]
    assert calls["frames"] == 10  # only slices 1 and 2 extracted
    slice_prompts = [p for p in calls["prompts"] if "Analisis slice" in p]
    assert len(slice_prompts) == 2
    qwen_raw = json.loads((out / "qwen_raw.json").read_text(encoding="utf-8"))
    assert qwen_raw["complete"] is True
    assert len(qwen_raw["slices"]) == 3

def test_analyze_resume_discards_partial_slices_from_other_vlm(tmp_path, colab_fakes_411) -> None:
    calls = colab_fakes_411
    out = tmp_path / "output"
    out.mkdir(parents=True)
    (out / "whisper.json").write_text(
        json.dumps(
            {
                "model": "openai/whisper-large-v3-turbo",
                "language": "indonesian",
                "text": "dialog pada",
                "segments": make_segments(),
            }
        ),
        encoding="utf-8",
    )
    partial = qwen_raw_payload(
        False,
        [slice_result(0, 0, 180, make_parsed("lucu", 8.0, (20.0, 70.0)), hook="hook satu")],
    )
    # Partial slices produced by the Qwen2.5 fallback must not be
    # reused under the default Qwen3 provenance.
    partial["model"] = "Qwen/Qwen2.5-VL-7B-Instruct"
    partial["quantization"] = "4-bit"
    (out / "qwen_raw.json").write_text(json.dumps(partial), encoding="utf-8")
    assert run_pipeline(_make_args(tmp_path, resume_from_stage="analyze")) == 0
    assert calls["frames"] == 15  # all three slices re-analyzed
    slice_prompts = [p for p in calls["prompts"] if "Analisis slice" in p]
    assert len(slice_prompts) == 3
    qwen_raw = json.loads((out / "qwen_raw.json").read_text(encoding="utf-8"))
    assert qwen_raw["model"] == "unsloth/Qwen3-VL-8B-Instruct-bnb-4bit"
    assert qwen_raw["complete"] is True


def test_slice_done_progress_reports_slices_completed(
    tmp_path, colab_fakes_411, monkeypatch
) -> None:
    # The runner downloads the partial qwen_raw.json when progress
    # reports a higher slices_completed than it has recorded, so the
    # slice-done progress write must carry the count (live job
    # mxj1purn lost finished slices because nothing signaled growth).
    out = tmp_path / "output"
    out.mkdir(parents=True)
    (out / "whisper.json").write_text(
        json.dumps(
            {
                "model": "openai/whisper-large-v3-turbo",
                "language": "indonesian",
                "text": "dialog pada",
                "segments": make_segments(),
            }
        ),
        encoding="utf-8",
    )
    partial = qwen_raw_payload(
        False,
        [slice_result(0, 0, 180, make_parsed("lucu", 8.0, (20.0, 70.0)), hook="hook satu")],
    )
    (out / "qwen_raw.json").write_text(json.dumps(partial), encoding="utf-8")
    seen: list[dict] = []
    real_write_progress = pipeline_mod.write_progress

    def capturing_write_progress(progress_path, stage, percent, message, **extra):
        seen.append(
            {
                "stage": stage,
                "message": message,
                "slices_completed": extra.get("slices_completed"),
                "slices_total": extra.get("slices_total"),
                "slice_timings": extra.get("slice_timings"),
            }
        )
        return real_write_progress(progress_path, stage, percent, message, **extra)

    monkeypatch.setattr(pipeline_mod, "write_progress", capturing_write_progress)
    assert run_pipeline(_make_args(tmp_path, resume_from_stage="analyze")) == 0
    slice_done = [
        (s["stage"], s["slices_completed"], s["slices_total"])
        for s in seen
        if s["slices_completed"] is not None and " done " in s["message"]
    ]
    assert slice_done == [("analyzing", 2, 3), ("analyzing", 3, 3)]
    # Before each slice generate, progress names the slice in flight
    # with the current completed count (1 restored, then 2).
    generating = [s for s in seen if " generating " in s["message"]]
    assert [s["slices_completed"] for s in generating] == [1, 2]
    assert "Qwen slice 2/3 generating" in generating[0]["message"]
    assert "Qwen slice 3/3 generating" in generating[1]["message"]
    # Slice-done writes carry that slice's timing fields.
    done_writes = [s for s in seen if " done " in s["message"]]
    for write in done_writes:
        assert write["slice_timings"]["prompt_tokens"] == 10
        assert write["slice_timings"]["generated_tokens"] == 25
        assert write["slice_timings"]["qwen_retry_count"] == 0
    # The next slice's "generating" announce must still carry the last
    # completed slice's timings: live job mxj5f6s3 lost every
    # colab_cli_slice_timing log line because the announce overwrote
    # progress.json seconds after slice-done, before the runner poll.
    assert generating[1]["slice_timings"] is not None
    assert generating[1]["slice_timings"]["generated_tokens"] == 25
    # And the final done write retains them too.
    final = [s for s in seen if s["stage"] == "done"]
    assert final and final[-1]["slice_timings"]["generated_tokens"] == 25


# ---------------------------------------------------------------------------
# Model download/load timing
# ---------------------------------------------------------------------------


def test_measure_model_download_reports_delta_and_snapshot_bytes(tmp_path, monkeypatch) -> None:
    hf_cache = tmp_path / "hf-cache"
    repo_dir = hf_cache / "models--openai--whisper-large-v3-turbo"
    (repo_dir / "blobs").mkdir(parents=True)
    (repo_dir / "blobs" / "existing").write_bytes(b"x" * 100)
    seen = {}

    def fake_snapshot_download(repo_id, allow_patterns=None):
        seen["repo_id"] = repo_id
        seen["allow_patterns"] = tuple(allow_patterns or ())
        blobs = repo_dir / "blobs"
        snapshot = repo_dir / "snapshots" / "rev"
        snapshot.mkdir(parents=True)
        # Real HF layout: physical blobs, snapshot symlinks to them.
        # Counting the whole repo dir with follow-links would report
        # 2052 downloaded bytes for this 1026 byte snapshot.
        (blobs / "model-blob").write_bytes(b"x" * 1024)
        (blobs / "config-blob").write_text("{}", encoding="utf-8")
        (snapshot / "model.safetensors").symlink_to(blobs / "model-blob")
        (snapshot / "config.json").symlink_to(blobs / "config-blob")
        return str(snapshot)

    hub = types.ModuleType("huggingface_hub")
    hub.snapshot_download = fake_snapshot_download
    hub.constants = SimpleNamespace(HF_HUB_CACHE=str(hf_cache))
    monkeypatch.setitem(sys.modules, "huggingface_hub", hub)

    timings = StageTimings()
    result = measure_model_download(
        "openai/whisper-large-v3-turbo", timings, "whisper_download_sec"
    )
    assert seen["repo_id"] == "openai/whisper-large-v3-turbo"
    assert "*.safetensors" not in seen["allow_patterns"]
    assert "model.safetensors" in seen["allow_patterns"]
    assert "model-*-of-*.safetensors" in seen["allow_patterns"]
    assert "*.json" in seen["allow_patterns"]
    assert "*.bin" not in seen["allow_patterns"]
    assert "*.msgpack" not in seen["allow_patterns"]
    assert result["download_status"] == "ok"
    assert result["download_sec"] == timings.get("whisper_download_sec")
    assert result["downloaded_bytes"] == 1026
    assert result["snapshot_bytes"] == 1026
    assert result["load_includes_download"] is False


def test_measure_model_download_failure_is_honest_and_non_fatal(tmp_path, monkeypatch) -> None:
    hub = types.ModuleType("huggingface_hub")

    def fail_snapshot_download(repo_id, allow_patterns=None):
        raise RuntimeError("network down")

    hub.snapshot_download = fail_snapshot_download
    hub.constants = SimpleNamespace(HF_HUB_CACHE=str(tmp_path / "hf-cache"))
    monkeypatch.setitem(sys.modules, "huggingface_hub", hub)

    timings = StageTimings()
    result = measure_model_download(
        "Qwen/Qwen2.5-VL-7B-Instruct", timings, "qwen_download_sec"
    )
    assert result["download_status"] == "failed"
    assert result["download_sec"] == timings.get("qwen_download_sec")
    assert result["downloaded_bytes"] == 0
    assert result["snapshot_bytes"] is None
    assert result["load_includes_download"] is True


def test_measure_model_download_unavailable_reports_null(monkeypatch) -> None:
    monkeypatch.setitem(sys.modules, "huggingface_hub", types.ModuleType("huggingface_hub"))
    timings = StageTimings()
    result = measure_model_download(
        "openai/whisper-large-v3-turbo", timings, "whisper_download_sec"
    )
    assert result["download_status"] == "unavailable"
    assert result["download_sec"] is None
    assert result["downloaded_bytes"] is None
    assert result["snapshot_bytes"] is None
    assert timings.get("whisper_download_sec") is None


def test_measure_model_download_dedupe_fallback_without_blobs(tmp_path, monkeypatch) -> None:
    # Nonstandard cache with no blobs dir: the whole-repo delta must
    # still dedupe by inode, so a second link to one physical file
    # is not counted as extra downloaded bytes.
    hf_cache = tmp_path / "hf-cache"
    repo_dir = hf_cache / "models--openai--whisper-large-v3-turbo"

    def fake_snapshot_download(repo_id, allow_patterns=None):
        snapshot = repo_dir / "snapshots" / "rev"
        shared = repo_dir / "shared"
        snapshot.mkdir(parents=True)
        shared.mkdir(parents=True)
        (snapshot / "model.safetensors").write_bytes(b"x" * 1024)
        (shared / "config.json").write_text("{}", encoding="utf-8")
        (snapshot / "config.json").symlink_to(shared / "config.json")
        return str(snapshot)

    hub = types.ModuleType("huggingface_hub")
    hub.snapshot_download = fake_snapshot_download
    hub.constants = SimpleNamespace(HF_HUB_CACHE=str(hf_cache))
    monkeypatch.setitem(sys.modules, "huggingface_hub", hub)

    result = measure_model_download(
        "openai/whisper-large-v3-turbo", StageTimings(), "whisper_download_sec"
    )
    assert result["download_status"] == "ok"
    assert result["downloaded_bytes"] == 1026
    assert result["snapshot_bytes"] == 1026


def test_record_peak_memory_preserves_timing_fields(tmp_path) -> None:
    progress = tmp_path / "progress.json"
    progress.write_text(
        json.dumps(
            {
                "stage": "transcribing",
                "timings_sec": {"whisper_download_sec": 12.5},
                "model_timings": {"whisper": {"download_status": "ok"}, "qwen": None},
            }
        ),
        encoding="utf-8",
    )
    # Bare call merges earned timings from the existing progress file.
    record_peak_memory(progress, "analyzing", 55, "Running Qwen...")
    payload = json.loads(progress.read_text(encoding="utf-8"))
    assert payload["timings_sec"] == {"whisper_download_sec": 12.5}
    assert payload["model_timings"]["whisper"]["download_status"] == "ok"
    # Fresh extras win over the merged copy.
    record_peak_memory(
        progress,
        "analyzing",
        55,
        "Running Qwen...",
        timings_sec={"qwen_download_sec": 3.0},
        model_timings={"whisper": None, "qwen": {"download_status": "ok"}},
    )
    payload = json.loads(progress.read_text(encoding="utf-8"))
    assert payload["timings_sec"] == {"qwen_download_sec": 3.0}
    assert payload["model_timings"]["qwen"]["download_status"] == "ok"


def test_qwen_prompt_caps_hud_and_escapes_attention_quotes() -> None:
    prompt = build_qwen_user_prompt(0.0, 180.0, 411.3, [18.0], "[0.0-8.0] halo")
    assert "hud_verbatim, MAKSIMAL 6 item" in prompt
    assert 'escape tanda kutipnya di dalam JSON (tulis \\")' in prompt


# ---------------------------------------------------------------------------
# Notebook mirror
# ---------------------------------------------------------------------------


def test_notebook_mirrors_taxonomy_slicing_and_honesty() -> None:
    nb = json.loads(NOTEBOOK_PATH.read_text(encoding="utf-8"))
    source = "\n".join("".join(cell["source"]) for cell in nb["cells"])
    for token in (
        "SLICE_SEC = 180",
        "SLICE_OVERLAP_SEC = 30",
        '"grup": "GROUP_INTERACTION"',
        '"kejar_kejaran": "VEHICLE_PURSUIT"',
        '"polisi": "POLICE_ENCOUNTER"',
        "plan_slices",
        "build_candidates_from_slices",
        "momen_mulai_detik",
        '"complete"',
        "MODEL_TIMINGS",
        "snapshot_download",
        "whisper_download_sec",
        "qwen_download_sec",
        "downloaded_bytes",
        "snapshot_bytes",
        '"model_timings": dict(MODEL_TIMINGS)',
        "QWEN_MAX_NEW_TOKENS = 640",
        "max_new_tokens=QWEN_MAX_NEW_TOKENS",
        "MAKSIMAL 6 item",
        "_physical_path_size_bytes",
        "_cache_downloaded_bytes_delta",
        '"prompt_tokens"',
        '"generated_tokens"',
        '"qwen_retry_count"',
        '"generation_tokens_per_sec"',
        '"frame_wait_sec"',
        '"device_map": "cuda"',
        '"attn_implementation": "sdpa"',
        '"dtype": torch.float16',
        '"low_cpu_mem_usage": True',
        "_qwen_placement_evidence",
        "_OPENCV_UNDECODABLE_VIDEO_PATHS",
        "_build_qwen_json_retry_messages",
        "CORE_TARGET_MIN_SEC = 25.0",
        "_expand_core_to_complete_beat",
        "_ranking_score_with_honesty_penalties",
        "Kebanyakan slice yang wajar berada di 3-6",
        "target 25-45 detik",
    ):
        assert token in source, token
    assert "max_new_tokens=1200" not in source
    assert "repetition_penalty=" not in source
    assert 'device_map="auto"' not in source
    assert "frames[nearest]" not in source
    assert "TERPENDEK" not in source
    assert '"suggested_crop_offset_x": 0.50' not in source
    assert '"audio_coverage_pct": 1.0' not in source


# ---------------------------------------------------------------------------
# Hook grounding, shorter cores, attention-beat opening (2026-12-11)
# ---------------------------------------------------------------------------

from worker.colab_pipeline import (  # noqa: E402
    build_hook_prompt,
    draft_hook_text,
    validate_attention_beat,
)


def _attention_segments() -> list[dict]:
    segments = [
        {
            "start_sec": float(t),
            "end_sec": float(t + 8),
            "text": f"dialog santai nomor {t}",
            "words": [],
        }
        for t in range(0, 180, 10)
    ]
    segments.append(
        {
            "start_sec": 100.0,
            "end_sec": 106.0,
            "text": "kamu berani menantang aku sekarang",
            "words": [
                {"word": "kamu", "start_sec": 100.0, "end_sec": 100.5},
                {"word": "berani", "start_sec": 100.5, "end_sec": 101.0},
            ],
        }
    )
    return segments


def test_hook_prompt_grounds_in_core_transcript_and_attention_line() -> None:
    prompt = build_hook_prompt(
        "pacarnya marah karena ditinggal pergi",
        "grafiti filsafat di dinding gang",
        attention_line="kamu berani menantang aku sekarang",
    )
    # Core transcript is the primary source and precedes visual context.
    assert prompt.index("Transkrip dialog inti klip (sumber utama hook):") < prompt.index("Ringkasan visual (konteks lokasi saja):")
    assert "pacarnya marah karena ditinggal pergi" in prompt
    assert "kamu berani menantang aku sekarang" in prompt
    assert "ABAIKAN tulisan, grafiti" in prompt
    assert "Maksimal 10 kata" in prompt


def test_draft_hook_without_core_transcript_is_honest_empty() -> None:
    calls = []
    hook = draft_hook_text(
        "   ",
        "grafiti filsafat di dinding gang",
        lambda msgs, max_new_tokens=64: calls.append(msgs) or "hook grafiti",
    )
    assert hook == ""
    assert calls == []


def test_long_unjustified_moment_shortens_to_60s_core() -> None:
    # Score 7 (< 8.0 justify threshold): 110s Qwen moment -> 60s core,
    # window <= 65s, nowhere near the 90s cap.
    parsed = make_parsed("grup", 7.0, moment=(20.0, 130.0))
    core_start, core_end, source = refine_core_bounds(
        0.0, 180.0, parsed, make_segments(180.0), 180.0
    )
    assert source == "qwen_moment_shortened"
    assert core_end - core_start == pytest.approx(60.0)


def test_long_justified_moment_keeps_up_to_83_5s_core() -> None:
    # Score 9 + dense speech (8s per 10s = 0.8 coverage >= 0.35):
    # long arc kept, capped at 83.5s so window+hook fits 90s with context.
    parsed = make_parsed("grup", 9.0, moment=(20.0, 130.0))
    core_start, core_end, source = refine_core_bounds(
        0.0, 180.0, parsed, make_segments(180.0), 180.0
    )
    assert source == "qwen_moment"
    assert core_end - core_start == pytest.approx(83.5)


def test_fallback_cores_are_45s_speech_30s_no_speech() -> None:
    parsed = make_parsed("grup", 7.0)
    start, end, source = refine_core_bounds(
        0.0, 180.0, parsed, make_segments(180.0), 180.0
    )
    assert source == "speech_density"
    assert end - start == pytest.approx(45.0)
    start, end, source = refine_core_bounds(0.0, 180.0, parsed, [], 180.0)
    assert source == "slice_center_no_speech"
    assert end - start == pytest.approx(30.0)


def test_late_attention_beat_reanchors_core_opening() -> None:
    parsed = make_parsed("konfrontasi", 7.0, moment=(20.0, 130.0))
    parsed["attention_line"] = "kamu berani menantang aku sekarang"
    parsed["attention_start_detik"] = 999.0  # raw Qwen time is never trusted
    segments = _attention_segments()
    beat = validate_attention_beat(parsed, segments, 0.0, 180.0)
    assert beat == (100.0, "kamu berani menantang aku sekarang")
    core_start, core_end, _source = refine_core_bounds(
        0.0, 180.0, parsed, segments, 180.0
    )
    # Opens 2s before the beat, keeps the 130s payoff end: 32s core.
    assert core_start == pytest.approx(98.0)
    assert core_end == pytest.approx(130.0)
    candidates = build_candidates_from_slices(
        [slice_result(0, 0, 180, parsed, hook="berani menantang dia?")],
        segments,
        180.0,
        JOB_ID,
        {"worker_commit": "abc"},
    )
    cand = candidates[0]
    assert cand["attention_line"] == "kamu berani menantang aku sekarang"
    assert cand["attention_start_sec"] == pytest.approx(100.0)
    assert cand["attention_offset_sec"] == pytest.approx(2.0)
    assert cand["window_start_sec"] >= cand["core_start_sec"] - 3.0
    assert cand["window_duration_sec"] <= 37.0


def test_invalid_attention_line_falls_back_safely() -> None:
    parsed = make_parsed("konfrontasi", 7.0, moment=(20.0, 130.0))
    parsed["attention_line"] = "grafiti filsafat dinding kota tua"
    parsed["attention_start_detik"] = 100.0
    segments = _attention_segments()
    assert validate_attention_beat(parsed, segments, 0.0, 180.0) is None
    core_start, core_end, source = refine_core_bounds(
        0.0, 180.0, parsed, segments, 180.0
    )
    # Prior shorter-core logic, no crash, no invented beat.
    assert source == "qwen_moment_shortened"
    assert core_end - core_start == pytest.approx(60.0)
    candidates = build_candidates_from_slices(
        [slice_result(0, 0, 180, parsed)], segments, 180.0, JOB_ID,
        {"worker_commit": "abc"},
    )
    assert "attention_line" not in candidates[0]
    assert any(
        "attention_line Qwen tidak terverifikasi" in note
        for note in candidates[0]["limitations"]
    )


# ---------------------------------------------------------------------------
# Complete-beat floor + ranking honesty (live defect mxj5f6s3, Qwen3):
# two candidates at exactly 15.0s, one at 21.4s, scores 8-9/10, editor
# called all three bad and far too short.
# ---------------------------------------------------------------------------

from worker.colab_pipeline import (  # noqa: E402
    CORE_TARGET_MIN_SEC,
    _ranking_score_with_honesty_penalties,
)


def test_short_qwen_moment_expands_to_complete_beat_not_15s_floor() -> None:
    # Qwen moment 50-62s (12s) inside conversational segments every
    # 10s. Old behavior: clamp to exactly 15.0s. New: snap end to the
    # segment end (68s), include the next segment (70-78s, gap 2s),
    # landing a 28s core at segment boundaries.
    parsed = make_parsed("grup", 9.0, moment=(50.0, 62.0))
    core_start, core_end, source = refine_core_bounds(
        0.0, 180.0, parsed, make_segments(180.0), 180.0
    )
    assert source == "qwen_moment"
    assert core_end - core_start >= CORE_TARGET_MIN_SEC
    assert core_start == pytest.approx(50.0)
    assert core_end == pytest.approx(78.0)


def test_attention_reanchor_near_payoff_expands_forward_not_floor() -> None:
    # Beat at 100s, Qwen payoff end 112s: re-anchor opens at 98s and
    # the remaining 14s used to clamp to exactly 15.0s. Expansion must
    # grow the payoff end through following segments to the target.
    parsed = make_parsed("konfrontasi", 9.0, moment=(20.0, 112.0))
    parsed["attention_line"] = "kamu berani menantang aku sekarang"
    parsed["attention_start_detik"] = 100.0
    segments = _attention_segments()
    core_start, core_end, _source = refine_core_bounds(
        0.0, 180.0, parsed, segments, 180.0
    )
    assert core_start == pytest.approx(98.0)
    assert core_end - core_start >= CORE_TARGET_MIN_SEC
    assert core_end > 112.0


def test_ranking_score_discounts_short_thin_unvalidated_candidate() -> None:
    # The mxj5f6s3 shape: raw 9/10, 15s core, thin coverage, sparse
    # words, no validated beat. Ranking must not present it as 9/10.
    ranking, penalties = _ranking_score_with_honesty_penalties(
        9.0,
        core_len_sec=15.0,
        speech_coverage=0.10,
        words_per_minute=30.0,
        has_attention_beat=False,
        has_speech=True,
    )
    assert ranking < 0.60
    signals = {p["signal"] for p in penalties}
    assert signals == {
        "core_below_target_min",
        "speech_coverage_very_low",
        "words_per_minute_low",
        "no_validated_attention_beat",
    }
    # A complete, dense, validated candidate keeps its label.
    ranking, penalties = _ranking_score_with_honesty_penalties(
        8.0,
        core_len_sec=35.0,
        speech_coverage=0.60,
        words_per_minute=120.0,
        has_attention_beat=True,
        has_speech=True,
    )
    assert ranking == pytest.approx(0.80)
    assert penalties == []


def test_candidate_breakdown_records_penalties_and_core_duration() -> None:
    # Sparse speech at the slice edge: expansion cannot reach the
    # target, so the candidate must carry the quality signal instead
    # of silently presenting a floor core at full score.
    parsed = make_parsed("grup", 9.0, moment=(170.0, 180.0))
    segments = [
        {"start_sec": 170.0, "end_sec": 176.0, "text": "halo", "words": []},
    ]
    candidates = build_candidates_from_slices(
        [slice_result(0, 0, 180, parsed)], segments, 180.0, JOB_ID,
        {"worker_commit": "abc"},
    )
    cand = candidates[0]
    assert cand["score_breakdown"]["qwen_max_score_10"] == 9.0
    assert cand["ranking_score"] < 0.90
    assert cand["score_breakdown"]["ranking_penalties"]
    assert "core_duration_sec" in cand["score_breakdown"]


def test_prompt_rubric_anchors_and_complete_beat_duration() -> None:
    prompt = build_qwen_user_prompt(0.0, 180.0, 411.3, [18.0, 54.0], "[0.0-8.0] halo")
    # Anchored calibration + explicit penalties, not "10 = very strong".
    assert "Kebanyakan slice yang wajar berada di 3-6" in prompt
    assert "Penalti wajib" in prompt
    assert "ngobrol ke viewer/chat" in prompt
    # Complete beat, no shortest-moment instruction collapsing to floor.
    assert "target 25-45 detik" in prompt
    assert "TERPENDEK" not in prompt
    assert "setup, eskalasi, dan payoff" in prompt


def test_heat_override_surfaces_heated_dialogue_qwen_missed() -> None:
    # Ordinary conversation at 10-40s (Qwen moment, score 9), genuinely
    # heated dialogue at 100-135s the model did not capture
    # (2026-12-11 selection defect). Heat signals must surface it.
    segments = []
    t = 0.0
    while t < 180:
        heated = 100 <= t < 135
        text = (
            "anjing bangsat kau tolol sekali ini urusannya"
            if heated
            else "kita jalan dulu ke sana pelan pelan saja"
        )
        words = [
            {"word": w, "start_sec": t + i * 0.5, "end_sec": t + i * 0.5 + 0.4}
            for i, w in enumerate(text.split())
        ]
        segments.append(
            {"start_sec": t, "end_sec": t + 4.0, "text": text, "words": words}
        )
        t += 5.0
    parsed = make_parsed("grup", 9.0, moment=(10.0, 40.0))
    start, end, source = refine_core_bounds(0.0, 180.0, parsed, segments, 180.0)
    assert source == "heat_signal_override"
    assert start >= 90.0 and end <= 150.0
    assert end - start >= 25.0


def test_heat_signals_and_whisper_allowlist() -> None:
    segments = [
        {"start_sec": 0.0, "end_sec": 4.0, "text": "anjing! bangsat wkwk", "words": []},
        {"start_sec": 3.0, "end_sec": 7.0, "text": "tolol kau", "words": []},
    ]
    heat = pipeline_mod._heat_signals(segments, 0.0, 10.0)
    assert heat["profanity_count"] == 3
    assert heat["exclamation_count"] == 1
    assert heat["laughter_count"] == 1
    assert heat["overlap_count"] == 1
    assert heat["heat_score"] >= 6.0
    # Whisper large-v3 full default, turbo selectable, fail closed.
    assert pipeline_mod.resolve_whisper_model()["model_id"] == "openai/whisper-large-v3"
    assert (
        pipeline_mod.resolve_whisper_model("large-v3-turbo")["model_id"]
        == "openai/whisper-large-v3-turbo"
    )
    with pytest.raises(ValueError):
        pipeline_mod.resolve_whisper_model("openai/whisper-medium")
    notebook = NOTEBOOK_PATH.read_text(encoding="utf-8")
    assert "WHISPER_MODEL_KEY" in notebook and "large-v3" in notebook
    assert "_heat_signals" in notebook


def test_snapshot_allow_patterns_exclude_whisper_fp32_variant_shards() -> None:
    """Live mxj9937j: bare *.safetensors pulled Whisper fp32 shards.

    openai/whisper-large-v3 hosts model.safetensors (fp16, 3.09 GB)
    plus model.fp32-00001/2-of-00002.safetensors (6.17 GB) the fp16
    loader never reads; the download measured 9.27 GB. Qwen sharded
    layouts must still match.
    """
    import fnmatch

    from worker.colab_pipeline import MODEL_SNAPSHOT_ALLOW_PATTERNS

    def allowed(name):
        return any(fnmatch.fnmatch(name, pat) for pat in MODEL_SNAPSHOT_ALLOW_PATTERNS)

    assert allowed("model.safetensors")
    assert allowed("model-00001-of-00002.safetensors")
    assert allowed("config.json")
    assert allowed("preprocessor_config.json")
    assert allowed("tokenizer.json")
    assert not allowed("model.fp32-00001-of-00002.safetensors")
    assert not allowed("model.fp32-00002-of-00002.safetensors")
    assert not allowed("pytorch_model.bin")
    assert not allowed("flax_model.msgpack")
