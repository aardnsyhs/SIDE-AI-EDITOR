import sys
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

def analyze_watermark(path_label, path):
    w, h, rows = parse_png(path)
    print(f"\n==========================================")
    print(f"WATERMARK DETAILED FORENSICS: {path_label}")
    print(f"==========================================")
    # Search Y: 405..455, X: 350..730
    wm_pixels = {}
    for y in range(405, 455):
        row = rows[y]
        for x in range(350, 730):
            idx = x * 3
            r, g, b = row[idx], row[idx+1], row[idx+2]
            # Threshold for text pixels
            lum = 0.299*r + 0.587*g + 0.114*b
            if lum > 190 and abs(r-g) < 20 and abs(g-b) < 20: # near white
                wm_pixels[(x, y)] = (r, g, b, lum)
                
    if not wm_pixels:
        print("No watermark detected")
        return
        
    xs = [pt[0] for pt in wm_pixels.keys()]
    ys = [pt[1] for pt in wm_pixels.keys()]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    width_px = max_x - min_x + 1
    height_px = max_y - min_y + 1
    cx = (min_x + max_x) / 2.0
    cy = (min_y + max_y) / 2.0
    
    print(f"Bounding Box: X[{min_x}, {max_x}] (Width: {width_px} px)")
    print(f"Bounding Box: Y[{min_y}, {max_y}] (Height: {height_px} px)")
    print(f"Center Position: ({cx:.1f}, {cy:.1f})")
    
    # Calculate vertical profile (projection)
    y_counts = {}
    for y in range(min_y, max_y + 1):
        y_counts[y] = sum(1 for (px, py) in wm_pixels.keys() if py == y)
    
    # Calculate horizontal character clusters
    x_counts = {}
    for x in range(min_x, max_x + 1):
        x_counts[x] = sum(1 for (px, py) in wm_pixels.keys() if px == x)
        
    # Find gaps in x_counts to detect letter boundaries
    gaps = []
    in_gap = False
    gap_start = 0
    for x in range(min_x, max_x + 1):
        if x_counts[x] == 0:
            if not in_gap:
                in_gap = True
                gap_start = x
        else:
            if in_gap:
                in_gap = False
                gaps.append((gap_start, x - 1, x - gap_start))
    print(f"Inter-glyph Gaps Detected ({len(gaps)} gaps):")
    for g in gaps:
        print(f"  Gap X[{g[0]}, {g[1]}]: width {g[2]} px")
        
    # Analyze shadow around watermark (examine pixels immediately below and to right: dy +1..+4, dx +1..+3)
    dark_shadow_pts = []
    for (x, y) in wm_pixels.keys():
        # check offset (x+2, y+2)
        sy = y + 2
        sx = x + 2
        if sy < h and sx < w:
            idx = sx * 3
            r, g, b = rows[sy][idx], rows[sy][idx+1], rows[sy][idx+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            if lum < 60:
                dark_shadow_pts.append(lum)
    print(f"Shadow samples detected: {len(dark_shadow_pts)}")
    
    # Opacity / brightness of glyph core
    high_lums = [p[3] for p in wm_pixels.values()]
    avg_core_lum = sum(high_lums) / len(high_lums)
    print(f"Average Core Luminance: {avg_core_lum:.1f} / 255 (Peak: {max(high_lums):.1f})")

def analyze_subtitles(path_label, path):
    w, h, rows = parse_png(path)
    print(f"\n==========================================")
    print(f"SUBTITLE DETAILED FORENSICS: {path_label}")
    print(f"==========================================")
    # Search Y: 1470..1680, X: 50..1030
    sub_fill = {}
    sub_stroke = {}
    for y in range(1470, 1680):
        row = rows[y]
        for x in range(50, 1030):
            idx = x * 3
            r, g, b = row[idx], row[idx+1], row[idx+2]
            lum = 0.299*r + 0.587*g + 0.114*b
            # Fill: high luminance near white or yellow
            if lum > 180 and r > 180 and g > 180:
                sub_fill[(x, y)] = (r, g, b, lum)
            # Black stroke: very dark pixels (<40 lum)
            elif lum < 35:
                sub_stroke[(x, y)] = (r, g, b, lum)
                
    if not sub_fill:
        print("No subtitle fill detected")
        return
        
    xs = [pt[0] for pt in sub_fill.keys()]
    ys = [pt[1] for pt in sub_fill.keys()]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    width_px = max_x - min_x + 1
    height_px = max_y - min_y + 1
    cx = (min_x + max_x) / 2.0
    cy = (min_y + max_y) / 2.0
    
    print(f"Fill Bounding Box: X[{min_x}, {max_x}] (Width: {width_px} px)")
    print(f"Fill Bounding Box: Y[{min_y}, {max_y}] (Height: {height_px} px)")
    print(f"Fill Center Position: ({cx:.1f}, {cy:.1f})")
    
    # Check vertical profile to detect line count
    y_counts = [sum(1 for (px, py) in sub_fill.keys() if py == y) for y in range(min_y, max_y + 1)]
    # Detect if there's a dip or gap indicating 2 lines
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
        
    print(f"Detected Text Lines: {len(line_slices)}")
    for l_idx, (ly1, ly2, lh) in enumerate(line_slices):
        print(f"  Line {l_idx+1}: Y[{ly1}, {ly2}] -> Single Line Glyph Height: {lh} px (Center Y: {(ly1+ly2)/2:.1f})")
        
    # Measure stroke thickness around glyph edges
    # Find pixels where a fill pixel transitions to a stroke pixel
    stroke_thicknesses = []
    for (fx, fy) in sub_fill.keys():
        # check left boundary
        if (fx - 1, fy) not in sub_fill:
            # count consecutive stroke pixels to the left
            k = 1
            while (fx - k, fy) in sub_stroke and k < 20:
                k += 1
            if k > 1: stroke_thicknesses.append(k - 1)
        # check right boundary
        if (fx + 1, fy) not in sub_fill:
            k = 1
            while (fx + k, fy) in sub_stroke and k < 20:
                k += 1
            if k > 1: stroke_thicknesses.append(k - 1)
            
    if stroke_thicknesses:
        avg_stroke = sum(stroke_thicknesses) / len(stroke_thicknesses)
        print(f"Measured Stroke Thickness: avg={avg_stroke:.2f} px (mode/max: {max(set(stroke_thicknesses), key=stroke_thicknesses.count)} px, range: {min(stroke_thicknesses)}..{max(stroke_thicknesses)} px)")
    else:
        print("Stroke thickness: unable to isolate")

def analyze_blur(path_label, path):
    w, h, rows = parse_png(path)
    print(f"\n==========================================")
    print(f"BACKGROUND BLUR METRICS: {path_label}")
    print(f"==========================================")
    # Examine Top Band Y: 50..400, X: 100..980
    # Calculate gradient energy (Laplacian / horizontal & vertical difference)
    # High gradient energy = sharp details preserved; Low energy = heavy blur
    diffs = []
    intensities = []
    for y in range(60, 390):
        row = rows[y]
        row_next = rows[y+1]
        for x in range(110, 970):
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
    
    print(f"Top Band Region (Y: 60..390, X: 110..970):")
    print(f"  Mean Luminance: {mean_lum:.2f} (Brightness)")
    print(f"  Luminance StdDev: {std_lum:.2f} (Contrast / Dynamic Range)")
    print(f"  Average Gradient (Edge Energy): {avg_grad:.3f}")
    print(f"  Gradient Variance (Detail Retention): {variance_grad:.3f}")

if __name__ == '__main__':
    # Analyze Watermark
    analyze_watermark('Tape #022 (Reference)', 'out/phase2c_audit/tape022_12s.png')
    analyze_watermark('Tape #023 (Phase 2B Output)', 'out/extracted_frame_100.png')
    
    # Analyze Subtitles
    analyze_subtitles('Tape #022 Single-Line (Reference)', 'out/phase2c_audit/tape022_12s.png')
    analyze_subtitles('Tape #022 Multiline (Reference)', 'out/phase2c_audit/tape022_20s.png')
    analyze_subtitles('Tape #023 Single-Line (Phase 2B Output)', 'out/extracted_frame_100.png')
    analyze_subtitles('Tape #023 Multiline (Phase 2B Output)', 'out/extracted_frame_300.png')
    
    # Analyze Blur
    analyze_blur('Tape #022 (Reference)', 'out/phase2c_audit/tape022_12s.png')
    analyze_blur('Tape #023 (Phase 2B Output)', 'out/extracted_frame_100.png')
