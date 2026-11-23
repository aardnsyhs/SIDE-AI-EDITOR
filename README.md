# SIDE AI Video Editor

Professional-grade reference-driven AI video editing system for GTA V Roleplay TikTok account [@side.ox](https://www.tiktok.com/@side.ox).

## Directory Structure
```
D:\SIDE-AI-EDITOR\
├── .agents/skills/      # Antigravity project skills (side-editor, ffmpeg, qa)
├── .venv/               # Isolated local Python 3.12 virtual environment
├── assets/
│   ├── fonts/           # Verified Bungee-Regular.ttf, Montserrat-Bold.ttf
│   ├── music/           # Curated royalty-free BGM library (by mood)
│   └── watermark/       # Watermark reference templates
├── config/              # Geometry, typography, and audio specifications (Single Source of Truth)
│   ├── layout.json      # Canvas resolution, 3-band layout, Gaussian blur filters
│   ├── typography.json  # Watermark & subtitle typography, sizing, colors, anchors
│   └── audio.json       # Mastering parameters (-16 LUFS, ducking thresholds)
├── scripts/             # Deterministic pipeline scripts
│   ├── qsv_pipeline.py  # Hardware QSV 1080x1920 60fps base video generator
│   ├── audio_master.py  # EBU R128 audio normalization and sidechain ducking
│   ├── qa_validate.py   # Automated 4-gate compliance and regression validator
│   └── verify_tape024.py# Visual diagnostics and contact sheet generator
├── src/                 # Remotion React foundation
│   ├── components/      # Watermark, Subtitle, BackgroundBlur
│   ├── types/           # Shared TypeScript interfaces
│   ├── Composition.tsx  # Dynamic Remotion compositor
│   ├── Root.tsx         # Root composition registry
│   └── index.ts         # Remotion entry point
├── tests/               # Automated regression tests
│   └── test_visual_calibration.py # Calibration & configuration compliance tests
├── package.json         # Node.js dependencies
├── tsconfig.json        # TypeScript configuration
└── requirements.txt     # Python production dependencies
```

## Authoritative Visual Specifications (Phase 2C Calibrated)
- **Canvas:** 1080x1920 @ 60.0 fps (H.264 / Intel QSV, BT.709, YUV420p)
- **Layout:** Symmetrical 460px top blur / 1000px center sharp / 460px bottom blur
- **Background Blur:** FFmpeg `gblur=sigma=12` with brightness adjustment `eq=brightness=-0.02` (Single Source of Truth in `config/layout.json`). Obsolete `boxblur=25:25` and `brightness=-0.15` are deprecated and disabled.
- **Watermark:** `[ SIDE ] • oX`
  - Font: Montserrat Bold 700 (`assets/fonts/Montserrat-Bold.ttf`)
  - Sizing: `38px` font size (target width: $251 \pm 5\text{ px}$, height: $35 \pm 4\text{ px}$)
  - Color & Opacity: `rgba(255, 255, 255, 0.90)` (90% opacity, soft white)
  - Anchor: `anchor_y: 428` (calibrated to target visual center $X=539.5, Y=430.5$)
  - Text Shadow: Disabled (`none`)
- **Subtitles:**
  - Font: Bungee Regular (`assets/fonts/Bungee-Regular.ttf`)
  - Sizing: `54px` font size (target single-line glyph height: $35.5 \pm 2\text{ px}$)
  - Stroke: `3.0px` solid black (`#000000`)
  - Directional Shadow: Disabled (`none`, eliminates outline bloating)
  - Anchor: `anchor_y: 1562` (card center $Y=1562.0 \pm 1.5\text{ px}$)
  - Alignment: Center, uppercase, max width 920px (80px safe horizontal margins)
- **Mastering:** -16.0 LUFS integrated, -2.5 dBFS True Peak, sidechain ducked BGM

## Single Source of Truth Architecture
All rendering components dynamically consume the configuration files in `config/`:
- `config/layout.json` controls canvas geometry, band boundaries, and FFmpeg background blur parameters.
- `config/typography.json` controls fonts, sizes, colors, anchors, and outline weights.
- `scripts/qsv_pipeline.py` loads `config/layout.json` dynamically to assemble the FFmpeg filter graph.
- Remotion components (`Watermark.tsx`, `Subtitle.tsx`, `BackgroundBlur.tsx`) read directly from `config/typography.json` and `config/layout.json`.

## Desktop Application (Phase 3A)

### Prerequisites
- Node.js 20+ and npm
- FFmpeg and FFprobe on the system PATH (required for video probing and import)
- Windows 11

### Launch

**Production mode** (builds renderer then opens Electron):
```bash
npm run app:start
```

**Development mode** (webpack-dev-server + Electron with hot reload):
```bash
npm run app:dev
```

### Local storage structure

The application stores all data under the OS user data directory:

```
%APPDATA%\side-ai-video-editor\side-editor\
  vod-registry.json      # VOD library index (atomic writes)
  media\                 # Copies of imported VOD files
  thumbnails\            # Extracted JPEG thumbnails (one per VOD)
```

Original source files are never modified. Each import copies the VOD into `media\`.

### Supported import formats

Any container FFmpeg can demux. Tested: MP4, MKV, MOV, AVI, WebM, TS.
Formats without a detectable video stream are rejected during validation.

### Running Phase 3A tests

**Full desktop E2E acceptance test** (launches real Electron on Windows, verifies UI, import, integrity, restart persistence, and captures screenshots):
```bash
npm run app:acceptance
```

**Node.js helper unit tests** (no Electron needed):
```bash
npm run app:test
```

**Python import pipeline tests**:
```bash
.venv\Scripts\pytest.exe tests/test_import_pipeline.py -v
```

### Running existing regression tests

Per `AGENTS.md`, execute each suite in its dedicated virtual environment:

**Visual Calibration** (7 tests):
```bash
.venv\Scripts\python.exe -m unittest tests/test_visual_calibration.py
```

**Editing Intelligence** (52 tests):
```bash
.venv-intelligence\Scripts\python.exe -m unittest discover tests/intelligence/
```

**Visual Forensics** (126 tests):
```bash
.venv-forensics\Scripts\python.exe -m unittest discover tests/forensics/
```

---

## How to Run Visual Regression Checks
1. Run automated configuration regression tests:
   ```bash
   .venv\Scripts\python.exe -m unittest tests/test_visual_calibration.py
   ```
2. Run full QA validation (container, audio, configuration, and rendered pixel compliance) against rendered output:
   ```bash
   .venv\Scripts\python.exe scripts/qa_validate.py "out/Tape #024_Phase2C_FinalCalibration.mp4"
   ```

## Safe Procedure for Modifying Visual Identity
1. Always edit `config/typography.json` or `config/layout.json` rather than hardcoding values in scripts or components.
2. Run `python -m unittest tests/test_visual_calibration.py` to confirm schema and boundary compliance.
3. Render a test slice and run `python scripts/qa_validate.py <path_to_test.mp4>` to confirm pixel-level conformance before updating production renders.
