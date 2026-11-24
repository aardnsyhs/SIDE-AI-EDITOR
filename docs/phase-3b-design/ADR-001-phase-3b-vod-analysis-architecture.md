# Architecture Decision Record (ADR-001)
# Phase 3B: Full VOD Analysis and AI Highlight Detection Architecture

- **Status:** APPROVED AND FROZEN FOR IMPLEMENTATION PLANNING  
- **Date:** 2026-11-23  
- **Context:** SIDE AI Video Editor (GTA V RP long-form stream editing for @side.ox)  
- **Baseline Commit:** `0cd11dbc8173175fa02c41e6911cdbfa3443b122`  
- **Target Platform:** Windows 11, Intel Core i3-1215U, 16 GB DDR4, Intel UHD Graphics, Intel QSV

---

## 1. Context and Problem Statement

The SIDE AI Video Editor requires an automated analysis engine to process long-form GTA V Roleplay VODs (2 to 6 hours) and discover compelling short-form candidate moments (20 to 90 seconds) for TikTok / Shorts.

The technical challenge is bounded by strict hardware constraints:
- Intel Core i3-1215U (2 Performance cores with hyper-threading, 4 Efficient cores, 8 logical threads).
- 16 GB shared DDR4 memory, integrated Intel UHD Graphics (64 EUs), zero discrete VRAM.
- Zero NVIDIA GPU, no CUDA, no NVENC.
- 100% local-first, zero recurring cloud or API costs.

The analysis engine must not be a naive scene detector, nor can it run heavy vision-language models across every video frame. Furthermore, voice activity detection (VAD) must never act as an exclusive gate that permanently eliminates non-speech visual or acoustic action.

---

## 2. Decision: Multi-Modal Triage Funnel with Coarse-to-Fine Visual Probing

We adopt a multi-modal triage funnel with independent audio and visual evidence paths:

```
Full VOD (2-6 Hours, 1080p60/30)
  |
  +---> Path A (Acoustic): 16 kHz Mono PCM Extraction (FFmpeg subprocess)
  |       |---> Silero VAD v5 (Speech / Dialogue Presence)
  |       +---> RMS Energy & Peak Dynamics (Screams, Gunshots, Sirens, Laughs)
  |
  +---> Path B (Visual): Adaptive Visual Extraction (Piped FFmpeg stream)
          |---> Base Sampling: 360p downscaled frames at 1 fps (Global motion delta)
          +---> Adaptive Fine Probing: Up to 10 fps around motion or audio triggers
  |
  v
Multi-Modal Triage Ledger (Priority Tiers)
  |---> Priority 1: High Dialogue + High Visual/Acoustic Action
  |---> Priority 2A: High Dialogue / Roleplay Banter (Low Motion)
  |---> Priority 2B: High Visual Action / Chase / Combat (Non-Speech / Silence)
  |---> Priority 3: Ambient Travel / Loading / Waiting
  |
  v
Detailed Multi-Modal Analysis (Prioritized Slices)
  |---> Speech-to-Text: faster-whisper INT8 CPU (base-int8 baseline vs small-int8)
  |---> Acoustic Classification: YAMNet ONNX (Sirens, Gunshots, Collisions)
  |
  v
Event Aggregator (3-Tier Temporal Model: Context -> Event -> Clip)
  |
  v
Explainable Scoring & Deduplication (Inspectable Weights & Calibration Baseline)
  |
  v
Advisory Review Workspace (Desktop UI with Dual-Handle Trim Timeline & 9:16 Preview)
```

### Key Principles

1. **Independent Evidence Paths:** Visual action (vehicle chases, gunfights, stunts) and non-speech acoustic events (sirens, crashes, explosions) are evaluated independently from dialogue. Non-speech sections remain eligible for highlight candidacy.
2. **Coarse-to-Fine Adaptive Visual Sampling:** Distinguishes spatial downscaling (360p), base sampling (1 fps), and adaptive sampling (temporally dense probing up to 10 fps around suspicious triggers) to avoid false cut locations without overloading the CPU.
3. **Three-Tier Temporal Architecture:** Distinguishes the macro analysis context window (5 to 15 minutes), the meso roleplay event interval (1 to 3 minutes), and the micro candidate clip interval (20 to 90 seconds). Candidates retain contextual back-references without forcing full scenes into a short-form clip.
4. **Hardware-Governed Concurrency:** Worker concurrency is strictly bounded (`OMP_NUM_THREADS=4`), and worker process priority is set to `BELOW_NORMAL_PRIORITY_CLASS`. Performance cores remain responsive for desktop UI rendering.
5. **Advisory Human Review:** AI proposals require human editorial confirmation. In/out boundaries are adjusted via dual-handle trim timelines before Remotion and Intel QSV rendering.

---

## 3. Evaluated and Rejected Alternatives

### Alternative 1: Monolithic Video-Language Model (VLM)
- Evaluated: Video-LLaVA, MiniCPM-V, Qwen2-VL running locally.
- Rejection Rationale: Exceeds 16 GB shared system memory, lacks CUDA acceleration on Intel UHD graphics, and runs slower than 0.2x real-time on CPU. Impractical for multi-hour streams.

### Alternative 2: VAD-Only Speech ROI Chokepoint
- Evaluated: Slicing VOD exclusively based on detected speech activity and discarding all silent or non-speech intervals.
- Rejection Rationale: Permanently destroys silent roleplay action, including vehicle pursuits, tense stealth situations, sniper shootouts, and visual comedic timing.

### Alternative 3: Uniform High-FPS Visual Processing
- Evaluated: Decoding and evaluating full 1080p60 frames across the entire stream.
- Rejection Rationale: Saturated CPU and disk bus, dropping analysis throughput below 0.5x real-time and causing thermal throttling on 15W TDP.

### Alternative 4: Mandatory Local Narrative LLM in Initial Pipeline
- Evaluated: Requiring Qwen2.5-1.5B for candidate narrative summarization on every run.
- Rejection Rationale: Adds ~1.2 GB memory pressure and non-deterministic overhead. Reclassified as an optional research enhancement. The primary scoring engine must remain 100% functional and deterministic without an LLM.

---

## 4. Technology Selection and Licensing Compliance

| Subsystem | Selected Component | Code License | Model / Asset License | Commercial Viability |
| :--- | :--- | :--- | :--- | :--- |
| **Media Extraction** | FFmpeg Native CLI | LGPL v2.1+ | N/A | Permissive local subprocess execution. |
| **Voice Activity** | Silero VAD v5 | MIT | MIT | Fully permissive local commercial use. |
| **Visual Analysis** | PySceneDetect + OpenCV | BSD-3 / Apache-2.0 | N/A | Fully permissive local commercial use. |
| **Speech-to-Text** | faster-whisper (CTranslate2) | MIT | Apache-2.0 (OpenAI) | Evaluates base-int8 vs small-int8 locally. Permissive. |
| **Sound Classification** | YAMNet | Apache-2.0 | Apache-2.0 | Fully permissive local commercial use. |
| **Narrative Tagging** | Qwen2.5-1.5B (Optional) | Apache-2.0 | Apache-2.0 | Optional research only. Excluded from core pipeline. |
| **Rendering Plane** | Remotion Compositor | Remotion License | Proprietary | Eligible under Remotion Free License (<3 employees). |
| **Hardware Encoding** | Intel QSV via FFmpeg | LGPL / Apache-2.0 | Intel driver | Fully permissive local hardware acceleration. |

---

## 5. Python Environment Alignment

The repository uses three distinct Python virtual environments:
- `.venv` (Python 3.15.2): System default on host, used by Phase 3A Electron video probe helper tests.
- `.venv-intelligence` (Python 3.12.10): Dedicated isolated environment where Phase 2A curation and Phase 3B machine learning dependencies (`scenedetect`, `onnxruntime`, `ctranslate2`, `numpy`, `scipy`) reside. Python 3.12 is the authoritative target for Phase 3B due to precompiled binary wheel support on Windows.
- `.venv-forensics` (Python 3.12.10): Dedicated locked environment for visual forensics (`requirements-forensics.lock`).

Phase 3B analysis workers execute strictly within `.venv-intelligence` (Python 3.12.10).
