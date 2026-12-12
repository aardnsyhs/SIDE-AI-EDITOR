"""
Automated tests for Stage 3 reconciled 7-gate QA validator (scripts/qa_validate.py).

Covers:
- Metadata-aware subtitle validation (populated before/after t=2s, explicit empty, missing, invalid, off-interval)
- Typography alignment (single-line & multiline blocks, line pitch, no-outline soft-shadow subtitles, bright-background contrast detection, directional watermark shadow check)
- Audio stream metadata & decoded EBU R128 loudness / True Peak (48 kHz stereo AAC 182.4..201.6 kbps, [-17, -15] LUFS, <= -2.5 dBTP)
- Gate 7 production duration bounds (15.0..90.0s) and explicit-only test short-fixture override
- Honest gate integrity (PASS / FAIL / ERROR / INDETERMINATE)
"""

import inspect
import json
import subprocess
import sys
import zlib
import struct
from pathlib import Path
from unittest.mock import patch

import pytest

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from scripts import qa_validate as qa
from scripts import render_orchestrator as ro


def _make_probe(
    duration: float = 20.0,
    width: int = 1080,
    height: int = 1920,
    fps: str = "60/1",
    vcodec: str = "h264",
    format_name: str = "mov,mp4,m4a,3gp,3g2,mj2",
    format_bit_rate: str = "8000000",
    has_audio: bool = True,
    acodec: str = "aac",
    sample_rate: str = "48000",
    channels: int = 2,
    audio_bit_rate: str | None = "192000",
) -> dict:
    fps_parts = fps.split("/")
    fps_value = float(fps_parts[0]) / float(fps_parts[1]) if len(fps_parts) == 2 else float(fps)
    video_packets = [
        {"pts_time": f"{frame_index / fps_value:.9f}"}
        for frame_index in range(round(duration * fps_value))
    ] if duration is not None and fps_value > 0 else []
    streams = [
        {
            "codec_type": "video",
            "codec_name": vcodec,
            "width": width,
            "height": height,
            "avg_frame_rate": fps,
            "r_frame_rate": fps,
        }
    ]
    if has_audio:
        astream = {
            "codec_type": "audio",
            "codec_name": acodec,
            "sample_rate": sample_rate,
            "channels": channels,
        }
        if audio_bit_rate is not None:
            astream["bit_rate"] = audio_bit_rate
        streams.append(astream)
    return {
        "streams": streams,
        "video_packets": video_packets,
        "format": {
            "format_name": format_name,
            "duration": str(duration) if duration is not None else None,
            "bit_rate": format_bit_rate,
        },
    }


def test_gate3_requires_cfr_packet_timestamps_and_expected_frame_count():
    packets = [{"pts_time": f"{index / 60.0:.9f}"} for index in range(120)]
    valid = qa.evaluate_frame_timing(packets, duration_sec=2.0, fps=60.0)
    assert valid["status"] == qa.STATUS_PASS
    assert valid["checks"]["video_packet_count_valid"] is True
    assert valid["checks"]["packet_cadence_valid"] is True

    dropped = packets[:60] + packets[61:]
    missing_frame = qa.evaluate_frame_timing(dropped, duration_sec=2.0, fps=60.0)
    assert missing_frame["status"] == qa.STATUS_FAIL
    assert missing_frame["checks"]["packet_cadence_valid"] is False

    missing_last_frame = qa.evaluate_frame_timing(packets[:-3], duration_sec=2.0, fps=60.0)
    assert missing_last_frame["status"] == qa.STATUS_FAIL
    assert missing_last_frame["checks"]["video_packet_count_valid"] is False

    # Boundary: 1800 packets vs expected 1802 (~30.033s @ 60fps) passes within max(2, round(0.001*1802)) = 2
    packets_1800 = [{"pts_time": f"{index / 60.0:.9f}"} for index in range(1800)]
    within_tol = qa.evaluate_frame_timing(packets_1800, duration_sec=30.033333, fps=60.0)
    assert within_tol["status"] == qa.STATUS_PASS
    assert within_tol["checks"]["video_packet_count_valid"] is True
    assert within_tol["measurements"]["packet_count"] == 1800
    assert within_tol["measurements"]["expected_packet_count"] == 1802

    # Boundary: 1799 vs expected 1802 (delta=3 > 2) fails
    outside_tol = qa.evaluate_frame_timing(packets_1800[:-1], duration_sec=30.033333, fps=60.0)
    assert outside_tol["status"] == qa.STATUS_FAIL
    assert outside_tol["checks"]["video_packet_count_valid"] is False

    irregular = list(packets)
    irregular[61] = {"pts_time": "1.050000000"}
    bad_cadence = qa.evaluate_frame_timing(irregular, duration_sec=2.0, fps=60.0)
    assert bad_cadence["status"] == qa.STATUS_FAIL

    unavailable = qa.evaluate_frame_timing([], duration_sec=2.0, fps=60.0)
    assert unavailable["status"] == qa.STATUS_ERROR
    assert unavailable["passed"] is False
    assert qa.evaluate_frame_timing(packets, duration_sec=float("nan"), fps=60.0)["status"] == qa.STATUS_ERROR
    assert qa.evaluate_frame_timing(packets, duration_sec=2.0, fps=float("inf"))["status"] == qa.STATUS_ERROR


def test_gate3_packet_probe_uses_bounded_ffprobe_and_rejects_malformed_output(monkeypatch):
    from types import SimpleNamespace

    calls = []

    def fake_run_subprocess(command, **kwargs):
        calls.append((command, kwargs))
        return SimpleNamespace(returncode=0, stdout='{"packets":[{"pts_time":"0.000"}]}', stderr="")

    monkeypatch.setattr(qa._runtime_safety, "run_subprocess", fake_run_subprocess)
    assert qa.probe_video_packets("clip.mp4") == [{"pts_time": "0.000"}]
    command, options = calls[0]
    assert "-show_packets" in command
    assert "packet=pts_time" in command
    assert options["timeout_sec"] > 0
    assert options["runner"] is subprocess.run

    monkeypatch.setattr(
        qa._runtime_safety,
        "run_subprocess",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="{}", stderr=""),
    )
    with pytest.raises(RuntimeError, match="packets list"):
        qa.probe_video_packets("clip.mp4")


def _make_ebur128_stderr(lufs: str = "-16.0", tp: str = "-3.0", lra: str = "3.2") -> str:
    return (
        "[Parsed_ebur128_0 @ 000001] Summary:\n\n"
        "  Integrated loudness:\n"
        f"    I:         {lufs} LUFS\n"
        "    Threshold: -27.0 LUFS\n\n"
        "  Loudness range:\n"
        f"    LRA:         {lra} LU\n"
        "    Threshold: -37.0 LUFS\n\n"
        "  True peak:\n"
        f"    Peak:       {tp} dBFS\n"
    )


def _write_rgb_png(path: Path, width: int, height: int, rows: list[bytearray]) -> None:
    raw = bytearray()
    for row in rows:
        raw.append(0)
        raw.extend(row)
    comp = zlib.compress(bytes(raw), level=1)

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    png_bytes = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", comp) + chunk(b"IEND", b"")
    path.write_bytes(png_bytes)


def _paint_rect(rows: list[bytearray], x0: int, y0: int, x1: int, y1: int, rgb: tuple[int, int, int]) -> None:
    r, g, b = rgb
    for y in range(y0, y1):
        row = rows[y]
        for x in range(x0, x1):
            idx = x * 3
            row[idx] = r
            row[idx + 1] = g
            row[idx + 2] = b


def _make_synthetic_frame(
    subtitle_lines: list[tuple[int, int, int, int]] | None = None,
    stroke_px: int = 0,
    wm_shadow: bool = False,
) -> tuple[int, int, list[bytearray]]:
    w, h = 1080, 1920
    rows = []
    # Smooth sky-like gradient background (mean lum > 140, low edge energy >= 0.25)
    for y in range(h):
        row = bytearray(w * 3)
        base = 135 + (y % 40)
        for x in range(w):
            v = min(215, base + (x % 3 == 0))
            row[x * 3] = v
            row[x * 3 + 1] = v
            row[x * 3 + 2] = min(225, v + 5)
        rows.append(row)

    # Watermark glyph bars matching calibrated dimensions ~258x34 around
    # target (539.5, 430.5): 9 components like the real ASS render.
    for bx0, bx1 in [(410, 419), (440, 459), (468, 473), (484, 507), (516, 535),
                     (555, 564), (587, 596), (618, 639), (645, 668)]:
        _paint_rect(rows, bx0, 413, bx1, 447, (240, 240, 240))
    if wm_shadow:
        _paint_rect(rows, 412, 447, 670, 452, (10, 10, 10))

    # Paint synthetic subtitle glyph bars (letter-like strokes, not a solid
    # block: real Bungee glyphs are thin strokes with counters/gaps).
    for (x0, y0, x1, y1) in (subtitle_lines or []):
        if stroke_px > 0:
            _paint_rect(rows, x0 - stroke_px, y0 - stroke_px, x1 + stroke_px, y1 + stroke_px, (0, 0, 0))
        bx = x0
        while bx < x1:
            _paint_rect(rows, bx, y0, min(bx + 18, x1), y1, (255, 255, 255))
            bx += 28

    return w, h, rows


# =====================================================================
# 1. SUBTITLE METADATA, DYNAMIC TIMING & MULTILINE TYPOGRAPHY TESTS
# =====================================================================

def test_subtitle_metadata_populated_after_and_before_t2():
    cards_after = [{"start_sec": 3.0, "end_sec": 6.0, "text": "LATE START SUBTITLE"}]
    meta_after = qa.resolve_subtitle_metadata(subtitle_cards=cards_after, video_duration_sec=16.0)
    assert meta_after["state"] == "POPULATED"
    samples_after = qa.select_subtitle_sample_timestamps(meta_after["cards"], 16.0)
    assert any(s["expected_present"] and 3.0 <= s["timestamp_sec"] <= 6.0 for s in samples_after)
    assert any((not s["expected_present"]) and s["reason"] == "off_interval_gap" for s in samples_after)
    assert all(s["timestamp_sec"] != 2.0 for s in samples_after)

    cards_before = [{"startFrame": 12, "endFrame": 90, "text": "EARLY END SUBTITLE"}]
    meta_before = qa.resolve_subtitle_metadata(subtitle_cards=cards_before, fps=60.0, video_duration_sec=16.0)
    assert meta_before["state"] == "POPULATED"
    samples_before = qa.select_subtitle_sample_timestamps(meta_before["cards"], 16.0)
    assert any(s["expected_present"] and 0.2 <= s["timestamp_sec"] <= 1.5 for s in samples_before)


def test_subtitle_boundary_handling_and_explicit_empty():
    short_cards = [{"start_sec": 4.9, "end_sec": 5.1, "text": "SHORT FLASH"}]
    samples = qa.select_subtitle_sample_timestamps(short_cards, 15.0)
    active = [s for s in samples if s["expected_present"]]
    assert len(active) == 1
    assert active[0]["timestamp_sec"] == 5.0  # Clean interior midpoint away from boundary

    meta_empty = qa.resolve_subtitle_metadata(subtitle_cards=[], video_duration_sec=18.0)
    assert meta_empty["state"] == "EXPLICIT_EMPTY"
    assert meta_empty["status"] == qa.STATUS_PASS
    empty_samples = qa.select_subtitle_sample_timestamps([], 18.0)
    assert len(empty_samples) == 3
    assert all(not s["expected_present"] for s in empty_samples)


def test_missing_and_invalid_subtitle_metadata():
    missing = qa.resolve_subtitle_metadata()
    assert missing["state"] == "MISSING"
    assert missing["status"] == qa.STATUS_INDETERMINATE

    for bad_cards in [
        "not-a-list",
        [{"text": "NO TIMING"}],
        [{"text": "", "startFrame": 0, "endFrame": 60}],
        [{"text": "BAD ORDER", "startFrame": 120, "endFrame": 60}],
        [{"text": "NEG START", "start_sec": -1.0, "end_sec": 2.0}],
        [
            {"text": "OVERLAP A", "start_sec": 1.0, "end_sec": 4.0},
            {"text": "OVERLAP B", "start_sec": 3.5, "end_sec": 5.0},
        ],
        [{"text": "BEYOND END", "start_sec": 20.0, "end_sec": 22.0}],
    ]:
        res = qa.resolve_subtitle_metadata(subtitle_cards=bad_cards, video_duration_sec=16.0)
        assert res["state"] == "INVALID"
        assert res["status"] == qa.STATUS_FAIL


def test_pixel_single_line_multiline_and_negative_subtitle_cases():
    # Valid single-line centered at Y=1562, no outline (soft shadow spec)
    w, h, single_rows = _make_synthetic_frame(subtitle_lines=[(245, 1543, 835, 1581)], stroke_px=0)
    res_single = qa.analyze_frame_pixels(single_rows, w, h, expected_subtitle_present=True)
    assert res_single["passed"] is True
    assert res_single["measurements"]["subtitle"]["line_count"] == 1
    assert res_single["measurements"]["subtitle"]["configured_stroke_px"] == 0
    assert res_single["checks"]["subtitle_exterior_stroke_valid"] is True

    # Valid 2-line multiline centered around Y=1562 with 64.8px line pitch (54px font)
    w, h, multi_rows = _make_synthetic_frame(
        subtitle_lines=[(120, 1510, 960, 1548), (420, 1575, 660, 1613)],
        stroke_px=0,
    )
    res_multi = qa.analyze_frame_pixels(multi_rows, w, h, expected_subtitle_present=True)
    assert res_multi["passed"] is True
    assert res_multi["measurements"]["subtitle"]["line_count"] == 2
    assert res_multi["measurements"]["subtitle"]["line_pitches_px"] == [65.0]

    # Negative: expected present, no glyphs drawn -> FAIL
    w, h, empty_rows = _make_synthetic_frame(subtitle_lines=[])
    res_missing_glyphs = qa.analyze_frame_pixels(empty_rows, w, h, expected_subtitle_present=True)
    assert res_missing_glyphs["passed"] is False
    assert res_missing_glyphs["checks"]["subtitle_present_as_expected"] is False

    # Negative: explicit empty frame has subtitle glyphs -> FAIL
    res_unexpected_glyphs = qa.analyze_frame_pixels(single_rows, w, h, expected_subtitle_present=False)
    assert res_unexpected_glyphs["passed"] is False
    assert res_unexpected_glyphs["checks"]["subtitle_absent_as_expected"] is False

    # Negative: thick black outline violates the no-outline spec -> FAIL stroke
    w, h, outlined_rows = _make_synthetic_frame(subtitle_lines=[(245, 1543, 835, 1581)], stroke_px=6)
    res_outlined = qa.analyze_frame_pixels(outlined_rows, w, h, expected_subtitle_present=True)
    assert res_outlined["passed"] is False
    assert res_outlined["checks"]["subtitle_exterior_stroke_valid"] is False

    # Negative: watermark drop shadow -> FAIL
    w, h, shadow_wm_rows = _make_synthetic_frame(subtitle_lines=[], wm_shadow=True)
    res_shadow_wm = qa.analyze_frame_pixels(shadow_wm_rows, w, h, expected_subtitle_present=False)
    assert res_shadow_wm["passed"] is False
    assert res_shadow_wm["checks"]["watermark_no_shadow"] is False


def test_unreadable_or_missing_frame_returns_error(tmp_path):
    bad_png = tmp_path / "corrupt.png"
    bad_png.write_bytes(b"not a valid png")
    with pytest.raises(ValueError):
        qa.parse_png(str(bad_png))

    # Simulate FFmpeg frame extraction failure inside verify_rendered_pixel_compliance
    with patch("scripts.qa_validate.extract_frame_png", return_value=(False, "ffmpeg read error")):
        res = qa.verify_rendered_pixel_compliance(
            "nonexistent.mp4",
            subtitle_cards=[],
            duration_sec=16.0,
            temp_dir=tmp_path,
        )
    assert res["status"] == qa.STATUS_ERROR
    assert res["passed"] is False
    assert res["checks"]["frame_readable"] is False


# =====================================================================
# 2. AUDIO STREAM METADATA & DECODED MEASUREMENT TESTS
# =====================================================================

@pytest.mark.parametrize("bps", ["182400", "192000", "201600"])
def test_audio_stream_valid_and_bitrate_boundaries_pass(bps):
    c = qa.evaluate_container_and_streams(_make_probe(audio_bit_rate=bps))
    decoded = qa.parse_ebur128_summary(_make_ebur128_stderr("-16.0", "-3.0"))
    a = qa.evaluate_audio_compliance(c, decoded)
    assert c["passed"] is True
    assert a["status"] == qa.STATUS_PASS
    assert a["passed"] is True


@pytest.mark.parametrize("bad_kwargs", [
    {"acodec": "mp3"},
    {"sample_rate": "44100"},
    {"channels": 1},
    {"has_audio": False},
    {"audio_bit_rate": "182399"},
    {"audio_bit_rate": "201601"},
    {"audio_bit_rate": None, "format_bit_rate": "192000"},  # Must never fall back to container bit_rate
])
def test_audio_stream_metadata_failures_rejected(bad_kwargs):
    c = qa.evaluate_container_and_streams(_make_probe(**bad_kwargs))
    decoded = qa.parse_ebur128_summary(_make_ebur128_stderr("-16.0", "-3.0"))
    a = qa.evaluate_audio_compliance(c, decoded)
    assert a["status"] == qa.STATUS_FAIL
    assert a["passed"] is False


@pytest.mark.parametrize("lufs,tp,expected_pass", [
    ("-17.0", "-3.0", True),
    ("-15.0", "-3.0", True),
    ("-16.0", "-2.5", True),
    ("-17.01", "-3.0", False),
    ("-14.99", "-3.0", False),
    ("-16.0", "-2.49", False),
])
def test_audio_loudness_and_true_peak_thresholds(lufs, tp, expected_pass):
    c = qa.evaluate_container_and_streams(_make_probe())
    decoded = qa.parse_ebur128_summary(_make_ebur128_stderr(lufs, tp))
    a = qa.evaluate_audio_compliance(c, decoded)
    assert a["passed"] is expected_pass
    assert a["status"] == (qa.STATUS_PASS if expected_pass else qa.STATUS_FAIL)


def test_audio_measurement_errors_and_non_finite_rejected():
    c = qa.evaluate_container_and_streams(_make_probe())

    for bad_stderr in [
        "",
        "no summary here",
        _make_ebur128_stderr("-inf", "-3.0"),
        _make_ebur128_stderr("-16.0", "nan"),
        _make_ebur128_stderr("-16.0", "-inf"),
    ]:
        decoded = qa.parse_ebur128_summary(bad_stderr)
        assert decoded["parsed"] is False
        a = qa.evaluate_audio_compliance(c, decoded)
        assert a["status"] == qa.STATUS_ERROR
        assert a["passed"] is False

    class _FailProc:
        returncode = 1
        stderr = "ffmpeg decoder error"

    with patch("scripts.qa_validate.subprocess.run", return_value=_FailProc()):
        res = qa.verify_audio_loudness("dummy.mp4", container_res=c)
    assert res["status"] == qa.STATUS_ERROR
    assert res["passed"] is False


# =====================================================================
# 3. GATE 7 DURATION & EXPLICIT SHORT-FIXTURE OVERRIDE TESTS
# =====================================================================

def test_duration_production_boundaries_and_override_default_off():
    sig = inspect.signature(qa.validate_video)
    assert sig.parameters["allow_short_fixture"].default is False
    cli_args = qa._build_cli_parser().parse_args(["clip.mp4"])
    assert cli_args.allow_short_fixture is False

    # Bounds are inclusive on total rendered duration (clip + hook) with
    # 0.05s container quantization tolerance (one video + one AAC frame).
    assert qa.evaluate_duration(_make_probe(duration=14.94))["passed"] is False
    assert qa.evaluate_duration(_make_probe(duration=14.96))["passed"] is True
    assert qa.evaluate_duration(_make_probe(duration=15.00))["passed"] is True
    assert qa.evaluate_duration(_make_probe(duration=90.00))["passed"] is True
    assert qa.evaluate_duration(_make_probe(duration=90.04))["passed"] is True
    assert qa.evaluate_duration(_make_probe(duration=90.06))["passed"] is False
    # A 90.0s candidate with a prepended 1.5s hook renders 91.5s total: FAIL.
    hook_total = qa.evaluate_duration(_make_probe(duration=91.5))
    assert hook_total["passed"] is False
    assert hook_total["semantics"] == "total_rendered_container_duration_including_hook"
    assert hook_total["tolerance_sec"] == 0.05


def test_short_fixture_override_rules_and_max_90s_enforcement():
    # Filename heuristics must NEVER silently enable fixture mode
    probe_5s = _make_probe(duration=5.0)
    prod_fail = qa.evaluate_duration(probe_5s, allow_short_fixture=False)
    assert prod_fail["status"] == qa.STATUS_FAIL
    assert prod_fail["passed"] is False
    assert prod_fail["mode"] == "production"

    # Explicit override enables fixture mode for <15s cleanly
    fix_pass = qa.evaluate_duration(probe_5s, allow_short_fixture=True)
    assert fix_pass["status"] == qa.STATUS_PASS
    assert fix_pass["passed"] is True
    assert fix_pass["mode"] == "test_short_fixture"
    assert fix_pass["short_fixture_override_used"] is True
    assert fix_pass["production_compliant"] is False

    # Long clips beyond 90s + tolerance MUST fail even when override is enabled
    long_fail = qa.evaluate_duration(_make_probe(duration=90.06), allow_short_fixture=True)
    assert long_fail["status"] == qa.STATUS_FAIL
    assert long_fail["passed"] is False


# =====================================================================
# 4. END-TO-END GATE INTEGRITY & OFF-INTERVAL MOCKED VIDEO TESTS
# =====================================================================

def test_validate_video_gate_integrity_missing_meta_and_mode_reporting(tmp_path):
    w, h, single_rows = _make_synthetic_frame(subtitle_lines=[(245, 1543, 835, 1581)], stroke_px=0)
    _, _, empty_rows = _make_synthetic_frame(subtitle_lines=[])
    png_sub = tmp_path / "good_sub.png"
    png_empty = tmp_path / "empty_sub.png"
    _write_rgb_png(png_sub, w, h, single_rows)
    _write_rgb_png(png_empty, w, h, empty_rows)

    def _fake_extract(_video, ts, out_path):
        src = png_sub if 1.0 <= ts <= 19.0 else png_empty
        out_path.write_bytes(src.read_bytes())
        return True, None

    probe_5s = _make_probe(duration=5.0)
    probe_20s = _make_probe(duration=20.0)
    ok_ebur = {"parsed": True, "integrated_lufs": -16.0, "lra_lu": 3.0, "true_peak_dbtp": -3.0}

    with patch("scripts.qa_validate.extract_frame_png", side_effect=_fake_extract), \
         patch("scripts.qa_validate.measure_audio_ebur128", return_value=ok_ebur):

        # Missing subtitle metadata MUST be INDETERMINATE and passed=False even if video/audio look good
        with patch("scripts.qa_validate.probe_media", return_value=probe_20s):
            rep_missing = qa.validate_video("test_fixture.mp4", subtitle_cards=None, temp_dir=tmp_path / "t1")
        assert rep_missing["status"] == qa.STATUS_INDETERMINATE
        assert rep_missing["passed"] is False
        assert rep_missing["gates"]["subtitles"]["status"] == qa.STATUS_INDETERMINATE
        assert rep_missing["seven_gates"]["gate_6_subtitles"]["status"] == qa.STATUS_INDETERMINATE
        assert rep_missing["seven_gates"]["gate_3_frame_rate"]["status"] == qa.STATUS_PASS
        assert rep_missing["seven_gates"]["gate_5_watermark"]["status"] == qa.STATUS_PASS
        assert rep_missing["seven_gates"]["gate_5_watermark"]["passed"] is True
        assert rep_missing["gates"]["watermark"]["recognition"]["status"] == qa.STATUS_INDETERMINATE
        assert rep_missing["gates"]["watermark"]["recognition"]["confidence"] is None
        assert "confidence" in rep_missing["gates"]["watermark"]["recognition"]["reason"]
        assert rep_missing["summary"]["watermark_recognition_compliance"] is False

        # Audio measurement error cannot pass
        with patch("scripts.qa_validate.probe_media", return_value=probe_20s), \
             patch("scripts.qa_validate.measure_audio_ebur128", return_value={"parsed": False, "error": "boom"}):
            rep_aud_err = qa.validate_video(
                "video.mp4",
                subtitle_cards=[{"start_sec": 1.0, "end_sec": 19.0, "text": "HI"}],
                temp_dir=tmp_path / "t2",
            )
        assert rep_aud_err["status"] == qa.STATUS_ERROR
        assert rep_aud_err["passed"] is False
        assert rep_aud_err["seven_gates"]["gate_4_audio_compliance"]["status"] == qa.STATUS_ERROR

        # Off-interval subtitle leak fails Gate 6 cleanly (metadata says [5..15], pixels present at [1..19])
        with patch("scripts.qa_validate.probe_media", return_value=probe_20s):
            rep_leak = qa.validate_video(
                "video.mp4",
                subtitle_cards=[{"start_sec": 5.0, "end_sec": 15.0, "text": "HI"}],
                temp_dir=tmp_path / "t_leak",
            )
        assert rep_leak["status"] == qa.STATUS_FAIL
        assert rep_leak["passed"] is False
        assert rep_leak["gates"]["subtitles"]["checks"]["subtitle_absent_as_expected"] is False

        # Short 5s clip with explicit override reports test_short_fixture (not production!)
        with patch("scripts.qa_validate.probe_media", return_value=probe_5s):
            rep_fix = qa.validate_video(
                "short_fixture.mp4",
                subtitle_cards=[{"start_sec": 1.0, "end_sec": 4.8, "text": "HI"}],
                allow_short_fixture=True,
                temp_dir=tmp_path / "t3",
            )
        assert rep_fix["status"] == qa.STATUS_PASS
        assert rep_fix["passed"] is True
        assert rep_fix["validation_mode"] == "test_short_fixture"
        assert rep_fix["summary"]["production_duration_compliant"] is False


# =====================================================================
# 5. STAGE 4.3: PPM DECODING, SHA-256 IDENTITY, BOUNDED CONCURRENCY & CORRUPT FAILURES
# =====================================================================

def test_parse_ppm_bytes_valid_and_adversarial(tmp_path):
    w, h, rows = _make_synthetic_frame(subtitle_lines=[(245, 1543, 835, 1581)], stroke_px=0)
    header = f"P6\n# ffmpeg test\n{w} {h}\n255\n".encode("ascii")
    raw_payload = b"".join(rows)
    pw, ph, parsed_rows = qa.parse_ppm_bytes(header + raw_payload)
    assert (pw, ph) == (w, h)
    assert parsed_rows == [bytes(r) for r in rows]

    for bad_ppm in [
        b"P5\n2 2\n255\n0123",
        b"P6\n2 2\n65535\n" + b"\x00" * 12,
        b"P6\n0 2\n255\n",
        b"P6\n10 10\n255\nshort",
    ]:
        with pytest.raises(ValueError):
            qa.parse_ppm_bytes(bad_ppm)

    corrupt_mp4 = tmp_path / "corrupt.mp4"
    corrupt_mp4.write_bytes(b"not_an_mp4_stream")
    ok_ppm, _, _, _, err_ppm = qa.extract_frame_ppm(str(corrupt_mp4), 0.5)
    assert ok_ppm is False and err_ppm


def test_sha256_identity_mismatch_and_swapped_file_fails_closed(tmp_path):
    f1 = tmp_path / "clip_a.mp4"
    f1.write_bytes(b"payload_version_1")
    sha1 = qa.compute_file_sha256(str(f1))

    # Overwrite file at exact same path with different bytes -> cached hash rejected
    f1.write_bytes(b"payload_version_2_modified")
    sha2 = qa.compute_file_sha256(str(f1))
    assert sha1 != sha2

    res = qa.verify_rendered_pixel_compliance(
        str(f1),
        subtitle_cards=[],
        duration_sec=16.0,
        expected_sha256=sha1,
    )
    assert res["status"] == qa.STATUS_ERROR
    assert res["passed"] is False
    assert res["checks"]["frame_readable"] is False
    assert "SHA-256" in res["error"]

    # Missing file on expected_sha256 check also fails closed
    res_missing = qa.verify_rendered_pixel_compliance(
        str(tmp_path / "missing.mp4"),
        subtitle_cards=[],
        duration_sec=16.0,
        expected_sha256=sha1,
    )
    assert res_missing["status"] == qa.STATUS_ERROR
    assert res_missing["passed"] is False


def test_validate_video_worker_budget_and_corrupt_mp4_fail_closed(tmp_path):
    assert qa.MAX_QA_WORKER_THREADS <= 4

    observed_max_workers = []
    probe_20s = _make_probe(duration=20.0)
    ok_ebur = {"parsed": True, "integrated_lufs": -16.0, "lra_lu": 3.0, "true_peak_dbtp": -3.0}
    w, h, single_rows = _make_synthetic_frame(subtitle_lines=[(245, 1543, 835, 1581)], stroke_px=0)
    _, _, empty_rows = _make_synthetic_frame(subtitle_lines=[])
    png_sub = tmp_path / "good.png"
    png_empty = tmp_path / "empty.png"
    _write_rgb_png(png_sub, w, h, single_rows)
    _write_rgb_png(png_empty, w, h, empty_rows)

    orig_verify_pix = qa.verify_rendered_pixel_compliance

    def _spy_verify_pix(*args, **kwargs):
        observed_max_workers.append(kwargs.get("max_workers"))
        return orig_verify_pix(*args, **kwargs)

    def _mock_ext(_v, ts, p):
        src = png_sub if 1.0 <= ts <= 19.0 else png_empty
        p.write_bytes(src.read_bytes())
        return True, None

    with patch("scripts.qa_validate.probe_media", return_value=probe_20s), \
         patch("scripts.qa_validate.measure_audio_ebur128", return_value=ok_ebur), \
         patch("scripts.qa_validate.extract_frame_png", side_effect=_mock_ext), \
         patch("scripts.qa_validate.verify_rendered_pixel_compliance", side_effect=_spy_verify_pix):
        rep = qa.validate_video("dummy.mp4", subtitle_cards=[{"start_sec": 1.0, "end_sec": 19.0, "text": "HI"}], temp_dir=tmp_path)

    assert rep["passed"] is True
    assert rep["seven_gates"]["gate_3_frame_rate"]["passed"] is True
    assert rep["seven_gates"]["gate_5_watermark"]["status"] == qa.STATUS_PASS
    assert rep["seven_gates"]["gate_5_watermark"]["passed"] is True
    assert rep["gates"]["watermark"]["recognition"]["status"] == qa.STATUS_INDETERMINATE
    assert rep["summary"]["watermark_recognition_compliance"] is False
    assert observed_max_workers and observed_max_workers[0] <= 3  # 1 audio thread + <=3 pixel threads <= 4 total

    # Real corrupt MP4 with no mocks fails closed across all gates
    bad_mp4 = tmp_path / "bad_real.mp4"
    bad_mp4.write_bytes(b"\x00\x00\x00\x18ftypmp42truncated_garbage")
    bad_rep = qa.validate_video(str(bad_mp4), subtitle_cards=[])
    assert bad_rep["status"] == qa.STATUS_ERROR
    assert bad_rep["passed"] is False
    assert all(not g["passed"] for g in bad_rep["seven_gates"].values())


def _render_ass_frame_through_libass(
    tmp_path: Path,
    text: str,
    subtitle_font_size_px: float | None = None,
    subtitle_font_name: str | None = None,
    subtitle_pos_y: int | None = None,
):
    ass_path = tmp_path / "gate6_fixture.ass"
    ro.create_ass_subtitle_file(
        [{"startFrame": 0, "endFrame": 120, "text": text}],
        "[ SIDE ] \u2022 oX",
        2.0,
        str(ass_path),
    )
    if subtitle_font_size_px is not None or subtitle_font_name is not None or subtitle_pos_y is not None:
        font_path = ro.resolve_font_file_path("Bungee", "assets/fonts/Bungee-Regular.ttf")
        scale = ro.read_ttf_libass_scale_factor(font_path)
        updated = []
        for line in ass_path.read_text(encoding="utf-8").splitlines(True):
            if line.startswith("Style: Subtitle,"):
                parts = line.split(",")
                if subtitle_font_name is not None:
                    parts[1] = subtitle_font_name
                if subtitle_font_size_px is not None:
                    parts[2] = f"{round(subtitle_font_size_px * scale, 2):g}"
                line = ",".join(parts)
            elif subtitle_pos_y is not None and line.startswith("Dialogue: 1,"):
                line = line.replace("{\\pos(540,1562)", f"{{\\pos(540,{subtitle_pos_y})")
            updated.append(line)
        ass_path.write_text("".join(updated), encoding="utf-8")

    # format=yuv420p before ASS matches production: ASS blends in limited-range
    # YUV and QA frame extraction converts back to full-range RGB.
    vf = f"geq=r='140+mod(Y,30)':g='140+mod(Y,30)':b='148+mod(Y,30)',format=yuv420p,{ro.build_ass_filter_arg(str(ass_path))}"
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "color=c=#8C8C94:s=1080x1920:d=1",
        "-vf", vf, "-vframes", "1", "-f", "image2pipe", "-vcodec", "ppm", "pipe:1",
    ]
    res = subprocess.run(cmd, capture_output=True)
    assert res.returncode == 0, res.stderr.decode(errors="replace")
    w, h, rows = qa.parse_ppm_bytes(res.stdout)
    return qa.analyze_frame_pixels(rows, w, h, expected_subtitle_present=True, expected_text=text)


@pytest.mark.parametrize("subtitle_text", [
    "HALO DUNIA",
    "YA, OKE. JADI WAKTU",
    "TERAKHIR, GUE DAPET PERITANYA,",
    "gjpqy, bro",
    "JANGAN GITU, BRO",
    "SIAP / OKE, GAS;",
])
def test_gate6_real_bungee_54px_ass_punctuation_and_descenders_pass(tmp_path, subtitle_text):
    res = _render_ass_frame_through_libass(tmp_path, subtitle_text)
    assert res["passed"] is True, f"Expected pass for {subtitle_text!r}, got {res['checks']}"
    assert res["checks"]["subtitle_line_height_valid"] is True
    lines = res["measurements"]["subtitle"]["lines"]
    assert lines
    assert all(33 <= lb["core_height_px"] <= 44 for lb in lines)


def test_gate6_real_ass_oversized_undersized_wrong_font_and_geometry_fail(tmp_path):
    # Oversized Bungee (72px and 84px vs 60px spec) must fail Gate 6
    res_64 = _render_ass_frame_through_libass(tmp_path, "HALO DUNIA", subtitle_font_size_px=72.0)
    assert res_64["passed"] is False
    assert res_64["checks"]["subtitle_text_width_valid"] is False

    res_72 = _render_ass_frame_through_libass(tmp_path, "JANGAN GITU, BRO", subtitle_font_size_px=84.0)
    assert res_72["passed"] is False
    assert res_72["checks"]["subtitle_line_height_valid"] is False

    # Undersized Bungee (40px) must fail Gate 6
    res_40 = _render_ass_frame_through_libass(tmp_path, "HALO DUNIA", subtitle_font_size_px=40.0)
    assert res_40["passed"] is False
    assert res_40["checks"]["subtitle_line_height_valid"] is False

    # Wrong font substituted into Bungee-scaled ASS style produces oversized metrics -> fail
    res_arial = _render_ass_frame_through_libass(tmp_path, "JANGAN GITU, BRO", subtitle_font_name="Arial")
    assert res_arial["passed"] is False
    assert res_arial["checks"]["subtitle_line_height_valid"] is False

    # Incorrect vertical geometry outside safe anchor/zone must fail
    res_bad_pos = _render_ass_frame_through_libass(tmp_path, "HALO DUNIA", subtitle_pos_y=1700)
    assert res_bad_pos["passed"] is False
    assert res_bad_pos["checks"]["subtitle_center_y_valid"] is False
    assert res_bad_pos["checks"]["subtitle_vertical_safe_zone"] is False

    # Dense oversized uniform block (56px core vs 60px spec) fails core cap
    w, h, tall_rows = _make_synthetic_frame(subtitle_lines=[(245, 1534, 835, 1590)], stroke_px=0)
    res_tall_block = qa.analyze_frame_pixels(tall_rows, w, h, expected_subtitle_present=True)
    assert res_tall_block["passed"] is False
    assert res_tall_block["checks"]["subtitle_line_height_valid"] is False


def test_gate5_watermark_geometry_pass_fail_and_unreadable_error(tmp_path):
    probe_20s = _make_probe(duration=20.0)
    ok_ebur = {"parsed": True, "integrated_lufs": -16.0, "lra_lu": 3.0, "true_peak_dbtp": -3.0}
    w, h, good_rows = _make_synthetic_frame(subtitle_lines=[(245, 1543, 835, 1581)], stroke_px=0)
    _, _, empty_rows = _make_synthetic_frame(subtitle_lines=[])
    png_good = tmp_path / "wm_good.png"
    png_empty = tmp_path / "wm_empty.png"
    _write_rgb_png(png_good, w, h, good_rows)
    _write_rgb_png(png_empty, w, h, empty_rows)

    def _ext_good(_v, ts, p):
        p.write_bytes((png_good if 1.0 <= ts <= 19.0 else png_empty).read_bytes())
        return True, None

    with patch("scripts.qa_validate.probe_media", return_value=probe_20s), \
         patch("scripts.qa_validate.measure_audio_ebur128", return_value=ok_ebur), \
         patch("scripts.qa_validate.extract_frame_png", side_effect=_ext_good):
        rep_pass = qa.validate_video("dummy.mp4", subtitle_cards=[{"start_sec": 1.0, "end_sec": 19.0, "text": "HI"}], temp_dir=tmp_path / "g5_pass")
    assert rep_pass["status"] == qa.STATUS_PASS
    assert rep_pass["passed"] is True
    assert rep_pass["seven_gates"]["gate_5_watermark"]["status"] == qa.STATUS_PASS
    assert rep_pass["seven_gates"]["gate_5_watermark"]["passed"] is True
    assert rep_pass["gates"]["watermark"]["recognition"]["status"] == qa.STATUS_INDETERMINATE
    assert rep_pass["gates"]["watermark"]["recognition"]["confidence"] is None
    assert rep_pass["summary"]["watermark_recognition_compliance"] is False

    # Geometry fail (watermark drop shadow violates watermark_no_shadow) => Gate 5 FAIL
    _, _, bad_wm_rows = _make_synthetic_frame(subtitle_lines=[(245, 1543, 835, 1581)], stroke_px=0, wm_shadow=True)
    png_bad_wm = tmp_path / "wm_bad.png"
    _write_rgb_png(png_bad_wm, w, h, bad_wm_rows)

    def _ext_bad_wm(_v, ts, p):
        p.write_bytes((png_bad_wm if 1.0 <= ts <= 19.0 else png_empty).read_bytes())
        return True, None

    with patch("scripts.qa_validate.probe_media", return_value=probe_20s), \
         patch("scripts.qa_validate.measure_audio_ebur128", return_value=ok_ebur), \
         patch("scripts.qa_validate.extract_frame_png", side_effect=_ext_bad_wm):
        rep_fail = qa.validate_video("dummy.mp4", subtitle_cards=[{"start_sec": 1.0, "end_sec": 19.0, "text": "HI"}], temp_dir=tmp_path / "g5_fail")
    assert rep_fail["seven_gates"]["gate_5_watermark"]["status"] == qa.STATUS_FAIL
    assert rep_fail["seven_gates"]["gate_5_watermark"]["passed"] is False
    assert rep_fail["passed"] is False

    # Unreadable frame => Gate 5 ERROR
    with patch("scripts.qa_validate.probe_media", return_value=probe_20s), \
         patch("scripts.qa_validate.measure_audio_ebur128", return_value=ok_ebur), \
         patch("scripts.qa_validate.extract_frame_png", return_value=(False, "decode error")):
        rep_err = qa.validate_video("dummy.mp4", subtitle_cards=[{"start_sec": 1.0, "end_sec": 19.0, "text": "HI"}], temp_dir=tmp_path / "g5_err")
    assert rep_err["seven_gates"]["gate_5_watermark"]["status"] == qa.STATUS_ERROR
    assert rep_err["seven_gates"]["gate_5_watermark"]["passed"] is False
    assert rep_err["status"] == qa.STATUS_ERROR


def test_gate6_dark_background_ass_stroke_detection(tmp_path):
    ass_path = tmp_path / "dark_bg_sub.ass"
    ro.create_ass_subtitle_file(
        [{"startFrame": 0, "endFrame": 120, "text": "SUSPECT PURSUIT HEADING WEST!"}],
        "[ SIDE ] \u2022 oX",
        2.0,
        str(ass_path),
    )
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "color=c=#181820:s=1080x1920:d=1",
        "-vf", f"eq=brightness=-0.02,{ro.build_ass_filter_arg(str(ass_path))}",
        "-vframes", "1", "-f", "image2pipe", "-vcodec", "ppm", "pipe:1",
    ]
    res = subprocess.run(cmd, capture_output=True)
    assert res.returncode == 0, res.stderr.decode(errors="replace")
    w, h, rows = qa.parse_ppm_bytes(res.stdout)
    analysis = qa.analyze_frame_pixels(rows, w, h, expected_subtitle_present=True)
    assert analysis["checks"]["subtitle_present_as_expected"] is True
    assert analysis["checks"]["subtitle_exterior_stroke_valid"] is True


# =====================================================================
# 6. BRIGHT-BACKGROUND CONTRAST DETECTION, HOOK OFFSET, EVIDENCE, BITRATE
# =====================================================================

def _render_bright_ass_frame(tmp_path: Path, timestamp_sec: float, strip_watermark: bool = False):
    ass_path = tmp_path / "bright_fixture.ass"
    cards = [{
        "startFrame": 120, "endFrame": 300, "text": "HALO DUNIA BRO",
        "words_clip": [
            {"word": "HALO", "start_sec": 2.0, "end_sec": 2.6},
            {"word": "DUNIA", "start_sec": 2.6, "end_sec": 3.4},
            {"word": "BRO", "start_sec": 3.4, "end_sec": 4.0},
        ],
    }]
    ro.create_ass_subtitle_file(cards, None, 6.0, str(ass_path), hook_text="HOOK TEXT HERE")
    if strip_watermark:
        lines = ass_path.read_text(encoding="utf-8").splitlines(True)
        ass_path.write_text(
            "".join(line for line in lines if ",Watermark," not in line), encoding="utf-8"
        )
    # Bright blurred-band background (pale sky) through limited-range YUV,
    # matching production ASS blending and QA PPM extraction.
    vf = (
        "geq=r=220:g=225:b=235,format=yuv420p,"
        f"setpts=PTS+{timestamp_sec}/TB,{ro.build_ass_filter_arg(str(ass_path))}"
    )
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "color=c=#D8DEEA:s=1080x1920:d=1",
        "-vf", vf, "-vframes", "1", "-f", "image2pipe", "-vcodec", "ppm", "pipe:1",
    ]
    res = subprocess.run(cmd, capture_output=True)
    assert res.returncode == 0, res.stderr.decode(errors="replace")
    return qa.parse_ppm_bytes(res.stdout)


def test_gate5_gate6_bright_background_real_ass_passes(tmp_path):
    # Subtitle active at clip 2.5s + 1.5s hook = 4.0s rendered time.
    w, h, rows = _render_bright_ass_frame(tmp_path, 4.0)
    res = qa.analyze_frame_pixels(
        rows, w, h, expected_subtitle_present=True, expected_text="HALO DUNIA BRO"
    )
    wm = res["measurements"]["watermark"]
    assert 245 <= wm["width_px"] <= 270
    assert 30 <= wm["height_px"] <= 42
    assert wm["component_count"] >= 5
    assert res["checks"]["watermark_width_valid"] is True
    assert res["checks"]["watermark_center_x_valid"] is True
    assert res["checks"]["subtitle_present_as_expected"] is True
    assert res["checks"]["subtitle_line_height_valid"] is True
    assert res["checks"]["subtitle_exterior_stroke_valid"] is True
    assert all(v for k, v in res["checks"].items() if not k.startswith("background_"))

    # Hook segment frame: watermark present, subtitles absent.
    w, h, hook_rows = _render_bright_ass_frame(tmp_path, 0.75)
    hook_res = qa.analyze_frame_pixels(hook_rows, w, h, expected_subtitle_present=False)
    assert hook_res["checks"]["watermark_width_valid"] is True
    assert hook_res["checks"]["subtitle_absent_as_expected"] is True


def test_gate5_missing_watermark_on_bright_background_fails(tmp_path):
    w, h, rows = _render_bright_ass_frame(tmp_path, 4.0, strip_watermark=True)
    res = qa.analyze_frame_pixels(rows, w, h, expected_subtitle_present=True)
    assert res["passed"] is False
    assert res["checks"]["watermark_width_valid"] is False
    assert res["measurements"]["watermark"]["component_count"] < 5


def test_hook_offset_shifts_subtitle_sampling_and_invalid_hook_fails(tmp_path):
    meta_path = tmp_path / "qa_meta.json"
    meta_path.write_text(json.dumps({
        "hook_duration_sec": 1.5,
        "clip_duration_sec": 20.0,
        "render_duration_sec": 21.5,
        "subtitle_cards": [{"start_sec": 2.0, "end_sec": 5.0, "text": "HALO"}],
    }), encoding="utf-8")
    meta = qa.resolve_subtitle_metadata(metadata_path=str(meta_path), video_duration_sec=21.5)
    assert meta["status"] == qa.STATUS_PASS
    assert meta["hook_duration_sec"] == 1.5
    assert meta["cards"][0]["start_sec"] == 3.5
    assert meta["cards"][0]["end_sec"] == 6.5
    samples = qa.select_subtitle_sample_timestamps(meta["cards"], 21.5)
    active = [s for s in samples if s["expected_present"]]
    assert active and 3.5 <= active[0]["timestamp_sec"] <= 6.5

    bad = qa.resolve_subtitle_metadata(
        subtitle_cards=[{"start_sec": 1.0, "end_sec": 2.0, "text": "HI"}],
        video_duration_sec=20.0,
        hook_duration_sec=-1.0,
    )
    assert bad["state"] == "INVALID"
    assert bad["status"] == qa.STATUS_FAIL


def test_gate6_gate7_evidence_recorded(tmp_path):
    w, h, single_rows = _make_synthetic_frame(subtitle_lines=[(245, 1543, 835, 1581)])
    _, _, empty_rows = _make_synthetic_frame(subtitle_lines=[])
    png_sub = tmp_path / "good_sub.png"
    png_empty = tmp_path / "empty_sub.png"
    _write_rgb_png(png_sub, w, h, single_rows)
    _write_rgb_png(png_empty, w, h, empty_rows)

    def _fake_extract(_video, ts, out_path):
        out_path.write_bytes((png_sub if 2.5 <= ts <= 20.5 else png_empty).read_bytes())
        return True, None

    ok_ebur = {"parsed": True, "integrated_lufs": -16.0, "lra_lu": 3.0, "true_peak_dbtp": -3.0}
    with patch("scripts.qa_validate.probe_media", return_value=_make_probe(duration=21.5)), \
         patch("scripts.qa_validate.measure_audio_ebur128", return_value=ok_ebur), \
         patch("scripts.qa_validate.extract_frame_png", side_effect=_fake_extract):
        rep = qa.validate_video(
            "video.mp4",
            subtitle_cards=[{"start_sec": 1.0, "end_sec": 19.0, "text": "HI"}],
            hook_duration_sec=1.5,
            temp_dir=tmp_path / "evidence",
        )
    gate6 = rep["seven_gates"]["gate_6_subtitles"]
    assert gate6["passed"] is True
    assert gate6["evidence"]["hook_duration_sec"] == 1.5
    assert gate6["evidence"]["failed_checks"] == []
    assert gate6["evidence"]["sampled_frames"]
    assert gate6["evidence"]["sampled_frames"][0]["subtitle_measurements"] is not None
    gate7 = rep["seven_gates"]["gate_7_duration"]
    assert gate7["evidence"]["duration_sec"] == 21.5
    assert gate7["evidence"]["semantics"] == "total_rendered_container_duration_including_hook"
    gate5 = rep["seven_gates"]["gate_5_watermark"]
    assert gate5["evidence"]["sampled_frames"][0]["watermark_measurements"]["width_px"] >= 245


def test_audio_bitrate_packet_allocation_rescue_and_reject():
    # 192k ABR allocation: p95 frame ~539 bytes; silence lowers the average.
    packets_192 = [{"size": 539}] * 100 + [{"size": 20}] * 20
    verdict = qa.evaluate_audio_bitrate_packets(packets_192, 141000.0, 192000.0)
    assert verdict["valid"] is True
    assert verdict["p95_frame_bps"] >= 182400.0

    # A true 96k encode cannot be rescued by a low average.
    packets_96 = [{"size": 279}] * 100
    assert qa.evaluate_audio_bitrate_packets(packets_96, 96000.0, 192000.0)["valid"] is False
    # Over-max average always fails; missing evidence fails closed.
    assert qa.evaluate_audio_bitrate_packets(packets_192, 220000.0, 192000.0)["valid"] is False
    assert qa.evaluate_audio_bitrate_packets([], 141000.0, 192000.0)["valid"] is False


def test_configuration_compliance_no_outline_spec():
    config_res = qa.verify_configuration_compliance()
    assert config_res["passed"] is True
    assert config_res["checks"]["subtitle_stroke_width_0_no_outline"] is True
    assert config_res["checks"]["subtitle_shadow_soft_directional"] is True


def test_subtitle_line_box_judges_core_not_shadow_tail():
    from scripts.qa_pixel_analysis import _is_valid_subtitle_line_box

    # 2026-12-11 frame 11.95: total 54, core 34, correct render.
    assert _is_valid_subtitle_line_box(
        {"height_px": 54, "core_height_px": 34, "peak_fill_px": 300}, 1.0
    )
    # Oversized font still fails on core height.
    assert not _is_valid_subtitle_line_box(
        {"height_px": 52, "core_height_px": 48, "peak_fill_px": 300}, 1.0
    )
