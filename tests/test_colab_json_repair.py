"""Unit tests for Qwen JSON repair helper and notebook Cell 6 sync (B3)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from worker.colab_pipeline import repair_and_parse_qwen_json


def test_repair_missing_comma_between_fields() -> None:
    raw = """{
  "kategori_utama": "seru",
  "skor": {"lucu": 1.0, "seru": 8.0, "romantis": 0.0},
  "layak_render": true,
  "ringkasan_visual": "Aksi kejar-kejaran malam",
  "hud_verbatim": ["$500"]
  "hud_events": ["HUD_MONEY_TRANSFER"],
  "proper_noun_corrections": []
}"""
    parsed, out_raw = repair_and_parse_qwen_json(raw)
    assert parsed["kategori_utama"] == "seru"
    assert parsed["hud_events"] == ["HUD_MONEY_TRANSFER"]
    assert out_raw == raw


def test_repair_trailing_comma() -> None:
    raw = """{
  "kategori_utama": "lucu",
  "skor": {"lucu": 7.5, "seru": 2.0, "romantis": 0.0,},
  "layak_render": true,
  "ringkasan_visual": "Ngobrol santai",
  "hud_verbatim": [],
  "hud_events": [],
  "proper_noun_corrections": [],
}"""
    parsed, _ = repair_and_parse_qwen_json(raw)
    assert parsed["kategori_utama"] == "lucu"
    assert parsed["skor"]["lucu"] == 7.5


def test_repair_uses_retry_fn_when_regex_insufficient() -> None:
    calls: list[str] = []

    def fake_retry(bad: str) -> str:
        calls.append(bad)
        return '{"kategori_utama": "netral", "skor": {"lucu": 0, "seru": 0, "romantis": 0}, "layak_render": false, "ringkasan_visual": "ok", "hud_verbatim": [], "hud_events": [], "proper_noun_corrections": []}'

    parsed, final_raw = repair_and_parse_qwen_json("not json at all", retry_fn=fake_retry)
    assert len(calls) == 1
    assert parsed["kategori_utama"] == "netral"
    assert "netral" in final_raw


def test_repair_garbage_still_raises() -> None:
    with pytest.raises((ValueError, json.JSONDecodeError)):
        repair_and_parse_qwen_json("completely broken output")

    with pytest.raises((ValueError, json.JSONDecodeError)):
        repair_and_parse_qwen_json("still broken", retry_fn=lambda _b: "also garbage {{{")


def test_notebook_cell6_synced_with_repair() -> None:
    nb = json.loads(Path("worker/SIDE-AI-EDITOR-Colab-v2.ipynb").read_text(encoding="utf-8"))
    cell5_src = "".join(nb["cells"][5]["source"])
    cell6_src = "".join(nb["cells"][6]["source"])
    # Generation cap is the shared 640 constant on the main call and
    # the JSON repair retry, with no repetition penalty on structured
    # JSON output, mirrored in the pipeline module.
    assert "max_new_tokens=QWEN_MAX_NEW_TOKENS" in cell5_src
    assert "max_new_tokens=1200" not in cell5_src
    assert "repetition_penalty=" not in cell5_src
    assert "repair_and_parse_qwen_json" in cell6_src
    assert "max_new_tokens=QWEN_MAX_NEW_TOKENS" in cell6_src
    assert "max_new_tokens=1200" not in cell6_src
    assert "repetition_penalty=" not in cell6_src
    pipeline_src = Path("worker/colab_pipeline.py").read_text(encoding="utf-8")
    assert "QWEN_MAX_NEW_TOKENS = 640" in pipeline_src
    assert pipeline_src.count("max_new_tokens=QWEN_MAX_NEW_TOKENS") >= 2
    assert "max_new_tokens=1200" not in pipeline_src
    assert "repetition_penalty=" not in pipeline_src
