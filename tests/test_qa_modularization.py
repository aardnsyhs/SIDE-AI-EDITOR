"""Regression tests for Block 4E-3 QA modularization and compatibility facade."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tomllib
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest

from scripts import qa_media_probe, qa_pixel_analysis, qa_validate, render_orchestrator

BASE_DIR = Path(__file__).resolve().parent.parent
FIXTURE_VIDEO = BASE_DIR / "tests" / "fixtures" / "test_clip.mp4"

EXPECTED_SEVEN_GATE_KEYS = [
    "gate_1_container_and_codec",
    "gate_2_geometry",
    "gate_3_frame_rate",
    "gate_4_audio_compliance",
    "gate_5_watermark",
    "gate_6_subtitles",
    "gate_7_duration",
]


def _extract_cli_json(stdout_text: str) -> dict[str, Any]:
    start = stdout_text.find("{")
    end = stdout_text.rfind("}")
    assert start != -1 and end > start, f"No JSON payload in stdout:\n{stdout_text}"
    parsed = json.loads(stdout_text[start : end + 1])
    assert isinstance(parsed, dict)
    return parsed


def test_modular_qa_facade_and_seven_gates_contract() -> None:
    """Facade delegates cleanly and preserves exact 7-gate structure and schema."""
    direct_cfg = qa_media_probe.verify_configuration_compliance()
    facade_cfg = qa_validate.verify_configuration_compliance()
    assert facade_cfg == direct_cfg
    assert facade_cfg["passed"] is True

    report = qa_validate.validate_video(
        str(FIXTURE_VIDEO),
        subtitle_cards=[],
        allow_short_fixture=True,
    )
    assert list(report.keys()) == [
        "file",
        "validation_mode",
        "status",
        "passed",
        "gates",
        "seven_gates",
        "summary",
    ]
    assert report["validation_mode"] == "test_short_fixture"
    assert report["status"] == qa_validate.STATUS_FAIL
    assert report["passed"] is False
    assert list(report["seven_gates"].keys()) == EXPECTED_SEVEN_GATE_KEYS

    direct_container = qa_media_probe.verify_container_and_streams(str(FIXTURE_VIDEO))
    facade_container = qa_validate.verify_container_and_streams(str(FIXTURE_VIDEO))
    assert facade_container == direct_container


def test_direct_imports_from_outside_repo_and_cli_help(tmp_path: Path) -> None:
    """Extracted modules and CLI work from outside the repo root with clean PYTHONPATH."""
    clean_env = os.environ.copy()
    clean_env.pop("PYTHONPATH", None)

    for rel_script in (
        "scripts/qa_media_probe.py",
        "scripts/qa_pixel_analysis.py",
    ):
        proc = subprocess.run(
            [sys.executable, str(BASE_DIR / rel_script)],
            cwd=str(tmp_path),
            env=clean_env,
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert proc.returncode == 0, f"{rel_script} failed standalone: {proc.stderr}"

    help_proc = subprocess.run(
        [sys.executable, str(BASE_DIR / "scripts" / "qa_validate.py"), "--help"],
        cwd=str(tmp_path),
        env=clean_env,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert help_proc.returncode == 0, help_proc.stderr
    for flag in (
        "--handoff",
        "--candidate-id",
        "--metadata",
        "--subtitle-cards",
        "--allow-short-fixture",
    ):
        assert flag in help_proc.stdout


def test_qa_media_probe_boundaries_and_fail_closed(tmp_path: Path) -> None:
    """Media probing preserves numeric boundaries, parsers, and fail-closed error handling."""
    assert qa_media_probe.parse_bitrate_bps("192000") == 192000.0
    assert qa_media_probe.parse_bitrate_bps("192kbps") == 192000.0
    assert qa_media_probe.parse_bitrate_bps("0") == 0.0
    with pytest.raises(ValueError, match="Malformed bitrate string"):
        qa_media_probe.parse_bitrate_bps("N/A")

    assert qa_media_probe._parse_rational_fps("60/1") == pytest.approx(60.0)
    assert qa_media_probe._parse_rational_fps("0/0") is None

    assert qa_media_probe.evaluate_duration({"format": {"duration": "15.0"}})["passed"] is True
    assert qa_media_probe.evaluate_duration({"format": {"duration": "90.0"}})["passed"] is True
    # Inclusive bounds with 0.05s container quantization tolerance.
    assert qa_media_probe.evaluate_duration({"format": {"duration": "14.999"}})["passed"] is True
    assert qa_media_probe.evaluate_duration({"format": {"duration": "90.001"}})["passed"] is True
    assert qa_media_probe.evaluate_duration({"format": {"duration": "14.94"}})["passed"] is False
    assert qa_media_probe.evaluate_duration({"format": {"duration": "90.06"}})["passed"] is False
    assert (
        qa_media_probe.evaluate_duration(
            {"format": {"duration": "2.0"}},
            allow_short_fixture=True,
        )["passed"]
        is True
    )
    assert (
        qa_media_probe.evaluate_duration(
            {"format": {"duration": "0.0"}},
            allow_short_fixture=True,
        )["status"]
        == qa_media_probe.STATUS_ERROR
    )

    sample_log = "\nSummary:\n  I:         -16.0 LUFS\n  Peak:      -2.5 dBFS\n"
    parsed = qa_media_probe.parse_ebur128_summary(sample_log)
    assert parsed["integrated_lufs"] == pytest.approx(-16.0)
    assert parsed["true_peak_dbtp"] == pytest.approx(-2.5)

    good_container: dict[str, Any] = {
        "passed": True,
        "measurements": {
            "audio": {
                "codec_name": "aac",
                "sample_rate": 48000,
                "channels": 2,
                "bitrate_bps": 192000,
            }
        },
        "checks": {
            "audio_stream_present": True,
            "audio_codec_aac": True,
            "audio_sample_rate_48000": True,
            "audio_stereo": True,
            "audio_stream_bitrate_valid": True,
        },
    }
    audio_cfg = qa_media_probe.load_audio_config()
    assert (
        qa_media_probe.evaluate_audio_compliance(
            good_container,
            {"parsed": True, "integrated_lufs": -17.0, "true_peak_dbtp": -2.5},
            audio_cfg=audio_cfg,
        )["passed"]
        is True
    )
    assert (
        qa_media_probe.evaluate_audio_compliance(
            good_container,
            {"parsed": True, "integrated_lufs": -14.9, "true_peak_dbtp": -3.0},
            audio_cfg=audio_cfg,
        )["passed"]
        is False
    )
    assert (
        qa_media_probe.evaluate_audio_compliance(
            good_container,
            {"parsed": True, "integrated_lufs": -16.0, "true_peak_dbtp": -2.4},
            audio_cfg=audio_cfg,
        )["passed"]
        is False
    )

    with pytest.raises(RuntimeError):
        qa_media_probe.probe_media(str(tmp_path / "does_not_exist.mp4"))

    with patch.object(
        qa_media_probe.subprocess,
        "run",
        side_effect=subprocess.TimeoutExpired(cmd="ffprobe", timeout=15),
    ):
        with pytest.raises(RuntimeError, match="ffprobe failed"):
            qa_media_probe.probe_media(str(FIXTURE_VIDEO))

    missing_fonts = qa_media_probe.verify_font_asset_integrity(
        typo_cfg=qa_media_probe.load_typography_config(),
        base_dir=tmp_path,
    )
    assert missing_fonts["valid"] is False


def test_qa_pixel_analysis_contracts_and_worker_bounds(tmp_path: Path) -> None:
    """Pixel analysis enforces PPM decoding, subtitle metadata states, SHA-256, and <=4 workers."""
    ppm_payload = b"P6\n2 1\n255\n\x01\x02\x03\x04\x05\x06"
    w, h, rows = qa_pixel_analysis.parse_ppm_bytes(ppm_payload)
    assert (w, h) == (2, 1)
    assert rows == [b"\x01\x02\x03\x04\x05\x06"]

    with pytest.raises(ValueError, match="Not a binary P6 PPM payload"):
        qa_pixel_analysis.parse_ppm_bytes(b"P5\n2 1\n255\n\x00\x01")

    empty_meta = qa_pixel_analysis.resolve_subtitle_metadata(
        subtitle_cards=[],
        fps=60.0,
        video_duration_sec=20.0,
    )
    assert empty_meta["state"] == "EXPLICIT_EMPTY"
    assert empty_meta["status"] == qa_media_probe.STATUS_PASS

    missing_meta = qa_pixel_analysis.resolve_subtitle_metadata(
        fps=60.0,
        video_duration_sec=20.0,
    )
    assert missing_meta["state"] == "MISSING"
    assert missing_meta["status"] == qa_media_probe.STATUS_INDETERMINATE

    populated = qa_pixel_analysis.resolve_subtitle_metadata(
        subtitle_cards=[{"text": "HALO", "start_sec": 1.0, "end_sec": 3.0}],
        fps=60.0,
        video_duration_sec=20.0,
    )
    assert populated["state"] == "POPULATED"
    assert populated["status"] == qa_media_probe.STATUS_PASS
    samples = qa_pixel_analysis.select_subtitle_sample_timestamps(populated["cards"], 20.0, 60.0)
    assert [s["timestamp_sec"] for s in samples if s["expected_present"]] == [2.0]

    dummy_video = tmp_path / "dummy.mp4"
    dummy_video.write_bytes(b"video-bytes")
    tamper_res = qa_pixel_analysis.verify_rendered_pixel_compliance(
        str(dummy_video),
        subtitle_meta=empty_meta,
        duration_sec=20.0,
        expected_sha256="0" * 64,
    )
    assert tamper_res["status"] == qa_media_probe.STATUS_ERROR
    assert "SHA-256 changed" in tamper_res["error"]

    assert qa_pixel_analysis.MAX_QA_WORKER_THREADS == 4
    seen_max_workers: list[int | None] = []
    real_executor = qa_pixel_analysis.concurrent.futures.ThreadPoolExecutor

    def _recording_executor(*args: Any, **kwargs: Any) -> Any:
        seen_max_workers.append(kwargs.get("max_workers"))
        return real_executor(*args, **kwargs)

    with (
        patch.object(
            qa_pixel_analysis.concurrent.futures,
            "ThreadPoolExecutor",
            side_effect=_recording_executor,
        ),
        patch.object(
            qa_pixel_analysis,
            "extract_frame_ppm",
            return_value=(True, 1080, 1920, [b"\x78\x7c\x84" * 1080] * 1920, None),
        ),
    ):
        qa_pixel_analysis.verify_rendered_pixel_compliance(
            str(dummy_video),
            subtitle_meta=empty_meta,
            duration_sec=20.0,
            max_workers=12,
        )

    assert seen_max_workers and all(w is not None and 1 <= w <= 3 for w in seen_max_workers)


def test_qa_validate_monkeypatch_seams_preserved(tmp_path: Path) -> None:
    """Existing monkeypatch hooks on scripts.qa_validate propagate into extracted helpers."""
    with patch.object(qa_validate.subprocess, "run") as mock_run:
        mock_run.return_value = subprocess.CompletedProcess(
            args=["ffprobe"],
            returncode=1,
            stdout="",
            stderr="synthetic failure",
        )
        with pytest.raises(RuntimeError, match="synthetic failure"):
            qa_validate.probe_media(str(FIXTURE_VIDEO))
        assert mock_run.called

    with patch.object(qa_validate, "BASE_DIR", tmp_path):
        with pytest.raises(FileNotFoundError):
            qa_validate.evaluate_container_and_streams({"streams": [], "format": {}})

    with (
        patch("scripts.qa_validate.probe_media", side_effect=RuntimeError("boom")),
    ):
        err_report = qa_validate.validate_video(str(FIXTURE_VIDEO), allow_short_fixture=True)
        assert err_report["status"] == qa_validate.STATUS_ERROR
        assert err_report["passed"] is False

    seen_extract_calls: list[float] = []

    def _fake_extract_png(video: Path | str, ts: float, out_png: Path | str) -> tuple[bool, str]:
        seen_extract_calls.append(float(ts))
        return False, "stop-after-dispatch"

    empty_meta = qa_validate.resolve_subtitle_metadata(
        subtitle_cards=[],
        fps=60.0,
        video_duration_sec=20.0,
    )
    with patch("scripts.qa_validate.extract_frame_png", side_effect=_fake_extract_png):
        res = qa_validate.verify_rendered_pixel_compliance(
            str(FIXTURE_VIDEO),
            subtitle_meta=empty_meta,
            duration_sec=20.0,
            temp_dir=tmp_path,
        )
    assert seen_extract_calls
    assert res["status"] == qa_validate.STATUS_ERROR
    assert "stop-after-dispatch" in res["error"]

    with patch(
        "scripts.qa_validate.measure_audio_ebur128",
        return_value={"status": qa_validate.STATUS_ERROR, "passed": False, "error": "mock-audio"},
    ) as mock_ebur:
        audio_res = qa_validate.verify_audio_loudness(str(FIXTURE_VIDEO))
    assert mock_ebur.called
    assert audio_res["status"] == qa_validate.STATUS_ERROR


def test_cli_and_render_orchestrator_qa_handoff(tmp_path: Path) -> None:
    """CLI JSON/exit codes and render_orchestrator.run_qa_check work across modularization."""
    proc = subprocess.run(
        [
            sys.executable,
            str(BASE_DIR / "scripts" / "qa_validate.py"),
            str(FIXTURE_VIDEO),
            "--subtitle-cards",
            "[]",
            "--allow-short-fixture",
        ],
        cwd=str(BASE_DIR),
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 1
    payload = _extract_cli_json(proc.stdout)
    assert payload["passed"] is False
    assert list(payload["seven_gates"].keys()) == EXPECTED_SEVEN_GATE_KEYS

    bad_proc = subprocess.run(
        [
            sys.executable,
            str(BASE_DIR / "scripts" / "qa_validate.py"),
            str(FIXTURE_VIDEO),
            "--subtitle-cards",
            "[invalid-json",
        ],
        cwd=str(BASE_DIR),
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert bad_proc.returncode == 1
    bad_payload = _extract_cli_json(bad_proc.stdout)
    assert "Invalid --subtitle-cards JSON" in bad_payload["error"]

    qa_report = render_orchestrator.run_qa_check(
        str(FIXTURE_VIDEO),
        subtitle_cards=[],
        allow_short_fixture=True,
        temp_dir=tmp_path,
    )
    assert isinstance(qa_report, dict)
    assert qa_report["passed"] is False


def test_toolchain_gates_include_modularized_qa_files() -> None:
    """Recurring mypy, ruff format, and ruff lint scripts include new QA modules and tests."""
    pyproject = tomllib.loads((BASE_DIR / "pyproject.toml").read_text(encoding="utf-8"))
    mypy_files = set(pyproject["tool"]["mypy"]["files"])
    expected_targets = {
        "scripts/qa_media_probe.py",
        "scripts/qa_pixel_analysis.py",
        "tests/test_qa_modularization.py",
    }
    assert expected_targets.issubset(mypy_files)

    pkg = json.loads((BASE_DIR / "package.json").read_text(encoding="utf-8"))
    for script_name in ("py:format:check", "py:lint"):
        cmd = pkg["scripts"][script_name]
        for target in expected_targets:
            assert target in cmd, f"{target} missing from npm script {script_name}"
