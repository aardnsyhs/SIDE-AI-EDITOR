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


# Mode 1 (improved dialogue) "bumbu" defaults. Every value is wired into the
# generated ASS document; there are no enable/disable toggles. A config file
# without a mode1_bumbu section resolves to these defaults so older configs
# still render with the same Mode 1 treatment.
# One emphasis system only (Zella, Ascynd Hormozi guide, CapsAI): the
# active karaoke word is amber with a small pop; a sparse keyword is held
# larger and peaks slightly higher when active. No second keyword color.
MODE1_BUMBU_DEFAULTS: dict[str, Any] = {
    "active_word_color": "#FFD60A",
    "active_pop_scale_pct": 106.0,
    "active_pop_ms": 100.0,
    "emphasis_overshoot_pct": 115.0,
    "emphasis_scale_pct": 112.0,
    "emphasis_pop_ms": 100.0,
    "max_emphasis_words_per_clip": 2,
    # Hook text is present from frame 1 and hard-cuts to dialogue.
    "hook_fade_in_ms": 0.0,
    "hook_fade_out_ms": 0.0,
}


def _resolve_mode1_bumbu(
    cfg: dict[str, Any],
    *,
    color_converter: Callable[..., str],
    number_validator: Callable[..., float],
    str_validator: Callable[[dict[str, Any], str, str], str],
) -> dict[str, Any]:
    raw = cfg.get("mode1_bumbu")
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ValueError("typography.mode1_bumbu configuration must be a JSON object")
    merged = {**MODE1_BUMBU_DEFAULTS, **raw}
    ctx = "typography.mode1_bumbu"
    active_color = str_validator(merged, "active_word_color", ctx)
    color_converter(active_color)
    return {
        "active_word_color": active_color,
        # No subtitle outline (Mazino 2026-12-11): legibility comes from a
        # soft drop shadow only. Keyword distinction is scale + pop +
        # active color, never a second color system.
        "active_pop_scale_pct": number_validator(
            merged, "active_pop_scale_pct", ctx, min_val=100.0, max_val=108.0
        ),
        "active_pop_ms": number_validator(
            merged, "active_pop_ms", ctx, min_val=0.0, max_val=120.0
        ),
        "emphasis_overshoot_pct": number_validator(
            merged, "emphasis_overshoot_pct", ctx, min_val=100.0, max_val=130.0
        ),
        "emphasis_scale_pct": number_validator(
            merged, "emphasis_scale_pct", ctx, min_val=100.0, max_val=115.0
        ),
        "emphasis_pop_ms": number_validator(
            merged, "emphasis_pop_ms", ctx, min_val=0.0, max_val=120.0
        ),
        "max_emphasis_words_per_clip": int(
            number_validator(merged, "max_emphasis_words_per_clip", ctx, min_val=0.0, max_val=4.0)
        ),
        "hook_fade_in_ms": number_validator(merged, "hook_fade_in_ms", ctx, min_val=0.0),
        "hook_fade_out_ms": number_validator(merged, "hook_fade_out_ms", ctx, min_val=0.0),
    }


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
        "mode1_bumbu": _resolve_mode1_bumbu(
            cfg,
            color_converter=to_ass,
            number_validator=req_num,
            str_validator=req_str,
        ),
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


# Parsed TTF metrics are immutable per font file version; ASS generation asks
# for the subtitle font three times (scale, measure, hook measure). Cache by
# (path, mtime_ns, size) so repeat renders in one process skip re-parsing.
_TTF_METRICS_CACHE: dict[tuple[str, int, int], dict[str, Any]] = {}


def _read_ttf_metrics_with(
    font_path: Path,
    *,
    cmap_parser: Callable[[bytes, int], dict[int, int]] | None = None,
) -> dict[str, Any]:
    cache_key: tuple[str, int, int] | None = None
    if cmap_parser is None:
        try:
            stat = Path(font_path).stat()
            cache_key = (str(Path(font_path).resolve()), stat.st_mtime_ns, stat.st_size)
        except OSError:
            cache_key = None
        if cache_key is not None and cache_key in _TTF_METRICS_CACHE:
            return _TTF_METRICS_CACHE[cache_key]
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

    metrics = {
        "units_per_em": units_per_em,
        "libass_scale_factor": span / float(units_per_em),
        "advances": advances,
        "char_to_gid": char_to_gid,
    }
    if cache_key is not None:
        _TTF_METRICS_CACHE[cache_key] = metrics
    return metrics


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


# Indonesian function words that should never become kinetic emphasis words.
_MODE1_STOPWORDS = frozenset(
    {
        "yang", "dan", "di", "ke", "dari", "ini", "itu", "aku", "kamu", "dia",
        "kita", "kami", "mereka", "ada", "tidak", "nggak", "gak", "ga", "ya",
        "sudah", "udah", "akan", "bisa", "juga", "sama", "untuk", "dengan",
        "pada", "dalam", "kalau", "kalo", "tapi", "atau", "jadi", "aja",
        "saja", "lah", "dong", "sih", "nih", "tuh", "kok", "kan", "bang",
        "mas", "kak", "pak", "bu", "the", "a", "an", "is", "to", "of",
    }
)


def _word_core(token: str) -> str:
    return re.sub(r"[^0-9A-Za-zÀ-ÿ-]", "", token).lower()


def normalize_card_words(
    raw_words: Any,
    *,
    offset_sec: float,
    card_start_sec: float,
    card_end_sec: float,
) -> list[dict[str, Any]]:
    """
    Normalizes raw word timings to clip-relative seconds clamped to the card
    window. ``offset_sec`` is subtracted from every raw timestamp (trim_start
    for VOD-absolute words, 0 for already-projected handoff words). Invalid
    entries are dropped; the caller keeps the raw list untouched elsewhere.
    """
    if not isinstance(raw_words, list):
        return []
    out: list[dict[str, Any]] = []
    for raw in raw_words:
        if not isinstance(raw, dict):
            continue
        word = raw.get("word")
        if not isinstance(word, str) or not word.strip():
            continue
        try:
            start = float(raw["start_sec"]) - offset_sec
            end = float(raw["end_sec"]) - offset_sec
        except (KeyError, TypeError, ValueError):
            continue
        if end < start:
            continue
        start = max(card_start_sec, min(card_end_sec, start))
        end = max(start, min(card_end_sec, end))
        if end <= card_start_sec or start >= card_end_sec:
            continue
        entry: dict[str, Any] = {
            "word": word.strip().upper(),
            "start_sec": round(start, 3),
            "end_sec": round(end, 3),
        }
        if raw.get("emphasis") is True:
            entry["emphasis"] = True
        if isinstance(raw.get("token_index"), int):
            entry["token_index"] = raw["token_index"]
        out.append(entry)
    out.sort(key=lambda w: (w["start_sec"], w["end_sec"]))
    return out


def _detect_words_offset(
    raw_words: Any, trim_start: float, card_start_sec: float, card_end_sec: float
) -> float:
    """
    Handoff-projected cards carry clip-relative word times; raw cards may
    carry VOD-absolute times. Prefer clip-relative when any word overlaps the
    card window; otherwise fall back to subtracting trim_start when that
    makes words overlap. Deterministic, no guessing beyond those two cases.
    """
    if trim_start <= 0 or not isinstance(raw_words, list):
        return 0.0

    def overlaps(offset: float) -> bool:
        for raw in raw_words:
            if not isinstance(raw, dict):
                continue
            try:
                start = float(raw["start_sec"]) - offset
                end = float(raw["end_sec"]) - offset
            except (KeyError, TypeError, ValueError):
                continue
            if end > card_start_sec and start < card_end_sec:
                return True
        return False

    if overlaps(0.0):
        return 0.0
    return trim_start if overlaps(trim_start) else 0.0


def card_word_tokens(card: dict[str, Any]) -> list[dict[str, Any]]:
    """
    Display tokens aligned 1:1 to card text with clip-relative timings,
    or [] for a plain card. Preview/export parity (Mazino 2026-12-11):
    karaoke runs only on real aligned word timings. Edited/misaligned
    text and emphasis-metadata-only cards render plain in BOTH preview
    and ASS; no estimated even-split karaoke divergence. Trim-clipped
    subsets align by token_index order.
    """
    text = str(card.get("text", "")).strip()
    tokens = text.split()
    if not tokens:
        return []
    card_start = card["startFrame"] / 60.0
    card_end = card["endFrame"] / 60.0
    words = card.get("words_clip")
    if not isinstance(words, list) or not words:
        words = normalize_card_words(
            card.get("words"),
            offset_sec=0.0,
            card_start_sec=card_start,
            card_end_sec=card_end,
        )
    if not words:
        return []
    # Align by token_index when present (trim-clipped subsets keep their
    # original indices); otherwise positional order.
    if all(isinstance(w.get("token_index"), int) for w in words):
        words = sorted(words, key=lambda w: w["token_index"])
    if len(words) != len(tokens) or not all(
        _word_core(w["word"]) == _word_core(tok) for w, tok in zip(words, tokens, strict=True)
    ):
        return []
    explicit = card.get("emphasis_words")
    explicit_set = (
        {str(e).upper() for e in explicit} if isinstance(explicit, list) else set()
    )
    return [
        {
            "word": tok,
            "start_sec": float(w["start_sec"]),
            "end_sec": float(w["end_sec"]),
            "emphasis": bool(w.get("emphasis")) or tok.upper() in explicit_set,
            "timed": True,
        }
        for w, tok in zip(words, tokens, strict=True)
    ]

def card_has_karaoke_source(card: dict[str, Any]) -> bool:
    """
    Karaoke/emphasis rendering requires a timing source: normalized or raw
    word timings, or explicit emphasis metadata. Cards without any of those
    (e.g. manually typed cards) keep the legacy plain subtitle rendering.
    """
    return bool(
        card.get("words_clip") or card.get("words") or card.get("emphasis_words")
    )


def plan_mode1_bumbu(
    subtitles: list[dict[str, Any]],
    *,
    max_emphasis_words: int = 2,
) -> dict[str, Any]:
    """
    Plans Mode 1 bumbu once per clip so ASS, filtergraph camera, and SFX pops
    all agree, in clip-relative seconds: up to ``max_emphasis_words`` kinetic
    emphasis words per clip (explicit metadata wins; otherwise longest-held
    content words, at most one per card and roughly one per three cards,
    preferring distinct cards) plus camera reframe times.
    Reframe times are dialogue restarts after a >=0.6s pause only: emphasis
    words during continuous speech never move the camera, because a zoom
    step mid-sentence reads as a fake cut. The hook is a prepended segment
    before the clip, so no card is suppressed and early cards plan normally.
    """
    per_card_tokens: list[list[dict[str, Any]]] = []
    explicit: list[tuple[int, int, float]] = []
    candidates: list[tuple[float, int, int, float]] = []
    for card_idx, card in enumerate(subtitles):
        tokens = card_word_tokens(card)
        per_card_tokens.append(tokens)
        if not card_has_karaoke_source(card):
            continue
        for word_idx, tok in enumerate(tokens):
            if tok["emphasis"]:
                explicit.append((card_idx, word_idx, tok["start_sec"]))
                continue
            core = _word_core(tok["word"])
            duration = tok["end_sec"] - tok["start_sec"]
            if len(core) < 4 or core in _MODE1_STOPWORDS:
                continue
            if tok["timed"] and duration < 0.28:
                continue
            score = duration * 2.0 + min(len(core), 10) * 0.05
            if word_idx == len(tokens) - 1:
                score += 0.15
            candidates.append((score, card_idx, word_idx, tok["start_sec"]))

    chosen: list[tuple[int, int, float]] = []
    if explicit:
        # Explicit metadata is an editorial decision; only the clip cap binds.
        chosen = sorted(explicit, key=lambda e: e[2])[:max(0, max_emphasis_words)]
    else:
        # Keyword frequency cap: roughly one keyword per three cards, so a
        # short clip gets one and keyword pops stay medium interrupts, not
        # a per-card habit. At most one keyword per card.
        frequency_cap = max(1, -(-len(subtitles) // 3)) if subtitles else 0
        effective_max = min(max(0, max_emphasis_words), frequency_cap)
        used_cards: set[int] = set()
        for _score, card_idx, word_idx, start in sorted(candidates, reverse=True):
            if len(chosen) >= effective_max:
                break
            if card_idx in used_cards:
                continue
            chosen.append((card_idx, word_idx, start))
            used_cards.add(card_idx)

    emphasis = {(card_idx, word_idx) for card_idx, word_idx, _ in chosen}
    emphasis_times = sorted(start for _, _, start in chosen)

    reframe_times: list[float] = []
    prev_end: float | None = None
    for card in subtitles:
        start = card["startFrame"] / 60.0
        end = card["endFrame"] / 60.0
        if prev_end is not None and start - prev_end >= 0.6:
            reframe_times.append(start)
        prev_end = end if prev_end is None else max(prev_end, end)

    return {
        "emphasis": emphasis,
        "emphasis_times_sec": [round(t, 3) for t in emphasis_times],
        # Explicit metadata emphasis is an editorial beat; auto-selected
        # longest-held words are visual only and must not trigger SFX
        # (2026-12-11: a pop fired mid ordinary conversation).
        "emphasis_explicit": bool(explicit),
        "explicit_emphasis_times_sec": [round(t, 3) for _, _, t in chosen] if explicit else [],
        "reframe_times_sec": [round(t, 3) for t in sorted(set(reframe_times))],
        "per_card_tokens": per_card_tokens,
    }


def chunk_speech_to_subtitle_cards(
    speech_segments: list[dict[str, Any]],
    trim_start: float,
    trim_end: float,
    fps: int = 60,
) -> list[dict[str, Any]]:
    """
    Legacy fallback when subtitle_cards is omitted. Mirrors the canonical
    card builder (worker/import_colab_transcript.py, shared JS): pause-aware
    phrase splits (gap >0.4s, or word >0.8s absorbing a pause), 3-6 word
    grouping inside phrases, card end capped at last effective word end
    +0.25s hold, wordless cards capped per token. No card spans silence,
    so the legacy path matches preview instead of regrouping fixed-4.
    """
    cards: list[dict[str, Any]] = []
    card_idx = 1

    def split_groups(items: list) -> list[list]:
        if len(items) <= 6:
            return [list(items)] if items else []
        groups = [items[i : i + 4] for i in range(0, len(items), 4)]
        if len(groups) >= 2 and len(groups[-1]) < 3 and len(groups[-2]) + len(groups[-1]) <= 6:
            groups[-2] = groups[-2] + groups[-1]
            groups.pop()
        return groups

    for seg in speech_segments:
        s_start = max(trim_start, float(seg.get("start_sec", 0.0)))
        s_end = min(trim_end, float(seg.get("end_sec", s_start + 1.0)))
        if s_end <= s_start:
            continue
        raw_text = str(seg.get("text", "")).strip()
        words_text = raw_text.split()
        if not words_text:
            continue
        timed = normalize_card_words(
            seg.get("words"),
            offset_sec=trim_start,
            card_start_sec=s_start - trim_start,
            card_end_sec=s_end - trim_start,
        )
        use_timed = len(timed) == len(words_text) and all(
            _word_core(w["word"]) == _word_core(tok)
            for w, tok in zip(timed, words_text, strict=True)
        )
        if use_timed:
            phrases: list[list[dict[str, Any]]] = []
            phrase: list[dict[str, Any]] = []
            for i, w in enumerate(timed):
                phrase.append(w)
                if i + 1 >= len(timed):
                    break
                nxt = timed[i + 1]
                gap = nxt["start_sec"] - w["end_sec"]
                dur = w["end_sec"] - w["start_sec"]
                if gap > 0.401 or (dur > 0.801 and gap >= -0.05):
                    phrases.append(phrase)
                    phrase = []
            if phrase:
                phrases.append(phrase)
            for ph in phrases:
                for group in split_groups(ph):
                    c_start = group[0]["start_sec"]
                    last = group[-1]
                    eff_end = min(last["end_sec"], last["start_sec"] + 0.8)
                    c_end = min(s_end - trim_start, eff_end + 0.25)
                    c_end = max(c_end, c_start + 0.05)
                    start_frame = max(0, int(round(c_start * fps)))
                    end_frame = max(start_frame + 1, int(round(c_end * fps)))
                    cards.append({
                        "id": f"sub-{card_idx}",
                        "startFrame": start_frame,
                        "endFrame": end_frame,
                        "text": " ".join(w["word"] for w in group).upper(),
                        "words": group,
                        "words_clip": group,
                    })
                    card_idx += 1
        else:
            groups = split_groups(words_text)
            total = s_end - s_start
            cursor = s_start - trim_start
            for group in groups:
                share = total * len(group) / len(words_text)
                c_start = cursor
                c_end = min(s_end - trim_start, c_start + max(2.5, len(group) * 1.0), c_start + share) if share < max(2.5, len(group) * 1.0) else c_start + share
                c_end = max(c_end, c_start + 0.05)
                start_frame = max(0, int(round(c_start * fps)))
                end_frame = max(start_frame + 1, int(round(c_end * fps)))
                cards.append({
                    "id": f"sub-{card_idx}",
                    "startFrame": start_frame,
                    "endFrame": end_frame,
                    "text": " ".join(group).upper(),
                })
                card_idx += 1
                cursor += share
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
        if "vod_start_sec" in card and "start_sec" in card and "end_sec" in card:
            # Handoff-projected canonical cards: clip-relative seconds are
            # authoritative, frames are derived quantization (parity).
            clip_len = trim_end - trim_start
            c_start = max(0.0, float(card["start_sec"]))
            c_end = min(clip_len, float(card["end_sec"]))
            if c_end - c_start < 0.05:
                continue
            start_frame = max(min_start_frame, int(round(c_start * fps)))
            end_frame = min(max_frames, max(start_frame + 1, int(round(c_end * fps))))
            if start_frame >= max_frames or end_frame <= start_frame:
                continue
        elif "startFrame" in card and "endFrame" in card:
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
            # Raw words stay verbatim (provenance); words_clip is the
            # normalized clip-relative copy Mode 1 karaoke timing consumes.
            out_card["words"] = card["words"]
            card_start_sec = start_frame / fps
            card_end_sec = end_frame / fps
            offset = (
                0.0
                if "vod_start_sec" in card
                else trim_start
                if "startFrame" not in card
                else _detect_words_offset(
                    card["words"], trim_start, card_start_sec, card_end_sec
                )
            )
            words_clip = normalize_card_words(
                card["words"],
                offset_sec=offset,
                card_start_sec=card_start_sec,
                card_end_sec=card_end_sec,
            )
            if words_clip:
                out_card["words_clip"] = words_clip
        if isinstance(card.get("emphasis_words"), list):
            out_card["emphasis_words"] = card["emphasis_words"]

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


def _ass_time(sec: float) -> str:
    sec = max(0.0, float(sec))
    return f"{int(sec // 3600):01d}:{int((sec % 3600) // 60):02d}:{sec % 60:05.2f}"


def _escape_ass_text(text: str) -> str:
    return text.replace("\\", "\\\\").replace("{", "\\{").replace("}", "\\}")


def _wrap_token_lines(
    tokens: list[dict[str, Any]],
    paragraph_ids: list[int],
    measure_width_fn: Callable[[str], float],
    max_width_px: float,
) -> list[list[int]] | None:
    """
    Greedy word wrap returning lines of token indices, honoring explicit
    paragraph breaks. Returns None when a single token exceeds the max width
    (caller falls back to plain wrapped text for that card).
    """
    lines: list[list[int]] = []
    current: list[int] = []
    current_para: int | None = None

    def line_width(idxs: list[int]) -> float:
        return measure_width_fn(" ".join(tokens[i]["word"] for i in idxs))

    for idx, tok in enumerate(tokens):
        if measure_width_fn(tok["word"]) > max_width_px:
            return None
        para = paragraph_ids[idx] if idx < len(paragraph_ids) else 0
        if current and (para != current_para or line_width([*current, idx]) > max_width_px):
            lines.append(current)
            current = []
        current.append(idx)
        current_para = para
    if current:
        lines.append(current)
    return lines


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
    bumbu_plan: dict[str, Any] | None = None,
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
    # Preview/export parity: unspoken words dimmed (opacity 0.75, same
    # as CropGuide916 preview) or hidden (reveal) until their turn.
    unspoken_mode = str(sub_cfg.get("unspoken_mode") or "dimmed").lower()
    unspoken_alpha_tag = (
        "\\1a&H40&" if unspoken_mode == "dimmed"
        else "\\1a&HFF&" if unspoken_mode == "reveal"
        else ""
    )

    sub_font_path = resolve_font(sub_cfg["font_family"], sub_cfg.get("font_file"))
    sub_scale = read_scale(sub_font_path)
    sub_font_size = round(sub_cfg["font_size_px"] * sub_scale, 2)

    wm_font_path = resolve_font(
        wm_cfg["font_family"], wm_cfg.get("font_file"), wm_cfg["font_weight"]
    )
    wm_scale = read_scale(wm_font_path)
    wm_font_size = round(wm_cfg["font_size_px"] * wm_scale, 2)

    sub_primary = to_ass(sub_cfg["text_color"])
    # CSS paint-order: stroke fill renders half of stroke_width_px exterior; ASS Outline is full exterior.
    # Configured stroke is 0 (no black outline); outline color is fully
    # transparent at width 0 so no outline can render. Legibility support
    # is the drop shadow: ASS Shadow depth from config offsets and
    # BackColour from config shadow color/alpha. No \blur tag is ever
    # emitted: in libass \blur softens the glyph fill itself, not only
    # the shadow (2026-12-11 export: text sharp before animation, soft
    # during; edge gradient p99 100 -> 43).
    sub_outline_width = round(sub_cfg["stroke_width_px"] * LIBASS_EXTERIOR_STROKE_SCALE, 2)
    sub_outline_color = (
        "&HFF000000" if sub_outline_width == 0 else to_ass(sub_cfg["stroke_color"])
    )
    sub_shadow_cfg = sub_cfg["shadow"]
    if sub_shadow_cfg["enabled"]:
        sub_back_color = to_ass(sub_shadow_cfg["color"])
        sub_shadow_dist = max(sub_shadow_cfg["offset_x_px"], sub_shadow_cfg["offset_y_px"])
        sub_blur_tag = ""  # see above: \blur would soften the fill
    else:
        sub_back_color = "&HFF000000"
        sub_shadow_dist = 0.0
        sub_blur_tag = ""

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
    hook_outline_width = sub_outline_width
    hook_measure_width = build_measurer(sub_font_path, hook_font_px)
    hook_line_pitch_px = hook_font_px * float(sub_cfg["line_height"])

    bumbu = {**MODE1_BUMBU_DEFAULTS, **(typo.get("mode1_bumbu") or {})}
    active_color_tag = f"\\1c{to_ass(bumbu['active_word_color'])}&"
    emphasis_scale = float(bumbu["emphasis_scale_pct"])
    emphasis_pop_ms = int(round(float(bumbu["emphasis_pop_ms"])))
    active_pop_scale = float(bumbu["active_pop_scale_pct"])
    active_pop_ms = int(round(float(bumbu["active_pop_ms"])))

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
Style: Hook,{sub_cfg["font_family"]},{hook_font_size:g},&H00FFFFFF,&H00000000,{sub_outline_color},{sub_back_color},-1,0,0,0,100,100,0,0,1,{hook_outline_width:g},{sub_shadow_dist:g},5,{sub_margin_x},{sub_margin_x},0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    # duration_sec is the main clip duration. A hook is a prepended segment
    # before the clip (held frame, no dialogue), so the rendered timeline is
    # hook + clip and every clip-relative subtitle event shifts by the hook
    # duration. No caption suppression window exists anymore.
    clean_hook = hook_text.strip().upper() if isinstance(hook_text, str) and hook_text.strip() else ""
    hook_offset_sec = (
        float(hook_duration_sec) if clean_hook and hook_duration_sec > 0 and duration_sec > 0 else 0.0
    )
    total_duration_sec = duration_sec + hook_offset_sec
    # Watermark persistent across the whole rendered timeline, hook included.
    lines = [
        header,
        f"Dialogue: 0,0:00:00.00,{_ass_time(total_duration_sec)},Watermark,,0,0,0,,{{\\pos({center_x},{wm_center_y})}}{_escape_ass_text(resolved_wm_text)}\n",
    ]

    if hook_offset_sec > 0:
        active_hook_window = hook_offset_sec
        hk_end_str = _ass_time(active_hook_window)
        hook_lines = wrap_lines(
            clean_hook, hook_measure_width, sub_effective_max_width
        )[:TECH_01_HOOK_MAX_LINES]
        hook_line_count = len(hook_lines)
        hook_fad = (
            f"\\fad({int(round(float(bumbu['hook_fade_in_ms'])))},"
            f"{int(round(float(bumbu['hook_fade_out_ms'])))})"
        )
        for line_idx, line_text in enumerate(hook_lines):
            if not line_text:
                continue
            line_y = round(
                center_y + (line_idx - (hook_line_count - 1) / 2.0) * hook_line_pitch_px, 1
            )
            lines.append(
                f"Dialogue: 2,0:00:00.00,{hk_end_str},Hook,,0,0,0,,"
                f"{{\\pos({center_x},{line_y:g}){sub_blur_tag}{hook_fad}}}"
                f"{_escape_ass_text(line_text)}\n"
            )

    plan = bumbu_plan
    if plan is None:
        plan = plan_mode1_bumbu(
            subtitles,
            max_emphasis_words=int(bumbu["max_emphasis_words_per_clip"]),
        )
    emphasis_set: set[tuple[int, int]] = plan.get("emphasis", set())
    per_card_tokens: list[list[dict[str, Any]]] = plan.get("per_card_tokens", [])

    for card_idx, card in enumerate(subtitles):
        s_sec = card["startFrame"] / 60.0
        e_sec = card["endFrame"] / 60.0

        tokens = (
            per_card_tokens[card_idx]
            if card_idx < len(per_card_tokens)
            else card_word_tokens(card)
        )
        # Paragraph ids so explicit line breaks in edited text survive wrapping.
        paragraph_ids: list[int] = []
        for para_idx, para in enumerate(str(card["text"]).split("\n")):
            paragraph_ids.extend([para_idx] * len(para.split()))
        if len(paragraph_ids) != len(tokens):
            paragraph_ids = [0] * len(tokens)

        # Reserve horizontal room for the scaled emphasis word so the line
        # stays inside the safe margins while it is enlarged.
        reserve = 0.0
        for word_idx, tok in enumerate(tokens):
            # Reserve for the static emphasis scale so enlarged words stay
            # inside the safe margins. The active karaoke word is color
            # only: scale transforms resample glyphs and read as blur
            # during animation (2026-12-11 export evidence).
            if (card_idx, word_idx) in emphasis_set:
                reserve = max(
                    reserve,
                    sub_measure_width(tok["word"])
                    * (emphasis_scale / 100.0 - 1.0),
                )
        token_lines = (
            _wrap_token_lines(
                tokens,
                paragraph_ids,
                sub_measure_width,
                max(1.0, sub_effective_max_width - reserve),
            )
            if card_has_karaoke_source(card)
            else None
        )

        if token_lines is None or not tokens:
            # Over-wide single token: plain wrapped card, no karaoke split.
            wrapped_lines = wrap_lines(card["text"], sub_measure_width, sub_effective_max_width)
            line_count = len(wrapped_lines)
            for line_idx, line_text in enumerate(wrapped_lines):
                if not line_text:
                    continue
                line_y = round(
                    sub_center_y + (line_idx - (line_count - 1) / 2.0) * sub_line_pitch_px, 1
                )
                lines.append(
                    f"Dialogue: 1,{_ass_time(s_sec + hook_offset_sec)},{_ass_time(e_sec + hook_offset_sec)},Subtitle,,0,0,0,,"
                    f"{{\\pos({center_x},{line_y:g}){sub_blur_tag}}}{_escape_ass_text(line_text)}\n"
                )
            continue

        # Karaoke sub-events: a new event at each word start; the active word
        # holds its color through inter-word gaps until the next word starts.
        boundaries = sorted(
            {s_sec, e_sec}
            | {
                min(e_sec, max(s_sec, tok["start_sec"]))
                for tok in tokens
                if s_sec < tok["start_sec"] < e_sec
            }
        )
        sub_events: list[tuple[float, float, int]] = []
        for b_idx in range(len(boundaries) - 1):
            ev_start, ev_end = boundaries[b_idx], boundaries[b_idx + 1]
            if ev_end - ev_start < 0.01:
                continue
            active_idx = -1
            for word_idx, tok in enumerate(tokens):
                if tok["start_sec"] <= ev_start + 0.001:
                    active_idx = word_idx
            if sub_events and sub_events[-1][2] == active_idx:
                sub_events[-1] = (sub_events[-1][0], ev_end, active_idx)
            else:
                sub_events.append((ev_start, ev_end, active_idx))

        line_count = len(token_lines)
        for ev_start, ev_end, active_idx in sub_events:
            for line_idx, token_idxs in enumerate(token_lines):
                line_y = round(
                    sub_center_y + (line_idx - (line_count - 1) / 2.0) * sub_line_pitch_px, 1
                )
                parts: list[str] = []
                for word_idx in token_idxs:
                    word_text = _escape_ass_text(tokens[word_idx]["word"])
                    is_emphasis = (card_idx, word_idx) in emphasis_set
                    if is_emphasis and word_idx == active_idx:
                        parts.append(
                            f"{{{active_color_tag}"
                            f"\\fscx{emphasis_scale:g}\\fscy{emphasis_scale:g}}}"
                            f"{word_text}{{\\r}}"
                        )
                    elif is_emphasis:
                        parts.append(
                            f"{{\\fscx{emphasis_scale:g}\\fscy{emphasis_scale:g}}}"
                            f"{word_text}{{\\r}}"
                        )
                    elif word_idx == active_idx:
                        # Active karaoke word: amber color only. A scale
                        # pop resamples the glyphs every frame and reads
                        # as blur while it runs.
                        parts.append(
                            f"{{{active_color_tag}}}"
                            f"{word_text}{{\\r}}"
                        )
                    elif word_idx > active_idx and unspoken_alpha_tag:
                        parts.append(
                            f"{{{unspoken_alpha_tag}}}"
                            f"{word_text}{{\\r}}"
                        )
                    else:
                        parts.append(word_text)
                lines.append(
                    f"Dialogue: 1,{_ass_time(ev_start + hook_offset_sec)},{_ass_time(ev_end + hook_offset_sec)},Subtitle,,0,0,0,,"
                    f"{{\\pos({center_x},{line_y:g}){sub_blur_tag}}}{' '.join(parts)}\n"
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
    bumbu_plan: dict[str, Any] | None = None,
) -> None:
    """
    Generates an Advanced SubStation Alpha (.ass) subtitle file derived directly
    from config/layout.json, config/typography.json, and binary TTF ascent/descent metrics.
    ``duration_sec`` and card timings are clip-relative; with hook_text the
    hook occupies [0, hook_duration_sec) as a prepended segment and subtitle
    events shift by that amount, so the ASS timeline ends at
    duration_sec + hook_duration_sec.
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
        bumbu_plan=bumbu_plan,
        font_resolver=resolve_font_file_path,
        scale_reader=read_ttf_libass_scale_factor,
        color_converter=css_color_to_ass,
        width_measurer_factory=build_ttf_text_width_measurer,
        line_wrapper=wrap_subtitle_lines,
    )
