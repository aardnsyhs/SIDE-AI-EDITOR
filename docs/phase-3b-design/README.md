# Phase 3B Architecture Design: Full VOD Analysis & AI Highlight Detection

**Repository:** `D:\SIDE-AI-EDITOR`  
**Current Baseline:** `0cd11dbc8173175fa02c41e6911cdbfa3443b122`  
**Target Hardware:** Intel Core i3-1215U (6C/8T, 2P+4E), 16 GB DDR4, Intel UHD Graphics, Windows 11  
**Execution Mode:** Corrected Architecture & Technology Design (Frozen for Implementation)

---

## 1. Executive Summary

Phase 3B provides the intelligence layer for the SIDE AI Video Editor. It transforms long-form GTA V Roleplay stream recordings (2 to 6 hours) into publication-ready, brand-calibrated vertical video highlights for the [@side.ox](https://www.tiktok.com/@side.ox) TikTok channel.

Rather than relying on generic scene cut detection or speculative cloud APIs, Phase 3B introduces a **local-first, multi-modal triage funnel** specifically calibrated for the user's Intel Core i3-1215U workstation:

1. **Independent Coarse Paths (Stage 1 & 2):** Runs at >15x real-time `[AEH]` using Silero VAD v5 (ONNX) and memory-piped 360p 1 fps visual motion analysis. Discards ambient silence and idle waiting without permanently eliminating non-speech visual action (Priority 2B: silent pursuits, shootouts).
2. **Adaptive Detailed Analysis (Stage 3):** Evaluates speech transcription via `faster-whisper` INT8 on CPU (comparing `base-int8` baseline vs `small-int8`) with Indonesian GTA RP domain prompts, alongside YAMNet acoustic event classification and 10 fps adaptive visual probing.
3. **Three-Tier Temporal Architecture (Stage 4):** Distinguishes macro Analysis Context Windows (5 to 15 min), meso Story Events (1 to 3 min), and micro Highlight Candidate Clips (20 to 90s). Boundaries snap to speech pauses and visual cuts with mandatory silence buffers (>=1.0s).
4. **Explainable Scoring & Deduplication (Stage 5):** Evaluates candidates using an inspectable 5-factor composite formula ($S_{\text{composite}}$) with configurable presets (`Balanced`, `Action`, `Dialogue`) and human calibration workflows. Suppresses overlapping variants via 1D temporal IoU.
5. **Advisory Human Review (Stage 6):** Proposes candidates in an Electron review workspace featuring dual-handle trim sliders, synchronized transcripts, audio waveforms, and 9:16 vertical crop preview overlays. The human editor approves, fine-tunes, or rejects proposals before handoff to Remotion and Intel QSV rendering.

---

## 2. Complete Design Document Index

The Phase 3B design is documented across the following authoritative specifications:

| Document File | Purpose and Core Content |
| :--- | :--- |
| **[ADR-001: Architecture Decision Record](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/ADR-001-phase-3b-vod-analysis-architecture.md)** | Core architectural decisions, hardware context, rejected alternatives (VLM, VAD-only chokepoints), and multi-modal triage design. |
| **[Pipeline Design](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/pipeline-design.md)** | End-to-end 6-stage technical pipeline, data flow diagrams, coarse-to-fine visual probing, stage contracts, and timing models. |
| **[Technology Evaluation Matrix](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/technology-evaluation-matrix.md)** | Evaluation of 20+ libraries and models across code/model licenses, Remotion Free License terms, Python 3.12 / Windows 11 support, and epistemic labeling. |
| **[Data Models Specification](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/data-models.md)** | Formal schemas for `VodAnalysisJob`, 3-tier temporal context (`AnalysisContextWindow`, `StoryEvent`, `HighlightCandidate`), and evidence references. |
| **[State Machine Specification](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/state-machine.md)** | Deterministic lifecycle states, 10-minute chunked checkpointing, pause/resume flow, and crash recovery. |
| **[Scoring Model Specification](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/scoring-model.md)** | Multi-factor composite scoring formula ($S_{\text{composite}}$), feature weight presets, human calibration workflow, and temporal IoU deduplication. |
| **[Resource Budget](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/resource-budget.md)** | RAM allocation (<2,250 MB peak), CPU thread limits (4 threads), Windows process priority, scratch disk recalculation (<1.2 GB peak), and thermal rules. |
| **[UI Integration Plan](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/ui-integration.md)** | Electron desktop workspace layout, Master Player with 9:16 crop toggle, dual-handle trim timeline, transcript viewer, and IPC protocol. |
| **[Benchmark and Acceptance Plan](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/benchmark-acceptance-plan.md)** | Acceptance thresholds, ASR performance targets, boundary accuracy gates, and regression test suites. |
| **[Implementation Roadmap](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/implementation-roadmap.md)** | Four bounded, independently verifiable implementation delivery slices (3B.1 to 3B.4) with scope boundaries. |
| **[Risk Register](file:///D:/SIDE-AI-EDITOR/docs/phase-3b-design/risk-register.md)** | Technical, operational, legal, and performance risk register with concrete mitigation protocols. |

---

## 3. Technology Stack Summary

| Subsystem | Selected Technology | Code License | Model / Weights License | Runtime / Framework |
| :--- | :--- | :--- | :--- | :--- |
| **Audio Extraction** | FFmpeg (Native binary) | LGPL-2.1+ | N/A | CLI Subprocess (16 kHz PCM) |
| **Voice Activity Detection** | Silero VAD v5 | MIT | MIT | ONNX Runtime (CPU) |
| **Visual Motion & Cuts** | PySceneDetect + OpenCV | BSD-3 / Apache-2.0 | N/A | Python 3.12 (Piped 360p stream) |
| **Speech Transcription** | faster-whisper (base vs small) | MIT | Apache-2.0 (OpenAI) | CTranslate2 (AVX2 CPU) |
| **Acoustic Event Detection** | YAMNet | Apache-2.0 | Apache-2.0 | ONNX Runtime (CPU) |
| **Narrative Tagging (Opt)** | Qwen2.5-1.5B-Instruct | Apache-2.0 | Apache-2.0 | Optional research only (llama.cpp) |
| **Desktop Review UI** | React + Tailwind + Lucide | MIT | N/A | Electron (Chromium) |
| **Rendering Plane** | Remotion Compositor | Remotion License | Proprietary | Free License (<3 employees) |
| **Hardware Encoding** | Intel QSV via FFmpeg | LGPL / Apache-2.0 | Intel driver | Windows 11 Intel UHD Driver |

---

## 4. Architectural Boundaries and Governance

1. **Strictly Read-Only Architecture Design:** This design package was authored in read-only mode. No application code, test suites, or package configurations were modified.
2. **Preservation of Existing Work:** The design preserves all completed Phase 1 (Remotion/QSV), Phase 2A (Editing Intelligence), and Phase 3A (Desktop VOD Import) systems.
3. **Hardware Grounding:** Every component is calibrated for the Intel Core i3-1215U CPU and 16 GB RAM baseline. Speculative cloud APIs and NVIDIA GPU dependencies are prohibited.
4. **Local-First & Platform Compliant:** 100% offline operation. Zero automated external downloading, stream extraction, or platform TOS violations.
