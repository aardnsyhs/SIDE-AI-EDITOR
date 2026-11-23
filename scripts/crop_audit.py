import sys
import struct
import zlib
from pathlib import Path

def parse_png(path):
    with open(path, "rb") as f:
        sig = f.read(8)
        if sig != b"\x89PNG\r\n\x1a\n":
            raise ValueError(f"{path} not PNG")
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
    # rows is list of bytes (RGB24)
    raw = bytearray()
    for r in rows:
        raw.append(0) # filter None
        raw.extend(r)
    compressed = zlib.compress(bytes(raw), 9)
    
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        # IHDR
        ihdr_data = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0) # 8-bit RGB
        f.write(struct.pack(">I", 13) + b"IHDR" + ihdr_data + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr_data) & 0xffffffff))
        # IDAT
        f.write(struct.pack(">I", len(compressed)) + b"IDAT" + compressed + struct.pack(">I", zlib.crc32(b"IDAT" + compressed) & 0xffffffff))
        # IEND
        f.write(struct.pack(">I", 0) + b"IEND" + struct.pack(">I", zlib.crc32(b"IEND") & 0xffffffff))

def crop_image(rows, x1, y1, x2, y2):
    # returns new_w, new_h, new_rows
    new_h = y2 - y1
    new_w = x2 - x1
    new_rows = []
    for y in range(y1, y2):
        row = rows[y]
        new_row = row[x1*3:x2*3]
        new_rows.append(new_row)
    return new_w, new_h, new_rows

def make_side_by_side(rows_a, rows_b, w_a, h_a, w_b, h_b):
    h = min(h_a, h_b)
    w = w_a + w_b
    out_rows = []
    for y in range(h):
        r_a = rows_a[y][:w_a*3]
        r_b = rows_b[y][:w_b*3]
        out_rows.append(r_a + r_b)
    return w, h, out_rows

if __name__ == "__main__":
    out_dir = Path("out/phase2c_audit")
    out_dir.mkdir(parents=True, exist_ok=True)
    
    ref_path = "out/phase2c_audit/tape022_12s.png"
    out_path = "out/extracted_frame_100.png"
    
    w_ref, h_ref, rows_ref = parse_png(ref_path)
    w_out, h_out, rows_out = parse_png(out_path)
    
    # 1. Watermark Crops: X[380, 700], Y[405, 455]
    wm_w_ref, wm_h_ref, wm_ref = crop_image(rows_ref, 380, 405, 700, 455)
    wm_w_out, wm_h_out, wm_out = crop_image(rows_out, 380, 405, 700, 455)
    write_png(out_dir / "crop_wm_tape022.png", wm_w_ref, wm_h_ref, wm_ref)
    write_png(out_dir / "crop_wm_tape023.png", wm_w_out, wm_h_out, wm_out)
    
    sbs_w, sbs_h, sbs_rows = make_side_by_side(wm_ref, wm_out, wm_w_ref, wm_h_ref, wm_w_out, wm_h_out)
    write_png(out_dir / "sbs_watermark_comparison.png", sbs_w, sbs_h, sbs_rows)
    print("Generated sbs_watermark_comparison.png")
    
    # 2. Subtitle Crops: X[80, 1000], Y[1480, 1660]
    sub_w_ref, sub_h_ref, sub_ref = crop_image(rows_ref, 80, 1480, 1000, 1660)
    sub_w_out, sub_h_out, sub_out = crop_image(rows_out, 80, 1480, 1000, 1660)
    write_png(out_dir / "crop_sub_tape022.png", sub_w_ref, sub_h_ref, sub_ref)
    write_png(out_dir / "crop_sub_tape023.png", sub_w_out, sub_h_out, sub_out)
    
    sbs_sub_w, sbs_sub_h, sbs_sub_rows = make_side_by_side(sub_ref, sub_out, sub_w_ref, sub_h_ref, sub_w_out, sub_h_out)
    write_png(out_dir / "sbs_subtitle_comparison.png", sbs_sub_w, sbs_sub_h, sbs_sub_rows)
    print("Generated sbs_subtitle_comparison.png")
    
    # 3. Top Blur Margins: X[100, 980], Y[50, 420]
    blur_w_ref, blur_h_ref, blur_ref = crop_image(rows_ref, 100, 50, 980, 420)
    blur_w_out, blur_h_out, blur_out = crop_image(rows_out, 100, 50, 980, 420)
    write_png(out_dir / "crop_blur_tape022.png", blur_w_ref, blur_h_ref, blur_ref)
    write_png(out_dir / "crop_blur_tape023.png", blur_w_out, blur_h_out, blur_out)
    
    sbs_blur_w, sbs_blur_h, sbs_blur_rows = make_side_by_side(blur_ref, blur_out, blur_w_ref, blur_h_ref, blur_w_out, blur_h_out)
    write_png(out_dir / "sbs_blur_top_comparison.png", sbs_blur_w, sbs_blur_h, sbs_blur_rows)
    print("Generated sbs_blur_top_comparison.png")
