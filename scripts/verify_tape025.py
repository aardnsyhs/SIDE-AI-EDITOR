"""
SIDE AI VIDEO EDITOR — Tape #025 Verification and Post-Render Forensics
Extracts frames, measures geometry, generates comparison contact sheets against Tape #022 and Tape #024.
"""

import os
import sys
import json
import subprocess
from pathlib import Path

BASE_DIR = Path("D:/SIDE-AI-EDITOR")
OUT_DIR = BASE_DIR / "out"
TAPE022_F12 = OUT_DIR / "phase2c_audit/tape022_12s.png"
TAPE024_F120 = OUT_DIR / "tape024_f120.png"
TAPE025_MP4 = OUT_DIR / "Tape #025_Phase2C_TypographyCalibration.mp4"

sys.path.insert(0, str(BASE_DIR))
from scripts.forensic_investigation_addendum import (
    parse_png, write_png, crop_image, get_pixel,
    measure_glyph, find_characters, analyze_directional_shadow
)
from scripts.generate_addendum_artifacts import make_difference_image, make_overlay_image
from scripts.verify_tape024 import analyze_watermark, analyze_subtitles, analyze_blur

def main():
    print("=== TAPE #025 POST-RENDER VERIFICATION ===")

    f120_path = OUT_DIR / "tape025_f120.png"
    f300_path = OUT_DIR / "tape025_f300.png"

    # 1. Extract frames from Tape #025
    print("Extracting test frames from Tape #025...")
    cmd1 = ["ffmpeg", "-y", "-ss", "00:00:02.000", "-i", str(TAPE025_MP4), "-vframes", "1", str(f120_path)]
    subprocess.run(cmd1, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    cmd2 = ["ffmpeg", "-y", "-ss", "00:00:05.000", "-i", str(TAPE025_MP4), "-vframes", "1", str(f300_path)]
    subprocess.run(cmd2, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)

    w25, h25, r25 = parse_png(str(f120_path))
    w25_300, h25_300, r25_300 = parse_png(str(f300_path))
    w22, h22, r22 = parse_png(str(TAPE022_F12))
    w24, h24, r24 = parse_png(str(TAPE024_F120))

    # --- 1. WATERMARK MEASUREMENTS ---
    print("\n--- 1. WATERMARK MEASUREMENTS ---")
    wm25 = analyze_watermark(r25)
    print(f"Bounding Box: X{wm25['bbox_x']} (Width: {wm25['width_px']} px)")
    print(f"Bounding Box: Y{wm25['bbox_y']} (Height: {wm25['height_px']} px)")
    print(f"Center Position: {wm25['center']}")
    print(f"Core Luminance: {wm25['core_lum']} / 255")
    print(f"Shadow Samples: {wm25['shadow_samples']}")

    # --- 2. SUBTITLE MEASUREMENTS ---
    print("\n--- 2. SUBTITLE MEASUREMENTS ---")
    sub25 = analyze_subtitles(r25)
    print(f"Bounding Box: X{sub25['bbox_x']} (Width: {sub25['width_px']} px)")
    print(f"Bounding Box: Y{sub25['bbox_y']} (Height: {sub25['height_px']} px)")
    print(f"Center Position: {sub25['center']}")
    print(f"Glyph Height: {sub25['lines'][0]['glyph_height_px']} px")
    print(f"Stroke Mode: {sub25['stroke_mode_px']} px (Average: {sub25['stroke_avg_px']} px)")

    # Directional shadow around subtitle
    sh25 = analyze_directional_shadow(r25, (sub25['bbox_x'][0], sub25['bbox_x'][1]), (sub25['bbox_y'][0], sub25['bbox_y'][1]))
    print(f"Directional Shadow DR vs UL Delta: {sh25['dr_vs_ul_delta'][:8]}")
    print(f"Directional Shadow R vs L Delta:  {sh25['r_vs_l_delta'][:8]}")
    print(f"Directional Shadow D vs U Delta:  {sh25['d_vs_u_delta'][:8]}")

    # Measure MENGKUDETA glyph fill
    glyphs25 = find_characters(r25, 1540, 1585, 160, 690)
    labels = ['M', 'E', 'N', 'G', 'K', 'U', 'D', 'E', 'T', 'A']
    char_metrics = []
    tot_fill_25 = 0
    for idx, (gx1, gx2) in enumerate(glyphs25[:10]):
        lbl = labels[idx]
        m = measure_glyph(r25, gx1, gx2, 1540, 1585)
        if m:
            tot_fill_25 += m['fill_area']
            char_metrics.append({
                "char": lbl,
                "fill_area": m['fill_area'],
                "stem_width": m['avg_stem_width'],
                "box": [m['width_px'], m['height_px']],
                "outline_area": m['outline_area'],
                "outline_mode": m['outline_mode']
            })
    print(f"MENGKUDETA Total White Fill: {tot_fill_25} px (vs Tape #024: 6803 px, Tape #022: 7667 px)")

    # --- 3. BACKGROUND BLUR MEASUREMENTS ---
    print("\n--- 3. BACKGROUND BLUR MEASUREMENTS ---")
    blur25 = analyze_blur(r25, 110, 60, 970, 390)
    print(f"Top Band Mean Luminance: {blur25['mean_lum']}")
    print(f"Top Band Contrast (StdDev): {blur25['std_lum']}")
    print(f"Top Band Edge Energy: {blur25['edge_energy']}")
    print(f"Top Band Detail Variance: {blur25['detail_variance']}")

    # --- 4. GENERATING COMPARISON CONTACT SHEETS ---
    print("\n--- 4. GENERATING COMPARISON CONTACT SHEETS ---")

    # 4A. Watermark 3-Way Comparison (Ref #022, Old #024, New #025)
    cw, ch = 270, 42
    _, _, wm_ref = crop_image(r22, 405, 410, 405 + cw, 410 + ch)
    _, _, wm_old = crop_image(r24, 405, 410, 405 + cw, 410 + ch)
    _, _, wm_new = crop_image(r25, 405, 410, 405 + cw, 410 + ch)
    wm_diff = make_difference_image(wm_ref, wm_new, cw, ch)
    wm_over = make_overlay_image(wm_ref, wm_new, cw, ch)

    sep_wm = b"\x35\x35\x35" * cw
    c_wm = []
    for r in wm_ref: c_wm.append(r)
    for _ in range(4): c_wm.append(sep_wm)
    for r in wm_old: c_wm.append(r)
    for _ in range(4): c_wm.append(sep_wm)
    for r in wm_new: c_wm.append(r)
    for _ in range(4): c_wm.append(sep_wm)
    for r in wm_diff: c_wm.append(r)
    for _ in range(4): c_wm.append(sep_wm)
    for r in wm_over: c_wm.append(r)
    write_png(str(OUT_DIR / "tape025_watermark_crop.png"), cw, len(c_wm), c_wm)
    print("Saved tape025_watermark_crop.png")

    # 4B. Subtitle 3-Way Comparison ("MENGKUDETA")
    sw, sh = 550, 46
    _, _, sub_ref = crop_image(r22, 476, 1540, 476 + sw, 1540 + sh)
    _, _, sub_old = crop_image(r24, 168, 1540, 168 + sw, 1540 + sh)
    _, _, sub_new = crop_image(r25, 168, 1540, 168 + sw, 1540 + sh)
    sub_diff = make_difference_image(sub_ref, sub_new, sw, sh)
    sub_over = make_overlay_image(sub_ref, sub_new, sw, sh)

    sep_sub = b"\x35\x35\x35" * sw
    c_sub = []
    for r in sub_ref: c_sub.append(r)
    for _ in range(4): c_sub.append(sep_sub)
    for r in sub_old: c_sub.append(r)
    for _ in range(4): c_sub.append(sep_sub)
    for r in sub_new: c_sub.append(r)
    for _ in range(4): c_sub.append(sep_sub)
    for r in sub_diff: c_sub.append(r)
    for _ in range(4): c_sub.append(sep_sub)
    for r in sub_over: c_sub.append(r)
    write_png(str(OUT_DIR / "tape025_subtitle_crop.png"), sw, len(c_sub), c_sub)
    print("Saved tape025_subtitle_crop.png")

    # 4C. Full Frame Side-by-Side (Tape #022 vs Tape #025)
    sbs_rows = []
    for y in range(h25):
        sbs_rows.append(r22[y] + b"\x20\x20\x20"*4 + r25[y])
    write_png(str(OUT_DIR / "tape025_vs_tape022_sbs.png"), w22 + 4 + w25, h25, sbs_rows)
    print("Saved tape025_vs_tape022_sbs.png")

    # Save comprehensive report
    report = {
        "video": str(TAPE025_MP4),
        "watermark": wm25,
        "subtitle": sub25,
        "subtitle_directional_shadow": {
            "dr_vs_ul_delta": sh25['dr_vs_ul_delta'][:8],
            "r_vs_l_delta": sh25['r_vs_l_delta'][:8],
            "d_vs_u_delta": sh25['d_vs_u_delta'][:8]
        },
        "mengkudeta_characters": {
            "total_white_fill_px": tot_fill_25,
            "characters": char_metrics
        },
        "background_blur": blur25
    }
    with open(OUT_DIR / "tape025_verification_report.json", "w") as f:
        json.dump(report, f, indent=2)
    print("Saved tape025_verification_report.json")

if __name__ == "__main__":
    main()
