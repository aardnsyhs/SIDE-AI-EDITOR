"""
Measure candidate 1 results
"""
import sys
sys.path.insert(0, ".")
from scripts.verify_tape024 import parse_png, analyze_watermark, analyze_subtitles
from scripts.forensic_investigation_addendum import analyze_directional_shadow, measure_glyph, find_characters

w, h, rows = parse_png("out/test_still_final.png")
print("=== FINAL CANDIDATE MEASUREMENTS (Stroke 6.0px, Filter Drop-Shadow 3 3 4 70%) ===")
wm = analyze_watermark(rows)
print("Watermark:", wm)
sub = analyze_subtitles(rows)
print("Subtitle Geometry:", sub)

# Analyze directional shadow around subtitle
sh = analyze_directional_shadow(rows, (sub['bbox_x'][0], sub['bbox_x'][1]), (sub['bbox_y'][0], sub['bbox_y'][1]))
print("Directional Shadow DR vs UL Delta:", sh['dr_vs_ul_delta'][:8])
print("Directional Shadow R vs L Delta: ", sh['r_vs_l_delta'][:8])
print("Directional Shadow D vs U Delta: ", sh['d_vs_u_delta'][:8])

# Measure individual letters of MENGKUDETA
glyphs = find_characters(rows, 1540, 1585, 160, 690)
labels = ['M', 'E', 'N', 'G', 'K', 'U', 'D', 'E', 'T', 'A']
print("\nMENGKUDETA Glyph Measurements:")
tot_fill = 0
for idx, (gx1, gx2) in enumerate(glyphs[:10]):
    lbl = labels[idx]
    res = measure_glyph(rows, gx1, gx2, 1540, 1585)
    if res:
        tot_fill += res['fill_area']
        fa = res['fill_area']
        bx = res['width_px']
        by = res['height_px']
        st = res['avg_stem_width']
        oa = res['outline_area']
        om = res['outline_mode']
        rat = res['fill_to_outline_ratio']
        print(f"  [{lbl}]: Fill={fa}px, Box={bx}x{by}, Stem={st}px, Outline={oa}px (Mode {om}px), Ratio={rat}")

print(f"\nTotal White Fill for MENGKUDETA: {tot_fill}px")
print(f"Comparison: Tape #022 = 7667px | Tape #024 = 6803px | Cand 1 = {tot_fill}px")
