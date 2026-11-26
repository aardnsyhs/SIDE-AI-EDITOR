# Private Runtime & Environment Setup Guide

Internal setup and troubleshooting reference for `SIDE AI Video Editor` on Windows 11.

---

## 1. Python Environments & Dependency Classification

SIDE separates Python dependencies cleanly by subsystem:

1. **`.venv-intelligence` (Active Desktop & Intelligence Runtime - Required)**
   - **Supported Python Version:** `CPython 3.12.10` (`tensorflow-cpu==2.21.0`, `numpy>=1.26.0`, and `ctranslate2==4.4.0` target Python 3.12).
   - **Base Interpreter (Local):** `out\forensics\runtime\python-3.12.10\tools\python.exe` (or standalone CPython 3.12.10 Windows x64). System `py` launcher may default to Python `3.15`; do not build `.venv-intelligence` with Python `3.15`.
   - **Declared Production Packages (`requirements.txt`):**
     - `faster-whisper==1.0.3`, `ctranslate2==4.4.0`, `setuptools<81` (required on Windows because `ctranslate2==4.4.0` imports `pkg_resources`)
     - `tensorflow-cpu==2.21.0`, `onnxruntime>=1.19.0,<2.0`, `numpy>=1.26.0`, `soundfile>=0.12.0`
     - `opencv-python==5.1.0.95` (unconditionally imported by `scripts/intelligence/hud_ocr.py`)
     - `scenedetect==0.7.3` (unconditionally imported by `scripts/intelligence/pacing_analyzer.py` for reference-library indexing and intelligence tests)
   - **Create & Install:**
     ```powershell
     .\out\forensics\runtime\python-3.12.10\tools\python.exe -m venv .venv-intelligence
     .\.venv-intelligence\Scripts\python.exe -m pip install -r requirements.txt
     ```
   - **Optional & Dev-Only Packages:**
     - `pytest>=9.0.0`: development/test runner only (`.\.venv-intelligence\Scripts\python.exe -m pip install pytest==9.2.0` when running `pytest tests/`).
     - `psutil>=7.0.0`: optional standalone CLI benchmark (`scripts/intelligence/benchmark_audio.py`).

2. **`.venv-forensics` (Phase 1-2 Ingestion & Forensics - Separate)**
   - Phase 1-2 metadata ingestion uses hash-pinned `requirements-forensics.lock` (`jsonschema==4.23.0` closure) under Python `3.12.10`.
   - Phase 4 forensic analyzers (`scripts/forensics/`) use `numpy`, `opencv-python`, and guarded optional `pillow`.

3. **`.venv` (Root Test Environment)**
   - Currently hosts Python `3.15.2` with `pytest` for stdlib-only top-level utilities. Note that `electron/main.js` spawns both `analysis_worker.py` and `render_orchestrator.py` via `.venv-intelligence\Scripts\python.exe`.

---

## 2. Node.js, FFmpeg, and Intel QSV

- **Node.js:** `v20+` (`v26.13.1` verified). Run `npm install` at repo root.
- **FFmpeg & FFprobe:** `9.0.2` verified (`ffmpeg` and `ffprobe` must be available on Windows `PATH`).
- **Verify Hardware Encoding (`h264_qsv`):**
  ```powershell
  ffmpeg -hide_banner -encoders | Select-String h264_qsv
  ```
  If `h264_qsv` is unavailable, `scripts/render_orchestrator.py` falls back explicitly to software `libx264`.

---

## 3. Offline AI Model Staging

All inference runs offline (`local_files_only=True`). Populate local model files before running VOD analysis:

1. **`.side-cache/models/` (Repository-Local Models):**
   - `silero_vad.onnx` (~2.10 MB): Silero VAD v5 ONNX weights used by `coarse_analyzer.py`.
   - `yamnet\yamnet.tflite` (~3.94 MB): YAMNet TFLite model used by `yamnet_classifier.py`.
2. **Faster-Whisper (`base` INT8 CPU default in `scripts/intelligence/whisper_transcriber.py`):**
   - `WhisperSpeechTranscriber` checks `.side-cache\models\faster-whisper-base\model.bin` first, then falls back to the local HuggingFace hub cache:
     `%USERPROFILE%\.cache\huggingface\hub\models--Systran--faster-whisper-base`
   - Ensure one of those two local directories is populated offline before analysis; missing models fail explicitly rather than downloading unverified weights at runtime.

---

## 4. Windows 11 WinRT OCR Prerequisite (`scripts/intelligence/hud_ocr.py`)

GTA V RP HUD OCR runs locally via PowerShell using `Windows.Media.Ocr.OcrEngine::TryCreateFromUserProfileLanguages()` (no network calls).
- Ensure an English Windows OCR language pack (`en-US` or `en-GB`) is installed in Windows 11 Settings (Time & Language -> Language & region).
- Quick check in PowerShell:
  ```powershell
  powershell -NoProfile -Command "[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null; [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages().RecognizerLanguage.LanguageTag"
  ```
- If WinRT OCR returns null or fails to start, `HudOcrAnalyzer` fails closed to empty OCR events without crashing analysis.

---

## 5. Launching & Troubleshooting

- **Launch desktop application:** `npm run app:start` (builds webpack bundle and opens Electron).
- **Development reload:** `npm run app:dev`.
- **Desktop E2E smoke test:** `npm run app:acceptance`.

| Symptom | Cause | Fix |
|---|---|---|
| `ModuleNotFoundError: No module named 'pkg_resources'` | `setuptools >= 81` removed `pkg_resources` needed by `ctranslate2==4.4.0` on Windows | Install `setuptools<81` (`requirements.txt` pins this automatically) |
| `Faster-Whisper model 'base' failed to load offline` | Neither `.side-cache\models\faster-whisper-base` nor local HF cache has the CTranslate2 model | Stage `faster-whisper-base` locally in `.side-cache\models\` or HF cache |
| `FFprobe was not found on PATH` in Settings | `ffmpeg` / `ffprobe` missing from Windows `PATH` | Add FFmpeg `bin\` directory to Windows `PATH` and restart terminal/app |
| `No module named 'cv2'` or `'scenedetect'` | `.venv-intelligence` built from older `requirements.txt` or wrong Python interpreter | Rebuild/update `.venv-intelligence` with Python `3.12.10` and `pip install -r requirements.txt` |
