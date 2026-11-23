"""
SIDE AI VIDEO EDITOR — Phase 2C Typography Forensic Audit Script
Exhaustive analysis of:
1. Subtitle Glyph Fill / Visual Weight (stem thickness, fill area, outline area, ratio)
2. Subtitle Directional Shadow (offset X, offset Y, blur, opacity, color profile)
3. Watermark Font & Weight (stem thickness, shape, fallback vs true Montserrat)
"""

import os
import sys
import json
import struct
import zlib
import math
from pathlib import Path

BASE_DIR = Path("D:/SIDE-AI-EDITOR")
OUT_DIR = BASE_DIR / "out"

def parse_png(path):
    with open(path, "rb") as f:
        sig = f.read(8)
        if sig != b"\x89PNG\r\n\x1a\n": raise ValueError(f"{path} not PNG")
        idat = []
        width = height = None
        while True:
            lb = f.read(4)
            if not lb: break
            length = struct.unpack(">I", lb)[0]
            t = f.read(4)
            d = f.read(length)
            f.read(4)
            if t == b"IHDR": width, height = struct.unpack(">II", d[:8])
            elif t == b"IDAT": idat.append(d)
            elif t == b"IEND": break
    raw = zlib.decompress(b"".join(idat))
    stride = width * 3
    rows = []
    off = 0
    prev = bytearray(stride)
    for y in range(height):
        filt = raw[off]; off += 1
        r = bytearray(raw[off:off+stride]); off += stride
        if filt == 0: recon = r
        elif filt == 1:
            recon = bytearray(stride)
            for i in range(stride): recon[i] = (r[i] + (recon[i-3] if i>=3 else 0)) & 0xFF
        elif filt == 2:
            recon = bytearray(stride)
            for i in range(stride): recon[i] = (r[i] + prev[i]) & 0xFF
        elif filt == 3:
            recon = bytearray(stride)
            for i in range(stride): recon[i] = (r[i] + (((recon[i-3] if i>=3 else 0) + prev[i]) >> 1)) & 0xFF
        elif filt == 4:
            recon = bytearray(stride)
            for i in range(stride):
                a = recon[i-3] if i>=3 else 0
                b = prev[i]
                c = prev[i-3] if i>=3 else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                recon[i] = (r[i] + pr) & 0xFF
        else: recon = r
        prev = recon
        rows.append(bytes(recon))
    return width, height, rows

def write_png(path, width, height, rows):
    raw = bytearray()
    for r in rows:
        raw.append(0)
        raw.extend(r)
    compressed = zlib.compress(bytes(raw), 6)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        ihdr_data = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
        f.write(struct.pack(">I", 13) + b"IHDR" + ihdr_data + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr_data) & 0xffffffff))
        f.write(struct.pack(">I", len(compressed)) + b"IDAT" + compressed + struct.pack(">I", zlib.crc32(b"IDAT" + compressed) & 0xffffffff))
        f.write(struct.pack(">I", 0) + b"IEND" + struct.pack(">I", zlib.crc32(b"IEND") & 0xffffffff))

def crop_image(rows, x1, y1, x2, y2):
    new_h = y2 - y1
    new_w = x2 - x1
    new_rows = []
    for y in range(y1, y2):
        row = rows[y]
        new_row = row[x1*3:x2*3]
        new_rows.append(new_row)
    return new_w, new_h, new_rows

def get_pixel(rows, x, y):
    h = len(rows)
    w = len(rows[0]) // 3
    if x < 0 or x >= w or y < 0 or y >= h:
        return 0, 0, 0, 0.0
    idx = x * 3
    r = rows[y][idx]
    g = rows[y][idx+1]
    b = rows[y][idx+2]
    lum = 0.299*r + 0.587*g + 0.114*b
    return r, g, b, lum

def find_characters(rows, y_start, y_end, x_start, x_end, lum_thresh=180):
    # Segment white glyphs by column projection
    w = len(rows[0]) // 3
    col_counts = []
    for x in range(x_start, x_end):
        cnt = 0
        for y in range(y_start, y_end):
            _, _, _, lum = get_pixel(rows, x, y)
            if lum > lum_thresh:
                cnt += 1
        col_counts.append(cnt)
    
    # Identify glyph intervals
    glyphs = []
    in_glyph = False
    gx_start = 0
    for idx, c in enumerate(col_counts):
        cur_x = x_start + idx
        if c > 0:
            if not in_glyph:
                in_glyph = True
                gx_start = cur_x
        else:
            if in_glyph:
                in_glyph = False
                if (cur_x - gx_start) >= 4: # at least 4 px wide
                    glyphs.append((gx_start, cur_x - 1))
    if in_glyph:
        glyphs.append((gx_start, x_end - 1))
    return glyphs

def measure_glyph(rows, gx1, gx2, y_start, y_end, lum_thresh=180, outline_thresh=50):
    white_pts = set()
    outline_pts = set()
    all_pts = []
    
    for y in range(y_start, y_end):
        for x in range(gx1 - 8, gx2 + 9):
            r, g, b, lum = get_pixel(rows, x, y)
            if lum >= lum_thresh and r >= 170 and g >= 170 and b >= 170:
                white_pts.add((x, y))
            elif lum <= outline_thresh:
                outline_pts.add((x, y))

    if not white_pts:
        return None
    
    min_x = min(p[0] for p in white_pts)
    max_x = max(p[0] for p in white_pts)
    min_y = min(p[1] for p in white_pts)
    max_y = max(p[1] for p in white_pts)
    
    w_px = max_x - min_x + 1
    h_px = max_y - min_y + 1
    fill_area = len(white_pts)
    box_area = w_px * h_px
    coverage_ratio = fill_area / box_area if box_area > 0 else 0
    
    # True black outline immediately adjacent to white fill (within 6px)
    connected_outline = set()
    for (wx, wy) in white_pts:
        for dy in range(-6, 7):
            for dx in range(-6, 7):
                nx, ny = wx + dx, wy + dy
                if (nx, ny) in outline_pts:
                    connected_outline.add((nx, ny))
                    
    outline_area = len(connected_outline)
    interior_to_outline_ratio = fill_area / outline_area if outline_area > 0 else 0
    
    # Measure horizontal stem widths along mid-horizontal lines
    mid_y = (min_y + max_y) // 2
    stem_widths = []
    for test_y in [min_y + h_px // 4, mid_y, min_y + 3 * h_px // 4]:
        # count contiguous white segments on this line
        cur_w = 0
        for x in range(min_x, max_x + 1):
            if (x, test_y) in white_pts:
                cur_w += 1
            else:
                if cur_w > 0:
                    stem_widths.append(cur_w)
                    cur_w = 0
        if cur_w > 0:
            stem_widths.append(cur_w)

    avg_stem = sum(stem_widths) / len(stem_widths) if stem_widths else 0
    
    # Outline thickness: measure from white edge to black edge
    outline_thicknesses = []
    for (wx, wy) in white_pts:
        # left outline
        if (wx - 1, wy) not in white_pts:
            k = 1
            while (wx - k, wy) in connected_outline and k < 15:
                k += 1
            if k > 1:
                outline_thicknesses.append(k - 1)
        # right outline
        if (wx + 1, wy) not in white_pts:
            k = 1
            while (wx + k, wy) in connected_outline and k < 15:
                k += 1
            if k > 1:
                outline_thicknesses.append(k - 1)
        # top outline
        if (wx, wy - 1) not in white_pts:
            k = 1
            while (wx, wy - k) in connected_outline and k < 15:
                k += 1
            if k > 1:
                outline_thicknesses.append(k - 1)
        # bottom outline
        if (wx, wy + 1) not in white_pts:
            k = 1
            while (wx, wy + k) in connected_outline and k < 15:
                k += 1
            if k > 1:
                outline_thicknesses.append(k - 1)

    mode_outline = max(set(outline_thicknesses), key=outline_thicknesses.count) if outline_thicknesses else 0
    avg_outline = sum(outline_thicknesses) / len(outline_thicknesses) if outline_thicknesses else 0

    return {
        "bbox_x": [min_x, max_x],
        "bbox_y": [min_y, max_y],
        "width_px": w_px,
        "height_px": h_px,
        "fill_area": fill_area,
        "box_area": box_area,
        "coverage_ratio": round(coverage_ratio, 4),
        "outline_area": outline_area,
        "fill_to_outline_ratio": round(interior_to_outline_ratio, 4),
        "stem_widths": stem_widths,
        "avg_stem_width": round(avg_stem, 2),
        "outline_mode": mode_outline,
        "outline_avg": round(avg_outline, 2)
    }

def analyze_directional_shadow(rows, sub_bbox_x, sub_bbox_y, outline_thresh=50):
    # Scan outward from black outline in 8 directions to quantify shadow
    x1, x2 = sub_bbox_x
    y1, y2 = sub_bbox_y
    
    # 1. Identify all border outline pixels (outermost black pixels)
    black_border_pts = []
    for y in range(y1 - 6, y2 + 7):
        for x in range(x1 - 6, x2 + 7):
            _, _, _, lum = get_pixel(rows, x, y)
            if lum <= outline_thresh:
                # check if it touches non-black
                is_border = False
                for dx, dy in [(-1, 0), (1, 0), (0, -1), (0, 1)]:
                    _, _, _, n_lum = get_pixel(rows, x + dx, y + dy)
                    if n_lum > outline_thresh:
                        is_border = True
                        break
                if is_border:
                    black_border_pts.append((x, y))

    # 2. Measure luminance profile in 4 directional quadrants:
    # +X (Right), -X (Left), +Y (Down), -Y (Up), and (+X, +Y) (Bottom-Right)
    distances = range(1, 26)
    quadrants = {
        "right": (1, 0),
        "left": (-1, 0),
        "down": (0, 1),
        "up": (0, -1),
        "down_right": (1, 1),
        "up_left": (-1, -1),
        "down_left": (-1, 1),
        "up_right": (1, -1)
    }
    
    profiles = {q: [0.0]*len(distances) for q in quadrants}
    counts = {q: [0]*len(distances) for q in quadrants}

    for (bx, by) in black_border_pts:
        for q_name, (dx, dy) in quadrants.items():
            for idx, dist in enumerate(distances):
                sx = bx + dx * dist
                sy = by + dy * dist
                _, _, _, lum = get_pixel(rows, sx, sy)
                profiles[q_name][idx] += lum
                counts[q_name][idx] += 1

    avg_profiles = {}
    for q_name in quadrants:
        avg_profiles[q_name] = [
            round(profiles[q_name][i] / counts[q_name][i], 2) if counts[q_name][i] > 0 else 0
            for i in range(len(distances))
        ]

    # Calculate Asymmetry Index: (Down-Right darkness vs Up-Left darkness)
    # Lower luminance means darker shadow
    dr_lum = avg_profiles["down_right"][:10]
    ul_lum = avg_profiles["up_left"][:10]
    r_lum = avg_profiles["right"][:10]
    l_lum = avg_profiles["left"][:10]
    d_lum = avg_profiles["down"][:10]
    u_lum = avg_profiles["up"][:10]
    
    return {
        "profiles": avg_profiles,
        "sample_points": len(black_border_pts),
        "dr_vs_ul_delta": [round(ul_lum[i] - dr_lum[i], 2) for i in range(len(dr_lum))],
        "r_vs_l_delta": [round(l_lum[i] - r_lum[i], 2) for i in range(len(r_lum))],
        "d_vs_u_delta": [round(u_lum[i] - d_lum[i], 2) for i in range(len(d_lum))],
    }

def main():
    print("=== STARTING EXHAUSTIVE TYPOGRAPHY FORENSIC AUDIT ===")
    
    # 1. Load Reference Tape #022 and Output Tape #024
    ref12_w, ref12_h, ref12_rows = parse_png(str(OUT_DIR / "phase2c_audit/tape022_12s.png"))
    cal24_w, cal24_h, cal24_rows = parse_png(str(OUT_DIR / "tape024_f120.png"))
    
    # Also load Tape #024 Frame 300
    cal24_300_w, cal24_300_h, cal24_300_rows = parse_png(str(OUT_DIR / "tape024_f300.png"))

    print(f"Loaded Reference (12s): {ref12_w}x{ref12_h}")
    print(f"Loaded Calibration (F120): {cal24_w}x{cal24_h}")

    # =========================================================================
    # PART 1: SUBTITLE GLYPH FILL & VISUAL WEIGHT ("MENGKUDETA")
    # =========================================================================
    print("\n--- PART 1: SUBTITLE GLYPH FILL & VISUAL WEIGHT ---")
    
    # In Tape #022, "MENGKUDETA" is located at X ~ 500..1015, Y ~ 1540..1580
    # Let's segment glyphs for MENGKUDETA in Reference Tape #022
    ref_glyphs_x = find_characters(ref12_rows, 1540, 1585, 480, 1025)
    print(f"Ref Tape #022 MENGKUDETA found {len(ref_glyphs_x)} glyph intervals: {ref_glyphs_x}")

    # In Tape #024, "MENGKUDETA" is at X ~ 170..680, Y ~ 1540..1580
    cal_glyphs_x = find_characters(cal24_rows, 1540, 1585, 160, 690)
    print(f"Cal Tape #024 MENGKUDETA found {len(cal_glyphs_x)} glyph intervals: {cal_glyphs_x}")

    char_names = ["M", "E", "N", "G", "K", "U", "D", "E", "T", "A"]
    
    ref_char_metrics = {}
    cal_char_metrics = {}

    for idx, name in enumerate(char_names):
        if idx < len(ref_glyphs_x):
            gx1, gx2 = ref_glyphs_x[idx]
            ref_char_metrics[f"{name}_{idx}"] = measure_glyph(ref12_rows, gx1, gx2, 1540, 1585)
        if idx < len(cal_glyphs_x):
            cgx1, cgx2 = cal_glyphs_x[idx]
            cal_char_metrics[f"{name}_{idx}"] = measure_glyph(cal24_rows, cgx1, cgx2, 1540, 1585)

    print("\nPer-Character Measurement Comparison (Tape #022 Ref vs Tape #024 Cal):")
    comparison_summary = []
    
    tot_ref_fill = 0
    tot_cal_fill = 0
    tot_ref_outline = 0
    tot_cal_outline = 0
    
    for idx, name in enumerate(char_names):
        key = f"{name}_{idx}"
        rm = ref_char_metrics.get(key)
        cm = cal_char_metrics.get(key)
        if rm and cm:
            tot_ref_fill += rm["fill_area"]
            tot_cal_fill += cm["fill_area"]
            tot_ref_outline += rm["outline_area"]
            tot_cal_outline += cm["outline_area"]
            
            fill_diff_pct = ((cm["fill_area"] - rm["fill_area"]) / rm["fill_area"]) * 100
            stem_diff = cm["avg_stem_width"] - rm["avg_stem_width"]
            
            print(f"  [{name}]:")
            print(f"    Ref #022 -> Fill: {rm['fill_area']}px, Box: {rm['width_px']}x{rm['height_px']}, Coverage: {rm['coverage_ratio']:.3f}, Stem: {rm['avg_stem_width']}px, Outline: {rm['outline_area']}px (Mode {rm['outline_mode']}px)")
            print(f"    Cal #024 -> Fill: {cm['fill_area']}px, Box: {cm['width_px']}x{cm['height_px']}, Coverage: {cm['coverage_ratio']:.3f}, Stem: {cm['avg_stem_width']}px, Outline: {cm['outline_area']}px (Mode {cm['outline_mode']}px)")
            print(f"    Delta    -> Fill Area: {fill_diff_pct:+.1f}%, Stem Width: {stem_diff:+.2f}px, Fill/Outline Ratio: Ref {rm['fill_to_outline_ratio']} vs Cal {cm['fill_to_outline_ratio']}")
            
            comparison_summary.append({
                "char": name,
                "ref_fill": rm["fill_area"],
                "cal_fill": cm["fill_area"],
                "fill_delta_pct": round(fill_diff_pct, 1),
                "ref_stem_width": rm["avg_stem_width"],
                "cal_stem_width": cm["avg_stem_width"],
                "stem_delta_px": round(stem_diff, 2),
                "ref_outline_area": rm["outline_area"],
                "cal_outline_area": cm["outline_area"],
                "ref_fill_outline_ratio": rm["fill_to_outline_ratio"],
                "cal_fill_outline_ratio": cm["fill_to_outline_ratio"],
                "ref_box": [rm["width_px"], rm["height_px"]],
                "cal_box": [cm["width_px"], cm["height_px"]]
            })

    total_fill_delta_pct = ((tot_cal_fill - tot_ref_fill) / tot_ref_fill) * 100
    print(f"\nAGGREGATE WORD 'MENGKUDETA':")
    print(f"  Total White Fill Area: Ref #022 = {tot_ref_fill}px | Cal #024 = {tot_cal_fill}px (Delta: {total_fill_delta_pct:+.1f}%)")
    print(f"  Total Black Outline Area: Ref #022 = {tot_ref_outline}px | Cal #024 = {tot_cal_outline}px")
    print(f"  Aggregate Fill-to-Outline Ratio: Ref #022 = {tot_ref_fill/tot_ref_outline:.3f} | Cal #024 = {tot_cal_fill/tot_cal_outline:.3f}")

    # =========================================================================
    # PART 2: DIRECTIONAL SHADOW ANALYSIS
    # =========================================================================
    print("\n--- PART 2: DIRECTIONAL SHADOW ANALYSIS ---")
    
    # In Tape #022, measure shadow around the subtitle line at Y ~ 1540..1580
    ref_sub_bbox_x = (min(ref_glyphs_x[0][0], 100), max(ref_glyphs_x[-1][1], 1000))
    ref_shadow = analyze_directional_shadow(ref12_rows, (480, 1020), (1540, 1585))
    
    cal_shadow = analyze_directional_shadow(cal24_rows, (160, 690), (1540, 1585))

    print(f"Tape #022 Border Pixels Sampled: {ref_shadow['sample_points']}")
    print("Tape #022 Luminance Profile (Distance 1px to 10px from Black Outline):")
    for q in ["right", "left", "down", "up", "down_right", "up_left"]:
        print(f"  Direction {q:10s}: {ref_shadow['profiles'][q][:10]}")

    print("\nTape #022 Asymmetry (Contrasting Opposite Directions):")
    print(f"  Down-Right vs Up-Left Delta: {ref_shadow['dr_vs_ul_delta']}")
    print(f"  Right vs Left Delta:         {ref_shadow['r_vs_l_delta']}")
    print(f"  Down vs Up Delta:            {ref_shadow['d_vs_u_delta']}")

    print("\nTape #024 Luminance Profile (Distance 1px to 10px from Black Outline):")
    for q in ["down_right", "up_left", "right", "left"]:
        print(f"  Direction {q:10s}: {cal_shadow['profiles'][q][:10]}")
    print(f"Tape #024 Down-Right vs Up-Left Delta: {cal_shadow['dr_vs_ul_delta']}")

    # =========================================================================
    # PART 3: WATERMARK FORENSICS ('[ SIDE ] • oX')
    # =========================================================================
    print("\n--- PART 3: WATERMARK FORENSICS ---")
    
    # Segment watermark characters in Tape #022 and Tape #024
    ref_wm_x = find_characters(ref12_rows, 410, 450, 410, 670, lum_thresh=180)
    cal_wm_x = find_characters(cal24_rows, 410, 450, 410, 670, lum_thresh=180)
    print(f"Ref #022 Watermark glyph intervals ({len(ref_wm_x)}): {ref_wm_x}")
    print(f"Cal #024 Watermark glyph intervals ({len(cal_wm_x)}): {cal_wm_x}")

    # Inspect glyphs for '[', 'S', 'I', 'D', 'E', ']', '•', 'o', 'X'
    wm_labels = ["[", "S", "I", "D", "E", "]", "dot", "o", "X"]
    wm_comparison = []

    for idx, label in enumerate(wm_labels):
        rm = measure_glyph(ref12_rows, ref_wm_x[idx][0], ref_wm_x[idx][1], 410, 450, lum_thresh=170) if idx < len(ref_wm_x) else None
        cm = measure_glyph(cal24_rows, cal_wm_x[idx][0], cal_wm_x[idx][1], 410, 450, lum_thresh=170) if idx < len(cal_wm_x) else None
        if rm and cm:
            fill_delta = cm["fill_area"] - rm["fill_area"]
            stem_delta = cm["avg_stem_width"] - rm["avg_stem_width"]
            print(f"  Watermark Glyph [{label}]:")
            print(f"    Ref #022 -> BBox: {rm['width_px']}x{rm['height_px']}, Fill: {rm['fill_area']}px, Stem: {rm['avg_stem_width']}px")
            print(f"    Cal #024 -> BBox: {cm['width_px']}x{cm['height_px']}, Fill: {cm['fill_area']}px, Stem: {cm['avg_stem_width']}px")
            print(f"    Delta    -> Fill: {fill_delta:+d}px, Stem: {stem_delta:+.2f}px")
            wm_comparison.append({
                "glyph": label,
                "ref_bbox": [rm["width_px"], rm["height_px"]],
                "cal_bbox": [cm["width_px"], cm["height_px"]],
                "ref_fill": rm["fill_area"],
                "cal_fill": cm["fill_area"],
                "fill_delta": fill_delta,
                "ref_stem": rm["avg_stem_width"],
                "cal_stem": cm["avg_stem_width"],
                "stem_delta": round(stem_delta, 2)
            })

    # =========================================================================
    # PART 4: SAVE EVIDENCE ARTIFACTS & CONTACT SHEETS
    # =========================================================================
    print("\n--- PART 4: GENERATING EVIDENCE ARTIFACTS ---")
    
    # 1. Isolated "MENGKUDETA" crop contact sheet
    # Ref crop: X 470..1025, Y 1535..1590
    ref_m_w, ref_m_h, ref_m_rows = crop_image(ref12_rows, 470, 1535, 1025, 1590)
    # Cal crop: X 150..705, Y 1535..1590
    cal_m_w, cal_m_h, cal_m_rows = crop_image(cal24_rows, 150, 1535, 705, 1590)
    
    # Stack vertically with a 10px separator
    max_w = max(ref_m_w, cal_m_w)
    sep_row = b"\x80\x80\x80" * max_w
    combined_rows = []
    
    # Ref rows padded
    for r in ref_m_rows:
        pad = b"\x00\x00\x00" * (max_w - ref_m_w)
        combined_rows.append(r + pad)
    for _ in range(8):
        combined_rows.append(sep_row)
    for r in cal_m_rows:
        pad = b"\x00\x00\x00" * (max_w - cal_m_w)
        combined_rows.append(r + pad)
        
    write_png(str(OUT_DIR / "addendum_sub_mengkudeta_compare.png"), max_w, len(combined_rows), combined_rows)
    print("Saved addendum_sub_mengkudeta_compare.png")

    # 2. Watermark Comparison Crop
    ref_wm_crop_w, ref_wm_crop_h, ref_wm_crop_rows = crop_image(ref12_rows, 400, 410, 680, 455)
    cal_wm_crop_w, cal_wm_crop_h, cal_wm_crop_rows = crop_image(cal24_rows, 400, 410, 680, 455)
    
    wm_comb_rows = []
    for r in ref_wm_crop_rows:
        wm_comb_rows.append(r)
    for _ in range(6):
        wm_comb_rows.append(b"\x80\x80\x80" * ref_wm_crop_w)
    for r in cal_wm_crop_rows:
        wm_comb_rows.append(r)
    write_png(str(OUT_DIR / "addendum_watermark_compare.png"), ref_wm_crop_w, len(wm_comb_rows), wm_comb_rows)
    print("Saved addendum_watermark_compare.png")

    # Save full JSON report
    report = {
        "word_mengkudeta": {
            "total_ref_fill": tot_ref_fill,
            "total_cal_fill": tot_cal_fill,
            "total_fill_delta_pct": round(total_fill_delta_pct, 2),
            "total_ref_outline": tot_ref_outline,
            "total_cal_outline": tot_cal_outline,
            "ref_fill_to_outline_ratio": round(tot_ref_fill/tot_ref_outline, 3),
            "cal_fill_to_outline_ratio": round(tot_cal_fill/tot_cal_outline, 3),
            "characters": comparison_summary
        },
        "directional_shadow": {
            "ref_asymmetry_dr_vs_ul": ref_shadow["dr_vs_ul_delta"],
            "ref_asymmetry_r_vs_l": ref_shadow["r_vs_l_delta"],
            "ref_asymmetry_d_vs_u": ref_shadow["d_vs_u_delta"],
            "cal_asymmetry_dr_vs_ul": cal_shadow["dr_vs_ul_delta"],
            "ref_profiles": {k: v[:12] for k, v in ref_shadow["profiles"].items()},
            "cal_profiles": {k: v[:12] for k, v in cal_shadow["profiles"].items()}
        },
        "watermark": {
            "characters": wm_comparison
        }
    }
    
    with open(OUT_DIR / "addendum_typography_forensics.json", "w") as f:
        json.dump(report, f, indent=2)
    print("Saved addendum_typography_forensics.json")

if __name__ == '__main__':
    main()
