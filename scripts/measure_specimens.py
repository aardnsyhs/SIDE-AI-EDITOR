"""
Measure typography specimens
"""
import sys
sys.path.insert(0, ".")
from scripts.forensic_investigation_addendum import parse_png, get_pixel, measure_glyph

w, h, rows = parse_png('out/specimens/subtitle_specimens.png')
print(f"Specimens rendered: {w}x{h}")

# Find y ranges for the 4 lines of text
lines = [
    ('1. Baseline (3px, no paint-order)', (40, 160)),
    ('2. Outer Stroke (6px, paint-order: stroke fill)', (170, 290)),
    ('3. Candidate A (Outer 6px + Shadow 3px 3px 4px 70%)', (300, 420)),
    ('4. Candidate B (Outer 6px + Shadow 2px 3px 3px 75%)', (430, 550))
]

for label, y_range in lines:
    res_m = measure_glyph(rows, 30, 75, y_range[0], y_range[1])
    res_e = measure_glyph(rows, 75, 115, y_range[0], y_range[1])
    res_t = measure_glyph(rows, 350, 390, y_range[0], y_range[1])
    
    white_fill_total = sum(
        1 for y in range(y_range[0], y_range[1])
        for x in range(30, 510)
        if get_pixel(rows, x, y)[3] > 180
    )
    
    print(f"=== {label} ===")
    print(f"  Total White Fill (MENGKUDETA): {white_fill_total} px")
    if res_m:
        print(f"  [M] Fill: {res_m['fill_area']} px, Stem: {res_m['avg_stem_width']} px, Box: {res_m['width_px']}x{res_m['height_px']}")
    if res_e:
        print(f"  [E] Fill: {res_e['fill_area']} px, Stem: {res_e['avg_stem_width']} px, Box: {res_e['width_px']}x{res_e['height_px']}")
    if res_t:
        print(f"  [T] Fill: {res_t['fill_area']} px, Stem: {res_t['avg_stem_width']} px, Box: {res_t['width_px']}x{res_t['height_px']}")
