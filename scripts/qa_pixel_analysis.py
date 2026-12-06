"""Frame decoding, subtitle timestamp sampling, and pixel-level QA compliance checks."""

import concurrent.futures
import importlib
import json
import os
import struct
import subprocess
import sys
import zlib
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
_qa_media_probe: Any = importlib.import_module("scripts.qa_media_probe")
_runtime_safety: Any = importlib.import_module("scripts.runtime_safety")

logger = _runtime_safety.configure_logging("side.qa_pixel_analysis")

STATUS_PASS = _qa_media_probe.STATUS_PASS
STATUS_FAIL = _qa_media_probe.STATUS_FAIL
STATUS_ERROR = _qa_media_probe.STATUS_ERROR
STATUS_INDETERMINATE = _qa_media_probe.STATUS_INDETERMINATE
MAX_QA_WORKER_THREADS = 4


def _load_json(rel_path: str, base_dir: Path | None = None) -> dict[str, Any]:
    root = BASE_DIR if base_dir is None else Path(base_dir)
    return _config_loader.load_json(rel_path, base_dir=root)


def load_layout_config(base_dir: Path | None = None) -> dict[str, Any]:
    """Load config/layout.json relative to BASE_DIR or explicit base_dir."""
    return _load_json("config/layout.json", base_dir=base_dir)


def load_typography_config(base_dir: Path | None = None) -> dict[str, Any]:
    """Load config/typography.json relative to BASE_DIR or explicit base_dir."""
    return _load_json("config/typography.json", base_dir=base_dir)


def parse_png(path: str) -> tuple[int, int, list[bytes]]:
    """
    Decodes an 8-bit non-interlaced RGB or RGBA PNG into (width, height, rgb_rows).
    Raises ValueError on malformed or unsupported PNG structures.
    """
    with open(path, "rb") as f:
        sig = f.read(8)
        if sig != b"\x89PNG\r\n\x1a\n":
            raise ValueError(f"{path} is not a PNG file")
        idat: list[bytes] = []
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
                width, height, bit_depth, color_type, _comp, _filt, interlace = struct.unpack(
                    ">IIBBBBB", d[:13]
                )
            elif t == b"IDAT":
                idat.append(d)
            elif t == b"IEND":
                seen_iend = True
                break

    if not seen_iend or width is None or height is None or width <= 0 or height <= 0:
        raise ValueError(f"{path} is incomplete or missing PNG headers")
    if bit_depth != 8 or interlace != 0 or color_type not in (2, 6):
        raise ValueError(
            f"{path} uses unsupported PNG format "
            f"(bit_depth={bit_depth}, color_type={color_type}, interlace={interlace})"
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
        r = bytearray(raw[off : off + stride])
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
                rgb[x * 3 : x * 3 + 3] = recon[x * 4 : x * 4 + 3]
            rows.append(bytes(rgb))
    return width, height, rows


def _normalize_card(
    raw_card: Any,
    fps: float,
    video_duration_sec: float | None,
    trim_start_sec: float | None = None,
    trim_end_sec: float | None = None,
) -> tuple[dict[str, Any] | None, str | None, bool]:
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
        sf = _qa_media_probe._to_finite_float(raw_card.get("startFrame"))
        ef = _qa_media_probe._to_finite_float(raw_card.get("endFrame"))
        if sf is None or ef is None:
            return None, f"Subtitle card has invalid startFrame/endFrame: {raw_card!r}", False
        if sf < 0 or ef <= sf:
            return (
                None,
                f"Subtitle card frame bounds must satisfy 0 <= startFrame < endFrame, got {sf}..{ef}",
                False,
            )
        start_sec = sf / fps
        end_sec = ef / fps
    elif has_secs:
        s_val = _qa_media_probe._to_finite_float(raw_card.get("start_sec"))
        e_val = _qa_media_probe._to_finite_float(raw_card.get("end_sec"))
        if s_val is None or e_val is None:
            return None, f"Subtitle card has invalid start_sec/end_sec: {raw_card!r}", False
        if e_val <= s_val:
            return (
                None,
                f"Subtitle card bounds must satisfy start_sec < end_sec, got {s_val}..{e_val}",
                False,
            )
        if trim_start_sec is not None and trim_end_sec is not None:
            inter_s = max(s_val, trim_start_sec)
            inter_e = min(e_val, trim_end_sec)
            if inter_e <= inter_s:
                return None, None, True
            start_sec = inter_s - trim_start_sec
            end_sec = inter_e - trim_start_sec
        else:
            if s_val < 0:
                return (
                    None,
                    f"Subtitle card start_sec cannot be negative without trim window: {s_val}",
                    False,
                )
            start_sec = s_val
            end_sec = e_val
    else:
        return (
            None,
            "Subtitle card missing timing fields (startFrame/endFrame or start_sec/end_sec)",
            False,
        )

    if video_duration_sec is not None and video_duration_sec > 0:
        if start_sec >= video_duration_sec:
            return (
                None,
                (
                    f"Subtitle card starts at {start_sec:.3f}s beyond clip duration "
                    f"{video_duration_sec:.3f}s"
                ),
                False,
            )
        end_sec = min(end_sec, video_duration_sec)
        if end_sec <= start_sec:
            return None, f"Subtitle card has zero clip intersection at {start_sec:.3f}s", False

    return (
        {
            "text": text.strip(),
            "start_sec": round(start_sec, 6),
            "end_sec": round(end_sec, 6),
        },
        None,
        False,
    )


def resolve_subtitle_metadata(
    subtitle_cards: Any = None,
    metadata_path: str | None = None,
    handoff_path: str | None = None,
    candidate_id: str | None = None,
    fps: float = 60.0,
    video_duration_sec: float | None = None,
) -> dict[str, Any]:
    """
    Resolves subtitle presence metadata explicitly from cards, a metadata JSON file,
    or a render handoff candidate. Never infers empty subtitles from missing metadata.
    """
    raw_cards: Any = None
    source_desc: str | None = None
    trim_start: float | None = None
    trim_end: float | None = None

    if subtitle_cards is not None:
        raw_cards = subtitle_cards
        source_desc = "direct_subtitle_cards"
    elif metadata_path is not None:
        source_desc = f"metadata_file:{metadata_path}"
        try:
            payload = json.loads(Path(metadata_path).read_text(encoding="utf-8-sig"))
        except Exception as exc:
            return {
                "state": "INVALID",
                "status": STATUS_ERROR,
                "error": f"Failed reading subtitle metadata {metadata_path}: {exc}",
            }
        if isinstance(payload, list):
            raw_cards = payload
        elif isinstance(payload, dict):
            if "subtitle_cards" not in payload:
                return {
                    "state": "MISSING",
                    "status": STATUS_INDETERMINATE,
                    "error": f"Metadata file {metadata_path} lacks 'subtitle_cards' key",
                }
            raw_cards = payload["subtitle_cards"]
            trim_start = _qa_media_probe._to_finite_float(payload.get("trim_start_sec"))
            trim_end = _qa_media_probe._to_finite_float(payload.get("trim_end_sec"))
        else:
            return {
                "state": "INVALID",
                "status": STATUS_FAIL,
                "error": f"Malformed subtitle metadata type in {metadata_path}",
            }
    elif handoff_path is not None:
        source_desc = f"handoff:{handoff_path}"
        try:
            handoff = json.loads(Path(handoff_path).read_text(encoding="utf-8-sig"))
        except Exception as exc:
            return {
                "state": "INVALID",
                "status": STATUS_ERROR,
                "error": f"Failed reading handoff {handoff_path}: {exc}",
            }
        candidates = handoff.get("approved_candidates") if isinstance(handoff, dict) else None
        if not isinstance(candidates, list) or not candidates:
            return {
                "state": "INVALID",
                "status": STATUS_FAIL,
                "error": "Handoff contains no approved_candidates list",
            }
        if candidate_id is not None:
            cand = next(
                (
                    c
                    for c in candidates
                    if isinstance(c, dict) and c.get("candidate_id") == candidate_id
                ),
                None,
            )
            if cand is None:
                return {
                    "state": "INVALID",
                    "status": STATUS_FAIL,
                    "error": f"Candidate {candidate_id!r} not found in handoff",
                }
        elif len(candidates) == 1:
            cand = candidates[0]
        else:
            return {
                "state": "MISSING",
                "status": STATUS_INDETERMINATE,
                "error": "Handoff has multiple candidates; pass --candidate-id",
            }

        if not isinstance(cand, dict) or "subtitle_cards" not in cand:
            return {
                "state": "MISSING",
                "status": STATUS_INDETERMINATE,
                "error": "Handoff candidate lacks authoritative 'subtitle_cards'",
            }
        raw_cards = cand["subtitle_cards"]
        trim_start = _qa_media_probe._to_finite_float(cand.get("trim_start_sec"))
        trim_end = _qa_media_probe._to_finite_float(cand.get("trim_end_sec"))
    else:
        return {
            "state": "MISSING",
            "status": STATUS_INDETERMINATE,
            "error": (
                "No subtitle metadata supplied; "
                "missing evidence cannot pass or be treated as empty subtitles"
            ),
        }

    if not isinstance(raw_cards, list):
        return {
            "state": "INVALID",
            "status": STATUS_FAIL,
            "source": source_desc,
            "error": f"subtitle_cards must be a JSON list, got {type(raw_cards).__name__}",
        }

    normalized: list[dict[str, Any]] = []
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
    cards: list[dict[str, Any]],
    duration_sec: float,
    fps: float = 60.0,
) -> list[dict[str, Any]]:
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
            pts = [
                round(max(safe_min, min(safe_max, duration_sec * r)), 3) for r in (0.2, 0.5, 0.8)
            ]
        seen: list[float] = []
        for ts in pts:
            if ts not in seen:
                seen.append(ts)
        return [
            {"timestamp_sec": ts, "expected_present": False, "reason": "explicit_empty"}
            for ts in seen
        ]

    # Pick representative active cards: prioritize up to 5 (including multi-line cards when present)
    n = len(cards)
    if n <= 5:
        chosen_indices = list(range(n))
    else:
        chosen_set = {0, n - 1, n // 4, n // 2, (3 * n) // 4}
        multiline_idxs = [
            i for i, c in enumerate(cards) if "\n" in c["text"] or len(c["text"]) > 22
        ]
        if multiline_idxs:
            chosen_set.add(multiline_idxs[0])
        chosen_indices = sorted(chosen_set)[:6]

    samples: list[dict[str, Any]] = []
    for idx in chosen_indices:
        c = cards[idx]
        mid = (c["start_sec"] + c["end_sec"]) / 2.0
        ts = round(max(frame_dt, min(safe_max, mid)), 3)
        samples.append(
            {
                "timestamp_sec": ts,
                "expected_present": True,
                "card_index": idx,
                "interval": [c["start_sec"], c["end_sec"]],
                "reason": "active_card_midpoint",
            }
        )

    # Also sample at least one uncovered gap away from card edges to verify absence outside intervals
    cursor = 0.0
    gap_candidates: list[tuple[float, float]] = []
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
            if all(abs(ts - float(s["timestamp_sec"])) > 0.05 for s in samples):
                samples.append(
                    {
                        "timestamp_sec": ts,
                        "expected_present": False,
                        "interval": [round(gs, 3), round(ge, 3)],
                        "reason": "off_interval_gap",
                    }
                )
                break

    samples.sort(key=lambda s: float(s["timestamp_sec"]))
    return samples


def _is_valid_subtitle_line_box(lb: dict[str, Any], scale: float) -> bool:
    """Validates core glyph-body height against calibrated Bungee metrics."""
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


def _segment_subtitle_lines(
    row_counts: list[int],
    y_offset: int,
    min_rows: int = 8,
    max_gap: int = 7,
) -> list[tuple[int, int]]:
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


def _analyze_frame_pixels_with(
    rows: list[bytes],
    width: int,
    height: int,
    expected_subtitle_present: bool,
    typo_cfg: dict[str, Any] | None = None,
    layout_cfg: dict[str, Any] | None = None,
    *,
    typo_loader: Callable[[], dict[str, Any]] | None = None,
    layout_loader: Callable[[], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    get_typo = load_typography_config if typo_loader is None else typo_loader
    get_layout = load_layout_config if layout_loader is None else layout_loader
    typo = get_typo() if typo_cfg is None else typo_cfg
    layout = get_layout() if layout_cfg is None else layout_cfg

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

    wm_pixels: dict[tuple[int, int], float] = {}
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
    for x, y in wm_pixels:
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

    # 2. Background Top Blur Metrics derived from config/layout.json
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

    pure_lum_thresh = 12.0 if bg_mean_lum < 35.0 else 22.0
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
                    if lum < pure_lum_thresh:
                        p_mask |= bit
                        pure_stroke_count += 1
        stroke_masks[ry] = s_mask
        pure_masks[ry] = p_mask

    # Horizontal + vertical 11x11 binary dilation over row bitmasks
    dilated_x = [
        (
            m
            | (m << 1)
            | (m << 2)
            | (m << 3)
            | (m << 4)
            | (m << 5)
            | (m >> 1)
            | (m >> 2)
            | (m >> 3)
            | (m >> 4)
            | (m >> 5)
        )
        if m
        else 0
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

    # Segment outlined fill when present; fall back to raw fill if expected & unstroked
    if outlined_fill_count >= 80:
        active_rows = outlined_rows
    elif expected_subtitle_present and raw_fill_count >= 120:
        active_rows = fill_rows
    else:
        active_rows = [[] for _ in range(sub_num_rows)]

    row_counts = [len(r) for r in active_rows]
    line_y_spans = _segment_subtitle_lines(row_counts, sub_scan_y0)
    line_boxes: list[dict[str, Any]] = []
    for ly0, ly1 in line_y_spans:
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
        line_boxes.append(
            {
                "x": [lx0, lx1],
                "width_px": lx1 - lx0 + 1,
                "y": [ly0, ly1],
                "height_px": ly1 - ly0 + 1,
                "core_height_px": core_height_px,
                "peak_fill_px": peak_fill_px,
                "center_x": round((lx0 + lx1) / 2.0, 1),
                "center_y": round((ly0 + ly1) / 2.0, 1),
            }
        )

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

    # Measure pure black (#000000) exterior outline around fill boundary
    stroke_runs_rows = pure_masks if pure_stroke_count > 0 else stroke_masks
    stroke_thicknesses: list[int] = []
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
    sub_stroke_mode = (
        max(set(stroke_thicknesses), key=stroke_thicknesses.count) if stroke_thicknesses else 0
    )
    sub_stroke_p25 = stroke_thicknesses[len(stroke_thicknesses) // 4] if stroke_thicknesses else 0

    # On dark backgrounds (bg_mean_lum < 35), directional shadow (+3,+3) merges with #000000
    # on right/interior edges; measure unshadowed outermost-left runs as an auxiliary check.
    outer_left_mode = 0
    if bg_mean_lum < 35.0 and pure_stroke_count > 0:
        outer_left_runs: list[int] = []
        for ry, r_pts in enumerate(active_rows):
            if not r_pts:
                continue
            s_mask = stroke_runs_rows[ry]
            if not s_mask:
                continue
            fx0 = r_pts[0]
            start_k = (
                2
                if (fx0 >= 2 and not ((s_mask >> (fx0 - 1)) & 1) and ((s_mask >> (fx0 - 2)) & 1))
                else 1
            )
            k = start_k
            while k < 25 and (fx0 - k) >= 0 and ((s_mask >> (fx0 - k)) & 1):
                k += 1
            if k > start_k:
                outer_left_runs.append(k - start_k)
        if outer_left_runs:
            outer_left_mode = max(set(outer_left_runs), key=outer_left_runs.count)

    wm_target = wm_cfg.get("target_visual_center", {"x": width / 2.0, "y": wm_anchor_y + 2.5})
    checks: dict[str, bool] = {
        "watermark_width_valid": 245 <= wm_w <= 270,
        "watermark_height_valid": 30 <= wm_h <= 42,
        "watermark_center_x_valid": abs(wm_cx - float(wm_target["x"])) <= 6.0,
        "watermark_center_y_valid": abs(wm_cy - float(wm_target["y"])) <= 6.0,
        "watermark_no_shadow": (
            (shadow_samples <= max(30, int(len(wm_pixels) * 0.05)))
            if not wm_cfg.get("shadow", {}).get("enabled", False)
            else True
        ),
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
        pitch_ok = (
            True if len(line_boxes) <= 1 else all(abs(p - expected_pitch) <= 6.0 for p in pitches)
        )
        checks.update(
            {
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
                "subtitle_vertical_safe_zone": (
                    bool(line_boxes) and (1400 <= by0) and (by1 <= 1680)
                ),
                "subtitle_exterior_stroke_valid": (
                    (expected_ext_stroke - 1.0) <= sub_stroke_mode <= (expected_ext_stroke + 1.0)
                    or (
                        (expected_ext_stroke - 1.0) <= sub_stroke_p25 <= (expected_ext_stroke + 1.0)
                        and sub_stroke_mode >= 2
                    )
                    or (
                        bg_mean_lum < 35.0
                        and (expected_ext_stroke - 1.0)
                        <= outer_left_mode
                        <= (expected_ext_stroke + 1.0)
                    )
                ),
            }
        )
    else:
        checks.update(
            {
                "subtitle_absent_as_expected": not sub_detected_outlined,
            }
        )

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
                    "(~3px exterior border for 6px CSS stroke); pixels prove exterior stroke "
                    "presence while full CSS 6px width is verified via config/typography.json."
                ),
            },
            "background": {
                "mean_lum": round(bg_mean_lum, 2),
                "edge_energy": round(bg_edge_energy, 4),
            },
        },
    }


def analyze_frame_pixels(
    rows: list[bytes],
    width: int,
    height: int,
    expected_subtitle_present: bool,
    typo_cfg: dict[str, Any] | None = None,
    layout_cfg: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Measures watermark, background blur, and subtitle geometry/stroke from a decoded RGB frame.
    Supports both single-line and multiline subtitle blocks against config SSOTs.
    """
    return _analyze_frame_pixels_with(
        rows,
        width,
        height,
        expected_subtitle_present,
        typo_cfg=typo_cfg,
        layout_cfg=layout_cfg,
    )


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
    rows = [data[i + y * stride : i + (y + 1) * stride] for y in range(height)]
    return width, height, rows


def _extract_frame_ppm_with(
    video_path: str,
    timestamp_sec: float,
    *,
    runner: Callable[..., Any] | None = None,
    ppm_parser: Callable[[bytes], tuple[int, int, list[bytes]]] | None = None,
) -> tuple[bool, int, int, list[bytes], str | None]:
    run_fn = subprocess.run if runner is None else runner
    parse_ppm = parse_ppm_bytes if ppm_parser is None else ppm_parser
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-ss",
        f"{timestamp_sec:.3f}",
        "-i",
        str(video_path),
        "-vframes",
        "1",
        "-f",
        "image2pipe",
        "-vcodec",
        "ppm",
        "pipe:1",
    ]
    try:
        res = _runtime_safety.run_subprocess(
            cmd,
            timeout_sec=_runtime_safety.FFMPEG_FRAME_EXTRACT_TIMEOUT_SEC,
            text=False,
            runner=run_fn,
            logger=logger,
            context="qa_extract_ppm",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        msg = f"FFmpeg PPM extraction failed at t={timestamp_sec:.3f}s: {exc}"
        logger.error(msg)
        return False, 0, 0, [], msg
    if res.returncode != 0:
        msg = (
            _runtime_safety.decode_stderr_excerpt(res.stderr, 400)
            or f"Failed to extract frame at t={timestamp_sec:.3f}s (rc={res.returncode})"
        )
        return False, 0, 0, [], msg
    try:
        w, h, rows = parse_ppm(res.stdout)
        return True, w, h, rows, None
    except Exception as exc:
        logger.error("Unreadable PPM at t=%.3fs: %s", timestamp_sec, exc)
        return False, 0, 0, [], f"Unreadable PPM at t={timestamp_sec:.3f}s: {exc}"


def extract_frame_ppm(
    video_path: str, timestamp_sec: float
) -> tuple[bool, int, int, list[bytes], str | None]:
    """
    Extracts a single frame directly as uncompressed PPM RGB24 over pipe without
    disk PNG serialization or pure-Python zlib/filter decoding.
    """
    return _extract_frame_ppm_with(video_path, timestamp_sec)


def _extract_frame_png_with(
    video_path: str,
    timestamp_sec: float,
    out_png_path: Path,
    *,
    runner: Callable[..., Any] | None = None,
) -> tuple[bool, str | None]:
    run_fn = subprocess.run if runner is None else runner
    if out_png_path.exists():
        out_png_path.unlink()
    cmd = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-ss",
        f"{timestamp_sec:.3f}",
        "-i",
        str(video_path),
        "-vframes",
        "1",
        str(out_png_path),
    ]
    try:
        res = _runtime_safety.run_subprocess(
            cmd,
            timeout_sec=_runtime_safety.FFMPEG_FRAME_EXTRACT_TIMEOUT_SEC,
            text=True,
            runner=run_fn,
            logger=logger,
            context="qa_extract_png",
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        msg = f"FFmpeg PNG extraction failed at t={timestamp_sec:.3f}s: {exc}"
        logger.error(msg)
        return False, msg
    if res.returncode != 0 or not out_png_path.exists():
        msg = (
            _runtime_safety.decode_stderr_excerpt(res.stderr, 400)
            or f"Failed to extract PNG at t={timestamp_sec:.3f}s (rc={res.returncode})"
        )
        return False, msg
    return True, None


def extract_frame_png(
    video_path: str, timestamp_sec: float, out_png_path: Path
) -> tuple[bool, str | None]:
    """Extract a single frame at timestamp_sec as PNG on disk."""
    return _extract_frame_png_with(video_path, timestamp_sec, out_png_path)


_DEFAULT_EXTRACT_FRAME_PNG = extract_frame_png


def _load_and_analyze_sample_frame(
    video_path: str,
    timestamp_sec: float,
    expected_subtitle_present: bool,
    typo_cfg: dict[str, Any],
    layout_cfg: dict[str, Any],
    use_raw_ppm: bool,
    png_path: Path | None = None,
    *,
    ppm_extractor: Callable[..., tuple[bool, int, int, list[bytes], str | None]] | None = None,
    png_extractor: Callable[..., tuple[bool, str | None]] | None = None,
    png_parser: Callable[[str], tuple[int, int, list[bytes]]] | None = None,
    pixel_analyzer: Callable[..., dict[str, Any]] | None = None,
) -> tuple[bool, dict[str, Any] | None, str | None]:
    """Loads one frame via PPM pipe (fast path) or PNG extraction and runs pixel analysis."""
    ext_ppm = extract_frame_ppm if ppm_extractor is None else ppm_extractor
    ext_png = extract_frame_png if png_extractor is None else png_extractor
    parse_png_fn = parse_png if png_parser is None else png_parser
    analyze_fn = analyze_frame_pixels if pixel_analyzer is None else pixel_analyzer

    if use_raw_ppm:
        ok_ext, w, h, rows, err_ext = ext_ppm(video_path, timestamp_sec)
        if not ok_ext:
            return False, None, err_ext
    else:
        assert png_path is not None
        ok_ext, err_ext = ext_png(video_path, timestamp_sec, png_path)
        if not ok_ext:
            return False, None, err_ext
        try:
            w, h, rows = parse_png_fn(str(png_path))
        except Exception as exc:
            return False, None, f"Failed decoding PNG at t={timestamp_sec:.3f}s: {exc}"

    fr = analyze_fn(
        rows,
        w,
        h,
        expected_subtitle_present=expected_subtitle_present,
        typo_cfg=typo_cfg,
        layout_cfg=layout_cfg,
    )
    return True, fr, None


def _verify_rendered_pixel_compliance_with(
    video_path: str,
    subtitle_meta: dict[str, Any] | None = None,
    duration_sec: float | None = None,
    fps: float = 60.0,
    subtitle_cards: Any = None,
    metadata_path: str | None = None,
    handoff_path: str | None = None,
    candidate_id: str | None = None,
    temp_dir: Path | None = None,
    max_workers: int = 3,
    expected_sha256: str | None = None,
    *,
    sha256_fn: Callable[[str], str] | None = None,
    typo_loader: Callable[[], dict[str, Any]] | None = None,
    layout_loader: Callable[[], dict[str, Any]] | None = None,
    metadata_resolver: Callable[..., dict[str, Any]] | None = None,
    timestamp_selector: Callable[..., list[dict[str, Any]]] | None = None,
    ppm_extractor: Callable[..., tuple[bool, int, int, list[bytes], str | None]] | None = None,
    png_extractor: Callable[..., tuple[bool, str | None]] | None = None,
    default_png_extractor: Any = None,
    png_parser: Callable[[str], tuple[int, int, list[bytes]]] | None = None,
    pixel_analyzer: Callable[..., dict[str, Any]] | None = None,
    default_base_dir: Path | None = None,
) -> dict[str, Any]:
    sha_fn = _qa_media_probe.compute_file_sha256 if sha256_fn is None else sha256_fn
    get_typo = load_typography_config if typo_loader is None else typo_loader
    get_layout = load_layout_config if layout_loader is None else layout_loader
    resolve_meta = resolve_subtitle_metadata if metadata_resolver is None else metadata_resolver
    select_ts = (
        select_subtitle_sample_timestamps if timestamp_selector is None else timestamp_selector
    )
    ext_png = extract_frame_png if png_extractor is None else png_extractor
    default_png = (
        _DEFAULT_EXTRACT_FRAME_PNG if default_png_extractor is None else default_png_extractor
    )
    base_root = BASE_DIR if default_base_dir is None else default_base_dir

    if expected_sha256 is not None:
        try:
            actual_sha = sha_fn(video_path)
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
                "error": (
                    f"Output file SHA-256 changed during validation "
                    f"({actual_sha} != {expected_sha256})"
                ),
                "checks": {"frame_readable": False},
                "measurements": {},
                "sampled_frames": [],
            }

    typo = get_typo()
    layout = get_layout()

    meta = subtitle_meta
    if meta is None:
        meta = resolve_meta(
            subtitle_cards=subtitle_cards,
            metadata_path=metadata_path,
            handoff_path=handoff_path,
            candidate_id=candidate_id,
            fps=fps,
            video_duration_sec=duration_sec,
        )

    use_raw_ppm = ext_png is default_png
    work_dir = (base_root / "out/qa_temp") if temp_dir is None else Path(temp_dir)
    if not use_raw_ppm:
        work_dir.mkdir(parents=True, exist_ok=True)

    meta_state = meta.get("state")
    if meta_state in ("MISSING", "INVALID"):
        sample_ts = round(
            max(0.05, (duration_sec * 0.5) if (duration_sec and duration_sec > 0.1) else 0.5),
            3,
        )
        png_path = None if use_raw_ppm else (work_dir / f"qa_frame_{sample_ts:.3f}.png")
        ok_ext, fr, err_ext = _load_and_analyze_sample_frame(
            video_path,
            sample_ts,
            expected_subtitle_present=False,
            typo_cfg=typo,
            layout_cfg=layout,
            use_raw_ppm=use_raw_ppm,
            png_path=png_path,
            ppm_extractor=ppm_extractor,
            png_extractor=ext_png,
            png_parser=png_parser,
            pixel_analyzer=pixel_analyzer,
        )
        wm_bg_checks: dict[str, bool] = {}
        wm_bg_meas: dict[str, Any] = {}
        if ok_ext and fr is not None:
            wm_bg_checks = {
                k: v
                for k, v in fr["checks"].items()
                if k.startswith("watermark_") or k.startswith("background_")
            }
            wm_bg_meas = {
                "watermark": fr["measurements"]["watermark"],
                "background": fr["measurements"]["background"],
            }

        sub_status = meta.get(
            "status", STATUS_INDETERMINATE if meta_state == "MISSING" else STATUS_FAIL
        )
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
    eff_dur = (
        duration_sec
        if (duration_sec is not None and duration_sec > 0)
        else max((c["end_sec"] for c in cards), default=1.0)
    )
    sample_plan = select_ts(cards, eff_dur, fps=fps)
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

    def _run_sample(idx_sample: tuple[int, dict[str, Any]]) -> tuple[bool, dict[str, Any]]:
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
            ppm_extractor=ppm_extractor,
            png_extractor=ext_png,
            png_parser=png_parser,
            pixel_analyzer=pixel_analyzer,
        )
        if not ok_ext or fr is None:
            return (
                False,
                {
                    "timestamp_sec": ts,
                    "expected_present": sample["expected_present"],
                    "reason": sample["reason"],
                    "passed": False,
                    "error": err_ext,
                },
            )
        return (
            True,
            {
                "timestamp_sec": ts,
                "expected_present": sample["expected_present"],
                "reason": sample["reason"],
                "card_index": sample.get("card_index"),
                "interval": sample.get("interval"),
                "passed": fr["passed"],
                "checks": fr["checks"],
                "measurements": fr["measurements"],
            },
        )

    if use_raw_ppm and bounded_workers > 1:
        with concurrent.futures.ThreadPoolExecutor(max_workers=bounded_workers) as pool:
            sample_outcomes = list(pool.map(_run_sample, enumerate(sample_plan)))
    else:
        sample_outcomes = [_run_sample(item) for item in enumerate(sample_plan)]

    frame_reports: list[dict[str, Any]] = []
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

    primary = next(
        (f for f in frame_reports if f.get("expected_present") and "measurements" in f),
        next((f for f in frame_reports if "measurements" in f), None),
    )
    measurements = primary["measurements"] if primary else {}

    out: dict[str, Any] = {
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


def verify_rendered_pixel_compliance(
    video_path: str,
    subtitle_meta: dict[str, Any] | None = None,
    duration_sec: float | None = None,
    fps: float = 60.0,
    subtitle_cards: Any = None,
    metadata_path: str | None = None,
    handoff_path: str | None = None,
    candidate_id: str | None = None,
    temp_dir: Path | None = None,
    max_workers: int = 3,
    expected_sha256: str | None = None,
) -> dict[str, Any]:
    """
    Metadata-aware frame extraction and visual validation for watermark, background blur,
    and single-line/multiline or explicit-empty subtitles.
    Shares the single extracted frame set across Gate 5 (watermark + blur) and Gate 6 (subtitles).
    """
    return _verify_rendered_pixel_compliance_with(
        video_path,
        subtitle_meta=subtitle_meta,
        duration_sec=duration_sec,
        fps=fps,
        subtitle_cards=subtitle_cards,
        metadata_path=metadata_path,
        handoff_path=handoff_path,
        candidate_id=candidate_id,
        temp_dir=temp_dir,
        max_workers=max_workers,
        expected_sha256=expected_sha256,
    )
