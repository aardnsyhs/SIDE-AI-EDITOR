# Phase 3B: Technology Evaluation Matrix and Licensing Specification

**Document Version:** 2.0.0 (Corrected and Frozen)  
**Target Architecture:** Windows 11, Intel Core i3-1215U (2P+4E, 8 threads), 16 GB DDR4, Intel UHD Graphics  
**Python Runtime Baseline:** `.venv-intelligence` (Python 3.12.10) for ML runtimes; `.venv` (Python 3.15.2) for Electron host helpers

---

## 1. Epistemic Labeling Standards

All technology evaluations carry explicit epistemic labels:
- `[VLM]` Verified Local Measurement: Tested and measured directly on the local workstation.
- `[OPS]` Official Project Specification: Sourced from official project documentation or repository license text.
- `[TPB]` Third-Party Benchmark: Reported by public academic or industry benchmarks on comparable hardware.
- `[AEH]` Analytical Estimation for Target Hardware: Calculated specifically for the Intel Core i3-1215U (15W TDP, 2P+4E cores, AVX2 support, 16 GB DDR4).

---

## 2. Technology and Model Evaluation Matrix

Every entry distinguishes its **code license** from its **pretrained model / weights license**:

| Component & Role | Code License | Model / Weights License | Win 11 / Py 3.12 Compatibility | Resource Footprint | Epistemic Label & Architectural Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **FFmpeg 7.x** (Demux, Audio Extraction, Downscaling) | LGPL v2.1+ (or GPL v2+ with `--enable-gpl`) | N/A (Executable) | Native Win64 executable | CPU: ~3-5%<br>RAM: ~50 MB | `[OPS]` **RECOMMENDED.** Fast, robust, non-destructive PCM extraction and frame downscaling. |
| **Silero VAD v5** (Voice Activity Detection) | MIT | MIT | Precompiled ONNX Runtime (Py 3.12) | CPU: ~8-12% (1 thread)<br>RAM: ~80 MB | `[VLM]` **RECOMMENDED.** Speech detection at >30x real-time. Zero GPU required. |
| **PySceneDetect + OpenCV** (Visual Motion & Cuts) | BSD-3 (PySceneDetect), Apache-2.0 (OpenCV) | N/A (Algorithmic) | Verified wheels on Py 3.12 | CPU: ~15-25% (2 threads)<br>RAM: ~120 MB | `[OPS]` **RECOMMENDED.** Content-aware visual cut and motion detection on downscaled frames. |
| **faster-whisper (base-int8)** (Speech-to-Text Baseline) | MIT (faster-whisper & CTranslate2) | Apache-2.0 (OpenAI Whisper weights) | CTranslate2 AVX2 wheels on Py 3.12 | CPU: ~40-60% (4 threads)<br>RAM: ~150 MB | `[AEH]` **RECOMMENDED INITIAL BASELINE.** ~6.0x real-time on CPU. Fast, low memory footprint. |
| **faster-whisper (small-int8)** (Speech-to-Text Comparison) | MIT (faster-whisper & CTranslate2) | Apache-2.0 (OpenAI Whisper weights) | CTranslate2 AVX2 wheels on Py 3.12 | CPU: ~65-80% (4 threads)<br>RAM: ~480 MB | `[AEH]` **EVALUATION BENCHMARK.** ~3.5x real-time on CPU. Higher Indonesian slang accuracy. |
| **YAMNet** (Acoustic Sound Classification) | Apache-2.0 (TensorFlow models) | Apache-2.0 (Weights) | ONNX Runtime (Py 3.12) | CPU: ~10% (1 thread)<br>RAM: ~60 MB | `[OPS]` **RECOMMENDED.** 521 audio event classes (sirens, screams, gunshots, laughter). |
| **Qwen2.5-1.5B-Instruct** (Narrative Arc Tagging) | Apache-2.0 | Apache-2.0 | llama-cpp-python / ONNX (Py 3.12) | CPU: ~75% (4 threads)<br>RAM: ~1,200 MB | `[OPS]` / `[AEH]` **OPTIONAL RESEARCH ONLY.** Excluded from initial mandatory pipeline. |
| **Electron + React** (Desktop Review Workspace) | MIT | N/A | Windows 11 Native Node v26.13.1 | CPU: ~1-3% idle<br>RAM: ~350 MB | `[VLM]` **RECOMMENDED.** Existing Phase 3A desktop application foundation. |
| **Remotion Compositor** (Brand Layout & Text Engine) | Remotion License (Proprietary / Free License) | N/A | Node.js v20+ / Windows 11 | CPU: Shared<br>RAM: ~400 MB | `[OPS]` / `[VLM]` **RECOMMENDED (GOVERNED).** Calibrated 3-band layout and typography. |
| **Intel QSV Hardware Encoding** (Final 9:16 Render) | LGPL / Apache-2.0 (FFmpeg / oneVPL) | Intel Graphics Driver | Windows 11 Intel UHD Driver | GPU: QSV HW Pipe<br>CPU: ~10% | `[VLM]` **RECOMMENDED.** Fast, hardware-accelerated H.264 export. |

---

## 3. Detailed Licensing and Commercial Governance

### 3.1 Remotion License Classification (Correction)
- **Previous Classification:** Erroneously labeled as "Custom / LGPL" or OSI open source.
- **Authoritative Classification:** Remotion is licensed under the **Remotion License**, a proprietary source-available license.
- **Free License Terms:** Free for individuals and companies with up to 3 employees and less than $1,000,000 in annual revenue or funding.
- **Commercial Obligations:** Commercial entities exceeding these thresholds require a paid Remotion Company License.
- **Separation from FFmpeg and QSV:** Remotion runs in the Node.js rendering layer (`src/`). It is strictly decoupled from the FFmpeg Intel QSV encoding script (`scripts/qsv_pipeline.py`, licensed under LGPL/GPL).

### 3.2 Speech-to-Text Model Licensing
- `faster-whisper` and its underlying runtime `CTranslate2` are licensed under the MIT license.
- OpenAI Whisper model weights (`base`, `small`, etc.) are licensed under the Apache License 2.0.
- Commercial use is unrestricted under both licenses.

### 3.3 Acoustic and Visual Model Licensing
- `Silero VAD v5`: MIT license for both code and ONNX weights.
- `YAMNet`: Apache-2.0 license for both code and model weights.
- `PySceneDetect`: BSD 3-Clause license.
- `OpenCV`: Apache-2.0 license.

---

## 4. Python Environment Architecture

The repository enforces three distinct virtual environments to prevent binary incompatibilities:

1. **Host Helper Environment (`.venv`):**
   - Python Version: `3.15.2` (System default on host).
   - Scope: Runs Phase 3A Electron video probing helper (`src/app/server/probe.py`) and visual calibration regression tests.
2. **Intelligence and ML Environment (`.venv-intelligence`):**
   - Python Version: `3.12.10`.
   - Scope: Dedicated environment for Editing Intelligence (Phase 2A) and Full VOD Analysis (Phase 3B).
   - Rationale: C-extension packages (`ctranslate2`, `onnxruntime`, `scenedetect`, `numpy`, `scipy`) provide stable, precompiled Windows binary wheels for Python 3.12.
3. **Forensics Environment (`.venv-forensics`):**
   - Python Version: `3.12.10`.
   - Scope: Isolated environment locked to `requirements-forensics.lock` for 7-gate visual calibration.

Phase 3B background workers must execute exclusively within `.venv-intelligence` (Python 3.12.10).
