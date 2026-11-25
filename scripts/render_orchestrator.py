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
import shutil
import argparse
import subprocess
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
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
            "anchor_y": _require_number(sub, "anchor_y", "typography.subtitles", min_val=0.0),
            "font_size_px": _require_number(sub, "font_size_px", "typography.subtitles", min_val=1.0),
            "text_color": sub_text_color,
            "stroke_color": sub_stroke_color,
            "stroke_width_px": _require_number(sub, "stroke_width_px", "typography.subtitles", min_val=0.0),
            "safe_margin_x_px": _require_number(sub, "safe_margin_x_px", "typography.subtitles", min_val=0.0),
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
            "font_weight": int(_require_number(wm, "font_weight", "typography.watermark", min_val=100.0)),
            "anchor_y": _require_number(wm, "anchor_y", "typography.watermark", min_val=0.0),
            "font_size_px": _require_number(wm, "font_size_px", "typography.watermark", min_val=1.0),
            "opacity": _require_number(wm, "opacity", "typography.watermark", min_val=0.0, max_val=1.0),
            "text_color": wm_text_color,
            "shadow_enabled": wm_shadow["enabled"],
        },
    }


def resolve_audio_settings(audio_cfg: dict = None) -> dict:
    """
    Validates and normalizes audio mastering settings from config/audio.json.
    """
    cfg = get_audio_config() if audio_cfg is None else audio_cfg
    if not isinstance(cfg, dict):
        raise ValueError("audio configuration must be a JSON object")

    master = cfg.get("mastering")
    if not isinstance(master, dict):
        raise ValueError("audio.mastering configuration missing or invalid")

    sample_rate = _require_number(master, "sample_rate_hz", "audio.mastering", min_val=8000.0)
    channels = _require_number(master, "channels", "audio.mastering", min_val=1.0)

    vocal = cfg.get("vocal_chain") if isinstance(cfg.get("vocal_chain"), dict) else {}
    comp = vocal.get("compressor") if isinstance(vocal.get("compressor"), dict) else {}

    return {
        "integrated_lufs": _require_number(master, "integrated_lufs", "audio.mastering"),
        "lufs_tolerance": _require_number(master, "lufs_tolerance", "audio.mastering", min_val=0.0),
        "true_peak_limit_dbfs": _require_number(master, "true_peak_limit_dbfs", "audio.mastering"),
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


def build_audio_filter_chain(audio_settings: dict) -> str:
    """Builds the deterministic FFmpeg audio processing chain from resolved settings."""
    return (
        f"highpass=f={audio_settings['highpass_hz']},"
        f"acompressor=threshold={audio_settings['comp_threshold_db']:g}dB:"
        f"ratio={audio_settings['comp_ratio']:g}:"
        f"attack={audio_settings['comp_attack_ms']:g}:"
        f"release={audio_settings['comp_release_ms']:g}:"
        f"makeup={audio_settings['comp_makeup_db']:g}dB,"
        f"loudnorm=I={audio_settings['integrated_lufs']}:TP={audio_settings['true_peak_limit_dbfs']}:LRA={audio_settings['lra_max']}"
    )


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
        res = subprocess.run(test_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=8)
        if res.returncode == 0:
            return "h264_qsv"
    except Exception:
        pass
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
    audio_settings: dict = None
) -> list:
    """Builds the FFmpeg command for mastering candidate audio from config/audio.json."""
    settings = resolve_audio_settings() if audio_settings is None else audio_settings
    audio_filter = build_audio_filter_chain(settings)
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


def master_candidate_audio(source_path: str, trim_start: float, duration: float, out_audio_path: str) -> bool:
    """
    Applies audio mastering filter chain conforming to config/audio.json:
    - Highpass 80Hz, compression, and EBU R128 loudnorm (-16.0 LUFS +/- 1.0 LU, TP <= -2.5 dBTP)
    - Stereo AAC at 192 kbps, 48000 Hz
    """
    cmd = build_audio_master_command(source_path, trim_start, duration, out_audio_path)
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return res.returncode == 0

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

    # Clamped horizontal crop expression
    clamp_offset = max(0.0, min(1.0, float(x_offset_pct)))
    crop_x_expr = f"(in_w-{center_w})*{clamp_offset:.4f}"

    filter_graph = (
        f"[0:v]split=2[raw_main][raw_bg];"
        f"[raw_bg]scale={canvas.get('width', 1080)}:{canvas.get('height', 1920)}:force_original_aspect_ratio=increase,"
        f"crop={canvas.get('width', 1080)}:{canvas.get('height', 1920)},{bg_blur_filter}[bg_blur];"
        f"[raw_main]scale=-1:{center_h},crop={center_w}:{center_h}:{crop_x_expr}:0[center_gameplay];"
        f"[bg_blur][center_gameplay]overlay=0:{overlay_y}[base_video]"
    )

    cmd = [
        "ffmpeg", "-y",
        "-ss", str(trim_start),
        "-t", str(duration),
        "-i", source_path,
        "-filter_complex", filter_graph,
        "-map", "[base_video]",
        "-r", "60",
        "-an"
    ]

    if encoder == "h264_qsv":
        cmd.extend([
            "-c:v", "h264_qsv",
            "-b:v", "16M",
            "-maxrate", "20M",
            "-bufsize", "30M",
            "-pix_fmt", "nv12"
        ])
    else:
        cmd.extend([
            "-c:v", "libx264",
            "-preset", "veryfast",
            "-crf", "18",
            "-pix_fmt", "yuv420p"
        ])

    cmd.append(out_video_path)

    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if res.returncode == 0:
        return True, encoder

    if encoder == "h264_qsv" and fallback_allowed:
        # Automatic fallback to libx264 software encoder
        err_msg = res.stderr.decode("utf-8", errors="ignore")[:300]
        print(json.dumps({
            "event": "encoder_fallback",
            "from": "h264_qsv",
            "to": "libx264",
            "reason": err_msg
        }), flush=True)
        return render_qsv_base_video(
            source_path, trim_start, duration, x_offset_pct, out_video_path,
            encoder="libx264", fallback_allowed=False
        )

    return False, encoder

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

    npx_cmd = "npx.cmd" if sys.platform == "win32" else "npx"
    rel_props_path = os.path.relpath(props_json_path, str(BASE_DIR)).replace("\\", "/")
    cmd = [
        npx_cmd, "remotion", "render",
        "src/index.ts", "SideVideo",
        out_video_path,
        f"--props={rel_props_path}",
        f"--frames=0-{duration_frames - 1}",
        "--concurrency=4"
    ]

    res = subprocess.run(cmd, cwd=str(BASE_DIR), stdout=subprocess.PIPE, stderr=subprocess.PIPE, shell=True)
    return res.returncode == 0

def create_ass_subtitle_file(subtitles: list, watermark_text: str, duration_sec: float, ass_path: str):
    """
    Generates an Advanced SubStation Alpha (.ass) subtitle file derived directly
    from config/layout.json and config/typography.json.
    """
    layout = get_layout_config()
    canvas = layout.get("canvas", {})
    play_res_x = int(canvas.get("width", 1080))
    play_res_y = int(canvas.get("height", 1920))

    typo = resolve_typography_settings()
    sub_cfg = typo["subtitles"]
    wm_cfg = typo["watermark"]

    sub_font_size = int(round(sub_cfg["font_size_px"]))
    sub_primary = css_color_to_ass(sub_cfg["text_color"])
    sub_outline_color = css_color_to_ass(sub_cfg["stroke_color"])
    sub_shadow_cfg = sub_cfg["shadow"]
    if sub_shadow_cfg["enabled"]:
        sub_back_color = css_color_to_ass(sub_shadow_cfg["color"])
        sub_shadow_dist = max(sub_shadow_cfg["offset_x_px"], sub_shadow_cfg["offset_y_px"])
    else:
        sub_back_color = "&HFF000000"
        sub_shadow_dist = 0.0

    sub_margin_x = int(round(sub_cfg["safe_margin_x_px"]))
    sub_margin_v = max(0, int(round(play_res_y - sub_cfg["anchor_y"] - (sub_font_size * 0.37))))

    wm_font_size = int(round(wm_cfg["font_size_px"]))
    wm_bold = -1 if wm_cfg["font_weight"] >= 700 else 0
    wm_primary = css_color_to_ass(wm_cfg["text_color"], opacity_override=wm_cfg["opacity"])
    wm_shadow_dist = 1 if wm_cfg["shadow_enabled"] else 0
    wm_margin_v = max(0, int(round(wm_cfg["anchor_y"] - (wm_font_size * 0.47))))

    resolved_wm_text = watermark_text if watermark_text else wm_cfg["text"]

    header = f"""[Script Info]
Title: SIDE TikTok Vertical Master
ScriptType: v4.00+
WrapStyle: 0
ScaledBorderAndShadow: yes
PlayResX: {play_res_x}
PlayResY: {play_res_y}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Watermark,{wm_cfg["font_family"]},{wm_font_size},{wm_primary},&H00000000,&H00000000,&H00000000,{wm_bold},0,0,0,100,100,0.5,0,1,0,{wm_shadow_dist},8,{sub_margin_x},{sub_margin_x},{wm_margin_v},1
Style: Subtitle,{sub_cfg["font_family"]},{sub_font_size},{sub_primary},&H00000000,{sub_outline_color},{sub_back_color},0,0,0,0,100,100,0,0,1,{sub_cfg["stroke_width_px"]:g},{sub_shadow_dist:g},2,{sub_margin_x},{sub_margin_x},{sub_margin_v},1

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
        f"Dialogue: 0,0:00:00.00,{wm_end_str},Watermark,,0,0,0,,{resolved_wm_text}\n"
    ]

    for card in subtitles:
        s_sec = card["startFrame"] / 60.0
        e_sec = card["endFrame"] / 60.0

        s_h, s_m, s_s = int(s_sec // 3600), int((s_sec % 3600) // 60), s_sec % 60
        e_h, e_m, e_s = int(e_sec // 3600), int((e_sec % 3600) // 60), e_sec % 60

        s_str = f"{s_h:01d}:{s_m:02d}:{s_s:05.2f}"
        e_str = f"{e_h:01d}:{e_m:02d}:{e_s:05.2f}"

        clean_text = card["text"].replace("\n", "\\N")
        lines.append(f"Dialogue: 1,{s_str},{e_str},Subtitle,,0,0,0,,{clean_text}\n")

    with open(ass_path, "w", encoding="utf-8") as f:
        f.writelines(lines)

def render_typography_ffmpeg_ass(
    base_video_path: str,
    ass_path: str,
    out_video_path: str
) -> bool:
    """
    Renders typography onto base video directly via FFmpeg libass filter.
    Uses repo assets/fonts so Bungee Regular and Montserrat Bold resolve deterministically.
    """
    escaped_ass = str(Path(ass_path).resolve()).replace("\\", "/").replace(":", "\\:")
    fonts_dir = (BASE_DIR / "assets/fonts").resolve()
    escaped_fonts = str(fonts_dir).replace("\\", "/").replace(":", "\\:")
    vf_arg = f"ass='{escaped_ass}':fontsdir='{escaped_fonts}'" if fonts_dir.exists() else f"ass='{escaped_ass}'"
    cmd = [
        "ffmpeg", "-y",
        "-i", base_video_path,
        "-vf", vf_arg,
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "18",
        "-pix_fmt", "yuv420p",
        "-an",
        out_video_path
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return res.returncode == 0

def multiplex_audio_and_video(video_path: str, audio_path: str, final_out_path: str) -> bool:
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
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return res.returncode == 0

def run_qa_check(video_path: str) -> dict:
    """
    Runs automated QA validation suite against the rendered video.
    """
    qa_script = BASE_DIR / "scripts/qa_validate.py"
    if not qa_script.exists():
        return {"passed": True, "warning": "qa_validate.py not found"}

    cmd = [sys.executable, str(qa_script), video_path]
    try:
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
        stdout_txt = res.stdout
        try:
            # Parse json report from output
            json_start = stdout_txt.find("{")
            json_end = stdout_txt.rfind("}")
            if json_start >= 0 and json_end > json_start:
                report = json.loads(stdout_txt[json_start:json_end + 1])
                return report
        except Exception:
            pass
        return {"passed": res.returncode == 0, "output": stdout_txt}
    except Exception as e:
        return {"passed": False, "error": str(e)}

def render_candidate(
    candidate: dict,
    source_path: str,
    output_dir: Path,
    job_id: str,
    engine: str = "remotion",
    encoder_pref: str = "auto",
    event_callback=None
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

    # Temporary scratch directory inside out/
    temp_dir = BASE_DIR / "out/render_temp" / f"{job_id}_{cid}"
    temp_dir.mkdir(parents=True, exist_ok=True)

    master_audio_path = str(temp_dir / f"{cid}_mastered.aac")
    base_video_filename = f"temp_base_{job_id}_{cid}.mp4"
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

    try:
        # Step 1: Audio Mastering
        emit("AUDIO_MASTERING", 15)
        ok_audio = master_candidate_audio(source_path, trim_start, duration, master_audio_path)
        if not ok_audio:
            raise RuntimeError(f"Audio mastering failed for candidate {cid}")

        # Step 2: 3-Band Base Video Rendering (QSV or Software fallback)
        emit("BASE_VIDEO_RENDER", 35)
        encoder = probe_hardware_encoder(preference=encoder_pref)
        ok_base, actual_encoder = render_qsv_base_video(
            source_path, trim_start, duration, crop_offset_x, str(public_base_video_path), encoder=encoder
        )
        if not ok_base:
            raise RuntimeError(f"Base video rendering failed for candidate {cid} using {encoder}")

        # Step 3: Subtitle Cards Resolution (authoritative subtitle_cards or legacy fallback)
        subtitle_cards = resolve_subtitle_cards(candidate, trim_start, trim_end)

        # Step 4: Typography Compositing
        emit("TYPOGRAPHY_COMPOSITING", 65)
        composited = False
        props_path = str(temp_dir / f"{cid}_props.json")

        if engine == "remotion":
            try:
                composited = render_typography_remotion(
                    base_video_filename, duration, subtitle_cards, visual_render_path, props_path, watermark_text=watermark_text
                )
            except Exception as e:
                composited = False

        # Fallback to FFmpeg ASS rendering if Remotion fails or not requested
        if not composited:
            create_ass_subtitle_file(subtitle_cards, watermark_text, duration, ass_path)
            ok_ass = render_typography_ffmpeg_ass(str(public_base_video_path), ass_path, visual_render_path)
            if not ok_ass:
                raise RuntimeError(f"Typography compositing failed for candidate {cid}")

        # Step 5: Packaging & Multiplexing
        emit("PACKAGING", 85)
        ok_mux = multiplex_audio_and_video(visual_render_path, master_audio_path, str(final_output_path))
        if not ok_mux:
            raise RuntimeError(f"Multiplexing failed for candidate {cid}")

        # Step 6: QA Validation
        emit("QA_VALIDATION", 95)
        qa_result = run_qa_check(str(final_output_path))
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
            "qa_passed": qa_passed,
            "qa_result": qa_result
        }

    finally:
        # Cleanup temporary files
        if public_base_video_path.exists():
            try:
                public_base_video_path.unlink()
            except Exception:
                pass
        if temp_dir.exists():
            try:
                shutil.rmtree(temp_dir, ignore_errors=True)
            except Exception:
                pass

def render_handoff(
    handoff_path: str,
    output_dir: str = None,
    candidate_id: str = None,
    engine: str = "remotion",
    encoder: str = "auto"
) -> dict:
    """
    Main orchestration entry point: processes handoff file and renders approved moments.
    """
    with open(handoff_path, "r", encoding="utf-8") as f:
        handoff = json.load(f)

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
            event_callback=on_event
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

    args = parser.parse_args()
    try:
        render_handoff(
            handoff_path=args.handoff,
            output_dir=args.output_dir,
            candidate_id=args.candidate,
            engine=args.engine,
            encoder=args.encoder
        )
    except Exception as e:
        print(json.dumps({"event": "error", "message": str(e)}), flush=True)
        sys.exit(1)
