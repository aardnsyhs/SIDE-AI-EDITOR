# AGENTS.md: SIDE AI Video Editor Operating Charter

This document governs the behavior, boundaries, and execution rules for all AI agents working in this repository.

---

## 1. Project Purpose & Product Vision

SIDE AI Video Editor is a local desktop application (Plane 1 analysis may use the approved remote GPU worker, PRD Section 3.3.1) for editing GTA V Roleplay (FiveM) long-form stream recordings (VODs) into branded, publication-ready vertical videos (TikTok / Shorts / Reels) for the [@side.ox](https://www.tiktok.com/@side.ox) brand.

The core product workflow:
1. User selects a local GTA V RP VOD recording.
2. AI-assisted analysis inspects the footage on the local machine or on the approved remote GPU worker to discover and rank candidate roleplay moments (dialogue density, pacing, chases, comedic timing, dramatic story arcs).
3. Human user reviews, adjusts, and approves proposed clips through a dedicated UI.
4. Deterministic rendering pipeline applies brand-calibrated typography, 3-band layout, audio normalization, and Intel QSV hardware encoding to produce 9:16 vertical video.
5. Automated quality assurance validates audio, layout, typography, and container compliance before final export.

For product scope, acceptance criteria, and non-goals, consult the authoritative [PRD.md](PRD.md).

---

## 2. Link to Authoritative Product Requirements & Engineering Governance

The single source of truth for product definition is:
- **Product Requirements Document:** [PRD.md](PRD.md)

The mandatory engineering and documentation retrieval baseline is:
- **Engineering Standards & Context7 Policy:** [docs/ENGINEERING_STANDARDS.md](docs/ENGINEERING_STANDARDS.md)

Every AI agent must read and follow [docs/ENGINEERING_STANDARDS.md](docs/ENGINEERING_STANDARDS.md) before modifying code, tests, or technical configurations. Agents must never expand requirements, add phases, or alter the definition of completion without explicit written authorization from the user.

---

## 3. Architecture Principles: Separation of Concerns

The repository enforces a strict two-plane architecture:

### Plane 1: Intelligence & Recommendation Plane (Probabilistic / AI)
- Analyzes candidate metadata, VOD audio/visual characteristics, pacing, and dialogue.
- Suggests candidate slice boundaries, captions, and narrative tags.
- Output is strictly advisory. Recommendations require user confirmation before timeline assembly.
- Implemented in Python (`scripts/intelligence/`).
- May execute on the approved remote GPU worker (PRD Section 3.3.1). Remote output is untrusted input under Section 7.

### Plane 2: Editing, Mastering & Rendering Plane (Deterministic / Engine)
- Consumes user-approved timeline decisions and generates final audiovisual deliverables.
- Enforces exact pixel coordinates, typography metrics, and audio mastering thresholds.
- Consumes configuration files as the Single Source of Truth (`config/layout.json`, `config/typography.json`, `config/audio.json`).
- Executes through FFmpeg (Intel QSV hardware acceleration) and Remotion React compositor (`scripts/render_orchestrator.py`, `scripts/qsv_pipeline.py`, `src/`).

AI models must never bypass deterministic specifications or hardcode visual parameters into renderers.

---

## 4. Visual Identity & Brand Invariants

The `@side.ox` visual identity has been calibrated against empirical ground truth and must be preserved:

- **Canvas Geometry:** 1080x1920 (9:16 vertical), 60.0 fps, BT.709, YUV420p.
- **Three-Band Layout:**
  - Top blur band: exactly 460px height (`gblur=sigma=12`, brightness `-0.02`).
  - Center sharp band: exactly 1000px height ($Y=460$ to $Y=1460$).
  - Bottom blur band: exactly 460px height (`gblur=sigma=12`, brightness `-0.02`).
- **Watermark Specification:**
  - Content: `[ SIDE ] • oX`
  - Font: Montserrat Bold 700 (`assets/fonts/Montserrat-Bold.ttf`).
  - Font Size: `38px` (width $251 \pm 5$px, height $35 \pm 4$px).
  - Color & Opacity: `rgba(255, 255, 255, 0.90)`.
  - Position Anchor: `anchor_y: 428` (visual center $X=539.5, Y=430.5$).
  - Shadow: Disabled (`none`).
- **Subtitle Specification:**
  - Font: Bungee Regular (`assets/fonts/Bungee-Regular.ttf`).
  - Font Size: `54px` (single-line glyph height $35.5 \pm 2$px).
  - Outline Stroke: `6.0px` solid black (`#000000`).
  - Anchor: `anchor_y: 1562` (card center $Y=1562 \pm 1.5$px).
  - Directional Shadow: Enabled (`offset_x_px: 3`, `offset_y_px: 3`, `blur_px: 4`, alpha `0.70`, `rgba(0, 0, 0, 0.70)`).
  - Authoritative SSOT: `config/typography.json` governs live preview, Remotion, and FFmpeg ASS paths.
  - Safe Margins: Max width 920px (80px horizontal padding).
- **Audio Mastering (Reconciled Approved Target):**
  - Stream Format Target: `48000 Hz` (48 kHz) stereo AAC at `192 kbps`.
  - Integrated Loudness Target: `-16.0 LUFS` ($\pm 1.0$ LU; Stage 3 QA must apply an audio-measurement eligibility rule for silent, near-silent, or unsuitable short samples while keeping codec, sample rate, channel count, bitrate, and true peak strictly enforced).
  - True Peak Ceiling: `-2.5 dBTP` maximum.
  - Background Music: Sidechain ducked under speech (-18 dB to -24 dB relative). Application capability is mandatory (`config/audio.json` `bgm_mixing.mandatory: true`); local BGM file attachment per render is optional (mixes when supplied, preserves single-stream mastering when omitted).

Agents must never alter visual geometry, typography anchors, or outline stroke weights in `config/typography.json` or `config/layout.json` unless explicitly authorized for calibration.

> **Reconciled Specification vs Remaining Implementation Gaps (Stage 1 Baseline):** `config/typography.json` (`stroke_width_px: 6.0`, directional shadow enabled with `offset_x_px: 3`, `offset_y_px: 3`, `blur_px: 4`, alpha `0.70`) is the authoritative Single Source of Truth for preview, Remotion, and FFmpeg ASS. Watermark `[ SIDE ] • oX` (`0.90` opacity) and target audio mastering (`48000 Hz` stereo AAC `192 kbps`, `-16.0 LUFS +/- 1.0 LU`, `-2.5 dBTP` ceiling) are reconciled in `PRD.md` and `AGENTS.md`. However, current implementation code and runtime audio config still have open Stage 2-3 gaps (`scripts/render_orchestrator.py` passes `subtitleStrokeWidth: 3.0` and `subtitleShadow: False` to Remotion, hardcodes ASS styles and `-ar 44100`; `config/audio.json` sets `44100 Hz` and `0.5` LU tolerance; `scripts/qa_validate.py` checks `3px` pixel stroke, `-1.0` dBFS peak, and fixed `t=2.0s` frames). Do NOT alter `config/typography.json` or `config/layout.json`, and do NOT treat implementation reconciliation as complete until Stages 2-4 are authorized and executed. *(Closure Update: Stages 2, 2A, 2A.1, 3, 3.1, and Stage 4 rendering/QA performance reconciliation have subsequently been executed, verified, and formally accepted and closed; see Section 5.)*

---

## 5. Scope & Phase Authorization Rules

Work in this repository proceeds in authorized phases. An agent must never begin work on a phase that has not been explicitly authorized:

- **Phase 1 (Discovery & Baseline):** COMPLETE and FROZEN.
- **Phase 2A (Curation Engine & Scoring):** COMPLETE, AUDITED, and FROZEN.
- **Phase 2B (External Media Acquisition):** STRICTLY NOT AUTHORIZED.
- **Phase 2C (Empirical Benchmarking):** STRICTLY NOT AUTHORIZED.
- **Phase 3 (Local VOD Ingestion & In-App UI):** COMPLETE, ACCEPTED, and FROZEN (Slices 3B.1-3B.4 and Rendering Pipeline Integration accepted).
- **Phase 4A (Unified Multi-Modal Candidate Scorer):** ACCEPTED and CLOSED.
- **Phase 4B (Desktop Long-Form Analysis Worker):** ACCEPTED, CLOSED, and COMMITTED (`4726cbb93452eb19f4faec414c69310e79e998ff`).
- **Phase 4C (In-App Subtitle Timing & Text Editing UI):** ACCEPTED WITH DOCUMENTED EXCEPTIONS; CLOSED AND COMMITTED (`0f8b343d101f31190bc0eaf9495dc445a0a44ac6`, `42cafcd832fee71208eaed84b71ce79f7a6adf50`, `1482a6ec1766365690ad45a0c6bf2b183c40c0c4`).
- **Stage 1-4 Production Rendering & QA Reconciliation (Stages 1, 2, 2A, 2A.1, 3, 3.1, 4.0.1, 4.1, 4.2, 4.3):** ACCEPTED AND CLOSED (`a103d95`, `dbe6695`, `5ed36ba`, `1ec3038`, `9269d4d`).
- **Block 1 (Desktop Production Workflow & GTA V RP HUD OCR):** ACCEPTED AND CLOSED IN WORKING TREE (pending local commit & post-closure user GUI spot-check).
- **Block 2 (GTA V RP Speech Recovery & BGM Sidechain Mixing):** ACCEPTED AND CLOSED IN WORKING TREE (pending local commit & post-closure user licensed-music spot-check).
- **Phase 4D (Multi-Hour Empirical Highlight Acceptance):** DEFERRED POST-MVP (`v1.1`; not authorized and not a mandatory MVP development blocker).
- **Phase 5 (End-to-End Pipeline Integration Governance):** CLOSED (integration across ingest, offline multi-modal analysis with speech recovery and HUD OCR, interactive review/subtitle editing, default FFmpeg QSV + optional BGM rendering, 7-gate QA, and safe export delivery verified; pending only local commit and user post-closure desktop launch).

### Phase 4A Milestone Closure & Recorded Limitations
Phase 4A (Unified Multi-Modal Candidate Scorer) is formally accepted and closed.
Verified capabilities:
- Multi-modal timeline integration, candidate window clustering, and transparent scoring breakdowns.
- Accurate boundary margin tracking (actual_pre_margin_sec, actual_post_margin_sec) and temporal visual coverage.
- Safe fallbacks for missing confidence (null) and scenario (UNKNOWN).
- Full compatibility with Desktop Review Workspace and rendering handoff contracts.

Empirical Limitations Recorded During Acceptance:
1. **Silero VAD False-Negative Behavior:** In real GTA V RP stream footage with loud background game sound, music, and engine rumble, Silero VAD v5 output low probabilities (max 0.037), misclassifying intervals as silent action (P2B). Faster-Whisper demonstrated that Indonesian dialogue was present in the audio.
2. **Visual-Only Scored Candidates:** The candidates produced during real-media validation were VISUAL_ONLY with ranking scores clamped to 0.0 due to highway cruising motion penalties without speech corroboration.
3. **Highlight Discovery Effectiveness Unverified:** Full pipeline execution, data contracts, and error handling were verified on real footage, but ranking effectiveness and meaningful highlight discovery on multi-hour VODs have not yet been empirically established.

### Phase 4B Milestone Closure & Remaining Limitations
Phase 4B (Desktop Long-Form Analysis Worker) is formally accepted, closed, and committed (`4726cbb93452eb19f4faec414c69310e79e998ff`).
Verified contracts:
- Worker lifecycle management, progress streaming, and in-app pause/resume/cancel controls.
- Paused-job cancellation checkpoint persistence (`PAUSED` -> `CANCELED`), terminal-state preservation (`COMPLETED` and `FAILED` untouched), and explicit stale `RUNNING` failure handling.
- Job identity (`job_id`) and VOD provenance (`vod_id`) validation plus cancel/resume concurrency guards.

Remaining Limitations Recorded During Acceptance:
1. Abnormal process termination detection (e.g., SIGKILL or power interruption) occurs when the job is next interacted with or canceled.
2. Multi-hour highlight discovery quality has not yet been empirically accepted.

### Phase 4C Milestone Closure & Documented Exceptions
**Milestone Status:** `ACCEPTED WITH DOCUMENTED EXCEPTIONS`

Completed Implementation Slices and Dedicated Commits:
1. **Slice 4C.1 (`0f8b343d101f31190bc0eaf9495dc445a0a44ac6`): Subtitle Data Model, Validation & Render Orchestrator Wiring**
   - Extracts nested `intervals[].speech_segments` in `candidateSynthesizer.js` while keeping AI evidence artifacts immutable.
   - Uses VOD-absolute seconds as the canonical subtitle editing coordinate system, projecting to clip-relative 60fps frames at handoff/render time (`subtitleUtils.js`, `review_helpers.js`, `render_orchestrator.py`).
   - Preserves backward compatibility for legacy render handoffs and treats explicit empty `subtitle_cards: []` as intentional subtitle clearing.
2. **Slice 4C.2 (`42cafcd832fee71208eaed84b71ce79f7a6adf50`): Interactive Subtitle Editor UI & Word-Level Sync**
   - Adds interactive in-place text/timing edits, word-level playback synchronization and click-to-seek, split/merge/delete/reset-to-AI, and manual subtitle creation on zero-speech candidates (`SubtitleEditorPanel.jsx`, `EvidenceInspector.jsx`, `HighlightReviewWorkspace.jsx`).
   - Persists edits in `review_state.json` via single-flight coalesced saves and pre-export flushing (`reviewPersistence.js`).
3. **Slice 4C.3 (`1482a6ec1766365690ad45a0c6bf2b183c40c0c4`): Live 9:16 Player Subtitle Overlay & Final MP4 Render QA**
   - Renders live active subtitles at `Y=1562` inside the scaled `1080x1920` preview stage using bundled `Bungee-Regular.ttf` and `Montserrat-Bold.ttf` (`CropGuide916.jsx`, `MasterPlayer.jsx`, `webpack.electron.js`).
   - Verified end-to-end persistence, handoff projection, live preview sync, intentional empty-subtitle behavior, and final Remotion + `h264_qsv` MP4 output frames on local GTA V RP footage (`subslice_180s.mp4`).

Verification Evidence Recorded at Closure (`1482a6e`):
- Electron tests (`tests/electron/run_tests.js`): 93 passed, 0 failed, 0 skipped (93 total).
- Render orchestrator tests (`tests/test_render_orchestrator.py`): 15 passed, 0 failed, 0 skipped (15 total).
- Visual calibration checks (`tests/test_visual_calibration.py`): 7 passed, 0 failed, 0 skipped (7 total).
- Intelligence regression tests (`tests/intelligence/test_phase_4b_worker.py`, `test_candidate_scorer.py`, `test_slice_3b1.py`): 82 passed, 0 failed, 0 skipped (82 total).

Documented Exceptions Recorded at Acceptance:
1. **Preview/Renderer Typography Mismatch:** Live 9:16 preview reads `config/typography.json` directly (`6px` black stroke, shadow enabled), whereas `render_orchestrator.py` overrides Remotion to `subtitleStrokeWidth: 3.0` and `subtitleShadow: False`. This conflict was not modified in Phase 4C.
2. **Intentional Empty Subtitle QA Handling:** `subtitle_cards: []` renders zero subtitle pixels cleanly, but `qa_validate.py` still expects subtitle glyphs at its fixed sample timestamp and may fail intentional empty-subtitle outputs.
3. **Throughput Not Benchmarked:** Short functional QA renders verify visual and container correctness only and do not establish empirical throughput compliance for `PRD.md` Section 6.3 targets.
4. **PRD vs Implementation Baseline Drift:** At Phase 4C closure, `PRD.md` listed `@side.ox` watermark at opacity `0.85`, `48 kHz` AAC audio, `6.0px` subtitle stroke, and full 7-gate `qa_validate.py` pass expectations, whereas the frozen baseline and current renderer emitted `[ SIDE ] • oX` watermark at opacity `0.90`, `44.1 kHz` AAC audio, and `3.0px` Remotion overrides that failed existing `qa_validate.py` stroke-mode checks. (Note: Stage 1 subsequently aligned `PRD.md` and `AGENTS.md` specifications on `[ SIDE ] • oX` / `0.90`, `config/typography.json` as SSOT, `48000 Hz` / `-16.0 LUFS +/- 1.0 LU` / `-2.5 dBTP` audio, and separate Remotion vs FFmpeg QSV + ASS `1.0x` benchmark reporting; runtime implementation, `config/audio.json`, QA validation, and benchmarking remain open for Stages 2-4.)

Acceptance Boundary:
- **Phase 4C functional acceptance:** ACCEPTED.
- **Phase 4C milestone governance:** CLOSED WITH DOCUMENTED EXCEPTIONS.
- **Full production/PRD conformance:** NOT CLAIMED.
- **Outstanding production reconciliation:** OPEN; requires separate future authorization.

### Stage 4 Milestone Closure: Production Rendering Performance
**Milestone Status:** `ACCEPTED AND CLOSED`

Completed Optimizations:
- **Stage 4.1 (`scripts/render_orchestrator.py`, `tests/test_render_orchestrator.py`):** Fused single-pass FFmpeg 3-band layout + `libass` subtitle compositing + `h264_qsv` (`-preset veryfast -global_quality 21 -pix_fmt nv12`) + AAC stream copy (`render_fused_qsv_ass`), eliminating intermediate MP4 disk passes and CPU `libx264` re-encoding while preserving explicit `encoder_fallback` to `libx264`.
- **Stage 4.3 (`scripts/qa_validate.py`, `tests/test_qa_validate.py`):** Uncompressed PPM (`P6`) pipe frame extraction, bit-equivalent single-pass blur luminance and integer-bitmask stroke analysis, SHA-256 output identity binding (`compute_file_sha256`), and bounded worker concurrency (`<= 4`: 1 audio `ebur128` + <=3 PPM workers).

Final Confirmation Benchmark Evidence (60-second real GTA V RP clip `subslice_180s.mp4`, 1 warm-up + 3 sequential measured runs on Intel Core i3-1215U + Intel UHD Graphics):
- **Median end-to-end wall-clock duration:** `50.739` seconds (range `50.695`s-`53.226`s).
- **Median end-to-end throughput:** `1.1825x` real-time (range `1.1273x`-`1.1835x`).
- **Primary target (`<= 55.0s` end-to-end):** PASS.
- **Formal minimum target (`<= 60.0s` / `>= 1.0x` end-to-end):** PASS.
- **Median QA duration:** `5.160` seconds (`7/7` production QA gates PASS on every measured run).
- **Output determinism:** Output SHA-256 identical across all measured runs (`29,881,664` bytes, `0DDAB969E475F699BD2A421C2A2482C2E001A82CA46353DE104EFD91395D9026`).
- **Resource compliance:** RAM (`355.66`-`407.68 MB` peak tree RSS vs `< 12 GB`), scratch (`29.95 MB` vs `< 25 GB`, `0` leftover temp bytes), and application worker concurrency (`<= 4`) constraints PASS.

Scope Boundary:
- Stage 4 closes the `1.0x` rendering performance milestone (PRD Section 6.3.2) for FFmpeg fused QSV + ASS. Remotion remains measured at `0.0686x` end-to-end median (`875.143s` in Stage 4.2) and does not meet `1.0x`. PRD Section 6.3.1 (`2.0x` multi-modal analysis throughput) remains unverified until authorized.

Deferred Scope (Post-MVP Deferrals, Not Required for Development Freeze):
- Phase 4D multi-hour `2.0x` real-time analysis throughput benchmark (`PRD.md` Section 6.3.1).
- Highlight Candidate Accuracy Top-5 double-blind editorial evaluation (`PRD.md` Section 6.3.4).
- Optional bottom-band facecam inset (`PRD.md` Section 3.6; blurred background mirroring is the frozen MVP layout).
- Remotion `1.0x` throughput remediation (`PRD.md` Section 6.3.2; Remotion remains available as a secondary option while FFmpeg fused QSV + ASS is the accepted production default).
- Phase 2B (External Media Acquisition) and Phase 2C (Empirical Benchmarking).
- Explicit Non-Goals: cloud rendering, cloud QA, auto-publishing (Plane 1 remote analysis excepted, PRD Section 3.3.1), multi-game support, live RTMP monitoring, adaptive creator-reference learning.

External reference acquisition is a supporting research subsystem, not a blocking prerequisite for the core editor MVP. Agents must focus on the primary product goal: local VOD editing.

### Block 1, Block 2 & Phase 5 Milestone Closure
**Status:** `ACCEPTED AND CLOSED` (Committed in `4abd0d6`, Electron render subprocess fix committed in `407766d`; post-closure release remediation Stages 1-3 tracked separately)

1. **Desktop Production Workflow & GTA V RP Speech Recovery:**
   - Default renderer is `ffmpeg` (`engine="ffmpeg"`, FFmpeg fused QSV + ASS) across [main.js](electron/main.js), [review_helpers.js](electron/review_helpers.js), and [HighlightReviewWorkspace.jsx](src/app/views/HighlightReviewWorkspace.jsx), preserving explicit `remotion` selection and CPU `libx264` fallback.
   - Main process persists per-job 7-gate QA metadata (`render_results.json`), fails closed on QA failures or missing QA records, and exposes safe `vod:reveal-render-output` and QA-gated `vod:save-render-copy` IPC delivery (`preload.js`).
   - Offline `Faster-Whisper` (`local_files_only=True`) and selective `P2B_SILENT_ACTION` speech recovery ([detailed_analyzer.py](scripts/intelligence/detailed_analyzer.py), [analysis_worker.py](scripts/intelligence/analysis_worker.py), [whisper_transcriber.py](scripts/intelligence/whisper_transcriber.py)) recovered `21` Indonesian RP speech segments (`299`-`300` words) and `4` scored candidates on `subslice_180s.mp4`.

2. **GTA V RP HUD OCR Qualification (`PRD.md` Section 3.2):**
   - **Configured/Implemented Categories:** `HUD_KILL_FEED`, `HUD_MONEY_TRANSFER`, `HUD_POLICE_DISPATCH`, and `HUD_CHAT_LOG` in [config/hud_ocr.json](config/hud_ocr.json) and [scripts/intelligence/hud_ocr.py](scripts/intelligence/hud_ocr.py), wired as supporting evidence only into [visual_prober.py](scripts/intelligence/visual_prober.py), [timeline_integrator.py](scripts/intelligence/timeline_integrator.py), and [candidate_scorer.py](scripts/intelligence/candidate_scorer.py).
   - **Detected on Real Footage (`subslice_180s.mp4`):** `HUD_CHAT_LOG` (`352` deduplicated events) and `HUD_MONEY_TRANSFER` (`18` deduplicated events) verified live across 180s stream footage (`370` total events).
   - **Tested via Synthetic Fixtures Only:** `HUD_KILL_FEED` and `HUD_POLICE_DISPATCH` verified via [tests/intelligence/test_hud_ocr.py](tests/intelligence/test_hud_ocr.py) (`subslice_180s.mp4` contained no active kill-feed or police-dispatch alerts, so real-footage detection of those two categories is not claimed).
   - **Offline Runtime Dependency:** Depends on Windows 11 WinRT `Windows.Media.Ocr.OcrEngine` (`en-GB`/`en-US` installed locally; zero downloads or cloud calls) and fails closed cleanly to empty/`UNCERTAIN` if unavailable.

3. **BGM Sidechain Mixing Qualification (`AGENTS.md` Section 4, `config/audio.json`):**
   - **Semantic Preserved:** BGM mixing capability is mandatory in the application (`config/audio.json` `bgm_mixing.mandatory: true`); attaching a BGM file to an individual render remains optional.
   - **Verified Implementation:** Local BGM validation (`validate_bgm_asset`), looping/trimming, fades, speech-triggered `sidechaincompress` (`-18 dB` to `-24 dB` relative while speech is active, recovery on pause), and two-pass mastering (`48000 Hz` stereo AAC `192 kbps`, `-16.0 LUFS +/- 1.0 LU`, `<= -2.5 dBTP`) integrated in [scripts/audio_master.py](scripts/audio_master.py), [scripts/render_orchestrator.py](scripts/render_orchestrator.py), and Electron UI/IPC (`vod:select-bgm-file`).
   - **Media Qualification:** Sidechain attenuation, looping, and mastering were verified on synthetic speech/BGM fixtures (`tests/test_bgm_mixing.py`) and on real GTA V RP dialogue/gameplay audio from `subslice_180s.mp4` mixed with a locally synthesized 12s WAV BGM fixture (`cand_ocr_bgm_pass`: `35.0s`, `h264_qsv`, `-16.1 LUFS`, `-3.1 dBTP`, `7/7` QA gates `PASS`). Verification with a user-selected licensed music track awaits the user's live desktop launch.

4. **Consolidated Verification Baseline Recorded at Closure (`4abd0d6`):**
   - Full Python suite (`.venv-intelligence\Scripts\python.exe -m pytest tests/ --tb=short`): `357 passed, 0 failed, 44 skipped (401 total)` (all `44` skips are pre-existing optional-fixture skips in `tests/forensics/test_ingestion.py`; updated post-Stage 1-2 to `365 passed, 0 failed, 44 skipped`).
   - Electron suite (`node tests/electron/run_tests.js`): `95 passed, 0 failed, 0 skipped (95 total)` (`96 passed` after `407766d`).
   - Production UI bundle (`npm run app:build`): Webpack build `PASS`.
   - Note: `tests/test_render_orchestrator.py` and Electron tests validate default single-stream & BGM renders; interactive desktop GUI launch (`npm run app:start`) with user-selected licensed music remains a release-acceptance verification step.

---

## 6. Engineering, Environment & Testing Rules

### Mandatory Pre-Implementation, Skills & Documentation Rules
1. **Mandatory Engineering Standards:** Read and apply [docs/ENGINEERING_STANDARDS.md](docs/ENGINEERING_STANDARDS.md) before modifying code or tests.
2. **Consult Relevant Skills:** Before editing files in a subsystem, read the matching Skills under `.agents/skills/`:
   - Python (`scripts/`, `tests/`): [python-engineering](.agents/skills/python-engineering/SKILL.md)
   - Electron / React / TypeScript (`electron/`, `src/`, `tests/electron/`): [electron-react-ts](.agents/skills/electron-react-ts/SKILL.md)
   - Brand geometry & typography: [side-editor](.agents/skills/side-editor/SKILL.md)
   - FFmpeg, QSV & audio mastering: [ffmpeg-pipeline](.agents/skills/ffmpeg-pipeline/SKILL.md)
   - 7-gate automated QA: [video-qa](.agents/skills/video-qa/SKILL.md)
3. **Version-Aware Documentation Lookup:** Verify installed runtime/framework/dependency versions before writing code. Use Context7 MCP (`resolve-library-id`, `query-docs`) for exact installed versions and follow the fallback hierarchy in [docs/ENGINEERING_STANDARDS.md](docs/ENGINEERING_STANDARDS.md) (including disclosing and verifying Electron `45.4.1` via `node_modules/electron/electron.d.ts` and official Electron 45 docs while Context7 lacks a `v45` tag).
4. **Report Out-of-Scope Violations:** If you discover an existing standards violation or defect that cannot be fixed within your authorized scope, document it explicitly in your final report. Never silently rewrite unrelated modules or ignore the finding.
5. **Pre-Report Self-Review:** Inspect the full `git diff` and `git status --short` against scope boundaries, verify all Markdown links and file paths, and re-run affected tests before reporting completion.

### Virtual Environments
- Production & Editing Intelligence (Electron subprocesses): Dedicated `.venv-intelligence` (`Python 3.12.10`, dependencies declared in `requirements.txt`).
- Root Test / Stdlib Helpers: Local `.venv` (currently `Python 3.15.2` hosting root `pytest`).
- Visual Forensics: Dedicated `.venv-forensics` (`Python 3.12.10`, Phase 1-2 ingestion lock in `requirements-forensics.lock`).
- Node.js runtime: v20+ (`v26.13.1` verified) for Electron and Remotion (`package.json`).

### Hardware Baseline & Execution Limits
The authoritative development machine profile is:
- **CPU:** Intel Core i3-1215U (6 cores: 2 Performance cores, 4 Efficient cores, 8 logical threads).
- **GPU:** Intel UHD Graphics (integrated, shared system memory, 64 EUs).
- **RAM:** 16 GB DDR4 (2 x 8 GB dual-channel).
- **OS:** Windows 11.
- **Hardware Acceleration:** Intel Quick Sync Video (QSV) via `h264_qsv` (Intel Media SDK / oneVPL via FFmpeg). CPU `libx264` fallback.
- **Hardware Constraints:**
  - No CUDA, NVIDIA GPU, or discrete VRAM is available on the target machine. Do not write app or Plane 2 code or tests requiring CUDA or NVENC. Remote worker scripts are exempt.
  - Background worker concurrency must not exceed 4 threads to keep the system and UI responsive on the 2P+4E architecture.
  - Models run inside the desktop app must run on CPU or DirectML/OpenVINO with quantized or lightweight architectures. Models on the remote worker are governed by PRD Section 3.3.1.

### Dependency Rules
- No global package installations (`pip install` without active virtual environment).
- No speculative dependencies. Use standard library or existing dependencies.
- Changes to dependencies or runtime versions require compatibility analysis, explicit user authorization, and updates to `requirements.txt` or `package.json`.

### Testing Requirements
- Every code change must be validated against existing unit and regression tests before completion.
- Automated tests must cover edge cases, boundaries, negative paths, and adversarial inputs.
- Test counts must be reported explicitly: passed, failed, skipped, total.

---

## 7. Security, Provenance & Trust Boundaries

External data entering the repository (metadata, crawlers, public URLs, third-party JSON) is untrusted:

1. **Untrusted Input Rule:** No candidate record, crawler payload, or external JSON may establish trusted status (such as official server verification or transport verification) through self-supplied strings or boolean flags.
2. **Attributable Provenance Rule:** Verification states can only be asserted by authenticated internal adapters, local registries, or cryptographic signatures passed directly by the internal runtime.
3. **Fail-Closed Default:** If provenance is missing, unverified, or unrecognized, the system must assign `UNKNOWN` or fallback states. It must never award favorable scores or access permissions by default.
4. **Remote Worker Output Rule:** Results from the Plane 1 remote worker are external data. Import must validate schema and version, and must not accept self-asserted approval or trust flags.

---

## 8. Media Access, Licensing & Platform Compliance Boundaries

1. **Strictly Read-Only External Access:** Agents are forbidden from downloading external media streams, invoking unauthorized video extraction tools, or bypassing platform terms of service.
2. **License Governance:**
   - Creative Commons licenses must be evaluated per intended operation (`METADATA_INSPECTION`, `AUDIOVISUAL_ANALYSIS`, `CONTENT_ADAPTATION`, `COMMERCIAL_DISTRIBUTION`).
   - ShareAlike (SA) and NoDerivatives (ND) restrictions must be respected. ShareAlike content cannot be remixed into proprietary deliverables.
   - Fair use is never automatically inferred.
3. **Platform Terms Compliance:** Automated stream extraction against standard platform terms (YouTube, TikTok) is classified as `RESTRICTED` unless authenticated developer API agreements exist.
4. **Independent Gating:** Acquisition authorization requires all three gates (Technical Access, Rights/Permissions, Platform Terms) to be explicitly eligible.

---

## 9. Git, Working Tree & Asset Preservation Rules

1. **Dirty Working Tree Awareness:** The repository contains pre-existing tracked modifications and untracked research artifacts. Agents must never run destructive commands:
   - FORBIDDEN: `git reset --hard`, `git clean -fd`, `git stash drop`, `git checkout -- .`.
   - FORBIDDEN: `git add -A` or staging unrelated pre-existing modified files.
2. **Preservation of Working-Tree Changes:** Agents must preserve all existing user-authorized working-tree modifications unless explicitly assigned for editing.
3. **Reference Library Invariant:** Exactly 26 reference records in `data/reference-library/` (5 internal ground truth, 21 external records) must be preserved. Internal records must never be modified, deleted, or mixed into external scoring.
4. **No Autonomous Commits:** Agents must not stage, commit, push, or branch without explicit instruction from the user.

---

## 10. Mandatory Agent Reporting & Evidence Standards

Every agent report must follow the Ponytail communication style:
- Lean, direct, short sentences, everyday words.
- Explain technical terms on first use.
- Use GitHub-style markdown formatting.
- FORBIDDEN: Em dashes (`—`). Use commas, colons, hyphens, or parentheses.
- Label evidence explicitly:
  - `VERIFIED`: Directly inspected, executed, or tested in the current environment.
  - `DOCUMENTED`: Supported by authoritative reference files or existing specifications.
  - `UNKNOWN`: Insufficient evidence or unverified assumptions.
- End every report with clear next steps and open questions for the user.
