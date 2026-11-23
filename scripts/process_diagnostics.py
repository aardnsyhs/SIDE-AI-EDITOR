"""
SIDE AI VIDEO EDITOR — Phase 2C Process Diagnostics & Visual Sheets
Extracts frames from rendered candidates, performs exact pixel forensics,
and generates side-by-side contact sheets.
"""

import os
import sys
import json
import subprocess
import struct
import zlib
import math
from pathlib import Path

BASE_DIR = Path("D:/SIDE-AI-EDITOR")
OUT_DIR = BASE_DIR / "out/phase2c_audit/calibration_tests"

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
    print("=== EXTRACTING FRAMES AND GENERATING FORENSICS ===")
    variants = [
        ("baseline", "render_baseline.mp4"),
        ("typo_candA", "render_typo_candidateA.mp4"),
        ("typo_candB", "render_typo_candidateB.mp4"),
        ("combined_boxblur", "render_combined_boxblur.mp4"),
        ("combined_gblur", "render_combined_gblur.mp4"),
    ]
    
    data = {}
    for label, mp4_name in variants:
        mp4_path = OUT_DIR / mp4_name
        if not mp4_path.exists():
            print(f"Skipping {mp4_name}: not found")
            continue
        f120_path = OUT_DIR / f"{label}_f120.png"
        f300_path = OUT_DIR / f"{label}_f300.png"
        
        subprocess.run(["ffmpeg", "-y", "-ss", "00:00:02.000", "-i", str(mp4_path), "-vframes", "1", str(f120_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run(["ffmpeg", "-y", "-ss", "00:00:05.000", "-i", str(mp4_path), "-vframes", "1", str(f300_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        
        _, _, rows120 = parse_png(str(f120_path))
        wm = analyze_watermark_pixels(rows120)
        sub1 = analyze_subtitle_pixels(rows120)
        
        _, _, rows300 = parse_png(str(f300_path))
        sub2 = analyze_subtitle_pixels(rows300)
        
        data[label] = {
            "mp4": str(mp4_path),
            "size_kb": round(mp4_path.stat().st_size / 1024, 1),
            "watermark": wm,
            "subtitle_single": sub1,
            "subtitle_two_line": sub2
        }
        print(f"[{label}]")
        print(f"  Watermark: {wm.get('width_px')}x{wm.get('height_px')} px, center {wm.get('center')}, lum {wm.get('core_lum')}, shadows: {wm.get('shadow_samples')}")
        print(f"  Single Sub: glyph height {sub1.get('lines', [{}])[0].get('glyph_height_px')} px, stroke mode {sub1.get('stroke_mode_px')} px (avg {sub1.get('stroke_avg_px')} px)")
        print(f"  TwoLine Sub: lines {sub2.get('line_count')}, glyph heights {[l.get('glyph_height_px') for l in sub2.get('lines', [])]}")

    # Build Contact Sheets
    print("\n--- Generating Comparison Contact Sheets ---")
    _, _, ref12_rows = parse_png(str(TAPE022_FRAME_12S))
    _, _, ref20_rows = parse_png(str(TAPE022_FRAME_20S))
    
    # 1. Watermark Comparison
    ref_wm_w, ref_wm_h, ref_wm_crop = crop_image(ref12_rows, 350, 405, 730, 455)
    
    crops_wm = [(ref_wm_w, ref_wm_h, ref_wm_crop)]
    for lbl in ["baseline", "typo_candA", "typo_candB"]:
        p = OUT_DIR / f"{lbl}_f120.png"
        if p.exists():
            _, _, r = parse_png(str(p))
            cw, ch, c = crop_image(r, 350, 405, 730, 455)
            crops_wm.append((cw, ch, c))
    w_wm, h_wm, rows_wm = stack_vertical(crops_wm)
    write_png(str(OUT_DIR / "crop_watermark_comparison.png"), w_wm, h_wm, rows_wm)
    print("Saved crop_watermark_comparison.png")
    
    # 2. Single-line Subtitle Comparison
    ref_s1_w, ref_s1_h, ref_s1_crop = crop_image(ref12_rows, 100, 1510, 980, 1615)
    crops_s1 = [(ref_s1_w, ref_s1_h, ref_s1_crop)]
    for lbl in ["baseline", "typo_candA", "typo_candB"]:
        p = OUT_DIR / f"{lbl}_f120.png"
        if p.exists():
            _, _, r = parse_png(str(p))
            cw, ch, c = crop_image(r, 100, 1510, 980, 1615)
            crops_s1.append((cw, ch, c))
    w_s1, h_s1, rows_s1 = stack_vertical(crops_s1)
    write_png(str(OUT_DIR / "crop_single_line_subtitle_comparison.png"), w_s1, h_s1, rows_s1)
    print("Saved crop_single_line_subtitle_comparison.png")
    
    # 3. Two-line Subtitle Comparison
    ref_s2_w, ref_s2_h, ref_s2_crop = crop_image(ref20_rows, 150, 1485, 930, 1640)
    crops_s2 = [(ref_s2_w, ref_s2_h, ref_s2_crop)]
    for lbl in ["baseline", "typo_candA", "typo_candB"]:
        p = OUT_DIR / f"{lbl}_f300.png"
        if p.exists():
            _, _, r = parse_png(str(p))
            cw, ch, c = crop_image(r, 150, 1485, 930, 1640)
            crops_s2.append((cw, ch, c))
    w_s2, h_s2, rows_s2 = stack_vertical(crops_s2)
    write_png(str(OUT_DIR / "crop_two_line_subtitle_comparison.png"), w_s2, h_s2, rows_s2)
    print("Saved crop_two_line_subtitle_comparison.png")
    
    # 4. SBS Combined GBlur vs Tape #022 Reference
    comb_path = OUT_DIR / "combined_gblur_f120.png"
    if comb_path.exists():
        _, _, comb_rows = parse_png(str(comb_path))
        sbs_w, sbs_h, sbs_rows = stack_horizontal([
            (1080, 1920, ref12_rows),
            (1080, 1920, comb_rows)
        ])
        write_png(str(OUT_DIR / "sbs_combined_best_vs_reference.png"), sbs_w, sbs_h, sbs_rows)
        print("Saved sbs_combined_best_vs_reference.png")
        
    with open(OUT_DIR / "calibration_summary.json", "w") as f:
        json.dump(data, f, indent=2)
    print("Saved calibration_summary.json successfully.")

if __name__ == '__main__':
    main()
