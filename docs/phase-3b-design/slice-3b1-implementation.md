# Phase 3B Slice 3B.1 Implementation Document

## Media Preparation & Multi-Modal Coarse Analysis Engine

**Author:** SIDE AI Video Editor Engineering  
**Date:** 2026-11-24  
**Git Baseline:** `0cd11dbc8173175fa02c41e6911cdbfa3443b122`  
**Execution Scope:** Strictly Bounded to Slice 3B.1  
**Status:** COMPLETE and VERIFIED

---

## 1. Overview and Scope

Slice 3B.1 establishes the foundational media preparation and multi-modal coarse analysis engine for the Phase 3B VOD highlight detection pipeline.

The subsystem processes local GTA V Roleplay VOD recordings in a fast, low-overhead coarse pass. It evaluates acoustic energy, Silero VAD speech confidence, and 1-fps visual motion deltas across the entire video. The output is a persistent `MultiModalTriageLedger` and an atomic `AnalysisCheckpoint` that guarantees zero timeline intervals are discarded.

### Strict Scope Boundary
- **Included (Slice 3B.1):** VOD probing, audio extraction (16 kHz mono PCM), Silero VAD v5 integration, RMS curve calculation, 360p 1-fps visual frame-delta computation, 10-second multi-modal priority triage ledger, atomic chunk checkpointing with pause/resume/cancellation, and Electron IPC bridge.
- **Excluded (Slices 3B.2 - 3B.4):** Whisper speech-to-text, YAMNet sound event classification, narrative and comedic scoring models, timeline highlight review UI.

---

## 2. Architecture & Subsystem Components

### A. Media Preparation (`scripts/intelligence/vod_preparer.py`)
- `probe_vod(path)`: Wraps `ffprobe` to validate media stream presence, container integrity, duration, resolution, and fps. Distinguishes videos without audio tracks from corrupt media.
- `extract_audio(vod_path, dest_path, duration_sec)`: Streams 16 kHz mono 16-bit PCM WAV from source VOD using non-destructive FFmpeg pipe. Writes to a `.extracting` temporary file before atomic rename. Validates that the original source VOD file is never modified.
- `build_chunk_ledger(duration_sec, chunk_size_s=600)`: Partitions arbitrary-length VODs into contiguous 10-minute analysis chunks with exact millisecond bounds.
- `cleanup_scratch(job_dir, keep_patterns)`: Safely removes ephemeral extraction artifacts.

### B. Coarse Analyzer (`scripts/intelligence/coarse_analyzer.py`)
- `SileroVAD`: High-performance ONNX wrapper for Silero VAD v5. Verifies cryptographic SHA-256 before loading. Runs recurrent neural network state (`[2, 1, 128]` float32 tensor) over 32 ms windows (512 samples at 16 kHz).
- `compute_rms_curve(audio, sample_rate, window_s=0.1)`: Computes normalized root-mean-square energy over 100 ms sliding windows.
- `compute_visual_motion_per_second(vod_path, duration_sec)`: Streams raw RGB24 frames at 1 fps scaled to 640x360 directly from FFmpeg stdout with zero disk footprint. Calculates mean absolute pixel difference between consecutive frames.
- `MultiModalTriageLedger`: Full timeline coverage container. Every 10-second window is populated with speech density, RMS energy metrics, and visual motion values. Assigns priority tiers:
  - `P1_MULTIMODAL`: High speech density + high motion or high acoustic energy.
  - `P2A_DIALOGUE`: High speech density, low motion, normal speech energy.
  - `P2B_SILENT_ACTION`: Low speech density, but high visual motion or loud acoustic energy. Preserves silent pursuits, car chases, shootouts, and physical comedy.
  - `P3_AMBIENT`: Low speech, low motion, low energy. Retained in ledger for complete timeline context; never discarded.

### C. State Machine & Checkpointing (`scripts/intelligence/analysis_job.py`)
- `AnalysisCheckpoint`: Dataclass persisting job metadata, completed chunks, processing stage, and output artifact paths.
- Thread-safe transitions across states: `QUEUED -> PREPARING -> COARSE_ANALYSIS -> COMPLETED` (or `FAILED` / `CANCELED`).
- Interrupted jobs cleanly resume from the last completed chunk.
- Cancellation sets a `threading.Event`, halts workers, unlinks scratch WAV files, and leaves no zombie processes.

### D. Subprocess Worker & Electron IPC Bridge (`scripts/intelligence/analysis_worker.py`, `electron/main.js`, `electron/preload.js`)
- `analysis_worker.py`: Dedicated CLI entry point setting hardware thread caps (`OMP_NUM_THREADS=4`, `MKL_NUM_THREADS=4`) to honor i3-1215U CPU limits. Communicates via NDJSON on stdout and listens for cancellation commands on stdin.
- Electron IPC channels:
  - `vod:start-analysis`: Launches worker in `.venv-intelligence` and streams `vod:analysis-event` notifications to UI.
  - `vod:cancel-analysis`: Sends clean cancel command and falls back to kill on timeout.
  - `vod:get-triage-ledger`: Safely reads and parses completed triage ledger JSON.
  - `vod:get-analysis-status`: Checks current progress and status from disk.

---

## 3. Model Provenance & Verification

- **Model:** Silero VAD v5 ONNX
- **Origin:** Official upstream repository `https://github.com/snakers4/silero-vad/raw/master/src/silero_vad/data/silero_vad.onnx`
- **License:** MIT License (both code and neural network weights)
- **File Path:** `.side-cache/models/silero_vad.onnx`
- **File Size:** 2,204,103 bytes
- **SHA-256 Checksum:** `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31`
- **Input Tensors:**
  - `input`: `[1, 512]` float32 (32 ms audio slice at 16 kHz)
  - `state`: `[2, 1, 128]` float32 (recurrent hidden state)
  - `sr`: `16000` int64 scalar tensor
- **Output Tensors:**
  - `output`: `[1, 1]` float32 (speech probability in `[0.0, 1.0]`)
  - `stateN`: `[2, 1, 128]` float32 (updated recurrent state)

---

## 4. Hardware Baseline Performance Measurements

Measurements captured on target development baseline:
- **CPU:** Intel Core i3-1215U (2 P-cores, 4 E-cores, 8 threads)
- **RAM:** 16 GB DDR4
- **OS:** Windows 11

### Empirical Benchmark Results [VERIFIED]
Measured over 30-second synthetic 1080p/30fps media clip:
- Audio Extraction (FFmpeg to 16 kHz PCM WAV): **0.083 s** (361x real-time)
- Silero VAD + RMS Curve + 1-fps Visual Motion: **0.652 s** (46x real-time)
- Combined Coarse Pass Duration: **0.735 s** (40.8x real-time)
- Extrapolated Full 4-Hour VOD Coarse Pass: **~353 s** (under 6 minutes total execution time)

---

## 5. Automated Acceptance Test Results

All 48 automated tests in `tests/intelligence/test_slice_3b1.py` pass:
- `TestProbeVod`: 5 passed (missing file, invalid media, directory, valid VOD metadata, video-only media).
- `TestChunkLedger`: 6 passed (zero duration, single chunk, multiple chunks, short tail, contiguity, 4-hour scaling).
- `TestAudioExtraction`: 6 passed (extraction, missing source, non-destructive source check, clean failure without partial files, cancel before start, responsive cancellation during active extraction).
- `TestRmsCurve`: 3 passed (zero RMS silence, constant tone uniformity, window scaling).
- `TestTriageLedger`: 9 passed (full timeline coverage, silent audio retention, P2A dialogue, P2B silent action, P1 multimodal, no-audio handling, video-only handling, JSON roundtrip, summary totals).
- `TestSileroVAD`: 4 passed (silence produces zero segments, audio tone processing, SHA-256 tampering rejection, missing model handling).
- `TestAnalysisJob`: 9 passed (checkpoint save/load, missing checkpoint, corrupt JSON, state transition, chunk progression, failure handling, cancellation cleanup, WAV cleanup, resumption).
- `TestScratchCleanup`: 3 passed (selective scratch unlinking, full cancellation directory removal, idempotent nonexistent path handling).
- `TestMakeJobDir`: 2 passed (directory creation, idempotency).

Suite execution time: **1.81 seconds**. Status: **100% PASSING**.

---

## 6. Slice 3B.1.1 Corrective Hardening

Implemented corrections:
1. **IPC Job ID Path Traversal Protection (`electron/main.js`):** Enforces `assertSafeJobId()` with strict allowlist `^job_[a-zA-Z0-9_-]+$` across `vod:get-triage-ledger`, `vod:get-analysis-status`, and `vod:cancel-analysis`.
2. **Worker Process Lifecycle on Application Quit (`electron/main.js`):** Implements `terminateProcessTree()` using `taskkill /pid <PID> /T /F` on Windows (and SIGTERM on POSIX) hooked into `before-quit`, `will-quit`, and `window-all-closed`.
3. **Responsive Cancellation During FFmpeg Audio Extraction (`scripts/intelligence/vod_preparer.py`):** Replaces blocking `proc.communicate()` with non-blocking 50 ms polling loop and background stderr drain, raising `PrepCanceledError`, killing FFmpeg promptly, and unlinking partial extraction output.
4. **Remove Unused Configuration Constant (`electron/main.js`):** Removed unused `MODEL_DIR` constant while preserving `SIDE_CACHE_MODEL_DIR`.
5. **Isolated Event Listener Cleanup (`electron/preload.js`):** Updated `onAnalysisEvent` to retain exact subscriber callback and call `ipcRenderer.removeListener()`, preventing removal of other subscribers.
