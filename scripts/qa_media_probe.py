"""Media container, audio loudness/true-peak, duration, font, and config QA checks."""

import hashlib
import importlib
import json
import math
import os
import re
import struct
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

BASE_DIR: Path = Path(__file__).resolve().parent.parent
_BASE_DIR_STR = str(BASE_DIR)
if os.path.normcase(_BASE_DIR_STR) not in {
    os.path.normcase(os.path.abspath(p)) for p in sys.path if p
}:
    sys.path.insert(0, _BASE_DIR_STR)

_config_loader: Any = importlib.import_module("scripts.config_loader")
_runtime_safety: Any = importlib.import_module("scripts.runtime_safety")

logger = _runtime_safety.configure_logging("side.qa_media_probe")

STATUS_PASS = "PASS"
STATUS_FAIL = "FAIL"
STATUS_ERROR = "ERROR"
STATUS_INDETERMINATE = "INDETERMINATE"

PRODUCTION_MIN_DURATION_SEC = 15.0
PRODUCTION_MAX_DURATION_SEC = 90.0
# Container quantization tolerance: one 60fps video frame (16.7ms) plus one
# 48kHz AAC frame (21.3ms) plus MP4 timescale rounding can push a render
# trimmed to exactly a bound slightly past it in ffprobe format duration.
DURATION_TOLERANCE_SEC = 0.05
DURATION_PRECISION_EPSILON_SEC = DURATION_TOLERANCE_SEC
BITRATE_TOLERANCE_RATIO = 0.05


def _load_json(rel_path: str, base_dir: Path | None = None) -> dict[str, Any]:
    root = BASE_DIR if base_dir is None else Path(base_dir)
    return _config_loader.load_json(rel_path, base_dir=root)


def load_layout_config(base_dir: Path | None = None) -> dict[str, Any]:
    """Load config/layout.json relative to BASE_DIR or explicit base_dir."""
    return _load_json("config/layout.json", base_dir=base_dir)


def load_typography_config(base_dir: Path | None = None) -> dict[str, Any]:
    """Load config/typography.json relative to BASE_DIR or explicit base_dir."""
    return _load_json("config/typography.json", base_dir=base_dir)


def load_audio_config(base_dir: Path | None = None) -> dict[str, Any]:
    """Load config/audio.json relative to BASE_DIR or explicit base_dir."""
    return _load_json("config/audio.json", base_dir=base_dir)


def parse_bitrate_bps(value: Any) -> float:
    """Parses audio bitrate specifications like '192k', '192kbps', or 192000 into bits/sec."""
    if isinstance(value, bool):
        raise ValueError(f"Invalid bitrate value: {value!r}")
    if isinstance(value, (int, float)):
        bps = float(value)
        if not math.isfinite(bps) or bps <= 0:
            raise ValueError(f"Invalid numeric bitrate: {value!r}")
        return bps
    if not isinstance(value, str):
        raise ValueError(f"Invalid bitrate type: {value!r}")
    text = value.strip().lower()
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*(k|kbps|m|mbps)?", text)
    if not m:
        raise ValueError(f"Malformed bitrate string: {value!r}")
    num = float(m.group(1))
    unit = m.group(2) or ""
    if unit in ("k", "kbps"):
        return num * 1000.0
    if unit in ("m", "mbps"):
        return num * 1_000_000.0
    return num


def _to_finite_float(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        val = float(value)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) else None


def _to_finite_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        if isinstance(value, float) and not value.is_integer():
            return None
        return int(value)
    except (TypeError, ValueError):
        return None


def _parse_rational_fps(rate_str: Any) -> float | None:
    if not isinstance(rate_str, str) or "/" not in rate_str:
        return _to_finite_float(rate_str)
    parts = rate_str.strip().split("/")
    if len(parts) != 2:
        return None
    try:
        num = float(parts[0])
        den = float(parts[1])
    except ValueError:
        return None
    if den <= 0 or not math.isfinite(num) or not math.isfinite(den):
        return None
    fps = num / den
    return fps if math.isfinite(fps) else None


def compute_file_sha256(file_path: str) -> str:
    """Computes uppercase SHA-256 hex digest for exact output file identity verification."""
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest().upper()


def _probe_media_with(
    video_path: str,
    *,
    runner: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    run_fn = subprocess.run if runner is None else runner
    cmd = [
        "ffprobe",
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(video_path),
    ]
    try:
        res = _runtime_safety.run_subprocess(
            cmd,
            timeout_sec=_runtime_safety.FFPROBE_TIMEOUT_SEC,
            text=True,
            runner=run_fn,
            logger=logger,
            context="qa_probe_media",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.error("ffprobe failed for %s: %s", video_path, exc)
        raise RuntimeError(f"ffprobe failed: {exc}") from exc
    if res.returncode != 0:
        err = (
            _runtime_safety.decode_stderr_excerpt(res.stderr, 400)
            or f"ffprobe exited with code {res.returncode}"
        )
        raise RuntimeError(err)
    try:
        probe = json.loads(res.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"Malformed ffprobe JSON output: {exc}") from exc
    if not isinstance(probe, dict) or not isinstance(probe.get("streams"), list):
        raise RuntimeError("Malformed ffprobe payload: missing streams list")
    return probe


def probe_media(video_path: str) -> dict[str, Any]:
    """Run ffprobe on video_path and return validated container/stream JSON."""
    return _probe_media_with(video_path)


def _evaluate_container_and_streams_with(
    probe: dict[str, Any],
    layout_cfg: dict[str, Any] | None = None,
    audio_cfg: dict[str, Any] | None = None,
    *,
    layout_loader: Callable[[], dict[str, Any]] | None = None,
    audio_loader: Callable[[], dict[str, Any]] | None = None,
    bitrate_parser: Callable[[Any], float] | None = None,
) -> dict[str, Any]:
    get_layout = load_layout_config if layout_loader is None else layout_loader
    get_audio = load_audio_config if audio_loader is None else audio_loader
    parse_bps = parse_bitrate_bps if bitrate_parser is None else bitrate_parser

    layout = get_layout() if layout_cfg is None else layout_cfg
    audio = get_audio() if audio_cfg is None else audio_cfg
    canvas = layout.get("canvas", {})
    mastering = audio.get("mastering", {})

    expected_w = int(canvas["width"])
    expected_h = int(canvas["height"])
    expected_fps = float(canvas["fps"])
    expected_acodec = str(mastering["codec"]).lower()
    expected_sr = int(mastering["sample_rate_hz"])
    expected_ch = int(mastering["channels"])
    target_abps = parse_bps(mastering["bitrate"])
    min_abps = target_abps * (1.0 - BITRATE_TOLERANCE_RATIO)
    max_abps = target_abps * (1.0 + BITRATE_TOLERANCE_RATIO)

    streams = probe.get("streams")
    fmt = probe.get("format")
    if not isinstance(streams, list) or not isinstance(fmt, dict):
        return {
            "status": STATUS_ERROR,
            "passed": False,
            "error": "Malformed probe metadata: expected streams list and format dict",
            "checks": {},
        }

    format_names = [
        p.strip().lower() for p in str(fmt.get("format_name", "")).split(",") if p.strip()
    ]
    container_mp4 = "mp4" in format_names

    vstream = next(
        (s for s in streams if isinstance(s, dict) and s.get("codec_type") == "video"), None
    )
    astream = next(
        (s for s in streams if isinstance(s, dict) and s.get("codec_type") == "audio"), None
    )

    width = _to_finite_int(vstream.get("width")) if vstream else None
    height = _to_finite_int(vstream.get("height")) if vstream else None
    vcodec = str(vstream.get("codec_name", "")).lower() if vstream else ""
    fps = None
    if vstream:
        fps = _parse_rational_fps(vstream.get("avg_frame_rate"))
        if fps is None or fps <= 0:
            fps = _parse_rational_fps(vstream.get("r_frame_rate"))

    acodec = str(astream.get("codec_name", "")).lower() if astream else ""
    asr = _to_finite_int(astream.get("sample_rate")) if astream else None
    achannels = _to_finite_int(astream.get("channels")) if astream else None
    # Strictly inspect the audio stream bit_rate (never container format bit_rate).
    abitrate_bps = _to_finite_float(astream.get("bit_rate")) if astream else None

    checks = {
        "container_mp4": container_mp4,
        "video_stream_present": vstream is not None,
        "width_1080": width == expected_w,
        "height_1920": height == expected_h,
        "fps_60": (fps is not None) and (abs(fps - expected_fps) <= 0.1),
        "codec_h264": vcodec == "h264",
        "audio_stream_present": astream is not None,
        "audio_codec_aac": acodec == expected_acodec,
        "audio_sample_rate_48000": asr == expected_sr,
        "audio_stereo": achannels == expected_ch,
        "audio_stream_bitrate_valid": (
            abitrate_bps is not None and min_abps <= abitrate_bps <= max_abps
        ),
    }

    passed = all(checks.values())
    return {
        **checks,
        "status": STATUS_PASS if passed else STATUS_FAIL,
        "passed": passed,
        "checks": checks,
        "measurements": {
            "container_format_name": fmt.get("format_name"),
            "video": {
                "codec": vcodec or None,
                "width": width,
                "height": height,
                "fps": round(fps, 4) if fps is not None else None,
            },
            "audio": {
                "present": astream is not None,
                "codec": acodec or None,
                "sample_rate_hz": asr,
                "channels": achannels,
                "bit_rate_bps": abitrate_bps,
                "bit_rate_kbps": round(abitrate_bps / 1000.0, 3)
                if abitrate_bps is not None
                else None,
                "target_kbps_range": [round(min_abps / 1000.0, 1), round(max_abps / 1000.0, 1)],
            },
        },
    }


def evaluate_container_and_streams(
    probe: dict[str, Any],
    layout_cfg: dict[str, Any] | None = None,
    audio_cfg: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Validates container format, video geometry, frame rate, and audio stream properties
    strictly against config/layout.json and config/audio.json.
    """
    return _evaluate_container_and_streams_with(probe, layout_cfg=layout_cfg, audio_cfg=audio_cfg)


def _verify_container_and_streams_with(
    video_path: str,
    *,
    prober: Callable[[str], dict[str, Any]] | None = None,
    evaluator: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    probe_fn = probe_media if prober is None else prober
    eval_fn = evaluate_container_and_streams if evaluator is None else evaluator
    try:
        probe = probe_fn(video_path)
    except Exception as exc:
        return {
            "status": STATUS_ERROR,
            "passed": False,
            "error": str(exc),
            "checks": {},
        }
    return eval_fn(probe)


def verify_container_and_streams(video_path: str) -> dict[str, Any]:
    """Probe video_path and evaluate container/video/audio stream compliance."""
    return _verify_container_and_streams_with(video_path)


def evaluate_duration(
    probe: dict[str, Any],
    allow_short_fixture: bool = False,
    min_sec: float = PRODUCTION_MIN_DURATION_SEC,
    max_sec: float = PRODUCTION_MAX_DURATION_SEC,
) -> dict[str, Any]:
    """
    Validates Gate 7 output media duration (15.0 to 90.0 seconds in production mode).

    Semantics: gate 7 measures the total rendered container duration
    (ffprobe format duration), which is clip + prepended hook segment when a
    hook is present. Bounds are inclusive with DURATION_TOLERANCE_SEC of
    container quantization tolerance on each side, so a 90.0s candidate with
    a 1.5s hook (91.5s total) fails and candidate selection must cap the
    clip at 90.0 - hook_duration_sec. Short fixtures (< 15.0 s) pass ONLY
    when allow_short_fixture=True explicitly; over-max always FAILs.
    """
    fmt = probe.get("format") if isinstance(probe, dict) else None
    raw_dur = fmt.get("duration") if isinstance(fmt, dict) else None
    duration_sec = _to_finite_float(raw_dur)

    mode = "test_short_fixture" if allow_short_fixture else "production"
    if duration_sec is None or duration_sec <= 0.0:
        return {
            "status": STATUS_ERROR,
            "passed": False,
            "mode": mode,
            "short_fixture_override_used": bool(allow_short_fixture),
            "production_compliant": False,
            "duration_sec": duration_sec,
            "min_sec": min_sec,
            "max_sec": max_sec,
            "tolerance_sec": DURATION_TOLERANCE_SEC,
            "semantics": "total_rendered_container_duration_including_hook",
            "error": f"Invalid or non-positive media duration: {raw_dur!r}",
        }

    in_production_range = (
        (min_sec - DURATION_PRECISION_EPSILON_SEC)
        <= duration_sec
        <= (max_sec + DURATION_PRECISION_EPSILON_SEC)
    )
    not_too_long = duration_sec <= (max_sec + DURATION_PRECISION_EPSILON_SEC)

    if allow_short_fixture:
        passed = bool(duration_sec > 0.0 and not_too_long)
    else:
        passed = bool(in_production_range)

    reason = None
    if not passed:
        if not not_too_long:
            reason = f"Duration {duration_sec:.3f}s exceeds maximum {max_sec:.1f}s"
        else:
            reason = f"Duration {duration_sec:.3f}s is below production minimum {min_sec:.1f}s"

    out: dict[str, Any] = {
        "status": STATUS_PASS if passed else STATUS_FAIL,
        "passed": passed,
        "mode": mode,
        "short_fixture_override_used": bool(allow_short_fixture),
        "production_compliant": bool(in_production_range),
        "duration_sec": round(duration_sec, 6),
        "min_sec": min_sec,
        "max_sec": max_sec,
        "tolerance_sec": DURATION_TOLERANCE_SEC,
        "semantics": "total_rendered_container_duration_including_hook",
    }
    if reason:
        out["reason"] = reason
    return out


def evaluate_audio_bitrate_packets(
    packets: list[dict[str, Any]],
    average_bps: float | None,
    target_bps: float,
    sample_rate_hz: int = 48000,
) -> dict[str, Any]:
    """
    Judges AAC bitrate allocation from packet sizes.

    The native AAC encoder at -b:a 192k is average-bitrate: silent frames
    (the 1.5s prepended hook, dialogue pauses) use almost no bits, so the
    stream average of a correctly encoded short clip falls below 192k
    (measured 177.7k for 1.5s silence in 20s, 141k on a mostly-silent
    synthetic). The p95 per-frame bitrate still reflects the configured
    allocation (measured ~202k at 192k vs ~103k at 96k), so a below-bound
    average passes only when p95 frame bitrate proves 192k allocation and
    the average does not exceed the upper bound.
    """
    sizes: list[int] = []
    for packet in packets or []:
        if isinstance(packet, dict):
            size = _to_finite_int(packet.get("size"))
            if size is not None and size > 0:
                sizes.append(size)
    if not sizes or average_bps is None or not math.isfinite(average_bps):
        return {"valid": False, "packet_count": len(sizes), "reason": "no audio packet evidence"}
    sizes.sort()
    frame_sec = 1024.0 / float(sample_rate_hz)
    p95_size = sizes[min(len(sizes) - 1, int(len(sizes) * 0.95))]
    p95_bps = p95_size * 8.0 / frame_sec
    min_bps = target_bps * (1.0 - BITRATE_TOLERANCE_RATIO)
    max_bps = target_bps * (1.0 + BITRATE_TOLERANCE_RATIO)
    valid = bool(average_bps <= max_bps and p95_bps >= min_bps)
    return {
        "valid": valid,
        "packet_count": len(sizes),
        "average_bps": round(average_bps, 1),
        "p95_frame_bps": round(p95_bps, 1),
        "target_bps": target_bps,
        "min_bps": round(min_bps, 1),
        "max_bps": round(max_bps, 1),
        "basis": "p95_aac_frame_bitrate_allocation",
    }


def parse_ebur128_summary(stderr_text: str) -> dict[str, Any]:
    """
    Extracts finite EBU R128 integrated loudness (LUFS) and decoded True Peak (dBTP)
    from FFmpeg ebur128=peak=true stderr summary. Rejects missing or non-finite values.
    """
    if not isinstance(stderr_text, str) or not stderr_text.strip():
        return {"parsed": False, "error": "Empty FFmpeg ebur128 output"}

    summary_idx = stderr_text.rfind("Summary:")
    tail = stderr_text[summary_idx:] if summary_idx >= 0 else stderr_text

    integrated_token = None
    lra_token = None
    true_peak_token = None
    in_true_peak_section = False

    for line in tail.splitlines():
        if "True peak:" in line:
            in_true_peak_section = True
        elif "Integrated loudness:" in line or "Loudness range:" in line or "Sample peak:" in line:
            in_true_peak_section = False

        m_i = re.search(r"\bI:\s*([^\s]+)\s*LUFS\b", line)
        if m_i:
            integrated_token = m_i.group(1)
        m_lra = re.search(r"\bLRA:\s*([^\s]+)\s*LU\b", line)
        if m_lra:
            lra_token = m_lra.group(1)
        m_pk = re.search(r"\bPeak:\s*([^\s]+)\s*(?:dBFS|dBTP)\b", line)
        if m_pk and (in_true_peak_section or true_peak_token is None):
            true_peak_token = m_pk.group(1)

    integrated_lufs = _to_finite_float(integrated_token)
    true_peak_dbtp = _to_finite_float(true_peak_token)
    lra_lu = _to_finite_float(lra_token)

    if integrated_lufs is None or true_peak_dbtp is None:
        return {
            "parsed": False,
            "error": (
                f"Missing or non-finite ebur128 fields "
                f"(I={integrated_token!r}, Peak={true_peak_token!r})"
            ),
        }

    return {
        "parsed": True,
        "integrated_lufs": integrated_lufs,
        "lra_lu": lra_lu,
        "true_peak_dbtp": true_peak_dbtp,
    }


def _evaluate_audio_compliance_with(
    container_res: dict[str, Any],
    decoded_res: dict[str, Any],
    audio_cfg: dict[str, Any] | None = None,
    *,
    audio_loader: Callable[[], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    get_audio = load_audio_config if audio_loader is None else audio_loader
    audio = get_audio() if audio_cfg is None else audio_cfg
    mastering = audio.get("mastering", {})
    target_lufs = float(mastering["integrated_lufs"])
    lufs_tol = float(mastering["lufs_tolerance"])
    min_lufs = target_lufs - lufs_tol
    max_lufs = target_lufs + lufs_tol
    tp_ceiling = float(mastering["true_peak_limit_dbfs"])

    stream_checks = container_res.get("checks", {})
    stream_meta_ok = all(
        bool(stream_checks.get(k, False))
        for k in (
            "audio_stream_present",
            "audio_codec_aac",
            "audio_sample_rate_48000",
            "audio_stereo",
            "audio_stream_bitrate_valid",
        )
    )
    stream_present = bool(stream_checks.get("audio_stream_present", False))

    if not stream_present:
        return {
            "status": STATUS_FAIL,
            "passed": False,
            "error": "No audio stream present",
            "integrated_lufs": None,
            "true_peak": None,
            "true_peak_dbtp": None,
            "true_peak_safe": False,
            "lufs_in_range": False,
            "stream_metadata_compliant": False,
            "checks": {
                "audio_stream_present": False,
                "audio_codec_aac": False,
                "audio_sample_rate_48000": False,
                "audio_stereo": False,
                "audio_stream_bitrate_valid": False,
                "measurement_valid": False,
                "loudness_in_range": False,
                "true_peak_safe": False,
            },
        }

    if not decoded_res.get("parsed", False):
        return {
            "status": STATUS_ERROR,
            "passed": False,
            "error": decoded_res.get("error", "Audio EBU R128 measurement failed"),
            "integrated_lufs": None,
            "true_peak": None,
            "true_peak_dbtp": None,
            "true_peak_safe": False,
            "lufs_in_range": False,
            "stream_metadata_compliant": stream_meta_ok,
            "checks": {
                "audio_stream_present": True,
                "audio_codec_aac": bool(stream_checks.get("audio_codec_aac", False)),
                "audio_sample_rate_48000": bool(
                    stream_checks.get("audio_sample_rate_48000", False)
                ),
                "audio_stereo": bool(stream_checks.get("audio_stereo", False)),
                "audio_stream_bitrate_valid": bool(
                    stream_checks.get("audio_stream_bitrate_valid", False)
                ),
                "measurement_valid": False,
                "loudness_in_range": False,
                "true_peak_safe": False,
            },
        }

    lufs = float(decoded_res["integrated_lufs"])
    tp = float(decoded_res["true_peak_dbtp"])
    lufs_in_range = (min_lufs - 1e-6) <= lufs <= (max_lufs + 1e-6)
    tp_safe = tp <= (tp_ceiling + 1e-6)

    checks = {
        "audio_stream_present": True,
        "audio_codec_aac": bool(stream_checks.get("audio_codec_aac", False)),
        "audio_sample_rate_48000": bool(stream_checks.get("audio_sample_rate_48000", False)),
        "audio_stereo": bool(stream_checks.get("audio_stereo", False)),
        "audio_stream_bitrate_valid": bool(stream_checks.get("audio_stream_bitrate_valid", False)),
        "measurement_valid": True,
        "loudness_in_range": lufs_in_range,
        "true_peak_safe": tp_safe,
    }
    passed = all(checks.values())

    return {
        "status": STATUS_PASS if passed else STATUS_FAIL,
        "passed": passed,
        "integrated_lufs": lufs,
        "lra_lu": decoded_res.get("lra_lu"),
        "true_peak": tp,
        "true_peak_dbtp": tp,
        "true_peak_ceiling_dbtp": tp_ceiling,
        "lufs_range_target": [min_lufs, max_lufs],
        "true_peak_safe": tp_safe,
        "lufs_in_range": lufs_in_range,
        "stream_metadata_compliant": stream_meta_ok,
        "checks": checks,
    }


def evaluate_audio_compliance(
    container_res: dict[str, Any],
    decoded_res: dict[str, Any],
    audio_cfg: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Combines audio stream metadata checks (AAC, 48 kHz, stereo, 182.4..201.6 kbps)
    with decoded EBU R128 loudness ([-17.0, -15.0] LUFS) and True Peak (<= -2.5 dBTP).
    """
    return _evaluate_audio_compliance_with(container_res, decoded_res, audio_cfg=audio_cfg)


def _measure_audio_ebur128_with(
    video_path: str,
    *,
    runner: Callable[..., Any] | None = None,
    summary_parser: Callable[[str], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    run_fn = subprocess.run if runner is None else runner
    parse_fn = parse_ebur128_summary if summary_parser is None else summary_parser
    cmd = [
        "ffmpeg",
        "-v",
        "info",
        "-i",
        str(video_path),
        "-af",
        "ebur128=peak=true",
        "-f",
        "null",
        "-",
    ]
    try:
        res = _runtime_safety.run_subprocess(
            cmd,
            timeout_sec=_runtime_safety.AUDIO_MEASURE_TIMEOUT_SEC,
            text=True,
            runner=run_fn,
            logger=logger,
            context="qa_ebur128",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.error("FFmpeg ebur128 measurement failed for %s: %s", video_path, exc)
        return {
            "parsed": False,
            "error": f"FFmpeg ebur128 failed: {exc}",
        }
    if res.returncode != 0:
        tail_err = "\n".join(res.stderr.splitlines()[-5:]).strip()
        return {
            "parsed": False,
            "error": f"FFmpeg ebur128 failed (rc={res.returncode}): {tail_err}",
        }
    return parse_fn(res.stderr)


def measure_audio_ebur128(video_path: str) -> dict[str, Any]:
    """Run FFmpeg ebur128=peak=true on video_path and parse summary metrics."""
    return _measure_audio_ebur128_with(video_path)


def _verify_audio_loudness_with(
    video_path: str,
    container_res: dict[str, Any] | None = None,
    *,
    container_verifier: Callable[[str], dict[str, Any]] | None = None,
    ebur_measurer: Callable[[str], dict[str, Any]] | None = None,
    audio_evaluator: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    verify_c = verify_container_and_streams if container_verifier is None else container_verifier
    measure_fn = measure_audio_ebur128 if ebur_measurer is None else ebur_measurer
    eval_audio = evaluate_audio_compliance if audio_evaluator is None else audio_evaluator

    c_res = verify_c(video_path) if container_res is None else container_res
    if c_res.get("status") == STATUS_ERROR:
        return {
            "status": STATUS_ERROR,
            "passed": False,
            "error": c_res.get("error", "Media probe failed"),
            "integrated_lufs": None,
            "true_peak": None,
            "true_peak_dbtp": None,
            "true_peak_safe": False,
            "lufs_in_range": False,
            "checks": {},
        }
    if not c_res.get("checks", {}).get("audio_stream_present", False):
        return eval_audio(c_res, {"parsed": False})
    decoded = measure_fn(video_path)
    return eval_audio(c_res, decoded)


def verify_audio_loudness(
    video_path: str, container_res: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Verify audio stream metadata, EBU R128 loudness, and True Peak ceiling."""
    return _verify_audio_loudness_with(video_path, container_res=container_res)


def _verify_font_asset_integrity_with(
    typo_cfg: dict[str, Any] | None = None,
    base_dir: Path | None = None,
    *,
    default_base_dir: Path | None = None,
    typo_loader: Callable[[Path], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    base_fallback = BASE_DIR if default_base_dir is None else default_base_dir
    get_typo = load_typography_config if typo_loader is None else typo_loader
    root = base_fallback if base_dir is None else Path(base_dir)
    typo = get_typo(root) if typo_cfg is None else typo_cfg

    mont_path = root / "public/fonts/Montserrat-Bold.ttf"
    if not mont_path.exists():
        return {"valid": False, "error": "Montserrat-Bold.ttf does not exist"}
    data = mont_path.read_bytes()
    if data[:4] not in [b"\x00\x01\x00\x00", b"OTTO", b"true", b"typ1"]:
        return {"valid": False, "error": "Invalid Montserrat font signature (possible HTML)"}
    h = hashlib.sha256(data).hexdigest()

    num_tables = struct.unpack(">H", data[4:6])[0]
    weight_class = None
    for i in range(num_tables):
        off = 12 + i * 16
        tag = data[off : off + 4]
        offset = struct.unpack(">I", data[off + 8 : off + 12])[0]
        if tag == b"OS/2":
            weight_class = struct.unpack(">H", data[offset + 4 : offset + 6])[0]
            break

    sub_font_rel = typo.get("subtitles", {}).get("font_file", "assets/fonts/Bungee-Regular.ttf")
    bungee_path = Path(sub_font_rel) if Path(sub_font_rel).is_absolute() else root / sub_font_rel
    bungee_valid = False
    if bungee_path.exists():
        bdata = bungee_path.read_bytes()
        bungee_valid = bdata[:4] in [b"\x00\x01\x00\x00", b"OTTO", b"true", b"typ1"]

    mont_valid = (
        weight_class == 700
        and h == "9cb7dc18ee6175ab86bea008eb7aff1992ea7b06933964d5e2e864090206c20a"
    )
    return {
        "valid": bool(mont_valid and bungee_valid),
        "montserrat_valid": mont_valid,
        "bungee_font_valid": bungee_valid,
        "sha256": h,
        "weight_class": weight_class,
        "size_bytes": len(data),
    }


def verify_font_asset_integrity(
    typo_cfg: dict[str, Any] | None = None, base_dir: Path | None = None
) -> dict[str, Any]:
    """Verify bundled Montserrat-Bold and Bungee-Regular font binary integrity."""
    return _verify_font_asset_integrity_with(typo_cfg=typo_cfg, base_dir=base_dir)


def _verify_configuration_compliance_with(
    base_dir: Path | None = None,
    *,
    default_base_dir: Path | None = None,
    typo_loader: Callable[[Path], dict[str, Any]] | None = None,
    layout_loader: Callable[[Path], dict[str, Any]] | None = None,
    audio_loader: Callable[[Path], dict[str, Any]] | None = None,
    font_verifier: Callable[..., dict[str, Any]] | None = None,
) -> dict[str, Any]:
    base_fallback = BASE_DIR if default_base_dir is None else default_base_dir
    get_typo = load_typography_config if typo_loader is None else typo_loader
    get_layout = load_layout_config if layout_loader is None else layout_loader
    get_audio = load_audio_config if audio_loader is None else audio_loader
    verify_fonts = verify_font_asset_integrity if font_verifier is None else font_verifier

    root = base_fallback if base_dir is None else Path(base_dir)
    try:
        typo = get_typo(root)
        layout = get_layout(root)
        audio = get_audio(root)
        with open(root / "scripts/qsv_pipeline.py", encoding="utf-8") as f:
            qsv_code = f.read()
        with open(root / "src/components/Subtitle.tsx", encoding="utf-8") as f:
            sub_code = f.read()
    except Exception as exc:
        return {
            "status": STATUS_ERROR,
            "passed": False,
            "error": f"Failed reading authoritative configs/sources: {exc}",
            "checks": {},
        }

    wm = typo.get("watermark", {})
    sub = typo.get("subtitles", {})
    tb = layout.get("bands", {}).get("top_blur", {})
    canvas = layout.get("canvas", {})
    mastering = audio.get("mastering", {})

    font_status = verify_fonts(typo_cfg=typo, base_dir=root)
    shadow = sub.get("shadow", {})

    checks = {
        "watermark_text_exact": wm.get("text") == "[ SIDE ] • oX",
        "watermark_font_montserrat_700": (
            wm.get("font_family") == "Montserrat" and wm.get("font_weight") == 700
        ),
        "watermark_font_file_valid": font_status["valid"],
        "watermark_font_size_38": wm.get("font_size_px") == 38,
        "watermark_opacity_90": wm.get("opacity") == 0.90,
        "watermark_shadow_disabled": wm.get("shadow", {}).get("enabled") is False,
        "watermark_anchor_y_428": wm.get("anchor_y") == 428,
        "subtitle_font_bungee": sub.get("font_family") == "Bungee Regular",
        "subtitle_font_size_60": sub.get("font_size_px") == 60,
        "subtitle_stroke_width_0_no_outline": sub.get("stroke_width_px") == 0,
        "subtitle_paint_order_enforced": 'paintOrder: "stroke fill"' in sub_code,
        "subtitle_shadow_enabled": shadow.get("enabled") is True,
        "subtitle_shadow_soft_directional": (
            shadow.get("offset_x_px") == 2
            and shadow.get("offset_y_px") == 2
            and shadow.get("blur_px") == 0
            and shadow.get("color") == "rgba(0, 0, 0, 0.60)"
        ),
        "subtitle_anchor_y_1562": sub.get("anchor_y") == 1562,
        "audio_config_48khz_stereo_aac": (
            mastering.get("codec") == "aac"
            and mastering.get("sample_rate_hz") == 48000
            and mastering.get("channels") == 2
            and mastering.get("integrated_lufs") == -16.0
            and mastering.get("lufs_tolerance") == 1.0
            and mastering.get("true_peak_limit_dbfs") == -2.5
        ),
        "background_filter_gblur_12": (
            tb.get("filter_type") == "gblur" and tb.get("blur_sigma") == 12
        ),
        "background_brightness_offset_neg_02": tb.get("brightness_offset") == -0.02,
        "canvas_1080x1920_60fps": (
            canvas.get("width") == 1080 and canvas.get("height") == 1920 and canvas.get("fps") == 60
        ),
        "no_obsolete_boxblur_in_qsv": "boxblur=25:25" not in qsv_code,
        "no_obsolete_brightness_neg_15_in_qsv": "brightness=-0.15" not in qsv_code,
    }

    all_passed = all(checks.values())
    return {
        "status": STATUS_PASS if all_passed else STATUS_FAIL,
        "passed": all_passed,
        "checks": checks,
    }


def verify_configuration_compliance(base_dir: Path | None = None) -> dict[str, Any]:
    """Verify frozen visual, audio, font, and pipeline configuration invariants."""
    return _verify_configuration_compliance_with(base_dir=base_dir)
