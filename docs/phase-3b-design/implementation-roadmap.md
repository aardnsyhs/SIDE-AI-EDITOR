# Phase 3B: Implementation Roadmap and Delivery Slices

**Document Version:** 2.0.0 (Corrected and Frozen)  
**Status:** Architecture Specification (Implementation Not Authorized)  
**Execution Strategy:** Incremental, Bounded, Independently Verifiable Slices

---

## 1. Phased Delivery Strategy

To maintain repository stability and adhere to project governance, Phase 3B is partitioned into four self-contained, sequential delivery slices:

```
+--------------------------------------------------------------------------------+
|  SLICE 3B.1: Media Preparation and Multi-Modal Coarse Triage                   |
|  - FFmpeg chunked audio extractor (16 kHz mono WAV)                            |
|  - Silero VAD v5 (ONNX Runtime) voice activity detector                        |
|  - Piped 360p 1 fps visual motion and cut analyzer                             |
|  - Multi-modal triage ledger (Priority 1, 2A, 2B, 3)                           |
|  - Checkpoint ledger (checkpoint.json) and state machine                       |
|  - RULE: Does NOT drop non-speech footage; establishes evidence streams        |
+--------------------------------------------------------------------------------+
                                       |
                                       v
+--------------------------------------------------------------------------------+
|  SLICE 3B.2: Detailed Audio, Speech, and Acoustic Analysis                     |
|  - faster-whisper INT8 CPU engine (evaluating base-int8 vs small-int8)         |
|  - Indonesian GTA RP slang prompt dictionary (warga, senpi, sultan, tilang)    |
|  - YAMNet (ONNX Runtime) acoustic event classifier                             |
|  - Segment-level confidence and vocal intensity scoring on prioritized slices  |
+--------------------------------------------------------------------------------+
                                       |
                                       v
+--------------------------------------------------------------------------------+
|  SLICE 3B.3: Event Aggregation, Scoring, and Boundary Alignment                |
|  - 3-tier temporal model (Context Window -> Story Event -> Candidate Clip)     |
|  - Adaptive visual fine probing (10 fps local windows around transitions)      |
|  - 5-factor scoring model ($S_{composite}$) with presets and calibration script |
|  - 1D temporal IoU deduplicator (threshold 0.40)                               |
|  - Output structured candidates.json with explainability breakdowns            |
+--------------------------------------------------------------------------------+
                                       |
                                       v
+--------------------------------------------------------------------------------+
|  SLICE 3B.4: Desktop Review Workspace and End-to-End Pipeline Integration     |
|  - Electron IPC bridge (vod:start-analysis, progress streaming, pause/resume)  |
|  - Highlight review workspace React UI (src/app/components/review/)            |
|  - Dual-handle trim timeline, synchronized transcript viewer, candidate cards |
|  - Long-range context viewer and score preset switcher                         |
|  - Handoff to Remotion composition and Intel QSV rendering pipeline            |
+--------------------------------------------------------------------------------+
```

---

## 2. Slice Breakdown and Acceptance Criteria

### 2.1 Slice 3B.1: Media Preparation and Multi-Modal Coarse Triage

**Target Scope:**
- Develop `scripts/intelligence/vod_preparer.py` and `scripts/intelligence/coarse_analyzer.py`.
- Implement non-destructive 16 kHz audio extraction using FFmpeg subprocesses.
- Integrate Silero VAD v5 ONNX for voice presence detection.
- Implement memory-piped 360p 1 fps visual motion analyzer via FFmpeg and OpenCV.
- Build multi-modal triage ledger: assigns intervals into Priority 1, 2A, 2B (silent action/chases), and 3 (ambient).
- Establish JSON state machine checkpointing (`checkpoint.json`).

**Crucial Non-Goal:** Slice 3B.1 must never implement an irreversible filtering strategy that permanently discards non-speech video sections.

**Acceptance Criteria:**
1. Processes 60 minutes of audio/video in under 4 minutes on Intel Core i3-1215U (>= 15x real-time `[AEH]`).
2. Memory consumption does not exceed 350 MB RAM.
3. Correctly categorizes high-motion silent driving intervals into Priority 2B without dropping them.
4. Unit tests pass with synthetic audio and video fixtures.

### 2.2 Slice 3B.2: Detailed Audio, Speech, and Acoustic Analysis

**Target Scope:**
- Develop `scripts/intelligence/detailed_analyzer.py`.
- Integrate `faster-whisper` running on CPU with 4 worker threads.
- Implement model evaluation harness comparing `base-int8` vs `small-int8`.
- Configure GTA V Indonesian roleplay prompt prefix to guide slang spelling (`warga`, `senpi`, `sultan`, `tilang`, `komandan`).
- Integrate YAMNet ONNX for acoustic tagging (laughter, screams, sirens, gunshots, car engines).
- Process prioritized intervals (Priority 1, 2A, 2B).

**Acceptance Criteria:**
1. Transcribes 20 minutes of prioritized audio in under 8 minutes on Intel Core i3-1215U (>= 2.5x real-time `[AEH]`).
2. Working set memory does not exceed 850 MB RAM during transcription.
3. Outputs word-level timestamps and segment confidence scores.
4. Unit tests verify transcript serialization and YAMNet sound event mapping.

### 2.3 Slice 3B.3: Event Aggregation, Scoring, and Boundary Alignment

**Target Scope:**
- Develop `scripts/intelligence/event_aggregator.py` and `scripts/intelligence/candidate_scorer.py`.
- Implement three-tier temporal architecture:
  - Macro: Analysis Context Window (5 to 15 min).
  - Meso: Story Event (1 to 3 min).
  - Micro: Candidate Clip Interval (20 to 90s).
- Implement adaptive visual probing: dynamically sample local $\pm 3.0\text{s}$ windows at 10 fps to determine exact cut boundaries within $\pm 0.1\text{s}$.
- Snap boundaries to speech pauses and visual cuts with mandatory trailing silence buffer (>=1.0s).
- Implement 5-factor scoring model with presets (`Balanced`, `Action`, `Dialogue`) and calibration script.
- Deduplicate overlapping candidates using 1D temporal IoU (threshold 0.40).

**Acceptance Criteria:**
1. Boundary snapping guarantees zero mid-sentence cutoffs and minimum 1.0s trailing buffer.
2. Candidate duration strictly conforms to short-form bounds (20s to 90s).
3. Calibration script adjusts weights against manual test annotations.
4. Unit tests validate scoring math, IoU suppression, and fallback logic.

### 2.4 Slice 3B.4: Desktop Review Workspace and End-to-End Pipeline Integration

**Target Scope:**
- Implement Electron IPC bridge in `electron/main.js` and `electron/preload.js`.
- Build `HighlightReviewWorkspace.tsx` in `src/app/components/review/`.
- Build `MasterPlayer.tsx` with 16:9 and 9:16 vertical crop overlays.
- Build `TrimTimeline.tsx` with dual in/out handles and audio waveform.
- Build `TranscriptViewer.tsx` with live word synchronization.
- Build candidate cards with inspectable sub-scores, presets, and long-range context summary.
- Implement "Approve & Send to Timeline" action passing clip bounds to Remotion and Intel QSV engines.

**Acceptance Criteria:**
1. UI maintains >= 50 fps during active background analysis.
2. User can pause, resume, or cancel running jobs from the UI.
3. Trimming in/out handles immediately updates preview range and duration badges.
4. Approved candidates export valid parameters into `config/` for Remotion composition.
5. All automated unit and UI integration tests pass.
