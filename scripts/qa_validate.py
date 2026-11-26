"""
Automated 7-Gate QA Validation Suite for SIDE AI Video Editor.

Reconciles runtime validation against authoritative config SSOTs:
- config/layout.json (1080x1920, 60 fps, 3-band blur/crop geometry)
- config/typography.json (Montserrat watermark, Bungee subtitles, CSS 6px stroke -> ~3px exterior)
- config/audio.json (48000 Hz stereo AAC @ 192 kbps +/- 5%, -16.0 +/- 1.0 LUFS, <= -2.5 dBTP)
- Production Gate 7 duration (15.0 to 90.0 s, with explicit test-only short-fixture override)
"""

import argparse
import concurrent.futures
import hashlib
import json
import math
import re
import struct
import subprocess
import sys
import zlib
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from scripts.runtime_safety import (
    AUDIO_MEASURE_TIMEOUT_SEC,
    FFMPEG_FRAME_EXTRACT_TIMEOUT_SEC,
    FFPROBE_TIMEOUT_SEC,
    configure_logging,
    decode_stderr_excerpt,
    run_subprocess,
)

logger = configure_logging("side.qa_validate")

STATUS_PASS = "PASS"
STATUS_FAIL = "FAIL"
STATUS_ERROR = "ERROR"
STATUS_INDETERMINATE = "INDETERMINATE"

PRODUCTION_MIN_DURATION_SEC = 15.0
PRODUCTION_MAX_DURATION_SEC = 90.0
DURATION_PRECISION_EPSILON_SEC = 1e-4
BITRATE_TOLERANCE_RATIO = 0.05
MAX_QA_WORKER_THREADS = 4


def _load_json(rel_path: str, base_dir: Path = None) -> dict:
    root = BASE_DIR if base_dir is None else Path(base_dir)
    path = root / rel_path
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object in {path}")
    return data


def load_layout_config(base_dir: Path = None) -> dict:
    return _load_json("config/layout.json", base_dir=base_dir)


def load_typography_config(base_dir: Path = None) -> dict:
    return _load_json("config/typography.json", base_dir=base_dir)


def load_audio_config(base_dir: Path = None) -> dict:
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


def parse_png(path: str) -> tuple[int, int, list[bytes]]:
    """
    Decodes an 8-bit non-interlaced RGB or RGBA PNG into (width, height, rgb_rows).
    Raises ValueError on malformed or unsupported PNG structures.
    """
    with open(path, "rb") as f:
        sig = f.read(8)
        if sig != b"\x89PNG\r\n\x1a\n":
            raise ValueError(f"{path} is not a PNG file")
        idat = []
        width = height = None
        bit_depth = color_type = interlace = None
        seen_iend = False
        while True:
            lb = f.read(4)
            if not lb:
                break
            if len(lb) < 4:
                raise ValueError(f"{path} has truncated chunk header")
            length = struct.unpack(">I", lb)[0]
            t = f.read(4)
            d = f.read(length)
            crc = f.read(4)
            if len(t) < 4 or len(d) < length or len(crc) < 4:
                raise ValueError(f"{path} has truncated PNG chunk {t!r}")
            if t == b"IHDR":
                if length < 13:
                    raise ValueError(f"{path} has malformed IHDR")
                width, height, bit_depth, color_type, _comp, _filt, interlace = struct.unpack(">IIBBBBB", d[:13])
            elif t == b"IDAT":
                idat.append(d)
            elif t == b"IEND":
                seen_iend = True
                break

    if not seen_iend or width is None or height is None or width <= 0 or height <= 0:
        raise ValueError(f"{path} is incomplete or missing PNG headers")
    if bit_depth != 8 or interlace != 0 or color_type not in (2, 6):
        raise ValueError(
            f"{path} uses unsupported PNG format (bit_depth={bit_depth}, color_type={color_type}, interlace={interlace})"
        )

    channels = 3 if color_type == 2 else 4
    raw = zlib.decompress(b"".join(idat))
    stride = width * channels
    expected_len = height * (1 + stride)
    if len(raw) < expected_len:
        raise ValueError(f"{path} decompressed raster truncated ({len(raw)} < {expected_len})")

    rows: list[bytes] = []
    off = 0
    prev = bytearray(stride)
    for _y in range(height):
        filt = raw[off]
        off += 1
        r = bytearray(raw[off:off + stride])
        off += stride
        if filt == 0:
            recon = r
        elif filt == 1:
            recon = bytearray(stride)
            for i in range(stride):
                recon[i] = (r[i] + (recon[i - channels] if i >= channels else 0)) & 0xFF
        elif filt == 2:
            recon = bytearray(stride)
            for i in range(stride):
                recon[i] = (r[i] + prev[i]) & 0xFF
        elif filt == 3:
            recon = bytearray(stride)
            for i in range(stride):
                a = recon[i - channels] if i >= channels else 0
                recon[i] = (r[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif filt == 4:
            recon = bytearray(stride)
            for i in range(stride):
                a = recon[i - channels] if i >= channels else 0
                b = prev[i]
                c = prev[i - channels] if i >= channels else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                recon[i] = (r[i] + pr) & 0xFF
        else:
            raise ValueError(f"{path} has unsupported PNG scanline filter {filt}")
        prev = recon
        if channels == 3:
            rows.append(bytes(recon))
        else:
            rgb = bytearray(width * 3)
            for x in range(width):
                rgb[x * 3:x * 3 + 3] = recon[x * 4:x * 4 + 3]
            rows.append(bytes(rgb))
    return width, height, rows


def probe_media(video_path: str) -> dict:
    cmd = [
        "ffprobe", "-v", "quiet", "-print_format", "json",
        "-show_format", "-show_streams", str(video_path),
    ]
    try:
        res = run_subprocess(
            cmd,
            timeout_sec=FFPROBE_TIMEOUT_SEC,
            text=True,
            runner=subprocess.run,
            logger=logger,
            context="qa_probe_media",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.error("ffprobe failed for %s: %s", video_path, exc)
        raise RuntimeError(f"ffprobe failed: {exc}") from exc
    if res.returncode != 0:
        err = decode_stderr_excerpt(res.stderr, 400) or f"ffprobe exited with code {res.returncode}"
        raise RuntimeError(err)
    try:
        probe = json.loads(res.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"Malformed ffprobe JSON output: {exc}") from exc
    if not isinstance(probe, dict) or not isinstance(probe.get("streams"), list):
        raise RuntimeError("Malformed ffprobe payload: missing streams list")
    return probe


def evaluate_container_and_streams(
    probe: dict,
    layout_cfg: dict = None,
    audio_cfg: dict = None,
) -> dict:
    """
    Validates container format, video geometry, frame rate, and audio stream properties
    strictly against config/layout.json and config/audio.json.
    """
    layout = load_layout_config() if layout_cfg is None else layout_cfg
    audio = load_audio_config() if audio_cfg is None else audio_cfg
    canvas = layout.get("canvas", {})
    mastering = audio.get("mastering", {})

    expected_w = int(canvas["width"])
    expected_h = int(canvas["height"])
    expected_fps = float(canvas["fps"])
    expected_acodec = str(mastering["codec"]).lower()
    expected_sr = int(mastering["sample_rate_hz"])
    expected_ch = int(mastering["channels"])
    target_abps = parse_bitrate_bps(mastering["bitrate"])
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

    format_names = [p.strip().lower() for p in str(fmt.get("format_name", "")).split(",") if p.strip()]
    container_mp4 = "mp4" in format_names

    vstream = next((s for s in streams if isinstance(s, dict) and s.get("codec_type") == "video"), None)
    astream = next((s for s in streams if isinstance(s, dict) and s.get("codec_type") == "audio"), None)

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
                "bit_rate_kbps": round(abitrate_bps / 1000.0, 3) if abitrate_bps is not None else None,
                "target_kbps_range": [round(min_abps / 1000.0, 1), round(max_abps / 1000.0, 1)],
            },
        },
    }


def verify_container_and_streams(video_path: str) -> dict:
    try:
        probe = probe_media(video_path)
    except Exception as exc:
        return {
            "status": STATUS_ERROR,
            "passed": False,
            "error": str(exc),
            "checks": {},
        }
    return evaluate_container_and_streams(probe)


def evaluate_duration(
    probe: dict,
    allow_short_fixture: bool = False,
    min_sec: float = PRODUCTION_MIN_DURATION_SEC,
    max_sec: float = PRODUCTION_MAX_DURATION_SEC,
) -> dict:
    """
    Validates Gate 7 output media duration (15.0 to 90.0 seconds in production mode).
    Short fixtures (< 15.0 s) pass ONLY when allow_short_fixture=True explicitly.
    Durations > 90.0 s always FAIL regardless of override.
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

    out = {
        "status": STATUS_PASS if passed else STATUS_FAIL,
        "passed": passed,
        "mode": mode,
        "short_fixture_override_used": bool(allow_short_fixture),
        "production_compliant": bool(in_production_range),
        "duration_sec": round(duration_sec, 6),
        "min_sec": min_sec,
        "max_sec": max_sec,
    }
    if reason:
        out["reason"] = reason
    return out


def parse_ebur128_summary(stderr_text: str) -> dict:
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


def evaluate_audio_compliance(
    container_res: dict,
    decoded_res: dict,
    audio_cfg: dict = None,
) -> dict:
    """
    Combines audio stream metadata checks (AAC, 48 kHz, stereo, 182.4..201.6 kbps)
    with decoded EBU R128 loudness ([-17.0, -15.0] LUFS) and True Peak (<= -2.5 dBTP).
    """
    audio = load_audio_config() if audio_cfg is None else audio_cfg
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
                "audio_sample_rate_48000": bool(stream_checks.get("audio_sample_rate_48000", False)),
                "audio_stereo": bool(stream_checks.get("audio_stereo", False)),
                "audio_stream_bitrate_valid": bool(stream_checks.get("audio_stream_bitrate_valid", False)),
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


def measure_audio_ebur128(video_path: str) -> dict:
    cmd = [
        "ffmpeg", "-v", "info", "-i", str(video_path),
        "-af", "ebur128=peak=true", "-f", "null", "-",
    ]
    try:
        res = run_subprocess(
            cmd,
            timeout_sec=AUDIO_MEASURE_TIMEOUT_SEC,
            text=True,
            runner=subprocess.run,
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
    return parse_ebur128_summary(res.stderr)


def verify_audio_loudness(video_path: str, container_res: dict = None) -> dict:
    c_res = verify_container_and_streams(video_path) if container_res is None else container_res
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
        return evaluate_audio_compliance(c_res, {"parsed": False})
    decoded = measure_audio_ebur128(video_path)
    return evaluate_audio_compliance(c_res, decoded)


def verify_font_asset_integrity(typo_cfg: dict = None, base_dir: Path = None) -> dict:
    root = BASE_DIR if base_dir is None else Path(base_dir)
    typo = load_typography_config(root) if typo_cfg is None else typo_cfg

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
        tag = data[off:off + 4]
        offset = struct.unpack(">I", data[off + 8:off + 12])[0]
        if tag == b"OS/2":
            weight_class = struct.unpack(">H", data[offset + 4:offset + 6])[0]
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


def verify_configuration_compliance(base_dir: Path = None) -> dict:
    root = BASE_DIR if base_dir is None else Path(base_dir)
    try:
        typo = load_typography_config(root)
        layout = load_layout_config(root)
        audio = load_audio_config(root)
        with open(root / "scripts/qsv_pipeline.py", "r", encoding="utf-8") as f:
            qsv_code = f.read()
        with open(root / "src/components/Subtitle.tsx", "r", encoding="utf-8") as f:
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

    font_status = verify_font_asset_integrity(typo_cfg=typo, base_dir=root)
    shadow = sub.get("shadow", {})

    checks = {
        "watermark_text_exact": wm.get("text") == "[ SIDE ] • oX",
        "watermark_font_montserrat_700": wm.get("font_family") == "Montserrat" and wm.get("font_weight") == 700,
        "watermark_font_file_valid": font_status["valid"],
        "watermark_font_size_38": wm.get("font_size_px") == 38,
        "watermark_opacity_90": wm.get("opacity") == 0.90,
        "watermark_shadow_disabled": wm.get("shadow", {}).get("enabled") is False,
        "watermark_anchor_y_428": wm.get("anchor_y") == 428,
        "subtitle_font_bungee": sub.get("font_family") == "Bungee Regular",
        "subtitle_font_size_54": sub.get("font_size_px") == 54,
        "subtitle_stroke_width_6": sub.get("stroke_width_px") == 6.0,
        "subtitle_paint_order_enforced": 'paintOrder: "stroke fill"' in sub_code,
        "subtitle_shadow_enabled": shadow.get("enabled") is True,
        "subtitle_shadow_directional": (
            shadow.get("offset_x_px") == 3
            and shadow.get("offset_y_px") == 3
            and shadow.get("blur_px") == 4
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
        "background_filter_gblur_12": tb.get("filter_type") == "gblur" and tb.get("blur_sigma") == 12,
        "background_brightness_offset_neg_02": tb.get("brightness_offset") == -0.02,
        "canvas_1080x1920_60fps": canvas.get("width") == 1080 and canvas.get("height") == 1920 and canvas.get("fps") == 60,
        "no_obsolete_boxblur_in_qsv": "boxblur=25:25" not in qsv_code,
        "no_obsolete_brightness_neg_15_in_qsv": "brightness=-0.15" not in qsv_code,
    }

    all_passed = all(checks.values())
    return {
        "status": STATUS_PASS if all_passed else STATUS_FAIL,
        "passed": all_passed,
        "checks": checks,
    }


def _normalize_card(
    raw_card: Any,
    fps: float,
    video_duration_sec: float | None,
    trim_start_sec: float | None = None,
    trim_end_sec: float | None = None,
) -> tuple[dict | None, str | None, bool]:
    """
    Validates and normalizes a single subtitle card into clip-relative seconds.
    Returns (normalized_card, error_msg, skipped_outside_trim).
    """
    if not isinstance(raw_card, dict):
        return None, f"Subtitle card must be an object, got {type(raw_card).__name__}", False

    text = raw_card.get("text")
    if not isinstance(text, str) or not text.strip():
        return None, "Subtitle card must have a non-empty text string", False

    has_frames = ("startFrame" in raw_card) or ("endFrame" in raw_card)
    has_secs = ("start_sec" in raw_card) or ("end_sec" in raw_card)

    if has_frames:
        sf = _to_finite_float(raw_card.get("startFrame"))
        ef = _to_finite_float(raw_card.get("endFrame"))
        if sf is None or ef is None:
            return None, f"Subtitle card has invalid startFrame/endFrame: {raw_card!r}", False
        if sf < 0 or ef <= sf:
            return None, f"Subtitle card frame bounds must satisfy 0 <= startFrame < endFrame, got {sf}..{ef}", False
        start_sec = sf / fps
        end_sec = ef / fps
    elif has_secs:
        s_val = _to_finite_float(raw_card.get("start_sec"))
        e_val = _to_finite_float(raw_card.get("end_sec"))
        if s_val is None or e_val is None:
            return None, f"Subtitle card has invalid start_sec/end_sec: {raw_card!r}", False
        if e_val <= s_val:
            return None, f"Subtitle card bounds must satisfy start_sec < end_sec, got {s_val}..{e_val}", False
        if trim_start_sec is not None and trim_end_sec is not None:
            inter_s = max(s_val, trim_start_sec)
            inter_e = min(e_val, trim_end_sec)
            if inter_e <= inter_s:
                return None, None, True
            start_sec = inter_s - trim_start_sec
            end_sec = inter_e - trim_start_sec
        else:
            if s_val < 0:
                return None, f"Subtitle card start_sec cannot be negative without trim window: {s_val}", False
            start_sec = s_val
            end_sec = e_val
    else:
        return None, "Subtitle card missing timing fields (startFrame/endFrame or start_sec/end_sec)", False

    if video_duration_sec is not None and video_duration_sec > 0:
        if start_sec >= video_duration_sec:
            return None, f"Subtitle card starts at {start_sec:.3f}s beyond clip duration {video_duration_sec:.3f}s", False
        end_sec = min(end_sec, video_duration_sec)
        if end_sec <= start_sec:
            return None, f"Subtitle card has zero clip intersection at {start_sec:.3f}s", False

    return {
        "text": text.strip(),
        "start_sec": round(start_sec, 6),
        "end_sec": round(end_sec, 6),
    }, None, False


def resolve_subtitle_metadata(
    subtitle_cards: Any = None,
    metadata_path: str = None,
    handoff_path: str = None,
    candidate_id: str = None,
    fps: float = 60.0,
    video_duration_sec: float | None = None,
) -> dict:
    """
    Resolves subtitle presence metadata explicitly from cards, a metadata JSON file,
    or a render handoff candidate. Never infers empty subtitles from missing metadata.
    """
    raw_cards = None
    source_desc = None
    trim_start = None
    trim_end = None

    if subtitle_cards is not None:
        raw_cards = subtitle_cards
        source_desc = "direct_subtitle_cards"
    elif metadata_path is not None:
        source_desc = f"metadata_file:{metadata_path}"
        try:
            payload = json.loads(Path(metadata_path).read_text(encoding="utf-8-sig"))
        except Exception as exc:
            return {"state": "INVALID", "status": STATUS_ERROR, "error": f"Failed reading subtitle metadata {metadata_path}: {exc}"}
        if isinstance(payload, list):
            raw_cards = payload
        elif isinstance(payload, dict):
            if "subtitle_cards" not in payload:
                return {"state": "MISSING", "status": STATUS_INDETERMINATE, "error": f"Metadata file {metadata_path} lacks 'subtitle_cards' key"}
            raw_cards = payload["subtitle_cards"]
            trim_start = _to_finite_float(payload.get("trim_start_sec"))
            trim_end = _to_finite_float(payload.get("trim_end_sec"))
        else:
            return {"state": "INVALID", "status": STATUS_FAIL, "error": f"Malformed subtitle metadata type in {metadata_path}"}
    elif handoff_path is not None:
        source_desc = f"handoff:{handoff_path}"
        try:
            handoff = json.loads(Path(handoff_path).read_text(encoding="utf-8-sig"))
        except Exception as exc:
            return {"state": "INVALID", "status": STATUS_ERROR, "error": f"Failed reading handoff {handoff_path}: {exc}"}
        candidates = handoff.get("approved_candidates") if isinstance(handoff, dict) else None
        if not isinstance(candidates, list) or not candidates:
            return {"state": "INVALID", "status": STATUS_FAIL, "error": "Handoff contains no approved_candidates list"}
        if candidate_id is not None:
            cand = next((c for c in candidates if isinstance(c, dict) and c.get("candidate_id") == candidate_id), None)
            if cand is None:
                return {"state": "INVALID", "status": STATUS_FAIL, "error": f"Candidate {candidate_id!r} not found in handoff"}
        elif len(candidates) == 1:
            cand = candidates[0]
        else:
            return {"state": "MISSING", "status": STATUS_INDETERMINATE, "error": "Handoff has multiple candidates; pass --candidate-id"}

        if not isinstance(cand, dict) or "subtitle_cards" not in cand:
            return {"state": "MISSING", "status": STATUS_INDETERMINATE, "error": "Handoff candidate lacks authoritative 'subtitle_cards'"}
        raw_cards = cand["subtitle_cards"]
        trim_start = _to_finite_float(cand.get("trim_start_sec"))
        trim_end = _to_finite_float(cand.get("trim_end_sec"))
    else:
        return {
            "state": "MISSING",
            "status": STATUS_INDETERMINATE,
            "error": "No subtitle metadata supplied; missing evidence cannot pass or be treated as empty subtitles",
        }

    if not isinstance(raw_cards, list):
        return {
            "state": "INVALID",
            "status": STATUS_FAIL,
            "source": source_desc,
            "error": f"subtitle_cards must be a JSON list, got {type(raw_cards).__name__}",
        }

    normalized = []
    for item in raw_cards:
        card, err, skipped = _normalize_card(item, fps, video_duration_sec, trim_start, trim_end)
        if err:
            return {
                "state": "INVALID",
                "status": STATUS_FAIL,
                "source": source_desc,
                "error": err,
            }
        if not skipped and card is not None:
            normalized.append(card)

    normalized.sort(key=lambda c: (c["start_sec"], c["end_sec"]))
    for idx in range(len(normalized) - 1):
        if normalized[idx + 1]["start_sec"] < normalized[idx]["end_sec"] - 1e-3:
            return {
                "state": "INVALID",
                "status": STATUS_FAIL,
                "source": source_desc,
                "error": f"Overlapping subtitle cards at index {idx} and {idx + 1}",
            }

    state = "EXPLICIT_EMPTY" if len(normalized) == 0 else "POPULATED"
    return {
        "state": state,
        "status": STATUS_PASS,
        "source": source_desc,
        "cards": normalized,
        "card_count": len(normalized),
    }


def select_subtitle_sample_timestamps(
    cards: list[dict],
    duration_sec: float,
    fps: float = 60.0,
) -> list[dict]:
    """
    Selects verification timestamps dynamically from subtitle intervals and interior gaps
    without hardcoded universal timestamps like t=2.0s.
    """
    if duration_sec <= 0:
        return []

    frame_dt = 1.0 / max(1.0, fps)
    safe_min = min(0.05, duration_sec * 0.1)
    safe_max = max(safe_min, duration_sec - max(frame_dt, min(0.05, duration_sec * 0.1)))

    if not cards:
        if duration_sec < 0.6:
            pts = [round(max(0.0, min(safe_max, duration_sec * 0.5)), 3)]
        else:
            pts = [round(max(safe_min, min(safe_max, duration_sec * r)), 3) for r in (0.2, 0.5, 0.8)]
        seen = []
        for ts in pts:
            if ts not in seen:
                seen.append(ts)
        return [{"timestamp_sec": ts, "expected_present": False, "reason": "explicit_empty"} for ts in seen]

    # Pick representative active cards: prioritize up to 5 (including multi-line cards when present)
    n = len(cards)
    if n <= 5:
        chosen_indices = list(range(n))
    else:
        chosen_set = {0, n - 1, n // 4, n // 2, (3 * n) // 4}
        multiline_idxs = [i for i, c in enumerate(cards) if "\n" in c["text"] or len(c["text"]) > 22]
        if multiline_idxs:
            chosen_set.add(multiline_idxs[0])
        chosen_indices = sorted(chosen_set)[:6]

    samples = []
    for idx in chosen_indices:
        c = cards[idx]
        mid = (c["start_sec"] + c["end_sec"]) / 2.0
        ts = round(max(frame_dt, min(safe_max, mid)), 3)
        samples.append({
            "timestamp_sec": ts,
            "expected_present": True,
            "card_index": idx,
            "interval": [c["start_sec"], c["end_sec"]],
            "reason": "active_card_midpoint",
        })

    # Also sample at least one uncovered gap away from card edges to verify absence outside intervals
    cursor = 0.0
    gap_candidates = []
    for c in cards:
        if c["start_sec"] - cursor >= 0.40:
            gap_candidates.append((cursor, c["start_sec"]))
        cursor = max(cursor, c["end_sec"])
    if duration_sec - cursor >= 0.40:
        gap_candidates.append((cursor, duration_sec))

    for gs, ge in gap_candidates[:2]:
        g_mid = (gs + ge) / 2.0
        # Keep >= 0.15s away from active card edges when possible
        if (g_mid - gs) >= 0.15 and (ge - g_mid) >= 0.15:
            ts = round(max(frame_dt, min(safe_max, g_mid)), 3)
            if all(abs(ts - s["timestamp_sec"]) > 0.05 for s in samples):
                samples.append({
                    "timestamp_sec": ts,
                    "expected_present": False,
                    "interval": [round(gs, 3), round(ge, 3)],
                    "reason": "off_interval_gap",
                })
                break

    samples.sort(key=lambda s: s["timestamp_sec"])
    return samples


def _is_valid_subtitle_line_box(lb: dict, scale: float) -> bool:
    """Validates core glyph-body height against calibrated Bungee metrics while allowing bounded punctuation tails."""
    total_h = int(lb["height_px"])
    core_h = int(lb.get("core_height_px", total_h))
    peak = int(lb.get("peak_fill_px", 0))
    if peak >= round(56 * scale):
        return (
            round(33 * scale) <= core_h <= round(44 * scale)
            and total_h <= round(50 * scale)
            and (total_h - core_h) <= round(12 * scale)
        )
    return round(33 * scale) <= total_h <= round(49 * scale)


def _segment_subtitle_lines(row_counts: list[int], y_offset: int, min_rows: int = 8, max_gap: int = 7) -> list[tuple[int, int]]:
    """Groups active bright-fill scanlines into per-line (y_start, y_end) vertical spans."""
    lines: list[tuple[int, int]] = []
    in_line = False
    start_r = 0
    last_active = 0
    for r, cnt in enumerate(row_counts):
        if cnt >= 6:
            if not in_line:
                in_line = True
                start_r = r
            last_active = r
        elif in_line and (r - last_active) > max_gap:
            if (last_active - start_r + 1) >= min_rows:
                lines.append((y_offset + start_r, y_offset + last_active))
            in_line = False
    if in_line and (last_active - start_r + 1) >= min_rows:
        lines.append((y_offset + start_r, y_offset + last_active))
    return lines


def analyze_frame_pixels(
    rows: list[bytes],
    width: int,
    height: int,
    expected_subtitle_present: bool,
    typo_cfg: dict = None,
    layout_cfg: dict = None,
) -> dict:
    """
    Measures watermark, background blur, and subtitle geometry/stroke from a decoded RGB frame.
    Supports both single-line and multiline subtitle blocks against config SSOTs.
    """
    typo = load_typography_config() if typo_cfg is None else typo_cfg
    layout = load_layout_config() if layout_cfg is None else layout_cfg

    canvas = layout.get("canvas", {})
    exp_w = int(canvas["width"])
    exp_h = int(canvas["height"])
    if width != exp_w or height != exp_h or len(rows) < exp_h:
        return {
            "passed": False,
            "error": f"Frame geometry mismatch: expected {exp_w}x{exp_h}, got {width}x{height}",
            "checks": {"frame_geometry_valid": False},
            "measurements": {},
        }

    wm_cfg = typo["watermark"]
    sub_cfg = typo["subtitles"]
    top_blur = layout["bands"]["top_blur"]
    bottom_blur = layout["bands"]["bottom_blur"]

    # 1. Watermark detection centered near watermark.anchor_y
    wm_anchor_y = int(wm_cfg["anchor_y"])
    wm_y0 = max(0, wm_anchor_y - 23)
    wm_y1 = min(height, wm_anchor_y + 27)
    wm_x0 = max(0, (width // 2) - 190)
    wm_x1 = min(width, (width // 2) + 190)

    wm_pixels = {}
    for y in range(wm_y0, wm_y1):
        row = rows[y]
        for x in range(wm_x0, wm_x1):
            idx = x * 3
            r, g, b = row[idx], row[idx + 1], row[idx + 2]
            lum = 0.299 * r + 0.587 * g + 0.114 * b
            if lum > 185 and abs(r - g) < 20 and abs(g - b) < 20:
                wm_pixels[(x, y)] = lum

    plus2_dark = 0
    minus2_dark = 0
    for (x, y) in wm_pixels:
        sy, sx = y + 2, x + 2
        if 0 <= sy < height and 0 <= sx < width:
            idx = sx * 3
            r, g, b = rows[sy][idx], rows[sy][idx + 1], rows[sy][idx + 2]
            if (0.299 * r + 0.587 * g + 0.114 * b) < 60:
                plus2_dark += 1
        ny, nx = y - 2, x - 2
        if 0 <= ny < height and 0 <= nx < width:
            idx = nx * 3
            r, g, b = rows[ny][idx], rows[ny][idx + 1], rows[ny][idx + 2]
            if (0.299 * r + 0.587 * g + 0.114 * b) < 60:
                minus2_dark += 1
    shadow_samples = max(0, plus2_dark - minus2_dark)

    wm_xs = [pt[0] for pt in wm_pixels]
    wm_ys = [pt[1] for pt in wm_pixels]
    wm_w = (max(wm_xs) - min(wm_xs) + 1) if wm_xs else 0
    wm_h = (max(wm_ys) - min(wm_ys) + 1) if wm_ys else 0
    wm_cx = (min(wm_xs) + max(wm_xs)) / 2.0 if wm_xs else 0.0
    wm_cy = (min(wm_ys) + max(wm_ys)) / 2.0 if wm_ys else 0.0

    # 2. Background Top Blur Metrics derived from config/layout.json (single-pass row luminance reuse)
    bg_y0 = min(height - 2, int(top_blur["y_start"]) + 60)
    bg_y1 = min(height - 1, max(bg_y0 + 1, int(top_blur["y_end"]) - 70))
    bg_x0, bg_x1 = 110, min(width - 1, 970)
    bg_span = max(0, bg_x1 - bg_x0)
    bg_count = max(0, bg_y1 - bg_y0) * bg_span
    if bg_count > 0:
        def _row_lums(row_bytes: bytes) -> list[float]:
            return [
                0.299 * row_bytes[idx] + 0.587 * row_bytes[idx + 1] + 0.114 * row_bytes[idx + 2]
                for idx in range(bg_x0 * 3, (bg_x1 + 1) * 3, 3)
            ]

        cur_lums = _row_lums(rows[bg_y0])
        diff_sum = 0.0
        lum_sum = 0.0
        for y in range(bg_y0, bg_y1):
            next_lums = _row_lums(rows[y + 1])
            for i in range(bg_span):
                lum = cur_lums[i]
                diff_sum += abs(lum - cur_lums[i + 1]) + abs(lum - next_lums[i])
                lum_sum += lum
            cur_lums = next_lums
        bg_edge_energy = diff_sum / bg_count
        bg_mean_lum = lum_sum / bg_count
    else:
        bg_edge_energy = 0.0
        bg_mean_lum = 0.0

    # 3. Subtitle Zone Detection strictly inside bottom blur band (Y=1460..1740)
    sub_scan_y0 = max(1400, int(bottom_blur["y_start"]))
    sub_scan_y1 = min(height, max(sub_scan_y0 + 1, 1740))
    sub_scan_x0, sub_scan_x1 = 20, width - 20
    sub_num_rows = sub_scan_y1 - sub_scan_y0

    fill_rows: list[list[int]] = [[] for _ in range(sub_num_rows)]
    stroke_masks = [0] * sub_num_rows
    pure_masks = [0] * sub_num_rows
    raw_fill_count = 0
    pure_stroke_count = 0

    for ry, y in enumerate(range(sub_scan_y0, sub_scan_y1)):
        row = rows[y]
        r_fills = fill_rows[ry]
        s_mask = 0
        p_mask = 0
        for x in range(sub_scan_x0, sub_scan_x1):
            idx = x * 3
            r, g, b = row[idx], row[idx + 1], row[idx + 2]
            if r > 180 and g > 180 and (0.299 * r + 0.587 * g + 0.114 * b) > 180:
                r_fills.append(x)
                raw_fill_count += 1
            elif g < 69 and r < 94 and b < 94 and abs(r - g) < 25 and abs(g - b) < 25:
                lum = 0.299 * r + 0.587 * g + 0.114 * b
                if lum < 40:
                    bit = 1 << x
                    s_mask |= bit
                    if lum < 22:
                        p_mask |= bit
                        pure_stroke_count += 1
        stroke_masks[ry] = s_mask
        pure_masks[ry] = p_mask

    # Horizontal + vertical 11x11 binary dilation over row bitmasks (exact equivalence to dx,dy in -5..5)
    dilated_x = [
        (
            m | (m << 1) | (m << 2) | (m << 3) | (m << 4) | (m << 5)
            | (m >> 1) | (m >> 2) | (m >> 3) | (m >> 4) | (m >> 5)
        ) if m else 0
        for m in stroke_masks
    ]

    outlined_rows: list[list[int]] = [[] for _ in range(sub_num_rows)]
    outlined_fill_count = 0
    for ry, r_fills in enumerate(fill_rows):
        if not r_fills:
            continue
        band_mask = 0
        y_lo = 0 if ry < 5 else ry - 5
        y_hi = sub_num_rows if ry + 6 > sub_num_rows else ry + 6
        for ny in range(y_lo, y_hi):
            band_mask |= dilated_x[ny]
        if band_mask:
            o_row = [fx for fx in r_fills if (band_mask >> fx) & 1]
            if o_row:
                outlined_rows[ry] = o_row
                outlined_fill_count += len(o_row)

    # If outlined glyphs exist, segment per-line boxes from outlined fill; fallback to raw fill if expected & unstroked
    if outlined_fill_count >= 80:
        active_rows = outlined_rows
    elif expected_subtitle_present and raw_fill_count >= 120:
        active_rows = fill_rows
    else:
        active_rows = [[] for _ in range(sub_num_rows)]

    row_counts = [len(r) for r in active_rows]
    line_y_spans = _segment_subtitle_lines(row_counts, sub_scan_y0)
    line_boxes = []
    for (ly0, ly1) in line_y_spans:
        lx0 = width
        lx1 = -1
        for y in range(ly0, ly1 + 1):
            r_pts = active_rows[y - sub_scan_y0]
            if r_pts:
                if r_pts[0] < lx0:
                    lx0 = r_pts[0]
                if r_pts[-1] > lx1:
                    lx1 = r_pts[-1]
        if lx1 < lx0:
            continue
        line_counts = [row_counts[y - sub_scan_y0] for y in range(ly0, ly1 + 1)]
        peak_fill_px = max(line_counts, default=0)
        # Exclude <25% sparse punctuation tails (commas, slashes) from glyph-body height.
        core_thresh = max(14, round(peak_fill_px * 0.25))
        core_ys = [ly0 + off for off, cnt in enumerate(line_counts) if cnt >= core_thresh]
        core_height_px = (max(core_ys) - min(core_ys) + 1) if core_ys else (ly1 - ly0 + 1)
        line_boxes.append({
            "x": [lx0, lx1],
            "width_px": lx1 - lx0 + 1,
            "y": [ly0, ly1],
            "height_px": ly1 - ly0 + 1,
            "core_height_px": core_height_px,
            "peak_fill_px": peak_fill_px,
            "center_x": round((lx0 + lx1) / 2.0, 1),
            "center_y": round((ly0 + ly1) / 2.0, 1),
        })

    sub_detected_outlined = outlined_fill_count >= 80 and len(line_boxes) >= 1
    sub_detected_any = sub_detected_outlined or (len(line_boxes) >= 1)

    if line_boxes:
        bx0 = min(b["x"][0] for b in line_boxes)
        bx1 = max(b["x"][1] for b in line_boxes)
        by0 = min(b["y"][0] for b in line_boxes)
        by1 = max(b["y"][1] for b in line_boxes)
        block_w = bx1 - bx0 + 1
        block_h = by1 - by0 + 1
        block_cx = round((bx0 + bx1) / 2.0, 1)
        block_cy = round((by0 + by1) / 2.0, 1)
    else:
        bx0 = bx1 = by0 = by1 = block_w = block_h = 0
        block_cx = block_cy = 0.0

    pitches = [
        round(line_boxes[i + 1]["center_y"] - line_boxes[i]["center_y"], 1)
        for i in range(len(line_boxes) - 1)
    ]

    # Measure pure black (#000000) exterior outline around fill boundary (CSS paintOrder stroke fill -> ~3px exterior)
    stroke_runs_rows = pure_masks if pure_stroke_count > 0 else stroke_masks
    stroke_thicknesses = []
    for ry, r_pts in enumerate(active_rows):
        if not r_pts:
            continue
        s_mask = stroke_runs_rows[ry]
        if not s_mask:
            continue
        pts_set = set(r_pts)
        for fx in r_pts:
            if (fx - 1) not in pts_set:
                k = 1
                while k < 25 and ((s_mask >> (fx - k)) & 1) and (fx - k) >= 0:
                    k += 1
                if k > 1:
                    stroke_thicknesses.append(k - 1)
            if (fx + 1) not in pts_set:
                k = 1
                while k < 25 and ((s_mask >> (fx + k)) & 1):
                    k += 1
                if k > 1:
                    stroke_thicknesses.append(k - 1)
    stroke_thicknesses.sort()
    sub_stroke_mode = max(set(stroke_thicknesses), key=stroke_thicknesses.count) if stroke_thicknesses else 0
    sub_stroke_p25 = stroke_thicknesses[len(stroke_thicknesses) // 4] if stroke_thicknesses else 0

    wm_target = wm_cfg.get("target_visual_center", {"x": width / 2.0, "y": wm_anchor_y + 2.5})
    checks = {
        "watermark_width_valid": 245 <= wm_w <= 270,
        "watermark_height_valid": 30 <= wm_h <= 42,
        "watermark_center_x_valid": abs(wm_cx - float(wm_target["x"])) <= 6.0,
        "watermark_center_y_valid": abs(wm_cy - float(wm_target["y"])) <= 6.0,
        "watermark_no_shadow": (shadow_samples <= max(30, int(len(wm_pixels) * 0.05))) if not wm_cfg.get("shadow", {}).get("enabled", False) else True,
        "background_not_overdarkened": bg_mean_lum >= 15.0,
        "background_edge_energy_retained": bg_edge_energy >= 0.15,
    }

    font_size = float(sub_cfg["font_size_px"])
    line_height = float(sub_cfg["line_height"])
    anchor_y = float(sub_cfg["anchor_y"])
    max_width_px = float(sub_cfg["max_width_px"])
    safe_margin_x = float(sub_cfg["safe_margin_x_px"])
    configured_stroke = float(sub_cfg["stroke_width_px"])
    expected_ext_stroke = configured_stroke / 2.0
    scale = font_size / 54.0

    if expected_subtitle_present:
        per_line_heights_ok = bool(line_boxes) and all(
            _is_valid_subtitle_line_box(lb, scale) for lb in line_boxes
        )
        expected_pitch = font_size * line_height
        pitch_ok = True if len(line_boxes) <= 1 else all(
            abs(p - expected_pitch) <= 6.0 for p in pitches
        )
        checks.update({
            "subtitle_present_as_expected": bool(line_boxes),
            "subtitle_line_height_valid": per_line_heights_ok,
            "subtitle_multiline_pitch_valid": pitch_ok,
            "subtitle_center_y_valid": bool(line_boxes) and abs(block_cy - anchor_y) <= 10.0,
            "subtitle_horizontal_safe_bounds": (
                bool(line_boxes)
                and block_w <= (max_width_px + 6.0)
                and bx0 >= (safe_margin_x - 6.0)
                and bx1 <= (width - safe_margin_x + 6.0)
                and abs(block_cx - (width / 2.0)) <= 16.0
            ),
            "subtitle_vertical_safe_zone": bool(line_boxes) and (1400 <= by0) and (by1 <= 1680),
            "subtitle_exterior_stroke_valid": (
                (expected_ext_stroke - 1.0) <= sub_stroke_mode <= (expected_ext_stroke + 1.0)
                or ((expected_ext_stroke - 1.0) <= sub_stroke_p25 <= (expected_ext_stroke + 1.0) and sub_stroke_mode >= 2)
            ),
        })
    else:
        checks.update({
            "subtitle_absent_as_expected": not sub_detected_outlined,
        })

    return {
        "passed": all(checks.values()),
        "checks": checks,
        "measurements": {
            "watermark": {
                "width_px": wm_w,
                "height_px": wm_h,
                "center": [wm_cx, wm_cy],
                "shadow_samples": shadow_samples,
            },
            "subtitle": {
                "expected_present": expected_subtitle_present,
                "detected_outlined": sub_detected_outlined,
                "detected_any": sub_detected_any,
                "outlined_fill_px": outlined_fill_count,
                "raw_fill_px": raw_fill_count,
                "line_count": len(line_boxes),
                "lines": line_boxes,
                "line_pitches_px": pitches,
                "block_width_px": block_w,
                "block_height_px": block_h,
                "block_bounds": {"x": [bx0, bx1], "y": [by0, by1]},
                "center_x": block_cx,
                "center_y": block_cy,
                "configured_stroke_px": configured_stroke,
                "exterior_stroke_mode_px": sub_stroke_mode,
                "exterior_stroke_note": (
                    "CSS paintOrder stroke fill renders roughly half of configured_stroke_px "
                    "(~3px exterior border for 6px CSS stroke); pixels prove exterior stroke presence "
                    "while full CSS 6px width is verified via config/typography.json."
                ),
            },
            "background": {
                "mean_lum": round(bg_mean_lum, 2),
                "edge_energy": round(bg_edge_energy, 4),
            },
        },
    }


def compute_file_sha256(file_path: str) -> str:
    """Computes uppercase SHA-256 hex digest for exact output file identity verification."""
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest().upper()


def parse_ppm_bytes(data: bytes) -> tuple[int, int, list[bytes]]:
    """
    Decodes an uncompressed binary PPM (P6) image buffer into (width, height, rgb_rows).
    Raises ValueError on malformed, unsupported, or truncated PPM payloads.
    """
    n = len(data)
    if not data.startswith(b"P6"):
        raise ValueError("Not a binary P6 PPM payload")
    tokens: list[int] = []
    i = 2
    while len(tokens) < 3 and i < n:
        b = data[i]
        if b in (9, 10, 13, 32):
            i += 1
        elif b == 35:  # '#' comment line
            nl = data.find(b"\n", i)
            i = n if nl < 0 else nl + 1
        else:
            j = i
            while j < n and data[j] not in (9, 10, 13, 32, 35):
                j += 1
            try:
                tokens.append(int(data[i:j]))
            except ValueError as exc:
                raise ValueError(f"Malformed PPM header token: {data[i:j]!r}") from exc
            i = j
    if len(tokens) < 3:
        raise ValueError("Truncated PPM header")
    width, height, maxval = tokens
    if width <= 0 or height <= 0 or maxval != 255:
        raise ValueError(f"Unsupported PPM format: {width}x{height} maxval={maxval}")
    if i >= n or data[i] not in (9, 10, 13, 32):
        raise ValueError("Missing whitespace delimiter after PPM maxval")
    i += 1
    stride = width * 3
    if (n - i) < height * stride:
        raise ValueError(f"Truncated PPM raster ({n - i} < {height * stride})")
    rows = [data[i + y * stride:i + (y + 1) * stride] for y in range(height)]
    return width, height, rows


def extract_frame_ppm(video_path: str, timestamp_sec: float) -> tuple[bool, int, int, list[bytes], str | None]:
    """
    Extracts a single frame directly as uncompressed PPM RGB24 over pipe without
    disk PNG serialization or pure-Python zlib/filter decoding.
    """
    cmd = [
        "ffmpeg", "-v", "error",
        "-ss", f"{timestamp_sec:.3f}",
        "-i", str(video_path),
        "-vframes", "1",
        "-f", "image2pipe",
        "-vcodec", "ppm",
        "pipe:1",
    ]
    try:
        res = run_subprocess(
            cmd,
            timeout_sec=FFMPEG_FRAME_EXTRACT_TIMEOUT_SEC,
            text=False,
            runner=subprocess.run,
            logger=logger,
            context="qa_extract_ppm",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        msg = f"FFmpeg PPM extraction failed at t={timestamp_sec:.3f}s: {exc}"
        logger.error(msg)
        return False, 0, 0, [], msg
    if res.returncode != 0:
        msg = decode_stderr_excerpt(res.stderr, 400) or f"Failed to extract frame at t={timestamp_sec:.3f}s (rc={res.returncode})"
        return False, 0, 0, [], msg
    try:
        w, h, rows = parse_ppm_bytes(res.stdout)
        return True, w, h, rows, None
    except Exception as exc:
        logger.error("Unreadable PPM at t=%.3fs: %s", timestamp_sec, exc)
        return False, 0, 0, [], f"Unreadable PPM at t={timestamp_sec:.3f}s: {exc}"


def extract_frame_png(video_path: str, timestamp_sec: float, out_png_path: Path) -> tuple[bool, str | None]:
    if out_png_path.exists():
        out_png_path.unlink()
    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-ss", f"{timestamp_sec:.3f}",
        "-i", str(video_path),
        "-vframes", "1",
        str(out_png_path),
    ]
    try:
        res = run_subprocess(
            cmd,
            timeout_sec=FFMPEG_FRAME_EXTRACT_TIMEOUT_SEC,
            text=True,
            runner=subprocess.run,
            logger=logger,
            context="qa_extract_png",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        msg = f"FFmpeg PNG extraction failed at t={timestamp_sec:.3f}s: {exc}"
        logger.error(msg)
        return False, msg
    if res.returncode != 0 or not out_png_path.exists():
        msg = decode_stderr_excerpt(res.stderr, 400) or f"Failed to extract PNG at t={timestamp_sec:.3f}s (rc={res.returncode})"
        return False, msg
    return True, None


_DEFAULT_EXTRACT_FRAME_PNG = extract_frame_png


def _load_and_analyze_sample_frame(
    video_path: str,
    timestamp_sec: float,
    expected_subtitle_present: bool,
    typo_cfg: dict,
    layout_cfg: dict,
    use_raw_ppm: bool,
    png_path: Path | None = None,
) -> tuple[bool, dict | None, str | None]:
    """Loads one frame via PPM pipe (fast path) or PNG extraction (patched/fallback) and runs pixel analysis."""
    if use_raw_ppm:
        ok_ext, w, h, rows, err_ext = extract_frame_ppm(video_path, timestamp_sec)
        if not ok_ext:
            return False, None, err_ext
    else:
        assert png_path is not None
        ok_ext, err_ext = extract_frame_png(video_path, timestamp_sec, png_path)
        if not ok_ext:
            return False, None, err_ext
        try:
            w, h, rows = parse_png(str(png_path))
        except Exception as exc:
            return False, None, f"Failed decoding PNG at t={timestamp_sec:.3f}s: {exc}"

    fr = analyze_frame_pixels(
        rows,
        w,
        h,
        expected_subtitle_present=expected_subtitle_present,
        typo_cfg=typo_cfg,
        layout_cfg=layout_cfg,
    )
    return True, fr, None


def verify_rendered_pixel_compliance(
    video_path: str,
    subtitle_meta: dict = None,
    duration_sec: float | None = None,
    fps: float = 60.0,
    subtitle_cards: Any = None,
    metadata_path: str = None,
    handoff_path: str = None,
    candidate_id: str = None,
    temp_dir: Path = None,
    max_workers: int = 3,
    expected_sha256: str = None,
) -> dict:
    """
    Metadata-aware frame extraction and visual validation for watermark, background blur,
    and single-line/multiline or explicit-empty subtitles.
    Shares the single extracted frame set across Gate 5 (watermark + blur) and Gate 6 (subtitles).
    """
    if expected_sha256 is not None:
        try:
            actual_sha = compute_file_sha256(video_path)
        except Exception as exc:
            return {
                "status": STATUS_ERROR,
                "passed": False,
                "subtitle_state": (subtitle_meta or {}).get("state", "UNKNOWN"),
                "error": f"Failed reading output file identity for SHA-256 check: {exc}",
                "checks": {"frame_readable": False},
                "measurements": {},
                "sampled_frames": [],
            }
        if actual_sha != expected_sha256:
            return {
                "status": STATUS_ERROR,
                "passed": False,
                "subtitle_state": (subtitle_meta or {}).get("state", "UNKNOWN"),
                "error": f"Output file SHA-256 changed during validation ({actual_sha} != {expected_sha256})",
                "checks": {"frame_readable": False},
                "measurements": {},
                "sampled_frames": [],
            }

    typo = load_typography_config()
    layout = load_layout_config()

    meta = subtitle_meta
    if meta is None:
        meta = resolve_subtitle_metadata(
            subtitle_cards=subtitle_cards,
            metadata_path=metadata_path,
            handoff_path=handoff_path,
            candidate_id=candidate_id,
            fps=fps,
            video_duration_sec=duration_sec,
        )

    use_raw_ppm = (extract_frame_png is _DEFAULT_EXTRACT_FRAME_PNG)
    work_dir = (BASE_DIR / "out/qa_temp") if temp_dir is None else Path(temp_dir)
    if not use_raw_ppm:
        work_dir.mkdir(parents=True, exist_ok=True)

    meta_state = meta.get("state")
    if meta_state in ("MISSING", "INVALID"):
        # Still check at least a valid midpoint frame for watermark/background integrity if duration known,
        # while keeping subtitle outcome INDETERMINATE (MISSING) or FAIL/ERROR (INVALID).
        sample_ts = round(max(0.05, (duration_sec * 0.5) if (duration_sec and duration_sec > 0.1) else 0.5), 3)
        png_path = None if use_raw_ppm else (work_dir / f"qa_frame_{sample_ts:.3f}.png")
        ok_ext, fr, err_ext = _load_and_analyze_sample_frame(
            video_path,
            sample_ts,
            expected_subtitle_present=False,
            typo_cfg=typo,
            layout_cfg=layout,
            use_raw_ppm=use_raw_ppm,
            png_path=png_path,
        )
        wm_bg_checks = {}
        wm_bg_meas = {}
        if ok_ext and fr is not None:
            wm_bg_checks = {
                k: v for k, v in fr["checks"].items()
                if k.startswith("watermark_") or k.startswith("background_")
            }
            wm_bg_meas = {
                "watermark": fr["measurements"]["watermark"],
                "background": fr["measurements"]["background"],
            }

        sub_status = meta.get("status", STATUS_INDETERMINATE if meta_state == "MISSING" else STATUS_FAIL)
        return {
            "status": STATUS_ERROR if not ok_ext else sub_status,
            "passed": False,
            "subtitle_state": meta_state,
            "error": err_ext if not ok_ext else meta.get("error"),
            "checks": {
                **wm_bg_checks,
                "frame_readable": ok_ext,
                "subtitle_metadata_valid": False,
            },
            "measurements": wm_bg_meas,
            "sampled_frames": [],
        }

    cards = meta.get("cards", [])
    eff_dur = duration_sec if (duration_sec is not None and duration_sec > 0) else (
        max((c["end_sec"] for c in cards), default=1.0)
    )
    sample_plan = select_subtitle_sample_timestamps(cards, eff_dur, fps=fps)
    if not sample_plan:
        return {
            "status": STATUS_ERROR,
            "passed": False,
            "subtitle_state": meta_state,
            "error": "No valid verification timestamps could be derived from clip duration",
            "checks": {},
            "measurements": {},
            "sampled_frames": [],
        }

    bounded_workers = max(1, min(int(max_workers), MAX_QA_WORKER_THREADS, len(sample_plan)))

    def _run_sample(idx_sample: tuple[int, dict]) -> tuple[bool, dict]:
        idx, sample = idx_sample
        ts = sample["timestamp_sec"]
        png_path = None if use_raw_ppm else (work_dir / f"qa_frame_{idx}_{ts:.3f}.png")
        ok_ext, fr, err_ext = _load_and_analyze_sample_frame(
            video_path,
            ts,
            expected_subtitle_present=sample["expected_present"],
            typo_cfg=typo,
            layout_cfg=layout,
            use_raw_ppm=use_raw_ppm,
            png_path=png_path,
        )
        if not ok_ext or fr is None:
            return False, {
                "timestamp_sec": ts,
                "expected_present": sample["expected_present"],
                "reason": sample["reason"],
                "passed": False,
                "error": err_ext,
            }
        return True, {
            "timestamp_sec": ts,
            "expected_present": sample["expected_present"],
            "reason": sample["reason"],
            "card_index": sample.get("card_index"),
            "interval": sample.get("interval"),
            "passed": fr["passed"],
            "checks": fr["checks"],
            "measurements": fr["measurements"],
        }

    if use_raw_ppm and bounded_workers > 1:
        with concurrent.futures.ThreadPoolExecutor(max_workers=bounded_workers) as pool:
            sample_outcomes = list(pool.map(_run_sample, enumerate(sample_plan)))
    else:
        sample_outcomes = [_run_sample(item) for item in enumerate(sample_plan)]

    frame_reports = []
    agg_checks: dict[str, bool] = {"frame_readable": True, "subtitle_metadata_valid": True}
    had_frame_error = False

    for ok_frame, report_item in sample_outcomes:
        if not ok_frame:
            had_frame_error = True
            agg_checks["frame_readable"] = False
            frame_reports.append(report_item)
        else:
            for ck, cv in report_item["checks"].items():
                agg_checks[ck] = agg_checks.get(ck, True) and bool(cv)
            frame_reports.append(report_item)

    if had_frame_error:
        status = STATUS_ERROR
    elif all(agg_checks.values()) and all(f["passed"] for f in frame_reports):
        status = STATUS_PASS
    else:
        status = STATUS_FAIL

    # Surface primary measurements from first active subtitle frame (or first sampled frame)
    primary = next(
        (f for f in frame_reports if f.get("expected_present") and "measurements" in f),
        next((f for f in frame_reports if "measurements" in f), None),
    )
    measurements = primary["measurements"] if primary else {}

    out = {
        "status": status,
        "passed": status == STATUS_PASS,
        "subtitle_state": meta_state,
        "subtitle_card_count": len(cards),
        "checks": agg_checks,
        "measurements": measurements,
        "sampled_frames": frame_reports,
    }
    if had_frame_error:
        out["error"] = "; ".join(f["error"] for f in frame_reports if "error" in f)
    return out


def _aggregate_status(statuses: list[str]) -> str:
    if any(s == STATUS_FAIL for s in statuses):
        return STATUS_FAIL
    if any(s == STATUS_ERROR for s in statuses):
        return STATUS_ERROR
    if any(s == STATUS_INDETERMINATE for s in statuses):
        return STATUS_INDETERMINATE
    if statuses and all(s == STATUS_PASS for s in statuses):
        return STATUS_PASS
    return STATUS_INDETERMINATE


def validate_video(
    video_path: str,
    subtitle_cards: Any = None,
    metadata_path: str = None,
    handoff_path: str = None,
    candidate_id: str = None,
    allow_short_fixture: bool = False,
    temp_dir: Path = None,
) -> dict:
    """
    Runs complete 7-gate QA validation on a rendered video and returns a structured JSON report.
    `allow_short_fixture` MUST remain False in production; enables sub-15s fixture mode only.
    """
    config_res = verify_configuration_compliance()

    try:
        probe = probe_media(video_path)
    except Exception as exc:
        err_msg = str(exc)
        container_res = {"status": STATUS_ERROR, "passed": False, "error": err_msg, "checks": {}}
        audio_res = {"status": STATUS_ERROR, "passed": False, "error": err_msg, "checks": {}}
        duration_res = evaluate_duration({}, allow_short_fixture=allow_short_fixture)
        pixel_res = {"status": STATUS_ERROR, "passed": False, "error": err_msg, "checks": {}, "measurements": {}, "sampled_frames": []}
        subtitle_res = {"status": STATUS_ERROR, "passed": False, "state": "UNAVAILABLE", "error": err_msg}
    else:
        container_res = evaluate_container_and_streams(probe)
        duration_res = evaluate_duration(probe, allow_short_fixture=allow_short_fixture)

        v_meas = container_res.get("measurements", {}).get("video", {})
        fps = v_meas.get("fps") or 60.0
        dur_val = duration_res.get("duration_sec")

        file_sha256 = None
        if Path(video_path).is_file():
            try:
                file_sha256 = compute_file_sha256(video_path)
            except OSError:
                file_sha256 = None

        subtitle_meta = resolve_subtitle_metadata(
            subtitle_cards=subtitle_cards,
            metadata_path=metadata_path,
            handoff_path=handoff_path,
            candidate_id=candidate_id,
            fps=float(fps),
            video_duration_sec=dur_val,
        )

        # Overlap audio ebur128 (1 worker) with pixel extraction/analysis (<= 3 workers) -> total <= 4 app workers.
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as audio_pool:
            audio_future = audio_pool.submit(verify_audio_loudness, video_path, container_res)
            pixel_res = verify_rendered_pixel_compliance(
                video_path,
                subtitle_meta=subtitle_meta,
                duration_sec=dur_val,
                fps=float(fps),
                temp_dir=temp_dir,
                max_workers=MAX_QA_WORKER_THREADS - 1,
                expected_sha256=file_sha256,
            )
            audio_res = audio_future.result()
        sub_only_keys = ("frame_readable", "subtitle_metadata_valid", "subtitle_present_as_expected", "subtitle_absent_as_expected", "subtitle_line_height_valid", "subtitle_multiline_pitch_valid", "subtitle_center_y_valid", "subtitle_horizontal_safe_bounds", "subtitle_vertical_safe_zone", "subtitle_exterior_stroke_valid")
        sub_checks = {k: pixel_res["checks"][k] for k in sub_only_keys if k in pixel_res.get("checks", {})}
        if pixel_res.get("status") in (STATUS_ERROR, STATUS_INDETERMINATE):
            sub_status = pixel_res["status"]
        elif subtitle_meta.get("status") != STATUS_PASS:
            sub_status = subtitle_meta.get("status", STATUS_INDETERMINATE)
        elif sub_checks and all(sub_checks.values()):
            sub_status = STATUS_PASS
        else:
            sub_status = STATUS_FAIL

        subtitle_res = {
            "status": sub_status,
            "passed": sub_status == STATUS_PASS,
            "state": subtitle_meta.get("state"),
            "source": subtitle_meta.get("source"),
            "card_count": subtitle_meta.get("card_count", 0),
            "checks": sub_checks,
            "sampled_timestamps": [f["timestamp_sec"] for f in pixel_res.get("sampled_frames", [])],
        }
        if pixel_res.get("error") or subtitle_meta.get("error"):
            subtitle_res["error"] = pixel_res.get("error") or subtitle_meta.get("error")

    # Individual 7-gate view aligned with PRD Section 3.7
    c_checks = container_res.get("checks", {})
    p_checks = pixel_res.get("checks", {})
    c_err = container_res.get("status") == STATUS_ERROR
    wm_err = not bool(p_checks.get("frame_readable", False))

    g1_ok = all(bool(c_checks.get(k, False)) for k in ("container_mp4", "codec_h264", "audio_stream_present", "audio_codec_aac", "audio_sample_rate_48000", "audio_stereo", "audio_stream_bitrate_valid"))
    g2_ok = all(bool(c_checks.get(k, False)) for k in ("video_stream_present", "width_1080", "height_1920"))
    g3_ok = bool(c_checks.get("video_stream_present", False)) and bool(c_checks.get("fps_60", False))
    g5_ok = all(bool(p_checks.get(k, False)) for k in ("frame_readable", "watermark_width_valid", "watermark_height_valid", "watermark_center_x_valid", "watermark_center_y_valid", "watermark_no_shadow"))

    seven_gates = {
        "gate_1_container_and_codec": {"status": STATUS_ERROR if c_err else (STATUS_PASS if g1_ok else STATUS_FAIL), "passed": (not c_err) and g1_ok},
        "gate_2_geometry": {"status": STATUS_ERROR if c_err else (STATUS_PASS if g2_ok else STATUS_FAIL), "passed": (not c_err) and g2_ok},
        "gate_3_frame_rate": {"status": STATUS_ERROR if c_err else (STATUS_PASS if g3_ok else STATUS_FAIL), "passed": (not c_err) and g3_ok},
        "gate_4_audio_compliance": {"status": audio_res["status"], "passed": audio_res["passed"]},
        "gate_5_watermark": {"status": STATUS_ERROR if wm_err else (STATUS_PASS if g5_ok else STATUS_FAIL), "passed": (not wm_err) and g5_ok},
        "gate_6_subtitles": {"status": subtitle_res["status"], "passed": subtitle_res["passed"]},
        "gate_7_duration": {"status": duration_res["status"], "passed": duration_res["passed"], "mode": duration_res["mode"]},
    }

    all_gate_statuses = [
        container_res["status"],
        audio_res["status"],
        config_res["status"],
        pixel_res["status"],
        duration_res["status"],
        subtitle_res["status"],
    ]
    overall_status = _aggregate_status(all_gate_statuses)
    overall_passed = overall_status == STATUS_PASS

    return {
        "file": str(video_path),
        "validation_mode": duration_res["mode"],
        "status": overall_status,
        "passed": overall_passed,
        "gates": {
            "container": container_res,
            "audio": audio_res,
            "configuration": config_res,
            "rendered_pixels": pixel_res,
            "subtitles": subtitle_res,
            "duration": duration_res,
        },
        "seven_gates": seven_gates,
        "summary": {
            "overall_status": overall_status,
            "validation_mode": duration_res["mode"],
            "configuration_compliance": config_res["passed"],
            "rendered_pixel_compliance": pixel_res["passed"],
            "subtitle_compliance": subtitle_res["passed"],
            "duration_compliance": duration_res["passed"],
            "production_duration_compliant": duration_res.get("production_compliant", False),
            "stream_and_audio_compliance": bool(container_res["passed"] and audio_res["passed"]),
            "perceptual_visual_approval": "PENDING_USER_APPROVAL",
        },
    }


def _build_cli_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="SIDE AI 7-Gate QA Validation Suite")
    parser.add_argument("video_path", help="Path to rendered MP4 video")
    parser.add_argument("--handoff", default=None, help="Path to render_handoff.json")
    parser.add_argument("--candidate-id", default=None, help="Candidate ID inside handoff JSON")
    parser.add_argument("--metadata", "--subtitle-metadata", dest="metadata", default=None, help="JSON file with subtitle_cards")
    parser.add_argument("--subtitle-cards", default=None, help="Inline JSON array string of subtitle cards")
    parser.add_argument(
        "--allow-short-fixture",
        action="store_true",
        default=False,
        help="Explicit test-only override allowing < 15s fixture durations in fixture mode",
    )
    return parser


def main():
    parser = _build_cli_parser()
    args = parser.parse_args()

    inline_cards = None
    if args.subtitle_cards is not None:
        try:
            inline_cards = json.loads(args.subtitle_cards)
        except json.JSONDecodeError as exc:
            report = {
                "file": args.video_path,
                "status": STATUS_FAIL,
                "passed": False,
                "error": f"Invalid --subtitle-cards JSON: {exc}",
            }
            print(json.dumps(report, indent=2))
            sys.exit(1)

    print(f"Running Full QA Validation on: {args.video_path}")
    report = validate_video(
        args.video_path,
        subtitle_cards=inline_cards,
        metadata_path=args.metadata,
        handoff_path=args.handoff,
        candidate_id=args.candidate_id,
        allow_short_fixture=bool(args.allow_short_fixture),
    )
    print(json.dumps(report, indent=2))

    if not report["passed"]:
        print(f"\nQA VALIDATION {report['status']}!")
        sys.exit(1)
    print(f"\nALL QA GATES PASSED AUTOMATICALLY ({report['validation_mode']})!")
    sys.exit(0)


if __name__ == "__main__":
    main()
