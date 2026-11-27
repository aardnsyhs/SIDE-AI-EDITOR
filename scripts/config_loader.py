"""Canonical JSON configuration loader for SIDE AI Video Editor."""

import json
from pathlib import Path
from typing import Any

BASE_DIR: Path = Path(__file__).resolve().parent.parent


def load_json(rel_path: str, base_dir: Path | str | None = None) -> dict[str, Any]:
    """Load and validate a JSON configuration object relative to BASE_DIR or base_dir."""
    root = BASE_DIR if base_dir is None else Path(base_dir)
    path = root / rel_path
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError(f"Expected JSON object in {path}")
    return data


def get_layout_config(base_dir: Path | str | None = None) -> dict[str, Any]:
    """Load config/layout.json through load_json."""
    return load_json("config/layout.json", base_dir=base_dir)


def get_typography_config(base_dir: Path | str | None = None) -> dict[str, Any]:
    """Load config/typography.json through load_json."""
    return load_json("config/typography.json", base_dir=base_dir)


def get_audio_config(base_dir: Path | str | None = None) -> dict[str, Any]:
    """Load config/audio.json through load_json."""
    return load_json("config/audio.json", base_dir=base_dir)
