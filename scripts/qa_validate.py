"""
Automated 7-Gate QA Validation Suite for SIDE AI Video Editor.

Reconciles runtime validation against authoritative config SSOTs:
- config/layout.json (1080x1920, 60 fps, 3-band blur/crop geometry)
- config/typography.json (Montserrat watermark, Bungee subtitles, CSS 6px stroke -> ~3px exterior)
- config/audio.json (48000 Hz stereo AAC @ 192 kbps +/- 5%, -16.0 +/- 1.0 LUFS, <= -2.5 dBTP)
- Production Gate 7 duration (15.0 to 90.0 s, with explicit test-only short-fixture override)

Thin orchestration, CLI, and backward-compatible facade delegating media probing
to ``scripts.qa_media_probe`` and raster/pixel compliance to ``scripts.qa_pixel_analysis``.
"""

import argparse
import concurrent.futures
import importlib
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

_config_loader: Any = importlib.import_module("scripts.config_loader")
_qa_media_probe: Any = importlib.import_module("scripts.qa_media_probe")
_qa_pixel_analysis: Any = importlib.import_module("scripts.qa_pixel_analysis")
_runtime_safety: Any = importlib.import_module("scripts.runtime_safety")

configure_logging = _runtime_safety.configure_logging
logger = configure_logging("side.qa_validate")

STATUS_PASS = _qa_media_probe.STATUS_PASS
STATUS_FAIL = _qa_media_probe.STATUS_FAIL
STATUS_ERROR = _qa_media_probe.STATUS_ERROR
STATUS_INDETERMINATE = _qa_media_probe.STATUS_INDETERMINATE

PRODUCTION_MIN_DURATION_SEC = _qa_media_probe.PRODUCTION_MIN_DURATION_SEC
PRODUCTION_MAX_DURATION_SEC = _qa_media_probe.PRODUCTION_MAX_DURATION_SEC
DURATION_PRECISION_EPSILON_SEC = _qa_media_probe.DURATION_PRECISION_EPSILON_SEC
BITRATE_TOLERANCE_RATIO = _qa_media_probe.BITRATE_TOLERANCE_RATIO
MAX_QA_WORKER_THREADS = _qa_pixel_analysis.MAX_QA_WORKER_THREADS

parse_bitrate_bps = _qa_media_probe.parse_bitrate_bps
_to_finite_float = _qa_media_probe._to_finite_float
_to_finite_int = _qa_media_probe._to_finite_int
_parse_rational_fps = _qa_media_probe._parse_rational_fps
compute_file_sha256 = _qa_media_probe.compute_file_sha256
evaluate_duration = _qa_media_probe.evaluate_duration
parse_ebur128_summary = _qa_media_probe.parse_ebur128_summary

parse_png = _qa_pixel_analysis.parse_png
_normalize_card = _qa_pixel_analysis._normalize_card
resolve_subtitle_metadata = _qa_pixel_analysis.resolve_subtitle_metadata
select_subtitle_sample_timestamps = _qa_pixel_analysis.select_subtitle_sample_timestamps
_is_valid_subtitle_line_box = _qa_pixel_analysis._is_valid_subtitle_line_box
_segment_subtitle_lines = _qa_pixel_analysis._segment_subtitle_lines
parse_ppm_bytes = _qa_pixel_analysis.parse_ppm_bytes


def _load_json(rel_path: str, base_dir: Path | None = None) -> dict[str, Any]:
    root = BASE_DIR if base_dir is None else Path(base_dir)
    return _config_loader.load_json(rel_path, base_dir=root)


def load_layout_config(base_dir: Path | None = None) -> dict[str, Any]:
    return _load_json("config/layout.json", base_dir=base_dir)


def load_typography_config(base_dir: Path | None = None) -> dict[str, Any]:
    return _load_json("config/typography.json", base_dir=base_dir)


def load_audio_config(base_dir: Path | None = None) -> dict[str, Any]:
    return _load_json("config/audio.json", base_dir=base_dir)


def probe_media(video_path: str | Path) -> dict[str, Any]:
    return _qa_media_probe._probe_media_with(video_path, runner=subprocess.run)


def evaluate_container_and_streams(
    probe: dict[str, Any],
    layout_cfg: dict[str, Any] | None = None,
    audio_cfg: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return _qa_media_probe._evaluate_container_and_streams_with(
        probe,
        layout_cfg=layout_cfg,
        audio_cfg=audio_cfg,
        layout_loader=load_layout_config,
        audio_loader=load_audio_config,
        bitrate_parser=parse_bitrate_bps,
    )


def verify_container_and_streams(video_path: str | Path) -> dict[str, Any]:
    return _qa_media_probe._verify_container_and_streams_with(
        video_path,
        prober=probe_media,
        evaluator=evaluate_container_and_streams,
    )


def evaluate_audio_compliance(
    container_res: dict[str, Any],
    decoded_res: dict[str, Any],
    audio_cfg: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return _qa_media_probe._evaluate_audio_compliance_with(
        container_res,
        decoded_res,
        audio_cfg=audio_cfg,
        audio_loader=load_audio_config,
    )


def measure_audio_ebur128(video_path: str | Path) -> dict[str, Any]:
    return _qa_media_probe._measure_audio_ebur128_with(
        video_path,
        runner=subprocess.run,
        summary_parser=parse_ebur128_summary,
    )


def verify_audio_loudness(video_path: str | Path, container_res: dict[str, Any] | None = None) -> dict[str, Any]:
    return _qa_media_probe._verify_audio_loudness_with(
        video_path,
        container_res=container_res,
        container_verifier=verify_container_and_streams,
        ebur_measurer=measure_audio_ebur128,
        audio_evaluator=evaluate_audio_compliance,
    )


def verify_font_asset_integrity(
    typo_cfg: dict[str, Any] | None = None,
    base_dir: Path | None = None,
) -> dict[str, Any]:
    return _qa_media_probe._verify_font_asset_integrity_with(
        typo_cfg=typo_cfg,
        base_dir=base_dir,
        default_base_dir=BASE_DIR,
        typo_loader=load_typography_config,
    )


def verify_configuration_compliance(base_dir: Path | None = None) -> dict[str, Any]:
    return _qa_media_probe._verify_configuration_compliance_with(
        base_dir=base_dir,
        default_base_dir=BASE_DIR,
        typo_loader=load_typography_config,
        layout_loader=load_layout_config,
        audio_loader=load_audio_config,
        font_verifier=verify_font_asset_integrity,
    )


def analyze_frame_pixels(
    rows: list[bytes],
    width: int,
    height: int,
    expected_subtitle_present: bool,
    typo_cfg: dict[str, Any] | None = None,
    layout_cfg: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return _qa_pixel_analysis._analyze_frame_pixels_with(
        rows,
        width,
        height,
        expected_subtitle_present,
        typo_cfg=typo_cfg,
        layout_cfg=layout_cfg,
        typo_loader=load_typography_config,
        layout_loader=load_layout_config,
    )


def extract_frame_ppm(
    video_path: str | Path,
    timestamp_sec: float,
) -> tuple[bool, int, int, list[bytes], str | None]:
    return _qa_pixel_analysis._extract_frame_ppm_with(
        video_path,
        timestamp_sec,
        runner=subprocess.run,
        ppm_parser=parse_ppm_bytes,
    )


def extract_frame_png(
    video_path: str | Path,
    timestamp_sec: float,
    out_png_path: Path | str,
) -> tuple[bool, str | None]:
    return _qa_pixel_analysis._extract_frame_png_with(
        video_path,
        timestamp_sec,
        out_png_path,
        runner=subprocess.run,
    )


_DEFAULT_EXTRACT_FRAME_PNG = extract_frame_png


def verify_rendered_pixel_compliance(
    video_path: str | Path,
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
    return _qa_pixel_analysis._verify_rendered_pixel_compliance_with(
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
        sha256_fn=compute_file_sha256,
        typo_loader=load_typography_config,
        layout_loader=load_layout_config,
        metadata_resolver=resolve_subtitle_metadata,
        timestamp_selector=select_subtitle_sample_timestamps,
        ppm_extractor=extract_frame_ppm,
        png_extractor=extract_frame_png,
        default_png_extractor=_DEFAULT_EXTRACT_FRAME_PNG,
        png_parser=parse_png,
        pixel_analyzer=analyze_frame_pixels,
        default_base_dir=BASE_DIR,
    )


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
