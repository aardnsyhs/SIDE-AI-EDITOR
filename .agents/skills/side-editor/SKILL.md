---
name: side-editor
description: Ground truth layout, typography, and editing rules for SIDE GTA V Roleplay vertical videos.
---

# SIDE Editing Intelligence Skill

Authoritative Single Source of Truth files live in `config/layout.json`, `config/typography.json`, and `config/audio.json`. Always read those configs dynamically rather than hardcoding visual parameters.

## Canvas & Geometry (`config/layout.json`)
- **Resolution:** `1080x1920` (9:16 vertical), `60.0` fps constant, `bt709`, `yuv420p`.
- **Top Blur Band:** `Y = 0` to `460` (`460 px` height, `gblur=sigma=12`, `brightness_offset: -0.02`).
- **Center Sharp Gameplay:** `Y = 460` to `1460` (`1080x1000 px`, `1.08:1` aspect ratio).
- **Bottom Blur Band:** `Y = 1460` to `1920` (`460 px` height, `gblur=sigma=12`, `brightness_offset: -0.02`).

## Watermark Standards (`config/typography.json`)
- **Text:** `[ SIDE ] • oX` (exact characters and spacing).
- **Font:** `Montserrat` Bold (`font_weight: 700`, `assets/fonts/Montserrat-Bold.ttf`), `38 px`.
- **Color & Opacity:** `rgba(255, 255, 255, 0.90)`.
- **Position:** Centered horizontally (target visual center `X = 539.5`), `anchor_y: 428` (`32 px` above the `Y = 460` seam; target visual center `Y = 430.5`).
- **Shadow & Stroke:** Text shadow disabled (`enabled: false`); no stroke.

## Subtitle Standards (`config/typography.json`)
- **Font:** `Bungee Regular` (`assets/fonts/Bungee-Regular.ttf`), `54 px`, `line_height: 1.2`.
- **Anchor:** Centered horizontally, `anchor_y: 1562`.
- **Styling:**
  - Color: `#FFFFFF`.
  - Outline Stroke: `6.0 px` solid `#000000` (CSS `paint-order: stroke fill`, producing `~3.0 px` exterior border in ASS `Outline=3`).
  - Directional Shadow: Enabled (`offset_x_px: 3`, `offset_y_px: 3`, `blur_px: 4`, `rgba(0, 0, 0, 0.70)`).
  - Casing & Bounds: Strictly `UPPERCASE`, `alignment: center`, `max_width_px: 920`, `safe_margin_x_px: 80`.

## Audio Standards (`config/audio.json`)
- **Stream Format:** `48000 Hz` stereo AAC at `192 kbps`.
- **Loudness & Peak:** Integrated loudness `-16.0 LUFS` (`+/- 1.0 LU`), True Peak ceiling `-2.5 dBTP` (mastering target `-3.0 dBFS`, `LRA <= 3.5`).
- **BGM Ducking:** Mandatory application capability (`bgm_mixing.mandatory: true`); local BGM file attachment per render is optional (`baseline_level_dbfs: -22.0`, speech-triggered `sidechaincompress` ducking `-6.0` to `-14.0 dB` delta, `attack: 50 ms`, `release: 450 ms`).
