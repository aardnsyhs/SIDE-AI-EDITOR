"""
SIDE AI VIDEO EDITOR — Phase 2C Controlled Calibration Test Suite
Executes the test matrix for background blur, typography, and combined candidates.
Measures rendering times, extracts key frames, and generates visual contact sheets.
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

SOURCE_SLICE = BASE_DIR / "public/source_slice_15s.mp4"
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
    # image_list is list of (w, h, rows)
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
    # image_list is list of (w, h, rows)
    min_h = min(img[1] for img in image_list)
    total_w = sum(img[0] for img in image_list)
    out_rows = []
    for y in range(min_h):
        line = bytearray()
        for w, h, rows in image_list:
            line.extend(rows[y][:w*3])
        out_rows.append(bytes(line))
    return total_w, min_h, out_rows

def analyze_blur_region(rows, x1, y1, x2, y2):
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
            grad = abs(lum - lum_r) + abs(lum - lum_d)
            diffs.append(grad)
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

def analyze_typography_region(rows, x1, y1, x2, y2, is_watermark=False):
    fill_pts = {}
    stroke_pts = {}
    for y in range(y1, y2):
        row = rows[y]
        for x in range(x1, x2):
            idx = x * 3
            r, g, b = row[idx], row[idx+1], row[idx+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            if lum > 180 and r > 180 and g > 180:
                fill_pts[(x, y)] = lum
            elif lum < 35:
                stroke_pts[(x, y)] = lum
                
    if not fill_pts:
        return {"error": "no glyph fill detected"}
        
    xs = [pt[0] for pt in fill_pts.keys()]
    ys = [pt[1] for pt in fill_pts.keys()]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    w_px = max_x - min_x + 1
    h_px = max_y - min_y + 1
    cx = (min_x + max_x) / 2.0
    cy = (min_y + max_y) / 2.0
    avg_lum = sum(fill_pts.values()) / len(fill_pts)
    
    stroke_thicknesses = []
    for (fx, fy) in fill_pts.keys():
        if (fx - 1, fy) not in fill_pts:
            k = 1
            while (fx - k, fy) in stroke_pts and k < 25: k += 1
            if k > 1: stroke_thicknesses.append(k - 1)
        if (fx + 1, fy) not in fill_pts:
            k = 1
            while (fx + k, fy) in stroke_pts and k < 25: k += 1
            if k > 1: stroke_thicknesses.append(k - 1)
            
    mode_stroke = max(set(stroke_thicknesses), key=stroke_thicknesses.count) if stroke_thicknesses else 0
    avg_stroke = sum(stroke_thicknesses) / len(stroke_thicknesses) if stroke_thicknesses else 0
    
    return {
        "bbox_x": [min_x, max_x],
        "bbox_y": [min_y, max_y],
        "width_px": w_px,
        "height_px": h_px,
        "center": [round(cx, 1), round(cy, 1)],
        "core_luminance": round(avg_lum, 1),
        "stroke_avg_px": round(avg_stroke, 2),
        "stroke_mode_px": mode_stroke
    }

def render_qsv_bg(name, bg_filter, duration=5):
    out_video = OUT_DIR / f"bg_{name}.mp4"
    frame_path = OUT_DIR / f"bg_{name}_f120.png"
    
    # Filter graph
    fg = (
        f"[0:v]split=2[raw_main][raw_bg];"
        f"[raw_bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,{bg_filter}[bg_blur];"
        f"[raw_main]scale=-1:1000,crop=1080:1000[center_gameplay];"
        f"[bg_blur][center_gameplay]overlay=0:460[base_video]"
    )
    cmd = [
        "ffmpeg", "-y",
        "-ss", "00:00:00",
        "-t", str(duration),
        "-i", str(SOURCE_SLICE),
        "-filter_complex", fg,
        "-map", "[base_video]",
        "-c:v", "h264_qsv",
        "-b:v", "16M",
        "-r", "60",
        "-pix_fmt", "nv12",
        str(out_video)
    ]
    t0 = time.perf_counter()
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    t_render = time.perf_counter() - t0
    if res.returncode != 0:
        print(f"Error rendering {name}: {res.stderr.decode()[:400]}")
        return None
        
    # Extract frame 120 (T=02.00s)
    cmd_extract = [
        "ffmpeg", "-y",
        "-ss", "00:00:02.000",
        "-i", str(out_video),
        "-vframes", "1",
        str(frame_path)
    ]
    subprocess.run(cmd_extract, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return {
        "name": name,
        "filter": bg_filter,
        "video": str(out_video),
        "frame": str(frame_path),
        "render_time_s": round(t_render, 2)
    }

def main():
    print("=== STARTING PHASE 2C CALIBRATION TEST SUITE ===")
    results = {}
    
    # 0. Extract raw unblurred frame from source slice at T=02.00s
    raw_frame_path = OUT_DIR / "raw_unblurred_f120.png"
    # Unblurred 1080x1920 scaled
    cmd_raw = [
        "ffmpeg", "-y",
        "-ss", "00:00:02.000",
        "-i", str(SOURCE_SLICE),
        "-vf", "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920",
        "-vframes", "1",
        str(raw_frame_path)
    ]
    subprocess.run(cmd_raw, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    _, _, raw_rows = parse_png(str(raw_frame_path))
    raw_top_metrics = analyze_blur_region(raw_rows, 110, 60, 970, 390)
    raw_bot_metrics = analyze_blur_region(raw_rows, 110, 1500, 970, 1850)
    print(f"Raw Unblurred Top Edge Energy: {raw_top_metrics['edge_energy']}")
    
    # A. Background Variants Matrix
    bg_candidates = [
        ("var1_baseline", "boxblur=25:25,eq=brightness=-0.15"),
        ("var2_boxblur10_eq", "boxblur=10:10,eq=brightness=-0.02"),
        ("var3_boxblur12_eq", "boxblur=12:12,eq=brightness=-0.02"),
        ("var4_boxblur10_nobright", "boxblur=10:10"),
        ("var5_gblur10_eq", "gblur=sigma=10,eq=brightness=-0.02"),
        ("var6_gblur15_eq", "gblur=sigma=15,eq=brightness=-0.02"),
        ("var7_gblur20_eq", "gblur=sigma=20,eq=brightness=-0.02"),
    ]
    
    bg_results = []
    bg_crops_top = []
    bg_crops_bot = []
    
    # Add raw unblurred to crops
    rw, rh, r_top = crop_image(raw_rows, 300, 100, 780, 300)
    bg_crops_top.append((rw, rh, r_top))
    rw, rh, r_bot = crop_image(raw_rows, 300, 1550, 780, 1750)
    bg_crops_bot.append((rw, rh, r_bot))
    
    for name, flt in bg_candidates:
        print(f"Rendering BG variant: {name} ({flt})...")
        bg_info = render_qsv_bg(name, flt, duration=5)
        if not bg_info: continue
        w, h, rows = parse_png(bg_info["frame"])
        top_m = analyze_blur_region(rows, 110, 60, 970, 390)
        bot_m = analyze_blur_region(rows, 110, 1500, 970, 1850)
        
        # Normalized retention ratio against unblurred raw content
        top_retention = round(top_m["edge_energy"] / raw_top_metrics["edge_energy"], 4)
        bot_retention = round(bot_m["edge_energy"] / raw_bot_metrics["edge_energy"], 4)
        
        bg_info["top_metrics"] = top_m
        bg_info["top_retention_ratio"] = top_retention
        bg_info["bottom_metrics"] = bot_m
        bg_info["bottom_retention_ratio"] = bot_retention
        bg_results.append(bg_info)
        
        # Crop for contact sheet
        cw, ch, c_top = crop_image(rows, 300, 100, 780, 300)
        bg_crops_top.append((cw, ch, c_top))
        cw, ch, c_bot = crop_image(rows, 300, 1550, 780, 1750)
        bg_crops_bot.append((cw, ch, c_bot))
        print(f"  -> Rendered in {bg_info['render_time_s']}s | Edge: {top_m['edge_energy']} (Retention: {top_retention}) | Lum: {top_m['mean_lum']}")
        
    results["background_variants"] = bg_results
    
    # Save Top & Bottom Blur Contact Sheets
    stw, sth, st_rows = stack_vertical(bg_crops_top)
    write_png(str(OUT_DIR / "crop_top_blur_comparison.png"), stw, sth, st_rows)
    sbw, sbh, sb_rows = stack_vertical(bg_crops_bot)
    write_png(str(OUT_DIR / "crop_bottom_blur_comparison.png"), sbw, sbh, sb_rows)
    print("Saved blur contact sheets.")
    
    # Generate full 15s base videos for the two primary candidates so Remotion can render combined videos
    print("Pre-rendering full 15s base videos for combined Remotion tests...")
    render_qsv_bg("boxblur10_15s", "boxblur=10:10,eq=brightness=-0.02", duration=15)
    # Move to public/calib_base_boxblur10.mp4
    os.replace(OUT_DIR / "bg_boxblur10_15s.mp4", BASE_DIR / "public/calib_base_boxblur10.mp4")
    
    render_qsv_bg("gblur12_15s", "gblur=sigma=12,eq=brightness=-0.02", duration=15)
    os.replace(OUT_DIR / "bg_gblur12_15s.mp4", BASE_DIR / "public/calib_base_gblur12.mp4")
    print("Pre-rendered public base videos successfully.")
    
    # Save results json
    with open(OUT_DIR / "calibration_metrics.json", "w") as f:
        json.dump(results, f, indent=2)
    print("Calibration metrics checkpoint saved.")

if __name__ == '__main__':
    main()
