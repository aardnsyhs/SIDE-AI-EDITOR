"""
SIDE AI VIDEO EDITOR — Phase 2C Typography Addendum Visual Specimens
Generates:
1. Overlay and Difference images for Subtitle ("MENGKUDETA")
2. Overlay and Difference images for Watermark ("[ SIDE ] • oX")
3. Heatmap visualization of Tape #022 Directional Shadow
4. Isolated specimen comparison contact sheet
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

def make_difference_image(rows_a, rows_b, width, height):
    # Absolute difference amplified 2x for visual forensic inspection
    diff_rows = []
    for y in range(height):
        ra = rows_a[y]
        rb = rows_b[y]
        row = bytearray(width * 3)
        for x in range(width):
            idx = x * 3
            dr = min(255, abs(ra[idx] - rb[idx]) * 2)
            dg = min(255, abs(ra[idx+1] - rb[idx+1]) * 2)
            db = min(255, abs(ra[idx+2] - rb[idx+2]) * 2)
            row[idx] = dr
            row[idx+1] = dg
            row[idx+2] = db
        diff_rows.append(bytes(row))
    return diff_rows

def make_overlay_image(rows_ref, rows_cal, width, height):
    # False-color overlay: Reference in CYAN (G+B), Calibration in RED (R)
    # Matching pixels appear WHITE or GREY. Mismatches appear Red or Cyan.
    overlay_rows = []
    for y in range(height):
        rr = rows_ref[y]
        rc = rows_cal[y]
        row = bytearray(width * 3)
        for x in range(width):
            idx = x * 3
            # Ref luminance
            lum_r = int(0.299*rr[idx] + 0.587*rr[idx+1] + 0.114*rr[idx+2])
            # Cal luminance
            lum_c = int(0.299*rc[idx] + 0.587*rc[idx+1] + 0.114*rc[idx+2])
            
            # Red channel = Cal, Green/Blue = Ref
            row[idx] = lum_c
            row[idx+1] = lum_r
            row[idx+2] = lum_r
        overlay_rows.append(bytes(row))
    return overlay_rows

def make_shadow_heatmap(rows, x1, y1, x2, y2):
    # Visualizes pixels around subtitles where luminance is attenuated by shadow
    # Background in Tape #022 is ~140-160. Shadow drops to ~50-90.
    w = x2 - x1
    h = y2 - y1
    heat_rows = []
    for y in range(y1, y2):
        row = bytearray(w * 3)
        for x in range(x1, x2):
            idx_src = x * 3
            r, g, b = rows[y][idx_src], rows[y][idx_src+1], rows[y][idx_src+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            idx_dst = (x - x1) * 3
            
            if lum > 180:
                # Glyph Fill: White
                row[idx_dst] = 255
                row[idx_dst+1] = 255
                row[idx_dst+2] = 255
            elif lum < 40:
                # Black Stroke: Pure Black
                row[idx_dst] = 0
                row[idx_dst+1] = 0
                row[idx_dst+2] = 0
            elif lum < 120:
                # Strong Shadow: Warm Red / Orange gradient based on intensity
                intensity = int((120 - lum) / 80 * 255)
                row[idx_dst] = min(255, 100 + intensity)
                row[idx_dst+1] = max(0, 150 - intensity)
                row[idx_dst+2] = 20
            elif lum < 150:
                # Soft / Ambient Shadow: Muted Blue/Purple
                row[idx_dst] = 80
                row[idx_dst+1] = 80
                row[idx_dst+2] = 160
            else:
                # Normal background: Muted grey
                val = int(lum * 0.4)
                row[idx_dst] = val
                row[idx_dst+1] = val
                row[idx_dst+2] = val
        heat_rows.append(bytes(row))
    return w, h, heat_rows

def main():
    print("=== GENERATING TYPOGRAPHY ADDENDUM ARTIFACTS ===")
    
    ref12_w, ref12_h, ref12_rows = parse_png(str(OUT_DIR / "phase2c_audit/tape022_12s.png"))
    cal24_w, cal24_h, cal24_rows = parse_png(str(OUT_DIR / "tape024_f120.png"))
    
    # -------------------------------------------------------------------------
    # 1. WATERMARK OVERLAY & DIFFERENCE
    # -------------------------------------------------------------------------
    # In both videos, watermark is around X ~ 410..670, Y ~ 412..448
    # Let's crop exact matching window: X 410..670 (width 260), Y 410..452 (height 42)
    wm_w, wm_h, ref_wm_rows = crop_image(ref12_rows, 410, 410, 670, 452)
    _, _, cal_wm_rows = crop_image(cal24_rows, 410, 410, 670, 452)
    
    wm_diff_rows = make_difference_image(ref_wm_rows, cal_wm_rows, wm_w, wm_h)
    wm_over_rows = make_overlay_image(ref_wm_rows, cal_wm_rows, wm_w, wm_h)
    
    # Create 4-panel watermark contact sheet:
    # 1. Tape #022 Reference (True Montserrat)
    # 2. Tape #024 Calibration (Fallback Font)
    # 3. Difference Map (2x amplified)
    # 4. False-Color Overlay (Cyan = Ref, Red = Cal, White = Match)
    panel_sep = b"\x40\x40\x40" * wm_w
    combined_wm = []
    for r in ref_wm_rows: combined_wm.append(r)
    for _ in range(4): combined_wm.append(panel_sep)
    for r in cal_wm_rows: combined_wm.append(r)
    for _ in range(4): combined_wm.append(panel_sep)
    for r in wm_diff_rows: combined_wm.append(r)
    for _ in range(4): combined_wm.append(panel_sep)
    for r in wm_over_rows: combined_wm.append(r)
    
    write_png(str(OUT_DIR / "addendum_watermark_specimen_sheet.png"), wm_w, len(combined_wm), combined_wm)
    print("Saved addendum_watermark_specimen_sheet.png")

    # -------------------------------------------------------------------------
    # 2. SUBTITLE "MENGKUDETA" OVERLAY & DIFFERENCE
    # -------------------------------------------------------------------------
    # Align the word "MENGKUDETA":
    # In Ref #022, "MENGKUDETA" starts at X ~ 480, Y ~ 1544
    # In Cal #024, "MENGKUDETA" starts at X ~ 170, Y ~ 1544
    # Crop width ~ 550 px, height ~ 45 px
    m_w, m_h = 550, 46
    ref_sub_w, ref_sub_h, ref_sub_m_rows = crop_image(ref12_rows, 476, 1540, 476 + m_w, 1540 + m_h)
    cal_sub_w, cal_sub_h, cal_sub_m_rows = crop_image(cal24_rows, 168, 1540, 168 + m_w, 1540 + m_h)
    
    sub_diff_rows = make_difference_image(ref_sub_m_rows, cal_sub_m_rows, m_w, m_h)
    sub_over_rows = make_overlay_image(ref_sub_m_rows, cal_sub_m_rows, m_w, m_h)
    
    sub_sep = b"\x40\x40\x40" * m_w
    combined_sub = []
    for r in ref_sub_m_rows: combined_sub.append(r)
    for _ in range(4): combined_sub.append(sub_sep)
    for r in cal_sub_m_rows: combined_sub.append(r)
    for _ in range(4): combined_sub.append(sub_sep)
    for r in sub_diff_rows: combined_sub.append(r)
    for _ in range(4): combined_sub.append(sub_sep)
    for r in sub_over_rows: combined_sub.append(r)
    
    write_png(str(OUT_DIR / "addendum_subtitle_mengkudeta_specimen_sheet.png"), m_w, len(combined_sub), combined_sub)
    print("Saved addendum_subtitle_mengkudeta_specimen_sheet.png")

    # -------------------------------------------------------------------------
    # 3. DIRECTIONAL SHADOW HEATMAP VISUALIZATION
    # -------------------------------------------------------------------------
    # Heatmap of Tape #022 around "MENGKUDETA"
    sh_w, sh_h, sh_ref_heat = make_shadow_heatmap(ref12_rows, 476, 1535, 476 + m_w, 1535 + 56)
    # Heatmap of Tape #024 around "MENGKUDETA"
    _, _, sh_cal_heat = make_shadow_heatmap(cal24_rows, 168, 1535, 168 + m_w, 1535 + 56)
    
    heat_sep = b"\x50\x50\x50" * sh_w
    combined_heat = []
    for r in sh_ref_heat: combined_heat.append(r)
    for _ in range(6): combined_heat.append(heat_sep)
    for r in sh_cal_heat: combined_heat.append(r)
    
    write_png(str(OUT_DIR / "addendum_shadow_directional_heatmap.png"), sh_w, len(combined_heat), combined_heat)
    print("Saved addendum_shadow_directional_heatmap.png")

if __name__ == '__main__':
    main()
