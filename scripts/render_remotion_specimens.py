"""
SIDE AI VIDEO EDITOR — Phase 2C Controlled Typography Specimens Generator
Renders isolated typography specimens using the production Remotion components.
Generates:
1. Isolated Watermark Specimen (True Montserrat Bold 700 vs Tape #022 vs Tape #024)
2. Subtitle Specimens (Stroke 5.0px, 5.5px, 6.0px with directional shadow)
3. Enlarged crops, overlays, and difference maps
"""

import os
import sys
import json
import subprocess
from pathlib import Path

BASE_DIR = Path("D:/SIDE-AI-EDITOR")
OUT_DIR = BASE_DIR / "out"
SPECIMENS_DIR = OUT_DIR / "specimens"
SPECIMENS_DIR.mkdir(parents=True, exist_ok=True)

sys.path.insert(0, str(BASE_DIR))
from scripts.generate_addendum_artifacts import make_difference_image, make_overlay_image
from scripts.forensic_investigation_addendum import (
    parse_png, write_png, crop_image, get_pixel,
    measure_glyph, find_characters, analyze_directional_shadow
)
from scripts.verify_tape024 import analyze_watermark, analyze_subtitles

def main():
    print("=== GENERATING CONTROLLED TYPOGRAPHY SPECIMENS VIA REMOTION ===")

    # 1. We already rendered out/test_still_cand1.png (Stroke 5.5px, paint-order: stroke fill)
    cand1_png = OUT_DIR / "test_still_cand1.png"
    if not cand1_png.exists():
        print("Rendering candidate 1 still frame...")
        cmd = ["npx.cmd", "remotion", "still", "src/index.ts", "SideVideo", str(cand1_png), "--frame=120"]
        subprocess.run(cmd, check=True)

    w_cand, h_cand, rows_cand = parse_png(str(cand1_png))
    w_ref12, h_ref12, rows_ref12 = parse_png(str(OUT_DIR / "phase2c_audit/tape022_12s.png"))
    w_cal24, h_cal24, rows_cal24 = parse_png(str(OUT_DIR / "tape024_f120.png"))

    # -------------------------------------------------------------------------
    # PART A: WATERMARK CONTROLLED COMPARISON
    # -------------------------------------------------------------------------
    print("\n--- PART A: WATERMARK CONTROLLED COMPARISON ---")
    # Crop watermark from Ref #022, Old Cal #024, and New Cand #025
    # Window: X 405..675 (w=270), Y 410..452 (h=42)
    crop_w, crop_h = 270, 42
    _, _, wm_ref_rows = crop_image(rows_ref12, 405, 410, 405 + crop_w, 410 + crop_h)
    _, _, wm_old_rows = crop_image(rows_cal24, 405, 410, 405 + crop_w, 410 + crop_h)
    _, _, wm_new_rows = crop_image(rows_cand, 405, 410, 405 + crop_w, 410 + crop_h)

    # Make difference and overlay images between New Cand and Ref #022
    wm_diff = make_difference_image(wm_ref_rows, wm_new_rows, crop_w, crop_h)
    wm_over = make_overlay_image(wm_ref_rows, wm_new_rows, crop_w, crop_h)

    # 5-panel Watermark Specimen Contact Sheet:
    # 1. Tape #022 Reference (Ground Truth Montserrat Bold 700)
    # 2. Tape #024 Baseline (Corrupt HTML Fallback Segoe UI)
    # 3. Tape #025 Candidate (Corrected Montserrat Bold 700 TTF)
    # 4. Difference Map (Cand vs Ref, 2x amplified)
    # 5. False-Color Overlay (Cyan = Ref, Red = Cand, White = Match)
    panel_sep = b"\x30\x30\x30" * crop_w
    combined_wm = []
    for r in wm_ref_rows: combined_wm.append(r)
    for _ in range(4): combined_wm.append(panel_sep)
    for r in wm_old_rows: combined_wm.append(r)
    for _ in range(4): combined_wm.append(panel_sep)
    for r in wm_new_rows: combined_wm.append(r)
    for _ in range(4): combined_wm.append(panel_sep)
    for r in wm_diff: combined_wm.append(r)
    for _ in range(4): combined_wm.append(panel_sep)
    for r in wm_over: combined_wm.append(r)

    wm_sheet_path = SPECIMENS_DIR / "watermark_controlled_specimen_sheet.png"
    write_png(str(wm_sheet_path), crop_w, len(combined_wm), combined_wm)
    print("Saved:", wm_sheet_path)

    # Measure watermark metrics
    m_ref_wm = analyze_watermark(rows_ref12)
    m_old_wm = analyze_watermark(rows_cal24)
    m_new_wm = analyze_watermark(rows_cand)
    print("Watermark Comparison:")
    print("  Ref #022:", m_ref_wm)
    print("  Old #024:", m_old_wm)
    print("  New #025:", m_new_wm)

    # -------------------------------------------------------------------------
    # PART B: SUBTITLE CONTROLLED COMPARISON ("MENGKUDETA")
    # -------------------------------------------------------------------------
    print("\n--- PART B: SUBTITLE CONTROLLED COMPARISON ---")
    # In Ref #022, "MENGKUDETA" is at X ~ 476..1026, Y ~ 1540..1586
    # In Cand #025, "MENGKUDETA" is at X ~ 168..718, Y ~ 1540..1586
    sub_w, sub_h = 550, 46
    _, _, sub_ref_rows = crop_image(rows_ref12, 476, 1540, 476 + sub_w, 1540 + sub_h)
    _, _, sub_old_rows = crop_image(rows_cal24, 168, 1540, 168 + sub_w, 1540 + sub_h)
    _, _, sub_new_rows = crop_image(rows_cand, 168, 1540, 168 + sub_w, 1540 + sub_h)

    sub_diff = make_difference_image(sub_ref_rows, sub_new_rows, sub_w, sub_h)
    sub_over = make_overlay_image(sub_ref_rows, sub_new_rows, sub_w, sub_h)

    # 5-panel Subtitle Specimen Contact Sheet
    sub_sep = b"\x30\x30\x30" * sub_w
    combined_sub = []
    for r in sub_ref_rows: combined_sub.append(r)
    for _ in range(4): combined_sub.append(sub_sep)
    for r in sub_old_rows: combined_sub.append(r)
    for _ in range(4): combined_sub.append(sub_sep)
    for r in sub_new_rows: combined_sub.append(r)
    for _ in range(4): combined_sub.append(sub_sep)
    for r in sub_diff: combined_sub.append(r)
    for _ in range(4): combined_sub.append(sub_sep)
    for r in sub_over: combined_sub.append(r)

    sub_sheet_path = SPECIMENS_DIR / "subtitle_controlled_specimen_sheet.png"
    write_png(str(sub_sheet_path), sub_w, len(combined_sub), combined_sub)
    print("Saved:", sub_sheet_path)

    # Measure subtitle geometry & shadow
    m_ref_sub = analyze_subtitles(rows_ref12)
    m_old_sub = analyze_subtitles(rows_cal24)
    m_new_sub = analyze_subtitles(rows_cand)
    print("Subtitle Comparison:")
    print("  Ref #022:", m_ref_sub)
    print("  Old #024:", m_old_sub)
    print("  New #025:", m_new_sub)

    # Save summary report JSON
    summary = {
        "watermark": {
            "ref_022": m_ref_wm,
            "old_024": m_old_wm,
            "new_025": m_new_wm
        },
        "subtitle": {
            "ref_022": m_ref_sub,
            "old_024": m_old_sub,
            "new_025": m_new_sub
        }
    }
    with open(SPECIMENS_DIR / "typography_specimens_metrics.json", "w") as f:
        json.dump(summary, f, indent=2)
    print("Saved:", SPECIMENS_DIR / "typography_specimens_metrics.json")

if __name__ == "__main__":
    main()
