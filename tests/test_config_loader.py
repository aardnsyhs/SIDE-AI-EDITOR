"""Regression, fail-closed validation, and delegation tests for scripts.config_loader."""

from __future__ import annotations

import copy
import hashlib
import inspect
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from scripts import audio_master, config_loader, qa_validate, qsv_pipeline, render_orchestrator

REPO_ROOT = Path(__file__).resolve().parent.parent
PYTHON_EXE = Path(sys.executable)


def _write_config(base_dir: Path, rel_path: str, content: str) -> Path:
    target = base_dir / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return target


def _write_minimal_config_set(base_dir: Path) -> None:
    _write_config(
        base_dir,
        "config/layout.json",
        json.dumps({"canvas": {"width": 1080, "height": 1920, "fps": 60}}),
    )
    _write_config(
        base_dir,
        "config/typography.json",
        json.dumps({"watermark": {"text": "[ SIDE ] • oX"}}),
    )
    _write_config(
        base_dir,
        "config/audio.json",
        json.dumps({"mastering": {"sample_rate_hz": 48000}}),
    )


def test_canonical_real_config_loading_and_wrapper_parity() -> None:
    assert "require_dict" not in inspect.signature(config_loader.load_json).parameters

    layout = config_loader.get_layout_config()
    typography = config_loader.get_typography_config()
    audio = config_loader.get_audio_config()

    assert layout == config_loader.load_json("config/layout.json")
    assert typography == config_loader.load_json("config/typography.json")
    assert audio == config_loader.load_json("config/audio.json")

    assert layout["canvas"]["width"] == 1080
    assert layout["canvas"]["height"] == 1920
    assert typography["watermark"]["text"] == "[ SIDE ] • oX"
    assert audio["mastering"]["sample_rate_hz"] == 48000
    assert audio["mastering"]["integrated_lufs"] == -16.0
    assert audio["mastering"]["true_peak_limit_dbfs"] == -2.5

    assert render_orchestrator.load_json("config/layout.json") == layout
    assert render_orchestrator.get_layout_config() == layout
    assert render_orchestrator.get_typography_config() == typography
    assert render_orchestrator.get_audio_config() == audio

    assert qa_validate.load_layout_config() == layout
    assert qa_validate.load_typography_config() == typography
    assert qa_validate.load_audio_config() == audio

    assert qsv_pipeline.get_layout_config() == layout
    assert audio_master.get_audio_config() == audio


def test_base_dir_overrides_with_path_and_str(tmp_path: Path) -> None:
    expected_layout = {"canvas": {"width": 720, "height": 1280}}
    expected_typo = {"watermark": {"text": "CUSTOM"}}
    expected_audio = {"mastering": {"sample_rate_hz": 48000, "integrated_lufs": -14.0}}

    _write_config(tmp_path, "config/layout.json", json.dumps(expected_layout))
    _write_config(tmp_path, "config/typography.json", json.dumps(expected_typo))
    _write_config(tmp_path, "config/audio.json", json.dumps(expected_audio))

    assert config_loader.load_json("config/layout.json", base_dir=tmp_path) == expected_layout
    assert config_loader.load_json("config/layout.json", base_dir=str(tmp_path)) == expected_layout
    assert config_loader.get_layout_config(base_dir=tmp_path) == expected_layout
    assert config_loader.get_typography_config(base_dir=str(tmp_path)) == expected_typo
    assert config_loader.get_audio_config(base_dir=tmp_path) == expected_audio


def test_missing_config_raises_file_not_found_across_all_callers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    empty_dir = tmp_path / "missing_root"
    empty_dir.mkdir()

    with pytest.raises(FileNotFoundError):
        config_loader.load_json("config/layout.json", base_dir=empty_dir)
    with pytest.raises(FileNotFoundError):
        config_loader.get_layout_config(base_dir=empty_dir)

    monkeypatch.setattr(render_orchestrator, "BASE_DIR", empty_dir)
    with pytest.raises(FileNotFoundError):
        render_orchestrator.load_json("config/layout.json")
    with pytest.raises(FileNotFoundError):
        render_orchestrator.get_layout_config()

    with pytest.raises(FileNotFoundError):
        qa_validate._load_json("config/layout.json", base_dir=empty_dir)
    with pytest.raises(FileNotFoundError):
        qa_validate.load_layout_config(base_dir=empty_dir)

    monkeypatch.setattr(config_loader, "BASE_DIR", empty_dir)
    with pytest.raises(FileNotFoundError):
        qsv_pipeline.get_layout_config()
    with pytest.raises(FileNotFoundError):
        audio_master.get_audio_config()


def test_malformed_json_raises_decode_error_across_all_callers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _write_config(tmp_path, "config/layout.json", "{invalid json")
    _write_config(tmp_path, "config/typography.json", "{invalid json")
    _write_config(tmp_path, "config/audio.json", "{invalid json")

    with pytest.raises(json.JSONDecodeError):
        config_loader.load_json("config/layout.json", base_dir=tmp_path)
    with pytest.raises(json.JSONDecodeError):
        config_loader.get_audio_config(base_dir=tmp_path)

    monkeypatch.setattr(render_orchestrator, "BASE_DIR", tmp_path)
    with pytest.raises(json.JSONDecodeError):
        render_orchestrator.load_json("config/layout.json")
    with pytest.raises(json.JSONDecodeError):
        render_orchestrator.get_typography_config()

    with pytest.raises(json.JSONDecodeError):
        qa_validate._load_json("config/layout.json", base_dir=tmp_path)
    with pytest.raises(json.JSONDecodeError):
        qa_validate.load_audio_config(base_dir=tmp_path)

    monkeypatch.setattr(config_loader, "BASE_DIR", tmp_path)
    with pytest.raises(json.JSONDecodeError):
        qsv_pipeline.get_layout_config()
    with pytest.raises(json.JSONDecodeError):
        audio_master.get_audio_config()


@pytest.mark.parametrize("payload", ["[]", '"abc"', "123", "true", "null"])
def test_non_dict_json_rejected_fail_closed_across_all_callers(
    payload: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _write_config(tmp_path, "config/layout.json", payload)
    _write_config(tmp_path, "config/typography.json", payload)
    _write_config(tmp_path, "config/audio.json", payload)

    with pytest.raises(ValueError, match="Expected JSON object in "):
        config_loader.load_json("config/layout.json", base_dir=tmp_path)

    monkeypatch.setattr(render_orchestrator, "BASE_DIR", tmp_path)
    with pytest.raises(ValueError, match="Expected JSON object in "):
        render_orchestrator.load_json("config/layout.json")
    with pytest.raises(ValueError, match="Expected JSON object in "):
        render_orchestrator.get_layout_config()

    with pytest.raises(ValueError, match="Expected JSON object in "):
        qa_validate._load_json("config/layout.json", base_dir=tmp_path)
    with pytest.raises(ValueError, match="Expected JSON object in "):
        qa_validate.load_layout_config(base_dir=tmp_path)

    monkeypatch.setattr(config_loader, "BASE_DIR", tmp_path)
    with pytest.raises(ValueError, match="Expected JSON object in "):
        qsv_pipeline.get_layout_config()
    with pytest.raises(ValueError, match="Expected JSON object in "):
        audio_master.get_audio_config()


def test_utf8_decoding_handles_multibyte_characters(tmp_path: Path) -> None:
    expected = {
        "watermark": {"text": "[ SIDE ] • oX"},
        "note": "café — naïve — 日本語",
    }
    _write_config(tmp_path, "config/typography.json", json.dumps(expected, ensure_ascii=False))

    loaded = config_loader.get_typography_config(base_dir=tmp_path)
    assert loaded == expected


def test_runtime_delegation_to_canonical_config_loader_load_json(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, Path | str | None]] = []
    sentinels: dict[str, dict[str, Any]] = {
        "config/layout.json": {"source": "spy-layout"},
        "config/typography.json": {"source": "spy-typography"},
        "config/audio.json": {"source": "spy-audio"},
    }

    def spy_load_json(rel_path: str, base_dir: Path | str | None = None) -> dict[str, Any]:
        calls.append((rel_path, base_dir))
        return sentinels[rel_path]

    monkeypatch.setattr("scripts.config_loader.load_json", spy_load_json)

    assert render_orchestrator.load_json("config/layout.json") is sentinels["config/layout.json"]
    assert render_orchestrator.get_layout_config() is sentinels["config/layout.json"]
    assert render_orchestrator.get_typography_config() is sentinels["config/typography.json"]
    assert render_orchestrator.get_audio_config() is sentinels["config/audio.json"]

    assert qa_validate._load_json("config/layout.json") is sentinels["config/layout.json"]
    assert qa_validate.load_layout_config() is sentinels["config/layout.json"]
    assert qa_validate.load_typography_config() is sentinels["config/typography.json"]
    assert qa_validate.load_audio_config() is sentinels["config/audio.json"]
    assert qa_validate.load_layout_config(base_dir=tmp_path) is sentinels["config/layout.json"]

    assert qsv_pipeline.get_layout_config() is sentinels["config/layout.json"]
    assert audio_master.get_audio_config() is sentinels["config/audio.json"]

    assert calls == [
        ("config/layout.json", render_orchestrator.BASE_DIR),
        ("config/layout.json", render_orchestrator.BASE_DIR),
        ("config/typography.json", render_orchestrator.BASE_DIR),
        ("config/audio.json", render_orchestrator.BASE_DIR),
        ("config/layout.json", qa_validate.BASE_DIR),
        ("config/layout.json", qa_validate.BASE_DIR),
        ("config/typography.json", qa_validate.BASE_DIR),
        ("config/audio.json", qa_validate.BASE_DIR),
        ("config/layout.json", tmp_path),
        ("config/layout.json", None),
        ("config/audio.json", None),
    ]


def test_dynamic_namespace_helper_delegation(monkeypatch: pytest.MonkeyPatch) -> None:
    layout_sentinel: dict[str, Any] = {"helper": "patched-layout"}
    audio_sentinel: dict[str, Any] = {"helper": "patched-audio"}
    seen: list[str] = []

    def fake_get_layout_config(base_dir: Path | str | None = None) -> dict[str, Any]:
        seen.append("get_layout_config")
        return layout_sentinel

    def fake_get_audio_config(base_dir: Path | str | None = None) -> dict[str, Any]:
        seen.append("get_audio_config")
        return audio_sentinel

    monkeypatch.setattr("scripts.config_loader.get_layout_config", fake_get_layout_config)
    monkeypatch.setattr("scripts.config_loader.get_audio_config", fake_get_audio_config)

    assert qsv_pipeline.get_layout_config() is layout_sentinel
    assert audio_master.get_audio_config() is audio_sentinel
    assert seen == ["get_layout_config", "get_audio_config"]


def test_caller_module_local_monkeypatch_compatibility(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dir_a = tmp_path / "dir_a"
    dir_b = tmp_path / "dir_b"
    _write_minimal_config_set(dir_a)
    _write_config(
        dir_b, "config/layout.json", json.dumps({"canvas": {"width": 999, "height": 999}})
    )

    with monkeypatch.context() as mp:
        mp.setattr("scripts.render_orchestrator.BASE_DIR", dir_a)
        assert render_orchestrator.load_json("config/typography.json") == {
            "watermark": {"text": "[ SIDE ] • oX"}
        }

        ro_seen: list[str] = []

        def fake_ro_load(rel_path: str) -> dict[str, Any]:
            ro_seen.append(rel_path)
            return {"patched": rel_path}

        mp.setattr("scripts.render_orchestrator.load_json", fake_ro_load)
        assert render_orchestrator.get_layout_config() == {"patched": "config/layout.json"}
        assert render_orchestrator.get_typography_config() == {"patched": "config/typography.json"}
        assert render_orchestrator.get_audio_config() == {"patched": "config/audio.json"}
        assert ro_seen == ["config/layout.json", "config/typography.json", "config/audio.json"]

    custom_typo = copy.deepcopy(config_loader.get_typography_config())
    custom_typo["watermark"]["text"] = "CUSTOM WM"
    custom_typo["watermark"]["font_size_px"] = 40
    monkeypatch.setattr("scripts.render_orchestrator.get_typography_config", lambda: custom_typo)
    resolved_typo = render_orchestrator.resolve_typography_settings()
    assert resolved_typo["watermark"]["text"] == "CUSTOM WM"
    assert resolved_typo["watermark"]["font_size_px"] == 40

    monkeypatch.setattr("scripts.qa_validate.BASE_DIR", dir_a)
    assert qa_validate.load_layout_config() == {
        "canvas": {"width": 1080, "height": 1920, "fps": 60}
    }
    assert qa_validate.load_layout_config(base_dir=dir_b) == {
        "canvas": {"width": 999, "height": 999}
    }

    monkeypatch.setattr("scripts.qa_validate._load_json", lambda rel, base_dir=None: {"qa": rel})
    assert qa_validate.load_layout_config() == {"qa": "config/layout.json"}

    custom_layout: dict[str, Any] = {
        "canvas": {"width": 1080, "height": 1920, "fps": 59.94, "pixel_format": "nv12"},
        "bands": {
            "top_blur": {"filter_type": "gblur", "blur_sigma": 8, "brightness_offset": -0.01},
            "center_sharp": {"width": 1080, "height": 1000, "y_start": 460},
        },
    }
    monkeypatch.setattr("scripts.qsv_pipeline.get_layout_config", lambda: custom_layout)
    qsv_cmd = qsv_pipeline.build_qsv_command("input.mp4", "output.mp4")
    assert "59.94" in qsv_cmd
    assert "gblur=sigma=8" in " ".join(qsv_cmd)

    custom_audio: dict[str, Any] = {
        "vocal_chain": {
            "highpass_hz": 100,
            "denoise_nr_db": 8,
            "denoise_floor_db": -45,
            "presence_eq_hz": 3200,
            "presence_eq_gain_db": 1.5,
            "deesser": {"intensity": 0.25, "max_frequency_khz": 7.5},
            "compressor": {
                "threshold_db": -16,
                "ratio": 3,
                "attack_ms": 6,
                "release_ms": 90,
                "makeup_gain_db": 2,
            },
        },
        "mastering": {
            "integrated_lufs": -16.0,
            "true_peak_limit_dbfs": -2.5,
            "lra_max": 10,
            "sample_rate_hz": 48000,
        },
        "bgm_mixing": {"baseline_level_dbfs": -20.0},
    }
    monkeypatch.setattr("scripts.audio_master.get_audio_config", lambda: custom_audio)
    filter_graph = audio_master.build_audio_filter_graph()
    assert "highpass=f=100" in filter_graph


def test_caller_specific_error_propagation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bad_dir = tmp_path / "bad_cfg"
    _write_config(bad_dir, "config/layout.json", "[]")
    _write_config(bad_dir, "config/typography.json", "[]")
    _write_config(bad_dir, "config/audio.json", "[]")

    compliance = qa_validate.verify_configuration_compliance(base_dir=bad_dir)
    assert compliance["status"] == qa_validate.STATUS_ERROR
    assert compliance["passed"] is False

    monkeypatch.setattr(qa_validate, "BASE_DIR", bad_dir)
    with pytest.raises(ValueError, match="Expected JSON object in "):
        qa_validate.evaluate_container_and_streams({"streams": [], "format": {}})

    monkeypatch.setattr(render_orchestrator, "BASE_DIR", bad_dir)
    with pytest.raises(ValueError, match="Expected JSON object in "):
        render_orchestrator.resolve_typography_settings()

    monkeypatch.setattr(config_loader, "BASE_DIR", bad_dir)
    with pytest.raises(ValueError, match="Expected JSON object in "):
        qsv_pipeline.build_qsv_command("in.mp4", "out.mp4")
    with pytest.raises(ValueError, match="Expected JSON object in "):
        audio_master.build_audio_filter_graph()


def test_direct_script_import_and_standalone_cli_from_outside_repo(tmp_path: Path) -> None:
    env = {k: v for k, v in os.environ.items() if k.upper() != "PYTHONPATH"}
    scripts_dir = str(REPO_ROOT / "scripts")

    probe_code = (
        "import sys; "
        f"sys.path.insert(0, {scripts_dir!r}); "
        "import qsv_pipeline, audio_master; "
        'assert qsv_pipeline._config_loader is sys.modules["scripts.config_loader"]; '
        'assert audio_master._config_loader is sys.modules["scripts.config_loader"]; '
        'cmd = qsv_pipeline.build_qsv_command("in.mp4", "out.mp4"); '
        "fg = audio_master.build_audio_filter_graph(); "
        'assert "h264_qsv" in cmd and "[master_out]" in fg; '
        'print("DIRECT_OK")'
    )
    direct_res = subprocess.run(
        [str(PYTHON_EXE), "-c", probe_code],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
        timeout=30,
    )
    assert direct_res.returncode == 0, direct_res.stderr
    assert "DIRECT_OK" in direct_res.stdout

    qsv_cli = subprocess.run(
        [str(PYTHON_EXE), str(REPO_ROOT / "scripts" / "qsv_pipeline.py"), "--help"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
        timeout=30,
    )
    assert qsv_cli.returncode == 0, qsv_cli.stderr
    assert "SIDE AI QSV Render Pipeline" in qsv_cli.stdout

    audio_cli = subprocess.run(
        [str(PYTHON_EXE), str(REPO_ROOT / "scripts" / "audio_master.py")],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
        timeout=30,
    )
    assert audio_cli.returncode == 0, audio_cli.stderr


def test_ssot_configs_remain_unmutated_with_frozen_invariants() -> None:
    config_paths = [
        REPO_ROOT / "config" / "layout.json",
        REPO_ROOT / "config" / "typography.json",
        REPO_ROOT / "config" / "audio.json",
    ]
    before_hashes = {p: hashlib.sha256(p.read_bytes()).hexdigest() for p in config_paths}

    layout = config_loader.get_layout_config()
    typography = config_loader.get_typography_config()
    audio = config_loader.get_audio_config()

    assert layout["canvas"]["width"] == 1080
    assert layout["canvas"]["height"] == 1920
    assert typography["watermark"]["text"] == "[ SIDE ] • oX"
    assert typography["subtitles"]["stroke_width_px"] == 0  # Mazino 2026-12-11: no black outline
    assert audio["mastering"]["sample_rate_hz"] == 48000
    assert audio["mastering"]["integrated_lufs"] == -16.0
    assert audio["mastering"]["true_peak_limit_dbfs"] == -2.5

    after_hashes = {p: hashlib.sha256(p.read_bytes()).hexdigest() for p in config_paths}
    assert after_hashes == before_hashes
