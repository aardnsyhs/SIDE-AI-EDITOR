# SIDE AI Video Editor

Professional-grade reference-driven AI video editing system for GTA V Roleplay TikTok account [@side.ox](https://www.tiktok.com/@side.ox).

## Directory Structure
```
D:\SIDE-AI-EDITOR\
├── .agents/skills/      # Antigravity project skills (side-editor, ffmpeg, qa)
├── .venv/               # Isolated local Python 3.12 virtual environment
├── assets/
│   ├── fonts/           # Verified Bungee-Regular.ttf
│   ├── music/           # Curated royalty-free BGM library (by mood)
│   └── watermark/       # Watermark reference templates
├── config/              # Geometry, typography, and audio specifications
│   ├── layout.json
│   ├── typography.json
│   └── audio.json
├── scripts/             # Deterministic pipeline scripts
│   ├── qsv_pipeline.py
│   ├── audio_master.py
│   └── qa_validate.py
├── src/                 # Remotion React foundation
│   ├── components/      # Watermark, Subtitle, BackgroundBlur
│   ├── types/
│   ├── Composition.tsx
│   ├── Root.tsx
│   └── index.ts
├── package.json         # Node.js dependencies
├── tsconfig.json        # TypeScript configuration
└── requirements.txt     # Python production dependencies
```

## Baseline Specifications
- **Canvas:** 1080x1920 @ 60.0 fps (H.264 / Intel QSV)
- **Layout:** Symmetrical 460px top blur / 1000px center sharp / 460px bottom blur
- **Watermark:** `[ SIDE ] • oX` (Montserrat Bold @ Y=431)
- **Subtitles:** Bungee Regular (Bungee RG @ Y=1562)
- **Mastering:** -16.0 LUFS, -3.0 dBFS True Peak, sidechain ducked BGM
