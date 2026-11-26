"""Stage 4C toolchain configuration, Python 3.12 compatibility, and boundary regression tests."""

from __future__ import annotations

import json
import sys
import tomllib
from pathlib import Path

import pytest

from scripts.audio_master import validate_bgm_asset
from scripts.intelligence.candidate_models import (
    CONCORDANCE_AUDIO_ONLY,
    SCENARIO_UNKNOWN,
    CandidateHighlight,
)
from scripts.intelligence.data_models import is_placeholder_sha256

REPO_ROOT = Path(__file__).resolve().parent.parent


def test_python_runtime_baseline_is_312() -> None:
    assert sys.version_info[:2] == (3, 12)


def test_pyproject_defines_staged_ruff_and_mypy_scope() -> None:
    pyproject_path = REPO_ROOT / "pyproject.toml"
    data = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))

    ruff_cfg = data["tool"]["ruff"]
    assert ruff_cfg["target-version"] == "py312"
    select = ruff_cfg["lint"]["select"]
    for code in ("E4", "E7", "F", "I", "B", "UP", "S110", "S112"):
        assert code in select

    mypy_cfg = data["tool"]["mypy"]
    assert mypy_cfg["python_version"] == "3.12"
    assert mypy_cfg["no_implicit_optional"] is True
    assert "scripts/audio_master.py" in mypy_cfg["files"]
    assert "tests/test_stage4c_toolchain.py" in mypy_cfg["files"]


def test_eslint_and_package_scripts_configured() -> None:
    eslint_cfg = (REPO_ROOT / "eslint.config.mjs").read_text(encoding="utf-8")
    assert "react-hooks/rules-of-hooks" in eslint_cfg
    assert "no-empty" in eslint_cfg
    assert "typescript-eslint" in eslint_cfg

    pkg = json.loads((REPO_ROOT / "package.json").read_text(encoding="utf-8"))
    scripts = pkg["scripts"]
    for name in ("lint", "typecheck", "py:format:check", "py:lint", "py:typecheck", "check"):
        assert name in scripts
    assert "electron@31.7.7" not in pkg.get("allowScripts", {})
    assert pkg.get("allowScripts", {}).get("electron@45.4.1") is True


def test_negative_path_boundary_validation(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="non-empty"):
        validate_bgm_asset("")

    missing = tmp_path / "missing.mp3"
    with pytest.raises(FileNotFoundError):
        validate_bgm_asset(str(missing))

    bad_ext = tmp_path / "notes.txt"
    bad_ext.write_text("not audio", encoding="utf-8")
    with pytest.raises(ValueError, match="Unsupported BGM"):
        validate_bgm_asset(str(bad_ext))

    assert is_placeholder_sha256("0" * 64) is True
    assert is_placeholder_sha256("f" * 64) is True
    assert is_placeholder_sha256("short") is True

    candidate = CandidateHighlight.from_dict({})
    assert candidate.concordance == CONCORDANCE_AUDIO_ONLY
    assert candidate.scenario == SCENARIO_UNKNOWN
