"""
SIDE AI VIDEO EDITOR — Phase 2C Evidence Reconciliation Script (READ-ONLY)
Measures sigma 12 background metrics, isolates the word 'MENGKUDETA' across reference
and candidates, and inspects watermark sub-pixel features.
"""

import struct
import zlib
import math
from pathlib import Path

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

def isolate_words(rows, x1, y1, x2, y2):
    fill_pts = {}
    for y in range(y1, y2):
        row = rows[y]
        for x in range(x1, x2):
            idx = x * 3
            r, g, b = row[idx], row[idx+1], row[idx+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            if lum > 180 and r > 180 and g > 180:
                fill_pts[(x, y)] = lum
    if not fill_pts: return []
    min_x = min(pt[0] for pt in fill_pts)
    max_x = max(pt[0] for pt in fill_pts)
    min_y = min(pt[1] for pt in fill_pts)
    max_y = max(pt[1] for pt in fill_pts)
    
    # Project on X axis to find spaces between words
    x_counts = [sum(1 for (px, py) in fill_pts if px == x) for x in range(min_x, max_x + 1)]
    words = []
    in_word = False
    start_x = 0
    # A gap of > 12 px without fill indicates a word boundary space in Bungee Regular
    zero_count = 0
    for idx, c in enumerate(x_counts):
        cur_x = min_x + idx
        if c > 0:
            if not in_word:
                in_word = True
                start_x = cur_x
            zero_count = 0
        else:
            if in_word:
                zero_count += 1
                if zero_count > 12: # word space threshold
                    end_x = cur_x - zero_count
                    w_pts = [pt for pt in fill_pts if start_x <= pt[0] <= end_x]
                    if w_pts:
                        wy1 = min(p[1] for p in w_pts)
                        wy2 = max(p[1] for p in w_pts)
                        words.append({
                            "bbox_x": [start_x, end_x],
                            "width_px": end_x - start_x + 1,
                            "bbox_y": [wy1, wy2],
                            "height_px": wy2 - wy1 + 1
                        })
                    in_word = False
                    zero_count = 0
    if in_word:
        end_x = max_x
        w_pts = [pt for pt in fill_pts if start_x <= pt[0] <= end_x]
        if w_pts:
            wy1 = min(p[1] for p in w_pts)
            wy2 = max(p[1] for p in w_pts)
            words.append({
                "bbox_x": [start_x, end_x],
                "width_px": end_x - start_x + 1,
                "bbox_y": [wy1, wy2],
                "height_px": wy2 - wy1 + 1
            })
    return words

def main():
    print("=== EVIDENCE RECONCILIATION ===")
    
    # 1. Background Blur: Sigma 12 vs Sigma 10 vs Sigma 15 vs Baseline
    print("\n--- 1. BACKGROUND BLUR METRICS ON IDENTICAL FRAME 120 (02.00s) ---")
    raw_w, raw_h, raw_rows = parse_png("out/phase2c_audit/calibration_tests/raw_unblurred_f120.png")
    raw_m = analyze_blur(raw_rows, 110, 60, 970, 390)
    print(f"Raw Unblurred Ground Truth: Edge Energy = {raw_m['edge_energy']}, Lum = {raw_m['mean_lum']}")
    
    blurs = [
        ("Baseline (boxblur=25:25, eq=-0.15)", "out/phase2c_audit/calibration_tests/bg_var1_baseline_f120.png"),
        ("BoxBlur 10 (boxblur=10:10, eq=-0.02)", "out/phase2c_audit/calibration_tests/bg_var2_boxblur10_eq_f120.png"),
        ("BoxBlur 12 (boxblur=12:12, eq=-0.02)", "out/phase2c_audit/calibration_tests/bg_var3_boxblur12_eq_f120.png"),
        ("GBlur Sigma 10 (gblur=10, eq=-0.02)", "out/phase2c_audit/calibration_tests/bg_var5_gblur10_eq_f120.png"),
        ("GBlur Sigma 12 (gblur=12, eq=-0.02, Combined)", "out/phase2c_audit/calibration_tests/combined_gblur_f120.png"),
        ("GBlur Sigma 15 (gblur=15, eq=-0.02)", "out/phase2c_audit/calibration_tests/bg_var6_gblur15_eq_f120.png"),
        ("GBlur Sigma 20 (gblur=20, eq=-0.02)", "out/phase2c_audit/calibration_tests/bg_var7_gblur20_eq_f120.png"),
    ]
    for name, path in blurs:
        _, _, r = parse_png(path)
        m = analyze_blur(r, 110, 60, 970, 390)
        ret = round(m["edge_energy"] / raw_m["edge_energy"], 4)
        print(f"{name}:")
        print(f"  Edge Energy: {m['edge_energy']} | Retention: {ret*100:.2f}% | Lum: {m['mean_lum']} | Contrast: {m['std_lum']}")

    # 2. Subtitle Word-Level Analysis: 'MENGKUDETA'
    print("\n--- 2. SUBTITLE WORD-LEVEL COMPARISON ('MENGKUDETA') ---")
    # In Tape #022 (frame at 12s), text is 'APALAGI SAMPE MENGKUDETA'
    # 'MENGKUDETA' is the 3rd word!
    _, _, ref_rows = parse_png("out/phase2c_audit/tape022_12s.png")
    ref_words = isolate_words(ref_rows, 100, 1510, 980, 1615)
    print("Tape #022 Reference Words Detected:")
    for idx, w in enumerate(ref_words):
        print(f"  Word {idx+1}: X[{w['bbox_x'][0]}, {w['bbox_x'][1]}] width {w['width_px']} px | Y[{w['bbox_y'][0]}, {w['bbox_y'][1]}] height {w['height_px']} px")
        
    # In our renders (frame at 02s), text is 'MENGKUDETA NEGARA INI'
    # 'MENGKUDETA' is the 1st word!
    targets = [
        ("Baseline (42px, 3.5px stroke + shadow)", "out/phase2c_audit/calibration_tests/baseline_f120.png"),
        ("Candidate A (54px, 3.0px stroke, no shadow)", "out/phase2c_audit/calibration_tests/typo_candA_f120.png"),
        ("Candidate B (58px, 3.0px stroke, no shadow)", "out/phase2c_audit/calibration_tests/typo_candB_f120.png"),
    ]
    for label, path in targets:
        _, _, r = parse_png(path)
        words = isolate_words(r, 100, 1530, 980, 1600)
        print(f"\n{label} Words Detected:")
        for idx, w in enumerate(words):
            print(f"  Word {idx+1}: X[{w['bbox_x'][0]}, {w['bbox_x'][1]}] width {w['width_px']} px | Y[{w['bbox_y'][0]}, {w['bbox_y'][1]}] height {w['height_px']} px")

if __name__ == '__main__':
    main()
