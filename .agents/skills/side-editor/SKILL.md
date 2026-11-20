---
name: side-editor
description: Ground truth layout, typography, and editing rules for SIDE GTA V Roleplay TikTok videos.
---

# SIDE Editing Intelligence Skill

## Canvas & Geometry
- **Resolution:** 1080x1920 (9:16 vertical), 60.0 fps progressive.
- **Top Blur Zone:** Y: 0 to 460 (Height: 460 px, Gaussian blur sigma=25, brightness=0.65).
- **Center Sharp Gameplay:** Y: 460 to 1460 (Height: 1000 px, Width: 1080 px). Symmetrical center crop of 16:9 source (1080x1000, 1.08:1 aspect ratio).
- **Bottom Blur Zone:** Y: 1460 to 1920 (Height: 460 px).

## Watermark Standards
- **Text:** `[ SIDE ] • oX` (strict casing and spacing).
- **Font:** Montserrat Bold (700).
- **Position:** Horizontally centered at X = 540, vertically centered at Y = 431 (29 px above gameplay seam).
- **Styling:** Solid white `#FFFFFF`, subtle text shadow, no heavy stroke.

## Subtitle Standards
- **Font:** Bungee Regular (`Bungee RG` / `assets/fonts/Bungee-Regular.ttf`).
- **Position:** Horizontally centered at X = 540.
- **Vertical Anchor:** Vertically centered at **Y = 1562 px** (both single-line and multiline).
- **Styling:**
  - Color: Solid White (`#FFFFFF`).
  - Outline: 3.5 px solid black (`#000000`).
  - Shadow: 2.5 px X, 3.5 px Y, blur 3 px, rgba(0,0,0,0.9).
  - Casing: Strictly 100% UPPERCASE.
  - Max Width: 920 px (80 px safe margins).
- **Pacing:** 3 to 6 words per title card.

## Audio Standards
- **Integrated Loudness:** -16.0 LUFS (+/- 0.5 LUFS).
- **True Peak:** -3.0 dBFS (ceiling: -2.5 dBFS).
- **Mandatory BGM:** Sidechain ducked by -6 to -14 dB under speech (starting reference: -10 dB).
