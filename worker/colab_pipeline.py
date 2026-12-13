#!/usr/bin/env python3
"""Colab Plane 1 v2 pipeline worker (extracted from SIDE-AI-EDITOR-Colab-v2.ipynb).

Runs on a Google Colab T4 GPU runtime without Drive mount:
1. Optionally installs pinned dependencies before importing transformers.
2. Extracts 16 kHz mono WAV and runs Whisper large-v3 (full, default) once over the
   whole input (30s chunking + normalization), while CPU frame extraction
   for the first slice overlaps on a prefetch thread.
3. Sanitizes Whisper word timestamps (monotonic, non-overlapping,
   degenerate/duplicate words dropped, confidence kept when provided),
   unloads Whisper, then runs a CPU-only energy-onset forced-alignment
   stage that measures the Whisper onset offset and records it as
   subtitle_timing provenance (replacing the blind +150ms display shift
   for corrected words) before Qwen loads.
4. Loads the selected Qwen VLM 4-bit once, and scores
   each 180s slice (30s overlap) from 5 compact frames + shrunk top
   HUD crops plus
   that slice's timestamped transcript only. qwen_raw.json is checkpointed
   after every slice (complete=false) so an interrupted analyze resumes
   per slice instead of re-running finished slices.
5. Refines each slice into a bounded 15-88.5s candidate (+1.5s hook = 90s total), deduplicates
   overlap duplicates, writes candidates.json, runs fail-closed
   validation, and writes .done. Per-stage timings ride in progress.json.
"""

from __future__ import annotations

import argparse
import contextlib
import ctypes
import functools
import gc
import json
import math
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path
from typing import TYPE_CHECKING

# Must be set before torch is first imported (torch loads inside
# run_pipeline): expandable segments reduce allocator fragmentation
# when Whisper large-v3's peak is freed and Qwen3 loads into the same
# process. Live job mxj7wt88 OOM'd at 14.56 GiB total with 463 MiB
# reserved-but-unallocated; the budget is designed against 14.56 GiB,
# not the 15.0 GiB some Colab allocations report.
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

if TYPE_CHECKING:
    from PIL import Image

PROPER_NOUNS = ["Bastian", "Bonar", "Batavia", "Cecilia", "Grimm", "Capo", "Rex", "Djord"]
LOWER_TO_PROPER = {n.lower(): n for n in PROPER_NOUNS}
LAYAK_MIN_SCORE = 6.0
N_FRAMES = 5
# Visual-token budget (live jobs mxj7wt88/mxj8j1k4): Qwen3 bnb-4bit
# prefill with 5 full 960x540 frames + 5 duplicate-pixel 960x216 HUD
# crops allocated 14.20 GiB on a 14.56 GiB T4 and OOM'd allocating
# another 128 MiB, even after expandable_segments cut fragmentation.
# The transient peak is the first slice main generate prefill: vision
# encode + LM prefill activations + all-position logits + KV cache.
# Compact is therefore the default: same 5 timestamps and HUD crops,
# at 768x432 + 768x160. Qwen3 visual tokens fall 3600 -> 2280
# (-1320, -36.7%); modelled saving is >1 GiB across logits
# (1320 x 151936 vocab x 2 bytes = 0.37 GiB), KV cache (~0.18 GiB),
# and vision/prefill activations, targeting peak below 13.5 GiB.
# Standard restores the old geometry for larger GPUs; reduced is the
# loud one-shot OOM retry (3 frames, no HUD crops). HUD text remains
# in full frames at lower effective resolution in compact/reduced,
# so hud_verbatim recall can drop; that tradeoff is recorded in
# provenance instead of hidden.
FRAME_W, FRAME_H = 768, 432
HUD_W, HUD_H = 768, 160
VISUAL_PROFILES = {
    "compact": {
        "frame_width": 768,
        "frame_height": 432,
        "hud_width": 768,
        "hud_height": 160,
        "hud_crops": True,
        "max_frames": None,
    },
    "standard": {
        "frame_width": 960,
        "frame_height": 540,
        "hud_width": 960,
        "hud_height": 216,
        "hud_crops": True,
        "max_frames": None,
    },
    "reduced": {
        "frame_width": 640,
        "frame_height": 352,
        "hud_width": 0,
        "hud_height": 0,
        "hud_crops": False,
        "max_frames": 3,
    },
}
DEFAULT_VISUAL_PROFILE = "compact"
GPU_CAPACITY_GIB = 14.56
GPU_PEAK_TARGET_GIB = 13.5
# Live standard-profile allocated peak evidence (mxj8j1k4).
STANDARD_PROFILE_ALLOCATED_GIB = 14.20


def resolve_visual_profile(selection=None) -> dict:
    """Resolve a visual profile key; unknown values fail closed."""
    raw = str(selection or "").strip().lower()
    if not raw:
        raw = DEFAULT_VISUAL_PROFILE
    if raw not in VISUAL_PROFILES:
        raise ValueError(
            "--visual-profile must be one of "
            + ", ".join(sorted(VISUAL_PROFILES))
            + f", got {selection!r}."
        )
    return {"key": raw, **VISUAL_PROFILES[raw]}


def _visual_grid_tokens(width: int, height: int, image_patch_size: int) -> int:
    """Merged visual tokens for one image on the model vision grid."""
    factor = image_patch_size * 2
    return max(1, round(width / factor)) * max(1, round(height / factor))


def estimate_visual_tokens(
    visual_config: dict, n_frames: int, image_patch_size: int
) -> int:
    """Estimated merged visual tokens for one slice prompt."""
    count = int(n_frames)
    if visual_config.get("max_frames"):
        count = min(count, int(visual_config["max_frames"]))
    per_frame = _visual_grid_tokens(
        int(visual_config["frame_width"]),
        int(visual_config["frame_height"]),
        image_patch_size,
    )
    if visual_config.get("hud_crops"):
        per_frame += _visual_grid_tokens(
            int(visual_config["hud_width"]),
            int(visual_config["hud_height"]),
            image_patch_size,
        )
    return count * per_frame


def visual_config_record(
    visual_config: dict,
    n_frames: int,
    image_patch_size: int,
    *,
    requested_profile: str | None = None,
    oom_retry: bool = False,
) -> dict:
    """Provenance record for the effective per-slice visual input."""
    count = int(n_frames)
    if visual_config.get("max_frames"):
        count = min(count, int(visual_config["max_frames"]))
    return {
        "profile": visual_config["key"],
        "requested_profile": requested_profile or visual_config["key"],
        "frame_count": count,
        "frame_width": int(visual_config["frame_width"]),
        "frame_height": int(visual_config["frame_height"]),
        "hud_crop_count": count if visual_config.get("hud_crops") else 0,
        "hud_width": int(visual_config["hud_width"]),
        "hud_height": int(visual_config["hud_height"]),
        "estimated_visual_tokens": estimate_visual_tokens(
            visual_config, n_frames, image_patch_size
        ),
        "oom_retry": bool(oom_retry),
    }


def estimate_qwen_memory_budget(
    visual_config: dict, n_frames: int, image_patch_size: int
) -> dict:
    """Modelled Qwen peak against the 14.56 GiB worst-case T4.

    Anchored to the live standard-profile allocated peak (14.20 GiB,
    mxj8j1k4). Savings per removed visual token: all-position fp16
    logits (151936 vocab), KV cache (36 layers x 8 KV heads x 128
    head dim x K+V x fp16), and a conservative vision/prefill
    activation allowance. This is an estimate for config selection,
    not a guarantee; the OOM retry is the safety net and live peak
    evidence in model_timings is the proof.
    """
    standard_tokens = estimate_visual_tokens(
        resolve_visual_profile("standard"), n_frames, image_patch_size
    )
    tokens = estimate_visual_tokens(visual_config, n_frames, image_patch_size)
    removed = max(0, standard_tokens - tokens)
    logits_gib = removed * 151936 * 2 / 1024**3
    kv_gib = removed * 36 * 8 * 128 * 2 * 2 / 1024**3
    activation_gib = removed * 0.35 / 1024  # ~0.35 MiB/token allowance
    projected = STANDARD_PROFILE_ALLOCATED_GIB - logits_gib - kv_gib - activation_gib
    return {
        "capacity_gib": GPU_CAPACITY_GIB,
        "peak_target_gib": GPU_PEAK_TARGET_GIB,
        "standard_visual_tokens": standard_tokens,
        "visual_tokens": tokens,
        "visual_tokens_removed": removed,
        "standard_allocated_gib_live": STANDARD_PROFILE_ALLOCATED_GIB,
        "modelled_saving_gib": round(logits_gib + kv_gib + activation_gib, 3),
        "projected_peak_gib": round(projected, 3),
        "transient_peak_stage": "first_slice_main_generate_prefill",
    }


def is_cuda_oom(exc: BaseException) -> bool:
    """True for CUDA allocator OOM, by class name or message."""
    return "outofmemory" in type(exc).__name__.lower() or (
        "cuda out of memory" in str(exc).lower()
    )


def run_with_oom_retry(primary_fn, reduced_fn, *, on_oom=None):
    """Run primary; on CUDA OOM clear via on_oom and retry reduced once.

    Returns (result, oom_retry). A second OOM propagates so the job
    fails with the honest GPU_OOM classification upstream.
    """
    try:
        return primary_fn(), False
    except Exception as exc:
        if not is_cuda_oom(exc):
            raise
        if on_oom is not None:
            on_oom(exc)
        return reduced_fn(), True
# Structured Qwen JSON output is small (scores, category, bounds,
# attention line, short summary, capped HUD list, corrections), so
# 640 new tokens bounds runaway generation without truncating a
# valid object. The old 1200 cap let a looping slice burn roughly
# double the decode time before the JSON repair retry paid again.
QWEN_MAX_NEW_TOKENS = 640
# Long inputs are sliced inside one session: Whisper and Qwen each load
# once, Qwen scores each 180s slice, and candidates are refined to
# bounded 15-88.5s windows (+1.5s hook = 90s total). The 30s overlap keeps a moment that crosses a
# slice boundary visible in at least one slice; overlapping candidates
# are deduplicated in build_candidates_from_slices.
SLICE_SEC = 180.0
SLICE_OVERLAP_SEC = 30.0
CANDIDATE_MIN_SEC = 15.0
# Hard window maximum (core + up to 5s context). 88.5 = 90.0 total
# render bound (gate_7) minus the 1.5s prepended hook beat, so a maxed
# candidate plus hook still passes gate_7.
CANDIDATE_MAX_SEC = 88.5
# Shorter-core preference (2026-12-11 live review: candidates hit the
# 90s cap without the moment justifying it). A Qwen moment longer than
# CORE_PREFERRED_MAX_SEC is shortened to its densest-speech subwindow
# unless BOTH signals justify the long arc: a strong Qwen score and
# dense measured speech across the whole moment. Even a justified core
# caps at CANDIDATE_MAX_SEC - 5 so context margins fit the window cap.
CORE_PREFERRED_MAX_SEC = 60.0
CORE_HARD_MAX_SEC = CANDIDATE_MAX_SEC - 5.0
CORE_LONG_JUSTIFY_MIN_SCORE = 8.0
CORE_LONG_JUSTIFY_MIN_SPEECH_COVERAGE = 0.35
FALLBACK_CORE_SEC = 45.0
NO_SPEECH_CORE_SEC = 30.0
# Complete-beat floor (2026-12-11 live review, Qwen3 run mxj5f6s3):
# two of three candidates landed on exactly the 15.0s CANDIDATE_MIN_SEC
# floor and the third at 21.4s; the editor called all three bad and
# far too short. The prompt asked for the SHORTEST complete moment and
# _clamp_core only enforced the 15s gate floor, so a short Qwen moment
# (or an attention re-anchor that kept a near payoff end) collapsed to
# the floor with no setup/escalation/payoff arc. CANDIDATE_MIN_SEC
# stays the hard gate floor; cores are expanded to segment boundaries
# until they reach CORE_TARGET_MIN_SEC, and a core that still cannot
# reach it is a quality signal (ranking penalty + limitation), not a
# success.
CORE_TARGET_MIN_SEC = 25.0
# When expanding a short core, following speech is included segment by
# segment while the gap from the current end stays conversational; a
# longer silence means the beat already ended and padding across it
# would add dead air, so expansion then prefers earlier setup instead.
CORE_EXPAND_MAX_GAP_SEC = 2.5
# Strong-opening rule (Mazino 2026-12-11): the core starts at or just
# before the strongest dialogue beat, not at flat lead-in banter. If
# the validated attention beat lands more than
# ATTENTION_MAX_FLAT_LEAD_SEC after the core start, the core is
# re-anchored to ATTENTION_LEAD_IN_SEC before the beat (payoff end
# kept), so the beat hits within the first seconds of the clip.
ATTENTION_LEAD_IN_SEC = 2.0
ATTENTION_MAX_FLAT_LEAD_SEC = 8.0
# Qwen taxonomy. kategori_utama is the OBSERVED clip type and is never
# erased into "netral" just because the score is low; layak_render is a
# separate machine rule (max skor >= LAYAK_MIN_SCORE and kategori !=
# "netral"). "seru" is the legacy category from pre-taxonomy checkpoints
# and stays accepted on restore, mapping to CONFRONTATION.
QWEN_SCORE_KEYS = ("lucu", "grup", "romantis", "konfrontasi", "aksi", "kejar_kejaran", "polisi")
QWEN_LEGACY_SCORE_KEYS = ("lucu", "seru", "romantis")
QWEN_CATEGORIES = QWEN_SCORE_KEYS + ("seru", "netral")
SCENARIO_MAP = {
    "lucu": "COMEDIC_MOMENT",
    "grup": "GROUP_INTERACTION",
    "romantis": "CHARACTER_INTERACTION",
    "konfrontasi": "CONFRONTATION",
    "seru": "CONFRONTATION",
    "aksi": "COMBAT_ACTION",
    "kejar_kejaran": "VEHICLE_PURSUIT",
    "polisi": "POLICE_ENCOUNTER",
    "netral": "OTHER",
}
SUPPORTED_SCENARIOS = {
    "VEHICLE_PURSUIT",
    "COMBAT_ACTION",
    "POLICE_ENCOUNTER",
    "CONFRONTATION",
    "COMEDIC_MOMENT",
    "CHARACTER_INTERACTION",
    "GROUP_INTERACTION",
    "OTHER",
    "UNKNOWN",
}
HUD_EVENTS = {"HUD_KILL_FEED", "HUD_MONEY_TRANSFER", "HUD_POLICE_DISPATCH", "HUD_CHAT_LOG"}
# Resume stages for --resume-from-stage (Phase 1 durability). transcribe
# runs Whisper, analyze restores whisper.json and re-runs Qwen, validate
# restores whisper.json + qwen_raw.json and rebuilds candidates.
RESUME_STAGES = ("transcribe", "analyze", "validate")
# Required key set a parsed Qwen object must carry. momen_*_detik are
# the Qwen-localized moment bounds (absolute seconds); they are optional
# so legacy checkpoints without them still restore, and the pipeline
# falls back to speech-density refinement when they are absent/invalid.
# "limitations" may be appended when the pipeline corrects layak_render.
QWEN_PARSED_KEYS = {
    "kategori_utama",
    "skor",
    "layak_render",
    "ringkasan_visual",
    "hud_verbatim",
    "hud_events",
    "proper_noun_corrections",
}
QWEN_OPTIONAL_KEYS = {
    "momen_mulai_detik",
    "momen_selesai_detik",
    # Strongest dialogue line (verbatim) + its absolute start second,
    # as judged by Qwen from the slice transcript. Optional so legacy
    # checkpoints restore; machine-validated against transcript
    # segment/word times before any window decision uses it.
    "attention_line",
    "attention_start_detik",
    "limitations",
}
PINNED_PACKAGES = [
    "transformers==4.57.1",
    "accelerate==1.10.0",
    "bitsandbytes==0.48.0",
    # 0.0.14 is required for process_vision_info(image_patch_size=16),
    # which Qwen3-VL needs for its 32px vision grid.
    "qwen-vl-utils==0.0.14",
    "opencv-python-headless==4.10.0.84",
]

# Selectable VLM checkpoints. The default is the pre-quantized static
# bnb-4bit Qwen3 build, so a fresh runtime downloads the 4-bit weights
# directly instead of the full bf16 checkpoint plus on-the-fly
# quantization. Qwen2.5 stays as the measured fallback and keeps its
# runtime BitsAndBytesConfig path. Selection is an allowlist: an
# unknown value fails closed instead of loading an arbitrary repo.
DEFAULT_VLM_MODEL = "qwen3-vl-8b-bnb-4bit"
VLM_MODELS = {
    "qwen3-vl-8b-bnb-4bit": {
        "model_id": "unsloth/Qwen3-VL-8B-Instruct-bnb-4bit",
        "label": "Qwen3-VL-8B-Instruct bnb-4bit",
        "loader_class": "Qwen3VLForConditionalGeneration",
        "image_patch_size": 16,
        "prequantized": True,
        "quantization": "bnb-4bit-prequantized",
    },
    "qwen2.5-vl-7b": {
        "model_id": "Qwen/Qwen2.5-VL-7B-Instruct",
        "label": "Qwen2.5-VL-7B-Instruct",
        "loader_class": "Qwen2_5_VLForConditionalGeneration",
        "image_patch_size": 14,
        "prequantized": False,
        "quantization": "4-bit",
    },
}


DEFAULT_WHISPER_MODEL = "large-v3"
WHISPER_MODELS = {
    # Mazino decision 2026-12-11: large-v3 full is the default
    # transcription model; turbo stays selectable as fallback, same
    # allowlist pattern as the VLM selection. Engine stays
    # transformers: word timestamps come from the same DTW path the
    # subtitle pipeline already consumes, so timing behavior is
    # unchanged. faster-whisper/CTranslate2 would change timestamp
    # production and is not adopted without a timing A/B.
    "large-v3": {
        "model_id": "openai/whisper-large-v3",
        "label": "Whisper large-v3",
    },
    "large-v3-turbo": {
        "model_id": "openai/whisper-large-v3-turbo",
        "label": "Whisper large-v3-turbo (fallback)",
    },
}


def resolve_whisper_model(selection=None) -> dict:
    raw = str(selection or "").strip()
    if not raw:
        raw = DEFAULT_WHISPER_MODEL
    if raw in WHISPER_MODELS:
        return {"key": raw, **WHISPER_MODELS[raw]}
    for key, config in WHISPER_MODELS.items():
        if raw == config["model_id"]:
            return {"key": key, **config}
    raise ValueError(
        "--whisper-model must be one of "
        + ", ".join(sorted(WHISPER_MODELS))
        + f", got {selection!r}."
    )


def resolve_vlm_model(selection=None) -> dict:
    """Resolve a VLM selection key or exact repo id to its config.

    Empty selection means the default. Anything outside the allowlist
    raises ValueError so a typo cannot silently load another model.
    """
    raw = str(selection or "").strip()
    if not raw:
        raw = DEFAULT_VLM_MODEL
    if raw in VLM_MODELS:
        return {"key": raw, **VLM_MODELS[raw]}
    for key, config in VLM_MODELS.items():
        if raw == config["model_id"]:
            return {"key": key, **config}
    raise ValueError(
        "--vlm-model must be one of "
        + ", ".join(sorted(VLM_MODELS))
        + f", got {selection!r}."
    )


def vlm_load_kwargs(vlm_config: dict, torch_module, bits_and_bytes_config_cls) -> dict:
    """from_pretrained kwargs for one VLM config.

    Both models pin fp16, CUDA, SDPA, and low CPU memory. Only the
    runtime-quantized fallback receives a BitsAndBytesConfig; the
    pre-quantized checkpoint carries its quantization_config in
    config.json and must not be quantized a second time.
    """
    kwargs = {
        "dtype": torch_module.float16,
        "device_map": "cuda",
        "attn_implementation": "sdpa",
        "low_cpu_mem_usage": True,
    }
    if not vlm_config["prequantized"]:
        kwargs["quantization_config"] = bits_and_bytes_config_cls(
            load_in_4bit=True,
            bnb_4bit_compute_dtype=torch_module.float16,
            bnb_4bit_use_double_quant=True,
        )
    return kwargs


def build_vlm_inputs(processor, process_vision_info_fn, messages, vlm_config: dict):
    """Build processor inputs with the selected model's vision grid.

    qwen-vl-utils resizes images to patch_size * merge_size multiples
    (Qwen3: 16*2=32, Qwen2.5: 14*2=28). do_resize=False stops the
    processor resizing a second time to a different grid.
    """
    text_input = processor.apply_chat_template(
        messages, tokenize=False, add_generation_prompt=True
    )
    image_inputs, video_inputs = process_vision_info_fn(
        messages, image_patch_size=vlm_config["image_patch_size"]
    )
    return processor(
        text=[text_input],
        images=image_inputs,
        videos=video_inputs,
        padding=True,
        return_tensors="pt",
        do_resize=False,
    ).to("cuda")


HEARTBEAT_INTERVAL_SEC = 30.0
# One lock for every progress.json write (write_progress and the heartbeat
# refresh) so a heartbeat refresh can never clobber a newer stage write.
_PROGRESS_LOCK = threading.Lock()
# Identity of the job that owns progress.json. A reused runtime can
# still hold a previous job's progress.json (live job mxj9937j
# surfaced the previous job's byte-identical OOM detail while its own
# stage was transcribing); every write carries job_id so the runner
# can refuse foreign progress, and the last non-error stage so a
# failure names the stage that actually failed.
_PROGRESS_JOB_ID: str | None = None
_CURRENT_STAGE: str | None = None


def _utc_now_iso() -> str:
    """Current UTC time as a Z-suffixed ISO-8601 string (matches progress.json)."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def write_progress(
    progress_path: Path | None, stage: str, percent: int, message: str, **extra
) -> None:
    if not progress_path:
        return
    global _CURRENT_STAGE
    if stage != "error":
        _CURRENT_STAGE = stage
    now = _utc_now_iso()
    payload = {
        "job_id": _PROGRESS_JOB_ID,
        "stage": stage,
        "percent": percent,
        "message": message,
        "updated_at": now,
        **extra,
        # Fresh on every write: a live pipeline proves it is alive even
        # between stage changes (Qwen inference is quiet for ~9 minutes).
        "heartbeat_at": now,
    }
    with _PROGRESS_LOCK:
        tmp = progress_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, progress_path)


class ProgressHeartbeat:
    """Daemon thread refreshing heartbeat_at in progress.json.

    A poller watching updated_at alone cannot tell a live-but-quiet
    pipeline (Qwen inference runs ~9 minutes without a write_progress
    call) from a dead one, so this thread rewrites progress.json with a
    fresh heartbeat_at every interval while a stage runs. It is a daemon
    thread (never blocks process exit), logs write failures instead of
    raising, and stops promptly on completion or error.
    """

    def __init__(self, progress_path: Path, interval_sec: float = HEARTBEAT_INTERVAL_SEC) -> None:
        self._progress_path = progress_path
        self._interval_sec = max(float(interval_sec), 0.01)
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._run, name="colab-heartbeat", daemon=True)
        self._thread.start()

    @property
    def is_running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def _run(self) -> None:
        while not self._stop_event.wait(self._interval_sec):
            try:
                self.refresh()
            except Exception as exc:  # heartbeat must never crash the pipeline
                print(f"[heartbeat] write failed: {exc}")

    def refresh(self) -> None:
        """Rewrite progress.json with a fresh heartbeat_at, keeping other fields.

        Tolerates a missing file (nothing written yet), malformed JSON, and
        an old payload without heartbeat_at: none of those raise.
        """
        with _PROGRESS_LOCK:
            try:
                current = json.loads(self._progress_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                return
            if not isinstance(current, dict):
                return
            # Never refresh a foreign payload: on a reused runtime
            # the file may still hold a previous job's progress
            # (including its error), and refreshing it would keep
            # that stale error alive with a fresh heartbeat
            # (live mxj9937j/mxjwnkha byte-identical OOM detail).
            if current.get("job_id") != _PROGRESS_JOB_ID:
                return
            current["heartbeat_at"] = _utc_now_iso()
            tmp = self._progress_path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(current, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, self._progress_path)

    def stop(self) -> None:
        self._stop_event.set()
        thread, self._thread = self._thread, None
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=self._interval_sec + 5.0)


def _record_drive_backup_in_progress(progress_path: Path | None, drive_backup: dict) -> None:
    """Merge the drive_backup map into the current progress.json without
    dropping other fields (provenance, heartbeat). The heartbeat refresh
    preserves it afterwards. Never raises: a backup record must never
    fail the pipeline."""
    if not progress_path:
        return
    with _PROGRESS_LOCK:
        try:
            current = json.loads(progress_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return
        if not isinstance(current, dict):
            return
        current["drive_backup"] = dict(drive_backup)
        tmp = progress_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(current, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, progress_path)


# Phase 3: lazy Drive backup module. The runtime carries
# /content/drive_backup.py next to this pipeline; the repo carries
# worker/drive_backup.py. A missing module degrades to "backup
# unavailable" (logged once), never a crash.
_DRIVE_BACKUP_MODULE = None
_DRIVE_BACKUP_UNAVAILABLE_LOGGED = False


def _load_drive_backup_module():
    """Return the drive_backup module, or None when it cannot be imported."""
    global _DRIVE_BACKUP_MODULE, _DRIVE_BACKUP_UNAVAILABLE_LOGGED
    if _DRIVE_BACKUP_MODULE is not None:
        return _DRIVE_BACKUP_MODULE
    module = None
    try:
        import drive_backup as module
    except ImportError:
        module = None
    if module is None:
        if not _DRIVE_BACKUP_UNAVAILABLE_LOGGED:
            _DRIVE_BACKUP_UNAVAILABLE_LOGGED = True
            print("[drive_backup] module unavailable, Drive backup disabled.")
        return None
    _DRIVE_BACKUP_MODULE = module
    return module


def _progress_path_for(args: argparse.Namespace) -> Path:
    """Progress file for a parsed CLI invocation (same rule as run_pipeline)."""
    if getattr(args, "progress_file", None):
        return Path(args.progress_file)
    return Path(args.output_dir) / "progress.json"


def _with_heartbeat(fn):
    """Start the progress heartbeat around a pipeline run; stop it on exit.

    The finally stops the thread cleanly on both completion and error, so
    a later write_progress (for example main()'s error write) is the last
    word on the file. The thread is a daemon, so even a hard failure path
    that skipped the finally could never block process exit.
    """

    @functools.wraps(fn)
    def wrapper(args: argparse.Namespace):
        heartbeat = ProgressHeartbeat(_progress_path_for(args))
        heartbeat.start()
        try:
            return fn(args)
        finally:
            heartbeat.stop()

    return wrapper


def resolve_snapshot_commit(args: argparse.Namespace) -> str | None:
    """Snapshot SHA of the pushed worker, from --snapshot-commit or env.

    Returns None when neither is supplied: the run is then local-head only
    and must be labeled as such, never presented as a verified snapshot.
    """
    raw = (
        getattr(args, "snapshot_commit", None) or os.environ.get("SNAPSHOT_COMMIT") or ""
    ).strip()
    return raw or None


def resolve_commit_provenance(notebook_commit: str, snapshot_commit: str | None) -> dict:
    """Commit provenance fields for the output manifest.

    snapshot_commit is None and the label is "local-head" unless a snapshot
    SHA was supplied; the label is only "snapshot" when one is present.
    """
    snap = (snapshot_commit or "").strip() or None
    return {
        "notebook_commit": notebook_commit,
        "snapshot_commit": snap,
        "commit_provenance": "snapshot" if snap else "local-head",
    }


def install_dependencies() -> None:
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "-q", *PINNED_PACKAGES],
        check=True,
    )


# ---------------------------------------------------------------------------
# Subtitle timing: Whisper word sanitization + energy-onset forced alignment
# ---------------------------------------------------------------------------
# Live evidence (whisper.json candidate): overlapping words, a manufactured
# 0.01s "Hai", duplicate starts, and hallucinated words (ceng/kodanya/kaset).
# The old clean_timed_words only forced start >= previous start + 1ms and
# end >= start + 0.01s, so overlaps survived and degenerate durations were
# invented instead of dropped. The contract now:
#   * monotonic, non-overlapping words (start >= previous end);
#   * zero/degenerate-duration (< one 20ms Whisper frame) words dropped,
#     never padded;
#   * duplicate starts and same-text overlap duplicates dropped, keeping
#     the higher-confidence / longer copy;
#   * remaining different-word overlaps split at the overlap midpoint,
#     dropping a word that cannot keep the minimum duration (the
#     contained-hallucination shape);
#   * word confidence stored when the decoder provides it (transformers
#     ASR chunks usually do not; absence stays absence, never invented).
# After Whisper is unloaded, an energy-onset forced-alignment stage refines
# phrase-initial word starts against the actual audio (CPU-only, no extra
# model download or VRAM, language-agnostic so Indonesian needs no acoustic
# model), measures the Whisper onset offset (median/MAD over accepted
# onsets), applies that measured correction to words it could not align
# directly, and drops words with no acoustic energy above the noise floor.
# The measured correction + provenance replace the blind +150ms display
# shift for corrected words; the legacy shift remains only for words/cards
# with no measured provenance (see shared/subtitleUtils.js).
MIN_WORD_DURATION_SEC = 0.02
WORD_TIME_EPSILON_SEC = 0.001
ALIGNMENT_FRAME_SEC = 0.01
ALIGNMENT_SEARCH_WINDOW_SEC = 0.35
ALIGNMENT_MIN_ONSET_SAMPLES = 3
ALIGNMENT_MAX_OFFSET_MAD_SEC = 0.12
ALIGNMENT_CORRECTION_CLIP_SEC = (-0.2, 0.4)


def _word_confidence(word) -> float | None:
    """Decoder confidence for a word dict, or None when not provided."""
    if not isinstance(word, dict):
        return None
    for key in ("confidence", "token_probability", "score"):
        value = word.get(key)
        if (
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and math.isfinite(value)
            and 0.0 <= value <= 1.0
        ):
            return round(float(value), 4)
    return None


def _normalize_word_key(text) -> str:
    return re.sub(r"[^0-9a-zà-ÿ-]", "", str(text or "").strip().lower())


def _word_rank(indexed_word):
    """Best-copy ranking for duplicates: confidence, duration, earliest."""
    index, word = indexed_word
    confidence = _word_confidence(word)
    return (
        confidence if confidence is not None else -1.0,
        float(word["end_sec"]) - float(word["start_sec"]),
        -index,
    )


def sanitize_timed_words(indexed):
    """Sanitize indexed Whisper words to monotonic, non-overlapping timing.

    Input/output are ``[(original_index, word_dict), ...]`` so callers can
    re-interleave untimed words. Returns ``(kept, report)`` where report
    counts every drop/trim by reason for provenance. Input dicts are not
    mutated.
    """
    report = {
        "input_words": len(indexed),
        "kept_words": 0,
        "dropped_invalid": 0,
        "dropped_degenerate_duration": 0,
        "dropped_duplicate_start": 0,
        "dropped_duplicate_word": 0,
        "dropped_contained_overlap": 0,
        "trimmed_overlaps": 0,
    }
    candidates = []
    for index, raw in indexed:
        if not isinstance(raw, dict):
            report["dropped_invalid"] += 1
            continue
        text = str(raw.get("word") or "").strip()
        start, end = raw.get("start_sec"), raw.get("end_sec")
        if (
            not text
            or not _is_finite_number(start)
            or not _is_finite_number(end)
            or float(start) < 0
        ):
            report["dropped_invalid"] += 1
            continue
        start, end = round(float(start), 3), round(float(end), 3)
        if end - start < MIN_WORD_DURATION_SEC - WORD_TIME_EPSILON_SEC:
            # Zero-duration and sub-frame words (the 0.01s "Hai") are DTW
            # degeneracies, not speech. Drop; never pad to a fake duration.
            report["dropped_degenerate_duration"] += 1
            continue
        word = dict(raw)
        word["word"] = text
        word["start_sec"] = start
        word["end_sec"] = end
        confidence = _word_confidence(raw)
        if confidence is not None:
            word["confidence"] = confidence
        else:
            word.pop("confidence", None)
        candidates.append((index, word))

    candidates.sort(
        key=lambda p: (p[1]["start_sec"], p[1]["end_sec"], p[0])
    )

    # Duplicate starts: two words cannot begin in the same millisecond.
    deduped = []
    for item in candidates:
        if (
            deduped
            and abs(item[1]["start_sec"] - deduped[-1][1]["start_sec"])
            <= WORD_TIME_EPSILON_SEC
        ):
            report["dropped_duplicate_start"] += 1
            if _word_rank(item) > _word_rank(deduped[-1]):
                deduped[-1] = item
            continue
        deduped.append(item)

    out = []
    for item in deduped:
        word = item[1]
        if out:
            prev_index, prev = out[-1]
            overlap = min(word["end_sec"], prev["end_sec"]) - max(
                word["start_sec"], prev["start_sec"]
            )
            if overlap > WORD_TIME_EPSILON_SEC:
                shorter = min(
                    word["end_sec"] - word["start_sec"],
                    prev["end_sec"] - prev["start_sec"],
                )
                same_text = _normalize_word_key(word["word"]) == _normalize_word_key(
                    prev["word"]
                )
                if same_text and shorter > 0 and overlap / shorter > 0.5:
                    report["dropped_duplicate_word"] += 1
                    if _word_rank(item) > _word_rank(out[-1]):
                        out[-1] = item
                    continue
                # Different words overlapping: split the overlap at its
                # midpoint so both keep a share of the contested span.
                boundary = round((word["start_sec"] + prev["end_sec"]) / 2, 3)
                prev_ok = boundary - prev["start_sec"] >= MIN_WORD_DURATION_SEC - WORD_TIME_EPSILON_SEC
                word_ok = word["end_sec"] - boundary >= MIN_WORD_DURATION_SEC - WORD_TIME_EPSILON_SEC
                if prev_ok and word_ok:
                    prev["end_sec"] = boundary
                    word["start_sec"] = boundary
                    report["trimmed_overlaps"] += 1
                elif word_ok and not prev_ok:
                    # Previous word is contained in this one; keep the
                    # better-ranked copy, drop the other.
                    report["dropped_contained_overlap"] += 1
                    if _word_rank(item) >= _word_rank(out[-1]):
                        out[-1] = item
                    continue
                else:
                    # This word is contained in the previous one (the
                    # inserted-hallucination shape) or neither survives
                    # the split: drop it unless it clearly outranks prev.
                    report["dropped_contained_overlap"] += 1
                    if not prev_ok and _word_rank(item) > _word_rank(out[-1]):
                        out[-1] = item
                    continue
        out.append(item)

    # Rounding/splitting must never reintroduce overlap or degeneracy.
    final = []
    for item in out:
        word = item[1]
        word["start_sec"] = round(float(word["start_sec"]), 3)
        word["end_sec"] = round(float(word["end_sec"]), 3)
        if final and word["start_sec"] < final[-1][1]["end_sec"]:
            word["start_sec"] = final[-1][1]["end_sec"]
        if word["end_sec"] - word["start_sec"] < MIN_WORD_DURATION_SEC - WORD_TIME_EPSILON_SEC:
            report["dropped_degenerate_duration"] += 1
            continue
        final.append(item)
    report["kept_words"] = len(final)
    return final, report


def clean_timed_words(indexed):
    """Backward-compatible wrapper: sanitized indexed words only."""
    kept, _report = sanitize_timed_words(indexed)
    return kept


def sanitize_speech_segments(segments):
    """Sanitize words across restored segments; returns (segments, report).

    Legacy whisper.json checkpoints carry the old overlapping timings.
    Words are sanitized globally (cross-segment overlaps included) and
    regrouped; a segment whose words changed gets its text rebuilt from
    the kept words so card text and word timings stay 1:1. Wordless
    segments pass through untouched.
    """
    indexed = []
    owners = []
    for seg_index, seg in enumerate(segments):
        for word in seg.get("words") or []:
            indexed.append((len(indexed), word))
            owners.append(seg_index)
    kept, report = sanitize_timed_words(indexed)
    kept_by_segment: dict[int, list[dict]] = {}
    for original_index, word in kept:
        kept_by_segment.setdefault(owners[original_index], []).append(word)
    out = []
    for seg_index, seg in enumerate(segments):
        if not seg.get("words"):
            out.append(dict(seg))
            continue
        words = kept_by_segment.get(seg_index) or []
        if not words:
            continue
        clean = dict(seg)
        clean["words"] = words
        clean["start_sec"] = words[0]["start_sec"]
        clean["end_sec"] = max(w["end_sec"] for w in words)
        if len(words) != len(seg.get("words") or []):
            clean["text"] = " ".join(w["word"] for w in words)
            clean.pop("text_clean", None)
        out.append(clean)
    out.sort(key=lambda s: s["start_sec"])
    return out, report


def _percentile(sorted_values, pct: float) -> float:
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return float(sorted_values[0])
    rank = (len(sorted_values) - 1) * pct
    low = math.floor(rank)
    high = math.ceil(rank)
    if low == high:
        return float(sorted_values[int(rank)])
    frac = rank - low
    return float(sorted_values[low]) * (1 - frac) + float(sorted_values[high]) * frac


def _median(values) -> float:
    return _percentile(sorted(values), 0.5)


def compute_energy_envelope(samples, sample_rate: int, frame_sec: float = ALIGNMENT_FRAME_SEC):
    """RMS energy per frame (default 10ms) for a mono float sample sequence."""
    frame_len = max(1, int(round(sample_rate * frame_sec)))
    try:
        import numpy as np

        arr = np.asarray(samples, dtype=np.float32).reshape(-1)
        usable = (len(arr) // frame_len) * frame_len
        if usable == 0:
            return []
        frames = arr[:usable].reshape(-1, frame_len)
        return [float(v) for v in np.sqrt(np.mean(frames * frames, axis=1))]
    except ImportError:
        envelope = []
        values = [float(v) for v in samples]
        for i in range(0, len(values) - frame_len + 1, frame_len):
            chunk = values[i : i + frame_len]
            envelope.append(math.sqrt(sum(v * v for v in chunk) / frame_len))
        return envelope


def load_wav_envelope(audio_wav, frame_sec: float = ALIGNMENT_FRAME_SEC):
    """Stream a 16-bit PCM WAV into an RMS envelope without loading it whole.

    A 4h VOD is ~460MB of 16kHz PCM; chunked reads keep the alignment
    stage's RAM footprint to the envelope itself (~1.44M floats at 10ms).
    """
    envelope: list[float] = []
    with wave.open(str(audio_wav), "rb") as wf:
        sample_rate = wf.getframerate()
        n_channels = wf.getnchannels()
        if wf.getsampwidth() != 2:
            raise ValueError(f"Unsupported WAV sample width: {wf.getsampwidth()} bytes (expected 2)")
        frame_len = max(1, int(round(sample_rate * frame_sec)))
        carry: list[float] = []
        while True:
            raw = wf.readframes(sample_rate)  # ~1s per read
            if not raw:
                break
            try:
                import numpy as np

                audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
                if n_channels > 1:
                    audio = audio.reshape(-1, n_channels).mean(axis=1)
                values = [float(v) for v in audio]
            except ImportError:
                import array

                ints = array.array("h")
                ints.frombytes(raw[: len(raw) - (len(raw) % 2)])
                values = [v / 32768.0 for v in ints]
                if n_channels > 1:
                    values = [
                        sum(values[i : i + n_channels]) / n_channels
                        for i in range(0, len(values) - n_channels + 1, n_channels)
                    ]
            carry.extend(values)
            usable = (len(carry) // frame_len) * frame_len
            if usable:
                envelope.extend(
                    compute_energy_envelope(carry[:usable], sample_rate, frame_sec)
                )
                carry = carry[usable:]
    return envelope


def refine_word_onsets(indexed, envelope, *, frame_sec: float = ALIGNMENT_FRAME_SEC):
    """Energy-onset forced alignment over sanitized indexed words.

    For each word, look for a sustained energy rise near the Whisper start
    (bounded search, quiet pre-onset required so continuous speech is not
    fake-aligned). Accepted onsets move the word start to the measured
    onset. The median accepted delta is the measured Whisper onset offset;
    when it is reliable (>=3 samples, MAD <= 0.12s) it is applied, clipped,
    to words that could not be aligned directly. Words with no energy
    above the noise floor while the recording clearly contains speech are
    dropped as low-energy hallucinations. Returns ``(kept, provenance)``;
    provenance is the auditable record that replaces the blind +150ms
    display shift for corrected words.
    """
    provenance = {
        "method": "none",
        "language": "indonesian",
        "frame_sec": frame_sec,
        "search_window_sec": ALIGNMENT_SEARCH_WINDOW_SEC,
        "onset_samples": 0,
        "measured_offset_sec": None,
        "measured_offset_mad_sec": None,
        "correction_applied_sec": 0.0,
        "correction_reliable": False,
        "aligned_words": 0,
        "measured_offset_words": 0,
        "dropped_low_energy_words": 0,
        "timing_corrected": False,
    }
    if not indexed or not envelope:
        return list(indexed), provenance

    sorted_env = sorted(float(v) for v in envelope)
    noise_floor = _percentile(sorted_env, 0.20)
    speech_ref = _percentile(sorted_env, 0.90)

    def frame_at(sec: float) -> int:
        return max(0, min(len(envelope), int(math.floor(sec / frame_sec))))

    def peak_between(start_sec: float, end_sec: float) -> float:
        lo, hi = frame_at(start_sec), frame_at(end_sec)
        if hi <= lo:
            hi = min(len(envelope), lo + 1)
        return max((float(v) for v in envelope[lo:hi]), default=0.0)

    kept = []
    deltas = []
    prev_end = 0.0
    for index, raw in indexed:
        word = dict(raw)
        start, end = float(word["start_sec"]), float(word["end_sec"])
        peak = peak_between(start, min(end, start + 1.0))
        confidence = _word_confidence(word)
        if (
            peak <= max(noise_floor * 1.15, 0.002)
            and speech_ref >= max(4.0 * peak, noise_floor * 4.0, 0.02)
            and (confidence is None or confidence < 0.5)
        ):
            provenance["dropped_low_energy_words"] += 1
            continue

        lo_sec = max(0.0, prev_end, start - ALIGNMENT_SEARCH_WINDOW_SEC)
        hi_sec = min(end - MIN_WORD_DURATION_SEC, start + ALIGNMENT_SEARCH_WINDOW_SEC)
        onset_sec = None
        if hi_sec > lo_sec and peak > noise_floor:
            threshold = max(
                noise_floor * 1.8,
                noise_floor + 0.3 * (peak - noise_floor),
            )
            for frame in range(frame_at(lo_sec), frame_at(hi_sec) + 1):
                if frame >= len(envelope):
                    break
                sustained = envelope[frame : frame + 3]
                if not sustained or float(envelope[frame]) < threshold:
                    continue
                if sum(float(v) for v in sustained) / len(sustained) < threshold:
                    continue
                pre = envelope[max(0, frame - 5) : frame]
                pre_mean = (
                    sum(float(v) for v in pre) / len(pre) if pre else 0.0
                )
                if pre_mean >= threshold * 0.7:
                    # Energy was already up: continuous speech or game
                    # audio, no separable onset. Do not fake alignment.
                    break
                onset_sec = round(frame * frame_sec, 3)
                break
        if onset_sec is not None and abs(onset_sec - start) <= ALIGNMENT_SEARCH_WINDOW_SEC:
            delta = round(onset_sec - start, 3)
            word["start_sec"] = onset_sec
            if word["end_sec"] - word["start_sec"] < MIN_WORD_DURATION_SEC:
                word["end_sec"] = round(word["start_sec"] + MIN_WORD_DURATION_SEC, 3)
            word["alignment_status"] = "ALIGNED"
            word["timing_source"] = "energy_onset"
            word["onset_delta_sec"] = delta
            deltas.append(delta)
            provenance["aligned_words"] += 1
        else:
            word.setdefault("alignment_status", "UNCERTAIN")
            word.setdefault("timing_source", "whisper_dtw")
        kept.append((index, word))
        prev_end = max(prev_end, float(word["end_sec"]))

    provenance["onset_samples"] = len(deltas)
    if deltas:
        measured = _median(deltas)
        mad = _median([abs(d - measured) for d in deltas])
        provenance["method"] = "energy_onset_refinement"
        provenance["measured_offset_sec"] = round(measured, 3)
        provenance["measured_offset_mad_sec"] = round(mad, 3)
        reliable = (
            len(deltas) >= ALIGNMENT_MIN_ONSET_SAMPLES
            and mad <= ALIGNMENT_MAX_OFFSET_MAD_SEC
        )
        provenance["correction_reliable"] = reliable
        if reliable:
            clip_lo, clip_hi = ALIGNMENT_CORRECTION_CLIP_SEC
            correction = round(max(clip_lo, min(clip_hi, measured)), 3)
            provenance["correction_applied_sec"] = correction
            if correction != 0.0:
                for _index, word in kept:
                    if word.get("timing_source") == "energy_onset":
                        continue
                    word["start_sec"] = round(float(word["start_sec"]) + correction, 3)
                    word["end_sec"] = round(float(word["end_sec"]) + correction, 3)
                    word["timing_source"] = "measured_offset"
                    provenance["measured_offset_words"] += 1
        provenance["timing_corrected"] = bool(
            reliable or provenance["aligned_words"] == len(kept)
        )

    # Shifting unaligned words by the measured correction can create
    # overlaps against aligned neighbours; re-sanitize to restore the
    # monotonic non-overlapping contract before anything consumes this.
    kept, sanitize_report = sanitize_timed_words(kept)
    provenance["post_alignment_sanitize"] = sanitize_report
    return kept, provenance


def _segment_word(word):
    """Word dict for speech_segments: timing + confidence/alignment fields."""
    out = {
        "word": word["word"],
        "start_sec": word["start_sec"],
        "end_sec": word["end_sec"],
    }
    confidence = _word_confidence(word)
    if confidence is not None:
        out["confidence"] = confidence
    for key in ("alignment_status", "timing_source", "onset_delta_sec"):
        if word.get(key) is not None:
            out[key] = word[key]
    return out



def build_speech_segments(seq):
    groups = []
    current = []
    for item in seq:
        if item["start_sec"] is not None and current:
            prev_timed = [w for w in current if w["start_sec"] is not None]
            group_end = max(w["end_sec"] for w in prev_timed)
            gap = item["start_sec"] - group_end
            span = item["end_sec"] - prev_timed[0]["start_sec"]
            if gap > 1.0 or (span > 30.0 and gap > 0) or (len(prev_timed) >= 60 and gap > 0):
                groups.append(current)
                current = []
        current.append(item)
    if current:
        groups.append(current)

    segments = []
    for group in groups:
        timed = [w for w in group if w["start_sec"] is not None]
        if not timed:
            continue
        segments.append(
            {
                "start_sec": timed[0]["start_sec"],
                "end_sec": max(w["end_sec"] for w in timed),
                "text": " ".join(w["word"] for w in group),
                "words": [_segment_word(w) for w in timed],
            }
        )
    return segments


WHISPER_WINDOW_SEC = 28.0
WHISPER_WINDOW_OVERLAP_SEC = 2.0


def transcribe_audio_windowed(
    pipe,
    audio_wav: str | Path,
    *,
    window_sec: float = WHISPER_WINDOW_SEC,
    overlap_sec: float = WHISPER_WINDOW_OVERLAP_SEC,
    torch_module=None,
    on_window_done=None,
) -> dict:
    """Transcribe a 16 kHz WAV in <=30s single-segment windows (no internal long-form chunking)."""
    import numpy as np

    if window_sec <= 0 or window_sec > 30.0:
        raise ValueError("window_sec must be in (0, 30.0] to avoid internal long-form chunking")
    if overlap_sec < 0 or overlap_sec >= window_sec:
        raise ValueError("overlap_sec must be in [0, window_sec)")

    with wave.open(str(audio_wav), "rb") as wf:
        sample_rate = wf.getframerate()
        n_channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        n_frames = wf.getnframes()
        if sampwidth != 2:
            raise ValueError(f"Unsupported WAV sample width: {sampwidth} bytes (expected 2)")

        win_frames = max(1, int(round(window_sec * sample_rate)))
        step_frames = max(1, int(round((window_sec - overlap_sec) * sample_rate)))
        total_windows = 1 if n_frames <= win_frames else math.ceil((n_frames - win_frames) / step_frames) + 1

        word_items: list[dict] = []
        recent_timed: list[dict] = []
        text_parts: list[str] = []
        untimed_word_count = 0
        max_window_peak_bytes = 0
        cuda_ok = torch_module is not None and torch_module.cuda.is_available()

        start_frame = 0
        win_idx = 0
        while start_frame < n_frames:
            end_frame = min(n_frames, start_frame + win_frames)
            if start_frame > 0 and (end_frame - start_frame) < int(0.05 * sample_rate):
                break
            wf.setpos(start_frame)
            raw_bytes = wf.readframes(end_frame - start_frame)
            audio = np.frombuffer(raw_bytes, dtype=np.int16).astype(np.float32) / 32768.0
            if n_channels > 1:
                audio = audio.reshape(-1, n_channels).mean(axis=1)

            window_start_sec = start_frame / sample_rate
            window_end_sec = end_frame / sample_rate
            if cuda_ok and hasattr(torch_module.cuda, "reset_peak_memory_stats"):
                torch_module.cuda.reset_peak_memory_stats()

            ctx = torch_module.inference_mode() if torch_module is not None else contextlib.nullcontext()
            try:
                with ctx:
                    result = pipe(
                        {"array": audio, "sampling_rate": sample_rate},
                        return_timestamps="word",
                        generate_kwargs={"language": "indonesian", "task": "transcribe"},
                    )
            except Exception as exc:
                if cuda_ok:
                    peak_mb = torch_module.cuda.max_memory_allocated() / (1024 * 1024)
                    alloc_mb = torch_module.cuda.memory_allocated() / (1024 * 1024)
                    print(
                        f"[whisper] OOM/error at window {win_idx + 1}/{total_windows} "
                        f"({window_start_sec:.1f}-{window_end_sec:.1f}s): "
                        f"peak={peak_mb:.1f}MiB alloc={alloc_mb:.1f}MiB err={exc}"
                    )
                raise

            win_peak_bytes = int(torch_module.cuda.max_memory_allocated()) if cuda_ok else 0
            max_window_peak_bytes = max(max_window_peak_bytes, win_peak_bytes)

            win_text = (result.get("text") or "").strip()
            if win_text:
                text_parts.append(win_text)

            chunks = result.get("chunks") or []
            overlap_cutoff_sec = window_start_sec + overlap_sec
            win_words = 0
            for chunk in chunks:
                text = (chunk["text"] or "").strip()
                if not text:
                    continue
                ts = chunk.get("timestamp")
                # Store decoder confidence when the pipeline provides it
                # (score/confidence/token_probability); transformers ASR
                # word chunks usually carry none, and absence must stay
                # absence rather than an invented number.
                chunk_confidence = _word_confidence(chunk)
                if ts is None or ts[0] is None or ts[1] is None:
                    untimed_entry = {"word": text, "start_sec": None, "end_sec": None}
                    if chunk_confidence is not None:
                        untimed_entry["confidence"] = chunk_confidence
                    word_items.append(untimed_entry)
                    untimed_word_count += 1
                    continue

                abs_start = round(window_start_sec + float(ts[0]), 3)
                abs_end = round(window_start_sec + float(ts[1]), 3)
                if start_frame > 0 and abs_start <= overlap_cutoff_sec:
                    norm = text.lower()
                    is_dup = False
                    for prev in recent_timed[-25:]:
                        if prev["word"].strip().lower() != norm:
                            continue
                        overlap = min(abs_end, prev["end_sec"]) - max(abs_start, prev["start_sec"])
                        shorter = min(abs_end - abs_start, prev["end_sec"] - prev["start_sec"])
                        if (shorter > 0 and overlap / shorter > 0.5) or abs(abs_start - prev["start_sec"]) <= 0.75:
                            is_dup = True
                            break
                    if is_dup:
                        continue

                entry = {"word": text, "start_sec": abs_start, "end_sec": abs_end}
                if chunk_confidence is not None:
                    entry["confidence"] = chunk_confidence
                word_items.append(entry)
                recent_timed.append(entry)
                win_words += 1
                if len(recent_timed) > 50:
                    recent_timed = recent_timed[-50:]

            print(
                f"[whisper] win {win_idx + 1}/{total_windows} ({window_start_sec:.1f}-{window_end_sec:.1f}s) "
                f"chunks={len(chunks)} words={win_words} peak={win_peak_bytes / (1024 * 1024):.1f}MiB"
            )

            del result, audio, raw_bytes
            gc.collect()
            if cuda_ok:
                torch_module.cuda.empty_cache()

            if on_window_done is not None:
                on_window_done(win_idx, total_windows)
            win_idx += 1
            if end_frame >= n_frames:
                break
            start_frame += step_frames

    return {
        "text": " ".join(text_parts).strip(),
        "word_items": word_items,
        "untimed_word_count": untimed_word_count,
        "windows": win_idx,
        "max_window_peak_bytes": max_window_peak_bytes,
    }


HOOK_MAX_WORDS = 10


def build_hook_prompt(transcript: str, visual_summary: str, attention_line: str = "") -> str:
    # Grounding order matters (2026-12-11 live hook was graffiti
    # philosophy over girlfriend banter): the core transcript is the
    # primary source and comes first; the visual summary is location
    # context only and must never supply the hook topic.
    return (
        "Buat SATU kalimat hook pembuka (1,5 detik pertama) untuk klip TikTok GTA V Roleplay ini.\n"
        "Aturan wajib:\n"
        "- Hook WAJIB merangkum topik/konflik dari TRANSKRIP DIALOG INTI di bawah, bukan dari gambar.\n"
        "- Satu pertanyaan provokatif atau pernyataan ketegangan tentang isi dialog itu.\n"
        "- Maksimal 10 kata, dalam Bahasa Indonesia sesuai dialog klip.\n"
        "- Ringkasan visual hanya konteks lokasi: ABAIKAN tulisan, grafiti, papan nama, "
        "benda, dan latar yang tidak dibicarakan dalam dialog. Jika visual bertentangan dengan "
        "dialog, ikuti dialog.\n"
        "- JANGAN menulis ulang transkrip atau mengarang fakta di luar dialog inti.\n"
        "- Balas HANYA teks hook-nya saja tanpa tanda kutip atau penjelasan lain.\n\n"
        f"Transkrip dialog inti klip (sumber utama hook): {transcript}\n"
        + (
            f"Baris dialog terkuat di awal klip (goda ketegangan baris ini, "
            f"jangan menyalinnya mentah): {attention_line}\n"
            if attention_line and attention_line.strip()
            else ""
        )
        + f"Ringkasan visual (konteks lokasi saja): {visual_summary}\n"
    )


def normalize_hook_text(raw: str, max_words: int = HOOK_MAX_WORDS) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = re.sub(r"\s+", " ", raw.replace("\r", " ").replace("\n", " ")).strip()
    cleaned = cleaned.strip('"\'` ')
    if not cleaned:
        return ""
    words = cleaned.split(" ")
    if len(words) > max_words:
        cleaned = " ".join(words[:max_words])
    return cleaned


def draft_hook_text(
    transcript: str,
    visual_summary: str,
    generate_fn,
    attention_line: str = "",
) -> str:
    """Draft a short 1.5s hook_text via Qwen without touching transcript, timings, or scores.

    Text only on purpose: the core transcript is the primary source,
    the validated attention line carries the opening beat, and the
    visual summary already carries location context. Attaching the
    nearest frame paid roughly 646 image tokens for context the
    prompt told the model to ignore (writing, graffiti, background).
    No core transcript means no grounded hook: return an honest empty
    hook (editable in review) instead of letting the visual summary
    invent the topic.
    """
    if not isinstance(transcript, str) or not transcript.strip():
        return ""
    prompt = build_hook_prompt(transcript, visual_summary, attention_line)
    messages = [
        {
            "role": "system",
            "content": [{"type": "text", "text": "Kamu adalah editor hook TikTok @side.ox. Jawab singkat dan tajam."}],
        },
        {"role": "user", "content": [{"type": "text", "text": prompt}]},
    ]
    try:
        raw = generate_fn(messages, max_new_tokens=64)
        return normalize_hook_text(raw)
    except Exception:
        return ""


def extract_json(raw: str) -> dict:
    if not raw or not raw.strip():
        raise ValueError("Output Qwen kosong.")
    try:
        return json.loads(raw.strip())
    except json.JSONDecodeError:
        pass
    m = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", raw, re.DOTALL)
    if m:
        return json.loads(m.group(1))
    start, end = raw.find("{"), raw.rfind("}")
    if start != -1 and end > start:
        return json.loads(raw[start : end + 1])
    raise ValueError(f"Tidak ada JSON valid di output Qwen. Raw: {raw[:300]!r}")


def _clean_json_text(raw: str) -> str:
    cleaned = re.sub(r",\s*([}\]])", r"\1", raw)
    cleaned = re.sub(r'([}\]"0-9]|true|false|null)\s*\n(\s*["{\[])', r'\1,\n\2', cleaned)
    return re.sub(r'([}\]"0-9]|true|false|null)[ \t]+(["{\[])', r'\1, \2', cleaned)


def repair_and_parse_qwen_json(raw_output: str, retry_fn=None) -> tuple[dict, str]:
    """Parse Qwen JSON output with regex repair and one optional regeneration retry."""
    try:
        return extract_json(raw_output), raw_output
    except (ValueError, json.JSONDecodeError) as first_err:
        cleaned_raw = _clean_json_text(raw_output)
        try:
            return extract_json(cleaned_raw), raw_output
        except (ValueError, json.JSONDecodeError) as clean_err:
            print(f"[qwen_json_repair] repair failed ({first_err} / {clean_err}); len={len(raw_output)} head={raw_output[:300]!r} tail={raw_output[-300:]!r}")
            if retry_fn is None:
                raise
            retried_raw = retry_fn(raw_output)
            try:
                return extract_json(_clean_json_text(retried_raw)), retried_raw
            except (ValueError, json.JSONDecodeError) as retry_err:
                print(f"[qwen_json_repair] retry failed ({retry_err}); retried_raw={retried_raw[:500]!r}")
                raise


# Schema keys named in the text-only JSON repair retry, in prompt order.
# limitations is pipeline-appended, never model output, so it stays out.
QWEN_RETRY_SCHEMA_KEYS = (
    "kategori_utama",
    "skor",
    "layak_render",
    "momen_mulai_detik",
    "momen_selesai_detik",
    "attention_line",
    "attention_start_detik",
    "ringkasan_visual",
    "hud_verbatim",
    "hud_events",
    "proper_noun_corrections",
)
# A main call that generated within this many tokens of the cap likely
# stopped at the cap, so its raw text may be missing tail values that
# only the images can re-derive.
QWEN_RETRY_NEAR_CAP_TOKENS = 32


def qwen_retry_needs_images(
    bad_raw: str,
    generated_tokens: int | None = None,
    max_new_tokens: int = QWEN_MAX_NEW_TOKENS,
) -> bool:
    """True only when the bad raw looks truncated, not merely malformed.

    No closing brace at all, or a generated count near the cap, means
    values may never have been emitted and a text-only syntax fix
    cannot recover them. Anything else keeps its values in the raw
    text, so re-sending all 10 images to fix commas is pure waste.
    """
    if not isinstance(bad_raw, str) or "}" not in bad_raw:
        return True
    return (
        isinstance(generated_tokens, int)
        and not isinstance(generated_tokens, bool)
        and generated_tokens >= max_new_tokens - QWEN_RETRY_NEAR_CAP_TOKENS
    )


def build_qwen_json_retry_messages(
    bad_raw: str,
    original_messages: list,
    generated_tokens: int | None = None,
    max_new_tokens: int = QWEN_MAX_NEW_TOKENS,
) -> tuple[list, bool]:
    """Build the single JSON repair retry; returns (messages, used_images).

    Default is text only: the bad raw, the schema keys, and a
    preserve-values fix-syntax instruction. The full-image form (the
    original messages plus the bad raw) is used only when
    qwen_retry_needs_images says the raw looks truncated. Exactly one
    of the two is ever sent: repair_and_parse_qwen_json calls its
    retry_fn once, and a failed text-only retry does not fall through
    to a second image retry.
    """
    if qwen_retry_needs_images(bad_raw, generated_tokens, max_new_tokens):
        return (
            list(original_messages)
            + [
                {"role": "assistant", "content": [{"type": "text", "text": bad_raw}]},
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "text",
                            "text": "Outputmu bukan JSON valid. Balas HANYA objek JSON valid tanpa teks lain.",
                        }
                    ],
                },
            ],
            True,
        )
    schema_keys = ", ".join(QWEN_RETRY_SCHEMA_KEYS)
    skor_keys = ", ".join(QWEN_SCORE_KEYS)
    prompt = (
        "Output berikut bukan JSON valid. Perbaiki HANYA sintaks JSON-nya "
        "(koma, kurung kurawal, tanda kutip, escape) dan balas HANYA satu "
        "objek JSON valid tanpa teks lain.\n"
        "Pertahankan semua nilai yang sudah ada persis seperti aslinya: "
        "jangan mengubah skor, kategori, timestamp, atau teks, dan jangan "
        "menambah fakta visual atau dialog baru.\n"
        f"Key objek harus persis: {schema_keys}. "
        f"Key di dalam skor harus persis: {skor_keys}.\n"
        "Jika key wajib tidak ada di output, tambahkan dengan nilai paling "
        "konservatif yang konsisten dengan isi output (skor 0, "
        "layak_render false, list kosong, string kosong).\n\n"
        f"Output yang harus diperbaiki:\n{bad_raw}"
    )
    system = [
        msg
        for msg in original_messages
        if isinstance(msg, dict) and msg.get("role") == "system"
    ][:1]
    return (
        system + [{"role": "user", "content": [{"type": "text", "text": prompt}]}],
        False,
    )


def qwen_placement_evidence(model) -> dict:
    """Best-effort placement evidence for a loaded Qwen model.

    an auto device_map could silently CPU-offload layers and the old
    load recorded nothing, so a slow run could not tell placement
    apart from decode cost. Every field is an honest null when the
    model object does not expose it; nothing is inferred from the
    requested load arguments.
    """
    devices = None
    all_cuda = None
    device_map = getattr(model, "hf_device_map", None)
    if isinstance(device_map, dict) and device_map:
        normalized = []
        for value in device_map.values():
            if isinstance(value, bool):
                normalized.append(str(value).lower())
            elif isinstance(value, int):
                # Accelerate writes a bare int for a CUDA device index.
                normalized.append(f"cuda:{value}")
            else:
                normalized.append(str(value))
        devices = sorted(set(normalized))
        all_cuda = all(
            device == "cuda" or device.startswith("cuda:") for device in normalized
        )
    dtype = getattr(model, "dtype", None)
    config = getattr(model, "config", None)
    if dtype is None and config is not None:
        dtype = getattr(config, "dtype", None)
        if dtype is None:
            dtype = getattr(config, "torch_dtype", None)
    attn = None
    if config is not None:
        attn = getattr(config, "_attn_implementation", None)
        if attn is None:
            attn = getattr(config, "attn_implementation", None)
    if attn is None:
        attn = getattr(model, "_attn_implementation", None)
    return {
        "device_map_all_cuda": all_cuda,
        "device_map_devices": devices,
        "model_dtype": str(dtype) if dtype is not None else None,
        "attn_implementation": str(attn) if attn is not None else None,
    }


def gpu_memory_evidence(torch_module) -> dict:
    """Best-effort CUDA memory evidence in decimal MB, honest nulls.

    max_* fields use PyTorch peak counters when available and fall
    back to current allocated/reserved, so the next live run records
    the Qwen3 5-frame + 5-HUD-crop footprint instead of leaving VRAM
    fit as an estimate.
    """
    cuda = getattr(torch_module, "cuda", None)

    def read_mb(*names):
        for name in names:
            fn = getattr(cuda, name, None)
            if callable(fn):
                try:
                    return round(float(fn()) / 1_000_000.0, 1)
                except Exception:
                    return None
        return None

    return {
        "gpu_allocated_mb": read_mb("memory_allocated"),
        "gpu_reserved_mb": read_mb("memory_reserved"),
        "gpu_max_allocated_mb": read_mb(
            "max_memory_allocated", "memory_allocated"
        ),
        "gpu_max_reserved_mb": read_mb("max_memory_reserved", "memory_reserved"),
    }


def release_cuda_memory(torch_module) -> dict:
    """Free cached CUDA blocks after a model unload; return evidence.

    Stages are sequential: Whisper must not stay resident while Qwen
    loads. Callers delete model references first, then this collects
    Python cycles, returns cached blocks to the driver, and records
    allocated/reserved MB after the release so the transition is
    diagnosable from model_timings instead of guessed.
    """
    gc.collect()
    cuda = getattr(torch_module, "cuda", None)
    for name in ("empty_cache", "ipc_collect"):
        fn = getattr(cuda, name, None)
        if callable(fn):
            with contextlib.suppress(Exception):
                fn()
    gc.collect()
    return gpu_memory_evidence(torch_module)


def apply_proper_nouns(text: str) -> str:
    def repl(m):
        return LOWER_TO_PROPER.get(m.group(0).lower(), m.group(0))

    pattern = r"\b(" + "|".join(re.escape(n.lower()) for n in PROPER_NOUNS) + r")\b"
    return re.sub(pattern, repl, text, flags=re.IGNORECASE)


class StageTimings:
    """Per-stage wall-clock timings for progress.json and logs.

    Only stages the pipeline itself can observe are recorded (install,
    audio extract, model download/load, transcribe, per-slice frame
    extraction / Qwen generate / hook, candidate build). Provision,
    upload and download happen in the runner and are not claimed here.
    """

    def __init__(self) -> None:
        self._started = time.monotonic()
        self._values: dict[str, float] = {}

    def record(self, name: str, seconds: float) -> float:
        self._values[name] = round(self._values.get(name, 0.0) + max(0.0, seconds), 3)
        print(f"[timing] {name}={seconds:.2f}s cumulative={self._values[name]:.2f}s")
        return self._values[name]

    def get(self, name: str) -> float | None:
        return self._values.get(name)

    @contextlib.contextmanager
    def measure(self, name: str):
        start = time.monotonic()
        try:
            yield
        finally:
            self.record(name, time.monotonic() - start)

    def snapshot(self) -> dict:
        return {**self._values, "pipeline_total_sec": round(time.monotonic() - self._started, 3)}


# Runtime files Transformers needs for the two pinned models. Prefetching
# only these keeps the measured download equivalent to what
# from_pretrained would fetch, instead of pulling unrelated repository
# artifacts (for example alternate weight formats) into the timing.
# Weight shards only in the layout the pinned loaders consume:
# single-file model.safetensors (Whisper fp16, 3.09 GB) or sharded
# model-00001-of-00002.safetensors (Qwen). A bare "*.safetensors"
# also pulled Whisper's fp32 variant shards
# (model.fp32-00001/2-of-00002.safetensors, 6.17 GB) that the fp16
# loader never reads: live job mxj9937j downloaded 9.27 GB and spent
# 384s before transcribing. Variant files (fp32/fp16/bf16 suffixes)
# are deliberately not matched.
MODEL_SNAPSHOT_ALLOW_PATTERNS = (
    "model.safetensors",
    "model-*-of-*.safetensors",
    "*.json",
    "*.txt",
    "*.jinja",
    "*.model",
    "*.tiktoken",
)


def _path_size_bytes(path: Path) -> int | None:
    """Total regular-file bytes under path, or None if not measurable.

    A missing path is measurable as zero. Snapshot entries are usually
    symlinks into the Hugging Face blob store, so file sizes follow
    links. Any unreadable entry makes the whole measurement null rather
    than presenting a partial byte count as exact.
    """
    try:
        if not path.exists():
            return 0
        if path.is_file():
            return path.stat().st_size
        total = 0
        for entry in path.rglob("*"):
            if entry.is_file():
                total += entry.stat().st_size
        return total
    except OSError:
        return None


def _physical_path_size_bytes(path: Path) -> int | None:
    """Physical bytes under path, counting each inode once.

    Hugging Face cache layout stores each file once under blobs/ and
    links it from snapshots/<rev>/. Following links over the whole
    repo cache dir therefore counts every downloaded byte twice
    (live evidence: downloaded_bytes was exactly 2x snapshot_bytes).
    Dedupe by (st_dev, st_ino) so hard links and snapshot symlinks
    to one blob count once. Missing path is zero; any unreadable
    entry makes the measurement null, same honesty rule as
    _path_size_bytes.
    """
    try:
        if not path.exists():
            return 0
        seen: set[tuple[int, int]] = set()
        total = 0
        entries = [path] if path.is_file() else list(path.rglob("*"))
        for entry in entries:
            if not entry.is_file():
                continue
            stat = entry.stat()
            key = (stat.st_dev, stat.st_ino)
            if key in seen:
                continue
            seen.add(key)
            total += stat.st_size
        return total
    except OSError:
        return None


def _cache_downloaded_bytes_delta(
    cache_dir: Path,
    blobs_before: int | None,
    dedupe_before: int | None,
) -> int | None:
    """Downloaded bytes since the before measurements, or None.

    Preferred surface is the physical blobs/ dir: new blobs are the
    bytes actually transferred. When no blobs dir exists after the
    download (nonstandard cache layout), fall back to the inode
    deduped whole-repo delta. A blobs dir that appears during the
    download counts from zero, because pre-existing snapshot files
    were not transferred by this call.
    """
    blobs_dir = cache_dir / "blobs"
    if blobs_dir.exists():
        blobs_after = _physical_path_size_bytes(blobs_dir)
        if blobs_after is None or blobs_before is None:
            return None
        return max(0, blobs_after - blobs_before)
    dedupe_after = _physical_path_size_bytes(cache_dir)
    if dedupe_after is None or dedupe_before is None:
        return None
    return max(0, dedupe_after - dedupe_before)


def _hf_repo_cache_dir(model_id: str) -> Path:
    """Hugging Face cache directory for one model repository."""
    cache_dir: Path | None = None
    try:
        from huggingface_hub import constants as hf_constants

        configured = getattr(hf_constants, "HF_HUB_CACHE", None) or getattr(
            hf_constants, "HUGGINGFACE_HUB_CACHE", None
        )
        if configured:
            cache_dir = Path(configured)
    except Exception:
        cache_dir = None
    if cache_dir is None:
        if os.environ.get("HF_HUB_CACHE"):
            cache_dir = Path(os.environ["HF_HUB_CACHE"])
        elif os.environ.get("HF_HOME"):
            cache_dir = Path(os.environ["HF_HOME"]) / "hub"
        elif os.environ.get("XDG_CACHE_HOME"):
            cache_dir = Path(os.environ["XDG_CACHE_HOME"]) / "huggingface" / "hub"
        else:
            cache_dir = Path.home() / ".cache" / "huggingface" / "hub"
    return cache_dir / f"models--{model_id.replace('/', '--')}"


def measure_model_download(
    model_id: str, timings: StageTimings, timing_name: str
) -> dict:
    """Prefetch one model snapshot and measure download time and bytes.

    The subsequent from_pretrained call is unchanged and reuses the
    Hugging Face cache, so its measured load time excludes the network
    transfer. Measurement is best-effort: if snapshot_download is
    unavailable or fails, the pipeline still proceeds to the original
    from_pretrained path and reports null or failed status honestly.
    """
    result: dict = {
        "model_id": model_id,
        "download_sec": None,
        "load_sec": None,
        "downloaded_bytes": None,
        "snapshot_bytes": None,
        "download_status": "unavailable",
        "load_includes_download": True,
    }
    try:
        from huggingface_hub import snapshot_download
    except Exception as exc:
        print(
            f"[model_timing] {model_id} download measurement unavailable "
            f"({type(exc).__name__}); load timing may include download."
        )
        return result

    cache_dir = _hf_repo_cache_dir(model_id)
    blobs_dir = cache_dir / "blobs"
    # Absent blobs dir before the download is a real zero for the
    # blobs delta; an existing but unreadable one stays null.
    blobs_before = _physical_path_size_bytes(blobs_dir) if blobs_dir.exists() else 0
    dedupe_before = _physical_path_size_bytes(cache_dir)
    started = time.monotonic()
    snapshot_path: Path | None = None
    try:
        snapshot_path = Path(
            snapshot_download(
                repo_id=model_id,
                allow_patterns=list(MODEL_SNAPSHOT_ALLOW_PATTERNS),
            )
        )
        result["download_status"] = "ok"
        result["load_includes_download"] = False
    except Exception as exc:
        result["download_status"] = "failed"
        print(
            f"[model_timing] {model_id} snapshot prefetch failed "
            f"({type(exc).__name__}); falling back to from_pretrained download."
        )
    finally:
        elapsed = time.monotonic() - started
        result["download_sec"] = timings.record(timing_name, elapsed)
        result["downloaded_bytes"] = _cache_downloaded_bytes_delta(
            cache_dir, blobs_before, dedupe_before
        )
        if snapshot_path is not None:
            result["snapshot_bytes"] = _path_size_bytes(snapshot_path)
    print(
        f"[model_timing] {model_id} status={result['download_status']} "
        f"download_sec={result['download_sec']} "
        f"downloaded_bytes={result['downloaded_bytes']} "
        f"snapshot_bytes={result['snapshot_bytes']}"
    )
    return result


def plan_slices(
    duration_sec: float,
    slice_sec: float = SLICE_SEC,
    overlap_sec: float = SLICE_OVERLAP_SEC,
) -> list[dict]:
    """Plan overlapping analysis slices covering [0, duration_sec].

    Short inputs stay one slice. A short tail (<=45s past the last full
    slice) extends that slice instead of paying a whole extra Qwen call
    for a near-duplicate overlap window.
    """
    duration = float(duration_sec)
    if duration <= 0:
        raise ValueError(f"duration_sec harus positif, dapat {duration_sec!r}")
    slice_len = max(30.0, float(slice_sec))
    step = max(15.0, slice_len - max(0.0, min(float(overlap_sec), slice_len - 15.0)))
    slices: list[dict] = []
    start = 0.0
    while True:
        end = min(start + slice_len, duration)
        if end < duration and duration - end <= 45.0:
            end = duration
        slices.append(
            {
                "slice_index": len(slices),
                "slice_start_sec": round(start, 3),
                "slice_end_sec": round(end, 3),
            }
        )
        if end >= duration:
            return slices
        start += step


def segments_in_range(segments: list[dict], start_sec: float, end_sec: float) -> list[dict]:
    """Speech segments overlapping [start_sec, end_sec], absolute times kept."""
    return [
        s
        for s in segments
        if _is_finite_number(s.get("start_sec"))
        and _is_finite_number(s.get("end_sec"))
        and float(s["end_sec"]) > start_sec
        and float(s["start_sec"]) < end_sec
    ]


def slice_transcript_text(segments: list[dict], start_sec: float, end_sec: float) -> str:
    """Timestamped transcript for one slice only (never the full VOD).

    Absolute timestamps let Qwen localize the moment in the same
    coordinate system the candidate bounds use.
    """
    lines = [
        f"[{float(s['start_sec']):.1f}-{float(s['end_sec']):.1f}] {s['text']}"
        for s in segments_in_range(segments, start_sec, end_sec)
    ]
    return "\n".join(lines) if lines else "(tidak ada dialog tertranskrip di slice ini)"


def normalize_qwen_parsed(qwen: dict) -> dict:
    """Validate one parsed Qwen object and apply the machine layak rule.

    The observed kategori_utama is preserved even when every score is
    below the layak threshold; only layak_render is corrected. Unknown
    extra keys are stripped with a limitation instead of killing a long
    job, but an invalid category, score, HUD event or proper-noun
    correction fails closed.
    """
    if not isinstance(qwen, dict):
        raise ValueError("parsed Qwen bukan objek JSON.")
    missing = QWEN_PARSED_KEYS - set(qwen.keys())
    if missing:
        raise ValueError(f"parsed Qwen kehilangan key: {sorted(missing)}")
    out = {k: qwen[k] for k in QWEN_PARSED_KEYS | QWEN_OPTIONAL_KEYS if k in qwen}
    limitations = list(out.get("limitations") or [])
    extra = set(qwen.keys()) - QWEN_PARSED_KEYS - QWEN_OPTIONAL_KEYS
    if extra:
        limitations.append(f"Key Qwen di luar skema dibuang: {sorted(extra)}.")
    if out["kategori_utama"] not in QWEN_CATEGORIES:
        raise ValueError(f"kategori_utama tidak valid: {out['kategori_utama']!r}")
    if not isinstance(out["skor"], dict) or not out["skor"]:
        raise ValueError("skor Qwen harus objek tidak kosong.")
    skor: dict[str, float] = {}
    for key, value in out["skor"].items():
        if key not in QWEN_SCORE_KEYS and key != "seru":
            raise ValueError(f"key skor tidak valid: {key!r}")
        try:
            number = float(value)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"skor {key} bukan angka: {value!r}") from exc
        if isinstance(value, bool) or not math.isfinite(number) or not 0.0 <= number <= 10.0:
            raise ValueError(f"skor {key} di luar 0-10: {value!r}")
        skor[key] = number
    out["skor"] = skor
    if isinstance(out["layak_render"], str):
        out["layak_render"] = out["layak_render"].strip().lower() in {"true", "1", "ya", "yes"}
    if not isinstance(out["layak_render"], bool):
        raise ValueError("layak_render Qwen harus boolean.")
    if not isinstance(out["ringkasan_visual"], str):
        raise ValueError("ringkasan_visual Qwen harus string.")
    for key in ("hud_verbatim", "hud_events", "proper_noun_corrections"):
        if not isinstance(out[key], list):
            raise ValueError(f"{key} Qwen harus list.")
    for ev in out["hud_events"]:
        if ev not in HUD_EVENTS:
            raise ValueError(f"hud_events tidak valid: {ev!r}")
    for corr in out["proper_noun_corrections"]:
        if not isinstance(corr, dict) or corr.get("koreksi") not in PROPER_NOUNS:
            raise ValueError(f"proper_noun_corrections tidak valid: {corr!r}")
    for key in ("momen_mulai_detik", "momen_selesai_detik", "attention_start_detik"):
        if key in out and not _is_finite_number(out[key]):
            limitations.append(f"{key} Qwen bukan angka berhingga, batas momen diabaikan.")
            del out[key]
    if "attention_line" in out and not (
        isinstance(out["attention_line"], str) and out["attention_line"].strip()
    ):
        limitations.append("attention_line Qwen kosong/bukan string, diabaikan.")
        del out["attention_line"]
    max_score = max(skor.values())
    expected_layak = bool(max_score >= LAYAK_MIN_SCORE and out["kategori_utama"] != "netral")
    if out["layak_render"] != expected_layak:
        out["layak_render"] = expected_layak
        limitations.append(
            "layak_render dikoreksi oleh aturan mesin karena tidak konsisten dengan skor."
        )
    category_score = skor.get(out["kategori_utama"])
    if category_score is not None and category_score < max_score - 2.0:
        limitations.append(
            "kategori_utama dipertahankan sebagai kategori teramati walau skornya "
            f"({category_score:.1f}) jauh di bawah skor tertinggi ({max_score:.1f})."
        )
    if limitations:
        out["limitations"] = limitations
    return out


def scenario_for_qwen(qwen: dict) -> str:
    """Scenario from the observed category; HUD only breaks generic ties."""
    scenario = SCENARIO_MAP[qwen["kategori_utama"]]
    if qwen["kategori_utama"] in {"netral", "seru", "konfrontasi"}:
        if "HUD_KILL_FEED" in qwen["hud_events"]:
            return "COMBAT_ACTION"
        if "HUD_POLICE_DISPATCH" in qwen["hud_events"]:
            return "POLICE_ENCOUNTER"
    return scenario


def _clamp_core(
    start: float,
    end: float,
    duration_sec: float,
    min_sec: float = CANDIDATE_MIN_SEC,
) -> tuple[float, float]:
    """Force core bounds to [0, duration] and min_sec-83.5s.

    83.5s = CANDIDATE_MAX_SEC (88.5s window) minus the 5s context margin,
    so a maxed core never consumes the whole window. Callers that will
    expand a short core to segment boundaries pass min_sec=0: the
    default floor expansion centers the short moment, moving its
    start into the preceding silence gap before expansion ever runs.
    """
    duration = float(duration_sec)
    target_min = min(min_sec, duration)
    target_max = min(CORE_HARD_MAX_SEC, duration)
    start = max(0.0, min(float(start), duration))
    end = max(0.0, min(float(end), duration))
    if end < start:
        start, end = end, start
    length = end - start
    if length > target_max:
        center = (start + end) / 2.0
        start, end = center - target_max / 2.0, center + target_max / 2.0
    elif length < target_min:
        center = (start + end) / 2.0 if length > 0 else start
        start, end = center - target_min / 2.0, center + target_min / 2.0
    if start < 0.0:
        end -= start
        start = 0.0
    if end > duration:
        start -= end - duration
        end = duration
    start = max(0.0, start)
    end = min(duration, max(end, start + min(target_min, duration - start)))
    return round(start, 3), round(end, 3)


def _expand_core_to_complete_beat(
    core_start: float,
    core_end: float,
    slice_start_sec: float,
    slice_end_sec: float,
    speech_segments: list[dict],
    duration_sec: float,
    beat_start_sec: float | None = None,
) -> tuple[float, float]:
    """Grow a short core to a complete beat at segment boundaries.

    Snaps a mid-segment end forward to that segment's end (the payoff
    sentence finishes), then includes following segments while the gap
    stays conversational, until CORE_TARGET_MIN_SEC. If the following
    speech is separated by dead air, earlier setup segments are
    included instead, but never so far back that a validated attention
    beat would land later than ATTENTION_MAX_FLAT_LEAD_SEC into the
    clip. Raw expansion inside the slice is the last resort. Bounds
    stay inside the slice and the core hard max; _clamp_core remains
    the final gate-floor enforcement.
    """
    lo = max(0.0, float(slice_start_sec))
    hi = min(float(duration_sec), float(slice_end_sec))
    start = max(lo, min(float(core_start), hi))
    end = max(start, min(float(core_end), hi))
    target = min(CORE_TARGET_MIN_SEC, hi - lo, CORE_HARD_MAX_SEC)
    segments = sorted(
        segments_in_range(speech_segments, lo, hi),
        key=lambda s: float(s["start_sec"]),
    )

    # Finish the sentence the core end cuts through.
    for seg in segments:
        seg_start, seg_end = float(seg["start_sec"]), float(seg["end_sec"])
        if seg_start < end < seg_end and seg_end - start <= CORE_HARD_MAX_SEC:
            end = min(hi, seg_end)
            break

    # Extend the payoff end segment by segment.
    for seg in segments:
        if end - start >= target:
            break
        seg_start, seg_end = float(seg["start_sec"]), float(seg["end_sec"])
        if seg_end <= end:
            continue
        if seg_start - end > CORE_EXPAND_MAX_GAP_SEC:
            break
        end = min(hi, seg_end, start + CORE_HARD_MAX_SEC)

    # Extend the setup start segment by segment, respecting the
    # strong-opening lead limit when a beat is known.
    earliest_start = lo
    if beat_start_sec is not None:
        earliest_start = max(lo, float(beat_start_sec) - ATTENTION_MAX_FLAT_LEAD_SEC)
    for seg in reversed(segments):
        if end - start >= target:
            break
        seg_start, seg_end = float(seg["start_sec"]), float(seg["end_sec"])
        if seg_start >= start:
            continue
        if start - seg_end > CORE_EXPAND_MAX_GAP_SEC:
            break
        if seg_start < earliest_start:
            start = earliest_start
            break
        start = max(seg_start, end - CORE_HARD_MAX_SEC)

    # Last resort: raw room inside the slice, end first.
    if end - start < target:
        end = min(hi, start + target)
    if end - start < target:
        start = max(earliest_start, end - target)
    return _clamp_core(start, end, duration_sec)


def _attention_tokens(text: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", text.lower())


def validate_attention_beat(
    parsed: dict,
    speech_segments: list[dict],
    slice_start_sec: float,
    slice_end_sec: float,
) -> tuple[float, str] | None:
    """Machine-validate Qwen's attention line against the transcript.

    Qwen judges WHICH dialogue line is strongest; the machine only
    verifies that the line actually exists in this slice's transcript
    and where it starts. The raw Qwen timestamp is never trusted: the
    beat time comes from the matched segment (first matching word
    time when word timings exist). A line matching a different
    segment than the raw timestamp claims is re-anchored to that
    segment; a line matching nothing (>=50% of its tokens in one
    segment) returns None and callers fall back to prior logic.
    """
    line = parsed.get("attention_line")
    if not isinstance(line, str) or not line.strip():
        return None
    line_tokens = _attention_tokens(line)
    if not line_tokens:
        return None
    best = None  # (overlap_ratio, segment)
    for seg in segments_in_range(speech_segments, slice_start_sec, slice_end_sec):
        seg_tokens = set(_attention_tokens(str(seg.get("text") or "")))
        if not seg_tokens:
            continue
        ratio = sum(1 for t in line_tokens if t in seg_tokens) / len(line_tokens)
        if best is None or ratio > best[0]:
            best = (ratio, seg)
    if best is None or best[0] < 0.5:
        return None
    seg = best[1]
    beat_start = float(seg["start_sec"])
    for word in seg.get("words") or []:
        if (
            _is_finite_number(word.get("start_sec"))
            and _attention_tokens(str(word.get("word") or ""))[:1] == line_tokens[:1]
        ):
            beat_start = float(word["start_sec"])
            break
    if not (float(slice_start_sec) - 0.001 <= beat_start < float(slice_end_sec)):
        return None
    return round(beat_start, 3), line.strip()


def _densest_window_start(
    range_start: float,
    range_end: float,
    window_len: float,
    speech_segments: list[dict],
) -> float:
    """Start of the window_len subwindow of [range_start, range_end]
    holding the most measured speech (segment-start aligned)."""
    in_range = segments_in_range(speech_segments, range_start, range_end)
    latest_start = max(range_start, range_end - window_len)
    starts = {float(range_start)}
    for seg in in_range:
        starts.add(max(range_start, min(float(seg["start_sec"]), latest_start)))
    best_start, best_score = float(range_start), -1.0
    for start in sorted(starts):
        start = min(start, latest_start)
        end = start + window_len
        speech_sec = 0.0
        words = 0
        for seg in in_range:
            overlap = min(float(seg["end_sec"]), end) - max(float(seg["start_sec"]), start)
            if overlap > 0:
                speech_sec += overlap
                words += len(seg.get("words") or [])
        score = speech_sec + 0.01 * words
        if score > best_score:
            best_start, best_score = start, score
    return best_start



# Independent heat signals (2026-12-11 selection defect): the source
# contained genuinely heated dialogue Qwen never surfaced, while
# ordinary conversation scored 8-9. Per-slice Qwen taste alone cannot
# rank slices against each other, and garbled transcript hides heat
# from the model. These transcript-measured signals do not rely on
# Qwen: profanity density, exclamations, laughter, overlapping
# speech, and speech rate.
_HEAT_PROFANITY = {
    "anjing", "bangsat", "kontol", "memek", "tolol", "goblok",
    "kampret", "sialan", "brengsek", "tai", "asu", "jancok", "cok",
    "babi", "monyet", "setan", "gila", "anjir", "anjay", "bego",
    "idiot", "sial", "keparat", "laknat",
}
_HEAT_LAUGHTER = ("wkwk", "haha", "ngakak", "hahaha", "wkkw")
HEAT_OVERRIDE_MIN_SCORE = 6.0


def _heat_signals(segments: list[dict], start_sec: float, end_sec: float) -> dict:
    profanity = 0
    exclamations = 0
    laughter = 0
    words = 0
    overlaps = 0
    repetitions = 0
    silence_gaps = 0
    turn_rate = 0
    prev_end = None
    prev_token = None
    for seg in segments_in_range(segments, start_sec, end_sec):
        text = str(seg.get("text") or "")
        tokens = [t.strip(".,!?;:\"\'()[]").lower() for t in text.split()]
        words += len(tokens)
        profanity += sum(1 for t in tokens if t in _HEAT_PROFANITY)
        exclamations += text.count("!")
        lowered = text.lower()
        laughter += sum(lowered.count(marker) for marker in _HEAT_LAUGHTER)
        for token in tokens:
            if token and token == prev_token:
                repetitions += 1
            if token:
                prev_token = token
        seg_start = float(seg["start_sec"])
        if prev_end is not None and seg_start < prev_end - 0.05:
            overlaps += 1
        elif prev_end is not None and seg_start - prev_end >= 1.5:
            # Long silence inside dialogue: awkwardness signal,
            # recorded separately from heat.
            silence_gaps += 1
        turn_rate += 1
        prev_end = max(prev_end or 0.0, float(seg["end_sec"]))
    span_min = max((end_sec - start_sec) / 60.0, 0.001)
    wpm = words / span_min
    score = (
        profanity * 2.0
        + exclamations * 1.0
        + laughter * 1.5
        + overlaps * 1.0
        + min(3.0, repetitions * 0.5)
        + max(0.0, min(3.0, (wpm - 160.0) / 40.0))
    )
    return {
        "heat_score": round(score, 3),
        "profanity_count": profanity,
        "exclamation_count": exclamations,
        "laughter_count": laughter,
        "overlap_count": overlaps,
        "repetition_count": repetitions,
        "silence_gap_count": silence_gaps,
        "segment_turns_per_minute": round(turn_rate / span_min, 1),
        "words_per_minute": round(wpm, 1),
    }


def _hottest_window(
    segments: list[dict], slice_start: float, slice_end: float, window_sec: float = 35.0
) -> tuple[float, float, dict] | None:
    """Hottest segment-aligned window in the slice by heat signals."""
    best = None
    for seg in segments_in_range(segments, slice_start, slice_end):
        start = max(float(slice_start), float(seg["start_sec"]) - 2.0)
        end = min(float(slice_end), start + window_sec)
        if end - start < CANDIDATE_MIN_SEC:
            continue
        signals = _heat_signals(segments, start, end)
        if best is None or signals["heat_score"] > best[2]["heat_score"]:
            best = (start, end, signals)
    return best


def refine_core_bounds(
    slice_start_sec: float,
    slice_end_sec: float,
    parsed: dict,
    speech_segments: list[dict],
    duration_sec: float,
) -> tuple[float, float, str]:
    """Bounded core for one slice: Qwen moment if valid, else densest speech.

    Shorter cores are preferred over the cap: a Qwen moment over
    CORE_PREFERRED_MAX_SEC (60s) keeps its full length (up to the 83.5s
    hard core max) only when the max Qwen score is at least
    CORE_LONG_JUSTIFY_MIN_SCORE (8.0) AND measured speech coverage of
    the moment is at least CORE_LONG_JUSTIFY_MIN_SPEECH_COVERAGE
    (0.35); otherwise it is shortened to the densest 60s subwindow.
    The speech-density fallback core is FALLBACK_CORE_SEC (45s) and
    the no-speech fallback is NO_SPEECH_CORE_SEC (30s), not 60s.
    """
    moment_start = parsed.get("momen_mulai_detik")
    moment_end = parsed.get("momen_selesai_detik")
    if _is_finite_number(moment_start) and _is_finite_number(moment_end):
        start = max(float(slice_start_sec), float(moment_start))
        end = min(float(slice_end_sec), float(moment_end))
        if end - start >= 5.0:
            core_start, core_end = _clamp_core(start, end, duration_sec, min_sec=0.0)
            beat = validate_attention_beat(
                parsed, speech_segments, slice_start_sec, slice_end_sec
            )
            if beat is not None and core_start <= beat[0] < core_end:
                if beat[0] - core_start > ATTENTION_MAX_FLAT_LEAD_SEC:
                    # Flat opening: re-anchor at the beat with a
                    # minimal lead-in, keeping the payoff end. The
                    # complete-beat expansion below then grows a
                    # near payoff end forward instead of collapsing
                    # to the 15s floor (live defect mxj5f6s3).
                    anchored_start = max(
                        float(slice_start_sec), beat[0] - ATTENTION_LEAD_IN_SEC
                    )
                    anchored_end = max(core_end, end)  # original Qwen payoff end
                    core_start, core_end = _clamp_core(
                        anchored_start, anchored_end, duration_sec, min_sec=0.0
                    )
            if core_end - core_start > CORE_PREFERRED_MAX_SEC:
                skor = parsed.get("skor") or {}
                max_score = max(
                    (float(v) for v in skor.values() if _is_finite_number(v)),
                    default=0.0,
                )
                coverage, _words = _speech_coverage(
                    speech_segments, core_start, core_end
                )
                justified = (
                    max_score >= CORE_LONG_JUSTIFY_MIN_SCORE
                    and coverage >= CORE_LONG_JUSTIFY_MIN_SPEECH_COVERAGE
                )
                if not justified:
                    if beat is not None and core_start <= beat[0] < core_end:
                        # Anchor the shortened core on the beat so the
                        # strong line still opens the clip.
                        short_start = max(
                            core_start,
                            min(
                                beat[0] - ATTENTION_LEAD_IN_SEC,
                                core_end - CORE_PREFERRED_MAX_SEC,
                            ),
                        )
                    else:
                        short_start = _densest_window_start(
                            core_start, core_end, CORE_PREFERRED_MAX_SEC, speech_segments
                        )
                    core_start, core_end = _clamp_core(
                        short_start,
                        short_start + CORE_PREFERRED_MAX_SEC,
                        duration_sec,
                    )
                    return core_start, core_end, "qwen_moment_shortened"
            # Complete-beat floor: a short Qwen moment (the prompt's
            # old "shortest complete moment" wording) or a re-anchor
            # with a near payoff end must not collapse to the 15s
            # gate floor. Expand to segment boundaries first.
            core_start, core_end = _expand_core_to_complete_beat(
                core_start,
                core_end,
                slice_start_sec,
                slice_end_sec,
                speech_segments,
                duration_sec,
                beat_start_sec=(
                    beat[0]
                    if beat is not None and core_start <= beat[0] < core_end
                    else None
                ),
            )
            # Heat override: if the slice contains a clearly hotter
            # window than the Qwen moment (heated dialogue the model
            # missed), surface that window instead of one mediocre
            # moment per slice. Conservative threshold so ordinary
            # profanity in passing never hijacks selection.
            hottest = _hottest_window(
                speech_segments, float(slice_start_sec), float(slice_end_sec)
            )
            if hottest is not None:
                hot_start, hot_end, hot_signals = hottest
                core_heat = _heat_signals(speech_segments, core_start, core_end)
                overlap = max(
                    0.0,
                    min(core_end, hot_end) - max(core_start, hot_start),
                )
                if (
                    hot_signals["heat_score"] >= HEAT_OVERRIDE_MIN_SCORE
                    and core_heat["heat_score"] < hot_signals["heat_score"] * 0.5
                    and overlap < 0.5 * min(core_end - core_start, hot_end - hot_start)
                ):
                    hot_core_start, hot_core_end = _expand_core_to_complete_beat(
                        hot_start,
                        hot_end,
                        slice_start_sec,
                        slice_end_sec,
                        speech_segments,
                        duration_sec,
                    )
                    return hot_core_start, hot_core_end, "heat_signal_override"
            return core_start, core_end, "qwen_moment"
    slice_len = max(0.0, float(slice_end_sec) - float(slice_start_sec))
    window_len = min(FALLBACK_CORE_SEC, max(CANDIDATE_MIN_SEC, slice_len))
    window_len = min(window_len, float(duration_sec))
    in_slice = segments_in_range(speech_segments, slice_start_sec, slice_end_sec)
    if not in_slice:
        no_speech_len = min(NO_SPEECH_CORE_SEC, window_len)
        center = (float(slice_start_sec) + float(slice_end_sec)) / 2.0
        core_start, core_end = _clamp_core(
            center - no_speech_len / 2.0, center + no_speech_len / 2.0, duration_sec
        )
        return core_start, core_end, "slice_center_no_speech"
    beat = validate_attention_beat(
        parsed, speech_segments, slice_start_sec, slice_end_sec
    )
    if beat is not None:
        # No usable Qwen moment, but a validated strong line exists:
        # open on it instead of the merely densest speech window.
        anchored_start = max(
            float(slice_start_sec),
            min(beat[0] - ATTENTION_LEAD_IN_SEC, float(slice_end_sec) - window_len),
        )
        core_start, core_end = _clamp_core(
            anchored_start, anchored_start + window_len, duration_sec
        )
        return core_start, core_end, "attention_beat"
    best_start = _densest_window_start(
        float(slice_start_sec), float(slice_end_sec), window_len, speech_segments
    )
    core_start, core_end = _clamp_core(best_start, best_start + window_len, duration_sec)
    return core_start, core_end, "speech_density"


def _speech_coverage(segments: list[dict], start_sec: float, end_sec: float) -> tuple[float, int]:
    """Measured speech coverage fraction and word count inside a window."""
    intervals = []
    words = 0
    for seg in segments_in_range(segments, start_sec, end_sec):
        intervals.append(
            (max(float(seg["start_sec"]), start_sec), min(float(seg["end_sec"]), end_sec))
        )
        for word in seg.get("words") or []:
            if _is_finite_number(word.get("start_sec")) and start_sec <= float(word["start_sec"]) < end_sec:
                words += 1
    covered = 0.0
    cursor = None
    for start, end in sorted(intervals):
        if cursor is None or start > cursor:
            covered += max(0.0, end - start)
            cursor = end
        elif end > cursor:
            covered += end - cursor
            cursor = end
    span = max(0.001, end_sec - start_sec)
    return round(min(1.0, covered / span), 3), words


def _ranking_score_with_honesty_penalties(
    max_score_10: float,
    core_len_sec: float,
    speech_coverage: float,
    words_per_minute: float,
    has_attention_beat: bool,
    has_speech: bool,
) -> tuple[float, list[dict]]:
    """Qwen label discounted by measured quality signals.

    Live defect mxj5f6s3: raw Qwen scores of 8-9/10 rode straight into
    ranking_score for 15s candidates the editor called bad, so the UI
    presented them as top moments. The raw label stays in
    score_breakdown.qwen_max_score_10; ranking_score (what the UI
    shows as Skor and what dedupe sorts by) is discounted by signals
    the pipeline actually measures: a core below the complete-beat
    target, thin speech coverage, sparse words (dead air or
    unintelligible dialogue), and no transcript-validated attention
    beat. Each penalty is recorded with its factor so the discount is
    auditable, never a hidden rescale.
    """
    factor = 1.0
    penalties: list[dict] = []

    def apply(name: str, penalty_factor: float, detail: str) -> None:
        nonlocal factor
        factor *= penalty_factor
        penalties.append(
            {"signal": name, "factor": penalty_factor, "detail": detail}
        )

    if core_len_sec < CORE_TARGET_MIN_SEC:
        # Linear from 0.70 at the 15s gate floor to 1.0 at target.
        span = max(0.001, CORE_TARGET_MIN_SEC - CANDIDATE_MIN_SEC)
        ratio = max(0.0, min(1.0, (core_len_sec - CANDIDATE_MIN_SEC) / span))
        apply(
            "core_below_target_min",
            round(0.70 + 0.30 * ratio, 4),
            f"core {core_len_sec:.1f}s di bawah target beat utuh "
            f"{CORE_TARGET_MIN_SEC:.0f}s",
        )
    if speech_coverage < 0.15:
        apply(
            "speech_coverage_very_low",
            0.80,
            f"speech coverage {speech_coverage:.2f} di bawah 0.15",
        )
    elif speech_coverage < CORE_LONG_JUSTIFY_MIN_SPEECH_COVERAGE:
        apply(
            "speech_coverage_low",
            0.92,
            f"speech coverage {speech_coverage:.2f} di bawah "
            f"{CORE_LONG_JUSTIFY_MIN_SPEECH_COVERAGE}",
        )
    if has_speech and words_per_minute < 40.0:
        apply(
            "words_per_minute_low",
            0.90,
            f"{words_per_minute:.0f} kata/menit, dialog jarang atau "
            "tidak jelas",
        )
    if has_speech and not has_attention_beat:
        apply(
            "no_validated_attention_beat",
            0.92,
            "tidak ada attention line yang terverifikasi di transkrip core",
        )
    ranking = round(max(0.0, min(1.0, (max_score_10 / 10.0) * factor)), 4)
    return ranking, penalties


CONTEXT_MIN_SEC = 5.0
CONTEXT_MAX_SEC = 15.0
HOOK_RESERVE_SEC = 1.5
_LAUGHTER_RE = re.compile(
    r"\b(?:haha+|wkwk+|hehe+|hihi+|ngakak|ketawa|tertawa)\b",
    re.IGNORECASE,
)


def select_context_lead_in(
    speech_segments: list[dict],
    core_start: float,
    core_end: float,
    slice_start: float,
    *,
    min_sec: float = CONTEXT_MIN_SEC,
    target_max_sec: float = CONTEXT_MAX_SEC,
    max_total_sec: float = CANDIDATE_MAX_SEC - HOOK_RESERVE_SEC,
) -> dict:
    """Pick a 5-15s natural dialogue lead-in before core_start, never mid-sentence."""
    core_len = max(0.0, float(core_end) - float(core_start))
    budget = max(0.0, min(float(target_max_sec), float(max_total_sec) - core_len))
    earliest = max(0.0, float(core_start) - budget)
    if budget < 1.5 or float(core_start) <= 0.5:
        return {
            "context_start_sec": round(float(core_start), 3),
            "context_end_sec": round(float(core_start), 3),
            "context_missing": True,
            "context_reason": "context_missing",
        }

    pre_segs = [
        s
        for s in speech_segments
        if float(s.get("end_sec", 0.0)) > earliest
        and float(s.get("start_sec", 0.0)) < float(core_start) - 0.25
    ]
    if not pre_segs:
        return {
            "context_start_sec": round(float(core_start), 3),
            "context_end_sec": round(float(core_start), 3),
            "context_missing": True,
            "context_reason": "context_missing",
        }

    # Walk backwards over segment boundaries (and word pauses >= 0.4s inside long segments)
    chosen_start = None
    for seg in reversed(pre_segs):
        seg_start = max(earliest, float(seg["start_sec"]))
        if seg_start >= earliest and (float(core_start) - seg_start) >= min_sec:
            chosen_start = seg_start
            break
        words = seg.get("words") or []
        for idx in range(len(words) - 1, 0, -1):
            gap = float(words[idx]["start_sec"]) - float(words[idx - 1]["end_sec"])
            w_start = float(words[idx]["start_sec"])
            if gap >= 0.4 and w_start >= earliest and (float(core_start) - w_start) >= min_sec:
                chosen_start = w_start
                break
        if chosen_start is not None:
            break

    if chosen_start is None:
        chosen_start = max(earliest, float(pre_segs[0]["start_sec"]))

    lead_len = float(core_start) - chosen_start
    if lead_len < 1.5:
        return {
            "context_start_sec": round(float(core_start), 3),
            "context_end_sec": round(float(core_start), 3),
            "context_missing": True,
            "context_reason": "context_missing",
        }

    reason = (
        "dialogue_boundary_pre_core"
        if lead_len >= min_sec
        else "short_dialogue_pre_core"
    )
    return {
        "context_start_sec": round(chosen_start, 3),
        "context_end_sec": round(float(core_start), 3),
        "context_missing": False,
        "context_reason": reason,
    }


def build_context_summary(
    context_segments: list[dict],
    core_segments: list[dict],
    *,
    context_missing: bool = False,
    max_words: int = 24,
) -> tuple[str, str]:
    """Build a grounded one-line Indonesian context summary strictly from transcript text."""
    if context_missing or not context_segments:
        return (
            "Konteks awal tidak tersedia sebelum momen inti.",
            "missing_context_fallback",
        )
    ctx_text = " ".join(
        apply_proper_nouns(str(s.get("text") or "").strip())
        for s in context_segments
        if str(s.get("text") or "").strip()
    ).strip()
    core_text = " ".join(
        apply_proper_nouns(str(s.get("text") or "").strip())
        for s in core_segments
        if str(s.get("text") or "").strip()
    ).strip()
    ctx_words = ctx_text.split()[: max(6, max_words // 2)]
    core_words = core_text.split()[: max(6, max_words // 2)]
    if not ctx_words:
        return (
            "Konteks awal tidak tersedia sebelum momen inti.",
            "missing_context_fallback",
        )
    ctx_snip = " ".join(ctx_words)
    if core_words:
        return (
            f'Konteks: "{ctx_snip}" -> Inti: "{" ".join(core_words)}"',
            "transcript_grounded",
        )
    return (f'Konteks: "{ctx_snip}"', "transcript_grounded")


def detect_core_secondary_signals(
    core_segments: list[dict], kategori_utama: str
) -> list[str]:
    """Detect audible/lexical secondary signals (e.g., laughter during confrontation)."""
    core_text = " ".join(str(s.get("text") or "") for s in core_segments)
    signals: list[str] = []
    if _LAUGHTER_RE.search(core_text):
        signals.append("tawa terdeteksi")
    return signals


def build_candidates_from_slices(
    slice_results: list[dict],
    speech_segments: list[dict],
    duration_sec: float,
    job_id: str,
    provenance_base: dict,
) -> list[dict]:
    """Build bounded, deduplicated candidates from per-slice Qwen results.

    One candidate per slice before dedupe. Overlapping cores (overlap at
    least half the shorter core, the overlap-slice duplicate case) keep
    the higher ranking score. Fields the pipeline does not measure
    (crop offset, acoustic events, calibrated confidence, motion,
    clipping) are absent, never placeholder numbers; downstream
    defaults (importer, candidate synthesizer) already tolerate absence.
    """
    duration = float(duration_sec)
    built: list[dict] = []
    for result in sorted(slice_results, key=lambda r: r["slice_index"]):
        parsed = normalize_qwen_parsed(result["parsed"])
        slice_start = float(result["slice_start_sec"])
        slice_end = float(result["slice_end_sec"])
        core_start, core_end, core_source = refine_core_bounds(
            slice_start, slice_end, parsed, speech_segments, duration
        )
        ctx_info = select_context_lead_in(
            speech_segments, core_start, core_end, slice_start
        )
        core_len = core_end - core_start
        context_start = ctx_info["context_start_sec"]
        context_end = ctx_info["context_end_sec"]
        context_missing = bool(ctx_info["context_missing"])
        if not context_missing:
            pre = round(core_start - context_start, 3)
            max_post = max(
                0.0, min(2.0, (CANDIDATE_MAX_SEC - HOOK_RESERVE_SEC) - (core_end - context_start), duration - core_end)
            )
            post = round(max_post, 3)
            window_start = context_start
            window_end = round(core_end + post, 3)
        else:
            extra = max(0.0, min(5.0, (CANDIDATE_MAX_SEC - HOOK_RESERVE_SEC) - core_len))
            pre = min(3.0, extra, core_start)
            post = min(2.0, extra - pre, duration - core_end)
            leftover = extra - pre - post
            add_pre = min(leftover, core_start - pre)
            pre += add_pre
            post += min(leftover - add_pre, duration - core_end - post)
            window_start = round(core_start - pre, 3)
            window_end = round(core_end + post, 3)
        if window_end - window_start < min(CANDIDATE_MIN_SEC, duration):
            need = min(CANDIDATE_MIN_SEC, duration) - (window_end - window_start)
            grow_pre = min(need / 2.0, window_start)
            window_start = round(window_start - grow_pre, 3)
            window_end = round(min(duration, window_end + (need - grow_pre)), 3)
            window_start = round(max(0.0, window_end - min(CANDIDATE_MIN_SEC, duration)), 3)
        pre = round(core_start - window_start, 3)
        post = round(window_end - core_end, 3)
        context_segments = (
            []
            if context_missing
            else segments_in_range(speech_segments, context_start, context_end)
        )
        core_segments = segments_in_range(speech_segments, core_start, core_end)
        context_summary, context_summary_source = build_context_summary(
            context_segments,
            core_segments,
            context_missing=context_missing,
        )
        secondary_signals = detect_core_secondary_signals(
            core_segments, parsed["kategori_utama"]
        )

        window_segments = []
        for seg in segments_in_range(speech_segments, window_start, window_end):
            clean = {**seg, "text_clean": apply_proper_nouns(seg["text"])}
            if isinstance(seg.get("words"), list):
                clean["words"] = [
                    {**w, "word": apply_proper_nouns(w["word"])} for w in seg["words"]
                ]
            window_segments.append(clean)
        speech_coverage, word_count = _speech_coverage(
            speech_segments, window_start, window_end
        )
        hud_real = [t for t in parsed["hud_verbatim"] if t.strip().lower() != "tidak terbaca"]
        if hud_real and window_segments:
            concordance = "CONCORDANT"
        elif hud_real:
            concordance = "VISUAL_ONLY"
        elif window_segments:
            concordance = "AUDIO_ONLY"
        else:
            concordance = "DISCORDANT"
        max_score = max(parsed["skor"].values())
        # Validated attention beat (transcript-matched, never the raw
        # Qwen timestamp); absent entirely when it does not validate.
        beat = validate_attention_beat(parsed, speech_segments, slice_start, slice_end)
        attention_fields = (
            {
                "attention_line": beat[1],
                "attention_start_sec": beat[0],
                "attention_offset_sec": round(beat[0] - core_start, 3),
            }
            if beat is not None and core_start <= beat[0] < core_end
            else {}
        )
        words_per_minute = round(
            word_count / max((window_end - window_start) / 60.0, 0.001), 1
        )
        ranking_score, ranking_penalties = _ranking_score_with_honesty_penalties(
            max_score,
            core_len,
            speech_coverage,
            words_per_minute,
            has_attention_beat=bool(attention_fields),
            has_speech=bool(window_segments),
        )
        # Cross-slice heat blend: ranking must compare slices against
        # each other, not trust per-slice Qwen labels alone. Heat is
        # measured from the transcript window; a heated core outranks
        # an ordinary core with the same Qwen label.
        heat = _heat_signals(speech_segments, window_start, window_end)
        heat_norm = min(1.0, heat["heat_score"] / 12.0)
        ranking_score = round(
            max(0.0, min(1.0, ranking_score * 0.75 + heat_norm * 0.25)), 4
        )
        category_score = parsed["skor"].get(parsed["kategori_utama"])
        hook_text = result.get("hook_text") or ""
        limitations = list(parsed.get("limitations") or []) + [
            f"Kandidat dari slice {result['slice_index']} "
            f"({slice_start:.1f}-{slice_end:.1f}s), core dari {core_source}.",
            "Skor Qwen adalah label model, bukan skor deterministik candidate_scorer.py. "
            "Wajib review manusia sebelum render.",
            "HUD dari VLM bersifat advisory; WinRT OCR lokal tetap jadi bukti pendukung jika tersedia.",
            "Crop offset, acoustic events, motion dan clipping tidak diukur pipeline ini; "
            "field-nya sengaja tidak ada, bukan nol.",
        ]
        if not parsed["layak_render"] and not hook_text:
            limitations.append("Hook tidak dibuat karena kandidat tidak layak_render.")
        if core_len < CORE_TARGET_MIN_SEC:
            limitations.append(
                f"Core {core_len:.1f}s di bawah target beat utuh "
                f"{CORE_TARGET_MIN_SEC:.0f}s; ekspansi ke batas segmen tidak "
                "mencapai target, arc mungkin terpotong."
            )
        if ranking_penalties:
            limitations.append(
                "Skor ranking didiskon dari label Qwen oleh sinyal terukur: "
                + "; ".join(p["detail"] for p in ranking_penalties)
                + "."
            )
        if parsed.get("attention_line") and not attention_fields:
            limitations.append(
                "attention_line Qwen tidak terverifikasi di transkrip core, "
                "tidak dipakai untuk batas window/hook."
            )
        if secondary_signals and parsed["kategori_utama"] == "konfrontasi":
            limitations.append(
                f"Sinyal sekunder di core: {', '.join(secondary_signals)} "
                "(label slice Qwen='konfrontasi' mungkin bercampur candaan)."
            )
        built.append(
            {
                "candidate_id": "",  # assigned after dedupe, in time order
                "hook_text": hook_text,
                "context_start_sec": context_start,
                "context_end_sec": context_end,
                "context_missing": context_missing,
                "context_summary": context_summary,
                "secondary_signals": secondary_signals,
                **attention_fields,
                "scenario": scenario_for_qwen(parsed),
                "layak_render": bool(parsed["layak_render"]),
                "ranking_score": ranking_score,
                # No calibrated confidence exists; the Qwen score already
                # rides in ranking_score. Null renders as unavailable in
                # the review UI instead of a relabeled duplicate.
                "confidence": None,
                "concordance": concordance,
                "core_start_sec": core_start,
                "core_end_sec": core_end,
                "pre_context_sec": pre,
                "post_context_sec": post,
                "actual_pre_margin_sec": pre,
                "actual_post_margin_sec": post,
                "window_start_sec": window_start,
                "window_end_sec": window_end,
                "window_duration_sec": round(window_end - window_start, 3),
                "suggested_trim_in_sec": window_start,
                "suggested_trim_out_sec": core_end if (core_end - window_start) >= min(CANDIDATE_MIN_SEC, duration) else window_end,
                "trigger_reason": (
                    f"Qwen kategori={parsed['kategori_utama']} skor_tertinggi={max_score:.1f}/10; "
                    f"HUD={parsed['hud_events'] or 'tidak ada bukti HUD'}"
                ),
                "reasoning_tags": [
                    f"qwen:{parsed['kategori_utama']}",
                    f"hud:{','.join(parsed['hud_events']) or 'none'}",
                    f"core:{core_source}",
                    *(["signal:tawa_terdeteksi"] if secondary_signals else []),
                ],
                "limitations": limitations,
                "speech_summary": parsed["ringkasan_visual"],
                "speech_segments": window_segments,
                "visual_cues": [parsed["ringkasan_visual"]]
                + [f"HUD: {t}" for t in parsed["hud_verbatim"][:5]],
                "score_breakdown": {
                    "basis": "qwen_label_and_measured_speech_only",
                    "qwen_max_score_10": max_score,
                    **(
                        {"qwen_category_score_10": category_score}
                        if category_score is not None
                        else {}
                    ),
                    "speech_coverage_pct": speech_coverage,
                    "speech_words_per_minute": words_per_minute,
                    "core_duration_sec": round(core_len, 3),
                    "ranking_penalties": ranking_penalties,
                    "heat_signals": heat,
                    "hud_event_count": len(parsed["hud_events"]),
                    "final_score": ranking_score,
                    "heat_score": heat["heat_score"],
                },
                "evidence_quality": {
                    "speech_coverage_pct": speech_coverage,
                    "speech_segment_count": len(window_segments),
                    "speech_word_count": word_count,
                    "visual_frames_sampled": (
                        (result.get("visual_config") or {}).get("frame_count")
                        or len(result.get("frame_times_sec") or [])
                    ),
                    "hud_lines_observed": len(hud_real),
                    "concordance_level": concordance,
                    "missing_modalities": [
                        "acoustic_yamnet",
                        "motion_scenedetect",
                        "crop_detection",
                    ],
                },
                "status": "PENDING",
                "notes": "",
                "provenance": {
                    **provenance_base,
                    "job_id": job_id,
                    "slice_index": result["slice_index"],
                    "slice_start_sec": slice_start,
                    "slice_end_sec": slice_end,
                    "core_source": core_source,
                    "context_bounds": {"start_sec": context_start, "end_sec": context_end},
                    "context_reason": ctx_info["context_reason"],
                    "context_missing": context_missing,
                    "context_summary_source": context_summary_source,
                    "frame_times_sec": result.get("frame_times_sec") or [],
                    **(
                        {"visual_config": result["visual_config"]}
                        if result.get("visual_config")
                        else {}
                    ),
                    "qwen_kategori": parsed["kategori_utama"],
                    "qwen_skor": parsed["skor"],
                    "qwen_layak_render": bool(parsed["layak_render"]),
                    "hud_verbatim": parsed["hud_verbatim"],
                    "hud_events": parsed["hud_events"],
                    **(
                        {"slice_timings_sec": result["timings_sec"]}
                        if result.get("timings_sec")
                        else {}
                    ),
                },
                "_merged_slice_indices": [result["slice_index"]],
            }
        )

    kept: list[dict] = []
    for cand in sorted(
        built, key=lambda c: (-c["ranking_score"], c["core_start_sec"], c["provenance"]["slice_index"])
    ):
        duplicate_of = None
        for other in kept:
            overlap = min(cand["core_end_sec"], other["core_end_sec"]) - max(
                cand["core_start_sec"], other["core_start_sec"]
            )
            shorter = min(
                cand["core_end_sec"] - cand["core_start_sec"],
                other["core_end_sec"] - other["core_start_sec"],
            )
            if shorter > 0 and overlap / shorter >= 0.5:
                duplicate_of = other
                break
        if duplicate_of is None:
            kept.append(cand)
        else:
            duplicate_of["_merged_slice_indices"].extend(cand["_merged_slice_indices"])
    kept.sort(key=lambda c: (c["core_start_sec"], c["core_end_sec"]))
    for index, cand in enumerate(kept, start=1):
        cand["candidate_id"] = f"colab-{job_id}-{index:03d}"
        merged = sorted(set(cand.pop("_merged_slice_indices")))
        cand["provenance"]["merged_slice_indices"] = merged
        if len(merged) > 1:
            cand["limitations"].append(
                f"Kandidat slice overlap {merged} digabung, yang dipertahankan skor tertinggi."
            )
    return kept


def validate_outputs(output_dir: Path, untimed_word_count: int) -> None:
    """Fail-closed self-check over every candidate in candidates.json."""
    p = output_dir / "candidates.json"
    assert p.exists(), "candidates.json tidak ditemukan."
    data = json.loads(p.read_text(encoding="utf-8"))
    candidates = data.get("candidates") or []
    total_duration = float(data.get("total_duration_sec") or 0.0)
    checks = [
        ("minimal satu kandidat", len(candidates) >= 1),
        (
            "candidate_id unik",
            len({c.get("candidate_id") for c in candidates}) == len(candidates)
            and all(c.get("candidate_id") for c in candidates),
        ),
        ("qwen_raw tersimpan", (output_dir / "qwen_raw.json").exists()),
        ("whisper tersimpan", (output_dir / "whisper.json").exists()),
    ]
    for c in candidates:
        label = c.get("candidate_id") or "?"
        window_len = float(c["window_end_sec"]) - float(c["window_start_sec"])
        checks.extend(
            [
                (f"{label} scenario valid", c["scenario"] in SUPPORTED_SCENARIOS),
                (f"{label} ranking_score 0-1", 0.0 <= c["ranking_score"] <= 1.0),
                (
                    f"{label} confidence null atau 0-1",
                    c.get("confidence") is None or 0.0 <= c["confidence"] <= 1.0,
                ),
                (
                    f"{label} window/core/trim bounded",
                    0.0 <= c["window_start_sec"] <= c["core_start_sec"] < c["core_end_sec"]
                    <= c["window_end_sec"] <= total_duration + 0.001
                    and c["window_start_sec"] <= c["suggested_trim_in_sec"]
                    < c["suggested_trim_out_sec"] <= c["window_end_sec"],
                ),
                (
                    f"{label} window 15-88.5 detik (Gate 7)",
                    window_len <= CANDIDATE_MAX_SEC + 0.001
                    and window_len >= min(CANDIDATE_MIN_SEC, total_duration) - 0.001,
                ),
                (
                    f"{label} timestamp monoton",
                    all(
                        c["speech_segments"][i]["start_sec"]
                        < c["speech_segments"][i + 1]["start_sec"]
                        for i in range(len(c["speech_segments"]) - 1)
                    ),
                ),
            ]
        )
        word_checks_ok = True
        for s in c["speech_segments"]:
            seg_words = s.get("words") or []
            for i, w in enumerate(seg_words):
                ok = (
                    isinstance(w.get("word"), str)
                    and w["word"].strip() != ""
                    and _is_finite_number(w.get("start_sec"))
                    and _is_finite_number(w.get("end_sec"))
                    # Sanitized contract: positive duration, monotonic,
                    # non-overlapping (start >= previous end).
                    and w["end_sec"] - w["start_sec"]
                    >= MIN_WORD_DURATION_SEC - WORD_TIME_EPSILON_SEC
                    and s["start_sec"] - 0.001 <= w["start_sec"]
                    and w["end_sec"] <= s["end_sec"] + 0.001
                    and (i == 0 or w["start_sec"] >= seg_words[i - 1]["end_sec"] - 0.001)
                    and (
                        w.get("confidence") is None
                        or (
                            _is_finite_number(w.get("confidence"))
                            and 0.0 <= w["confidence"] <= 1.0
                        )
                    )
                )
                if not ok:
                    word_checks_ok = False
        checks.append((f"{label} kata punya timestamp valid di dalam segmen", word_checks_ok))
    failed = [name for name, ok in checks if not ok]
    if failed:
        raise AssertionError(f"Self-check gagal: {failed} (untimed={untimed_word_count})")


def frame_outputs(
    img: Image.Image, visual_config: dict | None = None
) -> tuple[Image.Image, Image.Image]:
    """Resize a frame to the profile sizes (full frame + top HUD crop).

    The HUD crop is the top 40% of the source, resized to the profile
    HUD size. Reduced profile still returns a crop image so callers
    keep one shape; message building omits it when hud_crops is off.
    """
    config = visual_config or resolve_visual_profile()
    full = img.resize((int(config["frame_width"]), int(config["frame_height"])))
    hud_w = int(config["hud_width"]) or int(config["frame_width"])
    hud_h = int(config["hud_height"]) or int(config["frame_height"] * 0.40)
    hud = img.crop((0, 0, img.width, int(img.height * 0.40))).resize((hud_w, hud_h))
    return full, hud


def extract_frame_ffmpeg(
    video_path: Path,
    t: float,
    timeout_sec: int = 20,
    visual_config: dict | None = None,
) -> Image.Image | None:
    """Extract one frame with the ffmpeg CLI, scaled to the Qwen input size.

    Fallback when OpenCV cannot decode the video (e.g. AV1 VODs: the native
    av1 decoder bundled with opencv-python-headless fails on seek with
    "Missing Sequence Header"). The system ffmpeg decodes AV1 via dav1d.
    The scale filter runs before PNG encode so a native-res (for example
    1440p) frame is never written and re-read just for frame_outputs to
    resize it to the profile frame size anyway. Returns None on failure;
    the caller keeps the fail-closed assert.
    """
    from PIL import Image

    with tempfile.TemporaryDirectory(prefix="side-frame-") as tmp:
        out = Path(tmp) / "frame.png"
        config = visual_config or resolve_visual_profile()
        cmd = [
            "ffmpeg",
            "-y",
            "-ss",
            f"{t:.3f}",
            "-i",
            str(video_path),
            "-vf",
            f"scale={int(config['frame_width'])}:{int(config['frame_height'])}",
            "-frames:v",
            "1",
            str(out),
        ]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=timeout_sec,
                encoding="utf-8",
                errors="replace",
            )
        except subprocess.TimeoutExpired:
            print(f"[frames] ffmpeg timeout {timeout_sec}s pada t={t:.2f}s")
            return None
        if proc.returncode != 0 or not out.exists():
            err = (proc.stderr or "")[-500:]
            print(f"[frames] ffmpeg gagal pada t={t:.2f}s (exit {proc.returncode}): {err}")
            return None
        try:
            return Image.open(out).convert("RGB")
        except (OSError, ValueError) as exc:
            print(f"[frames] PNG hasil ffmpeg tidak bisa dibaca pada t={t:.2f}s: {exc}")
            return None


def fill_missing_frames(
    video_path: Path,
    frames: list[Image.Image],
    hud_crops: list[Image.Image],
    frame_times: list[float],
    target_times: list[float],
    visual_config: dict | None = None,
) -> tuple[list[Image.Image], list[Image.Image], list[float]]:
    """Fill timestamps OpenCV missed with ffmpeg-CLI frames, sorted by time."""
    have = {round(float(t), 2) for t in frame_times}
    missing = [t for t in target_times if round(float(t), 2) not in have]
    if not missing:
        return frames, hud_crops, frame_times
    print(
        f"[frames] cv2 hanya dapat {len(frames)}/{len(target_times)} frame,"
        f" fallback ke ffmpeg untuk {len(missing)} frame..."
    )
    for t in missing:
        img = extract_frame_ffmpeg(video_path, t, visual_config=visual_config)
        if img is None:
            continue
        full, hud = frame_outputs(img, visual_config)
        frames.append(full)
        hud_crops.append(hud)
        frame_times.append(round(float(t), 2))
    order = sorted(range(len(frame_times)), key=lambda k: frame_times[k])
    return (
        [frames[k] for k in order],
        [hud_crops[k] for k in order],
        [frame_times[k] for k in order],
    )


def _is_finite_number(value) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def validate_restored_whisper(data) -> bool:
    """Check a restored whisper.json: parse shape, required keys, and at
    least one timed segment. No job_id check: whisper.json carries no
    job_id, so identity binding is the runner manifest, not this file."""
    if not isinstance(data, dict):
        return False
    if not isinstance(data.get("model"), str) or not data["model"]:
        return False
    if not isinstance(data.get("language"), str) or not data["language"]:
        return False
    if not isinstance(data.get("text"), str) or not data["text"].strip():
        return False
    segments = data.get("segments")
    if not isinstance(segments, list) or not segments:
        return False
    for seg in segments:
        if not isinstance(seg, dict):
            return False
        if not _is_finite_number(seg.get("start_sec")) or not _is_finite_number(
            seg.get("end_sec")
        ):
            return False
        if not isinstance(seg.get("text"), str):
            return False
    return any(
        isinstance(seg, dict) and _is_finite_number(seg.get("start_sec"))
        for seg in segments
    )


def load_restored_whisper(output_dir: Path) -> dict | None:
    """Load and validate output_dir/whisper.json, or None (with a log
    line) when it is missing, unparseable, or fails validation. The
    caller falls back to the transcribe stage on None."""
    target = output_dir / "whisper.json"
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"[resume] whisper.json tidak bisa dibaca ({exc}), kembali ke transcribe.")
        return None
    if not validate_restored_whisper(data):
        print("[resume] whisper.json tidak valid (key/segmen tidak sesuai), kembali ke transcribe.")
        return None
    return data


def _validate_qwen_parsed_shape(parsed) -> bool:
    if not isinstance(parsed, dict):
        return False
    if not QWEN_PARSED_KEYS.issubset(parsed.keys()):
        return False
    if not set(parsed.keys()).issubset(QWEN_PARSED_KEYS | QWEN_OPTIONAL_KEYS):
        return False
    # Restored checkpoints are strict: fresh Qwen output may carry
    # string scores/booleans that normalize_qwen_parsed coerces, but a
    # checkpoint written by the pipeline always has real types, so a
    # string here means the file was not written by a finished stage.
    if not isinstance(parsed["layak_render"], bool):
        return False
    if not isinstance(parsed["skor"], dict) or not all(
        _is_finite_number(value) for value in parsed["skor"].values()
    ):
        return False
    try:
        normalize_qwen_parsed(parsed)
    except (ValueError, TypeError):
        return False
    return True


def validate_restored_qwen(data) -> bool:
    """Check a restored qwen_raw.json shape (complete or partial).

    Top-level raw/parsed mirror the first slice so older checkpoint
    verifiers keep working; schema v2 adds slices[] plus a complete
    flag. A partial file (complete=false, written after each slice) is
    shape-valid here but must not be treated as finished analysis:
    qwen_raw_is_complete separates the two. Legacy files without
    slices/complete are complete single-slice results. No job_id check:
    qwen_raw.json carries no job_id.
    """
    if not isinstance(data, dict):
        return False
    if not isinstance(data.get("model"), str) or not data["model"]:
        return False
    if not isinstance(data.get("quantization"), str) or not data["quantization"]:
        return False
    if not isinstance(data.get("raw"), str) or not data["raw"].strip():
        return False
    if not _validate_qwen_parsed_shape(data.get("parsed")):
        return False
    slices = data.get("slices")
    if slices is not None:
        if not isinstance(slices, list) or not slices:
            return False
        seen = set()
        for entry in slices:
            if not isinstance(entry, dict):
                return False
            index = entry.get("slice_index")
            if not isinstance(index, int) or isinstance(index, bool) or index < 0 or index in seen:
                return False
            seen.add(index)
            if not _is_finite_number(entry.get("slice_start_sec")) or not _is_finite_number(
                entry.get("slice_end_sec")
            ):
                return False
            if float(entry["slice_end_sec"]) <= float(entry["slice_start_sec"]):
                return False
            if not isinstance(entry.get("raw"), str) or not entry["raw"].strip():
                return False
            if not _validate_qwen_parsed_shape(entry.get("parsed")):
                return False
            if not isinstance(entry.get("hook_text"), str):
                return False
            frame_times = entry.get("frame_times_sec")
            if not isinstance(frame_times, list) or not all(
                _is_finite_number(t) for t in frame_times
            ):
                return False
    if "complete" in data and not isinstance(data["complete"], bool):
        return False
    return True


def qwen_raw_is_complete(data) -> bool:
    """True when qwen_raw.json holds finished analysis for every slice."""
    if not validate_restored_qwen(data):
        return False
    if data.get("complete") is False:
        return False
    slices = data.get("slices")
    if isinstance(slices, list) and slices:
        duration = data.get("duration_sec")
        if not _is_finite_number(duration) or float(duration) <= 0:
            return False
        ordered = sorted(slices, key=lambda e: e["slice_index"])
        if [e["slice_index"] for e in ordered] != list(range(len(ordered))):
            return False
        if abs(float(ordered[0]["slice_start_sec"])) > 0.001:
            return False
        if abs(float(ordered[-1]["slice_end_sec"]) - float(duration)) > 0.01:
            return False
    return True


def slice_results_from_qwen_raw(data: dict, duration_override: float | None = None) -> list[dict]:
    """Per-slice results from a qwen_raw dict, legacy files included."""
    slices = data.get("slices")
    if isinstance(slices, list) and slices:
        return [
            {
                "slice_index": entry["slice_index"],
                "slice_start_sec": float(entry["slice_start_sec"]),
                "slice_end_sec": float(entry["slice_end_sec"]),
                "raw": entry["raw"],
                "parsed": entry["parsed"],
                "hook_text": entry.get("hook_text") or "",
                "frame_times_sec": entry.get("frame_times_sec") or [],
                "timings_sec": entry.get("timings_sec") or {},
                **(
                    {"visual_config": entry["visual_config"]}
                    if isinstance(entry.get("visual_config"), dict)
                    else {}
                ),
            }
            for entry in sorted(slices, key=lambda e: e["slice_index"])
        ]
    duration = float(data.get("duration_sec") or duration_override or 0.0)
    frame_times = data.get("frame_times_sec") or []
    if not frame_times and duration > 0:
        # Legacy checkpoint without stored frame metadata: reconstruct
        # the evenly spaced targets the original run sampled.
        frame_times = [round((i + 0.5) * duration / N_FRAMES, 2) for i in range(N_FRAMES)]
    return [
        {
            "slice_index": 0,
            "slice_start_sec": 0.0,
            "slice_end_sec": duration,
            "raw": data["raw"],
            "parsed": data["parsed"],
            "hook_text": data.get("hook_text") or "",
            "frame_times_sec": frame_times,
            "timings_sec": {},
        }
    ]


def load_restored_qwen(output_dir: Path) -> dict | None:
    """Load and validate output_dir/qwen_raw.json, or None (with a log
    line) when it is missing, unparseable, or fails validation."""
    target = output_dir / "qwen_raw.json"
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"[resume] qwen_raw.json tidak bisa dibaca ({exc}), kembali ke analyze.")
        return None
    if not validate_restored_qwen(data):
        print("[resume] qwen_raw.json tidak valid (key/skor tidak sesuai), kembali ke analyze.")
        return None
    return data


def validate_restored_candidates(data, job_id: str) -> bool:
    """Check a restored candidates.json: job_id must match this job
    (candidates.json carries job_id) and at least one candidate."""
    if not isinstance(data, dict):
        return False
    if data.get("job_id") != job_id:
        return False
    candidates = data.get("candidates")
    return isinstance(candidates, list) and len(candidates) > 0


def validate_restored_done(data, job_id: str) -> bool:
    """Check a restored .done marker: job_id must match this job and
    candidates must be a finite number >= 0. Existence alone is not
    enough."""
    if not isinstance(data, dict):
        return False
    if data.get("job_id") != job_id:
        return False
    return _is_finite_number(data.get("candidates")) and data["candidates"] >= 0


def peak_memory_fields() -> dict:
    """Peak host RSS plus GPU memory, for progress.json before a model
    load. Never raises and never crashes the pipeline on a missing
    value: fields that cannot be read are simply absent. ru_maxrss is
    KiB on Linux and bytes on macOS; the platform decides the unit."""
    fields: dict = {}
    with contextlib.suppress(Exception):
        import resource

        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        # ru_maxrss is bytes on macOS and KiB on Linux (and other Unix).
        # The unit must come from the platform: a magnitude heuristic
        # misreads a Linux RSS above ~9.5 GiB as bytes (the 2026-12-07
        # incident peaked 11.6 GiB, ~12,165,120 KiB, which a >10M
        # threshold would report as ~12 MB instead of ~11,880 MB).
        if sys.platform == "darwin":
            fields["peak_host_rss_mb"] = round(rss / 1_000_000.0, 1)
        else:
            fields["peak_host_rss_mb"] = round(rss / 1024.0, 1)
    with contextlib.suppress(Exception):
        import torch

        if torch.cuda.is_available():
            fields["peak_gpu_allocated_mb"] = round(
                torch.cuda.memory_allocated() / 1_000_000.0, 1
            )
            fields["peak_gpu_reserved_mb"] = round(
                torch.cuda.memory_reserved() / 1_000_000.0, 1
            )
    return fields


def record_peak_memory(
    progress_path: Path | None, stage: str, percent: int, message: str, **extra
) -> None:
    """Write a progress update carrying the current peak memory fields.
    Runs right before a model load, so the next failure can distinguish
    GPU OOM from host-RAM OOM.

    Timing fields must survive this write: a bare progress rewrite
    here used to wipe model_timings/timings_sec earned by earlier
    stages, so the runner polling during the load saw nulls and the
    final record could lose the Whisper download timing. Callers
    pass fresh timings via extra; anything not passed is merged
    from the existing progress.json when readable.
    """
    merged = dict(extra)
    if progress_path is not None:
        with contextlib.suppress(OSError, ValueError):
            existing = json.loads(progress_path.read_text(encoding="utf-8"))
            if isinstance(existing, dict):
                for key in ("timings_sec", "model_timings"):
                    if key not in merged and existing.get(key) is not None:
                        merged[key] = existing[key]
    write_progress(progress_path, stage, percent, message, **peak_memory_fields(), **merged)


def _derive_video_duration_sec(video_path: Path) -> float | None:
    """Video duration via cv2, or None when it cannot be read. Used on
    validate resume when qwen_raw.json has no stored duration_sec."""
    try:
        import cv2

        cap = cv2.VideoCapture(str(video_path))
        fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        cap.release()
        duration = total_frames / fps if fps else 0.0
        return duration if duration > 0 else None
    except Exception:
        return None


def build_qwen_user_prompt(
    slice_start_sec: float,
    slice_end_sec: float,
    duration_sec: float,
    frame_times: list[float],
    transcript_text: str,
    hud_crops: bool = True,
) -> str:
    """Per-slice Qwen prompt: observed category, separate layak rule."""
    frame_labels = ", ".join(f"t={t:.1f}s" for t in frame_times)
    visual_desc = (
        "masing-masing dikirim sebagai full frame + crop HUD atas"
        if hud_crops
        else "masing-masing dikirim sebagai full frame saja (tanpa crop HUD; "
        "teks HUD hanya dari full frame)"
    )
    return f"""Analisis slice {slice_start_sec:.1f} sampai {slice_end_sec:.1f} detik dari video {duration_sec:.1f} detik ini. Ada {len(frame_times)} frame pada {frame_labels} (detik absolut dari awal video), {visual_desc}.

Transkrip Whisper slice ini dengan timestamp absolut (sumber kebenaran, JANGAN diubah isinya):
{transcript_text}

Tugas:
1. Deskripsikan lokasi dan aksi karakter secara singkat (1-2 kalimat).
2. Ekstrak teks HUD/chat yang TERLIHAT JELAS saja, verbatim, ke dalam list hud_verbatim, MAKSIMAL 6 item (pilih yang paling jelas dan relevan). Jika tidak terbaca, tulis "tidak terbaca". Jangan menebak angka uang atau nama.
3. Petakan bukti HUD ke kategori berikut HANYA jika ada bukti visualnya: HUD_KILL_FEED, HUD_MONEY_TRANSFER, HUD_POLICE_DISPATCH, HUD_CHAT_LOG. Jika tidak ada, list kosong.
4. Usulkan koreksi proper noun HANYA dari allowlist ini: {PROPER_NOUNS}. Format: {{"asli": "bonar", "koreksi": "Bonar"}}. Jangan koreksi kata lain.
5. Beri skor 0.0 sampai 10.0 untuk tiap kategori: lucu (komedi), grup (interaksi 3+ karakter: nongkrong, bercanda bareng, rapat geng), romantis (bucin/pendekatan), konfrontasi (adu mulut, ancaman, ketegangan antar karakter), aksi (tembak-menembak/perkelahian), kejar_kejaran (pursuit kendaraan), polisi (encounter polisi: razia, tilang, penangkapan, negosiasi dengan polisi). Kalibrasi skor dengan jangkar ini, jangan memberi skor tinggi secara default: 0-2 unsur itu tidak ada atau sangat lemah; 3-4 unsur ada tapi datar, momen biasa yang lewat begitu saja; 5-6 cukup menarik tapi arc-nya biasa, tanpa payoff yang jelas; 7 kuat: ada setup, eskalasi, dan payoff/punchline yang utuh dalam satu momen; 8 sangat kuat: payoff-nya mengena dan dialognya jelas; 9-10 langka, hanya untuk momen luar biasa yang pasti berhenti di-scroll viewer. Kebanyakan slice yang wajar berada di 3-6. Penalti wajib: kurangi skor jika dialog tidak jelas/tidak bisa dipahami dari transkrip, jika tidak ada payoff, jika isinya ngobrol ke viewer/chat bukan roleplay antar karakter, atau jika banyak jeda kosong/dead air. Skor 8 ke atas untuk momen yang dialognya tidak jelas atau tanpa payoff adalah kesalahan kalibrasi.
6. Tentukan kategori_utama dari kategori yang PALING TERAMATI di slice ini, WALAUPUN skornya rendah. Gunakan "netral" HANYA jika tidak ada kategori di atas yang teramati sama sekali. Skor rendah bukan alasan mengganti kategori teramati menjadi netral.
7. layak_render true HANYA jika skor tertinggi minimal {LAYAK_MIN_SCORE} dan kategori_utama bukan netral. Ini keputusan terpisah dari kategori_utama.
8. Tentukan momen terbaik slice ini: momen_mulai_detik dan momen_selesai_detik dalam detik absolut dari awal video, di dalam rentang slice {slice_start_sec:.1f}-{slice_end_sec:.1f}, durasi 20 sampai 83.5 detik, target 25-45 detik. Momen harus utuh: ada setup, eskalasi, dan payoff/punchline/penyelesaian. Jangan memilih momen di bawah 20 detik kecuali beat-nya benar-benar selesai di situ; klip 15 detik yang terpotong di tengah arc tidak layak. Di atas 60 detik HANYA jika arc dialognya memang tidak bisa dipotong lebih pendek. Jangan memanjangkan momen sampai batas maksimum, tapi jangan juga memotong setup atau payoff demi pendek.
9. Dari TRANSKRIP dialog slice ini, pilih SATU baris dialog terkuat yang paling menarik perhatian viewer di detik-detik pertama (konflik, ancaman, punchline, pengungkapan, atau pertanyaan menggantung) — baris yang bisa membuka klip tanpa pemanasan datar. Salin baris itu VERBATIM dari transkrip ke attention_line dan tulis detik absolut mulai baris itu ke attention_start_detik. Jika baris itu mengandung tanda kutip ganda, escape tanda kutipnya di dalam JSON (tulis \\") agar JSON tetap valid. Jika tidak ada dialog, attention_line string kosong dan attention_start_detik 0.

Balas HANYA dalam JSON valid dengan persis key berikut, tanpa teks lain di luar JSON:
{{
  "kategori_utama": "<lucu | grup | romantis | konfrontasi | aksi | kejar_kejaran | polisi | netral>",
  "skor": {{"lucu": <float 0.0-10.0>, "grup": <float 0.0-10.0>, "romantis": <float 0.0-10.0>, "konfrontasi": <float 0.0-10.0>, "aksi": <float 0.0-10.0>, "kejar_kejaran": <float 0.0-10.0>, "polisi": <float 0.0-10.0>}},
  "layak_render": <true/false sesuai aturan skor di atas>,
  "momen_mulai_detik": <float detik absolut>,
  "momen_selesai_detik": <float detik absolut>,
  "attention_line": "<baris dialog terkuat, verbatim dari transkrip>",
  "attention_start_detik": <float detik absolut mulai baris itu>,
  "ringkasan_visual": "<1-2 kalimat: lokasi dan aksi karakter>",
  "hud_verbatim": ["<teks HUD/chat yang terlihat jelas>"],
  "hud_events": ["<HUD_KILL_FEED jika ada bukti>"],
  "proper_noun_corrections": [{{"asli": "<kata asli>", "koreksi": "<nama dari allowlist>"}}]
}}
Catatan: yang di dalam <...> di atas adalah placeholder, BUKAN nilai yang harus kamu salin. Isi skor dan boolean dari analisismu sendiri, jangan salin contoh.
"""


# Decoder memoization: video paths where OpenCV yielded zero frames
# for a whole slice and ffmpeg filled every target. Later slices of
# the same file skip OpenCV entirely instead of paying the same
# failed seeks per slice (the AV1 case). A partial OpenCV yield is
# never memoized: those misses can be transient seek failures, and
# OpenCV stays the first decoder there. Keyed by absolute path so a
# different file in the same process still gets its own OpenCV try.
_OPENCV_UNDECODABLE_VIDEO_PATHS: set[str] = set()
_OPENCV_UNDECODABLE_LOCK = threading.Lock()


def _video_path_key(video_path) -> str:
    return os.path.abspath(str(video_path))


def extract_slice_frames(
    video_path,
    slice_start_sec,
    slice_end_sec,
    n_frames,
    cv2_module,
    image_module,
    visual_config=None,
):
    """Extract n_frames evenly spaced inside one slice (absolute times).

    CPU work with its own VideoCapture, so it can run in a prefetch
    thread while the GPU is busy with Whisper or the previous slice's
    Qwen generate. Fail-closed: fewer than n_frames raises.
    """
    slice_len = float(slice_end_sec) - float(slice_start_sec)
    target_times = [
        float(slice_start_sec) + (i + 0.5) * slice_len / n_frames for i in range(n_frames)
    ]
    path_key = _video_path_key(video_path)
    with _OPENCV_UNDECODABLE_LOCK:
        skip_opencv = path_key in _OPENCV_UNDECODABLE_VIDEO_PATHS
    frames, hud_crops, frame_times = [], [], []
    if not skip_opencv:
        cap = cv2_module.VideoCapture(str(video_path))
        try:
            fps = cap.get(cv2_module.CAP_PROP_FPS) or 30.0
            for t in target_times:
                cap.set(cv2_module.CAP_PROP_POS_FRAMES, int(t * fps))
                ret, frame = cap.read()
                if not ret:
                    continue
                rgb = cv2_module.cvtColor(frame, cv2_module.COLOR_BGR2RGB)
                full, hud = frame_outputs(image_module.fromarray(rgb), visual_config)
                frames.append(full)
                hud_crops.append(hud)
                frame_times.append(round(float(t), 2))
        finally:
            cap.release()
    opencv_frame_count = len(frames)
    frames, hud_crops, frame_times = fill_missing_frames(
        Path(video_path),
        frames,
        hud_crops,
        frame_times,
        target_times,
        visual_config=visual_config,
    )
    if opencv_frame_count == 0 and len(frames) == n_frames and not skip_opencv:
        with _OPENCV_UNDECODABLE_LOCK:
            _OPENCV_UNDECODABLE_VIDEO_PATHS.add(path_key)
        print(
            "[frames] OpenCV dapat 0 frame dan ffmpeg mengisi semua; "
            "slice berikutnya file ini langsung memakai ffmpeg."
        )
    assert len(frames) == n_frames, f"Hanya dapat {len(frames)}/{n_frames} frame."
    return frames, hud_crops, frame_times


def select_visual_inputs(frames, hud_crops, frame_times, visual_config: dict):
    """Resize/select extracted frames to a (possibly reduced) profile.

    Used by the OOM retry: no re-extraction, existing PIL frames are
    downscaled, frame count is capped evenly (first/middle/last for
    5 -> 3), and HUD crops are dropped when the profile disables them.
    """
    count = len(frames)
    max_frames = visual_config.get("max_frames")
    if max_frames and count > int(max_frames):
        keep = int(max_frames)
        indices = sorted(
            {round(i * (count - 1) / max(keep - 1, 1)) for i in range(keep)}
        )
    else:
        indices = list(range(count))
    size = (int(visual_config["frame_width"]), int(visual_config["frame_height"]))
    selected_frames = [
        frames[i] if frames[i].size == size else frames[i].resize(size)
        for i in indices
    ]
    if visual_config.get("hud_crops"):
        hud_size = (int(visual_config["hud_width"]), int(visual_config["hud_height"]))
        selected_hud = [
            hud_crops[i] if hud_crops[i].size == hud_size else hud_crops[i].resize(hud_size)
            for i in indices
        ]
    else:
        selected_hud = []
    return selected_frames, selected_hud, [frame_times[i] for i in indices]


def build_slice_messages(
    system_prompt: str,
    frames,
    hud_crops,
    frame_times,
    user_prompt: str,
    visual_config: dict,
) -> list[dict]:
    """Chat messages for one slice at the effective visual profile."""
    content = []
    for position, (img, t) in enumerate(zip(frames, frame_times, strict=True)):
        content.append({"type": "text", "text": f"Frame pada t={t:.1f}s — full frame:"})
        content.append({"type": "image", "image": img})
        if visual_config.get("hud_crops"):
            content.append(
                {"type": "text", "text": f"Frame pada t={t:.1f}s — crop HUD atas:"}
            )
            content.append({"type": "image", "image": hud_crops[position]})
    content.append({"type": "text", "text": user_prompt})
    return [
        {"role": "system", "content": [{"type": "text", "text": system_prompt}]},
        {"role": "user", "content": content},
    ]


@_with_heartbeat
def run_pipeline(args: argparse.Namespace) -> int:
    os.environ["USE_TF"] = "0"
    timings = StageTimings()

    video_path = Path(args.video_path)
    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    progress_path = Path(args.progress_file) if args.progress_file else (output_dir / "progress.json")

    notebook_commit = (args.notebook_commit or os.environ.get("NOTEBOOK_COMMIT") or "").strip()
    assert notebook_commit, "NOTEBOOK_COMMIT kosong — sertakan --notebook-commit dengan hash commit worker."
    snapshot_commit = resolve_snapshot_commit(args)
    commit_provenance = resolve_commit_provenance(notebook_commit, snapshot_commit)
    assert video_path.exists(), f"Video tidak ditemukan: {video_path}"

    job_id = args.job_id or video_path.stem
    global _PROGRESS_JOB_ID
    _PROGRESS_JOB_ID = job_id
    # Overwrite any stale progress.json from a previous job on a
    # reused runtime before the runner's first poll can read it.
    write_progress(progress_path, "starting", 1, "Pipeline starting...")
    # Quality-affecting knobs stay at current defaults unless the
    # operator explicitly configures them (n_frames 5, slice 180/30).
    n_frames = int(getattr(args, "n_frames", None) or N_FRAMES)
    slice_sec = float(getattr(args, "slice_sec", None) or SLICE_SEC)
    slice_overlap_sec = float(
        getattr(args, "slice_overlap_sec", None)
        if getattr(args, "slice_overlap_sec", None) is not None
        else SLICE_OVERLAP_SEC
    )
    assert 1 <= n_frames <= 10, f"--n-frames harus 1-10, dapat {n_frames}"
    vlm_config = resolve_vlm_model(
        getattr(args, "vlm_model", None) or os.environ.get("SIDE_VLM_MODEL")
    )
    whisper_config = resolve_whisper_model(
        getattr(args, "whisper_model", None)
        or os.environ.get("SIDE_WHISPER_MODEL")
    )
    visual_config = resolve_visual_profile(
        getattr(args, "visual_profile", None)
        or os.environ.get("SIDE_VISUAL_PROFILE")
    )

    model_timings: dict[str, dict | None] = {"whisper": None, "qwen": None}
    # Measured subtitle-timing provenance (sanitize + forced alignment).
    # method "none" means no measured correction exists for this run and
    # display falls back to the legacy Whisper bias shift; anything else
    # carries the measured offset that replaced it.
    subtitle_timing: dict = {
        "method": "none",
        "language": "indonesian",
        "timing_corrected": False,
        "correction_applied_sec": 0.0,
    }
    forced_alignment_enabled = (
        getattr(args, "forced_alignment", True)
        and os.environ.get("SIDE_FORCED_ALIGNMENT", "1") != "0"
    )

    # Last completed slice's timings, carried on every progress write.
    # Live defect mxj5f6s3: slice_timings rode only the slice-done
    # write, and the next slice's "generating" announce overwrote
    # progress.json seconds later, before the runner's poll could see
    # it, so no colab_cli_slice_timing line ever reached the log.
    # Carrying the last record forward (the runner dedupes by
    # signature) makes each slice's generated_tokens/retry count
    # observable for a whole slice duration.
    last_slice_timings: dict = {}

    def wp(stage: str, percent: int, message: str, **extra) -> None:
        if isinstance(extra.get("slice_timings"), dict):
            last_slice_timings.clear()
            last_slice_timings.update(extra["slice_timings"])
        elif last_slice_timings:
            extra["slice_timings"] = dict(last_slice_timings)
        write_progress(
            progress_path,
            stage,
            percent,
            message,
            timings_sec=timings.snapshot(),
            model_timings=model_timings,
            **extra,
        )

    # Phase 3 Drive backup: off by default. After each artifact write,
    # maybe_backup_drive uploads it to Drive (resumable, verified) and
    # records the result in the drive_backup map, which rides in
    # progress.json so the runner can merge it into the manifest. A
    # backup failure is always non-fatal: the map carries the error and
    # the pipeline continues on Phase 1 local durability.
    drive_backup: dict = {}
    drive_folder_id = (
        (getattr(args, "drive_folder_id", None) or os.environ.get("DRIVE_FOLDER_ID") or "").strip()
        or None
    )

    def maybe_backup_drive(artifact_name: str, local_path: Path) -> None:
        if not getattr(args, "drive_backup", False):
            return
        if not drive_folder_id:
            drive_backup[artifact_name] = {
                "error": "No Drive folder configured.",
                "code": "DRIVE_NO_FOLDER",
            }
            print(f"[drive_backup] {artifact_name} skipped: no Drive folder configured.")
            _record_drive_backup_in_progress(progress_path, drive_backup)
            return
        module = _load_drive_backup_module()
        if module is None:
            drive_backup[artifact_name] = {
                "error": "Drive backup module unavailable.",
                "code": "DRIVE_UNAVAILABLE",
            }
            _record_drive_backup_in_progress(progress_path, drive_backup)
            return
        try:
            result = module.backup_artifact(
                getattr(args, "drive_token_file", "/content/.drive_access_token"),
                drive_folder_id,
                local_path,
                artifact_name,
            )
        except Exception as exc:  # backup never raises into the pipeline
            result = {"ok": False, "error": str(exc), "code": "DRIVE_BACKUP_FAILED"}
        if result.get("ok"):
            drive_backup[artifact_name] = {
                "file_id": result["file_id"],
                "verified": True,
                "uploaded_at": _utc_now_iso(),
            }
            print(f"[drive_backup] {artifact_name} uploaded to Drive.")
        else:
            drive_backup[artifact_name] = {
                "error": result.get("error", "unknown error"),
                "code": result.get("code", "DRIVE_BACKUP_FAILED"),
            }
            print(f"[drive_backup] {artifact_name} failed: {result.get('error')}")
        _record_drive_backup_in_progress(progress_path, drive_backup)

    if args.install_deps:
        wp("installing", 5, "Installing pinned Colab runtime dependencies...")
        with timings.measure("install_deps_sec"):
            install_dependencies()

    with timings.measure("import_sec"):
        import cv2
        import torch
        from PIL import Image
        from qwen_vl_utils import process_vision_info
        from transformers import (
            AutoModelForSpeechSeq2Seq,
            AutoProcessor,
            BitsAndBytesConfig,
            Qwen2_5_VLForConditionalGeneration,
            Qwen3VLForConditionalGeneration,
            pipeline,
        )

    assert torch.cuda.is_available(), "Butuh runtime GPU T4. Runtime tanpa GPU."

    resume_stage = (getattr(args, "resume_from_stage", None) or "transcribe").strip().lower()
    if resume_stage not in RESUME_STAGES:
        raise ValueError(f"--resume-from-stage must be one of {', '.join(RESUME_STAGES)}, got {resume_stage!r}.")

    # Restore decisions first: they decide whether frame extraction can
    # overlap Whisper and whether Qwen loads at all.
    requested_resume_stage = resume_stage
    restored_whisper = None
    if resume_stage in ("analyze", "validate"):
        restored_whisper = load_restored_whisper(output_dir)
        if restored_whisper is None:
            print("[resume] whisper.json missing or invalid, falling back to transcribe.")
            resume_stage = "transcribe"

    restored_qwen = None
    qwen_complete = False
    # Load the qwen checkpoint on the REQUESTED stage, not the
    # whisper-downgraded one: re-transcribing must not throw away the
    # finished slices a partial qwen_raw.json carries.
    if requested_resume_stage in ("analyze", "validate"):
        restored_qwen = load_restored_qwen(output_dir)
        if restored_qwen is not None:
            qwen_complete = qwen_raw_is_complete(restored_qwen)
            if (
                qwen_complete
                and not restored_qwen.get("slices")
                and "hook_text" not in restored_qwen
            ):
                print("[resume] qwen_raw.json has no stored hook_text, falling back to analyze.")
                restored_qwen = None
                qwen_complete = False
            elif resume_stage == "validate" and not qwen_complete:
                print("[resume] qwen_raw.json is partial, falling back to analyze for missing slices.")
                resume_stage = "analyze"
            elif resume_stage == "analyze" and qwen_complete:
                # Explicit analyze means re-run Qwen; a complete
                # checkpoint is not silently reused. Partial slices
                # below are reused, that is crash recovery, not a rerun.
                restored_qwen = None
                qwen_complete = False
            elif not qwen_complete and restored_qwen.get("model") != vlm_config["model_id"]:
                # Partial slices from another VLM must never mix into
                # this run under the selected model's provenance.
                # Discard them and re-analyze every slice. A complete
                # validate checkpoint is different: it is reused as
                # stored and keeps its original model provenance.
                print(
                    "[resume] partial qwen_raw.json model "
                    f"{restored_qwen.get('model')!r} != selected "
                    f"{vlm_config['model_id']!r}; discarding partial slices."
                )
                restored_qwen = None
                qwen_complete = False
                if resume_stage == "validate":
                    resume_stage = "analyze"
    analyze_needed = not (resume_stage == "validate" and qwen_complete)
    if not analyze_needed and restored_qwen is not None:
        effective_vlm_model_id = restored_qwen.get("model") or vlm_config["model_id"]
        effective_vlm_quantization = (
            restored_qwen.get("quantization") or vlm_config["quantization"]
        )
    else:
        effective_vlm_model_id = vlm_config["model_id"]
        effective_vlm_quantization = vlm_config["quantization"]

    duration_sec = 0.0
    if restored_qwen is not None and _is_finite_number(restored_qwen.get("duration_sec")):
        duration_sec = float(restored_qwen["duration_sec"])
    if duration_sec <= 0:
        with timings.measure("duration_probe_sec"):
            duration_sec = _derive_video_duration_sec(video_path) or 0.0
    slices = plan_slices(duration_sec, slice_sec, slice_overlap_sec) if duration_sec > 0 else []

    # Partial-slice reuse: completed slices from an interrupted analyze
    # whose bounds still match the current slice plan are kept; only
    # missing slices pay frame extraction + Qwen again.
    slice_results: dict[int, dict] = {}
    if restored_qwen is not None and not qwen_complete and slices:
        plan_by_index = {s["slice_index"]: s for s in slices}
        for entry in slice_results_from_qwen_raw(restored_qwen):
            planned = plan_by_index.get(entry["slice_index"])
            if (
                planned is not None
                and abs(entry["slice_start_sec"] - planned["slice_start_sec"]) <= 0.01
                and abs(entry["slice_end_sec"] - planned["slice_end_sec"]) <= 0.01
            ):
                slice_results[entry["slice_index"]] = entry
        if slice_results:
            print(f"[resume] reusing {len(slice_results)} completed Qwen slice(s) from partial qwen_raw.json.")

    # Frame prefetch: CPU extraction for the next needed slice overlaps
    # GPU work (Whisper first, then the previous slice's Qwen generate).
    # One slice ahead bounds memory; each extraction owns its capture.
    from concurrent.futures import ThreadPoolExecutor

    frame_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="frame-prefetch")
    frame_futures: dict[int, object] = {}

    def start_frame_prefetch(slice_plan: dict) -> None:
        index = slice_plan["slice_index"]
        if index in frame_futures or index in slice_results:
            return

        def _extract():
            start = time.monotonic()
            result = extract_slice_frames(
                video_path,
                slice_plan["slice_start_sec"],
                slice_plan["slice_end_sec"],
                n_frames,
                cv2,
                Image,
                visual_config=visual_config,
            )
            return result, time.monotonic() - start

        frame_futures[index] = frame_executor.submit(_extract)

    def next_needed_slice(after_index: int = -1) -> dict | None:
        for plan in slices:
            if plan["slice_index"] > after_index and plan["slice_index"] not in slice_results:
                return plan
        return None

    try:
        if analyze_needed and slices:
            first_needed = next_needed_slice()
            if first_needed is not None:
                start_frame_prefetch(first_needed)

        if restored_whisper is not None:
            transkrip_penuh = restored_whisper["text"]
            # Legacy checkpoints carry overlapping/degenerate word times;
            # sanitize on restore so resume cannot resurrect them.
            speech_segments, restore_sanitize = sanitize_speech_segments(
                restored_whisper["segments"]
            )
            assert speech_segments, "Restored whisper.json tidak punya segmen valid."
            restored_timing = restored_whisper.get("subtitle_timing")
            if isinstance(restored_timing, dict) and restored_timing.get("method"):
                subtitle_timing = dict(restored_timing)
            subtitle_timing["restore_sanitize"] = restore_sanitize
            untimed_word_count = 0
            wp("transcribing", 15, "Restored whisper.json from checkpoint, skipping Whisper.")
        else:
            audio_wav = "/content/temp_16k.wav"
            wp("transcribing", 15, f"Extracting 16kHz audio and running {whisper_config['label']}...")
            with timings.measure("audio_extract_sec"):
                subprocess.run(
                    ["ffmpeg", "-y", "-i", str(video_path), "-ar", "16000", "-ac", "1", "-f", "wav", audio_wav],
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )

            model_id = whisper_config["model_id"]
            record_peak_memory(
                progress_path,
                "transcribing",
                15,
                f"Extracting 16kHz audio and running {whisper_config['label']}...",
                timings_sec=timings.snapshot(),
                model_timings=model_timings,
            )
            model_timings["whisper"] = measure_model_download(
                model_id, timings, "whisper_download_sec"
            )
            if model_timings["whisper"] is not None:
                model_timings["whisper"]["model_id"] = model_id
                model_timings["whisper"]["model_key"] = whisper_config["key"]
            wp("transcribing", 15, "Whisper snapshot ready, loading model...")
            try:
                with timings.measure("whisper_load_sec"):
                    # fp16 weights 3.09 GB; sdpa avoids eager
                    # attention materialization. Peak budget on
                    # 14.56 GiB: weights ~3.1 GB + chunk-30 word
                    # timestamp activations/KV a few GB, far below
                    # capacity; gpu_peak_after_transcribe records
                    # the measured peak on the next live run.
                    stt_model = AutoModelForSpeechSeq2Seq.from_pretrained(
                        model_id,
                        dtype=torch.float16,
                        low_cpu_mem_usage=True,
                        device_map="cuda",
                        attn_implementation="sdpa",
                    )
                    first_param = next(stt_model.parameters())
                    if first_param.dtype != torch.float16:
                        stt_model = stt_model.to(dtype=torch.float16)
                        first_param = next(stt_model.parameters())
                    param_bytes = sum(p.numel() * p.element_size() for p in stt_model.parameters())
                    print(
                        f"[whisper] loaded {model_id} dtype={first_param.dtype} "
                        f"device={first_param.device} weights={param_bytes / (1024 * 1024):.1f}MiB"
                    )
                    if model_timings["whisper"] is not None:
                        model_timings["whisper"]["model_dtype"] = str(first_param.dtype)
                        model_timings["whisper"]["model_device"] = str(first_param.device)
                        model_timings["whisper"]["model_param_bytes"] = int(param_bytes)
                    stt_processor = AutoProcessor.from_pretrained(model_id)
                    pipe = pipeline(
                        "automatic-speech-recognition",
                        model=stt_model,
                        tokenizer=stt_processor.tokenizer,
                        feature_extractor=stt_processor.feature_extractor,
                        dtype=torch.float16,
                    )
            finally:
                if model_timings["whisper"] is not None:
                    model_timings["whisper"]["load_sec"] = timings.get("whisper_load_sec")
            wp("transcribing", 15, "Whisper loaded, transcribing...")
            with timings.measure("whisper_transcribe_sec"):
                transcribed = transcribe_audio_windowed(
                    pipe,
                    audio_wav,
                    torch_module=torch,
                )

            if model_timings["whisper"] is not None:
                model_timings["whisper"]["transcribe_sec"] = timings.get(
                    "whisper_transcribe_sec"
                )
                model_timings["whisper"]["windows_transcribed"] = transcribed["windows"]
                model_timings["whisper"]["max_window_peak_bytes"] = transcribed[
                    "max_window_peak_bytes"
                ]
                model_timings["whisper"]["gpu_peak_after_transcribe"] = (
                    gpu_memory_evidence(torch)
                )
            word_items = transcribed["word_items"]
            untimed_word_count = transcribed["untimed_word_count"]

            timed_indexed = [(i, w) for i, w in enumerate(word_items) if w["start_sec"] is not None]
            assert timed_indexed, "Whisper tidak menghasilkan kata ber-timestamp."
            timed_clean, sanitize_report = sanitize_timed_words(timed_indexed)
            assert timed_clean, "Whisper tidak menghasilkan kata valid setelah sanitasi timestamp."
            print(f"[subtitle-timing] sanitize: {sanitize_report}")

            untimed = [(i, w) for i, w in enumerate(word_items) if w["start_sec"] is None]

            def _build_seq(timed):
                seq = []
                ui = 0
                for oi, w in timed:
                    while ui < len(untimed) and untimed[ui][0] < oi:
                        seq.append(untimed[ui][1])
                        ui += 1
                    seq.append(w)
                seq.extend(w for _, w in untimed[ui:])
                return seq

            seq = _build_seq(timed_clean)
            speech_segments = build_speech_segments(seq)
            assert speech_segments, "Whisper tidak menghasilkan segmen."
            # Transcript text is rebuilt from kept words: the raw window
            # texts repeat overlap words and keep dropped hallucinations.
            transkrip_penuh = " ".join(w["word"] for w in seq) or transcribed["text"]
            subtitle_timing = {
                **subtitle_timing,
                "sanitize": sanitize_report,
            }

            def _write_whisper_json():
                (output_dir / "whisper.json").write_text(
                    json.dumps(
                        {
                            "model": model_id,
                            "language": "indonesian",
                            "text": transkrip_penuh,
                            "segments": speech_segments,
                            "subtitle_timing": subtitle_timing,
                        },
                        ensure_ascii=False,
                        indent=2,
                    ),
                    encoding="utf-8",
                )

            # Preliminary checkpoint before unload/alignment so a crash in
            # the alignment stage still resumes from sanitized timings;
            # overwritten with measured provenance below.
            _write_whisper_json()

            # Sequential residency: Whisper large-v3 fp16 (~3.1 GB
            # weights) must be fully out before Qwen3 4-bit loads.
            # Budget vs 14.56 GiB worst case: Qwen weights ~5-6 GB
            # plus vision tower, KV cache ~1 GB at ~7k tokens,
            # prefill activations and logits several GB transient.
            # There is no room for a second resident model.
            if model_timings["whisper"] is not None:
                model_timings["whisper"]["gpu_before_unload"] = (
                    gpu_memory_evidence(torch)
                )
            del pipe, stt_model, stt_processor, transcribed
            released = release_cuda_memory(torch)
            if model_timings["whisper"] is not None:
                model_timings["whisper"]["gpu_after_unload"] = released
            print(f"[memory] whisper unloaded, gpu after release: {released}")
            try:
                ctypes.CDLL("libc.so.6").malloc_trim(0)
            except Exception as exc:
                print(f"[memory] malloc_trim unavailable: {exc}")

            # Forced-alignment stage: Whisper is fully unloaded and Qwen
            # has not loaded, so this CPU-only energy-onset pass costs no
            # VRAM and no extra model download on the T4. Failure is
            # non-fatal but recorded: provenance method stays "none" and
            # display keeps the legacy bias shift for these words.
            if forced_alignment_enabled:
                wp("transcribing", 20, "Aligning subtitle word onsets to audio energy...")
                try:
                    with timings.measure("forced_alignment_sec"):
                        envelope = load_wav_envelope(audio_wav)
                        aligned_clean, alignment_provenance = refine_word_onsets(
                            timed_clean, envelope
                        )
                    assert aligned_clean, "Forced alignment membuang semua kata."
                    aligned_seq = _build_seq(aligned_clean)
                    aligned_segments = build_speech_segments(aligned_seq)
                    assert aligned_segments, "Forced alignment tidak menghasilkan segmen."
                    # Commit only after every assert: a failed alignment
                    # keeps the sanitized Whisper segments untouched.
                    timed_clean = aligned_clean
                    seq = aligned_seq
                    speech_segments = aligned_segments
                    subtitle_timing = {
                        **alignment_provenance,
                        "sanitize": sanitize_report,
                    }
                    transkrip_penuh = " ".join(w["word"] for w in seq)
                    print(f"[subtitle-timing] alignment: {subtitle_timing}")
                except Exception as exc:
                    subtitle_timing = {
                        **subtitle_timing,
                        "method": "none",
                        "timing_corrected": False,
                        "alignment_error": str(exc),
                    }
                    print(f"[subtitle-timing] forced alignment failed, keeping sanitized Whisper times: {exc}")
            else:
                subtitle_timing = {
                    **subtitle_timing,
                    "method": "none",
                    "timing_corrected": False,
                    "alignment_disabled": True,
                }
            _write_whisper_json()
            maybe_backup_drive("whisper.json", output_dir / "whisper.json")

        if duration_sec <= 0:
            duration_sec = _derive_video_duration_sec(video_path) or 0.0
            assert duration_sec > 0, "Tidak bisa membaca durasi video."
            slices = plan_slices(duration_sec, slice_sec, slice_overlap_sec)

        def write_qwen_raw(complete: bool) -> None:
            ordered = [slice_results[i] for i in sorted(slice_results)]
            first = ordered[0]
            payload = {
                "model": vlm_config["model_id"],
                "quantization": vlm_config["quantization"],
                # Top-level raw/parsed/hook/frame_times mirror the first
                # slice for older checkpoint verifiers; slices[] is the
                # schema v2 source of truth.
                "raw": first["raw"],
                "parsed": first["parsed"],
                "hook_text": first.get("hook_text") or "",
                "frame_times_sec": first.get("frame_times_sec") or [],
                "duration_sec": round(duration_sec, 3),
                "schema_version": 2,
                "complete": complete,
                "slice_sec": slice_sec,
                "slice_overlap_sec": slice_overlap_sec,
                "n_frames": n_frames,
                "visual_profile": visual_config["key"],
                "slices": [
                    {
                        "slice_index": entry["slice_index"],
                        "slice_start_sec": entry["slice_start_sec"],
                        "slice_end_sec": entry["slice_end_sec"],
                        "raw": entry["raw"],
                        "parsed": entry["parsed"],
                        "hook_text": entry.get("hook_text") or "",
                        "frame_times_sec": entry.get("frame_times_sec") or [],
                        "timings_sec": entry.get("timings_sec") or {},
                        **(
                            {"visual_config": entry["visual_config"]}
                            if entry.get("visual_config")
                            else {}
                        ),
                    }
                    for entry in ordered
                ],
                "timings_sec": timings.snapshot(),
                "model_timings": model_timings,
            }
            tmp = output_dir / "qwen_raw.json.tmp"
            tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, output_dir / "qwen_raw.json")

        if not analyze_needed:
            for entry in slice_results_from_qwen_raw(restored_qwen, duration_sec):
                slice_results[entry["slice_index"]] = entry
            # A stale candidates.json / .done from another job must
            # never be mistaken for this job's output.
            for _stale_name, _validator in (("candidates.json", validate_restored_candidates), (".done", validate_restored_done)):
                _stale_path = output_dir / _stale_name
                if _stale_path.exists():
                    try:
                        _stale_data = json.loads(_stale_path.read_text(encoding="utf-8"))
                    except (OSError, json.JSONDecodeError):
                        _stale_data = None
                    if not _validator(_stale_data, job_id):
                        print(f"[resume] dropping stale {_stale_name} with a mismatched job_id.")
                        _stale_path.unlink()
            wp("analyzing", 55, "Restored complete qwen_raw.json from checkpoint, skipping Qwen.")
        else:
            wp(
                "analyzing",
                55,
                f"Running {vlm_config['label']} over {len(slices)} slice(s)...",
            )
            record_peak_memory(
                progress_path,
                "analyzing",
                55,
                f"Running {vlm_config['label']}...",
                timings_sec=timings.snapshot(),
                model_timings=model_timings,
            )
            qwen_model_id = vlm_config["model_id"]
            model_timings["qwen"] = measure_model_download(
                qwen_model_id, timings, "qwen_download_sec"
            )
            if model_timings["qwen"] is not None:
                model_timings["qwen"]["visual_budget"] = estimate_qwen_memory_budget(
                    visual_config, n_frames, vlm_config["image_patch_size"]
                )
                model_timings["qwen"]["visual_config"] = visual_config_record(
                    visual_config, n_frames, vlm_config["image_patch_size"]
                )
            wp("analyzing", 55, "Qwen snapshot ready, loading model...")
            # Fresh peak counters so Qwen evidence is not polluted by
            # the Whisper peak; also release any cached blocks the
            # transcribe stage left behind (resume path included).
            release_cuda_memory(torch)
            with contextlib.suppress(Exception):
                torch.cuda.reset_peak_memory_stats()
            try:
                with timings.measure("qwen_load_sec"):
                    # Pin dtype, device, and attention: T4 (sm75) has
                    # no bf16 tensor cores, so an unpinned dtype can
                    # land on a slow path, and an auto device_map can
                    # silently CPU-offload layers. sdpa is the
                    # attention backend available on this stack.
                    loader_cls = (
                        Qwen3VLForConditionalGeneration
                        if vlm_config["loader_class"] == "Qwen3VLForConditionalGeneration"
                        else Qwen2_5_VLForConditionalGeneration
                    )
                    vlm_model = loader_cls.from_pretrained(
                        qwen_model_id,
                        **vlm_load_kwargs(vlm_config, torch, BitsAndBytesConfig),
                    )
                    vlm_processor = AutoProcessor.from_pretrained(qwen_model_id)
            finally:
                if model_timings["qwen"] is not None:
                    model_timings["qwen"]["load_sec"] = timings.get("qwen_load_sec")
                    # Placement evidence rides model_timings into
                    # progress.json and qwen_raw.json. On a load
                    # failure vlm_model may not exist: honest nulls.
                    model_timings["qwen"].update(
                        qwen_placement_evidence(locals().get("vlm_model"))
                    )
                    model_timings["qwen"].update(gpu_memory_evidence(torch))
            wp("analyzing", 55, "Qwen loaded, scoring slices...")

            system_prompt = (
                "Kamu adalah editor TikTok/Shorts @side.ox, spesialis GTA V Roleplay FiveM Indonesia. "
                "Kamu jujur dan konservatif: jangan mengarang teks HUD, nama, angka uang, atau dialog yang tidak terlihat / terdengar jelas. "
                "Jika teks tidak terbaca, tulis 'tidak terbaca', jangan menebak. "
                "Jangan mengubah isi dialog — transkrip Whisper adalah sumber kebenaran."
            )

            # Per-call generation stats (prompt/generated tokens and
            # generate seconds) recorded in a closure list so the
            # draft_hook_text generate_fn contract stays "returns str".
            # Each slice reads the window of calls it made (main plus
            # any JSON repair retry); hook calls land after that
            # window and stay out of the slice token counts.
            qwen_gen_stats: list[dict] = []

            def _generate_qwen(msgs, max_new_tokens=QWEN_MAX_NEW_TOKENS, do_sample=False, temperature=None):
                inp = build_vlm_inputs(
                    vlm_processor, process_vision_info, msgs, vlm_config
                )
                # No repetition_penalty: on structured JSON it taxes
                # every repeated key/quote token and slows decode for
                # no quality gain. Greedy main call, sampled retry.
                generate_kwargs: dict = {
                    "max_new_tokens": max_new_tokens,
                    "do_sample": do_sample,
                }
                if do_sample and temperature is not None:
                    generate_kwargs["temperature"] = temperature
                prompt_tokens = None
                with contextlib.suppress(Exception):
                    prompt_tokens = int(inp.input_ids.shape[1])
                gen_started = time.monotonic()
                with torch.inference_mode():
                    gen_ids = vlm_model.generate(**inp, **generate_kwargs)
                gen_seconds = time.monotonic() - gen_started
                out_ids = gen_ids[0, inp.input_ids.shape[1] :]
                generated_tokens = None
                with contextlib.suppress(Exception):
                    generated_tokens = int(out_ids.shape[0])
                if generated_tokens is None:
                    with contextlib.suppress(Exception):
                        generated_tokens = len(out_ids)
                qwen_gen_stats.append(
                    {
                        "prompt_tokens": prompt_tokens,
                        "generated_tokens": generated_tokens,
                        "seconds": round(gen_seconds, 3),
                        "max_new_tokens": max_new_tokens,
                    }
                )
                if model_timings.get("qwen") is not None:
                    # Peak counters now include this generate, so the
                    # per-slice qwen_raw checkpoint carries the real
                    # effective-profile VRAM footprint.
                    model_timings["qwen"].update(gpu_memory_evidence(torch))
                text_out = vlm_processor.decode(
                    out_ids, skip_special_tokens=True
                ).strip()
                # Input pixel tensors + KV-bearing outputs must not
                # linger into the next slice's prefill.
                del inp, gen_ids, out_ids
                return text_out

            for plan in slices:
                index = plan["slice_index"]
                if index in slice_results:
                    continue
                start_frame_prefetch(plan)
                following = next_needed_slice(after_index=index)
                if following is not None:
                    start_frame_prefetch(following)
                slice_timings: dict = {}
                # frame_extract_sec is the prefetch thread duration;
                # frame_wait_sec is how long this main thread actually
                # blocked on it. The gap between the two is the part
                # prefetch already hid behind GPU work, so only the
                # wait is exposed analyzing wall time.
                frame_wait_start = time.monotonic()
                (frames, hud_crops, frame_times), frame_sec = frame_futures.pop(index).result()
                frame_wait_sec = time.monotonic() - frame_wait_start
                slice_timings["frame_extract_sec"] = round(frame_sec, 3)
                slice_timings["frame_wait_sec"] = round(frame_wait_sec, 3)
                timings.record("frame_extract_sec", frame_sec)
                timings.record("frame_wait_sec", frame_wait_sec)

                transcript_text = slice_transcript_text(
                    speech_segments, plan["slice_start_sec"], plan["slice_end_sec"]
                )
                retry_count = 0
                gen_stats_start = len(qwen_gen_stats)
                effective_visual = visual_config
                effective_frame_times = frame_times

                def _attempt_slice(
                    attempt_config,
                    _frames=frames,
                    _hud_crops=hud_crops,
                    _frame_times=frame_times,
                    _plan=plan,
                    _transcript_text=transcript_text,
                ):
                    """Main generate + JSON repair at one visual profile."""
                    nonlocal retry_count
                    sel_frames, sel_hud, sel_times = select_visual_inputs(
                        _frames, _hud_crops, _frame_times, attempt_config
                    )
                    user_prompt = build_qwen_user_prompt(
                        _plan["slice_start_sec"],
                        _plan["slice_end_sec"],
                        duration_sec,
                        sel_times,
                        _transcript_text,
                        hud_crops=bool(attempt_config.get("hud_crops")),
                    )
                    attempt_messages = build_slice_messages(
                        system_prompt,
                        sel_frames,
                        sel_hud,
                        sel_times,
                        user_prompt,
                        attempt_config,
                    )
                    stats_start = len(qwen_gen_stats)

                    def _retry_qwen_json(bad_raw: str) -> str:
                        nonlocal retry_count
                        retry_count += 1
                        main_call = (
                            qwen_gen_stats[stats_start]
                            if len(qwen_gen_stats) > stats_start
                            else {}
                        )
                        retry_msgs, used_images = build_qwen_json_retry_messages(
                            bad_raw,
                            attempt_messages,
                            generated_tokens=main_call.get("generated_tokens"),
                        )
                        print(
                            "[qwen_json_repair] retry "
                            + (
                                "full-image (raw looks truncated)"
                                if used_images
                                else "text-only"
                            )
                        )
                        return _generate_qwen(
                            retry_msgs,
                            max_new_tokens=QWEN_MAX_NEW_TOKENS,
                            do_sample=True,
                            temperature=0.2,
                        )

                    raw = _generate_qwen(
                        attempt_messages, max_new_tokens=QWEN_MAX_NEW_TOKENS
                    )
                    parsed_attempt, raw = repair_and_parse_qwen_json(
                        raw, retry_fn=_retry_qwen_json
                    )
                    return parsed_attempt, raw, sel_times

                def _on_slice_oom(exc, _index=index) -> None:
                    # Loud, never silent: progress + log name the
                    # reduction, provenance records it per slice.
                    released = release_cuda_memory(torch)
                    print(
                        f"[memory] CUDA OOM slice {_index + 1} profile "
                        f"{visual_config['key']}: {exc}; retrying once "
                        f"with reduced visual profile. gpu={released}"
                    )
                    wp(
                        "analyzing",
                        55 + int(35 * len(slice_results) / max(len(slices), 1)),
                        f"CUDA OOM slice {_index + 1}, retry visual reduced "
                        "(3 frame, tanpa crop HUD)...",
                        slices_completed=len(slice_results),
                        slices_total=len(slices),
                        visual_oom_retry=True,
                        visual_config=visual_config_record(
                            resolve_visual_profile("reduced"),
                            n_frames,
                            vlm_config["image_patch_size"],
                            requested_profile=visual_config["key"],
                            oom_retry=True,
                        ),
                    )

                # Announce the slice before the long generate so a
                # poller can tell which slice is in flight and how
                # many are already checkpointed, instead of watching
                # a stale analyzing message for minutes.
                wp(
                    "analyzing",
                    55 + int(35 * len(slice_results) / max(len(slices), 1)),
                    f"Qwen slice {index + 1}/{len(slices)} generating "
                    f"({plan['slice_start_sec']:.0f}-{plan['slice_end_sec']:.0f}s, "
                    f"visual {visual_config['key']})...",
                    slices_completed=len(slice_results),
                    slices_total=len(slices),
                    visual_config=visual_config_record(
                        visual_config, n_frames, vlm_config["image_patch_size"]
                    ),
                )
                gen_start = time.monotonic()
                if visual_config["key"] == "reduced":
                    qwen_parsed, raw_output, effective_frame_times = _attempt_slice(
                        visual_config
                    )
                    oom_retry = False
                else:
                    (qwen_parsed, raw_output, effective_frame_times), oom_retry = (
                        run_with_oom_retry(
                            lambda: _attempt_slice(visual_config),
                            lambda: _attempt_slice(
                                resolve_visual_profile("reduced")
                            ),
                            on_oom=_on_slice_oom,
                        )
                    )
                if oom_retry:
                    effective_visual = resolve_visual_profile("reduced")
                slice_visual_record = visual_config_record(
                    effective_visual,
                    n_frames,
                    vlm_config["image_patch_size"],
                    requested_profile=visual_config["key"],
                    oom_retry=oom_retry,
                )
                slice_timings["visual_oom_retry"] = oom_retry
                qwen_parsed = normalize_qwen_parsed(qwen_parsed)
                slice_timings["qwen_generate_sec"] = round(time.monotonic() - gen_start, 3)
                timings.record("qwen_generate_sec", slice_timings["qwen_generate_sec"])
                # Token accounting for this slice (main + retry calls
                # only, hook excluded). Honest nulls when a count
                # could not be read from the tensors.
                slice_calls = qwen_gen_stats[gen_stats_start:]
                prompt_counts = [c["prompt_tokens"] for c in slice_calls]
                generated_counts = [c["generated_tokens"] for c in slice_calls]
                slice_timings["prompt_tokens"] = (
                    sum(prompt_counts)
                    if slice_calls and all(c is not None for c in prompt_counts)
                    else None
                )
                slice_timings["generated_tokens"] = (
                    sum(generated_counts)
                    if slice_calls and all(c is not None for c in generated_counts)
                    else None
                )
                slice_timings["qwen_retry_count"] = retry_count
                gen_seconds_total = sum(c["seconds"] for c in slice_calls)
                slice_timings["generation_tokens_per_sec"] = (
                    round(slice_timings["generated_tokens"] / gen_seconds_total, 3)
                    if slice_timings["generated_tokens"] is not None
                    and gen_seconds_total > 0
                    else None
                )

                # Hook only for layak slices, scoped to the refined
                # core transcript; non-layak candidates keep an honest
                # empty hook instead of paying a generate call.
                hook_text = ""
                if qwen_parsed["layak_render"]:
                    core_start, core_end, _source = refine_core_bounds(
                        plan["slice_start_sec"],
                        plan["slice_end_sec"],
                        qwen_parsed,
                        speech_segments,
                        duration_sec,
                    )
                    core_transcript = " ".join(
                        seg["text"]
                        for seg in segments_in_range(speech_segments, core_start, core_end)
                    )
                    hook_start = time.monotonic()
                    # No core transcript -> honest empty hook; never
                    # fall back to the full slice transcript. Text
                    # only: no frame is attached to the hook call.
                    beat = validate_attention_beat(
                        qwen_parsed,
                        speech_segments,
                        plan["slice_start_sec"],
                        plan["slice_end_sec"],
                    )
                    hook_text = draft_hook_text(
                        core_transcript,
                        qwen_parsed["ringkasan_visual"],
                        _generate_qwen,
                        attention_line=(
                            beat[1]
                            if beat is not None and core_start <= beat[0] < core_end
                            else ""
                        ),
                    )
                    slice_timings["hook_generate_sec"] = round(
                        time.monotonic() - hook_start, 3
                    )
                    timings.record("hook_generate_sec", slice_timings["hook_generate_sec"])

                slice_results[index] = {
                    "slice_index": index,
                    "slice_start_sec": plan["slice_start_sec"],
                    "slice_end_sec": plan["slice_end_sec"],
                    "raw": raw_output,
                    "parsed": qwen_parsed,
                    "hook_text": hook_text,
                    "frame_times_sec": effective_frame_times,
                    "timings_sec": slice_timings,
                    "visual_config": slice_visual_record,
                }
                # Incremental checkpoint: a crash after this slice
                # resumes from here instead of re-running every slice.
                # Local write only; Drive backup waits for the final
                # complete file so backup bandwidth is not wasted.
                write_qwen_raw(complete=False)
                percent = 55 + int(35 * len(slice_results) / max(len(slices), 1))
                wp(
                    "analyzing",
                    percent,
                    f"Qwen slice {index + 1}/{len(slices)} done "
                    f"({plan['slice_start_sec']:.0f}-{plan['slice_end_sec']:.0f}s).",
                    # The runner polls progress and downloads the partial
                    # qwen_raw.json as soon as this count grows, so a
                    # reclaim loses at most the slice in flight.
                    slices_completed=len(slice_results),
                    slices_total=len(slices),
                    slice_timings=dict(slice_timings),
                )
            write_qwen_raw(complete=True)
            maybe_backup_drive("qwen_raw.json", output_dir / "qwen_raw.json")
    finally:
        frame_executor.shutdown(wait=False, cancel_futures=True)

    wp("validating", 90, "Building candidate_highlights payload and running self-check...")
    build_start = time.monotonic()
    provenance_base = {
        "source": "colab-plane1-v2",
        "worker_commit": notebook_commit,
        # worker_commit is the required field (importer validates it);
        # notebook_commit is the same value under its explicit name.
        **commit_provenance,
        "video": str(video_path),
        "whisper_model": whisper_config["model_id"],
        "whisper_model_key": whisper_config["key"],
        "subtitle_timing": subtitle_timing,
        "vlm_model": effective_vlm_model_id,
        "vlm_quantization": effective_vlm_quantization,
    }
    candidates = build_candidates_from_slices(
        [slice_results[i] for i in sorted(slice_results)],
        speech_segments,
        duration_sec,
        job_id,
        provenance_base,
    )
    assert candidates, "Tidak ada kandidat yang dibangun."
    layak_count = sum(1 for c in candidates if c["layak_render"])
    timings.record("candidate_build_sec", time.monotonic() - build_start)

    output = {
        "vod_id": job_id,
        "job_id": job_id,
        "source_video": str(video_path),
        "total_duration_sec": round(duration_sec, 3),
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "generator_version": "colab-plane1-v2",
        "candidates": candidates,
        "summary": {
            "total": len(candidates),
            "layak_render": bool(layak_count),
            "layak_count": layak_count,
            "slices": len(slice_results),
            "timings_sec": timings.snapshot(),
            "model_timings": model_timings,
            "subtitle_timing": subtitle_timing,
        },
    }
    (output_dir / "candidates.json").write_text(
        json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    maybe_backup_drive("candidates.json", output_dir / "candidates.json")
    with timings.measure("validate_sec"):
        validate_outputs(output_dir, untimed_word_count)
    pathlib.Path(output_dir / ".done").write_text(
        json.dumps(
            {
                "job_id": job_id,
                "candidates": len(candidates),
                "layak_render": bool(layak_count),
            }
        ),
        encoding="utf-8",
    )
    maybe_backup_drive(".done", output_dir / ".done")
    wp(
        "done",
        100,
        "Colab Plane 1 pipeline complete.",
        notebook_commit=notebook_commit,
        snapshot_commit=snapshot_commit,
        commit_provenance=commit_provenance["commit_provenance"],
    )
    maybe_backup_drive("progress.json", progress_path)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--video-path", required=True, help="Path to input video slice on runtime")
    ap.add_argument("--output-dir", default="/content/output", help="Output directory on runtime")
    ap.add_argument("--job-id", default=None, help="Job ID (defaults to video filename stem)")
    ap.add_argument("--notebook-commit", default=None, help="Git commit hash of worker script")
    ap.add_argument(
        "--snapshot-commit",
        default=None,
        help=(
            "SHA of the pushed worker snapshot (worker/colab_pipeline.py as "
            "executed). Also read from SNAPSHOT_COMMIT. When absent, provenance "
            "is recorded as local-head only, never as a verified snapshot."
        ),
    )
    ap.add_argument("--progress-file", default=None, help="Progress JSON file path")
    ap.add_argument(
        "--resume-from-stage",
        default="transcribe",
        choices=list(RESUME_STAGES),
        help="Resume from a verified stage artifact instead of a full run: "
        "transcribe runs Whisper, analyze restores whisper.json and re-runs Qwen, "
        "validate restores whisper.json and qwen_raw.json and rebuilds candidates.",
    )
    ap.add_argument("--install-deps", action="store_true", help="Install pinned pip deps before imports")
    ap.add_argument(
        "--forced-alignment",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Energy-onset forced alignment of Whisper word starts after "
        "Whisper unload (CPU-only, measured onset correction provenance). "
        "Disable with --no-forced-alignment or SIDE_FORCED_ALIGNMENT=0.",
    )
    ap.add_argument(
        "--vlm-model",
        default=None,
        choices=sorted(VLM_MODELS),
        help="VLM checkpoint: qwen3-vl-8b-bnb-4bit (default, pre-quantized) "
        "or qwen2.5-vl-7b (fallback, runtime 4-bit). Also read from "
        "SIDE_VLM_MODEL.",
    )
    ap.add_argument(
        "--whisper-model",
        default=None,
        choices=sorted(WHISPER_MODELS),
        help="Whisper checkpoint: large-v3 (default, full) or "
        "large-v3-turbo (fallback). Also read from SIDE_WHISPER_MODEL.",
    )
    ap.add_argument(
        "--n-frames",
        type=int,
        default=N_FRAMES,
        help="Frames sampled per slice (default 5). Lower values trade HUD/visual "
        "evidence for speed; change only with measured quality comparison.",
    )
    ap.add_argument(
        "--visual-profile",
        default=None,
        choices=sorted(VISUAL_PROFILES),
        help="Visual input profile: compact (default, 5x768x432 + shrunk "
        "HUD crops, fits 14.56 GiB T4), standard (5x960x540 + HUD crops, "
        "larger GPUs), reduced (3x640x352, no HUD crops; also the OOM "
        "retry). Also read from SIDE_VISUAL_PROFILE.",
    )
    ap.add_argument(
        "--slice-sec",
        type=float,
        default=SLICE_SEC,
        help="Analysis slice length in seconds for long inputs (default 180).",
    )
    ap.add_argument(
        "--slice-overlap-sec",
        type=float,
        default=SLICE_OVERLAP_SEC,
        help="Overlap between consecutive slices in seconds (default 30).",
    )
    ap.add_argument(
        "--drive-backup",
        action="store_true",
        help="Upload each stage artifact to Google Drive via the Drive API (Phase 3). "
        "Requires --drive-folder-id and a provisioned token at --drive-token-file. "
        "Off by default; a backup failure never fails the pipeline.",
    )
    ap.add_argument(
        "--drive-token-file",
        default="/content/.drive_access_token",
        help="Path to the provisioned short-lived Drive access token file.",
    )
    ap.add_argument(
        "--drive-folder-id",
        default=None,
        help="Drive folder id for stage artifact backups. Also read from DRIVE_FOLDER_ID.",
    )
    args = ap.parse_args()
    # Own the progress identity before any failure path, so even an
    # early assert writes an error progress carrying this job_id
    # instead of an unowned legacy payload the runner must refuse.
    global _PROGRESS_JOB_ID
    _PROGRESS_JOB_ID = args.job_id or Path(args.video_path).stem
    try:
        return run_pipeline(args)
    except Exception as exc:
        out = Path(args.output_dir)
        out.mkdir(parents=True, exist_ok=True)
        prog = Path(args.progress_file) if args.progress_file else (out / "progress.json")
        write_progress(
            prog,
            "error",
            0,
            str(exc),
            error=str(exc),
            failed_stage=_CURRENT_STAGE,
            error_at=_utc_now_iso(),
        )
        raise


if __name__ == "__main__":
    raise SystemExit(main())
