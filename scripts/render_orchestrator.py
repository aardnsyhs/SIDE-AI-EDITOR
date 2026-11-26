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

import os
import re
import sys
import json
import time
import uuid
import shutil
import struct
import argparse
import tempfile
import subprocess
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
# Bootstrap repo root on sys.path for direct script execution (e.g. spawned by Electron)
# using normalized comparison so pre-existing PYTHONPATH entries are not duplicated.
_BASE_DIR_STR = str(BASE_DIR)
if os.path.normcase(_BASE_DIR_STR) not in {
    os.path.normcase(os.path.abspath(p)) for p in sys.path if p
}:
    sys.path.insert(0, _BASE_DIR_STR)

from scripts.audio_master import (
    build_bgm_input_args,
    build_bgm_sidechain_mix_filter,
    compute_bgm_gain_db,
    measure_integrated_lufs,
    validate_bgm_asset,
)
from scripts.runtime_safety import (
    AUDIO_MEASURE_TIMEOUT_SEC,
    QA_CHECK_TIMEOUT_SEC,
    QSV_PROBE_TIMEOUT_SEC,
    compute_media_timeout_sec,
    configure_logging,
    decode_stderr_excerpt,
    run_subprocess,
)

logger = configure_logging("side.render_orchestrator")

AAC_TRUE_PEAK_HEADROOM_DB = 0.7
AAC_RETRY_HEADROOM_DB = 1.2
CSS_WATERMARK_LETTER_SPACING_EM = 0.08
LIBASS_EXTERIOR_STROKE_SCALE = 0.5
_HEX_COLOR_RE = re.compile(r"^#([0-9a-fA-F]{6})$")
_RGBA_COLOR_RE = re.compile(
    r"^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9]*\.?[0-9]+))?\s*\)$"
)


def _require_number(mapping: dict, key: str, ctx: str, *, min_val: float = None, max_val: float = None) -> float:
    if key not in mapping or isinstance(mapping[key], bool) or not isinstance(mapping[key], (int, float)):
        raise ValueError(f"{ctx}.{key} must be a numeric value")
    val = float(mapping[key])
    if min_val is not None and val < min_val:
        raise ValueError(f"{ctx}.{key} must be >= {min_val}, got {val}")
    if max_val is not None and val > max_val:
        raise ValueError(f"{ctx}.{key} must be <= {max_val}, got {val}")
    return val


def _require_str(mapping: dict, key: str, ctx: str) -> str:
    val = mapping.get(key)
    if not isinstance(val, str) or not val.strip():
        raise ValueError(f"{ctx}.{key} must be a non-empty string")
    return val.strip()


def css_color_to_ass(color_str: str, opacity_override: float = None) -> str:
    """
    Converts CSS #RRGGBB or rgb()/rgba() color strings to ASS &HAABBGGRR format.
    In ASS, AA=00 is fully opaque and AA=FF is fully transparent.
    """
    if not isinstance(color_str, str) or not color_str.strip():
        raise ValueError("Color value must be a non-empty string")
    raw = color_str.strip()

    hex_match = _HEX_COLOR_RE.match(raw)
    if hex_match:
        rgb = hex_match.group(1)
        r, g, b = int(rgb[0:2], 16), int(rgb[2:4], 16), int(rgb[4:6], 16)
        alpha = 1.0 if opacity_override is None else opacity_override
    else:
        rgba_match = _RGBA_COLOR_RE.match(raw)
        if not rgba_match:
            raise ValueError(f"Unsupported color format for ASS conversion: {color_str!r}")
        r, g, b = int(rgba_match.group(1)), int(rgba_match.group(2)), int(rgba_match.group(3))
        if not (0 <= r <= 255 and 0 <= g <= 255 and 0 <= b <= 255):
            raise ValueError(f"RGB channels out of range [0, 255]: {color_str!r}")
        parsed_alpha = float(rgba_match.group(4)) if rgba_match.group(4) is not None else 1.0
        alpha = parsed_alpha if opacity_override is None else opacity_override

    if not (0.0 <= alpha <= 1.0):
        raise ValueError(f"Opacity/alpha out of range [0.0, 1.0]: {alpha}")
    ass_alpha = min(255, max(0, int((round(1.0 - alpha, 6) * 255.0) + 0.5)))
    return f"&H{ass_alpha:02X}{b:02X}{g:02X}{r:02X}"


def resolve_typography_settings(typo_cfg: dict = None) -> dict:
    """
    Validates and normalizes typography settings from config/typography.json.
    Fails closed with ValueError when required properties are missing or malformed.
    """
    cfg = get_typography_config() if typo_cfg is None else typo_cfg
    if not isinstance(cfg, dict):
        raise ValueError("typography configuration must be a JSON object")

    sub = cfg.get("subtitles")
    wm = cfg.get("watermark")
    if not isinstance(sub, dict):
        raise ValueError("typography.subtitles configuration missing or invalid")
    if not isinstance(wm, dict):
        raise ValueError("typography.watermark configuration missing or invalid")

    sub_shadow = sub.get("shadow")
    if not isinstance(sub_shadow, dict) or not isinstance(sub_shadow.get("enabled"), bool):
        raise ValueError("typography.subtitles.shadow.enabled must be a boolean")
    if sub_shadow["enabled"]:
        offset_x = _require_number(sub_shadow, "offset_x_px", "typography.subtitles.shadow", min_val=0.0)
        offset_y = _require_number(sub_shadow, "offset_y_px", "typography.subtitles.shadow", min_val=0.0)
        blur_px = _require_number(sub_shadow, "blur_px", "typography.subtitles.shadow", min_val=0.0)
        shadow_color = _require_str(sub_shadow, "color", "typography.subtitles.shadow")
        css_color_to_ass(shadow_color)
    else:
        offset_x = 0.0
        offset_y = 0.0
        blur_px = 0.0
        shadow_color = "rgba(0, 0, 0, 0)"

    wm_shadow = wm.get("shadow")
    if not isinstance(wm_shadow, dict) or not isinstance(wm_shadow.get("enabled"), bool):
        raise ValueError("typography.watermark.shadow.enabled must be a boolean")

    sub_text_color = _require_str(sub, "text_color", "typography.subtitles")
    sub_stroke_color = _require_str(sub, "stroke_color", "typography.subtitles")
    css_color_to_ass(sub_text_color)
    css_color_to_ass(sub_stroke_color)
    wm_text_color = _require_str(wm, "text_color", "typography.watermark")
    css_color_to_ass(wm_text_color)

    return {
        "subtitles": {
            "font_family": _require_str(sub, "font_family", "typography.subtitles"),
            "font_file": sub.get("font_file").strip() if isinstance(sub.get("font_file"), str) and sub.get("font_file").strip() else None,
            "anchor_y": _require_number(sub, "anchor_y", "typography.subtitles", min_val=0.0),
            "font_size_px": _require_number(sub, "font_size_px", "typography.subtitles", min_val=1.0),
            "text_color": sub_text_color,
            "stroke_color": sub_stroke_color,
            "stroke_width_px": _require_number(sub, "stroke_width_px", "typography.subtitles", min_val=0.0),
            "safe_margin_x_px": _require_number(sub, "safe_margin_x_px", "typography.subtitles", min_val=0.0),
            "max_width_px": _require_number(sub, "max_width_px", "typography.subtitles", min_val=1.0),
            "line_height": _require_number(sub, "line_height", "typography.subtitles", min_val=0.5),
            "shadow": {
                "enabled": sub_shadow["enabled"],
                "offset_x_px": offset_x,
                "offset_y_px": offset_y,
                "blur_px": blur_px,
                "color": shadow_color,
            },
        },
        "watermark": {
            "text": _require_str(wm, "text", "typography.watermark"),
            "font_family": _require_str(wm, "font_family", "typography.watermark"),
            "font_file": wm.get("font_file").strip() if isinstance(wm.get("font_file"), str) and wm.get("font_file").strip() else None,
            "font_weight": int(_require_number(wm, "font_weight", "typography.watermark", min_val=100.0)),
            "anchor_y": _require_number(wm, "anchor_y", "typography.watermark", min_val=0.0),
            "font_size_px": _require_number(wm, "font_size_px", "typography.watermark", min_val=1.0),
            "opacity": _require_number(wm, "opacity", "typography.watermark", min_val=0.0, max_val=1.0),
            "text_color": wm_text_color,
            "shadow_enabled": wm_shadow["enabled"],
        },
    }


def resolve_font_file_path(font_family: str, font_file_rel: str = None, font_weight: int = 400) -> Path:
    """Resolves the TTF/OTF asset path used to compute exact libass font metrics."""
    if font_file_rel:
        candidate = BASE_DIR / font_file_rel
        if not candidate.exists():
            raise FileNotFoundError(f"Configured font file not found: {candidate}")
        return candidate

    fonts_dir = BASE_DIR / "assets/fonts"
    norm = re.sub(r"[^a-z0-9]+", "", font_family.lower())
    candidates = []
    if font_weight >= 700:
        candidates.append(fonts_dir / f"{font_family.strip().replace(' ', '')}-Bold.ttf")
        candidates.append(fonts_dir / f"{font_family.strip().replace(' ', '-')}-Bold.ttf")
    candidates.extend([
        fonts_dir / f"{font_family.strip().replace(' ', '-')}.ttf",
        fonts_dir / f"{font_family.strip().replace(' ', '')}-Regular.ttf",
        fonts_dir / f"{font_family.strip().replace(' ', '')}.ttf",
    ])
    for cand in candidates:
        if cand.exists():
            return cand

    if fonts_dir.exists():
        for existing in sorted(fonts_dir.glob("*.ttf")):
            stem_norm = re.sub(r"[^a-z0-9]+", "", existing.stem.lower())
            if norm and norm in stem_norm:
                return existing

    raise FileNotFoundError(f"No font asset found for {font_family!r} in {fonts_dir}")


def _parse_ttf_cmap_format4(cmap: bytes, sub_off: int) -> dict:
    seg_count = struct.unpack(">H", cmap[sub_off + 6:sub_off + 8])[0] // 2
    end_codes = struct.unpack(f">{seg_count}H", cmap[sub_off + 14:sub_off + 14 + 2 * seg_count])
    start_off = sub_off + 16 + 2 * seg_count
    start_codes = struct.unpack(f">{seg_count}H", cmap[start_off:start_off + 2 * seg_count])
    delta_off = start_off + 2 * seg_count
    id_deltas = struct.unpack(f">{seg_count}h", cmap[delta_off:delta_off + 2 * seg_count])
    range_off = delta_off + 2 * seg_count
    char_to_gid = {}
    for i in range(seg_count):
        sc, ec, dl = start_codes[i], end_codes[i], id_deltas[i]
        ro = struct.unpack(">H", cmap[range_off + i * 2:range_off + i * 2 + 2])[0]
        if sc == 0xFFFF:
            break
        for cp in range(sc, ec + 1):
            if ro == 0:
                gid = (cp + dl) & 0xFFFF
            else:
                idx_pos = range_off + i * 2 + ro + (cp - sc) * 2
                val = struct.unpack(">H", cmap[idx_pos:idx_pos + 2])[0]
                gid = ((val + dl) & 0xFFFF) if val != 0 else 0
            char_to_gid[cp] = gid
    return char_to_gid


def _read_ttf_metrics(font_path: Path) -> dict:
    """Reads binary OpenType/TTF metrics (EM span, ascent/descent scale, cmap, hmtx advances)."""
    data = Path(font_path).read_bytes()
    if len(data) < 12 or data[:4] not in (b"\x00\x01\x00\x00", b"OTTO", b"true", b"typ1"):
        raise ValueError(f"Invalid font file signature: {font_path}")

    num_tables = struct.unpack(">H", data[4:6])[0]
    tables = {}
    for idx in range(num_tables):
        off = 12 + idx * 16
        if off + 16 > len(data):
            raise ValueError(f"Corrupt font table directory: {font_path}")
        tag = data[off:off + 4].decode("latin1")
        t_off, t_len = struct.unpack(">II", data[off + 8:off + 16])
        if t_off + t_len > len(data):
            raise ValueError(f"Corrupt font table bounds ({tag}): {font_path}")
        tables[tag] = data[t_off:t_off + t_len]

    if "head" not in tables or len(tables["head"]) < 20:
        raise ValueError(f"Font missing valid head table: {font_path}")
    units_per_em = struct.unpack(">H", tables["head"][18:20])[0]
    if units_per_em <= 0:
        raise ValueError(f"Invalid unitsPerEm ({units_per_em}) in {font_path}")

    span = None
    if "OS/2" in tables and len(tables["OS/2"]) >= 78:
        win_asc, win_desc = struct.unpack(">HH", tables["OS/2"][74:78])
        if win_asc + win_desc > 0:
            span = float(win_asc + win_desc)

    if span is None and "hhea" in tables and len(tables["hhea"]) >= 8:
        h_asc, h_desc = struct.unpack(">hh", tables["hhea"][4:8])
        if h_asc - h_desc > 0:
            span = float(h_asc - h_desc)

    if span is None or span <= 0:
        raise ValueError(f"Font missing valid vertical ascent/descent metrics: {font_path}")

    advances = []
    if "hhea" in tables and "hmtx" in tables and len(tables["hhea"]) >= 36:
        num_hmetrics = struct.unpack(">H", tables["hhea"][34:36])[0]
        hmtx = tables["hmtx"]
        max_hmetrics = min(num_hmetrics, len(hmtx) // 4)
        advances = [struct.unpack(">H", hmtx[g * 4:g * 4 + 2])[0] for g in range(max_hmetrics)]

    char_to_gid = {}
    if "cmap" in tables and len(tables["cmap"]) >= 4:
        cmap = tables["cmap"]
        num_sub = struct.unpack(">H", cmap[2:4])[0]
        for s in range(num_sub):
            if 12 + s * 8 > len(cmap):
                break
            pid, _eid, sub_off = struct.unpack(">HHI", cmap[4 + s * 8:12 + s * 8])
            if sub_off + 2 > len(cmap):
                continue
            fmt = struct.unpack(">H", cmap[sub_off:sub_off + 2])[0]
            if pid in (0, 3) and fmt == 4:
                char_to_gid = _parse_ttf_cmap_format4(cmap, sub_off)
                break

    return {
        "units_per_em": units_per_em,
        "libass_scale_factor": span / float(units_per_em),
        "advances": advances,
        "char_to_gid": char_to_gid,
    }


def read_ttf_libass_scale_factor(font_path: Path) -> float:
    """
    Computes (winAscent + winDescent) / unitsPerEm from OpenType/TTF binary tables.
    libass scales ASS Fontsize by OS/2 usWinAscent+usWinDescent (falling back to hhea)
    rather than CSS EM square, so multiplying CSS px by this factor restores CSS sizing.
    """
    return _read_ttf_metrics(font_path)["libass_scale_factor"]


def build_ttf_text_width_measurer(font_path: Path, font_size_px: float):
    """Returns a callable computing horizontal text advance width in CSS px from TTF metrics."""
    metrics = _read_ttf_metrics(font_path)
    advances = metrics["advances"]
    char_to_gid = metrics["char_to_gid"]
    upem = metrics["units_per_em"]
    if not advances:
        raise ValueError(f"Font missing valid hmtx advance widths: {font_path}")
    default_adv = advances[0]

    def measure(text: str) -> float:
        total_units = 0
        for ch in text:
            gid = char_to_gid.get(ord(ch), 0)
            total_units += advances[gid] if gid < len(advances) else advances[-1] if advances else default_adv
        return (total_units * float(font_size_px)) / float(upem)

    return measure


def wrap_subtitle_lines(text: str, measure_width_fn, max_width_px: float) -> list:
    """
    Replicates CSS `white-space: pre-wrap; word-break: break-word` greedy line wrapping:
    preserves explicit `\\n` breaks and wraps overflowing words at `max_width_px`.
    """
    if not isinstance(text, str) or not text.strip():
        return []

    def split_long_word(token: str) -> list:
        if measure_width_fn(token) <= max_width_px or len(token) <= 1:
            return [token]
        chunks, cur = [], ""
        for ch in token:
            if cur and measure_width_fn(cur + ch) > max_width_px:
                chunks.append(cur)
                cur = ch
            else:
                cur += ch
        if cur:
            chunks.append(cur)
        return chunks

    lines = []
    for para in text.split("\n"):
        stripped = para.strip()
        if not stripped:
            lines.append("")
            continue
        words = stripped.split()
        current = ""
        for raw_word in words:
            for token in split_long_word(raw_word):
                if not current:
                    current = token
                elif measure_width_fn(f"{current} {token}") <= max_width_px:
                    current = f"{current} {token}"
                else:
                    lines.append(current)
                    current = token
        if current:
            lines.append(current)

    while lines and not lines[0]:
        lines.pop(0)
    while lines and not lines[-1]:
        lines.pop()
    return lines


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

def load_json(rel_path: str) -> dict:
    full_path = BASE_DIR / rel_path
    with open(full_path, "r", encoding="utf-8") as f:
        return json.load(f)

def get_layout_config() -> dict:
    return load_json("config/layout.json")

def get_typography_config() -> dict:
    return load_json("config/typography.json")

def get_audio_config() -> dict:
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

def chunk_speech_to_subtitle_cards(speech_segments: list, trim_start: float, trim_end: float, fps: int = 60) -> list:
    """
    Converts speech segments into subtitle cards conforming to brand invariants:
    - 3 to 6 words per card (side-editor rule)
    - 100% UPPERCASE
    - Start and end frames computed relative to candidate trim_start
    """
    cards = []
    card_idx = 1

    for seg in speech_segments:
        s_start = max(trim_start, float(seg.get("start_sec", 0.0)))
        s_end = min(trim_end, float(seg.get("end_sec", s_start + 1.0)))
        if s_end <= s_start:
            continue

        raw_text = seg.get("text", "").strip()
        if not raw_text:
            continue

        words = raw_text.split()
        if not words:
            continue

        # Chunk into groups of 3 to 5 words
        chunk_size = 4
        chunks = [words[i:i + chunk_size] for i in range(0, len(words), chunk_size)]
        total_duration = s_end - s_start
        chunk_duration = total_duration / max(1, len(chunks))

        for idx, chunk in enumerate(chunks):
            c_start_sec = s_start + (idx * chunk_duration) - trim_start
            c_end_sec = c_start_sec + chunk_duration

            start_frame = max(0, int(round(c_start_sec * fps)))
            end_frame = max(start_frame + 1, int(round(c_end_sec * fps)))

            card_text = " ".join(chunk).upper()
            cards.append({
                "id": f"sub-{card_idx}",
                "startFrame": start_frame,
                "endFrame": end_frame,
                "text": card_text
            })
            card_idx += 1

    return cards

def resolve_subtitle_cards(candidate: dict, trim_start: float, trim_end: float, fps: int = 60) -> list:
    """
    Resolves subtitle cards for rendering:
    - If `subtitle_cards` is present, uses it as authoritative input (`[]` renders no subtitles).
    - Only falls back to legacy chunking when `subtitle_cards` is omitted entirely.
    """
    if "subtitle_cards" not in candidate:
        speech_segments = candidate.get("speech_segments") or []
        return chunk_speech_to_subtitle_cards(speech_segments, trim_start, trim_end, fps=fps)

    raw_cards = candidate["subtitle_cards"]
    if not isinstance(raw_cards, list):
        raise ValueError("subtitle_cards must be a list when provided")
    if len(raw_cards) == 0:
        return []

    max_frames = max(1, int(round((trim_end - trim_start) * fps)))
    resolved = []
    min_start_frame = 0

    for idx, card in enumerate(raw_cards, start=1):
        if not isinstance(card, dict):
            raise ValueError(f"subtitle_cards[{idx - 1}] must be an object")

        text = str(card.get("text", "")).strip().upper()
        if not text:
            continue

        cid = str(card.get("id") or f"sub-{idx}")
        if "startFrame" in card and "endFrame" in card:
            start_frame = max(min_start_frame, int(card["startFrame"]))
            end_frame = min(max_frames, int(card["endFrame"]))
            if start_frame >= max_frames or end_frame <= start_frame:
                continue
        elif "start_sec" in card and "end_sec" in card:
            c_start = max(trim_start, float(card["start_sec"]))
            c_end = min(trim_end, float(card["end_sec"]))
            if c_end - c_start < 0.05:
                continue
            start_frame = max(min_start_frame, int(round((c_start - trim_start) * fps)))
            end_frame = min(max_frames, max(start_frame + 1, int(round((c_end - trim_start) * fps))))
            if start_frame >= max_frames or end_frame <= start_frame:
                continue
        else:
            raise ValueError(f"subtitle_cards[{idx - 1}] requires startFrame/endFrame or start_sec/end_sec")

        out_card = {
            "id": cid,
            "startFrame": start_frame,
            "endFrame": end_frame,
            "text": text,
        }
        if isinstance(card.get("words"), list):
            out_card["words"] = card["words"]

        resolved.append(out_card)
        min_start_frame = end_frame

    return resolved

def build_audio_master_command(
    source_path: str,
    trim_start: float,
    duration: float,
    out_audio_path: str,
    audio_settings: dict = None,
    measured_loudnorm: dict = None,
    headroom_db: float = AAC_TRUE_PEAK_HEADROOM_DB
) -> list:
    """Builds the FFmpeg command for mastering candidate audio from config/audio.json."""
    settings = resolve_audio_settings() if audio_settings is None else audio_settings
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
    internal_tp: float
) -> dict | None:
    pre_chain = _build_pre_loudnorm_filter(audio_settings)
    pass1_filter = (
        f"{pre_chain},loudnorm=I={audio_settings['integrated_lufs']}:"
        f"TP={internal_tp}:LRA={audio_settings['lra_max']}:print_format=json"
    )
    cmd = [
        "ffmpeg", "-ss", str(trim_start), "-t", str(duration),
        "-i", source_path, "-af", pass1_filter, "-vn", "-f", "null", "-",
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
        measured = _measure_source_loudnorm_stats(source_path, trim_start, duration, settings, internal_tp)
        cmd = build_audio_master_command(
            source_path,
            trim_start,
            duration,
            out_audio_path,
            audio_settings=settings,
            measured_loudnorm=measured,
            headroom_db=headroom_db,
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


def build_base_filter_graph(
    x_offset_pct: float,
    ass_path: str = None,
    out_label: str = "base_video",
) -> str:
    """
    Builds the 1080x1920 3-band layout FFmpeg filter_complex graph from config/layout.json.
    Optionally chains libass subtitle and watermark compositing in the same filter graph.
    """
    layout = get_layout_config()
    canvas = layout.get("canvas", {})
    bands = layout.get("bands", {})
    top_blur = bands.get("top_blur", {})
    center_sharp = bands.get("center_sharp", {})

    blur_sigma = top_blur.get("blur_sigma", 12)
    brightness_offset = top_blur.get("brightness_offset", -0.02)
    bg_blur_filter = f"gblur=sigma={blur_sigma},eq=brightness={brightness_offset}"

    center_h = center_sharp.get("height", 1000)
    center_w = center_sharp.get("width", 1080)
    overlay_y = center_sharp.get("y_start", 460)

    clamp_offset = max(0.0, min(1.0, float(x_offset_pct)))
    crop_x_expr = f"(in_w-{center_w})*{clamp_offset:.4f}"

    overlay_tail = f",{build_ass_filter_arg(ass_path)}" if ass_path else ""

    return (
        f"[0:v]split=2[raw_main][raw_bg];"
        f"[raw_bg]scale={canvas.get('width', 1080)}:{canvas.get('height', 1920)}:force_original_aspect_ratio=increase,"
        f"crop={canvas.get('width', 1080)}:{canvas.get('height', 1920)},{bg_blur_filter}[bg_blur];"
        f"[raw_main]scale=-1:{center_h},crop={center_w}:{center_h}:{crop_x_expr}:0[center_gameplay];"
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
    fallback_allowed: bool = True
) -> tuple[bool, str]:
    """
    Renders the 1080x1920 60fps 3-band layout using hardware acceleration:
    - Top blur band: 460px (gblur sigma 12, brightness -0.02)
    - Center sharp gameplay: 1000px height at Y: 460 with custom X crop offset
    - Bottom blur band: 460px (gblur sigma 12, brightness -0.02)
    Returns (success, actual_encoder_used).
    """
    filter_graph = build_base_filter_graph(x_offset_pct, ass_path=None, out_label="base_video")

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

def create_ass_subtitle_file(subtitles: list, watermark_text: str, duration_sec: float, ass_path: str):
    """
    Generates an Advanced SubStation Alpha (.ass) subtitle file derived directly
    from config/layout.json, config/typography.json, and binary TTF ascent/descent metrics.
    """
    layout = get_layout_config()
    canvas = layout.get("canvas", {})
    play_res_x = int(canvas.get("width", 1080))
    play_res_y = int(canvas.get("height", 1920))

    typo = resolve_typography_settings()
    sub_cfg = typo["subtitles"]
    wm_cfg = typo["watermark"]

    sub_font_path = resolve_font_file_path(sub_cfg["font_family"], sub_cfg.get("font_file"))
    sub_scale = read_ttf_libass_scale_factor(sub_font_path)
    sub_font_size = round(sub_cfg["font_size_px"] * sub_scale, 2)

    wm_font_path = resolve_font_file_path(wm_cfg["font_family"], wm_cfg.get("font_file"), wm_cfg["font_weight"])
    wm_scale = read_ttf_libass_scale_factor(wm_font_path)
    wm_font_size = round(wm_cfg["font_size_px"] * wm_scale, 2)

    sub_primary = css_color_to_ass(sub_cfg["text_color"])
    sub_outline_color = css_color_to_ass(sub_cfg["stroke_color"])
    # CSS paint-order: stroke fill renders half of stroke_width_px exterior; ASS Outline is full exterior
    sub_outline_width = round(sub_cfg["stroke_width_px"] * LIBASS_EXTERIOR_STROKE_SCALE, 2)
    sub_shadow_cfg = sub_cfg["shadow"]
    if sub_shadow_cfg["enabled"]:
        sub_back_color = css_color_to_ass(sub_shadow_cfg["color"])
        sub_shadow_dist = max(sub_shadow_cfg["offset_x_px"], sub_shadow_cfg["offset_y_px"])
    else:
        sub_back_color = "&HFF000000"
        sub_shadow_dist = 0.0

    sub_margin_x = int(round(sub_cfg["safe_margin_x_px"]))
    sub_center_y = int(round(sub_cfg["anchor_y"]))
    sub_measure_width = build_ttf_text_width_measurer(sub_font_path, sub_cfg["font_size_px"])
    sub_effective_max_width = min(
        float(sub_cfg["max_width_px"]),
        max(1.0, float(play_res_x) - 2.0 * float(sub_margin_x)),
    )
    sub_line_pitch_px = float(sub_cfg["font_size_px"]) * float(sub_cfg["line_height"])

    wm_bold = -1 if wm_cfg["font_weight"] >= 700 else 0
    wm_primary = css_color_to_ass(wm_cfg["text_color"], opacity_override=wm_cfg["opacity"])
    wm_shadow_dist = 1 if wm_cfg["shadow_enabled"] else 0
    wm_spacing = round(wm_cfg["font_size_px"] * CSS_WATERMARK_LETTER_SPACING_EM, 2)
    wm_center_y = int(round(wm_cfg["anchor_y"]))

    center_x = play_res_x // 2
    resolved_wm_text = watermark_text if watermark_text else wm_cfg["text"]

    header = f"""[Script Info]
Title: SIDE TikTok Vertical Master
ScriptType: v4.00+
WrapStyle: 1
ScaledBorderAndShadow: yes
PlayResX: {play_res_x}
PlayResY: {play_res_y}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Watermark,{wm_cfg["font_family"]},{wm_font_size:g},{wm_primary},&H00000000,&H00000000,&H00000000,{wm_bold},0,0,0,100,100,{wm_spacing:g},0,1,0,{wm_shadow_dist},5,{sub_margin_x},{sub_margin_x},0,1
Style: Subtitle,{sub_cfg["font_family"]},{sub_font_size:g},{sub_primary},&H00000000,{sub_outline_color},{sub_back_color},0,0,0,0,100,100,0,0,1,{sub_outline_width:g},{sub_shadow_dist:g},5,{sub_margin_x},{sub_margin_x},0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    # Watermark persistent across entire duration
    wm_end_h = int(duration_sec // 3600)
    wm_end_m = int((duration_sec % 3600) // 60)
    wm_end_s = duration_sec % 60
    wm_end_str = f"{wm_end_h:01d}:{wm_end_m:02d}:{wm_end_s:05.2f}"

    lines = [
        header,
        f"Dialogue: 0,0:00:00.00,{wm_end_str},Watermark,,0,0,0,,{{\\pos({center_x},{wm_center_y})}}{resolved_wm_text}\n"
    ]

    for card in subtitles:
        s_sec = card["startFrame"] / 60.0
        e_sec = card["endFrame"] / 60.0

        s_h, s_m, s_s = int(s_sec // 3600), int((s_sec % 3600) // 60), s_sec % 60
        e_h, e_m, e_s = int(e_sec // 3600), int((e_sec % 3600) // 60), e_sec % 60

        s_str = f"{s_h:01d}:{s_m:02d}:{s_s:05.2f}"
        e_str = f"{e_h:01d}:{e_m:02d}:{e_s:05.2f}"

        wrapped_lines = wrap_subtitle_lines(card["text"], sub_measure_width, sub_effective_max_width)
        if not wrapped_lines:
            continue
        line_count = len(wrapped_lines)
        for line_idx, line_text in enumerate(wrapped_lines):
            if not line_text:
                continue
            # Preserve CSS line-height pitch around anchor_y instead of Bungee's 2.574x OS/2 span
            line_y = round(sub_center_y + (line_idx - (line_count - 1) / 2.0) * sub_line_pitch_px, 1)
            lines.append(
                f"Dialogue: 1,{s_str},{e_str},Subtitle,,0,0,0,,{{\\pos({center_x},{line_y:g})}}{line_text}\n"
            )

    with open(ass_path, "w", encoding="utf-8") as f:
        f.writelines(lines)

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
) -> tuple[bool, str]:
    """
    Single-pass FFmpeg fused pipeline: 3-band layout + libass subtitles + hardware QSV
    encoding (with explicit libx264 fallback) + AAC stream copy and faststart muxing.
    Writes via an atomic temp MP4 in the destination directory and promotes only on success.
    """
    filter_graph = build_base_filter_graph(x_offset_pct, ass_path=ass_path, out_label="out_v")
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
    engine: str = "remotion",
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
        # Step 1: Audio Mastering (with optional local BGM sidechain ducking)
        emit("AUDIO_MASTERING", 15)
        t0 = time.perf_counter()
        ok_audio = master_candidate_audio(
            source_path,
            trim_start,
            duration,
            master_audio_path,
            bgm_path=resolved_bgm,
        )
        t_audio = time.perf_counter() - t0
        if not ok_audio:
            raise RuntimeError(f"Audio mastering failed for candidate {cid}")

        encoder = probe_hardware_encoder(preference=encoder_pref)
        subtitle_cards = resolve_subtitle_cards(candidate, trim_start, trim_end)
        composited = False

        if engine != "remotion":
            # Fused Single-Pass FFmpeg Path: eliminates intermediate base/visual MP4 passes & file I/O
            render_mode = "fused_single_pass"
            t0 = time.perf_counter()
            create_ass_subtitle_file(subtitle_cards, watermark_text, duration, ass_path)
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
                source_path, trim_start, duration, crop_offset_x, str(public_base_video_path), encoder=encoder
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
                create_ass_subtitle_file(subtitle_cards, watermark_text, duration, ass_path)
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
            "bgm_applied": bool(resolved_bgm),
            "bgm_path": str(resolved_bgm) if resolved_bgm else None,
            "qa_passed": qa_passed,
            "qa_result": qa_result,
            "stage_timings_sec": {
                "render_mode": render_mode,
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
    engine: str = "remotion",
    encoder: str = "auto",
    allow_short_fixture: bool = False,
    bgm_path: str = None,
) -> dict:
    """
    Main orchestration entry point: processes handoff file and renders approved moments.
    """
    with open(handoff_path, "r", encoding="utf-8") as f:
        handoff = json.load(f)

    effective_bgm = bgm_path if bgm_path else handoff.get("bgm_path")
    if effective_bgm:
        validate_bgm_asset(effective_bgm)

    job_id = handoff.get("job_id", "job_unknown")
    source_path = handoff.get("source_path")
    if not source_path or not os.path.exists(source_path):
        raise FileNotFoundError(f"Source VOD file not found: {source_path}")

    approved_list = handoff.get("approved_candidates", [])
    if candidate_id:
        approved_list = [c for c in approved_list if c.get("candidate_id") == candidate_id]

    if not approved_list:
        raise ValueError("No matching approved candidates to render")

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
        cid = cand.get("candidate_id")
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
    parser.add_argument("--engine", default="remotion", choices=["remotion", "ffmpeg"], help="Compositing engine")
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
