"""Typography configuration, binary TTF metric parsing, line wrapping, and ASS subtitle helpers."""

import importlib
import os
import re
import struct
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
_library_manager: Any = importlib.import_module("scripts.intelligence.library_manager")
TECH_01_HOOK_WINDOW_SEC: float = float(_library_manager.TECH_01_HOOK_WINDOW_SEC)
TECH_01_HOOK_MAX_LINES: int = int(_library_manager.TECH_01_HOOK_MAX_LINES)

CSS_WATERMARK_LETTER_SPACING_EM = 0.08
LIBASS_EXTERIOR_STROKE_SCALE = 0.5
_HEX_COLOR_RE = re.compile(r"^#([0-9a-fA-F]{6})$")
_RGBA_COLOR_RE = re.compile(
    r"^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9]*\.?[0-9]+))?\s*\)$"
)


def get_layout_config() -> dict[str, Any]:
    """Load config/layout.json relative to BASE_DIR via scripts.config_loader."""
    return _config_loader.load_json("config/layout.json", base_dir=BASE_DIR)


def get_typography_config() -> dict[str, Any]:
    """Load config/typography.json relative to BASE_DIR via scripts.config_loader."""
    return _config_loader.load_json("config/typography.json", base_dir=BASE_DIR)


def _require_number(
    mapping: dict[str, Any],
    key: str,
    ctx: str,
    *,
    min_val: float | None = None,
    max_val: float | None = None,
) -> float:
    if (
        key not in mapping
        or isinstance(mapping[key], bool)
        or not isinstance(mapping[key], (int, float))
    ):
        raise ValueError(f"{ctx}.{key} must be a numeric value")
    val = float(mapping[key])
    if min_val is not None and val < min_val:
        raise ValueError(f"{ctx}.{key} must be >= {min_val}, got {val}")
    if max_val is not None and val > max_val:
        raise ValueError(f"{ctx}.{key} must be <= {max_val}, got {val}")
    return val


def _require_str(mapping: dict[str, Any], key: str, ctx: str) -> str:
    val = mapping.get(key)
    if not isinstance(val, str) or not val.strip():
        raise ValueError(f"{ctx}.{key} must be a non-empty string")
    return val.strip()


def css_color_to_ass(color_str: str, opacity_override: float | None = None) -> str:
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


def _resolve_typography_settings_with(
    typo_cfg: dict[str, Any] | None = None,
    *,
    config_getter: Callable[[], dict[str, Any]] | None = None,
    color_converter: Callable[..., str] | None = None,
    number_validator: Callable[..., float] | None = None,
    str_validator: Callable[[dict[str, Any], str, str], str] | None = None,
) -> dict[str, Any]:
    loader = get_typography_config if config_getter is None else config_getter
    to_ass = css_color_to_ass if color_converter is None else color_converter
    req_num = _require_number if number_validator is None else number_validator
    req_str = _require_str if str_validator is None else str_validator

    cfg = loader() if typo_cfg is None else typo_cfg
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
        offset_x = req_num(sub_shadow, "offset_x_px", "typography.subtitles.shadow", min_val=0.0)
        offset_y = req_num(sub_shadow, "offset_y_px", "typography.subtitles.shadow", min_val=0.0)
        blur_px = req_num(sub_shadow, "blur_px", "typography.subtitles.shadow", min_val=0.0)
        shadow_color = req_str(sub_shadow, "color", "typography.subtitles.shadow")
        to_ass(shadow_color)
    else:
        offset_x = 0.0
        offset_y = 0.0
        blur_px = 0.0
        shadow_color = "rgba(0, 0, 0, 0)"

    wm_shadow = wm.get("shadow")
    if not isinstance(wm_shadow, dict) or not isinstance(wm_shadow.get("enabled"), bool):
        raise ValueError("typography.watermark.shadow.enabled must be a boolean")

    sub_text_color = req_str(sub, "text_color", "typography.subtitles")
    sub_stroke_color = req_str(sub, "stroke_color", "typography.subtitles")
    to_ass(sub_text_color)
    to_ass(sub_stroke_color)
    wm_text_color = req_str(wm, "text_color", "typography.watermark")
    to_ass(wm_text_color)

    sub_font_file = sub.get("font_file")
    wm_font_file = wm.get("font_file")

    return {
        "subtitles": {
            "font_family": req_str(sub, "font_family", "typography.subtitles"),
            "font_file": (
                sub_font_file.strip()
                if isinstance(sub_font_file, str) and sub_font_file.strip()
                else None
            ),
            "anchor_y": req_num(sub, "anchor_y", "typography.subtitles", min_val=0.0),
            "font_size_px": req_num(sub, "font_size_px", "typography.subtitles", min_val=1.0),
            "text_color": sub_text_color,
            "stroke_color": sub_stroke_color,
            "stroke_width_px": req_num(sub, "stroke_width_px", "typography.subtitles", min_val=0.0),
            "safe_margin_x_px": req_num(
                sub, "safe_margin_x_px", "typography.subtitles", min_val=0.0
            ),
            "max_width_px": req_num(sub, "max_width_px", "typography.subtitles", min_val=1.0),
            "line_height": req_num(sub, "line_height", "typography.subtitles", min_val=0.5),
            "shadow": {
                "enabled": sub_shadow["enabled"],
                "offset_x_px": offset_x,
                "offset_y_px": offset_y,
                "blur_px": blur_px,
                "color": shadow_color,
            },
        },
        "watermark": {
            "text": req_str(wm, "text", "typography.watermark"),
            "font_family": req_str(wm, "font_family", "typography.watermark"),
            "font_file": (
                wm_font_file.strip()
                if isinstance(wm_font_file, str) and wm_font_file.strip()
                else None
            ),
            "font_weight": int(req_num(wm, "font_weight", "typography.watermark", min_val=100.0)),
            "anchor_y": req_num(wm, "anchor_y", "typography.watermark", min_val=0.0),
            "font_size_px": req_num(wm, "font_size_px", "typography.watermark", min_val=1.0),
            "opacity": req_num(wm, "opacity", "typography.watermark", min_val=0.0, max_val=1.0),
            "text_color": wm_text_color,
            "shadow_enabled": wm_shadow["enabled"],
        },
    }


def resolve_typography_settings(typo_cfg: dict[str, Any] | None = None) -> dict[str, Any]:
    """
    Validates and normalizes typography settings from config/typography.json.
    Fails closed with ValueError when required properties are missing or malformed.
    """
    return _resolve_typography_settings_with(typo_cfg)


def _resolve_font_file_path_in_base(
    base_dir: Path,
    font_family: str,
    font_file_rel: str | None = None,
    font_weight: int = 400,
) -> Path:
    if font_file_rel:
        candidate = base_dir / font_file_rel
        if not candidate.exists():
            raise FileNotFoundError(f"Configured font file not found: {candidate}")
        return candidate

    fonts_dir = base_dir / "assets/fonts"
    norm = re.sub(r"[^a-z0-9]+", "", font_family.lower())
    candidates: list[Path] = []
    if font_weight >= 700:
        candidates.append(fonts_dir / f"{font_family.strip().replace(' ', '')}-Bold.ttf")
        candidates.append(fonts_dir / f"{font_family.strip().replace(' ', '-')}-Bold.ttf")
    candidates.extend(
        [
            fonts_dir / f"{font_family.strip().replace(' ', '-')}.ttf",
            fonts_dir / f"{font_family.strip().replace(' ', '')}-Regular.ttf",
            fonts_dir / f"{font_family.strip().replace(' ', '')}.ttf",
        ]
    )
    for cand in candidates:
        if cand.exists():
            return cand

    if fonts_dir.exists():
        for existing in sorted(fonts_dir.glob("*.ttf")):
            stem_norm = re.sub(r"[^a-z0-9]+", "", existing.stem.lower())
            if norm and norm in stem_norm:
                return existing

    raise FileNotFoundError(f"No font asset found for {font_family!r} in {fonts_dir}")


def resolve_font_file_path(
    font_family: str,
    font_file_rel: str | None = None,
    font_weight: int = 400,
) -> Path:
    """Resolves the TTF/OTF asset path used to compute exact libass font metrics."""
    return _resolve_font_file_path_in_base(
        BASE_DIR,
        font_family,
        font_file_rel=font_file_rel,
        font_weight=font_weight,
    )


def _parse_ttf_cmap_format4(cmap: bytes, sub_off: int) -> dict[int, int]:
    seg_count = struct.unpack(">H", cmap[sub_off + 6 : sub_off + 8])[0] // 2
    end_codes = struct.unpack(f">{seg_count}H", cmap[sub_off + 14 : sub_off + 14 + 2 * seg_count])
    start_off = sub_off + 16 + 2 * seg_count
    start_codes = struct.unpack(f">{seg_count}H", cmap[start_off : start_off + 2 * seg_count])
    delta_off = start_off + 2 * seg_count
    id_deltas = struct.unpack(f">{seg_count}h", cmap[delta_off : delta_off + 2 * seg_count])
    range_off = delta_off + 2 * seg_count
    char_to_gid: dict[int, int] = {}
    for i in range(seg_count):
        sc, ec, dl = start_codes[i], end_codes[i], id_deltas[i]
        ro = struct.unpack(">H", cmap[range_off + i * 2 : range_off + i * 2 + 2])[0]
        if sc == 0xFFFF:
            break
        for cp in range(sc, ec + 1):
            if ro == 0:
                gid = (cp + dl) & 0xFFFF
            else:
                idx_pos = range_off + i * 2 + ro + (cp - sc) * 2
                val = struct.unpack(">H", cmap[idx_pos : idx_pos + 2])[0]
                gid = ((val + dl) & 0xFFFF) if val != 0 else 0
            char_to_gid[cp] = gid
    return char_to_gid


def _read_ttf_metrics_with(
    font_path: Path,
    *,
    cmap_parser: Callable[[bytes, int], dict[int, int]] | None = None,
) -> dict[str, Any]:
    parse_cmap = _parse_ttf_cmap_format4 if cmap_parser is None else cmap_parser
    data = Path(font_path).read_bytes()
    if len(data) < 12 or data[:4] not in (b"\x00\x01\x00\x00", b"OTTO", b"true", b"typ1"):
        raise ValueError(f"Invalid font file signature: {font_path}")

    num_tables = struct.unpack(">H", data[4:6])[0]
    tables: dict[str, bytes] = {}
    for idx in range(num_tables):
        off = 12 + idx * 16
        if off + 16 > len(data):
            raise ValueError(f"Corrupt font table directory: {font_path}")
        tag = data[off : off + 4].decode("latin1")
        t_off, t_len = struct.unpack(">II", data[off + 8 : off + 16])
        if t_off + t_len > len(data):
            raise ValueError(f"Corrupt font table bounds ({tag}): {font_path}")
        tables[tag] = data[t_off : t_off + t_len]

    if "head" not in tables or len(tables["head"]) < 20:
        raise ValueError(f"Font missing valid head table: {font_path}")
    units_per_em = struct.unpack(">H", tables["head"][18:20])[0]
    if units_per_em <= 0:
        raise ValueError(f"Invalid unitsPerEm ({units_per_em}) in {font_path}")

    span: float | None = None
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

    advances: list[int] = []
    if "hhea" in tables and "hmtx" in tables and len(tables["hhea"]) >= 36:
        num_hmetrics = struct.unpack(">H", tables["hhea"][34:36])[0]
        hmtx = tables["hmtx"]
        max_hmetrics = min(num_hmetrics, len(hmtx) // 4)
        advances = [struct.unpack(">H", hmtx[g * 4 : g * 4 + 2])[0] for g in range(max_hmetrics)]

    char_to_gid: dict[int, int] = {}
    if "cmap" in tables and len(tables["cmap"]) >= 4:
        cmap = tables["cmap"]
        num_sub = struct.unpack(">H", cmap[2:4])[0]
        for s in range(num_sub):
            if 12 + s * 8 > len(cmap):
                break
            pid, _eid, sub_off = struct.unpack(">HHI", cmap[4 + s * 8 : 12 + s * 8])
            if sub_off + 2 > len(cmap):
                continue
            fmt = struct.unpack(">H", cmap[sub_off : sub_off + 2])[0]
            if pid in (0, 3) and fmt == 4:
                char_to_gid = parse_cmap(cmap, sub_off)
                break

    return {
        "units_per_em": units_per_em,
        "libass_scale_factor": span / float(units_per_em),
        "advances": advances,
        "char_to_gid": char_to_gid,
    }


def _read_ttf_metrics(font_path: Path) -> dict[str, Any]:
    """Reads binary OpenType/TTF metrics (EM span, ascent/descent scale, cmap, hmtx advances)."""
    return _read_ttf_metrics_with(font_path)


def _read_ttf_libass_scale_factor_with(
    font_path: Path,
    *,
    metrics_reader: Callable[[Path], dict[str, Any]] | None = None,
) -> float:
    reader = _read_ttf_metrics if metrics_reader is None else metrics_reader
    return float(reader(font_path)["libass_scale_factor"])


def read_ttf_libass_scale_factor(font_path: Path) -> float:
    """
    Computes (winAscent + winDescent) / unitsPerEm from OpenType/TTF binary tables.
    libass scales ASS Fontsize by OS/2 usWinAscent+usWinDescent (falling back to hhea)
    rather than CSS EM square, so multiplying CSS px by this factor restores CSS sizing.
    """
    return _read_ttf_libass_scale_factor_with(font_path)


def _build_ttf_text_width_measurer_with(
    font_path: Path,
    font_size_px: float,
    *,
    metrics_reader: Callable[[Path], dict[str, Any]] | None = None,
) -> Callable[[str], float]:
    reader = _read_ttf_metrics if metrics_reader is None else metrics_reader
    metrics = reader(font_path)
    advances: list[int] = metrics["advances"]
    char_to_gid: dict[int, int] = metrics["char_to_gid"]
    upem: int = metrics["units_per_em"]
    if not advances:
        raise ValueError(f"Font missing valid hmtx advance widths: {font_path}")
    default_adv = advances[0]

    def measure(text: str) -> float:
        total_units = 0
        for ch in text:
            gid = char_to_gid.get(ord(ch), 0)
            total_units += (
                advances[gid] if gid < len(advances) else advances[-1] if advances else default_adv
            )
        return (total_units * float(font_size_px)) / float(upem)

    return measure


def build_ttf_text_width_measurer(font_path: Path, font_size_px: float) -> Callable[[str], float]:
    """Returns a callable computing horizontal text advance width in CSS px from TTF metrics."""
    return _build_ttf_text_width_measurer_with(font_path, font_size_px)


def wrap_subtitle_lines(
    text: str,
    measure_width_fn: Callable[[str], float],
    max_width_px: float,
) -> list[str]:
    """
    Replicates CSS `white-space: pre-wrap; word-break: break-word` greedy line wrapping:
    preserves explicit `\\n` breaks and wraps overflowing words at `max_width_px`.
    """
    if not isinstance(text, str) or not text.strip():
        return []

    def split_long_word(token: str) -> list[str]:
        if measure_width_fn(token) <= max_width_px or len(token) <= 1:
            return [token]
        chunks: list[str] = []
        cur = ""
        for ch in token:
            if cur and measure_width_fn(cur + ch) > max_width_px:
                chunks.append(cur)
                cur = ch
            else:
                cur += ch
        if cur:
            chunks.append(cur)
        return chunks

    lines: list[str] = []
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


def chunk_speech_to_subtitle_cards(
    speech_segments: list[dict[str, Any]],
    trim_start: float,
    trim_end: float,
    fps: int = 60,
) -> list[dict[str, Any]]:
    """
    Converts speech segments into subtitle cards conforming to brand invariants:
    - 3 to 6 words per card (side-editor rule)
    - 100% UPPERCASE
    - Start and end frames computed relative to candidate trim_start
    """
    cards: list[dict[str, Any]] = []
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
        chunks = [words[i : i + chunk_size] for i in range(0, len(words), chunk_size)]
        total_duration = s_end - s_start
        chunk_duration = total_duration / max(1, len(chunks))

        for idx, chunk in enumerate(chunks):
            c_start_sec = s_start + (idx * chunk_duration) - trim_start
            c_end_sec = c_start_sec + chunk_duration

            start_frame = max(0, int(round(c_start_sec * fps)))
            end_frame = max(start_frame + 1, int(round(c_end_sec * fps)))

            card_text = " ".join(chunk).upper()
            cards.append(
                {
                    "id": f"sub-{card_idx}",
                    "startFrame": start_frame,
                    "endFrame": end_frame,
                    "text": card_text,
                }
            )
            card_idx += 1

    return cards


def _resolve_subtitle_cards_with(
    candidate: dict[str, Any],
    trim_start: float,
    trim_end: float,
    fps: int = 60,
    *,
    chunker: Callable[..., list[dict[str, Any]]] | None = None,
) -> list[dict[str, Any]]:
    chunk_fn = chunk_speech_to_subtitle_cards if chunker is None else chunker
    if "subtitle_cards" not in candidate:
        speech_segments = candidate.get("speech_segments") or []
        return chunk_fn(speech_segments, trim_start, trim_end, fps=fps)

    raw_cards = candidate["subtitle_cards"]
    if not isinstance(raw_cards, list):
        raise ValueError("subtitle_cards must be a list when provided")
    if len(raw_cards) == 0:
        return []

    max_frames = max(1, int(round((trim_end - trim_start) * fps)))
    resolved: list[dict[str, Any]] = []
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
            end_frame = min(
                max_frames, max(start_frame + 1, int(round((c_end - trim_start) * fps)))
            )
            if start_frame >= max_frames or end_frame <= start_frame:
                continue
        else:
            raise ValueError(
                f"subtitle_cards[{idx - 1}] requires startFrame/endFrame or start_sec/end_sec"
            )

        out_card: dict[str, Any] = {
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


def resolve_subtitle_cards(
    candidate: dict[str, Any],
    trim_start: float,
    trim_end: float,
    fps: int = 60,
) -> list[dict[str, Any]]:
    """
    Resolves subtitle cards for rendering:
    - If `subtitle_cards` is present, uses it as authoritative input (`[]` renders no subtitles).
    - Only falls back to legacy chunking when `subtitle_cards` is omitted entirely.
    """
    return _resolve_subtitle_cards_with(candidate, trim_start, trim_end, fps=fps)


def _render_ass_document(
    subtitles: list[dict[str, Any]],
    watermark_text: str | None,
    duration_sec: float,
    ass_path: str,
    *,
    layout: dict[str, Any],
    typo: dict[str, Any],
    hook_text: str | None = None,
    hook_duration_sec: float = TECH_01_HOOK_WINDOW_SEC,
    font_resolver: Callable[..., Path] | None = None,
    scale_reader: Callable[[Path], float] | None = None,
    color_converter: Callable[..., str] | None = None,
    width_measurer_factory: Callable[[Path, float], Callable[[str], float]] | None = None,
    line_wrapper: Callable[[str, Callable[[str], float], float], list[str]] | None = None,
) -> None:
    resolve_font = resolve_font_file_path if font_resolver is None else font_resolver
    read_scale = read_ttf_libass_scale_factor if scale_reader is None else scale_reader
    to_ass = css_color_to_ass if color_converter is None else color_converter
    build_measurer = (
        build_ttf_text_width_measurer if width_measurer_factory is None else width_measurer_factory
    )
    wrap_lines = wrap_subtitle_lines if line_wrapper is None else line_wrapper

    canvas = layout.get("canvas", {})
    play_res_x = int(canvas.get("width", 1080))
    play_res_y = int(canvas.get("height", 1920))

    sub_cfg = typo["subtitles"]
    wm_cfg = typo["watermark"]

    sub_font_path = resolve_font(sub_cfg["font_family"], sub_cfg.get("font_file"))
    sub_scale = read_scale(sub_font_path)
    sub_font_size = round(sub_cfg["font_size_px"] * sub_scale, 2)

    wm_font_path = resolve_font(
        wm_cfg["font_family"], wm_cfg.get("font_file"), wm_cfg["font_weight"]
    )
    wm_scale = read_scale(wm_font_path)
    wm_font_size = round(wm_cfg["font_size_px"] * wm_scale, 2)

    sub_primary = to_ass(sub_cfg["text_color"])
    sub_outline_color = to_ass(sub_cfg["stroke_color"])
    # CSS paint-order: stroke fill renders half of stroke_width_px exterior; ASS Outline is full exterior
    sub_outline_width = round(sub_cfg["stroke_width_px"] * LIBASS_EXTERIOR_STROKE_SCALE, 2)
    sub_shadow_cfg = sub_cfg["shadow"]
    if sub_shadow_cfg["enabled"]:
        sub_back_color = to_ass(sub_shadow_cfg["color"])
        sub_shadow_dist = max(sub_shadow_cfg["offset_x_px"], sub_shadow_cfg["offset_y_px"])
    else:
        sub_back_color = "&HFF000000"
        sub_shadow_dist = 0.0

    sub_margin_x = int(round(sub_cfg["safe_margin_x_px"]))
    sub_center_y = int(round(sub_cfg["anchor_y"]))
    sub_measure_width = build_measurer(sub_font_path, sub_cfg["font_size_px"])
    sub_effective_max_width = min(
        float(sub_cfg["max_width_px"]),
        max(1.0, float(play_res_x) - 2.0 * float(sub_margin_x)),
    )
    sub_line_pitch_px = float(sub_cfg["font_size_px"]) * float(sub_cfg["line_height"])

    wm_bold = -1 if wm_cfg["font_weight"] >= 700 else 0
    wm_primary = to_ass(wm_cfg["text_color"], opacity_override=wm_cfg["opacity"])
    wm_shadow_dist = 1 if wm_cfg["shadow_enabled"] else 0
    wm_spacing = round(wm_cfg["font_size_px"] * CSS_WATERMARK_LETTER_SPACING_EM, 2)
    wm_center_y = int(round(wm_cfg["anchor_y"]))

    center_x = play_res_x // 2
    center_y = play_res_y // 2
    resolved_wm_text = watermark_text if watermark_text else wm_cfg["text"]
    hook_font_px = float(sub_cfg["font_size_px"]) * 1.35
    hook_font_size = round(hook_font_px * sub_scale, 2)
    hook_outline_width = round(max(3.5, sub_outline_width * 1.25), 2)
    hook_measure_width = build_measurer(sub_font_path, hook_font_px)
    hook_line_pitch_px = hook_font_px * float(sub_cfg["line_height"])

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
Style: Hook,{sub_cfg["font_family"]},{hook_font_size:g},&H00FFFFFF,&H00000000,&H00000000,{sub_back_color},-1,0,0,0,100,100,0,0,1,{hook_outline_width:g},{sub_shadow_dist:g},5,{sub_margin_x},{sub_margin_x},0,1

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
        f"Dialogue: 0,0:00:00.00,{wm_end_str},Watermark,,0,0,0,,{{\\pos({center_x},{wm_center_y})}}{resolved_wm_text}\n",
    ]

    clean_hook = hook_text.strip().upper() if isinstance(hook_text, str) and hook_text.strip() else ""
    active_hook_window = 0.0
    if clean_hook and hook_duration_sec > 0 and duration_sec > 0:
        active_hook_window = min(duration_sec, float(hook_duration_sec))
        hk_h = int(active_hook_window // 3600)
        hk_m = int((active_hook_window % 3600) // 60)
        hk_s = active_hook_window % 60
        hk_end_str = f"{hk_h:01d}:{hk_m:02d}:{hk_s:05.2f}"
        hook_lines = wrap_lines(clean_hook, hook_measure_width, sub_effective_max_width)[
            :TECH_01_HOOK_MAX_LINES
        ]
        hook_line_count = len(hook_lines)
        for line_idx, line_text in enumerate(hook_lines):
            if not line_text:
                continue
            line_y = round(
                center_y + (line_idx - (hook_line_count - 1) / 2.0) * hook_line_pitch_px, 1
            )
            lines.append(
                f"Dialogue: 2,0:00:00.00,{hk_end_str},Hook,,0,0,0,,{{\\pos({center_x},{line_y:g})}}{line_text}\n"
            )

    for card in subtitles:
        s_sec = card["startFrame"] / 60.0
        e_sec = card["endFrame"] / 60.0
        # Suppress normal subtitle cards that start during the active 0-1.5s hook window
        if active_hook_window > 0 and s_sec < active_hook_window:
            continue

        s_h, s_m, s_s = int(s_sec // 3600), int((s_sec % 3600) // 60), s_sec % 60
        e_h, e_m, e_s = int(e_sec // 3600), int((e_sec % 3600) // 60), e_sec % 60

        s_str = f"{s_h:01d}:{s_m:02d}:{s_s:05.2f}"
        e_str = f"{e_h:01d}:{e_m:02d}:{e_s:05.2f}"

        wrapped_lines = wrap_lines(card["text"], sub_measure_width, sub_effective_max_width)
        if not wrapped_lines:
            continue
        line_count = len(wrapped_lines)
        for line_idx, line_text in enumerate(wrapped_lines):
            if not line_text:
                continue
            # Preserve CSS line-height pitch around anchor_y instead of Bungee's 2.574x OS/2 span
            line_y = round(
                sub_center_y + (line_idx - (line_count - 1) / 2.0) * sub_line_pitch_px, 1
            )
            lines.append(
                f"Dialogue: 1,{s_str},{e_str},Subtitle,,0,0,0,,{{\\pos({center_x},{line_y:g})}}{line_text}\n"
            )

    with open(ass_path, "w", encoding="utf-8") as f:
        f.writelines(lines)


def create_ass_subtitle_file(
    subtitles: list[dict[str, Any]],
    watermark_text: str | None,
    duration_sec: float,
    ass_path: str,
    hook_text: str | None = None,
    hook_duration_sec: float = TECH_01_HOOK_WINDOW_SEC,
) -> None:
    """
    Generates an Advanced SubStation Alpha (.ass) subtitle file derived directly
    from config/layout.json, config/typography.json, and binary TTF ascent/descent metrics.
    """
    layout = get_layout_config()
    typo = resolve_typography_settings()
    _render_ass_document(
        subtitles,
        watermark_text,
        duration_sec,
        ass_path,
        layout=layout,
        typo=typo,
        hook_text=hook_text,
        hook_duration_sec=hook_duration_sec,
        font_resolver=resolve_font_file_path,
        scale_reader=read_ttf_libass_scale_factor,
        color_converter=css_color_to_ass,
        width_measurer_factory=build_ttf_text_width_measurer,
        line_wrapper=wrap_subtitle_lines,
    )
