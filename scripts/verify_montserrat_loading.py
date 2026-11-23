"""
Verify Montserrat Font Loading and Rendered Geometry
"""
import sys
import subprocess
from pathlib import Path

BASE_DIR = Path("D:/SIDE-AI-EDITOR")
SPECIMENS_DIR = BASE_DIR / "out/specimens"
SPECIMENS_DIR.mkdir(parents=True, exist_ok=True)

sys.path.insert(0, str(BASE_DIR))
from scripts.forensic_investigation_addendum import parse_png, get_pixel, measure_glyph, find_characters

output_png = SPECIMENS_DIR / "test_montserrat_rendered.png"

w, h, rows = parse_png(str(output_png))
print(f"Rendered Image: {w}x{h}")

# Find glyphs in test_montserrat_rendered.png
glyphs = find_characters(rows, 50, 120, 20, 500, lum_thresh=150)
print(f"Found {len(glyphs)} glyph intervals: {glyphs}")

labels = ["[", "S", "I", "D", "E", "]", "dot", "o", "X"]
for idx, (gx1, gx2) in enumerate(glyphs[:len(labels)]):
    lbl = labels[idx]
    res = measure_glyph(rows, gx1, gx2, 50, 120, lum_thresh=150)
    if res:
        bx = res['width_px']
        by = res['height_px']
        fa = res['fill_area']
        st = res['avg_stem_width']
        print(f"  Glyph [{lbl}]: BBox={bx}x{by}, Fill={fa}px, Stem={st}px")

# Also measure total bounding box of '[ SIDE ] • oX'
all_white = [(x, y) for y in range(50, 120) for x in range(20, 500) if get_pixel(rows, x, y)[3] > 150]
min_x = min(p[0] for p in all_white)
max_x = max(p[0] for p in all_white)
min_y = min(p[1] for p in all_white)
max_y = max(p[1] for p in all_white)
tot_w = max_x - min_x + 1
tot_h = max_y - min_y + 1
print(f"Total Watermark Bounding Box: {tot_w}x{tot_h} px (Fill: {len(all_white)} px)")
