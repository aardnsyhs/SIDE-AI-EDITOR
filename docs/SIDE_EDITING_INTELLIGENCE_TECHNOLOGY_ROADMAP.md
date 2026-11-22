# SIDE EDITING INTELLIGENCE: TECHNOLOGY DISCOVERY & ARCHITECTURE ROADMAP

**Subsystem**: SIDE Editing Intelligence  
**Document Version**: 1.0.0  
**Date**: 2026-11-22  
**Status**: APPROVED ARCHITECTURAL ROADMAP  
**Execution Scope**: Technical Planning and Dependency Strategy

---

## 1. Separation of Project Roadmaps

To prevent architectural scope creep and protect the deterministic rendering engine, the SIDE system explicitly separates three independent roadmaps:

```
+-------------------------------------------------------------------------------+
|                             SIDE AI VIDEO EDITOR                              |
+-------------------------------------------------------------------------------+
       |                                       |                               |
       v                                       v                               v
[ROADMAP 1: Visual Forensics]    [ROADMAP 2: Editing Intelligence]    [ROADMAP 3: UI/App]
- Target: Forensic parity        - Target: Reference-driven editing   - Target: Desktop GUI
- Status: Phase 4 ACCEPTED       - Status: Discovery Finalized        - Status: DEFERRED
- Scope: Typography, Blur,       - Scope: Pacing, Dialogue, Cuts,     - Future milestone;
  Shadows, Spatial Seams           Audio-Visual Understanding           out of scope
- Future Phases 5-7: Deferred    - 5-Phase Execution Plan
```

### A. SIDE Visual Forensics
- **Objective**: Quantitative visual parity against CapCut Pro reference videos (@side.ox).
- **Current Status**: Phase 4 is formally accepted as **PASS WITH CONDITIONS**.
- **Scope Boundary**: Evaluates raster layout, typography stroke mechanics, shadow vectors, blur gradient energy, and seam boundaries. Future forensic phases (Phase 5 through Phase 7) remain distinct and are not authorized by this document.

### B. SIDE Editing Intelligence
- **Objective**: Automated story cutting, pacing extraction, dialogue transcription, sound design, and adaptive editing decision-making for GTA V Roleplay content.
- **Current Status**: Technology discovery finalized.
- **Scope Boundary**: Operates upstream from rendering. It produces declarative timeline schemas ("Cut-as-Code") consumed by Remotion and FFmpeg.

### C. Desktop Application & GUI
- **Objective**: User-facing graphical interface and desktop packaging (e.g. Electron or Tauri).
- **Status**: **STRICTLY DEFERRED**. Out of scope for current phases.

---

## 2. Technology Evaluations & Dependency Decisions

All evaluations are grounded in the verified physical host environment:
- **Processor**: Intel Core i3-1215U (2 Performance cores with hyperthreading + 4 Efficient cores, 8 threads).
- **Graphics**: Intel UHD Graphics (integrated, fixed-function Intel QSV media engine, no NVIDIA CUDA).
- **Memory**: 16 GB DDR4/DDR5 RAM.
- **Operating System**: Windows 11 (64-bit).
- **Core Toolchain**: Python 3.12.10 x64, Node.js v26.13.1, FFmpeg 9.0.2 (with QSV hardware encoders).

### Comprehensive Library Matrix

| Candidate | Package / Version | License | Windows & Python 3.12 Support | Hardware Impact (i3-1215U / 16GB) | Role & Overlap | Adoption Decision |
|---|---|---|---|---|---|---|
| **faster-whisper** | `faster-whisper >= 1.0.3` | MIT | Full pre-built wheels via PyPI; CTranslate2 backend | CPU INT8 quantization; ~600MB RAM for `base`, ~1.2GB for `small`. Zero CUDA requirement. | Dialogue transcription, word timestamps, voice activity detection. No existing equivalent. | **ADOPT (Phase 2)** |
| **PySceneDetect** | `scenedetect >= 0.6.4` | BSD-3 | Pure Python wheel; integrates with OpenCV/FFmpeg | CPU execution >150 fps; <200MB RAM. | Automatic shot boundary detection, cut-rate rhythm extraction. Replaces manual frame stepping. | **ADOPT (Phase 1)** |
| **OpenTimelineIO** | `opentimelineio >= 0.17.0` | Apache-2.0 | Pre-built Windows x64 wheels; pure C++ core | In-memory timeline model; <50MB RAM. | Standard editorial cut list interchange format. Facilitates future NLE export. | **ADOPT (Phase 3)** |
| **OpenCV** | `opencv-python == 5.1.0.95` | Apache-2.0 | Installed and locked in `.venv-forensics` | Native C++ acceleration; ~150MB RAM. | Edge detection, template matching, frame comparison. Already present. | **REUSE EXISTING** |
| **FFmpeg QSV** | `ffmpeg 9.0.2` (gyan.dev) | GPL/LGPL | Native Windows binary with QSV encoders | GPU-accelerated video decode/encode; <15% CPU load. | Video split, crop, blur, overlay, AAC audio ducking, EBU R128 mastering. | **REUSE EXISTING** |
| **MMAction2** | `open-mmlab/mmaction2` | Apache-2.0 | Broken/unsupported on Windows without MSVC/Ninja | Strictly requires NVIDIA CUDA GPU; unrunnable on Intel UHD. | Heavy action classification. Unusable on local hardware. | **REJECT** |
| **OpenAI Whisper** | `openai-whisper` | MIT | Python package requiring full PyTorch CPU | Unquantized FP32 on CPU; 4x slower than faster-whisper; >2GB RAM. | Redundant with `faster-whisper`. | **REJECT** |
| **librosa** | `librosa >= 0.10.0` | ISC | Pure Python, but pulls `numba` and `llvmlite` | Memory-heavy compilation; slow import times on Python 3.12. | Audio spectral analysis. FFmpeg native filters (`ebur128`, `astats`) suffice. | **DEFER / REJECT** |

### Critical Technical Considerations

1. **OpenCV Environment Hygiene**:
   `opencv-python 5.1.0.95` is already installed and verified in `.venv-forensics`. When installing `scenedetect`, it must be installed with `--no-deps` or verified not to pull a conflicting `opencv-python-headless` package that could break GUI bindings or duplicate shared libraries.
2. **Faster-Whisper Model Acquisition & Storage**:
   Initial invocation of `faster-whisper` downloads weights from Hugging Face Hub (approx. 145 MB for `base`, 460 MB for `small`). A dedicated local cache path must be configured (e.g. `models/whisper/`) to allow air-gapped, deterministic execution once downloaded.
3. **Indonesian GTA RP Slang Verification**:
   Indonesian GTA V Roleplay dialogue contains extensive slang, codeswitching, and radio noise (`mengkudeta`, `gaspoll`, `bjir`, `wkwk`, `anjir`). While OpenAI Whisper supports Indonesian (`id`), transcription accuracy on colloquial GTA RP dialogue cannot be claimed without an empirical Word Error Rate (WER) benchmark on Tape #022. An initial domain prompt dictionary must be supplied to prime the decoder.
4. **Audio Energy Spikes vs Semantic Detection**:
   FFmpeg audio filters (`silencedetect`, `astats`) can reliably identify audio energy spikes and dialogue pauses. However, energy spikes are non-semantic: a sudden spike may be a siren, a gunshot, a car engine rev, or a scream. Semantic classification should not be claimed based on audio amplitude alone.
5. **Timeline Format Sufficiency**:
   While `OpenTimelineIO` is the industry standard for interchange with DaVinci Resolve or Premiere, SIDE's internal pipeline only requires a lightweight JSON schema ("Cut-as-Code") mapping source time intervals to Remotion composition frames. OpenTimelineIO will be used as a serializable data structure rather than an external dependency bottleneck.

---

## 3. Skill Source & Upstream Playbook Evaluation

| Candidate Repository | License & Publisher | Architectural Pattern | Safety & Local Operation | Suitability for SIDE |
|---|---|---|---|---|
| **WhiteTowerAI/cut-as-code** | MIT ([WhiteTowerAI](https://github.com/WhiteTowerAI/cut-as-code)) | Declarative JSON/YAML schemas representing keep/drop decisions, pacing, lower thirds, 9:16 reformatting | Local-first. Zero external API calls. Clean schema files | **ADOPT PATTERN**: Formally adopt the declarative timeline JSON schema pattern for SIDE edit proposals |
| **iamaanahmad/agents-video-editing-skills** | MIT ([iamaanahmad](https://github.com/iamaanahmad/agents-video-editing-skills)) | Progressive-disclosure `SKILL.md` playbooks covering FFmpeg trimming, Whisper subtitle burning, audio normalization | Local-first. Free local toolchains (FFmpeg, Python, Node.js) | **SELECTIVE ADAPTATION**: Adapt individual prompt playbooks into `.agents/skills/`. Reject global npm installer |
| **takiw3/hermes-video-editor-agent** | Open Source ([takiw3](https://github.com/takiw3/hermes-video-editor-agent)) | Agent profile for Nous Research Hermes Agent; "Outlier Analysis First" workflow | Tied to Hermes CLI runtime and HyperFrames | **ARCHITECTURAL REFERENCE**: Emulate reference rhythm extraction; reject Hermes runtime framework |

### Security & Operational Rules for Skills
- **No Global Installers**: Never run `npx agents-video-editing-skills --agent all` or `hermes profile install`. Global installers modify system paths and install unvetted third-party hooks.
- **Isolated Playbooks**: Skills added to `.agents/skills/` must consist solely of Markdown documentation and deterministic Python/Node script calls. No background daemons, network telemetry, or automatic external publishing.

---

## 4. Five-Phase Editing Intelligence Roadmap

```
+-----------------------------------------------------------------------------------+
|                     SIDE EDITING INTELLIGENCE: 5-PHASE ROADMAP                    |
+-----------------------------------------------------------------------------------+

[PHASE 1: Reference Video Intelligence]
- Ingest Tape #021, #022, #023, #024, #025
- Extract cut duration, average shot length (ASL), visual motion vectors
- Tooling: PySceneDetect (OpenCV backend), FFmpeg ffprobe
- Deliverable: reference_pacing_profile.json

[PHASE 2: Audio-Visual Intelligence]
- Extract dialogue transcripts, word-level timestamps, voice activity detection (VAD)
- Benchmark Indonesian GTA RP transcription accuracy (WER) on Tape #022
- Map dialogue density, speech-to-pause ratios, background music ducking curves
- Tooling: faster-whisper (CPU INT8), FFmpeg ebur128/astats
- Deliverable: reference_audio_dialogue_profile.json

[PHASE 3: Editing Technique Intelligence]
- Formulate GTA V RP narrative cutting heuristics:
  * Hook Beat (0-3s): High-energy visual or intriguing speech punchline
  * Context/Setup (3-10s): Dialogue pacing, character establishment
  * Escalation/Climax (10-30s): Rapid cut pacing, action synchronization
  * Punchline/Outro: Subtitle card freeze, brand watermark emphasis
- Tooling: OpenTimelineIO / Cut-as-Code schema
- Deliverable: editing_technique_rules.json

[PHASE 4: Adaptive Editing Decision Engine]
- Ingest raw multi-hour VOD footage (e.g. Tes Concat.mp4)
- Propose candidate 30-60s rough cuts matching the reference pacing profile
- Generate inspectable, human-readable draft timelines in JSON
- Deliverable: candidate_edit_proposal.json

[PHASE 5: Integration & Quality Validation]
- Assemble proposed timeline via FFmpeg QSV hardware pipeline and Remotion typography
- Validate rendered deliverable through 7-gate automated quality validation (qa_validate.py)
- Confirm exact compliance with @side.ox brand guidelines
- Deliverable: fully rendered, verified GTA V RP TikTok shorts
```

---

## 5. Implementation Guardrails & Final Instructions

1. **Hardware Strictness**: All future implementations must operate strictly within the Intel Core i3-1215U and Intel UHD envelope. Heavy neural frameworks (PyTorch CUDA, MMAction2, full LLMs) are barred from local core pipelines.
2. **Deterministic Rendering**: AI intelligence is restricted to decision-making, pacing analysis, and rough-cut proposal. Final video compositing must remain 100% deterministic through FFmpeg and Remotion.
3. **Preservation of Brand Identity**: Reference videos inform cutting rhythm, dialogue density, and scene transitions, but NEVER overwrite the `@side.ox` layout geometry (460/1000/460), Montserrat Bold watermark, or Bungee Regular subtitles.
