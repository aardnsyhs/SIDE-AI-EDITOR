---
name: python-engineering
description: Python 3.12 engineering, typing, subprocess safety, logging, testing, and Context7 standards for SIDE AI Video Editor.
---

# SIDE Python Engineering Skill

Use before creating or editing any `.py` file or Python test in `D:\SIDE-AI-EDITOR`. Read alongside [AGENTS.md](../../../AGENTS.md) and [ENGINEERING_STANDARDS.md](../../../docs/ENGINEERING_STANDARDS.md).

## 1. Verified Runtime & Environment Baselines

- **Production & Intelligence Runtime (`.venv-intelligence`):** `CPython 3.12.10` (`requirements.txt`). Both `analysis_worker.py` and `render_orchestrator.py` run under `.venv-intelligence\Scripts\python.exe`.
- **Forensics Runtime (`.venv-forensics`):** `CPython 3.12.10` (`requirements-forensics.lock`).
- **Root Test Environment (`.venv`):** Hosts `Python 3.15.2` for stdlib-only checks; do not assume `3.15` features work in `.venv-intelligence` (`3.12.10`).
- **Offline ML & Media Stack ([requirements.txt](../../../requirements.txt)):** `faster-whisper==1.0.3`, `ctranslate2==4.4.0` (depends on `setuptools<81` for `pkg_resources`), `tensorflow-cpu==2.21.0`, `onnxruntime>=1.19.0,<2.0`, `numpy>=1.26.0`, `soundfile>=0.12.0`, `opencv-python==5.1.0.95`, `scenedetect==0.7.3`, plus external FFmpeg/FFprobe `9.0.2`.

## 2. Python 3.12 Idioms & Modern Style

- Target **Python `3.12`** compatibility cleanly (no `3.13+` stdlib or typing features).
- Use `pathlib.Path` for filesystem paths, `dataclasses` or `NamedTuple` for structured records, `with` context managers for files/temp dirs, and `Enum` / `Literal` for finite state values (`PAUSED`, `CANCELED`, `UNKNOWN`).
- Avoid deprecated patterns in new or edited code: no `shell=True`, no `os.system()`, no `pkg_resources` imports in new modules, no bare `except:` clauses.
- Keep configuration single-sourced by reading `config/layout.json`, `config/typography.json`, `config/audio.json`, and [config/hud_ocr.json](../../../config/hud_ocr.json) dynamically rather than duplicating constants.

## 3. Gradual Typing & Explicit Contracts

- Annotate all new or modified function signatures and class attributes using built-in generics (`list[str]`, `dict[str, float]`, `Sequence[Path]`) and PEP 604 unions (`str | None`).
- Keep boundary schemas explicit across Plane 1 (`scripts/intelligence/`), Plane 2 ([render_orchestrator.py](../../../scripts/render_orchestrator.py), [audio_master.py](../../../scripts/audio_master.py), [qa_validate.py](../../../scripts/qa_validate.py)), and Electron JSON stdin/stdout contracts.
- Tooling enforcement ([pyproject.toml](../../../pyproject.toml)): run `npm run py:typecheck` (`mypy 2.4.0` on the configured core data models, audio pipeline, and Stage 4C tests), `npm run py:format:check`, and `npm run py:lint` (`ruff 0.17.3` on governed files). Legacy untouched modules under `scripts/` remain on staged adoption.

## 4. Exception Handling & Structured Diagnostics

- Never silently swallow errors (`except Exception: pass`). Catch specific exceptions (`OSError`, `ValueError`, `json.JSONDecodeError`, `subprocess.TimeoutExpired`, `subprocess.CalledProcessError`).
- When a fail-closed or best-effort component recovers (for example optional HUD OCR in [hud_ocr.py](../../../scripts/intelligence/hud_ocr.py) or `h264_qsv` -> `libx264` fallback in [render_orchestrator.py](../../../scripts/render_orchestrator.py)), log/emit structured context (`job_id`, `candidate_id`, command name, exit code, bounded stderr excerpt) and transition to an explicit documented state (`UNKNOWN`, empty OCR list, or explicit fallback flag).

## 5. Subprocess Safety, Timeouts & Hardware Bounds

- Always spawn `ffmpeg`, `ffprobe`, `powershell`, or child Python processes with `list[str]` arguments (`shell=False`), sanitized paths, and explicit `timeout=` limits.
- Read, decode (`encoding="utf-8", errors="replace"`), and cap captured `stderr` for error reporting; never leave child processes orphaned on cancellation or timeout.
- Respect local hardware constraints (`Intel Core i3-1215U` 2P+4E, `16 GB RAM`, `Intel UHD Graphics`):
  - Keep parallel threads/workers `<= 4` (for example `qa_validate.py` uses `<= 4` total workers).
  - Never assume CUDA, `nvenc`, or discrete VRAM.
  - Keep Whisper (`local_files_only=True` in [whisper_transcriber.py](../../../scripts/intelligence/whisper_transcriber.py)), Silero VAD, YAMNet, and WinRT OCR strictly offline.
- Preserve existing [ffmpeg-pipeline](../ffmpeg-pipeline/SKILL.md) filter graphs and [video-qa](../video-qa/SKILL.md) 7-gate fail-closed behavior.

## 6. Testing & Context7 Lookup Workflow

- **Validation commands:**
  - Targeted tests: `.\.venv-intelligence\Scripts\python.exe -m pytest <test_file> --tb=short`
  - Full Python suite: `.\.venv-intelligence\Scripts\python.exe -m pytest tests/ --tb=short`
  - Cover boundary/negative paths (missing files, invalid JSON, timeout, non-zero FFmpeg exit, fail-closed QA rejections) alongside happy paths.
  - Always report exact `passed, failed, skipped, total` counts (noting pre-existing optional-fixture skips in `tests/forensics/test_ingestion.py` without hiding them).
- **Context7 documentation lookup (installed Python `3.12.10` baseline):**
  1. Resolve with `resolve-library-id(libraryName="Python", query="...")` and inspect `Versions`.
  2. If `v3.12.10` is not listed, disclose explicitly that the exact installed patch version (`3.12.10`) is unavailable in Context7. Query `/python/cpython/v3.12.16` via `query-docs(..., language="Python")` strictly as a **same-minor (`3.12`), different-patch** reference (never describe it as exact-version documentation).
  3. Cross-check any retrieved stdlib signature or behavior against the installed `.venv-intelligence` Python `3.12.10` runtime, local package docstrings, official Python `3.12.10` release notes, and relevant `tests/` before applying changes.
  4. For installed third-party packages (`faster-whisper==1.0.3`, `ctranslate2==4.4.0`, `opencv-python==5.1.0.95`, `scenedetect==0.7.3`), request the exact pinned version in Context7 when indexed; if only a different patch/minor version is indexed, disclose the gap and cross-check `.venv-intelligence\Lib\site-packages\` plus local repository tests.
