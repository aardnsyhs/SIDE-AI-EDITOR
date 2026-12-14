"""First-postable-clip regressions (2026-12-14 export evidence).

Gate 5 measured width 202 / center_x 495.5 and gate 6 failed on HUD
contamination at t=42.758 while the render itself was correct:
watermark glyphs 410-668 (259px, center 539), subtitle glyphs
x147-932 pitch 64.5. These tests pin the glyph-component detectors
(pass correct, fail broken), garble-word preparation, hook kinetic
ASS with no outline, and the SFX/camera/flash-tint event plan.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from scripts.qa_validate import analyze_frame_pixels, verify_rendered_pixel_compliance  # noqa: E402
from scripts.render_orchestrator import (  # noqa: E402
    build_ass_filter_arg,
    build_audio_master_command,
    build_hook_kinetic_plan,
    create_ass_subtitle_file,
    plan_render_events,
    prepare_subtitle_cards_for_render,
)

WM_GLYPHS = [(410, 419), (439, 458), (468, 473), (483, 506), (515, 534),
             (554, 563), (586, 596), (617, 638), (644, 668)]


def _frame(wm_shift=0, wm=True, sub_x0=250, sub_h=38, leg_blob=True,
           subtitle=True):
    img = np.zeros((1920, 1080, 3), dtype=np.uint8)
    # Bright blurred bands (the background that fooled the old detector)
    # with enough texture for the background edge-energy check.
    yy, xx = np.mgrid[0:1920, 0:1080]
    texture = ((xx // 24 + yy // 24) % 2) * 14
    img[:460] = (196 + texture[:460])[:, :, None]
    img[460:1460] = (70 + texture[460:1460])[:, :, None]
    img[1460:] = (150 + texture[1460:])[:, :, None]
    if wm:
        for x0, x1 in WM_GLYPHS:
            img[413:447, x0 + wm_shift:x1 + wm_shift + 1] = 250
    if leg_blob:
        img[1501:1647, 20:77] = 255  # bright leg/shoe blob, 57x146
    if subtitle:
        x = sub_x0
        for _ in range(14):
            img[1543:1543 + sub_h, x:x + 28] = 255
            x += 42
    # Pillow round-trip pins the fixture to real raster bytes.
    rows_img = Image.fromarray(img)
    arr = np.asarray(rows_img)
    return [arr[y].tobytes() for y in range(1920)]


def test_gate5_gate6_pass_correct_frame_with_hud_blob():
    result = analyze_frame_pixels(_frame(), 1080, 1920, True)
    wm = result["measurements"]["watermark"]
    sub = result["measurements"]["subtitle"]
    assert (wm["width_px"], wm["height_px"], wm["center"]) == (259, 34, [539.0, 429.5])
    assert wm["component_count"] == 9
    assert result["watermark_passed"] is True
    assert sub["block_bounds"]["x"] == [250, 823]
    assert sub["rejected_contamination_count"] >= 1
    assert result["subtitle_passed"] is True


def test_gate5_fails_shifted_or_missing_watermark():
    shifted = analyze_frame_pixels(_frame(wm_shift=40), 1080, 1920, True)
    assert shifted["checks"]["watermark_center_x_valid"] is False
    assert shifted["watermark_passed"] is False
    missing = analyze_frame_pixels(_frame(wm=False), 1080, 1920, True)
    assert missing["measurements"]["watermark"]["width_px"] == 0
    assert missing["watermark_passed"] is False


def test_gate6_fails_overflowing_or_oversized_subtitle():
    overflow = analyze_frame_pixels(_frame(sub_x0=24), 1080, 1920, True)
    assert overflow["checks"]["subtitle_horizontal_safe_bounds"] is False
    assert overflow["subtitle_passed"] is False
    oversized = analyze_frame_pixels(_frame(sub_h=64), 1080, 1920, True)
    assert oversized["subtitle_passed"] is False
    absent = analyze_frame_pixels(_frame(subtitle=False), 1080, 1920, True)
    assert absent["checks"]["subtitle_present_as_expected"] is False
    leak = analyze_frame_pixels(_frame(), 1080, 1920, False)
    assert leak["checks"]["subtitle_absent_as_expected"] is False


def _card(words, text=None, **extra):
    return {
        "id": "c1", "text": text or " ".join(words),
        "words": [{"word": w, "start_sec": i * 0.5, "end_sec": i * 0.5 + 0.4}
                  for i, w in enumerate(words)],
        **extra,
    }


def test_garble_words_never_display():
    cards = [_card("jadi apa gue tanpa flibi aja".split()),
             _card("gan ceng kodanya kaset pergi".split())]
    out, report = prepare_subtitle_cards_for_render(
        cards, context_text="GUE GANTENG, TAPI GAK BOLEH FLIP?")
    assert [c["text"] for c in out] == [
        "jadi apa gue tanpa Flip aja", "ganteng pergi"]
    reasons = {(c["original"], c["reason"]) for c in report["corrections"]}
    assert ("flibi", "known_garble_context") in reasons
    assert ("kodanya", "known_garble_drop") in reasons
    assert ("kaset", "known_garble_drop") in reasons


def test_garble_without_context_drops_never_invents():
    out, _ = prepare_subtitle_cards_for_render(
        [_card("halo ceng flibi dunia".split())])
    assert out[0]["text"] == "halo dunia"


def test_edited_text_and_proper_noun_override():
    card = _card(["bonar", "flibi", "pergi"],
                 word_edits={"1": {"text": "lompat", "original": "flibi"}})
    card["words"][0]["confidence"] = 0.1  # correction still wins over drop
    out, report = prepare_subtitle_cards_for_render(
        [card], proper_noun_corrections=[{"asli": "bonar", "koreksi": "Bonar"}],
        context_text="boleh flip")
    assert out[0]["text"] == "Bonar lompat pergi"
    assert report["dropped"] == 0
    # Empty edit removes the word; per-word edited_text beats garble map.
    card2 = _card(["halo", "kaset"])
    card2["words"][1]["edited_text"] = ""
    out2, _ = prepare_subtitle_cards_for_render([card2])
    assert out2[0]["text"] == "halo"


def test_hook_ass_kinetic_no_outline_soft_shadow(tmp_path):
    ass = tmp_path / "hook.ass"
    plan = create_ass_subtitle_file(
        [{"id": "s", "startFrame": 0, "endFrame": 60, "text": "HALO DUNIA"}],
        "[ SIDE ] • oX", 2.0, str(ass),
        hook_text="GUE GANTENG, TAPI GAK BOLEH FLIP?", hook_duration_sec=1.5)
    text = ass.read_text(encoding="utf-8")
    styles = {line.split(",")[0].removeprefix("Style: "): line.split(",")
              for line in text.splitlines() if line.startswith("Style: ")}
    hook, sub = styles["Hook"], styles["Subtitle"]
    assert hook[16] == "0"               # Outline
    assert hook[5] == "&HFF000000"       # transparent outline colour
    assert hook[6] == sub[6] and hook[17] == sub[17]  # subtitle shadow
    events = [line for line in text.splitlines() if ",Hook,," in line]
    assert len(events) == 6              # per-word kinetic events
    assert all(r"\bord0" in e and r"\move(" in e and r"\t(0,96," in e
               for e in events)
    assert plan["outline"] is False and plan["enabled"] is True
    assert [w["start_sec"] for w in plan["words"]] == [0, .09, .18, .27, .36, .45]
    assert all("x" in w and "y" in w for w in plan["words"])


def test_hook_animation_disableable_keeps_no_outline(tmp_path):
    ass = tmp_path / "hook2.ass"
    plan = create_ass_subtitle_file(
        [], "[ SIDE ] • oX", 2.0, str(ass), hook_text="KENAPA DIA KABUR?",
        hook_duration_sec=1.5, subtitle_style={"hook_animation": False})
    text = ass.read_text(encoding="utf-8")
    assert plan["enabled"] is False
    assert r"\move(" not in text
    hook = [line for line in text.splitlines() if line.startswith("Style: Hook,")][0]
    assert hook.split(",")[16] == "0"
    assert build_hook_kinetic_plan("A B", 1.5)["words"][1]["start_sec"] == 0.09


def test_event_plan_variety_markers_and_flags():
    plan = plan_render_events(
        {}, 44.0, 1.5, [5, 12, 20, 28, 36],
        {"explicit_emphasis_times_sec": [40]},
        [{"kind": "tint", "at_sec": 10, "duration_sec": 0.5,
          "color": "#7dff8a", "opacity": 0.28}])
    kinds = [e["kind"] for e in plan["sfx_events"]]
    assert kinds[0] == "whoosh" and len(set(kinds)) >= 3
    assert all(e["peak_dbfs"] >= -22 for e in plan["sfx_events"])
    assert [m["kind"] for m in plan["camera_markers"]][:2] == ["punch_in", "punch_out"]
    assert all(m["fake_cut"] is False for m in plan["camera_markers"])
    assert {m["kind"] for m in plan["flash_tint_markers"]} == {"flash", "tint"}
    off = plan_render_events(
        {"sfx_enabled": False, "camera_enabled": False,
         "flash_enabled": False, "tint_enabled": False},
        44.0, 1.5, [5, 12], {}, [{"kind": "tint", "at_sec": 3}])
    assert off["sfx_events"] == [] and off["camera_markers"] == []
    assert off["flash_tint_markers"] == [] and off["reference_events"] == []


def test_sfx_bus_gain_in_audio_command():
    cmd = build_audio_master_command(
        "in.mp4", 0.0, 10.0, "out.aac",
        sfx_times_sec=[{"time_sec": 1.5, "kind": "whoosh"}], lead_in_sec=1.5)
    graph = cmd[cmd.index("-filter_complex") + 1]
    assert "volume=1.7" in graph and "alimiter=limit=0.35" in graph


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg required")
def test_synthetic_render_passes_pixel_gates(tmp_path):
    ass = tmp_path / "synth.ass"
    create_ass_subtitle_file(
        [{"id": "s", "startFrame": 30, "endFrame": 150,
          "text": "HALO DUNIA INI",
          "words": [{"word": w, "start_sec": 0.5 + i * 0.5,
                     "end_sec": 0.9 + i * 0.5}
                    for i, w in enumerate("HALO DUNIA INI".split())]}],
        "[ SIDE ] • oX", 4.0, str(ass),
        hook_text="KENAPA DIA KABUR?", hook_duration_sec=1.5)
    video = tmp_path / "synth.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi",
         "-i", "color=c=0x7a8a99:s=1080x1920:r=60:d=5.5",
         "-vf", build_ass_filter_arg(str(ass)), "-c:v", "libx264", "-preset", "ultrafast",
         "-pix_fmt", "yuv420p", str(video)],
        check=True, timeout=180)
    result = verify_rendered_pixel_compliance(
        str(video), duration_sec=5.5, fps=60.0, hook_duration_sec=1.5,
        subtitle_cards=[{"start_sec": 0.5, "end_sec": 2.5,
                         "text": "HALO DUNIA INI"}])
    assert result["checks"]["watermark_width_valid"] is True
    assert result["checks"]["watermark_center_x_valid"] is True
    sub_checks = {k: v for k, v in result["checks"].items()
                  if k.startswith("subtitle_")}
    assert all(sub_checks.values()), sub_checks
