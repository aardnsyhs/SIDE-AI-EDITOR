# Phase 3B: Pipeline Design Specification
# Multi-Modal VOD Analysis, Triage Funnel, and Highlight Generation

**Document Version:** 2.0.0 (Corrected and Frozen)  
**Target Architecture:** Windows 11, Intel Core i3-1215U (2P+4E, 8 threads), 16 GB DDR4  
**Pipeline Paradigms:** Multi-Modal Triage, Coarse-to-Fine Visual Probing, 3-Tier Temporal Context, Human Advisory Review

---

## 1. End-to-End Pipeline Overview

The Phase 3B pipeline processes long-form GTA V Roleplay VODs (2 to 6 hours) into calibrated vertical highlight candidates. It avoids monolithic deep learning passes across every frame by using independent audio and visual coarse paths, a multi-modal triage ledger, and adaptive detailed analysis.

```
+---------------------------------------------------------------------------------------------------+
| STAGE 1: Media Preparation & Stream Ingestion                                                     |
| - Probe stream metadata (1080p60/30, audio sample rate, container duration)                      |
| - Extract 16 kHz Mono 16-bit PCM WAV via FFmpeg subprocess                                         |
| - Generate 10-minute uniform chunk ledger for deterministic checkpointing                          |
+---------------------------------------------------------------------------------------------------+
                                                  |
                    +-----------------------------+-----------------------------+
                    |                                                           |
                    v                                                           v
+-----------------------------------------+         +-----------------------------------------------+
| STAGE 2A: Coarse Acoustic Analysis      |         | STAGE 2B: Coarse Visual Analysis              |
| - Silero VAD v5 (ONNX): Speech presence |         | - Frame Downscaling: 1080p to 360p stream     |
| - RMS Audio Energy: Loudness curve      |         | - Base Frame Sampling: 1 fps uniform sample   |
| - Peak Dynamics: Screams, sirens, shots |         | - Motion Magnitude: Frame-to-frame pixel delta|
+-----------------------------------------+         +-----------------------------------------------+
                    |                                                           |
                    +-----------------------------+-----------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| STAGE 2C: Multi-Modal Triage Ledger & Prioritization                                              |
| - Combine acoustic and visual feature streams without permanently discarding non-speech footage   |
| - Priority 1 (High Multi-Modal): Dense speech AND high visual/acoustic action                     |
| - Priority 2A (Dialogue / Banter): High speech density, low visual motion (court, negotiations)   |
| - Priority 2B (Silent Action / Chases): Non-speech, high visual motion, siren/collision sounds    |
| - Priority 3 (Ambient Baseline): Quiet travel, loading screens, inventory sorting                 |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| STAGE 3: Detailed Multi-Modal Analysis (Prioritized Slices & Adaptive Probing)                    |
| - Adaptive Visual Probing: Triggered around motion/acoustic spikes, sample at 10 fps (fine cuts)  |
| - Speech Transcription: faster-whisper INT8 CPU (evaluating base-int8 baseline vs small-int8)     |
| - Indonesian GTA RP Vocabulary Conditioning: Guide slang spelling (warga, senpi, sultan, tilang)  |
| - Sound Event Classification: YAMNet ONNX (gunshots, sirens, screams, laughter, engine roars)     |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| STAGE 4: Multi-Modal Event Construction (3-Tier Temporal Model)                                   |
| - Analysis Context Window (Macro: 5 to 15 min): Stream narrative flow and recurring character arcs |
| - Event Interval (Meso: 1 to 3 min): Semantic roleplay incident (traffic stop, chase, arrest)     |
| - Candidate Clip Interval (Micro: 20 to 90s): Bounded vertical highlight deliverable              |
| - Boundary Alignment: Snap to speech pauses and fine visual cuts with mandatory silence buffers   |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| STAGE 5: Explainable Scoring, Calibration & Deduplication                                         |
| - Compute 5-factor composite score: Clarity, Vocal Energy, Action, Narrative Arc, Standalone     |
| - Configurable feature weights with manual calibration baseline (Default, Action, Dialogue)       |
| - 1D Temporal IoU deduplication (threshold 0.40) to suppress overlapping variants                 |
| - Persist structured candidates.json with explainability breakdown for every metric               |
+---------------------------------------------------------------------------------------------------+
                                                  |
                                                  v
+---------------------------------------------------------------------------------------------------+
| STAGE 6: Advisory Desktop Review & Timeline Handoff                                               |
| - Electron review workspace with synchronized Master Player (16:9 and 9:16 crop overlays)         |
| - Dual-handle trim timeline: Drag in/out points with live audio waveform and duration warnings    |
| - Synchronized transcript: Word-level playback following with click-to-seek navigation             |
| - Human Approval: Editor approves, modifies, or discards clips; zero autonomous rendering         |
| - Export Handoff: Sends approved clip boundaries to Remotion compositor and Intel QSV pipeline    |
+---------------------------------------------------------------------------------------------------+
```

---

## 2. Stage Breakdown and Operational Contracts

### 2.1 Stage 1: Media Preparation and Stream Ingestion

- **Input:** Local VOD file path (e.g. `media/VOD_2026-11-20.mp4`).
- **Operation:**
  1. Verify container integrity via `ffprobe` subprocess.
  2. Extract full-length audio stream to 16 kHz Mono 16-bit PCM WAV (`audio_16k.wav`) using FFmpeg CLI (`-vn -acodec pcm_s16le -ar 16000 -ac 1`).
  3. Divide total duration into uniform 10-minute analysis chunks ($T_{\text{chunk}} = 600\text{s}$) recorded in `checkpoint.json`.
- **Output:** `audio_16k.wav` (temporary scratch), chunk metadata ledger.
- **Estimated Throughput:** >= 40x real-time `[OPS]`. 4-hour stream audio extracted in under 6 minutes.

### 2.2 Stage 2: Independent Coarse Paths and Multi-Modal Triage

To ensure full-VOD coverage without speech bias, Stage 2 executes two parallel, independent coarse paths:

#### Path A: Acoustic Coarse Analysis
- **Silero VAD v5 (ONNX Runtime CPU):** Computes frame-level voice probability $P_{\text{speech}}(t)$ across 30ms windows.
- **RMS Energy Curve:** Computes continuous root-mean-square loudness profile $E_{\text{audio}}(t)$ across 100ms windows to identify non-speech audio events (shouting, sirens, explosions, collisions).
- **Peak Dynamic Tagger:** Flags anomalous sound volume spikes exceeding $2.5\sigma$ above running ambient baseline.

#### Path B: Visual Coarse Analysis & Clarified Terminology
We explicitly distinguish four visual processing techniques:
1. **Frame Downscaling:** Scaling raw 1080p frames down to 360p (640x360) to reduce pixel count by 89% while preserving global scene context.
2. **Base Frame Sampling:** Uniform sampling at 1 frame per second (1 fps) across the entire stream to track slow macro scene shifts and lighting changes.
3. **Frame Skipping:** Bypassing intermediate P-frames and B-frames during non-active intervals to eliminate unnecessary decoding overhead.
4. **Adaptive Sampling:** Dynamically elevating sampling density from 1 fps up to 10-15 fps when triggered by motion deltas or acoustic spikes.

- **Coarse Visual Metric:** Frame-to-frame color histogram difference $\Delta H(t)$ and normalized optical difference $\Delta M(t)$ sampled at 1 fps.
- **Scene Transition Flag:** Marks candidate scene boundaries where $\Delta H(t) > \theta_{\text{cut}}$. Note: 1 fps sampling flags a transition within a $\pm 1.0\text{s}$ interval; it does not claim frame-level cut precision.

#### Multi-Modal Triage Ledger
Stage 2C merges acoustic and visual streams into a contiguous priority ledger across the entire VOD:
- **Priority 1 (Dense Multi-Modal, ~15-20% of VOD):** Sustained speech dialogue AND high visual motion or acoustic spikes.
- **Priority 2A (Roleplay Banter / Drama, ~20-25% of VOD):** Dense speech exchanges without high visual motion (interrogations, negotiations, meetings).
- **Priority 2B (Silent Action / Pursuits, ~10-15% of VOD):** High visual motion deltas or loud non-speech acoustic spikes with low/no speech. **Preserved and forwarded to detailed analysis.**
- **Priority 3 (Ambient / Inactive, ~40-50% of VOD):** Low speech, low motion, baseline audio (routine highway driving, inventory management, loading screens). Deferred or evaluated with shallow heuristics.

**Key Rule:** Non-speech footage is never permanently discarded. Priority 1, 2A, and 2B intervals are scheduled for detailed analysis.

---

## 3. Stage 3: Detailed Multi-Modal Analysis and Adaptive Probing

Detailed analysis runs on prioritized intervals, consuming bounded CPU resources:

### 3.1 Adaptive Fine Visual Probing
- When an interval in Priority 1, 2A, or 2B contains a scene transition flag or high motion delta, the worker invokes FFmpeg to decode the local $\pm 3.0\text{s}$ window at **10 fps**.
- PySceneDetect analyzes this dense local window to locate the exact cut timestamp within $\pm 0.1\text{s}$, providing sharp cut boundaries for clip assembly without processing the entire 4-hour stream at high frame rates.

### 3.2 Speech-to-Text Transcription (faster-whisper on CPU)
- **Model Evaluation Strategy:**
  - `whisper-base-int8` (CTranslate2 INT8): Serves as the initial performance baseline (~150 MB RAM, ~6.0x real-time on CPU `[AEH]`).
  - `whisper-small-int8` (CTranslate2 INT8): Evaluated alongside as a quality comparison benchmark (~480 MB RAM, ~3.5x real-time on CPU `[AEH]`).
  - Neither model is locked as the permanent production default until tested on representative Indonesian GTA RP footage for word error rate and slang retention.
- **Indonesian GTA RP Vocabulary Conditioning:** Injects a domain prompt prefix:
  `"Percakapan GTA V Roleplay Indonesia: warga, polisi, rampok, senpi, sultan, tilang, komandan, mobil, paleto."`
- **Output:** Word-level timestamps, segment confidence scores, punctuation markers.

### 3.3 Acoustic Sound Classification (YAMNet ONNX)
- Runs across 0.96s audio windows on high-priority intervals.
- Generates probability distribution over 521 audio event classes, focusing on:
  - Combat / Danger: Gunshot, explosion, scream, siren, tire screech.
  - Social / Comedic: Laughter, applause, cheer, groaning.

---

## 4. Stage 4: Multi-Modal Event Construction and 3-Tier Temporal Model

Raw analysis points are aggregated into coherent roleplay story events using a three-tier temporal architecture:

```
Stream Timeline (Hours):
[===================================================================================]
         |
         v  Macro Tier: Analysis Context Window (5 to 15 minutes)
         [----------------- Context Window -----------------]
         - Tracks overarching narrative progression (e.g. traffic stop escalating to police chase).
         - Stores character interactions and recurring dialogue topics in a stream event graph.
         |
         v  Meso Tier: Event Interval (1 to 3 minutes)
         [-------- Event Interval --------]
         - Bounded roleplay incident (e.g. negotiation fails, car flees, pursuit begins).
         |
         v  Micro Tier: Candidate Clip Interval (20 to 90 seconds)
         [==== Candidate Clip ====]
         - Specific vertical highlight deliverable for TikTok / Shorts.
         - Contains immediate hook, dramatic escalation, and punchline / conclusion.
         - Stores metadata back-references to parent context and event intervals.
```

### Boundary Snapping Rules

Candidate clip boundaries must never truncate active dialogue or clip comedic timing:
1. **In-Point Snapping:**
   - Locate nominal event start timestamp $T_{\text{start}}$.
   - Scan backward up to 3.0 seconds to find the nearest preceding speech pause ($P_{\text{speech}} < 0.10$).
   - If an adaptive visual cut exists within $\pm 1.5$ seconds of the speech pause, snap to the visual cut.
   - Enforce minimum 0.5s pre-speech breath buffer.
2. **Out-Point Snapping:**
   - Locate nominal event end timestamp $T_{\text{end}}$.
   - Scan forward to complete the spoken sentence using Whisper punctuation or sentence boundaries.
   - Enforce mandatory trailing silence buffer of **at least 1.0s and at most 2.5s** after the final speech phoneme.
   - Under no circumstances may a cut occur while $P_{\text{speech}} > 0.20$.
3. **Duration Clamping:**
   - Enforce absolute duration limits: Minimum 20.0s, Maximum 90.0s (Target: 30.0s to 60.0s).

---

## 5. Stage 5: Explainable Scoring, Calibration, and Deduplication

Candidate clips receive a composite score based on independently inspectable sub-features:

$$S_{\text{composite}} = w_{\text{clarity}} S_{\text{clarity}} + w_{\text{energy}} S_{\text{energy}} + w_{\text{action}} S_{\text{action}} + w_{\text{narrative}} S_{\text{narrative}} + w_{\text{standalone}} S_{\text{standalone}}$$

### Inspection and Calibration Strategy
- **No Arbitrary Static Freezing:** Feature weights $w_i$ are not hardcoded as immutable truths.
- **Initial Baseline Preset (Balanced):**
  - $w_{\text{clarity}} = 0.25$, $w_{\text{energy}} = 0.25$, $w_{\text{action}} = 0.20$, $w_{\text{narrative}} = 0.15$, $w_{\text{standalone}} = 0.15$.
- **Action Preset (Chase / Combat):**
  - $w_{\text{clarity}} = 0.10$, $w_{\text{energy}} = 0.30$, $w_{\text{action}} = 0.40$, $w_{\text{narrative}} = 0.10$, $w_{\text{standalone}} = 0.10$.
- **Dialogue Preset (Roleplay Banter / Drama):**
  - $w_{\text{clarity}} = 0.35$, $w_{\text{energy}} = 0.20$, $w_{\text{action}} = 0.05$, $w_{\text{narrative}} = 0.25$, $w_{\text{standalone}} = 0.15$.
- **Calibration Procedure:** Weights are calibrated against a ground truth validation corpus of 5 to 10 manually scored GTA RP segments. Logistic regression or rank correlation aligns model rankings with human editorial consensus.

### Temporal IoU Deduplication
Multiple candidate proposals often cluster around the same dramatic climax. Overlapping candidates are deduplicated using 1D temporal Intersection-over-Union (IoU):

$$\text{IoU}(C_A, C_B) = \frac{\max(0, \min(T_{\text{end}}^A, T_{\text{end}}^B) - \max(T_{\text{start}}^A, T_{\text{start}}^B))}{\max(T_{\text{end}}^A, T_{\text{end}}^B) - \min(T_{\text{start}}^A, T_{\text{start}}^B)}$$

If $\text{IoU}(C_A, C_B) \ge 0.40$, the lower-scoring candidate is suppressed, retaining the best-framed cut.

---

## 6. Stage 6: Advisory Desktop Review Workspace and Handoff

The candidate list populates the desktop application (`src/app/`):
- **Master Player:** HTML5 video preview with toggleable 9:16 vertical brand guide (top 460px blur, center 1000px sharp, bottom 460px blur, watermark anchor $Y=428$, subtitle anchor $Y=1562$).
- **Dual-Handle Trim Timeline:** Draggable start and end handles, audio waveform display, scene cut indicators, and color-coded duration warning badges.
- **Synchronized Transcript:** Whisper transcript words highlight in lockstep with video playback; clicking any word jumps playhead to that exact frame.
- **Human Authority:** AI serves strictly as an advisor. The editor approves, modifies, or rejects every proposal.
- **Handoff:** Approved clips export exact start/end seconds and subtitle text into the Remotion composition and Intel QSV rendering queue.
