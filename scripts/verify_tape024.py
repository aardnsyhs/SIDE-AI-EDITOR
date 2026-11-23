"""
SIDE AI VIDEO EDITOR — Tape #024 Verification and Forensic Diagnostics
Extracts key frames, measures visual geometry, generates contact sheets, and runs QA audit.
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
OUT_DIR = BASE_DIR / "out"
TAPE022_F12 = OUT_DIR / "phase2c_audit/tape022_12s.png"
TAPE022_F20 = OUT_DIR / "phase2c_audit/tape022_20s.png"
TAPE024_MP4 = OUT_DIR / "Tape #024_Phase2C_FinalCalibration.mp4"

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

def analyze_watermark(rows):
    wm_pixels = {}
    for y in range(405, 455):
        row = rows[y]
        for x in range(350, 730):
            idx = x * 3
            r, g, b = row[idx], row[idx+1], row[idx+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            if lum > 185 and abs(r-g) < 20 and abs(g-b) < 20:
                wm_pixels[(x, y)] = lum
    if not wm_pixels: return {}
    xs = [pt[0] for pt in wm_pixels]
    ys = [pt[1] for pt in wm_pixels]
    w_px = max(xs) - min(xs) + 1
    h_px = max(ys) - min(ys) + 1
    cx = (min(xs) + max(xs)) / 2.0
    cy = (min(ys) + max(ys)) / 2.0
    avg_lum = sum(wm_pixels.values()) / len(wm_pixels)
    
    shadow_samples = 0
    h_img, w_img = len(rows), len(rows[0]) // 3
    for (x, y) in wm_pixels:
        sy, sx = y + 2, x + 2
        if sy < h_img and sx < w_img:
            idx = sx * 3
            r, g, b = rows[sy][idx], rows[sy][idx+1], rows[sy][idx+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            if lum < 60: shadow_samples += 1

    return {
        "bbox_x": [min(xs), max(xs)],
        "bbox_y": [min(ys), max(ys)],
        "width_px": w_px,
        "height_px": h_px,
        "center": [round(cx, 1), round(cy, 1)],
        "core_lum": round(avg_lum, 1),
        "shadow_samples": shadow_samples
    }

def analyze_subtitles(rows):
    sub_fill = {}
    sub_stroke = {}
    for y in range(1470, 1680):
        row = rows[y]
        for x in range(50, 1030):
            idx = x * 3
            r, g, b = row[idx], row[idx+1], row[idx+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            if lum > 180 and r > 180 and g > 180:
                sub_fill[(x, y)] = lum
            elif lum < 35:
                sub_stroke[(x, y)] = lum
    if not sub_fill: return {}
    xs = [pt[0] for pt in sub_fill]
    ys = [pt[1] for pt in sub_fill]
    w_px = max(xs) - min(xs) + 1
    h_px = max(ys) - min(ys) + 1
    cx = (min(xs) + max(xs)) / 2.0
    cy = (min(ys) + max(ys)) / 2.0

    y_counts = [sum(1 for (px, py) in sub_fill if py == y) for y in range(min(ys), max(ys) + 1)]
    threshold = max(y_counts) * 0.25
    line_slices = []
    in_line = False
    start_y = 0
    for idx, count in enumerate(y_counts):
        cur_y = min(ys) + idx
        if count > threshold:
            if not in_line:
                in_line = True
                start_y = cur_y
        else:
            if in_line:
                in_line = False
                line_slices.append((start_y, cur_y - 1, cur_y - start_y))
    if in_line:
        line_slices.append((start_y, max(ys), max(ys) - start_y + 1))

    stroke_thicknesses = []
    for (fx, fy) in sub_fill:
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
        "bbox_x": [min(xs), max(xs)],
        "bbox_y": [min(ys), max(ys)],
        "width_px": w_px,
        "height_px": h_px,
        "center": [round(cx, 1), round(cy, 1)],
        "line_count": len(line_slices),
        "lines": lines_info,
        "stroke_avg_px": round(avg_stroke, 2),
        "stroke_mode_px": mode_stroke
    }

def analyze_blur(rows, x1, y1, x2, y2):
    diffs = []
    intensities = []
    for y in range(y1, y2 - 1):
        row = rows[y]
        row_next = rows[y+1]
        for x in range(x1, x2 - 1):
            idx = x * 3
            lum = 0.299*row[idx] + 0.587*row[idx+1] + 0.114*row[idx+2]
            lum_r = 0.299*row[idx+3] + 0.587*row[idx+4] + 0.114*row[idx+5]
            lum_d = 0.299*row_next[idx] + 0.587*row_next[idx+1] + 0.114*row_next[idx+2]
            diffs.append(abs(lum - lum_r) + abs(lum - lum_d))
            intensities.append(lum)
    avg_grad = sum(diffs) / len(diffs)
    variance_grad = sum((d - avg_grad)**2 for d in diffs) / len(diffs)
    mean_lum = sum(intensities) / len(intensities)
    std_lum = math.sqrt(sum((i - mean_lum)**2 for i in intensities) / len(intensities))
    return {
        "mean_lum": round(mean_lum, 2),
        "std_lum": round(std_lum, 2),
        "edge_energy": round(avg_grad, 4),
        "detail_variance": round(variance_grad, 4)
    }

def main():
    print("=== TAPE #024 POST-RENDER VERIFICATION ===")
    
    # Extract frames from Tape #024
    f120_path = OUT_DIR / "tape024_f120.png"
    f300_path = OUT_DIR / "tape024_f300.png"
    
    subprocess.run(["ffmpeg", "-y", "-ss", "00:00:02.000", "-i", str(TAPE024_MP4), "-vframes", "1", str(f120_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    subprocess.run(["ffmpeg", "-y", "-ss", "00:00:05.000", "-i", str(TAPE024_MP4), "-vframes", "1", str(f300_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    
    # Parse frames
    _, _, rows120 = parse_png(str(f120_path))
    _, _, rows300 = parse_png(str(f300_path))
    
    # 1. Watermark Forensics
    wm_data = analyze_watermark(rows120)
    print("\n--- 1. WATERMARK MEASUREMENTS ---")
    print(f"Bounding Box: X{wm_data.get('bbox_x')} (Width: {wm_data.get('width_px')} px)")
    print(f"Bounding Box: Y{wm_data.get('bbox_y')} (Height: {wm_data.get('height_px')} px)")
    print(f"Center Position: ({wm_data.get('center', [0,0])[0]}, {wm_data.get('center', [0,0])[1]})")
    print(f"Core Luminance: {wm_data.get('core_lum')} / 255")
    print(f"Shadow Samples: {wm_data.get('shadow_samples')}")

    # 2. Subtitle Single-Line Forensics (Frame 120)
    sub1_data = analyze_subtitles(rows120)
    print("\n--- 2. SUBTITLE (SINGLE-LINE) MEASUREMENTS ---")
    print(f"Bounding Box: X{sub1_data.get('bbox_x')} (Width: {sub1_data.get('width_px')} px)")
    print(f"Bounding Box: Y{sub1_data.get('bbox_y')} (Height: {sub1_data.get('height_px')} px)")
    print(f"Center Position: ({sub1_data.get('center', [0,0])[0]}, {sub1_data.get('center', [0,0])[1]})")
    lines1 = sub1_data.get("lines", [])
    if lines1:
        print(f"Glyph Height: {lines1[0].get('glyph_height_px')} px")
    print(f"Stroke Mode: {sub1_data.get('stroke_mode_px')} px (Average: {sub1_data.get('stroke_avg_px')} px)")

    # 3. Subtitle Two-Line Forensics (Frame 300)
    sub2_data = analyze_subtitles(rows300)
    print("\n--- 3. SUBTITLE (TWO-LINE) MEASUREMENTS ---")
    print(f"Line Count: {sub2_data.get('line_count')}")
    print(f"Glyph Heights: {[l.get('glyph_height_px') for l in sub2_data.get('lines', [])]}")
    print(f"Stroke Mode: {sub2_data.get('stroke_mode_px')} px")
    print(f"Center Position: ({sub2_data.get('center', [0,0])[0]}, {sub2_data.get('center', [0,0])[1]})")

    # 4. Background Blur Forensics (Top Band)
    blur_data = analyze_blur(rows120, 110, 60, 970, 390)
    print("\n--- 4. BACKGROUND BLUR MEASUREMENTS ---")
    print(f"Top Band Mean Luminance: {blur_data.get('mean_lum')}")
    print(f"Top Band Contrast (StdDev): {blur_data.get('std_lum')}")
    print(f"Top Band Edge Energy: {blur_data.get('edge_energy')}")
    print(f"Top Band Detail Variance: {blur_data.get('detail_variance')}")

    # 5. Build Side-by-Side Visual Evidence Images
    print("\n--- 5. GENERATING COMPARISON CONTACT SHEETS ---")
    _, _, ref12_rows = parse_png(str(TAPE022_F12))
    _, _, ref20_rows = parse_png(str(TAPE022_F20))
    
    # A. Watermark Crop Comparison
    ref_wm_w, ref_wm_h, ref_wm_crop = crop_image(ref12_rows, 350, 405, 730, 455)
    t24_wm_w, t24_wm_h, t24_wm_crop = crop_image(rows120, 350, 405, 730, 455)
    swm_w, swm_h, swm_rows = stack_vertical([
        (ref_wm_w, ref_wm_h, ref_wm_crop),
        (t24_wm_w, t24_wm_h, t24_wm_crop)
    ])
    write_png(str(OUT_DIR / "tape024_watermark_crop.png"), swm_w, swm_h, swm_rows)
    print("Saved tape024_watermark_crop.png")

    # B. Single-Line Subtitle Crop Comparison
    ref_sub1_w, ref_sub1_h, ref_sub1_crop = crop_image(ref12_rows, 100, 1510, 980, 1615)
    t24_sub1_w, t24_sub1_h, t24_sub1_crop = crop_image(rows120, 100, 1510, 980, 1615)
    ss1_w, ss1_h, ss1_rows = stack_vertical([
        (ref_sub1_w, ref_sub1_h, ref_sub1_crop),
        (t24_sub1_w, t24_sub1_h, t24_sub1_crop)
    ])
    write_png(str(OUT_DIR / "tape024_subtitle_single_crop.png"), ss1_w, ss1_h, ss1_rows)
    print("Saved tape024_subtitle_single_crop.png")

    # C. Two-Line Subtitle Crop Comparison
    ref_sub2_w, ref_sub2_h, ref_sub2_crop = crop_image(ref20_rows, 150, 1485, 930, 1640)
    t24_sub2_w, t24_sub2_h, t24_sub2_crop = crop_image(rows300, 150, 1485, 930, 1640)
    ss2_w, ss2_h, ss2_rows = stack_vertical([
        (ref_sub2_w, ref_sub2_h, ref_sub2_crop),
        (t24_sub2_w, t24_sub2_h, t24_sub2_crop)
    ])
    write_png(str(OUT_DIR / "tape024_subtitle_two_line_crop.png"), ss2_w, ss2_h, ss2_rows)
    print("Saved tape024_subtitle_two_line_crop.png")

    # D. Top Blur Crop Comparison
    ref_blur_w, ref_blur_h, ref_blur_crop = crop_image(ref12_rows, 300, 100, 780, 300)
    t24_blur_w, t24_blur_h, t24_blur_crop = crop_image(rows120, 300, 100, 780, 300)
    sblur_w, sblur_h, sblur_rows = stack_vertical([
        (ref_blur_w, ref_blur_h, ref_blur_crop),
        (t24_blur_w, t24_blur_h, t24_blur_crop)
    ])
    write_png(str(OUT_DIR / "tape024_blur_top_crop.png"), sblur_w, sblur_h, sblur_rows)
    print("Saved tape024_blur_top_crop.png")

    # E. Full-Frame Side-by-Side: Tape #022 vs Tape #024
    sbs_w, sbs_h, sbs_rows = stack_horizontal([
        (1080, 1920, ref12_rows),
        (1080, 1920, rows120)
    ])
    write_png(str(OUT_DIR / "tape024_vs_tape022_sbs.png"), sbs_w, sbs_h, sbs_rows)
    print("Saved tape024_vs_tape022_sbs.png")

    # Save summary report JSON
    report = {
        "video": str(TAPE024_MP4),
        "watermark": wm_data,
        "subtitle_single": sub1_data,
        "subtitle_two_line": sub2_data,
        "background_blur": blur_data
    }
    with open(OUT_DIR / "tape024_verification_report.json", "w") as f:
        json.dump(report, f, indent=2)
    print("Saved tape024_verification_report.json")

if __name__ == '__main__':
    main()
