"""Deterministic unit, compatibility, and ASS byte-parity tests for scripts.typography_utils."""

from __future__ import annotations

import copy
import inspect
import json
import os
import struct
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from scripts import config_loader, render_orchestrator, typography_utils

REPO_ROOT = Path(__file__).resolve().parent.parent
PYTHON_EXE = Path(sys.executable)


def _pack_ttf(tables: dict[str, bytes]) -> bytes:
    """Assemble a minimal valid SFNT container from raw OpenType tables."""
    num_tables = len(tables)
    header = struct.pack(">IHHHH", 0x00010000, num_tables, 16, 0, 0)
    offset = 12 + num_tables * 16
    records: list[bytes] = []
    chunks: list[bytes] = []
    for tag in sorted(tables):
        payload = tables[tag]
        pad_len = (-len(payload)) % 4
        padded = payload + (b"\x00" * pad_len)
        records.append(struct.pack(">4sIII", tag.encode("latin1"), 0, offset, len(payload)))
        chunks.append(padded)
        offset += len(padded)
    return header + b"".join(records) + b"".join(chunks)


def _build_synthetic_ttf(
    *,
    units_per_em: int = 1000,
    os2_span: tuple[int, int] | None = (900, 300),
    hhea_span: tuple[int, int] = (800, -200),
    advances: list[int] | None = None,
    use_range_offset_cmap: bool = False,
) -> bytes:
    """Build a synthetic TTF binary with deterministic metrics and cmap format 4."""
    head = bytearray(54)
    struct.pack_into(">H", head, 18, units_per_em)

    hmtx_advances = [500, 600, 750] if advances is None else advances
    hhea = bytearray(36)
    struct.pack_into(">hh", hhea, 4, hhea_span[0], hhea_span[1])
    struct.pack_into(">H", hhea, 34, len(hmtx_advances))

    hmtx = b"".join(struct.pack(">Hh", adv, 0) for adv in hmtx_advances)

    if use_range_offset_cmap:
        # Segment 0: 'A' (65) -> 'B' (66) via glyphIdArray [1, 2]; Segment 1: sentinel 0xFFFF.
        seg_count = 2
        end_codes = struct.pack(">2H", 66, 0xFFFF)
        start_codes = struct.pack(">2H", 65, 0xFFFF)
        id_deltas = struct.pack(">2h", 0, 1)
        # rangeOffset for seg 0 points 4 bytes forward (past both rangeOffset slots) to glyphIdArray.
        id_range_offsets = struct.pack(">2H", 4, 0)
        glyph_ids = struct.pack(">2H", 1, 2)
        subtable = (
            struct.pack(">7H", 4, 36, 0, seg_count * 2, 4, 1, 0)
            + end_codes
            + b"\x00\x00"
            + start_codes
            + id_deltas
            + id_range_offsets
            + glyph_ids
        )
    else:
        # Segment 0: 'A' (65) -> 'B' (66) via delta (-64 -> GIDs 1, 2); Segment 1: 0xFFFF.
        seg_count = 2
        subtable = (
            struct.pack(">7H", 4, 32, 0, seg_count * 2, 4, 1, 0)
            + struct.pack(">2H", 66, 0xFFFF)
            + b"\x00\x00"
            + struct.pack(">2H", 65, 0xFFFF)
            + struct.pack(">2h", -64, 1)
            + struct.pack(">2H", 0, 0)
        )

    cmap = struct.pack(">2H", 0, 1) + struct.pack(">HHI", 3, 1, 12) + subtable

    tables: dict[str, bytes] = {
        "head": bytes(head),
        "hhea": bytes(hhea),
        "hmtx": hmtx,
        "cmap": cmap,
    }
    if os2_span is not None:
        os2 = bytearray(78)
        struct.pack_into(">HH", os2, 74, os2_span[0], os2_span[1])
        tables["OS/2"] = bytes(os2)
    return _pack_ttf(tables)


def test_css_color_to_ass_conversions_and_validation() -> None:
    assert typography_utils.css_color_to_ass("#FFFFFF") == "&H00FFFFFF"
    assert typography_utils.css_color_to_ass("#112233", opacity_override=0.5) == "&H80332211"
    assert typography_utils.css_color_to_ass("rgb(255, 16, 32)") == "&H002010FF"
    assert typography_utils.css_color_to_ass("rgba(255, 255, 255, 0.90)") == "&H1AFFFFFF"
    assert typography_utils.css_color_to_ass("rgba(0, 0, 0, 0.70)") == "&H4D000000"

    with pytest.raises(ValueError, match="non-empty string"):
        typography_utils.css_color_to_ass("")
    with pytest.raises(ValueError, match="Unsupported color format"):
        typography_utils.css_color_to_ass("red")
    with pytest.raises(ValueError, match="RGB channels out of range"):
        typography_utils.css_color_to_ass("rgb(256, 0, 0)")
    with pytest.raises(ValueError, match="Opacity/alpha out of range"):
        typography_utils.css_color_to_ass("rgba(0, 0, 0, 1.5)")


def test_resolve_typography_settings_normalizes_and_rejects_invalid() -> None:
    resolved = typography_utils.resolve_typography_settings()
    assert resolved["subtitles"]["font_family"] == "Bungee Regular"
    assert resolved["subtitles"]["font_size_px"] == 54.0
    assert resolved["subtitles"]["stroke_width_px"] == 0.0
    assert resolved["subtitles"]["anchor_y"] == 1562.0
    assert resolved["watermark"]["text"] == "[ SIDE ] • oX"

    no_shadow = copy.deepcopy(typography_utils.get_typography_config())
    no_shadow["subtitles"]["shadow"]["enabled"] = False
    disabled = typography_utils.resolve_typography_settings(no_shadow)
    assert disabled["subtitles"]["shadow"]["offset_x_px"] == 0.0
    assert disabled["subtitles"]["shadow"]["color"] == "rgba(0, 0, 0, 0)"

    bad_non_dict: Any = []
    with pytest.raises(ValueError, match="JSON object"):
        typography_utils.resolve_typography_settings(bad_non_dict)
    with pytest.raises(ValueError, match="typography.subtitles"):
        typography_utils.resolve_typography_settings({"watermark": {}})


def test_resolve_font_file_path_branches(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    bungee = typography_utils.resolve_font_file_path(
        "Bungee Regular", "assets/fonts/Bungee-Regular.ttf"
    )
    assert bungee == REPO_ROOT / "assets/fonts/Bungee-Regular.ttf"

    montserrat = typography_utils.resolve_font_file_path("Montserrat", None, 700)
    assert montserrat.name == "Montserrat-Bold.ttf"

    custom_fonts = tmp_path / "assets/fonts"
    custom_fonts.mkdir(parents=True)
    fallback_ttf = custom_fonts / "MyCustomFont.ttf"
    fallback_ttf.write_bytes(_build_synthetic_ttf())

    monkeypatch.setattr(render_orchestrator, "BASE_DIR", tmp_path)
    resolved_via_ro = render_orchestrator.resolve_font_file_path("My Custom")
    assert resolved_via_ro == fallback_ttf

    with pytest.raises(FileNotFoundError):
        typography_utils.resolve_font_file_path("Bungee", "assets/fonts/missing.ttf")
    with pytest.raises(FileNotFoundError):
        typography_utils.resolve_font_file_path("UnknownFamily", None, 400)


def test_parse_ttf_cmap_format4_delta_and_range_offset(tmp_path: Path) -> None:
    delta_ttf = tmp_path / "delta.ttf"
    delta_ttf.write_bytes(_build_synthetic_ttf(use_range_offset_cmap=False))
    metrics_delta = typography_utils._read_ttf_metrics(delta_ttf)
    assert metrics_delta["char_to_gid"][ord("A")] == 1
    assert metrics_delta["char_to_gid"][ord("B")] == 2

    range_ttf = tmp_path / "range.ttf"
    range_ttf.write_bytes(_build_synthetic_ttf(use_range_offset_cmap=True))
    metrics_range = typography_utils._read_ttf_metrics(range_ttf)
    assert metrics_range["char_to_gid"][ord("A")] == 1
    assert metrics_range["char_to_gid"][ord("B")] == 2


def test_read_ttf_metrics_and_libass_scale_factor(tmp_path: Path) -> None:
    os2_ttf = tmp_path / "os2.ttf"
    os2_ttf.write_bytes(_build_synthetic_ttf(units_per_em=1000, os2_span=(1100, 400)))
    assert typography_utils.read_ttf_libass_scale_factor(os2_ttf) == pytest.approx(1.5, abs=1e-6)

    hhea_only_ttf = tmp_path / "hhea_only.ttf"
    hhea_only_ttf.write_bytes(
        _build_synthetic_ttf(units_per_em=1000, os2_span=None, hhea_span=(900, -300))
    )
    assert typography_utils.read_ttf_libass_scale_factor(hhea_only_ttf) == pytest.approx(
        1.2, abs=1e-6
    )

    bungee_path = REPO_ROOT / "assets/fonts/Bungee-Regular.ttf"
    assert typography_utils.read_ttf_libass_scale_factor(bungee_path) == pytest.approx(
        2.574, abs=1e-4
    )

    bad_sig = tmp_path / "bad_sig.ttf"
    bad_sig.write_bytes(b"NOT_A_FONT")
    with pytest.raises(ValueError, match="Invalid font file signature"):
        typography_utils._read_ttf_metrics(bad_sig)

    no_head = tmp_path / "no_head.ttf"
    no_head.write_bytes(_pack_ttf({"OS/2": b"\x00" * 78}))
    with pytest.raises(ValueError, match="missing valid head table"):
        typography_utils._read_ttf_metrics(no_head)

    zero_upem = tmp_path / "zero_upem.ttf"
    zero_upem.write_bytes(_build_synthetic_ttf(units_per_em=0))
    with pytest.raises(ValueError, match="Invalid unitsPerEm"):
        typography_utils._read_ttf_metrics(zero_upem)


def test_build_ttf_text_width_measurer(tmp_path: Path) -> None:
    synth_ttf = tmp_path / "measure.ttf"
    synth_ttf.write_bytes(_build_synthetic_ttf(units_per_em=1000, advances=[500, 600, 800]))

    measure_50 = typography_utils.build_ttf_text_width_measurer(synth_ttf, 50.0)
    # 'A' -> gid 1 (adv 600), 'B' -> gid 2 (adv 800), '?' -> gid 0 (adv 500)
    assert measure_50("AB?") == pytest.approx((600 + 800 + 500) * 50.0 / 1000.0, abs=1e-6)
    assert measure_50("") == 0.0

    no_hmtx = tmp_path / "no_hmtx.ttf"
    no_hmtx.write_bytes(_build_synthetic_ttf(advances=[]))
    with pytest.raises(ValueError, match="missing valid hmtx advance widths"):
        typography_utils.build_ttf_text_width_measurer(no_hmtx, 50.0)


def test_wrap_subtitle_lines_behavior() -> None:
    def fixed_measure(s: str) -> float:
        return float(len(s) * 10)

    assert typography_utils.wrap_subtitle_lines("   \n  ", fixed_measure, 100.0) == []
    assert typography_utils.wrap_subtitle_lines("ONE TWO\nTHREE", fixed_measure, 200.0) == [
        "ONE TWO",
        "THREE",
    ]
    assert typography_utils.wrap_subtitle_lines("ALPHA BETA GAMMA", fixed_measure, 110.0) == [
        "ALPHA BETA",
        "GAMMA",
    ]
    assert typography_utils.wrap_subtitle_lines("ABCDEFGH", fixed_measure, 30.0) == [
        "ABC",
        "DEF",
        "GH",
    ]


def test_chunk_speech_and_resolve_subtitle_cards() -> None:
    segments = [
        {"start_sec": 1.0, "end_sec": 5.0, "text": "   "},
        {"start_sec": 8.0, "end_sec": 14.0, "text": "satu dua tiga empat lima enam"},
    ]
    cards = typography_utils.chunk_speech_to_subtitle_cards(
        segments, trim_start=10.0, trim_end=15.0, fps=60
    )
    # Canonical grouping (parity): 6 words fit one card, no fixed-4 regroup.
    assert [c["text"] for c in cards] == ["SATU DUA TIGA EMPAT LIMA ENAM"]
    assert cards[0]["startFrame"] == 0
    assert cards[0]["endFrame"] == 240

    assert typography_utils.resolve_subtitle_cards({"subtitle_cards": []}, 0.0, 5.0) == []
    resolved = typography_utils.resolve_subtitle_cards(
        {
            "subtitle_cards": [
                {
                    "id": "c1",
                    "startFrame": 0,
                    "endFrame": 100,
                    "text": "first",
                    "words": [{"w": 1}],
                },
                {"id": "c2", "start_sec": 1.0, "end_sec": 2.5, "text": "second"},
                {"id": "tiny", "start_sec": 3.0, "end_sec": 3.01, "text": "skip"},
            ]
        },
        trim_start=0.0,
        trim_end=5.0,
        fps=60,
    )
    assert len(resolved) == 2
    assert resolved[0]["text"] == "FIRST"
    assert resolved[0]["words"] == [{"w": 1}]
    assert resolved[1]["startFrame"] >= resolved[0]["endFrame"]

    with pytest.raises(ValueError, match="must be a list"):
        typography_utils.resolve_subtitle_cards({"subtitle_cards": "bad"}, 0.0, 5.0)
    with pytest.raises(ValueError, match="requires startFrame/endFrame"):
        typography_utils.resolve_subtitle_cards({"subtitle_cards": [{"text": "NO TIME"}]}, 0.0, 5.0)


def test_ass_generation_byte_for_byte_parity_across_entry_points(tmp_path: Path) -> None:
    rich_cards = [
        {"id": "s1", "startFrame": 0, "endFrame": 90, "text": "HALO SEMUA GAS KEUN"},
        {"id": "s2", "startFrame": 95, "endFrame": 240, "text": "RINGGU AMA SUI DANZO LAGI NGEJAR"},
        {"id": "s3", "startFrame": 250, "endFrame": 390, "text": "SATU DUA\nTIGA EMPAT"},
        {"id": "s4", "startFrame": 400, "endFrame": 520, "text": "A" * 36},
    ]

    ass_ro = tmp_path / "ro_rich.ass"
    ass_tu = tmp_path / "tu_rich.ass"
    render_orchestrator.create_ass_subtitle_file(rich_cards, "[ SIDE ] • oX", 12.5, str(ass_ro))
    typography_utils.create_ass_subtitle_file(rich_cards, "[ SIDE ] • oX", 12.5, str(ass_tu))

    ro_bytes = ass_ro.read_bytes()
    tu_bytes = ass_tu.read_bytes()
    assert ro_bytes == tu_bytes

    text = ro_bytes.decode("utf-8")
    assert "PlayResX: 1080" in text
    assert "PlayResY: 1920" in text
    assert "{\\pos(540,428)}[ SIDE ] • oX" in text
    assert "{\\pos(540,1562)}HALO SEMUA GAS KEUN" in text
    assert "\\blur" not in text


def test_compatibility_wrappers_signatures_and_monkeypatching(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    exported_names = [
        "css_color_to_ass",
        "resolve_typography_settings",
        "resolve_font_file_path",
        "_parse_ttf_cmap_format4",
        "_read_ttf_metrics",
        "read_ttf_libass_scale_factor",
        "build_ttf_text_width_measurer",
        "wrap_subtitle_lines",
        "chunk_speech_to_subtitle_cards",
        "resolve_subtitle_cards",
        "create_ass_subtitle_file",
    ]
    for name in exported_names:
        ro_sig = inspect.signature(getattr(render_orchestrator, name))
        tu_sig = inspect.signature(getattr(typography_utils, name))
        assert list(ro_sig.parameters) == list(tu_sig.parameters)
        assert [p.default for p in ro_sig.parameters.values()] == [
            p.default for p in tu_sig.parameters.values()
        ]

    with monkeypatch.context() as mp:
        custom_ro = copy.deepcopy(typography_utils.get_typography_config())
        custom_ro["watermark"]["text"] = "[ RO-PATCH ]"
        mp.setattr("scripts.render_orchestrator.get_typography_config", lambda: custom_ro)
        assert (
            render_orchestrator.resolve_typography_settings()["watermark"]["text"] == "[ RO-PATCH ]"
        )
        assert render_orchestrator.build_remotion_props("base.mp4", 3.0, [])["watermarkText"] == (
            "[ RO-PATCH ]"
        )

        ro_ass = tmp_path / "ro_patch.ass"
        render_orchestrator.create_ass_subtitle_file([], None, 2.0, str(ro_ass))
        assert "{\\pos(540,428)}[ RO-PATCH ]" in ro_ass.read_text(encoding="utf-8")

    with monkeypatch.context() as mp:
        custom_tu = copy.deepcopy(typography_utils.get_typography_config())
        custom_tu["watermark"]["text"] = "[ TU-PATCH ]"
        mp.setattr("scripts.typography_utils.get_typography_config", lambda: custom_tu)
        tu_ass = tmp_path / "tu_patch.ass"
        typography_utils.create_ass_subtitle_file([], None, 2.0, str(tu_ass))
        assert "{\\pos(540,428)}[ TU-PATCH ]" in tu_ass.read_text(encoding="utf-8")

    seen: list[str] = []
    real_load = config_loader.load_json

    def spy_load(rel_path: str, base_dir: Path | str | None = None) -> dict[str, Any]:
        seen.append(rel_path)
        return real_load(rel_path, base_dir=base_dir)

    monkeypatch.setattr("scripts.config_loader.load_json", spy_load)
    typography_utils.get_layout_config()
    typography_utils.get_typography_config()
    assert seen == ["config/layout.json", "config/typography.json"]


def test_direct_import_of_typography_utils_outside_repo_root(tmp_path: Path) -> None:
    env = {k: v for k, v in os.environ.items() if k.upper() != "PYTHONPATH"}
    probe = (
        "import sys; "
        f"sys.path.insert(0, {str(REPO_ROOT / 'scripts')!r}); "
        "import typography_utils; "
        'assert typography_utils._config_loader is sys.modules["scripts.config_loader"]; '
        'assert typography_utils.resolve_typography_settings()["watermark"]["text"] == "[ SIDE ] • oX"; '
        'print("TU_DIRECT_OK")'
    )
    res = subprocess.run(
        [str(PYTHON_EXE), "-c", probe],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
        timeout=30,
    )
    assert res.returncode == 0, res.stderr
    assert "TU_DIRECT_OK" in res.stdout


def test_legacy_caller_helper_monkeypatch_dispatch_through_render_orchestrator(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    wrap_calls: list[str] = []

    def fake_wrap(text: str, _fn: Any, _max_w: float) -> list[str]:
        wrap_calls.append(text)
        return ["WRAPPED-BY-RO"]

    with monkeypatch.context() as mp:
        mp.setattr("scripts.render_orchestrator.wrap_subtitle_lines", fake_wrap)
        ass_wrap = tmp_path / "ro_wrap.ass"
        render_orchestrator.create_ass_subtitle_file(
            [{"id": "s1", "startFrame": 0, "endFrame": 30, "text": "ORIGINAL LINE"}],
            "[ SIDE ] • oX",
            2.0,
            str(ass_wrap),
        )
        assert wrap_calls == ["ORIGINAL LINE"]
        assert "WRAPPED-BY-RO" in ass_wrap.read_text(encoding="utf-8")

    with monkeypatch.context() as mp:
        layout = copy.deepcopy(render_orchestrator.get_layout_config())
        layout["canvas"]["width"] = 720
        mp.setattr("scripts.render_orchestrator.get_layout_config", lambda: layout)

        font_hits: list[str] = []
        orig_font = render_orchestrator.resolve_font_file_path

        def spy_font(
            font_family: str, font_file_rel: str | None = None, font_weight: int = 400
        ) -> Path:
            font_hits.append(font_family)
            return orig_font(font_family, font_file_rel, font_weight)

        mp.setattr("scripts.render_orchestrator.resolve_font_file_path", spy_font)
        mp.setattr("scripts.render_orchestrator.read_ttf_libass_scale_factor", lambda _p: 2.0)
        mp.setattr(
            "scripts.render_orchestrator.build_ttf_text_width_measurer",
            lambda _p, _sz: lambda _s: 10.0,
        )

        ass_helpers = tmp_path / "ro_helpers.ass"
        render_orchestrator.create_ass_subtitle_file(
            [{"id": "s2", "startFrame": 0, "endFrame": 30, "text": "HI"}],
            "[W]",
            1.0,
            str(ass_helpers),
        )
        helpers_txt = ass_helpers.read_text(encoding="utf-8")
        assert "PlayResX: 720" in helpers_txt
        assert font_hits == ["Bungee Regular", "Montserrat"]
        assert "Style: Subtitle,Bungee Regular,108," in helpers_txt

    with monkeypatch.context() as mp:
        color_hits: list[str] = []
        orig_color = render_orchestrator.css_color_to_ass

        def spy_color(color_str: str, opacity_override: float | None = None) -> str:
            color_hits.append(color_str)
            return orig_color(color_str, opacity_override=opacity_override)

        mp.setattr("scripts.render_orchestrator.css_color_to_ass", spy_color)
        render_orchestrator.resolve_typography_settings()
        assert "#FFFFFF" in color_hits
        assert "#000000" in color_hits

    with monkeypatch.context() as mp:
        mp.setattr(
            "scripts.render_orchestrator.chunk_speech_to_subtitle_cards",
            lambda _segs, _ts, _te, fps=60: [
                {"id": "sub-x", "startFrame": 0, "endFrame": fps, "text": "CHUNKED-RO"}
            ],
        )
        cards = render_orchestrator.resolve_subtitle_cards(
            {"speech_segments": [{"start_sec": 0.0, "end_sec": 1.0, "text": "abc"}]},
            0.0,
            2.0,
            fps=60,
        )
        assert cards == [{"id": "sub-x", "startFrame": 0, "endFrame": 60, "text": "CHUNKED-RO"}]

    with monkeypatch.context() as mp:
        synth_metrics = {
            "units_per_em": 1000,
            "libass_scale_factor": 3.5,
            "advances": [500],
            "char_to_gid": {},
        }
        mp.setattr("scripts.render_orchestrator._read_ttf_metrics", lambda _p: synth_metrics)
        bungee = REPO_ROOT / "assets/fonts/Bungee-Regular.ttf"
        assert render_orchestrator.read_ttf_libass_scale_factor(bungee) == 3.5
        assert render_orchestrator.build_ttf_text_width_measurer(bungee, 20.0)("AB") == 20.0

    with monkeypatch.context() as mp:
        cmap_hits: list[int] = []

        def spy_cmap(_cmap: bytes, off: int) -> dict[int, int]:
            cmap_hits.append(off)
            return {65: 1}

        mp.setattr("scripts.render_orchestrator._parse_ttf_cmap_format4", spy_cmap)
        synth_ttf = tmp_path / "ro_cmap.ttf"
        synth_ttf.write_bytes(_build_synthetic_ttf())
        metrics = render_orchestrator._read_ttf_metrics(synth_ttf)
        assert len(cmap_hits) == 1
        assert metrics["char_to_gid"] == {65: 1}

    with monkeypatch.context() as mp:
        cl_seen: list[str] = []
        real_load = config_loader.load_json

        def spy_cl(rel_path: str, base_dir: Path | str | None = None) -> dict[str, Any]:
            cl_seen.append(rel_path)
            return real_load(rel_path, base_dir=base_dir)

        mp.setattr("scripts.config_loader.load_json", spy_cl)
        render_orchestrator.create_ass_subtitle_file([], None, 1.0, str(tmp_path / "ro_cl.ass"))
        assert cl_seen == ["config/layout.json", "config/typography.json"]


def test_recurring_toolchain_gates_include_typography_utils_and_tests() -> None:
    pkg = json.loads((REPO_ROOT / "package.json").read_text(encoding="utf-8"))
    for key in ("py:format:check", "py:lint"):
        cmd = pkg["scripts"][key]
        assert "scripts/typography_utils.py" in cmd
        assert "tests/test_typography_utils.py" in cmd

    pyproject = (REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8")
    assert '"scripts/typography_utils.py"' in pyproject
    assert '"tests/test_typography_utils.py"' in pyproject
