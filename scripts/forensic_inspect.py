import sys
import struct
import zlib
from pathlib import Path

def parse_png(path):
    with open(path, "rb") as f:
        sig = f.read(8)
        if sig != b"\x89PNG\r\n\x1a\n":
            raise ValueError(f"{path} is not PNG")
        idat = []
        width = height = None
        while True:
            lb = f.read(4)
            if not lb: break
            length = struct.unpack(">I", lb)[0]
            t = f.read(4)
            d = f.read(length)
            f.read(4)
            if t == b"IHDR":
                width, height = struct.unpack(">II", d[:8])
            elif t == b"IDAT":
                idat.append(d)
            elif t == b"IEND":
                break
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

def scan_frame(path):
    w, h, rows = parse_png(path)
    print(f"\n--- Scanning {Path(path).name} ---")
    
    # 1. Watermark check (Y: 410 to 455, X: 350 to 730)
    wm_pts = []
    for y in range(410, 455):
        row = rows[y]
        for x in range(350, 730):
            idx = x * 3
            r, g, b = row[idx], row[idx+1], row[idx+2]
            # Text fill pixels
            if r > 210 and g > 210 and b > 210:
                wm_pts.append((x, y, r, g, b))
                
    if wm_pts:
        xs = [p[0] for p in wm_pts]
        ys = [p[1] for p in wm_pts]
        print(f"Watermark: BBox X[{min(xs)}, {max(xs)}] (W: {max(xs)-min(xs)+1}), Y[{min(ys)}, {max(ys)}] (H: {max(ys)-min(ys)+1}), Center: ({(min(xs)+max(xs))/2:.1f}, {(min(ys)+max(ys))/2:.1f})")
    else:
        print("Watermark: none detected")
        
    # 2. Subtitle check (Y: 1480 to 1700, X: 50 to 1030)
    sub_fill_pts = [] # bright yellow or white
    sub_stroke_pts = [] # black stroke around subtitles
    for y in range(1480, 1700):
        row = rows[y]
        for x in range(50, 1030):
            idx = x * 3
            r, g, b = row[idx], row[idx+1], row[idx+2]
            # Yellow: high R, high G, low B (e.g. R>200, G>200, B<100) or White (R>220, G>220, B>220)
            if (r > 200 and g > 200 and b < 140) or (r > 220 and g > 220 and b > 220):
                sub_fill_pts.append((x, y, r, g, b))
            elif r < 30 and g < 30 and b < 30:
                sub_stroke_pts.append((x, y))
                
    if sub_fill_pts:
        xs = [p[0] for p in sub_fill_pts]
        ys = [p[1] for p in sub_fill_pts]
        # check average color of fill
        avg_r = sum(p[2] for p in sub_fill_pts) / len(sub_fill_pts)
        avg_g = sum(p[3] for p in sub_fill_pts) / len(sub_fill_pts)
        avg_b = sum(p[4] for p in sub_fill_pts) / len(sub_fill_pts)
        print(f"Subtitle: BBox X[{min(xs)}, {max(xs)}] (W: {max(xs)-min(xs)+1}), Y[{min(ys)}, {max(ys)}] (H: {max(ys)-min(ys)+1}), Center: ({(min(xs)+max(xs))/2:.1f}, {(min(ys)+max(ys))/2:.1f})")
        print(f"  Fill Color RGB: ({avg_r:.0f}, {avg_g:.0f}, {avg_b:.0f})")
    else:
        print("Subtitle: none detected")

if __name__ == "__main__":
    for f in sys.argv[1:]:
        scan_frame(f)
