# SIDE AI Video Editor

Local Windows desktop editor for turning long-form GTA V Roleplay (FiveM) stream VODs into `@side.ox` vertical (9:16) TikTok/Shorts deliverables.

For authoritative requirements and governance, see [PRD.md](PRD.md) and [AGENTS.md](AGENTS.md).

---

## Architecture Overview

SIDE separates probabilistic highlight discovery from deterministic mastering and rendering:

1. **Plane 1: Editing Intelligence (local CPU via `scripts/intelligence/`, or approved remote GPU worker)**
   - Coarse audio triage (Silero VAD ONNX), speech recovery (`Faster-Whisper`, `local_files_only=True`), acoustic detection (YAMNet TFLite), visual motion/scene sampling (`cv2`, `scenedetect`), and offline Windows 11 WinRT HUD OCR ([config/hud_ocr.json](config/hud_ocr.json)).
   - GPU models (Whisper large-v3-turbo, Qwen2.5-VL-7B-Instruct 4-bit) run on a user-operated remote Colab T4 worker; results are imported as files. The desktop app itself makes no network calls in production. See [PRD.md](PRD.md) Section 3.3.1.
   - Candidate windows and scoring breakdowns are strictly advisory and require human review before rendering.
2. **Plane 2: Deterministic Rendering & QA (`scripts/render_orchestrator.py`, `scripts/audio_master.py`, `scripts/qa_validate.py`)**
   - Default production renderer runs a single-pass FFmpeg `libass` + Intel Quick Sync Video (`h264_qsv`) pipeline with explicit CPU `libx264` fallback.
   - Remotion (`src/`) remains available as a secondary composition engine.
   - Audio mastering enforces two-pass EBU R128 loudness normalization with optional local BGM sidechain ducking.
   - Seven fail-closed QA gates validate every render before approved export copy (`vod:save-render-copy`).
3. **Desktop UI (`electron/`, `src/app/`)**
   - React + Electron workspace for local VOD ingest, pause/resume/cancel analysis jobs, candidate triage, 9:16 crop & live `Bungee` subtitle preview, trim timeline, optional BGM attachment, and QA-gated file export.

---

## Visual, Audio, and QA Single Source of Truth

All live previews, Remotion compositions, FFmpeg ASS subtitles, audio graphs, and QA checks read from `config/`:

| Contract | File | Production Invariant |
|---|---|---|
| **Canvas & Bands** | [config/layout.json](config/layout.json) | `1080x1920`, `60 fps`, BT.709, `yuv420p`; top blur `460 px` (`gblur=sigma=12`, brightness `-0.02`), center sharp `1000 px` (`Y=460..1460`), bottom blur `460 px` |
| **Watermark** | [config/typography.json](config/typography.json) | `[ SIDE ] • oX`, `Montserrat` Bold (`700`) `38 px`, `rgba(255, 255, 255, 0.90)`, `anchor_y: 428`, shadow disabled |
| **Subtitles** | [config/typography.json](config/typography.json) | `Bungee Regular` `54 px`, uppercase, `6.0 px` `#000000` stroke (`paint-order: stroke fill`, `~3.0 px` exterior ASS border), shadow enabled (`3, 3, blur 4`, `0.70` alpha), `anchor_y: 1562`, max width `920 px` (`80 px` side margins) |
| **Audio Mastering** | [config/audio.json](config/audio.json) | `48000 Hz` stereo AAC `192 kbps`, `-16.0 LUFS` (`+/- 1.0 LU`), True Peak `<= -2.5 dBTP` (target `-3.0`), `LRA <= 3.5`; mandatory BGM sidechain capability (optional per render) |
| **HUD OCR** | [config/hud_ocr.json](config/hud_ocr.json) | Configured categories: `HUD_KILL_FEED`, `HUD_MONEY_TRANSFER`, `HUD_POLICE_DISPATCH`, `HUD_CHAT_LOG` |
| **QA Gates** | [scripts/qa_validate.py](scripts/qa_validate.py) | 7 fail-closed gates: Container/Codec, Geometry, Frame Rate, Audio Compliance, Watermark & Blur, Subtitles, Duration (`15.0s-90.0s` production) |

---

## Repository Structure

```text
SIDE-AI-EDITOR/
├── AGENTS.md                 # Authoritative governance charter and phase rules
├── PRD.md                    # Authoritative product requirements
├── README.md                 # Project overview, workflows, and verification commands
├── requirements.txt          # Python 3.12 runtime dependencies (.venv-intelligence)
├── requirements-forensics.lock # Hash-pinned Phase 1-2 forensics lock (.venv-forensics)
├── package.json              # Electron + Remotion scripts and dependencies
├── config/                   # Frozen Single Source of Truth JSON specs
├── assets/
│   ├── fonts/                # Bungee-Regular.ttf, Montserrat-Bold.ttf
│   ├── music/                # Empty mood directories (no bundled royalty-free tracks)
│   └── watermark/            # Reference directory
├── electron/                 # Electron main process, preload bridge, lifecycle helpers
├── src/
│   ├── app/                  # React desktop views and highlight review components
│   └── ...                   # Remotion TypeScript compositions
├── scripts/
│   ├── render_orchestrator.py# Default FFmpeg QSV+ASS & Remotion render orchestrator
│   ├── audio_master.py       # EBU R128 mastering & sidechain BGM filter graphs
│   ├── qa_validate.py        # 7-gate automated QA validator
│   ├── qsv_pipeline.py       # Base 3-band video helpers
│   ├── intelligence/         # Analysis worker, VAD, Whisper, YAMNet, OCR, scorer
│   └── forensics/            # Visual forensics analyzers
├── forensics/                # Phase 2 metadata ingestion module & spec
├── data/reference-library/   # 26 curated reference records (5 internal, 21 external)
├── docs/
│   ├── RUNTIME_AND_SETUP.md  # Python 3.12, offline AI models, FFmpeg, OCR, troubleshooting
│   └── phase-3b-design/      # Historical Nov 2026 Phase 3B architecture specs
└── tests/                    # Python pytest suites and Electron unit/UI tests
```

---

## Quickstart & Commands

For complete first-time environment setup (Python `3.12.10`, offline Whisper weights, `.side-cache/models/`, FFmpeg, and Windows WinRT OCR), see [docs/RUNTIME_AND_SETUP.md](docs/RUNTIME_AND_SETUP.md).

### Desktop App

```bash
# Build production UI bundle and launch Electron
npm run app:start

# Development mode (webpack-dev-server + Electron)
npm run app:dev

# Build production renderer bundle only
npm run app:build
```

App state, imported VOD copies, analysis checkpoints, and handoff contracts are stored under:
```text
%APPDATA%\side-ai-video-editor\side-editor\
```
Original source VOD files are never modified. Rendered outputs and `render_results.json` are written under `out\renders\<jobId>\`.

### CLI QA Validation

```powershell
.\.venv-intelligence\Scripts\python.exe scripts\qa_validate.py <video.mp4> [--handoff <render_handoff.json> --candidate <candidate_id>]
```

---

## Verification & Testing

Run tests inside the verified environment without mutating frozen configs:

```powershell
# Full Python suite (in .venv-intelligence on Python 3.12.10)
.\.venv-intelligence\Scripts\python.exe -m pytest tests/ --tb=short -q

# Electron helper, security, IPC, and React workspace tests
npm run app:test
```

Latest verified test baselines:
- Python suite (`pytest tests/`): `365 passed, 44 skipped, 0 failed (409 total)` (`44` optional-media skips in `tests/forensics/test_ingestion.py`).
- Electron suite (`npm run app:test`): `96 passed, 0 failed, 0 skipped (96 total)`.

---

## Current Scope Status & Known Limitations

- **Implemented & Verified:** Local VOD ingest/dedup, bounded offline multi-modal analysis (`subslice_180s.mp4`), interactive review/subtitle editing, FFmpeg fused `h264_qsv` + ASS rendering (`1.1825x` real-time median on 60s reference clip), 7-gate fail-closed QA, and Save-As export delivery.
- **Partial / Synthetic-Only Verification:**
  - `HUD_CHAT_LOG` and `HUD_MONEY_TRANSFER` verified on real gameplay (`subslice_180s.mp4`); `HUD_KILL_FEED` and `HUD_POLICE_DISPATCH` verified via synthetic fixtures only.
  - BGM sidechain mixing verified on synthetic audio and a 12s WAV track mixed with real dialogue; spot-check with user-selected licensed music awaits manual desktop acceptance.
- **Deferred Post-MVP (`PRD.md` Section 6.3 / `AGENTS.md` Section 5):** Multi-hour `2.0x` real-time analysis benchmark (Phase 4D), double-blind Top-5 editorial accuracy evaluation (Phase 4D), optional facecam inset, and Remotion `1.0x` speed parity (`0.0686x` measured).
- **Non-Goals (Not Implemented):** Cloud rendering/QA/publishing (Plane 1 remote analysis excepted, see PRD Section 3.3.1), external media downloads/scrapers, TikTok analytics ingestion, autonomous BGM selection, or adaptive creator learning.

---

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE) for details.
