"""
SIDE AI VIDEO EDITOR — Phase 2C Typography and Combined Renders & Diagnostics
Executes Remotion renders for baseline and candidates, measures execution times,
extracts key frames, runs forensic analysis, and generates comparison contact sheets.
"""

import os
import sys
import time
import json
import subprocess
import struct
import zlib
import math
from pathlib import Path

BASE_DIR = Path("D:/SIDE-AI-EDITOR")
OUT_DIR = BASE_DIR / "out/phase2c_audit/calibration_tests"
OUT_DIR.mkdir(parents=True, exist_ok=True)

TAPE022_FRAME_12S = BASE_DIR / "out/phase2c_audit/tape022_12s.png"
TAPE022_FRAME_20S = BASE_DIR / "out/phase2c_audit/tape022_20s.png"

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

def stack_vertical(image_list):
    max_w = max(img[0] for img in image_list)
    total_h = sum(img[1] for img in image_list)
    out_rows = []
    for w, h, rows in image_list:
        for r in rows:
            if w < max_w:
                pad = b"\x00\x00\x00" * (max_w - w)
                out_rows.append(r + pad)
            else:
                out_rows.append(r[:max_w*3])
    return max_w, total_h, out_rows

def stack_horizontal(image_list):
    min_h = min(img[1] for img in image_list)
    total_w = sum(img[0] for img in image_list)
    out_rows = []
    for y in range(min_h):
        line = bytearray()
        for w, h, rows in image_list:
            line.extend(rows[y][:w*3])
        out_rows.append(bytes(line))
    return total_w, min_h, out_rows

def analyze_watermark_pixels(rows):
    wm_pixels = {}
    for y in range(405, 455):
        row = rows[y]
        for x in range(350, 730):
            idx = x * 3
            r, g, b = row[idx], row[idx+1], row[idx+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            if lum > 185 and abs(r-g) < 20 and abs(g-b) < 20:
                wm_pixels[(x, y)] = (r, g, b, lum)
    if not wm_pixels:
        return {"error": "no watermark detected"}
    xs = [pt[0] for pt in wm_pixels.keys()]
    ys = [pt[1] for pt in wm_pixels.keys()]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    w_px = max_x - min_x + 1
    h_px = max_y - min_y + 1
    cx = (min_x + max_x) / 2.0
    cy = (min_y + max_y) / 2.0
    
    # Shadow check
    shadow_count = 0
    h_img = len(rows)
    w_img = len(rows[0]) // 3
    for (x, y) in wm_pixels.keys():
        sy, sx = y + 2, x + 2
        if sy < h_img and sx < w_img:
            idx = sx * 3
            r, g, b = rows[sy][idx], rows[sy][idx+1], rows[sy][idx+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            if lum < 60: shadow_count += 1
            
    avg_lum = sum(p[3] for p in wm_pixels.values()) / len(wm_pixels)
    return {
        "bbox_x": [min_x, max_x],
        "bbox_y": [min_y, max_y],
        "width_px": w_px,
        "height_px": h_px,
        "center": [round(cx, 1), round(cy, 1)],
        "core_lum": round(avg_lum, 1),
        "shadow_samples": shadow_count
    }

def analyze_subtitle_pixels(rows):
    sub_fill = {}
    sub_stroke = {}
    for y in range(1470, 1680):
        row = rows[y]
        for x in range(50, 1030):
            idx = x * 3
            r, g, b = row[idx], row[idx+1], row[idx+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            if lum > 180 and r > 180 and g > 180:
                sub_fill[(x, y)] = (r, g, b, lum)
            elif lum < 35:
                sub_stroke[(x, y)] = (r, g, b, lum)
    if not sub_fill:
        return {"error": "no subtitle fill detected"}
    xs = [pt[0] for pt in sub_fill.keys()]
    ys = [pt[1] for pt in sub_fill.keys()]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    w_px = max_x - min_x + 1
    h_px = max_y - min_y + 1
    cx = (min_x + max_x) / 2.0
    cy = (min_y + max_y) / 2.0
    
    # Line slices
    y_counts = [sum(1 for (px, py) in sub_fill.keys() if py == y) for y in range(min_y, max_y + 1)]
    threshold = max(y_counts) * 0.25
    line_slices = []
    in_line = False
    start_y = 0
    for idx, count in enumerate(y_counts):
        cur_y = min_y + idx
        if count > threshold:
            if not in_line:
                in_line = True
                start_y = cur_y
        else:
            if in_line:
                in_line = False
                line_slices.append((start_y, cur_y - 1, cur_y - start_y))
    if in_line:
        line_slices.append((start_y, max_y, max_y - start_y + 1))
        
    # Stroke thickness
    stroke_thicknesses = []
    for (fx, fy) in sub_fill.keys():
        if (fx - 1, fy) not in sub_fill:
            k = 1
            while (fx - k, fy) in sub_stroke and k < 25: k += 1
            if k > 1: stroke_thicknesses.append(k - 1)
        if (fx + 1, fy) not in sub_fill:
            k = 1
            while (fx + k, fy) in sub_stroke and k < 25: k += 1
            if k > 1: stroke_thicknesses.append(k - 1)
            
    mode_stroke = max(set(stroke_thicknesses), key=stroke_thicknesses.count) if stroke_thicknesses else 0
    avg_stroke = sum(stroke_thicknesses) / len(stroke_thicknesses) if stroke_thicknesses else 0
    
    lines_info = [{"y_range": [ly1, ly2], "glyph_height_px": lh, "center_y": (ly1+ly2)/2} for (ly1, ly2, lh) in line_slices]
    return {
        "bbox_x": [min_x, max_x],
        "bbox_y": [min_y, max_y],
        "width_px": w_px,
        "height_px": h_px,
        "center": [round(cx, 1), round(cy, 1)],
        "line_count": len(line_slices),
        "lines": lines_info,
        "stroke_avg_px": round(avg_stroke, 2),
        "stroke_mode_px": mode_stroke
    }

def main():
    print("=== EXECUTING REMOTION TYPOGRAPHY & COMBINED RENDERS ===")
    
    # Compositions to render (frames 0 to 330: 5.5 seconds)
    variants = [
        ("baseline", "SideVideo", "render_baseline.mp4"),
        ("typo_candA", "SideVideo-Calib-Typo-CandidateA", "render_typo_candidateA.mp4"),
        ("typo_candB", "SideVideo-Calib-Typo-CandidateB", "render_typo_candidateB.mp4"),
        ("combined_boxblur", "SideVideo-Calib-Combined-BoxBlur", "render_combined_boxblur.mp4"),
        ("combined_gblur", "SideVideo-Calib-Combined-GBlur", "render_combined_gblur.mp4"),
    ]
    
    render_stats = {}
    
    for label, comp_id, mp4_name in variants:
        mp4_path = OUT_DIR / mp4_name
        print(f"\n--- Rendering {comp_id} -> {mp4_name} ---")
        cmd = [
            "npx.cmd", "remotion", "render",
            "src/index.ts", comp_id,
            str(mp4_path),
            "--frames=0-330"
        ]
        t0 = time.perf_counter()
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, shell=True)
        t_render = time.perf_counter() - t0
        
        if res.returncode != 0:
            print(f"Error rendering {comp_id}: {res.stderr[:400]}")
            continue
            
        print(f"Rendered in {t_render:.2f}s ({mp4_path.stat().st_size / 1024:.1f} KB)")
        
        # Extract Frame 120 (02.00s: single-line sub) and Frame 300 (05.00s: two-line sub)
        f120_path = OUT_DIR / f"{label}_f120.png"
        f300_path = OUT_DIR / f"{label}_f300.png"
        
        subprocess.run(["ffmpeg", "-y", "-ss", "00:00:02.000", "-i", str(mp4_path), "-vframes", "1", str(f120_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["ffmpeg", "-y", "-ss", "00:00:05.000", "-i", str(mp4_path), "-vframes", "1", str(f300_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        
        # Analyze Frame 120 (Watermark + Single-line Subtitle)
        _, _, rows120 = parse_png(str(f120_path))
        wm_data = analyze_watermark_pixels(rows120)
        sub1_data = analyze_subtitle_pixels(rows120)
        
        # Analyze Frame 300 (Two-line Subtitle)
        _, _, rows300 = parse_png(str(f300_path))
        sub2_data = analyze_subtitle_pixels(rows300)
        
        render_stats[label] = {
            "comp_id": comp_id,
            "mp4": str(mp4_path),
            "render_time_s": round(t_render, 2),
            "frame120": str(f120_path),
            "frame300": str(f300_path),
            "watermark": wm_data,
            "subtitle_single": sub1_data,
            "subtitle_two_line": sub2_data
        }
        
        print(f"  Watermark: bbox {wm_data.get('width_px')}x{wm_data.get('height_px')} | lum: {wm_data.get('core_lum')} | shadows: {wm_data.get('shadow_samples')}")
        print(f"  Sub Single: height {sub1_data.get('lines', [{}])[0].get('glyph_height_px')} px | stroke avg: {sub1_data.get('stroke_avg_px')} (mode {sub1_data.get('stroke_mode_px')})")
        print(f"  Sub Two-Line: count {sub2_data.get('line_count')} lines | stroke mode: {sub2_data.get('stroke_mode_px')}")

    # Build Comparison Contact Sheets
    print("\n--- Generating Visual Contact Sheets ---")
    
    # 1. Watermark Contact Sheet
    # Compare: Tape #022 Reference vs Baseline vs Candidate A vs Candidate B
    _, _, ref_rows = parse_png(str(TAPE022_FRAME_12S))
    ref_wm_w, ref_wm_h, ref_wm_crop = crop_image(ref_rows, 350, 405, 730, 455)
    
    _, _, base_rows = parse_png(str(OUT_DIR / "baseline_f120.png"))
    base_wm_w, base_wm_h, base_wm_crop = crop_image(base_rows, 350, 405, 730, 455)
    
    _, _, a_rows = parse_png(str(OUT_DIR / "typo_candA_f120.png"))
    a_wm_w, a_wm_h, a_wm_crop = crop_image(a_rows, 350, 405, 730, 455)
    
    _, _, b_rows = parse_png(str(OUT_DIR / "typo_candB_f120.png"))
    b_wm_w, b_wm_h, b_wm_crop = crop_image(b_rows, 350, 405, 730, 455)
    
    wm_stack = [
        (ref_wm_w, ref_wm_h, ref_wm_crop),
        (base_wm_w, base_wm_h, base_wm_crop),
        (a_wm_w, a_wm_h, a_wm_crop),
        (b_wm_w, b_wm_h, b_wm_crop)
    ]
    swm_w, swm_h, swm_rows = stack_vertical(wm_stack)
    write_png(str(OUT_DIR / "crop_watermark_comparison.png"), swm_w, swm_h, swm_rows)
    print("Saved crop_watermark_comparison.png")
    
    # 2. Single-line Subtitle Contact Sheet (Y: 1510 to 1615, X: 100 to 980)
    ref_sub1_w, ref_sub1_h, ref_sub1_crop = crop_image(ref_rows, 100, 1510, 980, 1615)
    base_sub1_w, base_sub1_h, base_sub1_crop = crop_image(base_rows, 100, 1510, 980, 1615)
    a_sub1_w, a_sub1_h, a_sub1_crop = crop_image(a_rows, 100, 1510, 980, 1615)
    b_sub1_w, b_sub1_h, b_sub1_crop = crop_image(b_rows, 100, 1510, 980, 1615)
    
    sub1_stack = [
        (ref_sub1_w, ref_sub1_h, ref_sub1_crop),
        (base_sub1_w, base_sub1_h, base_sub1_crop),
        (a_sub1_w, a_sub1_h, a_sub1_crop),
        (b_sub1_w, b_sub1_h, b_sub1_crop)
    ]
    ss1_w, ss1_h, ss1_rows = stack_vertical(sub1_stack)
    write_png(str(OUT_DIR / "crop_single_line_subtitle_comparison.png"), ss1_w, ss1_h, ss1_rows)
    print("Saved crop_single_line_subtitle_comparison.png")
    
    # 3. Two-line Subtitle Contact Sheet (Y: 1485 to 1640, X: 150 to 930)
    _, _, ref20_rows = parse_png(str(TAPE022_FRAME_20S))
    ref_sub2_w, ref_sub2_h, ref_sub2_crop = crop_image(ref20_rows, 150, 1485, 930, 1640)
    
    _, _, base300_rows = parse_png(str(OUT_DIR / "baseline_f300.png"))
    base_sub2_w, base_sub2_h, base_sub2_crop = crop_image(base300_rows, 150, 1485, 930, 1640)
    
    _, _, a300_rows = parse_png(str(OUT_DIR / "typo_candA_f300.png"))
    a_sub2_w, a_sub2_h, a_sub2_crop = crop_image(a300_rows, 150, 1485, 930, 1640)
    
    _, _, b300_rows = parse_png(str(OUT_DIR / "typo_candB_f300.png"))
    b_sub2_w, b_sub2_h, b_sub2_crop = crop_image(b300_rows, 150, 1485, 930, 1640)
    
    sub2_stack = [
        (ref_sub2_w, ref_sub2_h, ref_sub2_crop),
        (base_sub2_w, base_sub2_h, base_sub2_crop),
        (a_sub2_w, a_sub2_h, a_sub2_crop),
        (b_sub2_w, b_sub2_h, b_sub2_crop)
    ]
    ss2_w, ss2_h, ss2_rows = stack_vertical(sub2_stack)
    write_png(str(OUT_DIR / "crop_two_line_subtitle_comparison.png"), ss2_w, ss2_h, ss2_rows)
    print("Saved crop_two_line_subtitle_comparison.png")
    
    # 4. Side-by-side full frame: Reference Tape #022 vs Combined Candidate GBlur
    _, _, comb_gblur_rows = parse_png(str(OUT_DIR / "combined_gblur_f120.png"))
    sbs_w, sbs_h, sbs_rows = stack_horizontal([
        (1080, 1920, ref_rows),
        (1080, 1920, comb_gblur_rows)
    ])
    write_png(str(OUT_DIR / "sbs_combined_best_vs_reference.png"), sbs_w, sbs_h, sbs_rows)
    print("Saved sbs_combined_best_vs_reference.png")
    
    # Save final report json
    with open(OUT_DIR / "final_calibration_report.json", "w") as f:
        json.dump(render_stats, f, indent=2)
    print("=== CALIBRATION TEST SUITE COMPLETED SUCCESSFULLY ===")

if __name__ == '__main__':
    main()
