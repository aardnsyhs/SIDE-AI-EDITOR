# Phase 3B: Benchmark and Acceptance Plan

**Document Version:** 2.0.0 (Corrected and Frozen)  
**Target Architecture:** Intel Core i3-1215U / 16 GB DDR4 / Windows 11  
**Scope:** Verification Criteria, Test Datasets, Performance Metrics, Quality Gates

---

## 1. Test Datasets and Calibration Corpus

All testing, benchmarking, and quality evaluations are local-first. External web scraping, YouTube downloading, or unauthorized media acquisition is strictly forbidden.

### 1.1 Authorized Benchmark Datasets

| Dataset Identifier | Nature of Media | Duration | Source / Provenance | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `corpus-internal-gt` | Internal Ground Truth Records | 5 records (~1-2m each) | `data/reference-library/` | Ground truth for brand geometry, subtitle cadence, and visual invariants. |
| `fixture-synth-short` | Synthetic GTA RP Audio/Visual Stream | 15 minutes | Locally generated via FFmpeg + TTS fixtures | Boundary clipping, VAD sensitivity, multi-modal triage, and IPC event stress testing. |
| `fixture-synth-long` | Synthetic GTA RP Multi-Scene VOD | 60 minutes | Locally generated multi-speaker roleplay simulation | Memory leak detection, checkpoint pause/resume, and ASR throughput measurement. |
| `local-user-vod` | Local GTA V RP Stream Recording | 2 to 4 hours | Provided directly by user in local storage | End-to-end acceptance testing under real gaming conditions. |

---

## 2. Target Metrics and Verification Thresholds

To pass Phase 3B acceptance, the analysis engine and UI must satisfy all quantitative thresholds on the reference hardware (Intel Core i3-1215U, 16 GB RAM).

### 2.1 Execution Speed and Throughput

All throughput targets carry epistemic labels (`[AEH]` Analytical Estimation for Target Hardware, `[OPS]` Official Project Specification):

| Pipeline Stage | Metric | Minimum Acceptable | Target Threshold | Epistemic Label & Verification Method |
| :--- | :--- | :--- | :--- | :--- |
| **Stage 1 (Prep)** | Extraction Speed | >= 25x real-time | >= 40x real-time | `[OPS]` Benchmark FFmpeg PCM audio extraction. |
| **Stage 2 (Coarse)** | VAD + 360p 1 fps Motion Speed | >= 12x real-time | >= 18x real-time | `[AEH]` Process 60-minute synthetic stream on 4 threads. |
| **Stage 3 (Detailed)** | Whisper INT8 + YAMNet | >= 2.5x real-time | >= 3.5x real-time | `[AEH]` Measure transcription on prioritized intervals. |
| **End-to-End Run** | Total Analysis Time (4h VOD) | <= 60 minutes | <= 45 minutes | `[AEH]` Full pipeline execution from start to candidate list. |

### 2.2 System Resource Governance

| Resource Metric | Maximum Bound | Target Budget | Epistemic Label & Verification Method |
| :--- | :--- | :--- | :--- |
| **Peak Analysis RAM** | <= 2,250 MB | <= 1,800 MB | `[AEH]` Windows Performance Monitor / `psutil` sampling. |
| **System RAM Under Load** | <= 10,000 MB | <= 8,500 MB | `[AEH]` Ensure zero disk paging / swap thrashing. |
| **Worker CPU Allocation** | <= 4 Threads | 4 Threads (`OMP=4`)| `[OPS]` Verify thread pool settings in Python worker. |
| **Desktop UI Frame Rate** | >= 50 fps | >= 58 fps | `[AEH]` Chromium DevTools FPS meter during active analysis. |
| **Disk Scratch Usage** | <= 1,500 MB | <= 1,200 MB per 4h VOD | `[AEH]` Measure `.side-cache/vod-analysis/` size. |

### 2.3 Editorial Quality and Boundary Accuracy

| Quality Dimension | Metric | Acceptance Threshold | Failure Condition |
| :--- | :--- | :--- | :--- |
| **In-Point Onset Accuracy** | Absolute delta from speech onset | Mean delta <= 1.0s; Max <= 2.0s | Clipping the first syllable of dialogue. |
| **Out-Point Trailing Buffer** | Trailing silence after final speech | Minimum 1.0s; Maximum 2.5s | Cutting off concluding sentence or punchline. |
| **Candidate Duration** | Time span between In and Out | 20s to 90s (Preferred: 30s-60s) | Generating fragments < 20s or blocks > 90s. |
| **Dialogue Candidate Recall** | Detection of marked speech moments | >= 80% on reference corpus | Missing key conversational arguments or funny banter. |
| **Silent Action Recall** | Detection of chases / shootouts | >= 75% on reference corpus | Missing major non-speech pursuits or stunts. |
| **Candidate Precision** | Human editorial viability | >= 70% rated "ready to edit" | >30% false positives (quiet driving or loading screens). |

---

## 3. Automated Regression and Acceptance Test Suite

Phase 3B requires four levels of automated tests located in `tests/intelligence/` and `tests/electron/`:

```
tests/
├── intelligence/
│   ├── test_vod_preparer.py         # Tests Stage 1 FFmpeg audio extraction & chunking
│   ├── test_coarse_analyzer.py      # Tests Stage 2 Silero VAD & 360p 1 fps visual analyzer
│   ├── test_multi_modal_triage.py   # Tests Stage 2C priority ledger (Priority 1, 2A, 2B, 3)
│   ├── test_detailed_analyzer.py    # Tests Stage 3 faster-whisper INT8 & YAMNet scoring
│   ├── test_event_aggregator.py     # Tests Stage 4 3-tier temporal model & boundary snapping
│   ├── test_candidate_scorer.py     # Tests Stage 5 scoring formula, presets, and deduplication
│   └── test_state_machine.py        # Tests job states, checkpoint persistence, and resume
└── electron/
    ├── test_vod_analysis_ipc.js     # Tests IPC channels, unbuffered stdio, and heartbeats
    ├── test_checkpoint_recovery.js  # Tests process crash recovery and scratch cleanup
    └── test_review_workspace.spec.js # Tests timeline trim handles, hotkeys, and player sync
```

---

## 4. Phase 3B Acceptance Gate Checklist

Before Phase 3B can be certified as complete, the following gates must be verified:

- [ ] **Gate 1 (Hardware Compatibility):** Engine runs completely on CPU without CUDA or NVENC errors.
- [ ] **Gate 2 (Resource Compliance):** Peak worker RAM remains below 2,250 MB across a 1-hour test run.
- [ ] **Gate 3 (UI Responsiveness):** Electron user interface remains fluid (>= 50 fps) during coarse and detailed passes.
- [ ] **Gate 4 (Checkpointing):** Terminating the worker mid-analysis and restarting resumes from the last completed 10-minute chunk without re-analyzing prior footage.
- [ ] **Gate 5 (Boundary Snapping):** All generated candidate clips have valid in/out boundaries with zero dialogue truncation.
- [ ] **Gate 6 (Remotion & QSV Handoff):** Approved candidate clips export clean timeline parameters to the existing Remotion compositor and QSV pipeline.
- [ ] **Gate 7 (Test Coverage):** 100% of new unit and regression tests pass without weakening existing Phase 1, Phase 2A, or Phase 3A test suites.
