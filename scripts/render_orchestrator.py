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
import math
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
_reference_preset: Any = importlib.import_module("scripts.reference_preset")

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

def _voice_lead_in_chain(clip_duration_sec: float, lead_in_sec: float) -> str:
    """Filter fragment delaying clip audio behind a silent hook segment.

    Trims voice to the clip first (the source input may run past trim_end),
    delays it by the hook duration, then pads/trims to hook + clip so the
    mastered timeline matches the padded video. SFX pops are mixed on the
    render timeline separately, so the hook segment carries silence plus
    any SFX, never dialogue.
    """
    if not lead_in_sec or lead_in_sec <= 0:
        return ""
    delay_ms = int(round(float(lead_in_sec) * 1000))
    total = float(clip_duration_sec) + float(lead_in_sec)
    # asetpts=N/SR/TB rebases by sample count: adelay emits NOPTS-based
    # timestamps when the input was seeked (trim_start > 0), and a following
    # atrim on those timestamps silently drops the inserted silence,
    # putting dialogue back under the hook (proven on a synthetic render).
    return (
        f",atrim=0:{float(clip_duration_sec):.3f},asetpts=N/SR/TB,"
        f"adelay={delay_ms}|{delay_ms},asetpts=N/SR/TB,"
        f"apad,atrim=0:{total:.3f},asetpts=N/SR/TB"
    )


# Synthesized SFX peaks (whoosh 0.06, tick 0.05, pop 0.10, sub 0.18)
# sit ~-24..-15 dBFS, under mastered dialogue at -16 LUFS they read as
# barely-there. A fixed bus gain with a ceiling keeps every kind
# audible under dialogue without masking it: whoosh/tick land near
# -19/-20 dBFS peak, sub is capped by the limiter instead of booming.
SFX_BUS_GAIN = 1.7
SFX_BUS_CEILING = 0.35


def _sfx_chain_with_gain(sfx_times_sec, total_duration, sample_rate):
    chain = build_sfx_pop_chain(
        sfx_times_sec or [], total_duration, sample_rate=int(sample_rate),
        out_label="sfx_raw",
    )
    if not chain:
        return ""
    return chain + (
        f"[sfx_raw]volume={SFX_BUS_GAIN:g},"
        f"alimiter=limit={SFX_BUS_CEILING:g}:attack=2:release=50:level=disabled[sfx_pops];"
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
    lead_in_sec: float = 0.0,
) -> list:
    """Builds the FFmpeg command for mastering candidate audio from config/audio.json.

    With Mode 1 SFX pop times, switches to a filter_complex graph that mixes
    synthesized pops under the voice before loudnorm/limiter, in the same
    single encode pass (no extra mastering pass). ``duration`` is the clip
    duration; with lead_in_sec > 0 (prepended hook segment) voice is delayed
    behind silence and sfx_times_sec are render-timeline times, so the
    mastered file is lead_in_sec + duration long."""
    settings = resolve_audio_settings() if audio_settings is None else audio_settings
    total_duration = float(duration) + max(0.0, float(lead_in_sec or 0.0))
    sfx_chain = _sfx_chain_with_gain(
        sfx_times_sec, total_duration, settings["sample_rate_hz"]
    )
    if sfx_chain or (lead_in_sec and lead_in_sec > 0):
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
        lead_chain = _voice_lead_in_chain(duration, lead_in_sec)
        if sfx_chain:
            mix_chain = (
                f"[clean_voice][sfx_pops]amix=inputs=2:duration=first:normalize=0[mixed];"
                f"[mixed]{ln_filter},{limiter}[master_out]"
            )
        else:
            mix_chain = f"[clean_voice]{ln_filter},{limiter}[master_out]"
        filter_complex = (
            f"[0:a]aresample={int(settings['sample_rate_hz'])},"
            f"aformat=sample_fmts=fltp:channel_layouts=stereo,{pre_chain}{lead_chain}[clean_voice];"
            f"{sfx_chain}"
            f"{mix_chain}"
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
    lead_in_sec: float = 0.0,
) -> dict | None:
    pre_chain = _build_pre_loudnorm_filter(audio_settings)
    ln = (
        f"loudnorm=I={audio_settings['integrated_lufs']}:"
        f"TP={internal_tp}:LRA={audio_settings['lra_max']}:print_format=json"
    )
    total_duration = float(duration) + max(0.0, float(lead_in_sec or 0.0))
    sfx_chain = _sfx_chain_with_gain(
        sfx_times_sec, total_duration, audio_settings["sample_rate_hz"]
    )
    if sfx_chain or (lead_in_sec and lead_in_sec > 0):
        # Measure the same mix the final encode produces (delayed voice + pops).
        lead_chain = _voice_lead_in_chain(duration, lead_in_sec)
        mix_tail = (
            f"[clean_voice][sfx_pops]amix=inputs=2:duration=first:normalize=0,{ln}"
            if sfx_chain
            else f"[clean_voice]{ln}"
        )
        pass1_graph = (
            f"[0:a]aresample={int(audio_settings['sample_rate_hz'])},"
            f"aformat=sample_fmts=fltp:channel_layouts=stereo,{pre_chain}{lead_chain}[clean_voice];"
            f"{sfx_chain}"
            f"{mix_tail}"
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
    lead_in_sec: float = 0.0,
) -> list:
    """Builds FFmpeg two-input command mixing gameplay audio + sidechain-ducked BGM.

    ``duration`` is the clip duration. With lead_in_sec > 0 (prepended hook
    segment) the voice stem (mix and sidechain detector alike, both split
    from voice_pre_filter) is delayed behind the hook, BGM and SFX run on
    the render timeline, and the mastered file is lead_in_sec + duration
    long. BGM therefore fades in under the hook beat; dialogue never does.
    """
    settings = resolve_audio_settings() if audio_settings is None else audio_settings
    cfg_bgm = (get_audio_config().get("bgm_mixing") or {}) if bgm_cfg is None else bgm_cfg
    total_duration = float(duration) + max(0.0, float(lead_in_sec or 0.0))
    pre_chain = _build_pre_loudnorm_filter(settings) + _voice_lead_in_chain(duration, lead_in_sec)
    filter_complex = build_bgm_sidechain_mix_filter(
        voice_pre_filter=pre_chain,
        duration_sec=total_duration,
        audio_settings=settings,
        bgm_cfg=cfg_bgm,
        bgm_gain_db=bgm_gain_db,
        measured_loudnorm=measured_loudnorm,
        headroom_db=headroom_db,
        voice_input_idx=0,
        bgm_input_idx=1,
        sfx_times_sec=sfx_times_sec,
    )
    bgm_inputs = build_bgm_input_args(bgm_path, total_duration, bgm_duration_sec=bgm_duration_sec)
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
    lead_in_sec: float = 0.0,
) -> dict | None:
    pre_chain = _build_pre_loudnorm_filter(audio_settings) + _voice_lead_in_chain(
        duration, lead_in_sec
    )
    attack_ms = float(bgm_cfg.get("ducking_attack_ms", 50))
    release_ms = float(bgm_cfg.get("ducking_release_ms", 450))
    sr = int(audio_settings.get("sample_rate_hz", 48000))
    dur = max(0.5, float(duration) + max(0.0, float(lead_in_sec or 0.0)))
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
    sfx_chain = _sfx_chain_with_gain(sfx_times_sec, dur, sr)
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
    bgm_inputs = build_bgm_input_args(bgm_path, dur, bgm_duration_sec=bgm_duration_sec)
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
    lead_in_sec: float = 0.0,
) -> bool:
    """
    Applies two-pass audio mastering conforming to config/audio.json with internal
    AAC headroom and post-encode decoded true-peak verification (<= -2.5 dBTP).
    When bgm_path is supplied, validates the BGM asset and mixes it with
    speech-triggered sidechain ducking and clean fade-in/fade-out.
    ``duration`` is the clip duration; lead_in_sec prepends a silent hook
    segment (voice delayed, sfx_times_sec on the render timeline), so the
    mastered file is lead_in_sec + duration long.
    """
    total_duration = float(duration) + max(0.0, float(lead_in_sec or 0.0))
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
                lead_in_sec=lead_in_sec,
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
                lead_in_sec=lead_in_sec,
            )
            audio_timeout = compute_media_timeout_sec(total_duration, multiplier=6.0, minimum=120.0)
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
        measured = _measure_source_loudnorm_stats(source_path, trim_start, duration, settings, internal_tp, sfx_times_sec=sfx_times_sec, lead_in_sec=lead_in_sec)
        cmd = build_audio_master_command(
            source_path,
            trim_start,
            duration,
            out_audio_path,
            audio_settings=settings,
            measured_loudnorm=measured,
            headroom_db=headroom_db,
            sfx_times_sec=sfx_times_sec,
            lead_in_sec=lead_in_sec,
        )
        audio_timeout = compute_media_timeout_sec(total_duration, multiplier=6.0, minimum=120.0)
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
# Camera follows the fake-cut rule from retention-editing references
# (Captionrich zoom guide, EchoWave, Sycamore, Ken Burns/43frames):
# scale changes only instantly at real edit points as a static reframe
# held for the whole beat, or as one slow ease-in-out push. Never an
# animated zoom during continuous dialogue, never every sentence, never
# same-direction chains. GTA RP footage already has motion, so defaults
# sit at the sparse/restrained end of the researched ranges.
MODE1_VIDEO_BUMBU_DEFAULTS = {
    "reframe_scale": 1.12,
    "reframe_stride": 3,
    "slow_push_total": 0.06,
    "slow_push_duration_sec": 6.0,
    "slow_push_min_tail_sec": 15.0,
    "grade_contrast": 1.07,
    "grade_saturation": 1.08,
    "grade_brightness": 0.01,
    "vignette_angle_rad": 0.393,
    "unsharp_amount": 0.4,
    "push_in_scale_flags": "bicubic",
}

# Hard editorial caps, enforced regardless of config edits.
MODE1_REFRAME_SCALE_CAP = 1.18
MODE1_SLOW_PUSH_TOTAL_CAP = 0.08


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
        elif key == "reframe_stride":
            out[key] = int(merged[key])
        else:
            out[key] = float(merged[key])
    if not 1.0 <= out["reframe_scale"] <= MODE1_REFRAME_SCALE_CAP:
        raise ValueError(
            f"layout.mode1_bumbu.reframe_scale must be in [1.0, {MODE1_REFRAME_SCALE_CAP}]"
        )
    if not 2 <= out["reframe_stride"] <= 4:
        raise ValueError("layout.mode1_bumbu.reframe_stride must be in [2, 4]")
    if not 0.0 <= out["slow_push_total"] <= MODE1_SLOW_PUSH_TOTAL_CAP:
        raise ValueError(
            f"layout.mode1_bumbu.slow_push_total must be in [0, {MODE1_SLOW_PUSH_TOTAL_CAP}]"
        )
    if not 5.0 <= out["slow_push_duration_sec"] <= 8.0:
        raise ValueError("layout.mode1_bumbu.slow_push_duration_sec must be in [5, 8]")
    if out["slow_push_min_tail_sec"] < 10.0:
        raise ValueError("layout.mode1_bumbu.slow_push_min_tail_sec must be >= 10")
    if not 0.0 <= out["unsharp_amount"] <= 1.0:
        raise ValueError("layout.mode1_bumbu.unsharp_amount must be in [0, 1]")
    return out


def _smoothstep_expr(progress_expr: str) -> str:
    """FFmpeg smoothstep s*s*(3-2s) for a progress expression already in [0,1].

    Commas inside progress_expr must already be escaped for the filtergraph.
    """
    return f"({progress_expr})*({progress_expr})*(3-2*({progress_expr}))"


def select_camera_events(
    duration_sec: float,
    reframe_times_sec: list = None,
    bumbu: dict = None,
) -> dict:
    """
    Deterministic camera plan in clip-relative seconds.

    Eligible edit points are dialogue restarts after a pause and supplied
    scene-change times. Static reframes land on every ``reframe_stride``-th
    eligible point (default every 3rd, starting with the first), alternate
    wide -> tight -> wide, and hold for the whole beat. On clips over 40s
    the eligible point nearest the midpoint is also selected when no
    selected reframe falls within 8s of it (midpoint re-hook). One slow
    push (default +6% over 6s, smoothstep ease-in-out, held to the end)
    is placed only when the tail after the last reframe (or the whole
    clip, with no reframes) is at least slow_push_min_tail_sec long, so
    it never stacks on a tight reframe or unwinds mid-dialogue.
    """
    cfg = resolve_mode1_video_bumbu() if bumbu is None else bumbu
    dur = max(0.1, float(duration_sec or 0.1))
    eligible = sorted(
        {round(float(b), 3) for b in (reframe_times_sec or []) if 0.0 < float(b) < dur}
    )
    selected = eligible[:: cfg["reframe_stride"]] if cfg["reframe_scale"] > 1.0 else []
    if dur > 40.0 and eligible and cfg["reframe_scale"] > 1.0:
        midpoint = dur / 2.0
        if not selected or min(abs(t - midpoint) for t in selected) > 8.0:
            nearest = min(eligible, key=lambda t: abs(t - midpoint))
            if nearest not in selected:
                selected = sorted([*selected, nearest])
    push_start = None
    if cfg["slow_push_total"] > 0:
        tail_start = selected[-1] if selected else 0.0
        # Push only from the wide state: after an odd number of reframes
        # the frame is tight, and pushing further would stack magnitudes.
        wide = len(selected) % 2 == 0
        if wide and dur - tail_start >= cfg["slow_push_min_tail_sec"]:
            push_dur = cfg["slow_push_duration_sec"]
            push_start = round(max(tail_start + 4.0, dur - push_dur - 6.0), 3)
            if push_start + push_dur > dur:
                push_start = None
    return {"reframe_times_sec": selected, "slow_push_start_sec": push_start}


def build_mode1_zoom_expression(
    duration_sec: float,
    reframe_times_sec: list = None,
    bumbu: dict = None,
) -> str:
    """
    FFmpeg expression for center-band zoom factor z(t), t clip-relative.

    Static reframes are instant steps at selected edit points (default
    1.000 <-> 1.120, held whole beat, alternating back to wide); the slow
    push adds at most slow_push_total (default +6%, 1.000 -> 1.060) with
    smoothstep easing over slow_push_duration_sec (default 6s). No other
    scale motion exists, so continuous dialogue never zooms. Commas are
    escaped for filtergraph embedding.
    """
    cfg = resolve_mode1_video_bumbu() if bumbu is None else bumbu
    dur = max(0.1, float(duration_sec or 0.1))
    events = select_camera_events(dur, reframe_times_sec, bumbu=cfg)
    step = cfg["reframe_scale"] - 1.0
    terms = ["1"]
    for idx, at in enumerate(events["reframe_times_sec"]):
        sign = "+" if idx % 2 == 0 else "-"
        terms.append(f"{sign}{step:g}*gte(t\\,{at:g})")
    push_start = events["slow_push_start_sec"]
    if push_start is not None:
        progress = (
            f"min(max((t-{push_start:g})/{cfg['slow_push_duration_sec']:g}\\,0)\\,1)"
        )
        terms.append(f"+{cfg['slow_push_total']:g}*{_smoothstep_expr(progress)}")
    return "".join(terms)


def build_base_filter_graph(
    x_offset_pct: float,
    ass_path: str = None,
    out_label: str = "base_video",
    duration_sec: float = None,
    reframe_times_sec: list = None,
    hook_duration_sec: float = 0.0,
    layout: dict = None,
    reference_events: list = None,
) -> str:
    """
    Builds the 1080x1920 3-band layout FFmpeg filter_complex graph from config/layout.json.
    Optionally chains libass subtitle and watermark compositing in the same filter graph.

    Mode 1 bumbu rides in this same single pass (no extra encode): the center
    band gets the static reframes / slow push from
    build_mode1_zoom_expression via a time-varying scale expression feeding a
    fixed crop, then a light grade, mild unsharp, and vignette. Grade sits on the
    center band before overlay so subtitles and watermark (ASS, after
    overlay) stay ungraded and QA geometry is unchanged.

    With hook_duration_sec > 0 the composed clip frame at t=0 is held as a
    prepended hook segment (tpad clone) before the main clip starts, so the
    output timeline is hook + clip. The zoom expression is evaluated on
    clip-relative frame timestamps before the pad, and ASS events (already
    shifted by the hook duration) land on the padded timeline. Framing is
    matched across the hook transition on purpose: the held frame is the
    clip's first frame at wide scale 1.000.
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
        reframe_times_sec=reframe_times_sec,
        bumbu=bumbu,
    )
    # scale eval=frame re-evaluates dimensions per frame from t; crop then
    # takes the fixed center window, x honoring the candidate crop offset and
    # y centered so camera moves zoom toward frame center.
    center_chain = (
        f"scale=w='ceil(iw*{center_h}/ih*({zoom_expr})/2)*2'"
        f":h='ceil({center_h}*({zoom_expr})/2)*2'"
        f":eval=frame:flags={bumbu['push_in_scale_flags']},"
        f"crop={center_w}:{center_h}:x='(in_w-{center_w})*{clamp_offset:.4f}':y='(in_h-{center_h})/2',"
        f"eq=contrast={bumbu['grade_contrast']:g}:saturation={bumbu['grade_saturation']:g}"
        f":brightness={bumbu['grade_brightness']:g},"
        + (
            f"unsharp=5:5:{bumbu['unsharp_amount']:g},"
            if bumbu["unsharp_amount"] > 0
            else ""
        )
        + f"vignette=angle={bumbu['vignette_angle_rad']:g}"
    )

    hook_pad = ""
    if hook_duration_sec and hook_duration_sec > 0:
        # fps=60 first so the cloned-frame pad is frame-exact at the output
        # rate regardless of source rate; setpts rebases the padded timeline
        # to 0 so ASS hook/subtitle events align.
        hook_pad = (
            f",fps={canvas.get('fps', 60)},"
            f"tpad=start_mode=clone:start_duration={float(hook_duration_sec):g},"
            "setpts=PTS-STARTPTS"
        )
    # Reference-preset effects (flash/tint/onomatopoeia/sticker) ride
    # after overlay, before ASS, so watermark/subtitles stay on top and
    # ungraded. Events are the exact deriveEffectEvents() output the
    # preview consumed (preview/export parity).
    ref_fragments = _reference_preset.build_reference_filter_fragments(reference_events)
    ref_tail = ("," + ",".join(ref_fragments)) if ref_fragments else ""
    overlay_tail = f"{hook_pad}{ref_tail},{build_ass_filter_arg(ass_path)}" if ass_path else f"{hook_pad}{ref_tail}"

    return (
        f"[0:v]split=2[raw_main][raw_bg];"
        f"[raw_bg]scale={canvas.get('width', 1080)}:{canvas.get('height', 1920)}:force_original_aspect_ratio=increase,"
        f"crop={canvas.get('width', 1080)}:{canvas.get('height', 1920)},{bg_blur_filter}[bg_blur];"
        f"[raw_main]{center_chain}[center_gameplay];"
        f"[bg_blur][center_gameplay]overlay=0:{overlay_y}{overlay_tail}[{out_label}]"
    )


DEFAULT_QUALITY_MODE = "vbr18m"


def build_video_encode_args(encoder: str, quality_mode: str = DEFAULT_QUALITY_MODE) -> list:
    """Returns FFmpeg video encoder arguments for h264_qsv or software libx264.

    Production default is VBR 18M target / 20M maxrate: Mazino expects
    18-20 Mbps exports, while the previous ICQ global_quality 21 default
    produced a measured 7.5 Mbps on a mostly static scene
    (2026-12-11 export). "icq" and legacy "vbr16m" stay selectable.
    libx264 fallback uses CRF 16 so it does not undershoot the target.
    """
    if encoder == "h264_qsv":
        if quality_mode == "icq":
            return [
                "-c:v", "h264_qsv",
                "-preset", "veryfast",
                "-global_quality", "21",
                "-pix_fmt", "nv12",
            ]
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
            "-b:v", "18M",
            "-maxrate", "20M",
            "-bufsize", "36M",
            "-pix_fmt", "nv12",
        ]
    return [
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "16",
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
    reframe_times_sec: list = None,
    hook_duration_sec: float = 0.0,
    reference_events: list = None,
) -> tuple[bool, str]:
    """
    Renders the 1080x1920 60fps 3-band layout using hardware acceleration:
    - Top blur band: 460px (gblur sigma 12, brightness -0.02)
    - Center sharp gameplay: 1000px height at Y: 460 with custom X crop offset
    - Bottom blur band: 460px (gblur sigma 12, brightness -0.02)
    ``duration`` is the clip duration; hook_duration_sec prepends a held
    first-frame hook segment, so the base video is hook + clip long.
    Returns (success, actual_encoder_used).
    """
    filter_graph = build_base_filter_graph(
        x_offset_pct,
        ass_path=None,
        out_label="base_video",
        duration_sec=duration,
        reframe_times_sec=reframe_times_sec,
        hook_duration_sec=hook_duration_sec,
        reference_events=reference_events,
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
            *build_video_encode_args(active_encoder),
            out_video_path,
        ]

    return _run_ffmpeg_video_with_fallback(
        build_cmd,
        out_video_path,
        encoder=encoder,
        fallback_allowed=fallback_allowed,
        timeout_sec=compute_media_timeout_sec(
            duration + max(0.0, hook_duration_sec or 0.0), multiplier=10.0, minimum=240.0
        ),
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

# Mirror of shared/subtitleUtils.js HOOK_KINETIC: preview and ASS derive
# from the same numbers so the exported hook animates like the preview.
HOOK_KINETIC_DEFAULTS = {
    "word_stagger_ms": 90,
    "pop_ms": 160,
    "pop_from_scale_pct": 60,
    "pop_overshoot_scale_pct": 112,
    "slide_up_px": 36,
    "fade_ms": 120,
}
_HOOK_KINETIC_ALIASES = {
    "wordStaggerMs": "word_stagger_ms", "popMs": "pop_ms",
    "popFromScalePct": "pop_from_scale_pct",
    "popOvershootScalePct": "pop_overshoot_scale_pct",
    "slideUpPx": "slide_up_px", "fadeMs": "fade_ms",
}


def build_hook_kinetic_plan(hook_text, hook_duration_sec, kinetic=None,
                            hook_words=None, enabled=True):
    """Per-word hook animation plan (preview parity metadata).

    Word i starts at i*stagger (payload hook_words timings win when
    supplied), pops pop_from -> overshoot at 60% of pop_ms -> 100,
    slides slide_up_px -> 0, fades in. Outline is always off: the hook
    matches the subtitle style (no black outline, soft shadow only).
    """
    cfg = dict(HOOK_KINETIC_DEFAULTS)
    if isinstance(kinetic, dict):
        for key, value in kinetic.items():
            canon = _HOOK_KINETIC_ALIASES.get(key, key)
            if canon in cfg and isinstance(value, (int, float)):
                cfg[canon] = value
    tokens = str(hook_text or "").strip().upper().split()
    dur = max(0.0, float(hook_duration_sec or 0.0))
    words = []
    for idx, token in enumerate(tokens):
        start = min(dur, idx * cfg["word_stagger_ms"] / 1000.0)
        end = dur
        if isinstance(hook_words, list) and idx < len(hook_words):
            supplied = hook_words[idx]
            if isinstance(supplied, dict):
                if isinstance(supplied.get("start_sec"), (int, float)):
                    start = min(dur, max(0.0, float(supplied["start_sec"])))
                if isinstance(supplied.get("end_sec"), (int, float)):
                    end = min(dur, max(start, float(supplied["end_sec"])))
                    end = dur  # word holds to hook end once revealed
        words.append({
            "word": token, "index": idx,
            "start_sec": round(start, 3), "end_sec": round(end, 3),
            "pop_ms": int(cfg["pop_ms"]),
            "pop_from_scale_pct": cfg["pop_from_scale_pct"],
            "pop_overshoot_scale_pct": cfg["pop_overshoot_scale_pct"],
            "slide_up_px": cfg["slide_up_px"],
            "fade_ms": int(cfg["fade_ms"]),
        })
    return {
        "enabled": bool(enabled and words and dur > 0),
        "outline": False,
        "shadow": "subtitle",
        "hook_duration_sec": dur,
        **cfg,
        "words": words,
    }


def _ass_time_str(sec: float) -> str:
    sec = max(0.0, float(sec))
    hours = int(sec // 3600)
    minutes = int((sec % 3600) // 60)
    seconds = sec % 60
    return f"{hours}:{minutes:02d}:{seconds:05.2f}"


def _apply_hook_style_and_kinetic(ass_path, plan, typo):
    """Force Hook style to subtitle look and expand hook events per word.

    Mazino 2026-12-14: hook text still showed a black outline. The Hook
    style now always carries Outline=0 with a transparent outline
    colour and exactly the subtitle shadow (BackColour + Shadow depth),
    regardless of what generated the ASS. Kinetic events replace the
    static per-line hook events when the plan is enabled; positions are
    written back into the plan for preview parity metadata.
    """
    path = Path(ass_path)
    lines = path.read_text(encoding="utf-8").splitlines()
    sub_shadow, sub_back = "2", "&H66000000"
    for line in lines:
        if line.startswith("Style: Subtitle,"):
            fields = line[len("Style: "):].split(",")
            if len(fields) >= 18:
                sub_back, sub_shadow = fields[6], fields[17]
    out_lines = []
    hook_events = []
    for line in lines:
        if line.startswith("Style: Hook,"):
            fields = line[len("Style: "):].split(",")
            if len(fields) >= 18:
                fields[5] = "&HFF000000"  # OutlineColour: transparent
                fields[6] = sub_back      # BackColour: subtitle shadow
                fields[15] = "1"          # BorderStyle
                fields[16] = "0"          # Outline: none, ever
                fields[17] = sub_shadow   # Shadow: same as subtitles
                line = "Style: " + ",".join(fields)
            out_lines.append(line)
        elif ",Hook,," in line and line.startswith("Dialogue:"):
            hook_events.append(line)
        else:
            out_lines.append(line)
    if not hook_events:
        path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")
        return plan
    # Insert replacement events where the first hook event was: after
    # the watermark dialogue (events order is not load-bearing in ASS,
    # layer is), simply append before end of file.
    sub_cfg = typo["subtitles"]
    hook_font_px = float(sub_cfg["font_size_px"]) * 1.35
    try:
        measurer = build_ttf_text_width_measurer(
            resolve_font_file_path(sub_cfg["font_family"], sub_cfg.get("font_file")),
            hook_font_px,
        )
        space_w = measurer(" ") or hook_font_px * 0.3
    except Exception:
        measurer = lambda text: len(text) * hook_font_px * 0.62  # noqa: E731
        space_w = hook_font_px * 0.3
    plan_words = plan.get("words") or []
    word_cursor = 0
    new_events = []
    for event in hook_events:
        match = re.match(
            r"Dialogue: (\d+),([^,]+),([^,]+),Hook,,0,0,0,,\{([^}]*)\}(.*)$", event)
        if not match:
            new_events.append(event)
            continue
        layer, _start, end_str, tags, text = match.groups()
        pos = re.search(r"\\pos\(([\d.]+),([\d.]+)\)", tags)
        center_x = float(pos.group(1)) if pos else 540.0
        center_y = float(pos.group(2)) if pos else 960.0
        line_words = text.split()
        if not plan.get("enabled") or not line_words:
            clean_tags = re.sub(r"\\fad\([^)]*\)", "", tags)
            new_events.append(
                f"Dialogue: {layer},0:00:00.00,{end_str},Hook,,0,0,0,,"
                f"{{{clean_tags}\\bord0\\shad{sub_shadow}}}{text}")
            word_cursor += len(line_words)
            continue
        widths = [measurer(w) for w in line_words]
        total_w = sum(widths) + space_w * max(0, len(line_words) - 1)
        cursor_x = center_x - total_w / 2.0
        for word, width_px in zip(line_words, widths, strict=True):
            word_cx = cursor_x + width_px / 2.0
            cursor_x += width_px + space_w
            meta = plan_words[word_cursor] if word_cursor < len(plan_words) else {}
            word_cursor += 1
            pop_ms = int(meta.get("pop_ms", HOOK_KINETIC_DEFAULTS["pop_ms"]))
            overshoot_ms = int(round(pop_ms * 0.6))
            slide = meta.get("slide_up_px", HOOK_KINETIC_DEFAULTS["slide_up_px"])
            fade = int(meta.get("fade_ms", HOOK_KINETIC_DEFAULTS["fade_ms"]))
            meta.update({"x": round(word_cx, 1), "y": round(center_y, 1)})
            new_events.append(
                f"Dialogue: {layer},{_ass_time_str(meta.get('start_sec', 0))},{end_str},"
                f"Hook,,0,0,0,,{{\\an5\\move({word_cx:.1f},{center_y + slide:g},"
                f"{word_cx:.1f},{center_y:g},0,{pop_ms})"
                f"\\fscx{meta.get('pop_from_scale_pct', 60):g}"
                f"\\fscy{meta.get('pop_from_scale_pct', 60):g}"
                f"\\t(0,{overshoot_ms},\\fscx{meta.get('pop_overshoot_scale_pct', 112):g}"
                f"\\fscy{meta.get('pop_overshoot_scale_pct', 112):g})"
                f"\\t({overshoot_ms},{pop_ms},\\fscx100\\fscy100)"
                f"\\fad({fade},0)\\bord0\\shad{sub_shadow}}}{word}")
    path.write_text("\n".join(out_lines + new_events) + "\n", encoding="utf-8")
    return plan



def create_ass_subtitle_file(
    subtitles: list[dict[str, Any]],
    watermark_text: str | None,
    duration_sec: float,
    ass_path: str,
    hook_text: str | None = None,
    hook_duration_sec: float = _typography_utils.TECH_01_HOOK_WINDOW_SEC,
    bumbu_plan: dict | None = None,
    subtitle_style: dict | None = None,
) -> dict:
    """
    Generates an Advanced SubStation Alpha (.ass) subtitle file derived directly
    from config/layout.json, config/typography.json, and binary TTF ascent/descent metrics.
    ``duration_sec`` and card timings are clip-relative; with hook_text the
    hook occupies [0, hook_duration_sec) as a prepended segment and subtitle
    events shift by that amount.
    """
    layout = get_layout_config()
    typo = resolve_typography_settings()
    if isinstance(subtitle_style, dict) and subtitle_style:
        sub_over = dict(typo.get("subtitles") or {})
        raw_sz = subtitle_style.get("fontSizePx") or subtitle_style.get("font_size_px")
        if isinstance(raw_sz, (int, float)) and 36 <= float(raw_sz) <= 96:
            sub_over["font_size_px"] = float(raw_sz)
        raw_col = subtitle_style.get("textColor") or subtitle_style.get("text_color")
        if isinstance(raw_col, str) and raw_col.startswith("#") and len(raw_col) in (4, 7):
            sub_over["text_color"] = raw_col
        raw_um = subtitle_style.get("unspokenMode") or subtitle_style.get("unspoken_mode")
        if isinstance(raw_um, str) and raw_um.lower() in ("dimmed", "reveal", "off", "full"):
            sub_over["unspoken_mode"] = raw_um.lower()
        raw_ay = subtitle_style.get("anchorY") or subtitle_style.get("anchor_y")
        if isinstance(raw_ay, (int, float)) and 1200 <= float(raw_ay) <= 1800:
            sub_over["anchor_y"] = int(round(float(raw_ay)))
        typo = {**typo, "subtitles": sub_over}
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
    _style = subtitle_style if isinstance(subtitle_style, dict) else {}
    plan = build_hook_kinetic_plan(
        hook_text, hook_duration_sec, kinetic=_style.get("hook_kinetic"),
        hook_words=_style.get("hook_words"),
        enabled=_style.get("hook_animation", True) is not False,
    )
    if hook_text and str(hook_text).strip():
        plan = _apply_hook_style_and_kinetic(ass_path, plan, typo)
    return plan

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
            *build_video_encode_args(active_encoder),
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
    reframe_times_sec: list = None,
    hook_duration_sec: float = 0.0,
    reference_events: list = None,
) -> tuple[bool, str]:
    """
    Single-pass FFmpeg fused pipeline: 3-band layout + libass subtitles + hardware QSV
    encoding (with explicit libx264 fallback) + AAC stream copy and faststart muxing.
    Writes via an atomic temp MP4 in the destination directory and promotes only on success.
    ``duration`` is the clip duration; hook_duration_sec prepends the held
    hook segment (audio_path must already be mastered hook + clip long).
    """
    filter_graph = build_base_filter_graph(
        x_offset_pct,
        ass_path=ass_path,
        out_label="out_v",
        duration_sec=duration,
        reframe_times_sec=reframe_times_sec,
        hook_duration_sec=hook_duration_sec,
        reference_events=reference_events,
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
            *build_video_encode_args(active_encoder),
            "-c:a", "copy",
            "-movflags", "+faststart",
            tmp_out_path,
        ]

    render_timeout = compute_media_timeout_sec(
        duration + max(0.0, hook_duration_sec or 0.0), multiplier=12.0, minimum=300.0
    )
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
    hook_duration_sec: float = 0.0,
) -> dict | None:
    """
    Builds the authoritative QA subtitle metadata payload for the rendered clip.
    Preserves the distinction between explicit-empty (`subtitle_cards: []`) and
    missing subtitle metadata (`None`, never fabricated into `[]`).
    Subtitle cards stay clip-relative; hook_duration_sec is the prepended
    hook segment, so a card at clip time t appears at t + hook_duration_sec
    in the rendered file and the file runs clip + hook long.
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
        "hook_duration_sec": max(0.0, float(hook_duration_sec or 0.0)),
        "clip_duration_sec": max(0.0, float(trim_end) - float(trim_start)),
        "render_duration_sec": max(0.0, float(trim_end) - float(trim_start))
        + max(0.0, float(hook_duration_sec or 0.0)),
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

def normalize_render_segments(
    candidate: dict, trim_start: float, trim_end: float
) -> list[dict[str, float]]:
    """Return ordered source segments; defaults to one contiguous [trim_start, trim_end] range."""
    raw = candidate.get("render_segments")
    if isinstance(raw, list) and raw:
        segs = []
        for item in raw:
            if not isinstance(item, dict):
                continue
            s = float(item.get("start_sec", 0.0))
            e = float(item.get("end_sec", 0.0))
            if e > s:
                segs.append({"start_sec": round(s, 3), "end_sec": round(e, 3)})
        if segs:
            return segs
    return [{"start_sec": round(float(trim_start), 3), "end_sec": round(float(trim_end), 3)}]


def is_non_contiguous_segments(segments: list[dict[str, float]]) -> bool:
    return len(segments) >= 2 and any(
        abs(segments[i]["start_sec"] - segments[i - 1]["end_sec"]) > 0.05
        for i in range(1, len(segments))
    )


def retime_subtitles_for_segments(
    cards: list[dict],
    segments: list[dict[str, float]],
    *,
    fade_sec: float = 0.0,
    fps: int = 60,
) -> tuple[list[dict], float]:
    """Project VOD-absolute subtitle cards and word timings onto concatenated render segments."""
    out: list[dict] = []
    cursor = 0.0
    for idx, seg in enumerate(segments):
        seg_start = float(seg["start_sec"])
        seg_end = float(seg["end_sec"])
        seg_dur = max(0.0, seg_end - seg_start)
        overlap_shift = fade_sec if idx > 0 else 0.0
        seg_offset = max(0.0, cursor - overlap_shift)
        for card in cards:
            c_start = float(card.get("start_sec", 0.0))
            c_end = float(card.get("end_sec", 0.0))
            if c_end <= seg_start or c_start >= seg_end:
                continue
            rel_start = round(seg_offset + max(0.0, c_start - seg_start), 3)
            rel_end = round(seg_offset + min(seg_dur, c_end - seg_start), 3)
            if rel_end <= rel_start:
                continue
            projected = dict(card)
            projected["start_sec"] = rel_start
            projected["end_sec"] = rel_end
            projected["startFrame"] = int(round(rel_start * fps))
            projected["endFrame"] = max(projected["startFrame"] + 1, int(round(rel_end * fps)))
            if isinstance(card.get("words"), list):
                retimed_words = []
                for w in card["words"]:
                    if not isinstance(w, dict):
                        continue
                    ws = w.get("start_sec")
                    we = w.get("end_sec")
                    if not isinstance(ws, (int, float)) or not isinstance(we, (int, float)):
                        continue
                    if float(we) <= seg_start or float(ws) >= seg_end:
                        continue
                    w_rs = round(seg_offset + max(0.0, float(ws) - seg_start), 3)
                    w_re = round(seg_offset + min(seg_dur, float(we) - seg_start), 3)
                    if w_re > w_rs:
                        retimed_words.append({**w, "start_sec": w_rs, "end_sec": w_re})
                projected["words"] = retimed_words
            out.append(projected)
        cursor = seg_offset + seg_dur
    return out, round(cursor, 3)


def build_concat_segments_filter(
    segments: list[dict[str, float]],
    fade_sec: float = 0.0,
) -> tuple[str, str, float]:
    """Build FFmpeg trim/concat video+audio filters with 0.02s edge micro-fades (zero A/V seam drift)."""
    if not segments:
        raise ValueError("segments must be non-empty")
    v_parts = []
    a_parts = []
    v_labels = []
    a_labels = []
    total_dur = 0.0
    for i, seg in enumerate(segments):
        s = float(seg["start_sec"])
        e = float(seg["end_sec"])
        dur = max(0.0, e - s)
        v_lbl = f"[vseg{i}]"
        a_lbl = f"[aseg{i}]"
        v_parts.append(f"[0:v]trim=start={s:.3f}:end={e:.3f},setpts=PTS-STARTPTS{v_lbl}")
        micro = min(0.02, max(0.0, dur * 0.1))
        if len(segments) > 1 and micro > 0.001:
            fade_out_st = max(0.0, dur - micro)
            a_parts.append(
                f"[0:a]atrim=start={s:.3f}:end={e:.3f},asetpts=PTS-STARTPTS,"
                f"afade=t=in:st=0:d={micro:.3f},afade=t=out:st={fade_out_st:.3f}:d={micro:.3f}{a_lbl}"
            )
        else:
            a_parts.append(f"[0:a]atrim=start={s:.3f}:end={e:.3f},asetpts=PTS-STARTPTS{a_lbl}")
        v_labels.append(v_lbl)
        a_labels.append(a_lbl)
        total_dur += dur

    v_filter = ";".join(v_parts) + f";{''.join(v_labels)}concat=n={len(segments)}:v=1:a=0[vcat]"
    a_filter = ";".join(a_parts) + f";{''.join(a_labels)}concat=n={len(segments)}:v=0:a=1[acat]"
    return v_filter, a_filter, round(total_dur, 3)


def measure_subtitle_onset_error(wav_path: str, words: list[dict], *, hop_sec: float = 0.02) -> dict:
    """Measure median and IQR onset error (word.start_sec - audio_energy_onset_sec) for phrase starts."""
    import math
    import wave

    import numpy as np

    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        raw = wf.readframes(wf.getnframes())
    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    hop = max(1, int(round(hop_sec * sr)))
    rms = [
        math.sqrt(float(np.mean(samples[i : i + hop] ** 2)))
        for i in range(0, max(0, len(samples) - hop + 1), hop)
    ]
    if not rms:
        return {"count": 0, "median_sec": None, "iqr_sec": None}
    sorted_rms = sorted(rms)
    noise_floor = sorted_rms[max(0, int(0.2 * len(sorted_rms)))]
    thresh = max(noise_floor * 3.0, 0.015)

    diffs: list[float] = []
    prev_end = -10.0
    for w in sorted((x for x in words if x.get("start_sec") is not None), key=lambda x: float(x["start_sec"])):
        ws = float(w["start_sec"])
        we = float(w.get("end_sec", ws + 0.1))
        if ws - prev_end > 0.4:
            idx0 = max(0, int((ws - 0.8) / hop_sec))
            idx1 = min(len(rms), int((ws + 0.8) / hop_sec))
            for k in range(idx0, idx1):
                if rms[k] >= thresh:
                    diffs.append(round(ws - (k * hop_sec), 3))
                    break
        prev_end = max(prev_end, we)

    if not diffs:
        return {"count": 0, "median_sec": None, "iqr_sec": None}
    diffs.sort()
    n = len(diffs)
    return {
        "count": n,
        "median_sec": diffs[n // 2],
        "iqr_sec": [diffs[n // 4], diffs[(3 * n) // 4]],
    }


def materialize_non_contiguous_source(
    source_path: str,
    segments: list[dict[str, float]],
    out_path: str,
    *,
    fade_sec: float = 0.0,
) -> float:
    """Concatenate non-contiguous source segments into one continuous temp source MP4."""
    v_filter, a_filter, total_dur = build_concat_segments_filter(segments, fade_sec=fade_sec)
    filter_complex = f"{v_filter};{a_filter}"
    cmd = [
        "ffmpeg", "-y",
        "-i", source_path,
        "-filter_complex", filter_complex,
        "-map", "[vcat]",
        "-map", "[acat]",
        "-r", "60",
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-crf", "12",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-b:a", "256k",
        out_path,
    ]
    res = run_subprocess(
        cmd,
        timeout_sec=compute_media_timeout_sec(total_dur, multiplier=6.0, minimum=180.0),
        text=False,
        runner=subprocess.run,
        logger=logger,
        context="ffmpeg_concat_segments",
    )
    if res.returncode != 0 or not Path(out_path).exists():
        raise RuntimeError(
            f"Segment concat failed (rc={res.returncode}): {decode_stderr_excerpt(res.stderr, 300)}"
        )
    return total_dur



# Known Whisper garble from real exports. These tokens never display
# as-is: each is dropped, or mapped only when surrounding context
# supports the mapping. Nothing here invents a word the context does
# not already contain.
_KNOWN_GARBLE_DROP = {"kodanya", "kaset"}
_GARBLE_CONTEXT_WORDS = {
    # flibi -> Flip only with flip in context or a verb slot before it
    # ("tanpa flibi", "boleh flibi" in the 2026-12-14 export, hook:
    # "GAK BOLEH FLIP?").
    "flibi": ("flip", {"tanpa", "boleh", "jangan", "mau", "bisa", "nggak", "gak", "ga"}),
    "flibby": ("flip", {"tanpa", "boleh", "jangan", "mau", "bisa", "nggak", "gak", "ga"}),
}
_EDITED_TEXT_KEYS = ("edited_text", "editedText", "display_text", "displayText", "corrected_text")


def _norm_token(value) -> str:
    return re.sub(r"[^a-z0-9]", "", str(value or "").strip().lower())


def _correction_map(proper_noun_corrections) -> dict:
    """Normalize correction payloads: {asli: koreksi} dict, or list of
    {asli/from/original, koreksi/to/corrected} (Qwen proper-noun shape)."""
    out = {}
    if isinstance(proper_noun_corrections, dict):
        items = proper_noun_corrections.items()
        for src, dst in items:
            if _norm_token(src) and str(dst or "").strip():
                out[_norm_token(src)] = str(dst).strip()
    elif isinstance(proper_noun_corrections, list):
        for entry in proper_noun_corrections:
            if not isinstance(entry, dict):
                continue
            src = entry.get("asli") or entry.get("from") or entry.get("original")
            dst = entry.get("koreksi") or entry.get("to") or entry.get("corrected")
            if _norm_token(src) and str(dst or "").strip():
                out[_norm_token(src)] = str(dst).strip()
    return out


def _word_confidence(word: dict):
    for key in ("confidence", "probability", "token_probability", "score"):
        value = word.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return float(value)
    return None


def prepare_subtitle_cards_for_render(cards, proper_noun_corrections=None,
                                      context_text="", word_edits=None):
    """Render-boundary subtitle preparation. Returns (cards, report).

    Order of authority per word: (1) per-word edited text from the
    payload (word.edited_text/... or card.word_edits[index].text, or
    candidate word_edits[card_id][index]) always wins, including an
    empty edit that removes the word; (2) supplied proper-noun
    corrections; (3) known-garble handling gated on context and
    confidence (ceng/kodanya/kaset drop, flibi -> Flip only when
    context supports it, ceng merges into a preceding fragment only
    when the joined word appears in context, e.g. gan+ceng=ganteng);
    (4) legacy hallucination drops (confidence <0.35, untimed words
    in timed cards, 3+ repeat loops). Text-only cards get the same
    token treatment. Report lists every correction/drop with reason;
    no word is ever invented beyond a supplied/context word.
    """
    corrections = _correction_map(proper_noun_corrections)
    context_tokens = {_norm_token(t) for t in re.split(r"\s+", str(context_text or ""))}
    context_tokens.discard("")
    # Context also includes the cards themselves (a later clear "flip"
    # supports an earlier garbled one), minus the garble tokens.
    for card in cards or []:
        if isinstance(card, dict):
            for tok in re.split(r"\s+", str(card.get("text") or "")):
                norm = _norm_token(tok)
                if norm and norm not in _KNOWN_GARBLE_DROP and norm not in _GARBLE_CONTEXT_WORDS:
                    context_tokens.add(norm)
    report = {"dropped": 0, "corrections": []}

    def resolve_token(raw, prev_norm, conf):
        """-> (display_text or None to drop, reason or None)"""
        norm = _norm_token(raw)
        if not norm:
            return None, "empty"
        if norm in corrections:
            return corrections[norm], "proper_noun_correction"
        if norm in _GARBLE_CONTEXT_WORDS:
            target, verb_slots = _GARBLE_CONTEXT_WORDS[norm]
            if target in context_tokens or prev_norm in verb_slots:
                return target.capitalize(), "known_garble_context"
            return None, "known_garble_unsupported"
        if norm == "ceng":
            # gan + ceng -> ganteng only when that exact word is in
            # context: prev fragment is its prefix and the remaining
            # suffix (teng) is within one edit of the garble (ceng).
            if prev_norm and len(prev_norm) >= 2:
                for ctx_word in sorted(context_tokens):
                    suffix = ctx_word[len(prev_norm):]
                    if ctx_word.startswith(prev_norm) and suffix and (
                        suffix == norm
                        or (len(suffix) == len(norm)
                            and sum(a != b for a, b in zip(suffix, norm, strict=True)) <= 1)
                    ):
                        return ("__merge__", ctx_word), "known_garble_merge"
            if conf is not None and conf >= 0.85 and norm in context_tokens:
                return raw, None
            return None, "known_garble_drop"
        if norm in _KNOWN_GARBLE_DROP:
            # A real "kaset" the context actually talks about, heard
            # confidently, is not hallucination; anything else drops.
            if conf is not None and conf >= 0.85 and norm in context_tokens:
                return raw, None
            return None, "known_garble_drop"
        return raw, None

    out = []
    for card in cards or []:
        if not isinstance(card, dict):
            continue
        card_edits = {}
        if isinstance(card.get("word_edits"), dict):
            card_edits.update(card["word_edits"])
        if isinstance(word_edits, dict):
            by_card = word_edits.get(card.get("id")) or word_edits.get(card.get("card_id"))
            if isinstance(by_card, dict):
                card_edits.update(by_card)
        words = card.get("words")
        if not isinstance(words, list) or not words:
            # Text-only card: same token rules, no confidence evidence.
            tokens = str(card.get("text") or "").split()
            kept_tokens, prev_norm, changed = [], "", False
            for tok in tokens:
                display, reason = resolve_token(tok, prev_norm, None)
                if display is None:
                    report["dropped"] += 1
                    report["corrections"].append(
                        {"original": tok, "display": None, "reason": reason})
                    changed = True
                    continue
                if isinstance(display, tuple):
                    kept_tokens[-1] = display[1]
                    report["corrections"].append(
                        {"original": tok, "display": display[1], "reason": reason})
                    changed = True
                    prev_norm = display[1]
                    continue
                if display != tok:
                    report["corrections"].append(
                        {"original": tok, "display": display, "reason": reason})
                    changed = True
                kept_tokens.append(display)
                prev_norm = _norm_token(display)
            if tokens and not kept_tokens:
                continue
            out.append({**card, "text": " ".join(kept_tokens)} if changed else card)
            continue
        kept = []
        run_norm, run_len = None, 0
        for idx, word in enumerate(words):
            if not isinstance(word, dict) or not str(word.get("word") or "").strip():
                report["dropped"] += 1
                continue
            raw = str(word["word"]).strip()
            # (1) Edited text overrides everything, even low confidence.
            edited = None
            for key in _EDITED_TEXT_KEYS:
                if key in word and isinstance(word[key], str):
                    edited = word[key].strip()
                    break
            if edited is None:
                edit_entry = card_edits.get(idx, card_edits.get(str(idx)))
                if isinstance(edit_entry, dict) and isinstance(edit_entry.get("text"), str):
                    edited = edit_entry["text"].strip()
                elif isinstance(edit_entry, str):
                    edited = edit_entry.strip()
            if edited is not None:
                if not edited:
                    report["dropped"] += 1
                    report["corrections"].append(
                        {"original": raw, "display": None, "reason": "edited_text"})
                    continue
                kept.append({**word, "word": edited, "original_word": raw})
                if edited != raw:
                    report["corrections"].append(
                        {"original": raw, "display": edited, "reason": "edited_text"})
                run_norm, run_len = _norm_token(edited), 1
                continue
            conf = _word_confidence(word)
            prev_norm = _norm_token(kept[-1]["word"]) if kept else ""
            display, reason = resolve_token(raw, prev_norm, conf)
            if display is None:
                report["dropped"] += 1
                report["corrections"].append(
                    {"original": raw, "display": None, "reason": reason})
                continue
            if isinstance(display, tuple):
                if kept:
                    kept[-1] = {**kept[-1], "word": display[1]}
                report["corrections"].append(
                    {"original": raw, "display": display[1], "reason": reason})
                continue
            if conf is not None and conf < 0.35 and reason != "proper_noun_correction":
                report["dropped"] += 1
                report["corrections"].append(
                    {"original": raw, "display": None, "reason": "low_confidence"})
                continue
            if word.get("start_sec") is None or word.get("end_sec") is None:
                report["dropped"] += 1
                continue
            norm = _norm_token(display)
            run_len = run_len + 1 if norm == run_norm else 1
            run_norm = norm
            if run_len >= 3:
                report["dropped"] += 1
                continue
            if display != raw:
                report["corrections"].append(
                    {"original": raw, "display": display, "reason": reason})
                kept.append({**word, "word": display, "original_word": raw})
            else:
                kept.append(word)
        if not kept:
            continue
        if len(kept) != len(words) or any(
            str(w.get("word")) != str(o.get("word"))
            for w, o in zip(kept, words, strict=False)
        ):
            card = {**card, "words": kept,
                    "text": " ".join(str(w["word"]).strip() for w in kept)}
        out.append(card)
    return out, report


def filter_hallucinated_words(cards: list, proper_noun_corrections=None,
                              context_text="", word_edits=None) -> tuple[list, int]:
    """(cards, dropped_count).

    With context/corrections/edits supplied this is the render
    preparation above (known garble never displays). Without them it
    keeps the legacy contract exactly: drop confidence <0.35, untimed
    words in timed cards, and 3+ repeat loops (keep first).
    """
    if proper_noun_corrections or context_text or word_edits:
        prepared, report = prepare_subtitle_cards_for_render(
            cards, proper_noun_corrections=proper_noun_corrections,
            context_text=context_text, word_edits=word_edits,
        )
        return prepared, report["dropped"]
    out: list = []
    dropped = 0
    for card in cards or []:
        if not isinstance(card, dict):
            continue
        words = card.get("words")
        if not isinstance(words, list) or not words:
            out.append(card)
            continue
        kept: list = []
        run_norm, run_len = None, 0
        for word in words:
            if not isinstance(word, dict) or not str(word.get("word") or "").strip():
                dropped += 1
                continue
            norm = _norm_token(word["word"])
            run_len = run_len + 1 if norm == run_norm else 1
            run_norm = norm
            conf = _word_confidence(word)
            if conf is not None and conf < 0.35:
                dropped += 1
                continue
            if word.get("start_sec") is None or word.get("end_sec") is None:
                dropped += 1
                continue
            if run_len >= 3:
                dropped += 1
                continue
            kept.append(word)
        if not kept:
            continue
        if len(kept) != len(words):
            card = {**card, "words": kept,
                    "text": " ".join(str(w["word"]).strip() for w in kept)}
        out.append(card)
    return out, dropped



_SFX_PEAK_AFTER_BUS = {"whoosh": 0.102, "tick": 0.085, "pop": 0.17, "sub": 0.35}


def _payload_flag(candidate, style, *names):
    for source in (candidate, style):
        if isinstance(source, dict):
            for name in names:
                if name in source:
                    return source[name] is not False
    return True


def plan_render_events(candidate, duration_sec, hook_duration_sec,
                       reframe_times_sec, bumbu_plan, reference_events,
                       has_bgm=False):
    """Event-mapped SFX + camera punch/reframe + flash/tint markers.

    SFX bind to real beats only (hook transition, camera edit points,
    explicit emphasis, reference cues), kinds vary by reason and never
    repeat identically back-to-back, capped at 4 and spaced >=2s
    (tidak lebay). Camera scale steps land only on supplied edit
    points (dialogue restarts / scene beats), alternate wide<->tight,
    and hold the whole beat: no animated zoom mid-dialogue, no fake
    cut. Flash/tint markers come from reference events; one short
    flash marks the hook-to-clip transition when no reference flash
    exists. Every family is disableable via payload flags
    (effects_enabled, sfx_enabled, camera_enabled/reframe_enabled,
    flash_enabled, tint_enabled, hook_animation_enabled, plus
    disabled_edit_markers / disabled_sfx_times_sec).
    """
    style = candidate.get("subtitle_style") if isinstance(
        candidate.get("subtitle_style"), dict) else {}
    effects = _payload_flag(candidate, style, "effects_enabled", "effectsEnabled")
    flags = {
        "effects_enabled": effects,
        "sfx_enabled": effects and _payload_flag(
            candidate, style, "sfx_enabled", "sfxEnabled"),
        "camera_enabled": effects and _payload_flag(
            candidate, style, "camera_enabled", "cameraEnabled",
            "reframe_enabled", "reframeEnabled"),
        "flash_enabled": effects and _payload_flag(
            candidate, style, "flash_enabled", "flashEnabled"),
        "tint_enabled": effects and _payload_flag(
            candidate, style, "tint_enabled", "tintEnabled"),
        "hook_animation_enabled": _payload_flag(
            candidate, style, "hook_animation_enabled", "hookAnimationEnabled",
            "hook_animation", "hookAnimation"),
    }
    disabled_markers = set(candidate.get("disabled_edit_markers") or [])
    disabled_sfx_times = {
        round(float(t), 3) for t in (candidate.get("disabled_sfx_times_sec") or [])
        if isinstance(t, (int, float))
    }
    filtered_reference = []
    for ev in reference_events or []:
        if not isinstance(ev, dict) or ev.get("enabled") is False:
            continue
        if ev.get("marker_id") in disabled_markers:
            continue
        kind = ev.get("kind")
        if kind == "flash" and not flags["flash_enabled"]:
            continue
        if kind == "tint" and not flags["tint_enabled"]:
            continue
        if kind == "sfx" and not flags["sfx_enabled"]:
            continue
        if not effects and kind in ("flash", "tint", "sfx", "onomatopoeia", "sticker"):
            continue
        filtered_reference.append(ev)

    if flags["camera_enabled"]:
        camera_events = select_camera_events(duration_sec, reframe_times_sec)
    else:
        camera_events = {"reframe_times_sec": [], "slow_push_start_sec": None}
    bumbu = resolve_mode1_video_bumbu()
    camera_markers = []
    for idx, at in enumerate(camera_events.get("reframe_times_sec") or []):
        tight = idx % 2 == 0
        camera_markers.append({
            "kind": "punch_in" if tight else "punch_out",
            "clip_time_sec": round(float(at), 3),
            "time_sec": round(float(at) + hook_duration_sec, 3),
            "scale_from": 1.0 if tight else bumbu["reframe_scale"],
            "scale_to": bumbu["reframe_scale"] if tight else 1.0,
            "reason": "edit_point",
            "fake_cut": False,
        })
    if camera_events.get("slow_push_start_sec") is not None:
        camera_markers.append({
            "kind": "slow_push",
            "clip_time_sec": camera_events["slow_push_start_sec"],
            "time_sec": round(camera_events["slow_push_start_sec"] + hook_duration_sec, 3),
            "scale_from": 1.0,
            "scale_to": round(1.0 + bumbu["slow_push_total"], 3),
            "reason": "tail_push",
            "fake_cut": False,
        })

    sfx_events = []
    if flags["sfx_enabled"]:
        if hook_duration_sec > 0 and not has_bgm:
            sfx_events.append({"time_sec": round(hook_duration_sec, 3),
                               "kind": "whoosh", "reason": "hook_transition"})
        reframe_kinds = ("whoosh", "pop", "whoosh", "tick")
        for idx, marker in enumerate(camera_markers):
            if marker["kind"] == "slow_push":
                continue
            sfx_events.append({
                "time_sec": marker["time_sec"],
                "kind": reframe_kinds[idx % len(reframe_kinds)],
                "reason": "camera_reframe",
            })
        for ev in filtered_reference:
            if ev.get("kind") == "sfx":
                sfx_events.append({
                    "time_sec": round(float(ev.get("at_sec", 0)), 3),
                    "kind": str(ev.get("sfx_kind", "pop")),
                    "reason": "reference_preset",
                })
        explicit = (bumbu_plan or {}).get("explicit_emphasis_times_sec") or []
        for idx, at in enumerate(explicit):
            sfx_events.append({
                "time_sec": round(float(at) + hook_duration_sec, 3),
                "kind": "sub" if idx == len(explicit) - 1 else "tick",
                "reason": "explicit_emphasis",
            })
    sfx_events = [e for e in sfx_events if e["time_sec"] not in disabled_sfx_times]
    sfx_events.sort(key=lambda e: e["time_sec"])
    spaced = []
    for event in sfx_events:
        if spaced and event["time_sec"] - spaced[-1]["time_sec"] < 2.0:
            continue
        peak = _SFX_PEAK_AFTER_BUS.get(event["kind"], 0.1)
        spaced.append({**event, "bus_gain": SFX_BUS_GAIN,
                       "peak_amplitude": peak,
                       "peak_dbfs": round(20 * math.log10(peak), 1)})
        if len(spaced) >= 4:
            break

    flash_tint_markers = [
        {
            "kind": ev["kind"],
            "time_sec": round(float(ev.get("at_sec", 0)), 3),
            "duration_sec": float(ev.get("duration_sec", 0.12)),
            "opacity": ev.get("opacity"),
            "color": ev.get("color"),
            "reason": "reference_preset",
            "enabled": True,
        }
        for ev in filtered_reference if ev.get("kind") in ("flash", "tint")
    ]
    if (flags["flash_enabled"] and hook_duration_sec > 0
            and not any(m["kind"] == "flash" for m in flash_tint_markers)):
        flash = {"kind": "flash", "at_sec": round(hook_duration_sec, 3),
                 "duration_sec": 0.08, "opacity": 0.35}
        filtered_reference = [*filtered_reference, flash]
        flash_tint_markers.append({
            "kind": "flash", "time_sec": flash["at_sec"],
            "duration_sec": 0.08, "opacity": 0.35, "color": None,
            "reason": "hook_transition", "enabled": True,
        })
    flash_tint_markers.sort(key=lambda m: m["time_sec"])
    return {
        "flags": flags,
        "camera_events": camera_events,
        "camera_markers": camera_markers,
        "sfx_events": spaced,
        "flash_tint_markers": flash_tint_markers,
        "reference_events": filtered_reference,
    }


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
    hook_kinetic_plan = None

    resolved_bgm = bgm_path if bgm_path else candidate.get("bgm_path")
    if resolved_bgm:
        validate_bgm_asset(resolved_bgm)

    try:
        t0 = time.perf_counter()
        render_segments = normalize_render_segments(candidate, trim_start, trim_end)
        active_source_path = source_path
        active_trim_start = trim_start
        if is_non_contiguous_segments(render_segments):
            concat_source_path = str(temp_dir / f"{cid}_concat_src.mp4")
            duration = materialize_non_contiguous_source(
                source_path,
                render_segments,
                concat_source_path,
                fade_sec=0.0,
            )
            active_source_path = concat_source_path
            active_trim_start = 0.0
            raw_cards = candidate.get("subtitle_cards")
            if isinstance(raw_cards, list) and raw_cards:
                # Re-project VOD-absolute cards onto the concatenated [0, duration] clip
                # (handoff projection already clips to [trim_start, trim_end]; detect clip-relative vs VOD-abs)
                max_end = max(float(c.get("end_sec", 0.0)) for c in raw_cards if isinstance(c, dict))
                if trim_start > 1.0 and max_end <= (trim_end - trim_start) + 1.0:
                    abs_cards = [
                        {
                            **c,
                            "start_sec": float(c.get("start_sec", 0.0)) + trim_start,
                            "end_sec": float(c.get("end_sec", 0.0)) + trim_start,
                        }
                        for c in raw_cards
                        if isinstance(c, dict)
                    ]
                else:
                    abs_cards = [dict(c) for c in raw_cards if isinstance(c, dict)]
                subtitle_cards, _ = retime_subtitles_for_segments(
                    abs_cards, render_segments, fade_sec=0.0, fps=60
                )
            else:
                subtitle_cards = resolve_subtitle_cards(candidate, trim_start, trim_end)
        else:
            subtitle_cards = resolve_subtitle_cards(candidate, trim_start, trim_end)
        _context_text = " ".join(str(candidate.get(k) or "") for k in (
            "hook_text", "context_summary", "notes", "speech_text", "title"))
        subtitle_cards, subtitle_correction_report = prepare_subtitle_cards_for_render(
            subtitle_cards,
            proper_noun_corrections=candidate.get("proper_noun_corrections"),
            context_text=_context_text,
            word_edits=candidate.get("word_edits"),
        )
        hallucinated_dropped = subtitle_correction_report["dropped"]
        if hallucinated_dropped or subtitle_correction_report["corrections"]:
            print(json.dumps({"event": "subtitle_words_prepared",
                              "dropped": hallucinated_dropped,
                              "corrections": subtitle_correction_report["corrections"]}),
                  flush=True)
        hook_text = candidate.get("hook_text") or None
        # Hook is a prepended segment before the clip, not an overlay on its
        # first seconds: rendered duration is hook + clip, dialogue starts
        # after the hook, and clip-relative card/emphasis/reframe times are
        # shifted only where a render-timeline consumer needs them (ASS, SFX).
        hook_duration_sec = (
            _typography_utils.TECH_01_HOOK_WINDOW_SEC
            if hook_text and str(hook_text).strip()
            else 0.0
        )
        render_duration_sec = duration + hook_duration_sec
        # Reference preset (optional): re-validate at render boundary;
        # invalid preset fails closed rather than rendering unstyled.
        reference_events = candidate.get("reference_events") or []
        _ref_preset = candidate.get("reference_preset")
        if _ref_preset is not None:
            _ref_errors = _reference_preset.validate_reference_preset(_ref_preset)
            if _ref_errors:
                raise RuntimeError(
                    f"Invalid reference preset for candidate {cid}: {'; '.join(_ref_errors)}")
            if not isinstance(reference_events, list):
                raise RuntimeError(f"reference_events must be a list for candidate {cid}")
        bumbu_cfg = resolve_typography_settings().get("mode1_bumbu") or {}
        bumbu_plan = _typography_utils.plan_mode1_bumbu(
            subtitle_cards,
            max_emphasis_words=int(bumbu_cfg.get("max_emphasis_words_per_clip", 2)),
        )
        # Candidate-supplied beat_times_sec are treated as supplied edit
        # points (scene changes) in clip-relative seconds; plan reframe
        # times are dialogue restarts after a pause. Emphasis words during
        # continuous speech never reframe the camera.
        explicit_edit_points = candidate.get("beat_times_sec")
        reframe_times = list(bumbu_plan["reframe_times_sec"])
        if isinstance(explicit_edit_points, list):
            reframe_times = sorted(
                {
                    *reframe_times,
                    *(float(b) for b in explicit_edit_points if isinstance(b, (int, float))),
                }
            )
        # Event-mapped SFX/camera/flash-tint plan (flags disableable).
        event_plan = plan_render_events(
            candidate, duration, hook_duration_sec, reframe_times,
            bumbu_plan, reference_events, has_bgm=bool(resolved_bgm),
        )
        camera_events = event_plan["camera_events"]
        sfx_events = event_plan["sfx_events"]
        reference_events = event_plan["reference_events"]
        if not event_plan["flags"]["camera_enabled"]:
            reframe_times = []
        sfx_times = sfx_events
        t_bumbu_plan = time.perf_counter() - t0
        print(json.dumps({
            "event": "mode1_bumbu_plan",
            "candidate_id": cid,
            "emphasis_times_sec": bumbu_plan["emphasis_times_sec"],
            "reframe_times_sec": reframe_times,
            "camera_events": camera_events,
            "sfx_times_sec": [e["time_sec"] for e in sfx_events],
            "sfx_events": sfx_events,
            "camera_markers": event_plan["camera_markers"],
            "flash_tint_markers": event_plan["flash_tint_markers"],
            "effect_flags": event_plan["flags"],
            "hook_duration_sec": hook_duration_sec,
            "clip_duration_sec": duration,
            "render_duration_sec": render_duration_sec,
            "plan_sec": round(t_bumbu_plan, 4),
        }), flush=True)

        # Step 1: Audio Mastering (BGM sidechain ducking + Mode 1 SFX pops)
        emit("AUDIO_MASTERING", 15)
        t0 = time.perf_counter()
        ok_audio = master_candidate_audio(
            active_source_path,
            active_trim_start,
            duration,
            master_audio_path,
            bgm_path=resolved_bgm,
            sfx_times_sec=sfx_times,
            lead_in_sec=hook_duration_sec,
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
            hook_kinetic_plan = create_ass_subtitle_file(
                subtitle_cards, watermark_text, duration, ass_path,
                hook_text=hook_text, bumbu_plan=bumbu_plan,
                subtitle_style={
                    **(candidate.get("subtitle_style") or {}),
                    "hook_kinetic": candidate.get("hook_kinetic"),
                    "hook_words": candidate.get("hook_words"),
                    "hook_animation": event_plan["flags"]["hook_animation_enabled"],
                },
            )
            t_ass_gen = time.perf_counter() - t0

            emit("BASE_VIDEO_RENDER", 35)
            emit("TYPOGRAPHY_COMPOSITING", 65)
            t0 = time.perf_counter()
            ok_fused, actual_encoder = render_fused_qsv_ass(
                active_source_path,
                active_trim_start,
                duration,
                crop_offset_x,
                ass_path,
                master_audio_path,
                str(final_output_path),
                encoder=encoder,
                reframe_times_sec=reframe_times,
                hook_duration_sec=hook_duration_sec,
                reference_events=reference_events,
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
                active_source_path, active_trim_start, duration, crop_offset_x, str(public_base_video_path),
                encoder=encoder, reframe_times_sec=reframe_times,
                hook_duration_sec=hook_duration_sec,
                reference_events=reference_events,
            )
            t_base = time.perf_counter() - t0
            if not ok_base:
                raise RuntimeError(f"Base video rendering failed for candidate {cid} using {encoder}")

            # Step 4: Typography Compositing
            emit("TYPOGRAPHY_COMPOSITING", 65)
            props_path = str(temp_dir / f"{cid}_props.json")
            t0 = time.perf_counter()
            if hook_duration_sec > 0:
                # The Remotion composition has no prepended hook segment or
                # hook text, and its subtitle timeline is clip-relative, so
                # a hook render through Remotion would show a silent held
                # beat with mistimed captions. Route hook renders to the
                # staged ASS path, which carries the shifted timeline.
                logger.info(
                    "Candidate %s has a hook segment; using staged ASS typography "
                    "instead of Remotion (no hook support in composition)",
                    cid,
                )
                composited = False
            else:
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
                render_mode = (
                    "staged_hook_ass" if hook_duration_sec > 0
                    else "staged_remotion_fallback_ass"
                )
                t_ass0 = time.perf_counter()
                hook_kinetic_plan = create_ass_subtitle_file(
                    subtitle_cards, watermark_text, duration, ass_path,
                    hook_text=hook_text, bumbu_plan=bumbu_plan,
                    subtitle_style={
                        **(candidate.get("subtitle_style") or {}),
                        "hook_kinetic": candidate.get("hook_kinetic"),
                        "hook_words": candidate.get("hook_words"),
                        "hook_animation": event_plan["flags"]["hook_animation_enabled"],
                    },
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
                duration_sec=render_duration_sec,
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
                hook_duration_sec=hook_duration_sec,
            )
            if qa_payload is not None:
                qa_payload["hook_kinetic"] = hook_kinetic_plan
                qa_payload["camera_markers"] = event_plan["camera_markers"]
                qa_payload["flash_tint_markers"] = event_plan["flash_tint_markers"]
                qa_payload["sfx_events"] = sfx_events
                qa_payload["effect_flags"] = event_plan["flags"]
                qa_payload["subtitle_corrections"] = subtitle_correction_report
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
            # Rendered file duration: prepended hook segment + clip.
            "duration_sec": render_duration_sec,
            "clip_duration_sec": duration,
            "hook_duration_sec": hook_duration_sec,
            "encoder": actual_encoder,
            "quality_mode": DEFAULT_QUALITY_MODE,
            "video_bitrate_target": "18M" if actual_encoder == "h264_qsv" else "crf16",
            "engine": "remotion" if composited else "ffmpeg_ass",
            "subtitle_count": len(subtitle_cards),
            "mode1_bumbu": {
                "emphasis_times_sec": bumbu_plan["emphasis_times_sec"],
                "reframe_times_sec": reframe_times,
                "camera_events": camera_events,
                "sfx_times_sec": [e["time_sec"] for e in sfx_events],
                "sfx_events": sfx_events,
                "camera_markers": event_plan["camera_markers"],
                "flash_tint_markers": event_plan["flash_tint_markers"],
                "effect_flags": event_plan["flags"],
                "hook_kinetic": hook_kinetic_plan,
                "hook_duration_sec": hook_duration_sec,
                "ass_bumbu_applied": render_mode != "staged_remotion" or not composited,
            },
            "bgm_applied": bool(resolved_bgm),
            "bgm_path": str(resolved_bgm) if resolved_bgm else None,
            "bgm_ducking": "sidechaincompress threshold=0.05 ratio=4 attack=50ms release=450ms" if resolved_bgm else None,
            "sfx_events": sfx_events,
            "camera_markers": event_plan["camera_markers"],
            "flash_tint_markers": event_plan["flash_tint_markers"],
            "effect_flags": event_plan["flags"],
            "hook_kinetic": hook_kinetic_plan,
            "subtitle_corrections": subtitle_correction_report,
            "render_segments": render_segments,
            "hallucinated_words_dropped": hallucinated_dropped,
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
