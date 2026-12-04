# Product Requirements Document (PRD)

## SIDE AI Video Editor: Local Desktop MVP

**Document Version:** 1.0.0  
**Status:** Active Baseline  
**Scope:** Core Local VOD Editor MVP  
**Target Brand:** @side.ox (TikTok)

---

## 1. Product Vision

The SIDE AI Video Editor is a local desktop application designed to edit Grand Theft Auto V Roleplay (GTA V RP) stream recordings (VODs). It automatically identifies compelling gameplay moments, allows human review and boundary adjustment, and renders TikTok-ready vertical highlight videos matching the distinct `@side.ox` visual identity and quality standards.

The tool runs entirely on local consumer hardware. It eliminates tedious manual timeline scrubbing while preserving human editorial control.

---

## 2. Core MVP Workflow

The editing process follows a strict 6-stage linear pipeline:

```
[1. Local VOD Import]
        |
        v
[2. Hardware-Bounded Multi-Modal Analysis]
        |
        v
[3. Highlight Candidate Recommendation]
        |
        v
[4. Interactive User Review & Approval UI]
        |
        v
[5. Deterministic Local Rendering (FFmpeg QSV)]
        |
        v
[6. Automated 7-Gate QA Validation]
```

1. **Local VOD Import:** User imports a local video file (MP4, MKV, TS) with local indexing.
2. **Analysis:** Multi-modal analysis detects audio spikes, laughter, dialogue, scene changes, motion, and HUD events within hardware bounds.
3. **Recommendation:** Scoring algorithms produce candidate clips ranked by confidence with transparent reasoning logs.
4. **User Review:** The user previews suggested clips, adjusts start and end points, modifies subtitles, and explicitly approves or rejects each cut.
5. **Deterministic Rendering:** Approved clips render through hardware-accelerated FFmpeg using strict `@side.ox` layout and typography invariants.
6. **Automated QA:** The output video is verified against 7 automated quality gates before user delivery.

---

## 3. In-Scope MVP Features

### 3.1 Local VOD Import and Indexing
- Direct file ingestion from local storage without network transfer.
- Fast keyframe indexing and audio stream demuxing.
- Container support: MP4, MKV, MOV, TS.

### 3.2 Multi-Modal Local Analysis
- **Audio Processing:**
  - Silence detection for dead-air pruning.
  - Energy and peak detection for shouting, screaming, and high-intensity reactions.
  - Voice activity detection (VAD) and transcription for speech analysis (local CPU path, or the remote GPU worker per Section 3.3.1).
  - Laughter and commotion pattern detection.
- **Video Processing:**
  - Scene cut detection and camera switch identification.
  - Motion intensity scoring to detect car chases, shootouts, and rapid action.
  - Optical Character Recognition (OCR) targeting GTA V RP HUD elements: kill feed, money transfers, dispatch notices, and chat logs (implemented offline via Windows WinRT OCR with configurable ROIs in `config/hud_ocr.json` as supporting evidence).

### 3.3 Hardware-Bounded Execution Profile
The software must run reliably on the actual target development machine:
- **CPU:** Intel Core i3-1215U (6 cores: 2 Performance cores @ up to 4.40 GHz, 4 Efficient cores @ up to 3.30 GHz, 8 logical threads total).
- **GPU:** Intel UHD Graphics (integrated, 64 EUs, shared system memory).
- **Memory:** 16 GB DDR4 RAM (2 x 8 GB dual-channel).
- **OS:** Windows 11.
- **Storage:** Local NVMe SSD.
- **Resource Constraints:**
  - Background workers must limit thread usage to a maximum of 4 worker threads, reserving cores for Windows UI responsiveness on the 2P+4E core topology.
  - No CUDA, NVIDIA GPU, or discrete VRAM is available on the target machine. The desktop app and Plane 2 must run without NVIDIA hardware. Plane 1 GPU models run only on the remote worker (Section 3.3.1).
  - Peak system RAM usage for processing should remain under 12 GB.
  - Local disk scratch space must not exceed 25 GB during active sessions.

### 3.3.1 Plane 1 Remote GPU Worker (Approved Exception)
- **Scope:** Only Plane 1 analysis may run on a user-operated remote GPU worker (Google Colab Tesla T4; Kaggle 2xT4 as fallback). Rendering, QA, review, and export remain local.
- **Models:** Whisper large-v3-turbo and Qwen2.5-VL-7B-Instruct 4-bit. These require GPU and are not feasible on the target CPU.
- **Data flow:** VOD audio and frame slices are placed only in the user's own Google Drive. The desktop app performs no network calls in production (`electron/main.js` loads `dist/renderer/index.html`; the `localhost:3131` dev server is active only when `SIDE_DEV=1`). The worker is operated manually and its results are imported as files.
- **Output contract:** Versioned JSON, validated locally on import. Worker output is untrusted input (AGENTS.md Section 7). Candidates always enter as `PENDING`; the worker never sets approval state.
- **Provenance:** Each result records model names, quantization, and the commit hash of the worker script.
- **Failure behavior:** No result means no candidates. No silent fallback to a different pipeline.
- **Approval:** Approved by repository owner Ardiansyah Sulistyo, 2026-12-04, per PRD Section 7.

### 3.4 Candidate Highlight Generation
- Transparent scoring formulas combining audio, motion, and HUD signals.
- Context window padding: 3 to 5 seconds pre-event context, 2 to 4 seconds post-event resolution.
- Target highlight duration: 30 to 90 seconds (optimal TikTok retention bracket).
- Structured metadata export containing confidence score, trigger reason, and detected events.

### 3.5 Interactive User Review UI
- Desktop interface displaying candidate list with confidence scores and trigger tags.
- Video preview player with timeline scrubbing and zoom.
- Dual-handle trimming sliders for fine start and end boundary tuning.
- Editable subtitle preview showing word-by-word timestamps.
- Explicit Action Buttons: `Approve and Render`, `Reject`, `Save Draft`.

### 3.6 Deterministic Rendering Pipeline
- **Canvas Resolution:** 1080x1920 (9:16 vertical aspect ratio).
- **Frame Rate:** 60.0 fps constant frame rate.
- **Video Encoder:** Intel Quick Sync Video (`h264_qsv`) primary, CPU (`libx264`) safe mode fallback.
- **Layout Geometry (Three-Tier Stack):**
  - **Top Tier (460 px):** Blurred gameplay background or secondary camera context.
  - **Middle Tier (1000 px):** Crisp 16:9 gameplay footage scaled to 1080 px width, centered vertically at Y=460 to Y=1460.
  - **Bottom Tier (460 px):** Blurred background mirroring (implemented MVP baseline) or facecam inset (deferred post-MVP).
- **Brand Typography Invariants (`config/typography.json` as Single Source of Truth):**
  - **Watermark:** Text `[ SIDE ] • oX`, font `Montserrat-Bold.ttf`, font size `38 px`, font weight `700`, centered horizontally, baseline `Y=428`, opacity `0.90`, shadow disabled (`none`).
  - **Subtitles:** Font `Bungee-Regular.ttf`, font size `54 px`, stroke width `6.0 px` (pure black `#000000`), fill color pure white `#FFFFFF` (or highlight yellow `#FFE600`), directional shadow enabled (`offset_x_px: 3`, `offset_y_px: 3`, `blur_px: 4`, alpha `0.70`, `rgba(0, 0, 0, 0.70)`), anchor `Y=1562` (TikTok safe zone compliance), preview, Remotion, and FFmpeg ASS paths must follow `config/typography.json`.
- **Audio Standards:**
  - Integrated loudness target: `-16.0 LUFS` (+/- `1.0 LU`), evaluated only when audio meets measurement eligibility (see Gate 4).
  - True peak ceiling: `-2.5 dBTP` max.
  - Stereo `48000 Hz` (`48 kHz`) AAC at `192 kbps`.
  - **Background Music Mixing:** Application supports validated local BGM mixing with speech-triggered sidechain ducking (`-18 dB` to `-24 dB` relative while speech is active, loop/trim + fades) as an optional per-render track alongside preserved single-stream mastering.

### 3.7 Automated QA Verification (7-Gate Architecture)
Rendered outputs must pass 7 automated checks before final export:
1. **Gate 1 - Container and Codec:** MP4 container, H.264 video, AAC audio (`48000 Hz` stereo at `192 kbps`).
2. **Gate 2 - Geometry:** Exactly 1080x1920 pixels, aspect ratio 9:16.
3. **Gate 3 - Frame Rate:** 60.0 fps (+/- 0.1 fps), no dropped frames.
4. **Gate 4 - Audio Compliance:** True peak `<= -2.5 dBTP`, stereo `48000 Hz` AAC at `192 kbps` independently verifiable, and integrated loudness within `[-17.0, -15.0] LUFS` (`-16.0 LUFS +/- 1.0 LU`). Integrated loudness gating must not automatically fail for silent, near-silent, or unsuitable short audio samples; a suitable audio-measurement eligibility rule is required in the QA validator (Stage 3) while true peak and stream properties remain strictly verified.
5. **Gate 5 - Watermark Detection:** Watermark verified at Y=428 with minimum confidence 0.90.
6. **Gate 6 - Subtitle Safe Zone:** Subtitle bounding boxes strictly within Y=1400 to Y=1680, no overlap with TikTok system UI.
7. **Gate 7 - Duration Check:** Clip duration between 15.0 and 90.0 seconds.

---

## 4. Explicit Non-Goals (Out of Scope for MVP)

The following items are strictly out of scope for the MVP:
- **Cloud Rendering and Cloud Processing of Plane 2:** Rendering, QA, and review run locally. Sole exception: Plane 1 analysis on the remote worker (Section 3.3.1).
- **Automatic Publishing:** No automated uploading or posting to TikTok, YouTube Shorts, or Instagram Reels. The user handles publishing manually.
- **Multi-Streamer or Multi-Game Support:** Built and tuned strictly for GTA V RP gameplay. Other games or general vlogs are not supported.
- **Real-Time Stream Monitoring:** The editor operates on completed VOD files, not live stream feeds or real-time RTMP ingest.
- **Fully Autonomous Editing Without Human Review:** An editor must review, adjust, and approve highlights. The system never publishes without user confirmation.
- **External Web Scraping in Core Flow:** Scraping external platforms or downloading competitive videos is not part of the editing pipeline.

---

## 5. Subsystem Boundary and Research Architecture

### 5.1 Separation of Research and Editor Planes
The repository contains two distinct architectural domains:
1. **Research & Forensics Plane (Frozen):**
   - Phase 1 (Forensics): Extracted visual calibration parameters, layout bounds, and typography measurements from real reference clips.
   - Phase 2A (Curation Scoring): Curation scoring formulas and reference item models stored under `scripts/intelligence/`.
   - The reference library (`data/reference-library/`) serves as ground truth calibration data and benchmark baselines.
2. **Product & Editor Plane (Active):**
   - Ingestion, multi-modal signal extraction, review UI, FFmpeg render orchestration, and 7-gate QA validation.

### 5.2 External Media Acquisition (Phase 2B) Independence
- Phase 2B (automated external media acquisition) is frozen and strictly unauthorized.
- The Core Local VOD Editor MVP does NOT depend on Phase 2B.
- All editorial parameters, fonts, layouts, and thresholds are fully calibrated and frozen in local configuration files (`config/layout.json`, `config/typography.json`).
- Development and shipping of the local desktop editor proceed independently of any external reference scrapers.

---

## 6. Acceptance Criteria and Definition of Done

### 6.1 Status of Requirements: Verified vs. Proposed

To prevent scope creep and unapproved mandates, criteria are classified into two groups:

| Category | Description | Status |
| :--- | :--- | :--- |
| **Approved Baseline Requirements** | Calibrated against empirical ground truth or existing configuration contracts | **APPROVED BASELINE** |
| **Proposed Acceptance Targets** | Practical performance or coverage targets that require benchmarking on target hardware | **PROPOSED: REQUIRES BENCHMARK AND USER APPROVAL** |

### 6.2 Approved Baseline Requirements
The following core specifications are authoritative and verified:
- **Geometry & Frame Rate:** 1080x1920 (9:16 vertical), 60.0 fps constant frame rate, BT.709, YUV420p.
- **Three-Band Layout:** Top blur band 460 px, center sharp gameplay 1000 px (Y=460 to Y=1460), bottom blur band 460 px.
- **Typography Invariants (`config/typography.json` as SSOT):** Watermark `[ SIDE ] • oX` (`Montserrat-Bold.ttf` 38 px, weight 700, at Y=428, opacity 0.90, shadow disabled); Subtitles `Bungee-Regular.ttf` 54 px with `6.0 px` solid black (`#000000`) outline and directional shadow enabled (`offset_x: 3px`, `offset_y: 3px`, `blur: 4px`, alpha `0.70`) at Y=1562 (TikTok safe zone).
- **Audio Standards:** Integrated loudness target `-16.0 LUFS` (+/- `1.0 LU`, subject to eligibility rules on silent/short clips), true peak ceiling `-2.5 dBTP` max, stereo `48000 Hz` AAC at `192 kbps`.
- **Deterministic Rendering:** Local Intel QSV (`h264_qsv`) hardware acceleration with CPU (`libx264`) fallback.
- **Automated QA Validation:** 7-gate compliance architecture ([scripts/qa_validate.py](file:///D:/SIDE-AI-EDITOR/scripts/qa_validate.py)).
- **Human Review Requirement:** Mandatory user preview and cut confirmation before timeline assembly and rendering.
- **Hardware Isolation:** Execution bounded strictly to Intel Core i3-1215U and Intel UHD graphics without CUDA dependencies.

### 6.3 Proposed Quality and Performance Targets
The following targets are proposed design benchmarks. They are not yet approved implementation mandates, and documenting a target does not mean it has been achieved; acceptance requires measured evidence under the applicable benchmark criteria.

Throughput throughout Section 6.3 is defined strictly as `media duration / wall-clock processing duration`. Multi-modal analysis throughput (Section 6.3.1) and rendering throughput (Section 6.3.2) are separate, independent requirements:

1. **Analysis Throughput: 2.0x Real-Time**
   - **Classification:** `PROPOSED: REQUIRES BENCHMARK AND USER APPROVAL`
   - **Target:** A 2-hour (120-minute) VOD finishes multi-modal analysis in <= 60 minutes wall-clock time on Intel Core i3-1215U (`120 minutes / 60 minutes = 2.0x real-time`). This governs multi-modal analysis only and does not alter the separate 1.0x rendering target in Section 6.3.2.
   - **Measurement Method:** Measure wall-clock time from ingest initiation to highlight candidate scoring on a representative 60-minute local GTA V RP VOD recording (`2.0x` corresponds to <= 30 minutes wall-clock time).
   - **Current Status:** Unverified and **Deferred Post-MVP (Phase 4D)**. Single 180-second live analysis on `subslice_180s.mp4` completed in `150.95s` (`1.19x` real-time); 60-minute `2.0x` benchmarking requires future Phase 4D authorization.

2. **Rendering Throughput: 1.0x Real-Time**
   - **Classification:** `ACCEPTED FOR FFMPEG FUSED QSV + ASS (STAGE 4 CLOSED); FAILED BENCHMARK FOR REMOTION`
   - **Target:** A 60-second clip renders through the complete production rendering pipeline in <= 60 seconds wall-clock time on Intel Core i3-1215U and Intel UHD integrated graphics (`60 seconds / 60 seconds = 1.0x real-time`). This governs rendering only and remains independent of the 2.0x analysis target in Section 6.3.1.
   - **Measurement Method:** Measure and report the complete end-to-end production rendering pipeline (audio mastering, 3-band base video, typography/subtitle compositing, packaging, and QA validation) independently for each engine: (1) Remotion and (2) FFmpeg QSV + ASS (`render_orchestrator.py`), using a 60-second 1080x1920 60fps clip. Base-only `qsv_pipeline.py` runs do not represent full composition throughput.
   - **Current Status:** **ACCEPTED AND CLOSED (Stage 4.1 + Stage 4.3)** for **FFmpeg fused QSV + ASS** (`1` warm-up + `3` sequential measured runs on 60-second real GTA V RP clip `subslice_180s.mp4`): median end-to-end duration `50.739s` (`1.1825x` real-time; range `50.695s` to `53.226s`), median render-only `45.195s` (`1.3276x`), median QA `5.160s`, meeting both the `<= 55.0s` primary target and `<= 60.0s` / `>= 1.0x` formal requirement with `7/7` production QA gates passing on every measured run, identical output SHA-256 across all measured runs, and full RAM (`<= 407.68 MB` peak tree RSS), scratch (`29.95 MB`, `0` leftover bytes), and application worker concurrency (`<= 4`) compliance. **Remotion** measured `0.0686x` end-to-end median (`875.143s` median wall clock in Stage 4.2) with `7/7` QA gates passing, failing the `1.0x` target.

3. **Multi-Clip QA Gate Acceptance: 3 Distinct Test Clips**  
   - **Classification:** `PROPOSED: REQUIRES BENCHMARK AND USER APPROVAL`  
   - **Target:** Automated 7-gate QA passes on at least 3 distinct real GTA V RP test clips without manual intervention.  
   - **Measurement Method:** Execute `qa_validate.py` on 3 separate rendered clips from different gameplay scenarios and verify all 7 gates report PASS.  
   - **Current Status:** Verified on `3` distinct non-overlapping real GTA V RP gameplay intervals from `subslice_180s.mp4` (`35.0s`, `45.0s`, `50.0s`) and on a `35.0s` OCR-backed + BGM mix render (`h264_qsv`, `7/7` QA gates PASS on all runs). Because only one production-length real RP source VOD exists locally without downloading external media, testing across 3 separate full-length VOD files remains subject to user Tier 3 sign-off.

4. **Highlight Candidate Accuracy: Top 5 Moments**  
   - **Classification:** `PROPOSED: REQUIRES BENCHMARK AND USER APPROVAL`  
   - **Target:** High-confidence recommendations align with human-curated editorial highlights.  
   - **Measurement Method:** Double-blind editorial review comparing algorithmic candidate rankings against human editor clip logs.  
   - **Current Status:** Proposed quality metric, **Deferred Post-MVP (Phase 4D)**.

### 6.4 Definition of Done (DoD)
A feature or milestone is complete only when all of the following distinct tiers are satisfied:

#### Tier 1: Verified Engineering Requirements (Mandatory)
1. Code passes all unit and regression test suites without failures or errors.
   - Note on test reporting: Skipped tests must be reported separately. A skipped test must never be counted or reported as a passed test.
   - Test reporting format: Passed, Skipped, Failed, Errors must each be explicitly enumerated.
2. Verified visual calibration invariants (`config/layout.json`, `config/typography.json`) are preserved.
3. No unstaged or accidental regressions exist in the working tree.
4. All new logic includes automated unit tests covering nominal and adversarial cases.

#### Tier 2: Proposed Quality & Performance Targets (Benchmarked)
1. Performance benchmarks are executed and documented on the reference hardware (Intel Core i3-1215U, Intel UHD graphics, 16 GB RAM).
2. Throughput numbers are recorded with explicit measurement methodology.

#### Tier 3: Acceptance Criteria Requiring User Approval (Sign-Off)
1. Proposed performance baselines and multi-clip test thresholds are reviewed and formally accepted by the user.
2. The user review interface is approved for usability and cut precision.

---

## 7. Explicit User Approval Triggers

To prevent accidental data loss or unauthorized operations, the agent or software must request explicit human user approval before performing:
1. **Destructive File Operations:** Deleting raw VOD files, clearing output directories, or wiping caches.
2. **External Network Operations:** Any HTTP request to external APIs, platforms, or scrapers.
3. **Cloud Service Usage:** Any invocation of paid or external cloud endpoints. Dispatching a VOD to the Plane 1 remote worker is a user-initiated, recorded action (Section 3.3.1).
4. **Modifying Frozen Reference Data:** Any modification to files in `data/reference-library/` or frozen Phase 1 / Phase 2A calibrations.
5. **Git Branch or History Alterations:** Pushing to remote repositories, rebasing, or modifying Git commit history.
