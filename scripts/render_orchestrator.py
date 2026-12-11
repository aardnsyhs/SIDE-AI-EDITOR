"""
SIDE AI VIDEO EDITOR: Rendering Pipeline Orchestrator
Consumes approved candidate decisions from render_handoff.json and produces
final branded 1080x1920 60fps vertical MP4 videos.

Pipeline Architecture:
1. Candidate Trim and Geometry Calculation (Single Source of Truth: layout.json)
2. Audio Mastering (Single Source of Truth: audio.json)
3. Intel QSV Hardware Accelerated Base Rendering (gblur sigma 12, brightness -0.02)
4. Typography and Subtitle Compositing (Single Source of Truth: typography.json)
5. Multiplexing, Container Compliance, and QA Validation
"""

import argparse
import importlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
# Bootstrap repo root on sys.path for direct script execution (e.g. spawned by Electron)
# using normalized comparison so pre-existing PYTHONPATH entries are not duplicated.
_BASE_DIR_STR = str(BASE_DIR)
if os.path.normcase(_BASE_DIR_STR) not in {
    os.path.normcase(os.path.abspath(p)) for p in sys.path if p
}:
    sys.path.insert(0, _BASE_DIR_STR)

from scripts.audio_master import (  # noqa: E402 - repo-root sys.path bootstrap above
    build_bgm_input_args,
    build_bgm_sidechain_mix_filter,
    build_sfx_pop_chain,
    compute_bgm_gain_db,
    measure_integrated_lufs,
    validate_bgm_asset,
)
from scripts.runtime_safety import (  # noqa: E402 - repo-root sys.path bootstrap above
    AUDIO_MEASURE_TIMEOUT_SEC,
    QA_CHECK_TIMEOUT_SEC,
    QSV_PROBE_TIMEOUT_SEC,
    compute_media_timeout_sec,
    configure_logging,
    decode_stderr_excerpt,
    run_subprocess,
)

_config_loader: Any = importlib.import_module("scripts.config_loader")
_typography_utils: Any = importlib.import_module("scripts.typography_utils")

logger = configure_logging("side.render_orchestrator")

AAC_TRUE_PEAK_HEADROOM_DB = 0.7
AAC_RETRY_HEADROOM_DB = 1.2
CSS_WATERMARK_LETTER_SPACING_EM = _typography_utils.CSS_WATERMARK_LETTER_SPACING_EM
LIBASS_EXTERIOR_STROKE_SCALE = _typography_utils.LIBASS_EXTERIOR_STROKE_SCALE
_HEX_COLOR_RE = _typography_utils._HEX_COLOR_RE
_RGBA_COLOR_RE = _typography_utils._RGBA_COLOR_RE

_require_number = _typography_utils._require_number
_require_str = _typography_utils._require_str
css_color_to_ass = _typography_utils.css_color_to_ass


def resolve_typography_settings(typo_cfg: dict[str, Any] | None = None) -> dict[str, Any]:
    """
    Validates and normalizes typography settings from config/typography.json.
    Preserves caller-module get_typography_config, css_color_to_ass, and BASE_DIR monkeypatching.
    """
    cfg = get_typography_config() if typo_cfg is None else typo_cfg
    return _typography_utils._resolve_typography_settings_with(
        cfg,
        color_converter=css_color_to_ass,
        number_validator=_require_number,
        str_validator=_require_str,
    )


def resolve_font_file_path(
    font_family: str, font_file_rel: str | None = None, font_weight: int = 400
) -> Path:
    """Resolves the TTF/OTF asset path relative to render_orchestrator.BASE_DIR."""
    return _typography_utils._resolve_font_file_path_in_base(
        BASE_DIR, font_family, font_file_rel=font_file_rel, font_weight=font_weight
    )


_parse_ttf_cmap_format4 = _typography_utils._parse_ttf_cmap_format4


def _read_ttf_metrics(font_path: Path) -> dict[str, Any]:
    return _typography_utils._read_ttf_metrics_with(
        font_path, cmap_parser=_parse_ttf_cmap_format4
    )


def read_ttf_libass_scale_factor(font_path: Path) -> float:
    return _typography_utils._read_ttf_libass_scale_factor_with(
        font_path, metrics_reader=_read_ttf_metrics
    )


def build_ttf_text_width_measurer(font_path: Path, font_size_px: float) -> Callable[[str], float]:
    return _typography_utils._build_ttf_text_width_measurer_with(
        font_path, font_size_px, metrics_reader=_read_ttf_metrics
    )


wrap_subtitle_lines = _typography_utils.wrap_subtitle_lines


def resolve_audio_settings(audio_cfg: dict = None) -> dict:
    """
    Validates and normalizes audio mastering settings from config/audio.json.
    Preserves official output targets while computing internal AAC headroom.
    """
    cfg = get_audio_config() if audio_cfg is None else audio_cfg
    if not isinstance(cfg, dict):
        raise ValueError("audio configuration must be a JSON object")

    master = cfg.get("mastering")
    if not isinstance(master, dict):
        raise ValueError("audio.mastering configuration missing or invalid")

    sample_rate = _require_number(master, "sample_rate_hz", "audio.mastering", min_val=8000.0)
    channels = _require_number(master, "channels", "audio.mastering", min_val=1.0)
    official_tp = _require_number(master, "true_peak_limit_dbfs", "audio.mastering")

    vocal = cfg.get("vocal_chain") if isinstance(cfg.get("vocal_chain"), dict) else {}
    comp = vocal.get("compressor") if isinstance(vocal.get("compressor"), dict) else {}

    return {
        "integrated_lufs": _require_number(master, "integrated_lufs", "audio.mastering"),
        "lufs_tolerance": _require_number(master, "lufs_tolerance", "audio.mastering", min_val=0.0),
        "true_peak_limit_dbfs": official_tp,
        "internal_true_peak_dbtp": round(official_tp - AAC_TRUE_PEAK_HEADROOM_DB, 2),
        "lra_max": _require_number(master, "lra_max", "audio.mastering", min_val=0.1),
        "sample_rate_hz": int(sample_rate),
        "channels": int(channels),
        "codec": _require_str(master, "codec", "audio.mastering"),
        "bitrate": _require_str(master, "bitrate", "audio.mastering"),
        "highpass_hz": int(vocal.get("highpass_hz", 80)),
        "comp_threshold_db": float(comp.get("threshold_db", -20.0)),
        "comp_ratio": float(comp.get("ratio", 2.5)),
        "comp_attack_ms": float(comp.get("attack_ms", 20.0)),
        "comp_release_ms": float(comp.get("release_ms", 150.0)),
        "comp_makeup_db": float(comp.get("makeup_gain_db", 2.0)),
    }


def _build_pre_loudnorm_filter(audio_settings: dict) -> str:
    return (
        f"highpass=f={audio_settings['highpass_hz']},"
        f"acompressor=threshold={audio_settings['comp_threshold_db']:g}dB:"
        f"ratio={audio_settings['comp_ratio']:g}:"
        f"attack={audio_settings['comp_attack_ms']:g}:"
        f"release={audio_settings['comp_release_ms']:g}:"
        f"makeup={audio_settings['comp_makeup_db']:g}dB"
    )


def build_audio_filter_chain(
    audio_settings: dict,
    measured_loudnorm: dict = None,
    headroom_db: float = AAC_TRUE_PEAK_HEADROOM_DB
) -> str:
    """
    Builds the deterministic FFmpeg audio filter chain with internal AAC true-peak
    headroom and a true-peak limiter so decoded AAC stays <= official true_peak_limit_dbfs.
    """
    official_tp = float(audio_settings["true_peak_limit_dbfs"])
    internal_tp = round(official_tp - max(0.0, float(headroom_db)), 2)
    linear_ceiling = min(1.0, max(0.0625, round(10.0 ** (internal_tp / 20.0), 4)))

    pre_chain = _build_pre_loudnorm_filter(audio_settings)
    ln_filter = (
        f"loudnorm=I={audio_settings['integrated_lufs']}:"
        f"TP={internal_tp}:LRA={audio_settings['lra_max']}"
    )
    if measured_loudnorm:
        ln_filter += (
            f":measured_I={measured_loudnorm['input_i']}:"
            f"measured_TP={measured_loudnorm['input_tp']}:"
            f"measured_LRA={measured_loudnorm['input_lra']}:"
            f"measured_thresh={measured_loudnorm['input_thresh']}:"
            f"offset={measured_loudnorm['target_offset']}:"
            f"linear=true"
        )
    limiter = f"alimiter=limit={linear_ceiling}:attack=2:release=50:level=disabled"
    return f"{pre_chain},{ln_filter},{limiter}"


def measure_decoded_audio_ebur128(media_path: str, timeout_sec: float = AUDIO_MEASURE_TIMEOUT_SEC) -> dict:
    """
    Measures decoded audio EBU R128 integrated loudness (LUFS) and 4x oversampled
    true peak (dBTP) directly on the encoded media file.
    """
    cmd = ["ffmpeg", "-i", str(media_path), "-af", "ebur128=peak=true", "-f", "null", "-"]
    res = run_subprocess(
        cmd,
        timeout_sec=timeout_sec,
        text=True,
        runner=subprocess.run,
        logger=logger,
        context="ebur128_measure",
    )
    if res.returncode != 0:
        raise RuntimeError(f"Audio measurement failed for {media_path}: {decode_stderr_excerpt(res.stderr, 300)}")

    summary_idx = res.stderr.rfind("Summary:")
    tail = res.stderr[summary_idx:] if summary_idx >= 0 else res.stderr

    integrated_lufs = None
    lra_lu = None
    true_peak_dbtp = None
    for line in tail.splitlines():
        m_i = re.search(r"\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS\b", line)
        if m_i:
            integrated_lufs = float(m_i.group(1))
        m_lra = re.search(r"\bLRA:\s*(-?\d+(?:\.\d+)?)\s*LU\b", line)
        if m_lra:
            lra_lu = float(m_lra.group(1))
        m_pk = re.search(r"\bPeak:\s*(-?\d+(?:\.\d+)?)\s*dBFS\b", line)
        if m_pk:
            true_peak_dbtp = float(m_pk.group(1))

    if integrated_lufs is None or true_peak_dbtp is None:
        raise RuntimeError(f"Could not parse EBU R128 loudness/true-peak summary for {media_path}")
    return {
        "integrated_lufs": integrated_lufs,
        "lra_lu": lra_lu,
        "true_peak_dbtp": true_peak_dbtp,
    }


def verify_post_encode_audio_ceiling(
    media_path: str,
    max_true_peak_dbtp: float = None,
    target_lufs: float = None,
    lufs_tolerance: float = None,
    enforce_lufs_range: bool = False
) -> dict:
    """
    Validates post-encode decoded AAC output against the true-peak ceiling
    and (optionally) the integrated loudness tolerance window.
    """
    settings = resolve_audio_settings()
    tp_ceiling = float(settings["true_peak_limit_dbfs"] if max_true_peak_dbtp is None else max_true_peak_dbtp)
    lufs_target = float(settings["integrated_lufs"] if target_lufs is None else target_lufs)
    lufs_tol = float(settings["lufs_tolerance"] if lufs_tolerance is None else lufs_tolerance)

    measured = measure_decoded_audio_ebur128(media_path)
    tp_passed = measured["true_peak_dbtp"] <= tp_ceiling
    lufs_diff = abs(measured["integrated_lufs"] - lufs_target)
    lufs_passed = (lufs_diff <= lufs_tol) if enforce_lufs_range else True

    return {
        **measured,
        "true_peak_ceiling_dbtp": tp_ceiling,
        "true_peak_passed": tp_passed,
        "lufs_target": lufs_target,
        "lufs_tolerance": lufs_tol,
        "lufs_passed": lufs_passed,
        "passed": bool(tp_passed and lufs_passed),
    }


def build_audio_output_args(audio_settings: dict) -> list:
    """Builds the FFmpeg audio codec, bitrate, sample rate, and channel arguments."""
    return [
        "-c:a", audio_settings["codec"],
        "-b:a", audio_settings["bitrate"],
        "-ar", str(audio_settings["sample_rate_hz"]),
        "-ac", str(audio_settings["channels"]),
    ]

def load_json(rel_path: str) -> dict[str, Any]:
    return _config_loader.load_json(rel_path, base_dir=BASE_DIR)

def get_layout_config() -> dict[str, Any]:
    return load_json("config/layout.json")

def get_typography_config() -> dict[str, Any]:
    return load_json("config/typography.json")

def get_audio_config() -> dict[str, Any]:
    return load_json("config/audio.json")

def probe_hardware_encoder(preference: str = "auto") -> str:
    """
    Checks if Intel QSV hardware encoding is supported in current environment.
    Falls back to libx264 if h264_qsv is not functional or preference is 'cpu'.
    """
    if preference == "cpu":
        return "libx264"
    if preference == "qsv":
        return "h264_qsv"

    test_cmd = [
        "ffmpeg", "-v", "error",
        "-f", "lavfi", "-i", "color=c=black:s=192x192:d=0.2",
        "-c:v", "h264_qsv",
        "-f", "null", "-"
    ]
    try:
        res = run_subprocess(
            test_cmd,
            timeout_sec=QSV_PROBE_TIMEOUT_SEC,
            text=False,
            runner=subprocess.run,
            logger=logger,
            context="probe_h264_qsv",
        )
        if res.returncode == 0:
            return "h264_qsv"
        logger.warning(
            "h264_qsv probe exited rc=%s (%s); falling back to libx264",
            res.returncode,
            decode_stderr_excerpt(res.stderr, 200),
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.warning("h264_qsv probe failed (%s); falling back to libx264", exc)
    return "libx264"

chunk_speech_to_subtitle_cards = _typography_utils.chunk_speech_to_subtitle_cards


def resolve_subtitle_cards(
    candidate: dict[str, Any], trim_start: float, trim_end: float, fps: int = 60
) -> list[dict[str, Any]]:
    return _typography_utils._resolve_subtitle_cards_with(
        candidate, trim_start, trim_end, fps=fps, chunker=chunk_speech_to_subtitle_cards
    )

def build_audio_master_command(
    source_path: str,
    trim_start: float,
    duration: float,
    out_audio_path: str,
    audio_settings: dict = None,
    measured_loudnorm: dict = None,
    headroom_db: float = AAC_TRUE_PEAK_HEADROOM_DB,
    sfx_times_sec: list = None,
) -> list:
    """Builds the FFmpeg command for mastering candidate audio from config/audio.json.

    With Mode 1 SFX pop times, switches to a filter_complex graph that mixes
    synthesized pops under the voice before loudnorm/limiter, in the same
    single encode pass (no extra mastering pass)."""
    settings = resolve_audio_settings() if audio_settings is None else audio_settings
    sfx_chain = build_sfx_pop_chain(
        sfx_times_sec or [], duration, sample_rate=int(settings["sample_rate_hz"])
    )
    if sfx_chain:
        pre_chain = _build_pre_loudnorm_filter(settings)
        official_tp = float(settings["true_peak_limit_dbfs"])
        internal_tp = round(official_tp - max(0.0, float(headroom_db)), 2)
        linear_ceiling = min(1.0, max(0.0625, round(10.0 ** (internal_tp / 20.0), 4)))
        ln_filter = (
            f"loudnorm=I={settings['integrated_lufs']}:"
            f"TP={internal_tp}:LRA={settings['lra_max']}"
        )
        if measured_loudnorm:
            ln_filter += (
                f":measured_I={measured_loudnorm['input_i']}:"
                f"measured_TP={measured_loudnorm['input_tp']}:"
                f"measured_LRA={measured_loudnorm['input_lra']}:"
                f"measured_thresh={measured_loudnorm['input_thresh']}:"
                f"offset={measured_loudnorm['target_offset']}:linear=true"
            )
        limiter = f"alimiter=limit={linear_ceiling}:attack=2:release=50:level=disabled"
        filter_complex = (
            f"[0:a]aresample={int(settings['sample_rate_hz'])},"
            f"aformat=sample_fmts=fltp:channel_layouts=stereo,{pre_chain}[clean_voice];"
            f"{sfx_chain}"
            f"[clean_voice][sfx_pops]amix=inputs=2:duration=first:normalize=0[mixed];"
            f"[mixed]{ln_filter},{limiter}[master_out]"
        )
        return [
            "ffmpeg", "-y",
            "-ss", str(trim_start),
            "-t", str(duration),
            "-i", source_path,
            "-filter_complex", filter_complex,
            "-map", "[master_out]",
            *build_audio_output_args(settings),
            "-vn",
            out_audio_path,
        ]
    audio_filter = build_audio_filter_chain(
        settings,
        measured_loudnorm=measured_loudnorm,
        headroom_db=headroom_db,
    )
    cmd = [
        "ffmpeg", "-y",
        "-ss", str(trim_start),
        "-t", str(duration),
        "-i", source_path,
        "-af", audio_filter,
        *build_audio_output_args(settings),
        "-vn",
        out_audio_path,
    ]
    return cmd


def _measure_source_loudnorm_stats(
    source_path: str,
    trim_start: float,
    duration: float,
    audio_settings: dict,
    internal_tp: float,
    sfx_times_sec: list = None,
) -> dict | None:
    pre_chain = _build_pre_loudnorm_filter(audio_settings)
    ln = (
        f"loudnorm=I={audio_settings['integrated_lufs']}:"
        f"TP={internal_tp}:LRA={audio_settings['lra_max']}:print_format=json"
    )
    sfx_chain = build_sfx_pop_chain(
        sfx_times_sec or [], duration, sample_rate=int(audio_settings["sample_rate_hz"])
    )
    if sfx_chain:
        # Measure the same mix the final encode produces (voice + pops).
        pass1_graph = (
            f"[0:a]aresample={int(audio_settings['sample_rate_hz'])},"
            f"aformat=sample_fmts=fltp:channel_layouts=stereo,{pre_chain}[clean_voice];"
            f"{sfx_chain}"
            f"[clean_voice][sfx_pops]amix=inputs=2:duration=first:normalize=0,{ln}"
        )
        cmd = [
            "ffmpeg", "-ss", str(trim_start), "-t", str(duration),
            "-i", source_path, "-filter_complex", pass1_graph, "-vn", "-f", "null", "-",
        ]
    else:
        cmd = [
            "ffmpeg", "-ss", str(trim_start), "-t", str(duration),
            "-i", source_path, "-af", f"{pre_chain},{ln}", "-vn", "-f", "null", "-",
        ]
    timeout_sec = compute_media_timeout_sec(duration, multiplier=3.0, minimum=AUDIO_MEASURE_TIMEOUT_SEC)
    try:
        res = run_subprocess(
            cmd,
            timeout_sec=timeout_sec,
            text=True,
            runner=subprocess.run,
            logger=logger,
            context="loudnorm_pass1_voice",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.warning("Voice loudnorm pass-1 failed (%s); using single-pass defaults", exc)
        return None
    if res.returncode != 0:
        logger.warning("Voice loudnorm pass-1 returned rc=%s: %s", res.returncode, decode_stderr_excerpt(res.stderr, 200))
        return None
    matches = re.findall(r"\{[^{}]*\"input_i\"[^{}]*\}", res.stderr)
    if not matches:
        return None
    try:
        parsed = json.loads(matches[-1])
        required = ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset")
        if all(k in parsed and parsed[k] not in ("-inf", "inf", None) for k in required):
            return parsed
    except (json.JSONDecodeError, TypeError, ValueError) as exc:
        logger.warning("Malformed loudnorm JSON from FFmpeg voice pass-1: %s", exc)
    return None


def build_audio_master_bgm_command(
    source_path: str,
    trim_start: float,
    duration: float,
    out_audio_path: str,
    bgm_path: str,
    bgm_duration_sec: float = None,
    bgm_gain_db: float = -18.0,
    audio_settings: dict = None,
    bgm_cfg: dict = None,
    measured_loudnorm: dict = None,
    headroom_db: float = AAC_TRUE_PEAK_HEADROOM_DB,
    sfx_times_sec: list = None,
) -> list:
    """Builds FFmpeg two-input command mixing gameplay audio + sidechain-ducked BGM."""
    settings = resolve_audio_settings() if audio_settings is None else audio_settings
    cfg_bgm = (get_audio_config().get("bgm_mixing") or {}) if bgm_cfg is None else bgm_cfg
    pre_chain = _build_pre_loudnorm_filter(settings)
    filter_complex = build_bgm_sidechain_mix_filter(
        voice_pre_filter=pre_chain,
        duration_sec=duration,
        audio_settings=settings,
        bgm_cfg=cfg_bgm,
        bgm_gain_db=bgm_gain_db,
        measured_loudnorm=measured_loudnorm,
        headroom_db=headroom_db,
        voice_input_idx=0,
        bgm_input_idx=1,
        sfx_times_sec=sfx_times_sec,
    )
    bgm_inputs = build_bgm_input_args(bgm_path, duration, bgm_duration_sec=bgm_duration_sec)
    return [
        "ffmpeg", "-y",
        "-ss", str(trim_start),
        "-t", str(duration),
        "-i", source_path,
        *bgm_inputs,
        "-filter_complex", filter_complex,
        "-map", "[master_out]",
        *build_audio_output_args(settings),
        "-vn",
        out_audio_path,
    ]


def _measure_bgm_mix_loudnorm_stats(
    source_path: str,
    trim_start: float,
    duration: float,
    bgm_path: str,
    bgm_duration_sec: float,
    bgm_gain_db: float,
    audio_settings: dict,
    bgm_cfg: dict,
    internal_tp: float,
    sfx_times_sec: list = None,
) -> dict | None:
    pre_chain = _build_pre_loudnorm_filter(audio_settings)
    attack_ms = float(bgm_cfg.get("ducking_attack_ms", 50))
    release_ms = float(bgm_cfg.get("ducking_release_ms", 450))
    sr = int(audio_settings.get("sample_rate_hz", 48000))
    dur = max(0.5, float(duration))
    fin = min(0.5, dur * 0.2)
    fout = min(0.8, dur * 0.25)
    fout_start = max(0.0, dur - fout)

    pass1_graph = (
        f"[0:a]aresample={sr},aformat=sample_fmts=fltp:channel_layouts=stereo,{pre_chain},asplit=2[clean_voice][sc_voice];"
        f"[1:a]aresample={sr},aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:{dur:.3f},asetpts=PTS-STARTPTS,"
        f"highpass=f=70,lowpass=f=14000,afade=t=in:st=0:d={fin:.3f},afade=t=out:st={fout_start:.3f}:d={fout:.3f},"
        f"volume={bgm_gain_db:.2f}dB[base_bgm];"
        f"[base_bgm][sc_voice]sidechaincompress=threshold=0.05:ratio=4:attack={attack_ms:g}:release={release_ms:g}:knee=2.828[ducked_bgm];"
    )
    sfx_chain = build_sfx_pop_chain(sfx_times_sec or [], dur, sample_rate=sr)
    if sfx_chain:
        pass1_graph += (
            sfx_chain
            + f"[clean_voice][ducked_bgm][sfx_pops]amix=inputs=3:duration=first:normalize=0,"
            f"loudnorm=I={audio_settings['integrated_lufs']}:TP={internal_tp}:LRA={audio_settings['lra_max']}:print_format=json"
        )
    else:
        pass1_graph += (
            f"[clean_voice][ducked_bgm]amix=inputs=2:duration=first:normalize=0,"
            f"loudnorm=I={audio_settings['integrated_lufs']}:TP={internal_tp}:LRA={audio_settings['lra_max']}:print_format=json"
        )
    bgm_inputs = build_bgm_input_args(bgm_path, duration, bgm_duration_sec=bgm_duration_sec)
    cmd = [
        "ffmpeg", "-ss", str(trim_start), "-t", str(duration), "-i", source_path,
        *bgm_inputs,
        "-filter_complex", pass1_graph, "-vn", "-f", "null", "-",
    ]
    timeout_sec = compute_media_timeout_sec(duration, multiplier=4.0, minimum=AUDIO_MEASURE_TIMEOUT_SEC)
    try:
        res = run_subprocess(
            cmd,
            timeout_sec=timeout_sec,
            text=True,
            runner=subprocess.run,
            logger=logger,
            context="loudnorm_pass1_bgm",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.warning("BGM loudnorm pass-1 failed (%s); using single-pass defaults", exc)
        return None
    if res.returncode != 0:
        logger.warning("BGM loudnorm pass-1 returned rc=%s: %s", res.returncode, decode_stderr_excerpt(res.stderr, 200))
        return None
    matches = re.findall(r"\{[^{}]*\"input_i\"[^{}]*\}", res.stderr)
    if not matches:
        return None
    try:
        parsed = json.loads(matches[-1])
        required = ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset")
        if all(k in parsed and parsed[k] not in ("-inf", "inf", None) for k in required):
            return parsed
    except (json.JSONDecodeError, TypeError, ValueError) as exc:
        logger.warning("Malformed loudnorm JSON from FFmpeg BGM pass-1: %s", exc)
    return None


def master_candidate_audio(
    source_path: str,
    trim_start: float,
    duration: float,
    out_audio_path: str,
    bgm_path: str = None,
    sfx_times_sec: list = None,
) -> bool:
    """
    Applies two-pass audio mastering conforming to config/audio.json with internal
    AAC headroom and post-encode decoded true-peak verification (<= -2.5 dBTP).
    When bgm_path is supplied, validates the BGM asset and mixes it with
    speech-triggered sidechain ducking and clean fade-in/fade-out.
    """
    settings = resolve_audio_settings()
    official_tp = float(settings["true_peak_limit_dbfs"])

    if bgm_path:
        bgm_meta = validate_bgm_asset(bgm_path)
        bgm_cfg = get_audio_config().get("bgm_mixing") or {}
        voice_lufs = measure_integrated_lufs(source_path, trim_start=trim_start, duration=duration)
        bgm_lufs = measure_integrated_lufs(
            bgm_meta["file_path"],
            trim_start=0.0,
            duration=min(duration, float(bgm_meta["duration_sec"])),
        )
        bgm_gain_db = compute_bgm_gain_db(voice_lufs, bgm_lufs, baseline_relative_db=-14.0)

        for headroom_db in (AAC_TRUE_PEAK_HEADROOM_DB, AAC_RETRY_HEADROOM_DB):
            internal_tp = round(official_tp - headroom_db, 2)
            measured = _measure_bgm_mix_loudnorm_stats(
                source_path,
                trim_start,
                duration,
                bgm_meta["file_path"],
                float(bgm_meta["duration_sec"]),
                bgm_gain_db,
                settings,
                bgm_cfg,
                internal_tp,
                sfx_times_sec=sfx_times_sec,
            )
            cmd = build_audio_master_bgm_command(
                source_path,
                trim_start,
                duration,
                out_audio_path,
                bgm_path=bgm_meta["file_path"],
                bgm_duration_sec=float(bgm_meta["duration_sec"]),
                bgm_gain_db=bgm_gain_db,
                audio_settings=settings,
                bgm_cfg=bgm_cfg,
                measured_loudnorm=measured,
                headroom_db=headroom_db,
                sfx_times_sec=sfx_times_sec,
            )
            audio_timeout = compute_media_timeout_sec(duration, multiplier=6.0, minimum=120.0)
            try:
                res = run_subprocess(
                    cmd,
                    timeout_sec=audio_timeout,
                    text=False,
                    runner=subprocess.run,
                    logger=logger,
                    context="audio_master_bgm",
                )
            except (subprocess.TimeoutExpired, OSError) as exc:
                logger.error("BGM audio mastering failed/timed out: %s", exc)
                if Path(out_audio_path).exists():
                    try:
                        Path(out_audio_path).unlink()
                    except OSError as unlink_exc:
                        logger.warning("Could not remove partial BGM audio %s: %s", out_audio_path, unlink_exc)
                return False
            if res.returncode != 0:
                logger.error("BGM audio mastering failed (rc=%s): %s", res.returncode, decode_stderr_excerpt(res.stderr, 300))
                return False
            post = verify_post_encode_audio_ceiling(out_audio_path, max_true_peak_dbtp=official_tp)
            if post["true_peak_passed"]:
                return True
        return False

    for headroom_db in (AAC_TRUE_PEAK_HEADROOM_DB, AAC_RETRY_HEADROOM_DB):
        internal_tp = round(official_tp - headroom_db, 2)
        measured = _measure_source_loudnorm_stats(source_path, trim_start, duration, settings, internal_tp, sfx_times_sec=sfx_times_sec)
        cmd = build_audio_master_command(
            source_path,
            trim_start,
            duration,
            out_audio_path,
            audio_settings=settings,
            measured_loudnorm=measured,
            headroom_db=headroom_db,
            sfx_times_sec=sfx_times_sec,
        )
        audio_timeout = compute_media_timeout_sec(duration, multiplier=6.0, minimum=120.0)
        try:
            res = run_subprocess(
                cmd,
                timeout_sec=audio_timeout,
                text=False,
                runner=subprocess.run,
                logger=logger,
                context="audio_master_voice",
            )
        except (subprocess.TimeoutExpired, OSError) as exc:
            logger.error("Voice audio mastering failed/timed out: %s", exc)
            if Path(out_audio_path).exists():
                try:
                    Path(out_audio_path).unlink()
                except OSError as unlink_exc:
                    logger.warning("Could not remove partial voice audio %s: %s", out_audio_path, unlink_exc)
            return False
        if res.returncode != 0:
            logger.error("Voice audio mastering failed (rc=%s): %s", res.returncode, decode_stderr_excerpt(res.stderr, 300))
            return False
        post = verify_post_encode_audio_ceiling(out_audio_path, max_true_peak_dbtp=official_tp)
        if post["true_peak_passed"]:
            return True

    return False

def build_ass_filter_arg(ass_path: str) -> str:
    """Builds the FFmpeg libass filter argument using repo assets/fonts when present."""
    escaped_ass = str(Path(ass_path).resolve()).replace("\\", "/").replace(":", "\\:")
    fonts_dir = (BASE_DIR / "assets/fonts").resolve()
    if fonts_dir.exists():
        escaped_fonts = str(fonts_dir).replace("\\", "/").replace(":", "\\:")
        return f"ass='{escaped_ass}':fontsdir='{escaped_fonts}'"
    return f"ass='{escaped_ass}'"


# Mode 1 (improved dialogue) video bumbu defaults; config/layout.json
# mode1_bumbu overrides. Every value changes the generated filtergraph.
MODE1_VIDEO_BUMBU_DEFAULTS = {
    "push_in_total": 0.05,
    "punch_zoom": 0.045,
    "hook_punch_zoom": 0.06,
    "punch_decay_sec": 0.22,
    "hook_punch_decay_sec": 0.18,
    "max_beat_punches": 6,
    "grade_contrast": 1.04,
    "grade_saturation": 1.08,
    "grade_brightness": 0.01,
    "vignette_angle_rad": 0.40,
    "push_in_scale_flags": "bicubic",
}


def resolve_mode1_video_bumbu(layout: dict = None) -> dict:
    cfg = get_layout_config() if layout is None else layout
    raw = cfg.get("mode1_bumbu") if isinstance(cfg, dict) else None
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ValueError("layout.mode1_bumbu configuration must be a JSON object")
    merged = {**MODE1_VIDEO_BUMBU_DEFAULTS, **raw}
    out = {}
    for key in MODE1_VIDEO_BUMBU_DEFAULTS:
        if key == "push_in_scale_flags":
            flags = str(merged[key]).strip()
            if flags not in ("bicubic", "bilinear", "fast_bilinear", "lanczos", "spline"):
                raise ValueError(f"layout.mode1_bumbu.push_in_scale_flags unsupported: {flags!r}")
            out[key] = flags
        elif key == "max_beat_punches":
            out[key] = max(0, min(12, int(merged[key])))
        else:
            out[key] = float(merged[key])
    if not 0.0 <= out["push_in_total"] <= 0.25:
        raise ValueError("layout.mode1_bumbu.push_in_total must be in [0, 0.25]")
    if out["punch_decay_sec"] <= 0 or out["hook_punch_decay_sec"] <= 0:
        raise ValueError("layout.mode1_bumbu punch decay values must be positive")
    return out


def build_mode1_zoom_expression(
    duration_sec: float,
    beat_times_sec: list = None,
    hook_window_sec: float = 0.0,
    bumbu: dict = None,
) -> str:
    """
    FFmpeg expression for center-band zoom factor z(t): a slow push-in across
    the whole clip, a quick punch at the hook-to-dialogue transition, and
    decaying punch-ins on dialogue beats. Commas are escaped for filtergraph
    embedding. Beat count is capped so expression cost stays bounded.
    """
    cfg = resolve_mode1_video_bumbu() if bumbu is None else bumbu
    dur = max(0.1, float(duration_sec or 0.1))
    terms = [f"1+{cfg['push_in_total']:g}*min(t/{dur:g}\\,1)"]
    if hook_window_sec and hook_window_sec > 0 and cfg["hook_punch_zoom"] > 0:
        terms.append(
            f"{cfg['hook_punch_zoom']:g}*exp(-max(t-{hook_window_sec:g}\\,0)"
            f"/{cfg['hook_punch_decay_sec']:g})*gt(t\\,{hook_window_sec:g})"
        )
    beats = sorted({round(float(b), 3) for b in (beat_times_sec or []) if 0.0 < float(b) < dur})
    # Keep the earliest beats when capping: dialogue restarts cluster early in
    # short clips and later punches read as noise once the push-in has landed.
    for beat in beats[: cfg["max_beat_punches"]]:
        if cfg["punch_zoom"] > 0:
            terms.append(
                f"{cfg['punch_zoom']:g}*exp(-max(t-{beat:g}\\,0)"
                f"/{cfg['punch_decay_sec']:g})*gt(t\\,{beat:g})"
            )
    return "+".join(terms)


def build_base_filter_graph(
    x_offset_pct: float,
    ass_path: str = None,
    out_label: str = "base_video",
    duration_sec: float = None,
    beat_times_sec: list = None,
    hook_window_sec: float = 0.0,
    layout: dict = None,
) -> str:
    """
    Builds the 1080x1920 3-band layout FFmpeg filter_complex graph from config/layout.json.
    Optionally chains libass subtitle and watermark compositing in the same filter graph.

    Mode 1 bumbu rides in this same single pass (no extra encode): the center
    band gets a slow push-in plus beat/hook punch-ins via a time-varying
    scale expression feeding a fixed crop, then a light grade and vignette.
    Grade/vignette sit on the center band before overlay so subtitles and
    watermark (ASS, after overlay) stay ungraded and QA geometry is unchanged.
    """
    layout_cfg = get_layout_config() if layout is None else layout
    canvas = layout_cfg.get("canvas", {})
    bands = layout_cfg.get("bands", {})
    top_blur = bands.get("top_blur", {})
    center_sharp = bands.get("center_sharp", {})

    blur_sigma = top_blur.get("blur_sigma", 12)
    brightness_offset = top_blur.get("brightness_offset", -0.02)
    bg_blur_filter = f"gblur=sigma={blur_sigma},eq=brightness={brightness_offset}"

    center_h = center_sharp.get("height", 1000)
    center_w = center_sharp.get("width", 1080)
    overlay_y = center_sharp.get("y_start", 460)

    clamp_offset = max(0.0, min(1.0, float(x_offset_pct)))
    bumbu = resolve_mode1_video_bumbu(layout_cfg)
    zoom_expr = build_mode1_zoom_expression(
        duration_sec or 30.0,
        beat_times_sec=beat_times_sec,
        hook_window_sec=hook_window_sec,
        bumbu=bumbu,
    )
    # scale eval=frame re-evaluates dimensions per frame from t; crop then
    # takes the fixed center window, x honoring the candidate crop offset and
    # y centered so punch-ins zoom toward frame center.
    center_chain = (
        f"scale=w='ceil(iw*{center_h}/ih*({zoom_expr})/2)*2'"
        f":h='ceil({center_h}*({zoom_expr})/2)*2'"
        f":eval=frame:flags={bumbu['push_in_scale_flags']},"
        f"crop={center_w}:{center_h}:x='(in_w-{center_w})*{clamp_offset:.4f}':y='(in_h-{center_h})/2',"
        f"eq=contrast={bumbu['grade_contrast']:g}:saturation={bumbu['grade_saturation']:g}"
        f":brightness={bumbu['grade_brightness']:g},"
        f"vignette=angle={bumbu['vignette_angle_rad']:g}"
    )

    overlay_tail = f",{build_ass_filter_arg(ass_path)}" if ass_path else ""

    return (
        f"[0:v]split=2[raw_main][raw_bg];"
        f"[raw_bg]scale={canvas.get('width', 1080)}:{canvas.get('height', 1920)}:force_original_aspect_ratio=increase,"
        f"crop={canvas.get('width', 1080)}:{canvas.get('height', 1920)},{bg_blur_filter}[bg_blur];"
        f"[raw_main]{center_chain}[center_gameplay];"
        f"[bg_blur][center_gameplay]overlay=0:{overlay_y}{overlay_tail}[{out_label}]"
    )


def build_video_encode_args(encoder: str, quality_mode: str = "icq") -> list:
    """Returns FFmpeg video encoder arguments for h264_qsv or software libx264."""
    if encoder == "h264_qsv":
        if quality_mode == "vbr16m":
            return [
                "-c:v", "h264_qsv",
                "-b:v", "16M",
                "-maxrate", "20M",
                "-bufsize", "30M",
                "-pix_fmt", "nv12",
            ]
        return [
            "-c:v", "h264_qsv",
            "-preset", "veryfast",
            "-global_quality", "21",
            "-pix_fmt", "nv12",
        ]
    return [
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "18",
        "-pix_fmt", "yuv420p",
    ]


def _run_ffmpeg_video_with_fallback(
    build_cmd_fn,
    out_path: str,
    encoder: str = "h264_qsv",
    fallback_allowed: bool = True,
    timeout_sec: float = 300.0,
) -> tuple[bool, str]:
    """
    Runs an FFmpeg encode command and falls back explicitly from h264_qsv to libx264 on error.
    Removes any partial output file produced by a failed encode attempt before retrying or failing.
    """
    cmd = build_cmd_fn(encoder)
    out_file = Path(out_path)
    err_msg = ""
    try:
        res = run_subprocess(
            cmd,
            timeout_sec=timeout_sec,
            text=False,
            runner=subprocess.run,
            logger=logger,
            context=f"ffmpeg_encode_{encoder}",
        )
        if res.returncode == 0 and out_file.exists() and out_file.stat().st_size > 0:
            return True, encoder
        err_msg = decode_stderr_excerpt(res.stderr, 300)
        logger.warning("FFmpeg %s encode failed (rc=%s): %s", encoder, res.returncode, err_msg)
    except (subprocess.TimeoutExpired, OSError) as exc:
        err_msg = str(exc)[:300]
        logger.error("FFmpeg %s execution failed/timed out: %s", encoder, err_msg)

    if out_file.exists():
        try:
            out_file.unlink()
        except OSError as unlink_exc:
            logger.warning("Could not remove partial encode artifact %s: %s", out_file, unlink_exc)

    if encoder == "h264_qsv" and fallback_allowed:
        print(json.dumps({
            "event": "encoder_fallback",
            "from": "h264_qsv",
            "to": "libx264",
            "reason": err_msg,
        }), flush=True)
        return _run_ffmpeg_video_with_fallback(
            build_cmd_fn,
            out_path,
            encoder="libx264",
            fallback_allowed=False,
            timeout_sec=timeout_sec,
        )

    return False, encoder


def render_qsv_base_video(
    source_path: str,
    trim_start: float,
    duration: float,
    x_offset_pct: float,
    out_video_path: str,
    encoder: str = "h264_qsv",
    fallback_allowed: bool = True,
    beat_times_sec: list = None,
    hook_window_sec: float = 0.0,
) -> tuple[bool, str]:
    """
    Renders the 1080x1920 60fps 3-band layout using hardware acceleration:
    - Top blur band: 460px (gblur sigma 12, brightness -0.02)
    - Center sharp gameplay: 1000px height at Y: 460 with custom X crop offset
    - Bottom blur band: 460px (gblur sigma 12, brightness -0.02)
    Returns (success, actual_encoder_used).
    """
    filter_graph = build_base_filter_graph(
        x_offset_pct,
        ass_path=None,
        out_label="base_video",
        duration_sec=duration,
        beat_times_sec=beat_times_sec,
        hook_window_sec=hook_window_sec,
    )

    def build_cmd(active_encoder: str) -> list:
        return [
            "ffmpeg", "-y",
            "-ss", str(trim_start),
            "-t", str(duration),
            "-i", source_path,
            "-filter_complex", filter_graph,
            "-map", "[base_video]",
            "-r", "60",
            "-an",
            *build_video_encode_args(active_encoder, quality_mode="vbr16m"),
            out_video_path,
        ]

    return _run_ffmpeg_video_with_fallback(
        build_cmd,
        out_video_path,
        encoder=encoder,
        fallback_allowed=fallback_allowed,
        timeout_sec=compute_media_timeout_sec(duration, multiplier=10.0, minimum=240.0),
    )

def build_remotion_props(
    base_video_filename: str,
    duration_sec: float,
    subtitles: list,
    watermark_text: str = None,
    typo_cfg: dict = None
) -> dict:
    """
    Builds Remotion composition props using config/typography.json as the
    authoritative Single Source of Truth (no conflicting hardcoded overrides).
    """
    typo = resolve_typography_settings(typo_cfg)
    sub = typo["subtitles"]
    wm = typo["watermark"]
    duration_frames = max(1, int(round(duration_sec * 60)))

    return {
        "sourceVideoSrc": base_video_filename,
        "precomposited": True,
        "durationInSeconds": duration_sec,
        "durationInFrames": duration_frames,
        "subtitles": subtitles,
        "watermarkText": watermark_text if watermark_text is not None else wm["text"],
        "typographyOverrides": {
            "watermarkFontSize": wm["font_size_px"],
            "watermarkOpacity": wm["opacity"],
            "watermarkShadow": wm["shadow_enabled"],
            "subtitleFontSize": sub["font_size_px"],
            "subtitleStrokeWidth": sub["stroke_width_px"],
            "subtitleShadow": sub["shadow"]["enabled"],
        },
    }


def render_typography_remotion(
    base_video_filename: str,
    duration_sec: float,
    subtitles: list,
    out_video_path: str,
    props_json_path: str,
    watermark_text: str = None
) -> bool:
    """
    Renders typography overlay via Remotion React compositor using config/typography.json.
    """
    props = build_remotion_props(
        base_video_filename=base_video_filename,
        duration_sec=duration_sec,
        subtitles=subtitles,
        watermark_text=watermark_text,
    )
    duration_frames = props["durationInFrames"]
    with open(props_json_path, "w", encoding="utf-8") as f:
        json.dump(props, f, indent=2)

    npx_name = "npx.cmd" if sys.platform == "win32" else "npx"
    npx_cmd = shutil.which(npx_name) or npx_name
    rel_props_path = os.path.relpath(props_json_path, str(BASE_DIR)).replace("\\", "/")
    cmd = [
        npx_cmd, "remotion", "render",
        "src/index.ts", "SideVideo",
        out_video_path,
        f"--props={rel_props_path}",
        f"--frames=0-{duration_frames - 1}",
        "--concurrency=4"
    ]

    remotion_timeout = compute_media_timeout_sec(duration_sec, multiplier=25.0, minimum=600.0, overhead=120.0)
    try:
        res = run_subprocess(
            cmd,
            cwd=str(BASE_DIR),
            timeout_sec=remotion_timeout,
            text=False,
            runner=subprocess.run,
            logger=logger,
            context="remotion_render",
        )
        if res.returncode != 0:
            logger.warning("Remotion render failed (rc=%s): %s", res.returncode, decode_stderr_excerpt(res.stderr, 300))
            return False
        return True
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.error("Remotion execution failed/timed out: %s", exc)
        return False

def create_ass_subtitle_file(
    subtitles: list[dict[str, Any]],
    watermark_text: str | None,
    duration_sec: float,
    ass_path: str,
    hook_text: str | None = None,
    hook_duration_sec: float = _typography_utils.TECH_01_HOOK_WINDOW_SEC,
    bumbu_plan: dict | None = None,
) -> None:
    """
    Generates an Advanced SubStation Alpha (.ass) subtitle file derived directly
    from config/layout.json, config/typography.json, and binary TTF ascent/descent metrics.
    """
    layout = get_layout_config()
    typo = resolve_typography_settings()
    _typography_utils._render_ass_document(
        subtitles,
        watermark_text,
        duration_sec,
        ass_path,
        layout=layout,
        typo=typo,
        hook_text=hook_text,
        hook_duration_sec=hook_duration_sec,
        bumbu_plan=bumbu_plan,
        font_resolver=resolve_font_file_path,
        scale_reader=read_ttf_libass_scale_factor,
        color_converter=css_color_to_ass,
        width_measurer_factory=build_ttf_text_width_measurer,
        line_wrapper=wrap_subtitle_lines,
    )

def render_typography_ffmpeg_ass_ex(
    base_video_path: str,
    ass_path: str,
    out_video_path: str,
    encoder: str = "h264_qsv",
    fallback_allowed: bool = True,
    duration_sec: float = 60.0,
) -> tuple[bool, str]:
    """
    Renders typography onto base video via FFmpeg libass using h264_qsv with explicit
    software libx264 fallback. Returns (success, actual_encoder_used).
    """
    vf_arg = build_ass_filter_arg(ass_path)

    def build_cmd(active_encoder: str) -> list:
        return [
            "ffmpeg", "-y",
            "-i", base_video_path,
            "-vf", vf_arg,
            *build_video_encode_args(active_encoder, quality_mode="icq"),
            "-an",
            out_video_path,
        ]

    return _run_ffmpeg_video_with_fallback(
        build_cmd,
        out_video_path,
        encoder=encoder,
        fallback_allowed=fallback_allowed,
        timeout_sec=compute_media_timeout_sec(duration_sec, multiplier=10.0, minimum=240.0),
    )


def render_typography_ffmpeg_ass(
    base_video_path: str,
    ass_path: str,
    out_video_path: str
) -> bool:
    """
    Renders typography onto base video directly via FFmpeg libass filter.
    Uses repo assets/fonts so Bungee Regular and Montserrat Bold resolve deterministically.
    """
    ok, _ = render_typography_ffmpeg_ass_ex(
        base_video_path,
        ass_path,
        out_video_path,
        encoder="h264_qsv",
        fallback_allowed=True,
    )
    return ok


def render_fused_qsv_ass(
    source_path: str,
    trim_start: float,
    duration: float,
    x_offset_pct: float,
    ass_path: str,
    audio_path: str,
    final_out_path: str,
    encoder: str = "h264_qsv",
    fallback_allowed: bool = True,
    beat_times_sec: list = None,
    hook_window_sec: float = 0.0,
) -> tuple[bool, str]:
    """
    Single-pass FFmpeg fused pipeline: 3-band layout + libass subtitles + hardware QSV
    encoding (with explicit libx264 fallback) + AAC stream copy and faststart muxing.
    Writes via an atomic temp MP4 in the destination directory and promotes only on success.
    """
    filter_graph = build_base_filter_graph(
        x_offset_pct,
        ass_path=ass_path,
        out_label="out_v",
        duration_sec=duration,
        beat_times_sec=beat_times_sec,
        hook_window_sec=hook_window_sec,
    )
    final_path = Path(final_out_path)
    tmp_out_path = str(final_path.with_name(f".{final_path.stem}.{uuid.uuid4().hex[:8]}.tmp.mp4"))

    def build_cmd(active_encoder: str) -> list:
        return [
            "ffmpeg", "-y",
            "-ss", str(trim_start),
            "-t", str(duration),
            "-i", source_path,
            "-i", audio_path,
            "-filter_complex", filter_graph,
            "-map", "[out_v]",
            "-map", "1:a:0",
            "-r", "60",
            *build_video_encode_args(active_encoder, quality_mode="icq"),
            "-c:a", "copy",
            "-movflags", "+faststart",
            tmp_out_path,
        ]

    render_timeout = compute_media_timeout_sec(duration, multiplier=12.0, minimum=300.0)
    try:
        ok, actual_encoder = _run_ffmpeg_video_with_fallback(
            build_cmd,
            tmp_out_path,
            encoder=encoder,
            fallback_allowed=fallback_allowed,
            timeout_sec=render_timeout,
        )
        if not ok:
            return False, actual_encoder
        os.replace(tmp_out_path, final_out_path)
        return True, actual_encoder
    finally:
        tmp_file = Path(tmp_out_path)
        if tmp_file.exists():
            try:
                tmp_file.unlink()
            except OSError as unlink_exc:
                logger.warning("Could not remove temp fused artifact %s: %s", tmp_file, unlink_exc)

def multiplex_audio_and_video(
    video_path: str,
    audio_path: str,
    final_out_path: str,
    duration_sec: float = 60.0,
) -> bool:
    """
    Multiplexes mastered video and audio into production container:
    - H.264 High Profile video
    - Stereo AAC audio (normalized -16 LUFS)
    - Faststart flag enabled for smooth web playback
    """
    cmd = [
        "ffmpeg", "-y",
        "-i", video_path,
        "-i", audio_path,
        "-c:v", "copy",
        "-c:a", "copy",
        "-map", "0:v:0",
        "-map", "1:a:0",
        "-movflags", "+faststart",
        final_out_path
    ]
    mux_timeout = compute_media_timeout_sec(duration_sec, multiplier=4.0, minimum=120.0)
    try:
        res = run_subprocess(
            cmd,
            timeout_sec=mux_timeout,
            text=False,
            runner=subprocess.run,
            logger=logger,
            context="ffmpeg_mux",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.error("Multiplex failed/timed out for %s: %s", final_out_path, exc)
        out_file = Path(final_out_path)
        if out_file.exists():
            try:
                out_file.unlink()
            except OSError as unlink_exc:
                logger.warning("Could not remove partial mux output %s: %s", out_file, unlink_exc)
        return False
    if res.returncode != 0:
        logger.error("Multiplex exited rc=%s for %s: %s", res.returncode, final_out_path, decode_stderr_excerpt(res.stderr, 300))
        return False
    return True

def resolve_qa_subtitle_payload(
    candidate: dict,
    rendered_subtitle_cards: list,
    job_id: str,
    output_path: str,
    trim_start: float,
    trim_end: float,
) -> dict | None:
    """
    Builds the authoritative QA subtitle metadata payload for the rendered clip.
    Preserves the distinction between explicit-empty (`subtitle_cards: []`) and
    missing subtitle metadata (`None`, never fabricated into `[]`).
    """
    cid = str(candidate.get("candidate_id", "cand_unknown"))
    if "subtitle_cards" in candidate:
        raw_cards = candidate["subtitle_cards"]
        if not isinstance(raw_cards, list):
            raise ValueError("subtitle_cards must be a list when provided")
        if len(raw_cards) == 0:
            source = "explicit_empty_subtitle_cards"
        elif len(rendered_subtitle_cards) == 0:
            source = "authoritative_subtitle_cards_clipped_empty"
        else:
            source = "authoritative_subtitle_cards"
    elif "speech_segments" in candidate and rendered_subtitle_cards:
        source = "legacy_speech_segments"
    else:
        return None

    return {
        "job_id": job_id,
        "candidate_id": cid,
        "output_path": str(output_path),
        "trim_start_sec": trim_start,
        "trim_end_sec": trim_end,
        "subtitle_source": source,
        "subtitle_cards": rendered_subtitle_cards,
    }


def write_qa_metadata_file(
    payload: dict,
    metadata_dir: Path,
    candidate_id: str,
    output_path: str,
) -> Path:
    """
    Persists validated QA subtitle metadata to a collision-safe per-operation file
    after enforcing candidate_id and output_path provenance.
    """
    if payload.get("candidate_id") != candidate_id:
        raise ValueError(
            f"QA metadata candidate_id mismatch: expected {candidate_id!r}, got {payload.get('candidate_id')!r}"
        )
    if str(payload.get("output_path")) != str(output_path):
        raise ValueError(
            f"QA metadata output_path mismatch: expected {output_path!r}, got {payload.get('output_path')!r}"
        )
    metadata_dir.mkdir(parents=True, exist_ok=True)
    meta_path = metadata_dir / f"{candidate_id}_qa_metadata_{uuid.uuid4().hex[:8]}.json"
    meta_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return meta_path


def run_qa_check(
    video_path: str,
    metadata_path: str = None,
    handoff_path: str = None,
    candidate_id: str = None,
    subtitle_cards: list = None,
    qa_metadata_payload: dict = None,
    allow_short_fixture: bool = False,
    temp_dir: Path = None,
) -> dict:
    """
    Runs automated QA validation suite against the rendered video with authoritative
    subtitle metadata when provided. Missing metadata omits metadata flags so Stage 3 QA
    reports INDETERMINATE honestly instead of fabricating an empty subtitle list.
    """
    qa_script = BASE_DIR / "scripts/qa_validate.py"
    if not qa_script.exists():
        return {"passed": False, "status": "ERROR", "error": "qa_validate.py not found"}

    ephemeral_dir_obj = None
    cmd = [sys.executable, str(qa_script), str(video_path)]
    meta_source = "missing_metadata"

    try:
        if metadata_path is not None:
            cmd.extend(["--metadata", str(metadata_path)])
            meta_source = f"metadata_file:{metadata_path}"
        elif handoff_path is not None:
            cmd.extend(["--handoff", str(handoff_path)])
            if candidate_id is not None:
                cmd.extend(["--candidate-id", str(candidate_id)])
            meta_source = f"handoff:{handoff_path}"
        elif qa_metadata_payload is not None or subtitle_cards is not None:
            payload = (
                qa_metadata_payload
                if qa_metadata_payload is not None
                else {
                    "candidate_id": candidate_id,
                    "output_path": str(video_path),
                    "subtitle_cards": subtitle_cards,
                }
            )
            if temp_dir is not None:
                meta_dir = Path(temp_dir)
                meta_dir.mkdir(parents=True, exist_ok=True)
            else:
                ephemeral_dir_obj = tempfile.TemporaryDirectory(prefix="side_qa_meta_")
                meta_dir = Path(ephemeral_dir_obj.name)
            ephemeral_meta = meta_dir / f"{candidate_id or 'cand'}_qa_metadata_{uuid.uuid4().hex[:8]}.json"
            ephemeral_meta.write_text(json.dumps(payload, indent=2), encoding="utf-8")
            cmd.extend(["--metadata", str(ephemeral_meta)])
            meta_source = str(payload.get("subtitle_source", "direct_payload"))

        if allow_short_fixture:
            cmd.append("--allow-short-fixture")

        res = run_subprocess(
            cmd,
            timeout_sec=QA_CHECK_TIMEOUT_SEC,
            text=True,
            runner=subprocess.run,
            logger=logger,
            context="qa_validate",
        )
        stdout_txt = res.stdout
        try:
            json_start = stdout_txt.find("{")
            json_end = stdout_txt.rfind("}")
            if json_start >= 0 and json_end > json_start:
                report = json.loads(stdout_txt[json_start:json_end + 1])
                report.setdefault("qa_exit_code", res.returncode)
                report.setdefault("qa_metadata_source", meta_source)
                if res.returncode != 0:
                    report["passed"] = False
                return report
        except (json.JSONDecodeError, ValueError, TypeError) as exc:
            logger.warning("qa_validate.py emitted non-JSON stdout (rc=%s): %s", res.returncode, exc)
        return {
            "passed": False,
            "status": "ERROR",
            "qa_exit_code": res.returncode,
            "qa_metadata_source": meta_source,
            "error": res.stderr.strip() or f"qa_validate.py exited with code {res.returncode} without JSON report",
            "output": stdout_txt,
        }
    except (subprocess.TimeoutExpired, OSError, ValueError) as e:
        logger.error("QA validation execution failed: %s", e)
        return {"passed": False, "status": "ERROR", "qa_metadata_source": meta_source, "error": str(e)}
    finally:
        if ephemeral_dir_obj is not None:
            ephemeral_dir_obj.cleanup()

def render_candidate(
    candidate: dict,
    source_path: str,
    output_dir: Path,
    job_id: str,
    engine: str = "ffmpeg",
    encoder_pref: str = "auto",
    event_callback=None,
    handoff_path: str = None,
    qa_metadata_path: str = None,
    allow_short_fixture: bool = False,
    bgm_path: str = None,
) -> dict:
    """
    Executes full rendering pipeline for a single approved candidate.
    """
    cid = candidate.get("candidate_id", "cand_unknown")
    trim_start = float(candidate.get("trim_start_sec", 0.0))
    trim_end = float(candidate.get("trim_end_sec", trim_start + 5.0))
    duration = max(1.0, trim_end - trim_start)
    crop_offset_x = float(candidate.get("crop_9_16", {}).get("x_offset_pct", 0.50))
    watermark_text = (candidate.get("watermark") or {}).get("text") or resolve_typography_settings()["watermark"]["text"]

    output_dir.mkdir(parents=True, exist_ok=True)
    final_output_path = output_dir / f"{cid}.mp4"

    # Unique per-invocation scratch directory inside out/ (prevents cross-job/candidate cleanup races)
    run_token = uuid.uuid4().hex[:8]
    temp_dir = BASE_DIR / "out/render_temp" / f"{job_id}_{cid}_{run_token}"
    temp_dir.mkdir(parents=True, exist_ok=True)

    master_audio_path = str(temp_dir / f"{cid}_mastered.aac")
    base_video_filename = f"temp_base_{job_id}_{cid}_{run_token}.mp4"
    public_base_video_path = BASE_DIR / "public" / base_video_filename
    visual_render_path = str(temp_dir / f"{cid}_visual.mp4")
    ass_path = str(temp_dir / f"{cid}_subtitles.ass")

    def emit(stage, pct):
        if event_callback:
            event_callback({
                "event": "progress",
                "candidate_id": cid,
                "stage": stage,
                "percent": pct
            })

    t_pipeline0 = time.perf_counter()
    t_audio = 0.0
    t_base = 0.0
    t_ass_gen = 0.0
    t_typo = 0.0
    t_mux = 0.0
    t_fused = 0.0
    render_mode = "staged_remotion"

    resolved_bgm = bgm_path if bgm_path else candidate.get("bgm_path")
    if resolved_bgm:
        validate_bgm_asset(resolved_bgm)

    try:
        t0 = time.perf_counter()
        subtitle_cards = resolve_subtitle_cards(candidate, trim_start, trim_end)
        hook_text = candidate.get("hook_text") or None
        hook_window_sec = (
            min(duration, _typography_utils.TECH_01_HOOK_WINDOW_SEC)
            if hook_text and str(hook_text).strip()
            else 0.0
        )
        bumbu_cfg = resolve_typography_settings().get("mode1_bumbu") or {}
        bumbu_plan = _typography_utils.plan_mode1_bumbu(
            subtitle_cards,
            max_emphasis_words=int(bumbu_cfg.get("max_emphasis_words_per_clip", 2)),
            hook_window_sec=hook_window_sec,
        )
        explicit_beats = candidate.get("beat_times_sec")
        beat_times = list(bumbu_plan["beat_times_sec"])
        if isinstance(explicit_beats, list):
            beat_times = sorted(
                {*beat_times, *(float(b) for b in explicit_beats if isinstance(b, (int, float)))}
            )
        sfx_times = list(bumbu_plan["emphasis_times_sec"])
        if hook_window_sec > 0 and duration > hook_window_sec:
            sfx_times = sorted({hook_window_sec, *sfx_times})
        t_bumbu_plan = time.perf_counter() - t0
        print(json.dumps({
            "event": "mode1_bumbu_plan",
            "candidate_id": cid,
            "emphasis_times_sec": bumbu_plan["emphasis_times_sec"],
            "beat_times_sec": beat_times,
            "sfx_times_sec": sfx_times,
            "hook_window_sec": hook_window_sec,
            "plan_sec": round(t_bumbu_plan, 4),
        }), flush=True)

        # Step 1: Audio Mastering (BGM sidechain ducking + Mode 1 SFX pops)
        emit("AUDIO_MASTERING", 15)
        t0 = time.perf_counter()
        ok_audio = master_candidate_audio(
            source_path,
            trim_start,
            duration,
            master_audio_path,
            bgm_path=resolved_bgm,
            sfx_times_sec=sfx_times,
        )
        t_audio = time.perf_counter() - t0
        if not ok_audio:
            raise RuntimeError(f"Audio mastering failed for candidate {cid}")

        encoder = probe_hardware_encoder(preference=encoder_pref)
        composited = False

        if engine != "remotion":
            # Fused Single-Pass FFmpeg Path: eliminates intermediate base/visual MP4 passes & file I/O
            render_mode = "fused_single_pass"
            t0 = time.perf_counter()
            create_ass_subtitle_file(
                subtitle_cards, watermark_text, duration, ass_path,
                hook_text=hook_text, bumbu_plan=bumbu_plan,
            )
            t_ass_gen = time.perf_counter() - t0

            emit("BASE_VIDEO_RENDER", 35)
            emit("TYPOGRAPHY_COMPOSITING", 65)
            t0 = time.perf_counter()
            ok_fused, actual_encoder = render_fused_qsv_ass(
                source_path,
                trim_start,
                duration,
                crop_offset_x,
                ass_path,
                master_audio_path,
                str(final_output_path),
                encoder=encoder,
                beat_times_sec=beat_times,
                hook_window_sec=hook_window_sec,
            )
            t_fused = time.perf_counter() - t0
            if not ok_fused:
                raise RuntimeError(f"Fused FFmpeg rendering failed for candidate {cid} using {actual_encoder}")
            emit("PACKAGING", 85)
        else:
            # Step 2: 3-Band Base Video Rendering (QSV or Software fallback)
            emit("BASE_VIDEO_RENDER", 35)
            t0 = time.perf_counter()
            ok_base, actual_encoder = render_qsv_base_video(
                source_path, trim_start, duration, crop_offset_x, str(public_base_video_path),
                encoder=encoder, beat_times_sec=beat_times, hook_window_sec=hook_window_sec,
            )
            t_base = time.perf_counter() - t0
            if not ok_base:
                raise RuntimeError(f"Base video rendering failed for candidate {cid} using {encoder}")

            # Step 4: Typography Compositing
            emit("TYPOGRAPHY_COMPOSITING", 65)
            props_path = str(temp_dir / f"{cid}_props.json")
            t0 = time.perf_counter()
            try:
                composited = render_typography_remotion(
                    base_video_filename, duration, subtitle_cards, visual_render_path, props_path, watermark_text=watermark_text
                )
            except Exception as exc:
                logger.warning("Remotion compositing raised for candidate %s; falling back to FFmpeg ASS: %s", cid, exc)
                composited = False
            if composited:
                t_typo = time.perf_counter() - t0

            # Fallback to QSV-accelerated FFmpeg ASS rendering if Remotion fails
            if not composited:
                render_mode = "staged_remotion_fallback_ass"
                t_ass0 = time.perf_counter()
                create_ass_subtitle_file(
                    subtitle_cards, watermark_text, duration, ass_path,
                    hook_text=hook_text, bumbu_plan=bumbu_plan,
                )
                t_ass_gen = time.perf_counter() - t_ass0

                t_typo0 = time.perf_counter()
                ok_ass, actual_encoder = render_typography_ffmpeg_ass_ex(
                    str(public_base_video_path), ass_path, visual_render_path, encoder=encoder
                )
                t_typo = time.perf_counter() - t_typo0
                if not ok_ass:
                    raise RuntimeError(f"Typography compositing failed for candidate {cid}")

            # Step 5: Packaging & Multiplexing
            emit("PACKAGING", 85)
            t0 = time.perf_counter()
            ok_mux = multiplex_audio_and_video(
                visual_render_path,
                master_audio_path,
                str(final_output_path),
                duration_sec=duration,
            )
            t_mux = time.perf_counter() - t0
            if not ok_mux:
                raise RuntimeError(f"Multiplexing failed for candidate {cid}")

        # Step 6: QA Validation with authoritative candidate subtitle metadata
        emit("QA_VALIDATION", 95)
        t0 = time.perf_counter()
        if qa_metadata_path is not None:
            qa_result = run_qa_check(
                str(final_output_path),
                metadata_path=qa_metadata_path,
                candidate_id=cid,
                allow_short_fixture=allow_short_fixture,
            )
        else:
            qa_payload = resolve_qa_subtitle_payload(
                candidate=candidate,
                rendered_subtitle_cards=subtitle_cards,
                job_id=job_id,
                output_path=str(final_output_path),
                trim_start=trim_start,
                trim_end=trim_end,
            )
            if qa_payload is not None:
                qa_meta_file = write_qa_metadata_file(
                    payload=qa_payload,
                    metadata_dir=temp_dir,
                    candidate_id=cid,
                    output_path=str(final_output_path),
                )
                qa_result = run_qa_check(
                    str(final_output_path),
                    metadata_path=str(qa_meta_file),
                    candidate_id=cid,
                    allow_short_fixture=allow_short_fixture,
                )
            else:
                qa_result = run_qa_check(
                    str(final_output_path),
                    candidate_id=cid,
                    allow_short_fixture=allow_short_fixture,
                )
        t_qa = time.perf_counter() - t0
        qa_passed = bool(qa_result.get("passed", False))

        emit("COMPLETED", 100)

        return {
            "candidate_id": cid,
            "status": "SUCCESS",
            "output_path": str(final_output_path),
            "duration_sec": duration,
            "encoder": actual_encoder,
            "engine": "remotion" if composited else "ffmpeg_ass",
            "subtitle_count": len(subtitle_cards),
            "mode1_bumbu": {
                "emphasis_times_sec": bumbu_plan["emphasis_times_sec"],
                "beat_times_sec": beat_times,
                "sfx_times_sec": sfx_times,
                "hook_window_sec": hook_window_sec,
                "ass_bumbu_applied": render_mode != "staged_remotion" or not composited,
            },
            "bgm_applied": bool(resolved_bgm),
            "bgm_path": str(resolved_bgm) if resolved_bgm else None,
            "qa_passed": qa_passed,
            "qa_result": qa_result,
            "stage_timings_sec": {
                "render_mode": render_mode,
                "bumbu_plan_sec": round(t_bumbu_plan, 4),
                "audio_mastering_sec": round(t_audio, 3),
                "base_video_sec": round(t_base, 3),
                "ass_generation_sec": round(t_ass_gen, 3),
                "typography_compositing_sec": round(t_typo, 3),
                "packaging_sec": round(t_mux, 3),
                "fused_video_mux_sec": round(t_fused, 3),
                "qa_validation_sec": round(t_qa, 3),
                "total_pipeline_sec": round(time.perf_counter() - t_pipeline0, 3),
            },
        }

    finally:
        # Cleanup temporary files
        if public_base_video_path.exists():
            try:
                public_base_video_path.unlink()
            except OSError as exc:
                logger.warning("Cleanup could not remove temp base video %s: %s", public_base_video_path, exc)
        if temp_dir.exists():
            try:
                shutil.rmtree(temp_dir, ignore_errors=False)
            except OSError as exc:
                logger.warning("Cleanup could not remove temp dir %s: %s", temp_dir, exc)

def render_handoff(
    handoff_path: str,
    output_dir: str = None,
    candidate_id: str = None,
    engine: str = "ffmpeg",
    encoder: str = "auto",
    allow_short_fixture: bool = False,
    bgm_path: str = None,
) -> dict:
    """
    Main orchestration entry point: processes handoff file and renders approved moments.
    """
    with open(handoff_path, encoding="utf-8") as f:
        handoff = json.load(f)

    # Validate the requested work before touching BGM/source files: an
    # empty handoff is invalid regardless of whether its paths still exist.
    approved_list = handoff.get("approved_candidates", [])
    if candidate_id:
        approved_list = [c for c in approved_list if c.get("candidate_id") == candidate_id]

    if not approved_list:
        raise ValueError("No matching approved candidates to render")

    effective_bgm = bgm_path if bgm_path else handoff.get("bgm_path")
    if effective_bgm:
        validate_bgm_asset(effective_bgm)

    job_id = handoff.get("job_id", "job_unknown")
    source_path = handoff.get("source_path")
    if not source_path or not os.path.exists(source_path):
        raise FileNotFoundError(f"Source VOD file not found: {source_path}")

    out_base = Path(output_dir) if output_dir else BASE_DIR / "out/renders" / job_id
    out_base.mkdir(parents=True, exist_ok=True)

    print(json.dumps({
        "event": "started",
        "job_id": job_id,
        "total_candidates": len(approved_list),
        "output_directory": str(out_base)
    }), flush=True)

    rendered_results = []
    for idx, cand in enumerate(approved_list):
        def on_event(ev):
            print(json.dumps(ev), flush=True)

        res = render_candidate(
            candidate=cand,
            source_path=source_path,
            output_dir=out_base,
            job_id=job_id,
            engine=engine,
            encoder_pref=encoder,
            event_callback=on_event,
            handoff_path=str(handoff_path),
            allow_short_fixture=allow_short_fixture,
            bgm_path=effective_bgm,
        )
        rendered_results.append(res)
        print(json.dumps({
            "event": "candidate_finished",
            "index": idx + 1,
            "total": len(approved_list),
            "result": res
        }), flush=True)

    summary = {
        "event": "completed",
        "job_id": job_id,
        "total_rendered": len(rendered_results),
        "renders": rendered_results
    }
    print(json.dumps(summary), flush=True)
    return summary

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="SIDE AI Rendering Pipeline Orchestrator")
    parser.add_argument("--handoff", required=True, help="Path to render_handoff.json")
    parser.add_argument("--candidate", default=None, help="Optional specific candidate ID to render")
    parser.add_argument("--output-dir", default=None, help="Custom output directory")
    parser.add_argument("--engine", default="ffmpeg", choices=["remotion", "ffmpeg"], help="Compositing engine")
    parser.add_argument("--encoder", default="auto", choices=["auto", "qsv", "cpu"], help="Video encoder preference")
    parser.add_argument("--bgm", default=None, help="Optional local BGM audio file path for sidechain-ducked mixing")

    args = parser.parse_args()
    try:
        render_handoff(
            handoff_path=args.handoff,
            output_dir=args.output_dir,
            candidate_id=args.candidate,
            engine=args.engine,
            encoder=args.encoder,
            bgm_path=args.bgm,
        )
    except Exception as e:
        print(json.dumps({"event": "error", "message": str(e)}), flush=True)
        sys.exit(1)
