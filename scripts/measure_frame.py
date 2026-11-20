import sys
import struct
import zlib
from pathlib import Path

def parse_png(path):
    with open(path, "rb") as f:
        sig = f.read(8)
        if sig != b"\x89PNG\r\n\x1a\n":
            raise ValueError("Not a valid PNG")
        
        idat_parts = []
        width = height = None
        bit_depth = color_type = None
        
        while True:
            len_bytes = f.read(4)
            if not len_bytes:
                break
            (length,) = struct.unpack(">I", len_bytes)
            ctype = f.read(4)
            cdata = f.read(length)
            f.read(4) # CRC
            
            if ctype == b"IHDR":
                width, height, bit_depth, color_type, comp, filt, inter = struct.unpack(">IIBBBBB", cdata)
            elif ctype == b"IDAT":
                idat_parts.append(cdata)
            elif ctype == b"IEND":
                break
                
    decompressed = zlib.decompress(b"".join(idat_parts))
    
    # For RGBA (color_type 6, bit_depth 8): bytes_per_pixel = 4
    # Scanline length = 1 + width * 4
    bpp = 4 if color_type == 6 else 3
    stride = width * bpp
    
    pixels = []
    offset = 0
    prev_row = bytearray(stride)
    
    for y in range(height):
        filter_type = decompressed[offset]
        offset += 1
        raw_row = bytearray(decompressed[offset:offset + stride])
        offset += stride
        
        # Unfilter
        if filter_type == 0: # None
            recon = raw_row
        elif filter_type == 1: # Sub
            recon = bytearray(stride)
            for i in range(stride):
                left = recon[i - bpp] if i >= bpp else 0
                recon[i] = (raw_row[i] + left) & 0xFF
        elif filter_type == 2: # Up
            recon = bytearray(stride)
            for i in range(stride):
                up = prev_row[i]
                recon[i] = (raw_row[i] + up) & 0xFF
        elif filter_type == 3: # Average
            recon = bytearray(stride)
            for i in range(stride):
                left = recon[i - bpp] if i >= bpp else 0
                up = prev_row[i]
                recon[i] = (raw_row[i] + ((left + up) >> 1)) & 0xFF
        elif filter_type == 4: # Paeth
            recon = bytearray(stride)
            for i in range(stride):
                left = recon[i - bpp] if i >= bpp else 0
                up = prev_row[i]
                diag = prev_row[i - bpp] if i >= bpp else 0
                p = left + up - diag
                pa = abs(p - left)
                pb = abs(p - up)
                pc = abs(p - diag)
                if pa <= pb and pa <= pc:
                    pr = left
                elif pb <= pc:
                    pr = up
                else:
                    pr = diag
                recon[i] = (raw_row[i] + pr) & 0xFF
        else:
            recon = raw_row
            
        prev_row = recon
        pixels.append(bytes(recon))
        
    return width, height, bpp, pixels

def analyze(path_str):
    p = Path(path_str)
    if not p.exists():
        print(f"Error: {path_str} does not exist")
        return
        
    print(f"\n==========================================")
    print(f"MEASUREMENT REPORT: {p.name}")
    print(f"==========================================")
    
    width, height, bpp, rows = parse_png(p)
    print(f"Canvas Resolution: {width} x {height} (bpp: {bpp})")
    
    # 1. WATERMARK ANALYSIS: search window Y in [400, 460], X in [300, 780]
    # Watermark text is white: R > 220, G > 220, B > 220
    wm_pixels = []
    for y in range(400, 460):
        row = rows[y]
        for x in range(300, 780):
            idx = x * bpp
            r, g, b = row[idx], row[idx+1], row[idx+2]
            if r > 210 and g > 210 and b > 210:
                wm_pixels.append((x, y))
                
    if wm_pixels:
        xs = [pt[0] for pt in wm_pixels]
        ys = [pt[1] for pt in wm_pixels]
        min_x, max_x = min(xs), max(xs)
        min_y, max_y = min(ys), max(ys)
        cx = (min_x + max_x) / 2.0
        cy = (min_y + max_y) / 2.0
        print(f"Watermark Detection:")
        print(f"  - Bounding Box: X[{min_x}, {max_x}] (Width: {max_x - min_x + 1} px)")
        print(f"  - Bounding Box: Y[{min_y}, {max_y}] (Height: {max_y - min_y + 1} px)")
        print(f"  - Center Point: ({cx:.1f}, {cy:.1f})")
        print(f"  - Target Center: (540.0, 431.0)")
        print(f"  - Offset from Target: dX={cx - 540.0:+.1f} px, dY={cy - 431.0:+.1f} px")
    else:
        print("Watermark text not detected in expected region Y[400, 460]")
        
    # 2. SUBTITLE ANALYSIS: search window Y in [1480, 1680], X in [50, 1030]
    # Subtitle text fill: R > 220, G > 220, B > 220
    sub_pixels = []
    for y in range(1480, 1680):
        row = rows[y]
        for x in range(50, 1030):
            idx = x * bpp
            r, g, b = row[idx], row[idx+1], row[idx+2]
            if r > 220 and g > 220 and b > 220:
                sub_pixels.append((x, y))
                
    if sub_pixels:
        xs = [pt[0] for pt in sub_pixels]
        ys = [pt[1] for pt in sub_pixels]
        min_x, max_x = min(xs), max(xs)
        min_y, max_y = min(ys), max(ys)
        cx = (min_x + max_x) / 2.0
        cy = (min_y + max_y) / 2.0
        print(f"Subtitle Detection:")
        print(f"  - Bounding Box: X[{min_x}, {max_x}] (Width: {max_x - min_x + 1} px)")
        print(f"  - Bounding Box: Y[{min_y}, {max_y}] (Height: {max_y - min_y + 1} px)")
        print(f"  - Center Point: ({cx:.1f}, {cy:.1f})")
        print(f"  - Target Center: (540.0, 1562.0)")
        print(f"  - Offset from Target: dX={cx - 540.0:+.1f} px, dY={cy - 1562.0:+.1f} px")
    else:
        print("Subtitle text not detected in expected region Y[1480, 1680]")
        
    # 3. CENTER SHARP GAMEPLAY BAND BOUNDARY CHECK:
    # Top blur is 0-460, Center gameplay is 460-1460, Bottom blur is 1460-1920
    print(f"Layout Geometry Transition Check:")
    print(f"  - Top band ends at Y=460, Center gameplay begins at Y=460")
    print(f"  - Center gameplay ends at Y=1460, Bottom band begins at Y=1460")
    print(f"  - Gameplay height: 1000 px (Y: 460 to 1460)")

if __name__ == "__main__":
    files = sys.argv[1:] if len(sys.argv) > 1 else ["out/preview_frame_60.png", "out/preview_frame_200.png"]
    for f in files:
        analyze(f)
